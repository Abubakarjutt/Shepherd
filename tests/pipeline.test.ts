/**
 * runConfiguredGates tests — command stages run sequentially, security/
 * coverage/ai-review stages run when enabled (skip evidence otherwise),
 * configuredGates counts only real gates, and A3 task-adaptive selection
 * (docs-only shape skips code gates; tests+security are the floor). Local
 * sandbox; commands are real exits / `bun --version` (A7 rejects no-ops).
 */

import { test, expect, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkGateFloor, countConfiguredGates, runConfiguredGates } from "../src/gates/pipeline";
import { defaultConfig } from "../src/config";
import type { AdvancedTestKind, Evidence, ShepherdConfig } from "../src/types";

const cleanDir = mkdtempSync(join(tmpdir(), "shepherd-pipeline-"));
afterAll(() => rmSync(cleanDir, { recursive: true, force: true }));

const sandbox = { mode: "local" as const, network: "none" as const };

function configWith(gates: ShepherdConfig["gates"], docs?: ShepherdConfig["docs"]): ShepherdConfig {
  return { ...defaultConfig(), gates, sandbox, ...(docs !== undefined ? { docs } : {}) };
}

/** Docs enforcement off — fixtures testing other features keep the pre-docs behavior. */
const DOCS_OFF: ShepherdConfig["docs"] = { enabled: false, dir: ".shepherd/docs", require: ["PRD", "DESIGN", "PLAN"] };

/** A valid docset (every required heading with content) — untracked harness state. */
function writeDocset(dir: string): void {
  const headings: Record<string, string[]> = {
    PRD: ["Problem", "Goals", "Non-Goals", "Success Criteria"],
    DESIGN: ["Context", "Architecture", "Decisions", "Risks"],
    PLAN: ["Phases", "Test Plan", "Completion Criteria"],
  };
  mkdirSync(join(dir, ".shepherd/docs"), { recursive: true });
  for (const [kind, hs] of Object.entries(headings)) {
    const body = hs.map((h) => `## ${h}\n\ncontent.\n`).join("\n");
    writeFileSync(join(dir, ".shepherd/docs", `${kind}.md`), `# ${kind}\n\n${body}`);
  }
}

function byStage(evidence: Evidence[]): Record<string, Evidence> {
  return Object.fromEntries(evidence.map((e) => [e.stage, e]));
}

test("command stages run and report pass/fail from exit codes", async () => {
  const logs: string[] = [];
  const result = await runConfiguredGates({
    config: configWith({ tests: { command: "exit 3" }, typecheck: { command: "bun --version" } }),
    sandbox,
    cwd: cleanDir,
    log: (m) => logs.push(m),
  });
  expect(result.configuredGates).toBe(2);
  const stages = byStage(result.evidence);
  expect(stages["tests"]?.status).toBe("fail");
  expect(stages["tests"]?.exitCode).toBe(3);
  expect(stages["typecheck"]?.status).toBe("pass");
  expect(stages["typecheck"]?.exitCode).toBe(0);
  // Security/coverage/ai-review not enabled → skip evidence with a reason.
  expect(stages["security"]?.status).toBe("skip");
  expect(stages["security"]?.details?.reason).toContain("not enabled");
  expect(stages["coverage"]?.status).toBe("skip");
  expect(stages["ai-review"]?.status).toBe("skip");
  expect(logs.some((l) => l.startsWith("▶ tests:"))).toBe(true);
  expect(logs.some((l) => l.startsWith("▶ typecheck:"))).toBe(true);
});

test("security stage runs on a clean workspace and counts as configured", async () => {
  const result = await runConfiguredGates({
    config: configWith({ security: { enabled: true } }),
    sandbox,
    cwd: cleanDir,
    log: () => {},
  });
  expect(result.configuredGates).toBe(1);
  const stages = byStage(result.evidence);
  expect(stages["security"]?.status).toBe("pass");
  expect(Array.isArray(stages["security"]?.details?.findings)).toBe(true);
});

test("zero configured gates → zero configured, skip evidence for every mandated category", async () => {
  const result = await runConfiguredGates({ config: configWith({}, DOCS_OFF), sandbox, cwd: cleanDir, log: () => {} });
  expect(result.configuredGates).toBe(0);
  // Every mandated gate category contributes skip evidence — the verdict shows
  // each was considered, and "verified nothing" stays distinguishable. A8:
  // spec-conformance joins the mandated categories (spec-driven; without a
  // spec it skips with its own reason and never counts toward configuredGates).
  // Docs-driven (R4): docs-conformance joins the mandated categories — disabled
  // → skip with its own reason, never counted toward configuredGates.
  expect(result.evidence.length).toBe(7);
  expect(result.evidence.map((e) => e.stage)).toEqual([
    "test-integrity",
    "runtime",
    "security",
    "coverage",
    "spec-conformance",
    "docs-conformance",
    "ai-review",
  ]);
  for (const ev of result.evidence) {
    expect(ev.status).toBe("skip");
  }
  for (const stage of ["runtime", "security", "coverage", "ai-review"]) {
    const ev = result.evidence.find((e) => e.stage === stage);
    expect(ev?.details?.reason).toContain("not enabled");
  }
  const conf = result.evidence.find((e) => e.stage === "spec-conformance");
  expect(JSON.stringify(conf?.details?.reason)).toContain("change spec not loaded");
  const docsEv = result.evidence.find((e) => e.stage === "docs-conformance");
  expect(JSON.stringify(docsEv?.details?.reason)).toContain("docs enforcement not enabled");
});

// ── M3: coverage + ai-review wiring ─────────────────────────────────────

test("coverage enabled runs the stage and counts as configured", async () => {
  const result = await runConfiguredGates({
    config: configWith({ coverage: { enabled: true, command: "echo 'Lines: 91.5%'", minOverall: 80 } }),
    sandbox,
    cwd: cleanDir,
    log: () => {},
  });
  expect(result.configuredGates).toBe(1);
  const cov = result.evidence.find((e) => e.stage === "coverage");
  expect(cov?.status).toBe("pass");
  expect(cov?.details?.source).toBe("text");
  expect(cov?.details?.overall).toBe(91.5);
  expect(cov?.details?.minOverall).toBe(80);
});

test("coverage below threshold → fail evidence with the failure listed", async () => {
  const result = await runConfiguredGates({
    config: configWith({ coverage: { enabled: true, command: "echo 'Lines: 50%'", minOverall: 80 } }),
    sandbox,
    cwd: cleanDir,
    log: () => {},
  });
  const cov = result.evidence.find((e) => e.stage === "coverage");
  expect(cov?.status).toBe("fail");
  expect(Array.isArray(cov?.details?.failures)).toBe(true);
  expect(JSON.stringify(cov?.details?.failures)).toContain("minOverall");
});

test("coverage enabled without command (hand-built config) → loud error, not a silent pass", async () => {
  const result = await runConfiguredGates({
    config: configWith({ coverage: { enabled: true } }),
    sandbox,
    cwd: cleanDir,
    log: () => {},
  });
  expect(result.configuredGates).toBe(1);
  const cov = result.evidence.find((e) => e.stage === "coverage");
  expect(cov?.status).toBe("error");
  expect(String(cov?.details?.reason)).toContain("no command configured");
});

test("ai-review enabled without a base ref → error evidence (diff cannot be produced)", async () => {
  const result = await runConfiguredGates({
    config: configWith({ aiReview: { enabled: true } }),
    sandbox,
    cwd: cleanDir,
    log: () => {},
  });
  expect(result.configuredGates).toBe(1);
  const ar = result.evidence.find((e) => e.stage === "ai-review");
  expect(ar?.status).toBe("error");
  expect(String(ar?.details?.reason)).toContain("requires a base ref");
});

// ── M4: advanced-tests stage + gate counting ────────────────────────────

test("advanced-tests stage runs and counts as configured", async () => {
  const result = await runConfiguredGates({
    config: configWith({ advanced: { command: "exit 5", kinds: ["mutation"] } }),
    sandbox,
    cwd: cleanDir,
    log: () => {},
  });
  expect(result.configuredGates).toBe(1);
  const adv = result.evidence.find((e) => e.stage === "advanced-tests");
  expect(adv?.status).toBe("fail");
  expect(adv?.exitCode).toBe(5);
});

test("countConfiguredGates counts command stages and enabled mandated gates only", () => {
  const config = configWith({
    tests: { command: "x" },
    advanced: { command: "y" },
    security: { enabled: true },
    coverage: { enabled: true, command: "z" },
  });
  // tests + advanced + security + coverage = 4 (aiReview not enabled).
  expect(countConfiguredGates(config)).toBe(4);
  // Disabled stages never count; hooks are not a mandated category.
  expect(countConfiguredGates(configWith({}))).toBe(0);
  expect(countConfiguredGates(configWith({ security: { enabled: false } }))).toBe(0);
});

// ── A7: runtime command guards (hand-built configs) ────────────────────

test("no-op command → error evidence, never runs (fail-closed guard)", async () => {
  const logs: string[] = [];
  const result = await runConfiguredGates({
    config: configWith({ tests: { command: "echo ok" } }),
    sandbox,
    cwd: cleanDir,
    log: (m) => logs.push(m),
  });
  const t = byStage(result.evidence)["tests"];
  expect(t?.status).toBe("error");
  expect(String(t?.details?.reason)).toContain("no-op");
  expect(t?.exitCode).toBeUndefined(); // the command never ran
  expect(logs.some((l) => l.includes("rejected — no-op"))).toBe(true);
});

test("advanced-tests without declared kinds → error evidence (unverifiable claim)", async () => {
  const result = await runConfiguredGates({
    config: configWith({ advanced: { command: "bun run test:fuzz" } }),
    sandbox,
    cwd: cleanDir,
    log: () => {},
  });
  const adv = result.evidence.find((e) => e.stage === "advanced-tests");
  expect(adv?.status).toBe("error");
  expect(String(adv?.details?.reason)).toContain("kinds");
});

test("advanced-tests with an invalid kind value → error evidence (hand-built guard)", async () => {
  const result = await runConfiguredGates({
    config: configWith({
      advanced: { command: "bun run test:fuzz", kinds: ["unit"] as unknown as AdvancedTestKind[] },
    }),
    sandbox,
    cwd: cleanDir,
    log: () => {},
  });
  const adv = result.evidence.find((e) => e.stage === "advanced-tests");
  expect(adv?.status).toBe("error");
  expect(String(adv?.details?.reason)).toContain("kinds");
});

// ── A2: runtime verification wiring ─────────────────────────────────────

test("runtime disabled → skip evidence; not counted as configured", async () => {
  const result = await runConfiguredGates({
    config: configWith({ runtime: { enabled: false } }),
    sandbox,
    cwd: cleanDir,
    log: () => {},
  });
  expect(result.configuredGates).toBe(0);
  const rt = result.evidence.find((e) => e.stage === "runtime");
  expect(rt?.status).toBe("skip");
  expect(rt?.details?.reason).toContain("not enabled");
});

test("runtime enabled under docker sandbox → error fail-closed (refuses rather than silently skipping)", async () => {
  const logs: string[] = [];
  const result = await runConfiguredGates({
    config: configWith({
      runtime: {
        enabled: true,
        launch: "bun run serve",
        ready: { type: "http", url: "http://127.0.0.1:3000/health" },
      },
    }),
    sandbox: { mode: "docker", network: "none" },
    cwd: cleanDir,
    log: (m) => logs.push(m),
  });
  expect(result.configuredGates).toBe(1);
  const rt = result.evidence.find((e) => e.stage === "runtime");
  expect(rt?.status).toBe("error");
  expect(String(rt?.details?.reason)).toContain("sandbox.mode");
  expect(logs.some((l) => l.startsWith("▶ runtime:"))).toBe(true);
});

test("countConfiguredGates counts an enabled runtime gate", () => {
  const config = configWith({
    runtime: { enabled: true, launch: "x", ready: { type: "http", url: "http://127.0.0.1:1/" } },
  });
  expect(countConfiguredGates(config)).toBe(1);
  expect(countConfiguredGates(configWith({ runtime: { enabled: false } }))).toBe(0);
});

// ── A4: gate-set floor ──────────────────────────────────────────────────

test("checkGateFloor: security + a behavior verification meets the floor", () => {
  // tests command + security.
  expect(checkGateFloor(configWith({ tests: { command: "x" }, security: { enabled: true } }))).toEqual({ ok: true });
  // runtime enabled + security (behavior via the runtime gate).
  expect(checkGateFloor(configWith({ security: { enabled: true }, runtime: { enabled: true } }))).toEqual({ ok: true });
  // both behavior channels + security.
  expect(
    checkGateFloor(configWith({ tests: { command: "x" }, runtime: { enabled: true }, security: { enabled: true } })),
  ).toEqual({ ok: true });
});

test("checkGateFloor: the coverage gate counts as behavior verification", () => {
  // coverage runs the suite with instrumentation → it verifies behavior.
  expect(
    checkGateFloor(
      configWith({ coverage: { enabled: true, command: "bun test --coverage" }, security: { enabled: true } }),
    ),
  ).toEqual({ ok: true });
  // coverage without a security scan is still below the floor (no secrets check).
  const r = checkGateFloor(configWith({ coverage: { enabled: true, command: "bun test --coverage" } }));
  expect(r.ok).toBe(false);
  if (r.ok) throw new Error("expected floor failure");
  expect(r.reason).toContain("security scan not enabled");
});

test("checkGateFloor: behavior verification without security is below the floor", () => {
  const r = checkGateFloor(configWith({ tests: { command: "x" } }));
  expect(r.ok).toBe(false);
  if (r.ok) throw new Error("expected floor failure");
  expect(r.reason).toContain("security scan not enabled");
});

test("checkGateFloor: security without any behavior verification is below the floor", () => {
  const r = checkGateFloor(configWith({ security: { enabled: true } }));
  expect(r.ok).toBe(false);
  if (r.ok) throw new Error("expected floor failure");
  expect(r.reason).toContain("no behavior verification");
});

test("checkGateFloor: lint-only / empty config is below the floor (neither secrets nor behavior)", () => {
  const lintOnly = checkGateFloor(configWith({ lint: { command: "x" }, typecheck: { command: "y" } }));
  expect(lintOnly.ok).toBe(false);
  if (lintOnly.ok) throw new Error("expected floor failure");
  expect(lintOnly.reason).toContain("no security scan and no behavior verification");
  const empty = checkGateFloor(configWith({}));
  expect(empty.ok).toBe(false);
  if (empty.ok) throw new Error("expected floor failure");
  expect(empty.reason).toContain("no security scan and no behavior verification");
});

test("checkGateFloor: security explicitly disabled is below the floor even with tests", () => {
  const r = checkGateFloor(configWith({ tests: { command: "x" }, security: { enabled: false } }));
  expect(r.ok).toBe(false);
  if (r.ok) throw new Error("expected floor failure");
  expect(r.reason).toContain("security scan not enabled");
});

// ── A3: task-adaptive gate selection ────────────────────────────────────

const repoDirs: string[] = [];
afterAll(() => {
  for (const d of repoDirs) rmSync(d, { recursive: true, force: true });
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed (${code}): ${stderr.trim()}`);
  return stdout;
}

/** A git repo on `main` with a base commit (app.ts); `change` commits a docs
 *  or code edit on top. Returns dir + base sha for use as baseRef. */
async function makeShapeRepo(change: "docs" | "code"): Promise<{ dir: string; baseSha: string }> {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-pipeline-git-"));
  repoDirs.push(dir);
  await git(dir, "init", "-b", "main");
  await git(dir, "config", "user.email", "shepherd@test.local");
  await git(dir, "config", "user.name", "Shepherd Test");
  await git(dir, "config", "commit.gpgsign", "false");
  writeFileSync(join(dir, "app.ts"), "export const a = 1;\n");
  await git(dir, "add", ".");
  await git(dir, "commit", "-m", "base");
  const baseSha = (await git(dir, "rev-parse", "HEAD")).trim();
  if (change === "docs") {
    writeFileSync(join(dir, "README.md"), "# hello\n");
  } else {
    writeFileSync(join(dir, "app.ts"), "export const a = 2;\n");
  }
  await git(dir, "add", ".");
  await git(dir, "commit", "-m", "change");
  // A valid docset (untracked harness state): docs-conformance's structure check
  // passes, and .shepherd/** is filtered out of the code-kind changed-file count.
  writeDocset(dir);
  return { dir, baseSha };
}

const FULL_GATES: ShepherdConfig["gates"] = {
  tests: { command: "bun --version" },
  lint: { command: "exit 9" },
  typecheck: { command: "exit 9" },
  build: { command: "exit 9" },
  advanced: { command: "exit 9", kinds: ["mutation"] },
  coverage: { enabled: true, command: "echo 'Lines: 10%'", minOverall: 80 },
  aiReview: { enabled: true },
  runtime: { enabled: true, launch: "bun run serve", ready: { type: "http", url: "http://127.0.0.1:3000/health" } },
  security: { enabled: true },
};

test("docs-only change: tests + security run (the floor), every code gate adaptively skips", async () => {
  const { dir, baseSha } = await makeShapeRepo("docs");
  const logs: string[] = [];
  const result = await runConfiguredGates({
    config: configWith(FULL_GATES),
    sandbox,
    cwd: dir,
    log: (m) => logs.push(m),
    baseRef: baseSha,
  });
  // configuredGates counts the CONFIG, not the adaptive skips.
  expect(result.configuredGates).toBe(9);
  const stages = byStage(result.evidence);
  // The floor: tests and security actually ran.
  expect(stages["tests"]?.status).toBe("pass");
  expect(stages["security"]?.status).toBe("pass");
  // Every code gate: skip evidence with the adaptive reason.
  for (const stage of ["lint", "typecheck", "build", "advanced-tests", "coverage", "ai-review", "runtime"]) {
    expect(stages[stage]?.status, stage).toBe("skip");
    expect(String(stages[stage]?.details?.reason), stage).toContain("adaptive selection: docs-only change");
  }
  expect(logs.some((l) => l.startsWith("▶ selection: docs-only"))).toBe(true);
  expect(logs.some((l) => l.startsWith("▶ runtime: skipped"))).toBe(true);
  // The skipped gates' commands never ran — no fail evidence from them.
  expect(result.evidence.some((e) => e.status === "fail")).toBe(false);
  // Docs-driven (R4): docs-conformance is MANDATED — it runs even when every
  // code gate adaptively skips (it runs no commands), passes vacuously on a
  // docs-only change, and never counts toward configuredGates (still 9).
  expect(stages["docs-conformance"]?.status).toBe("pass");
  expect(stages["docs-conformance"]?.details?.codeFileCount).toBe(0);
  expect(logs.some((l) => l.startsWith("▶ docs-conformance:"))).toBe(true);
});

test("code change: every configured gate runs — no adaptive skips", async () => {
  const { dir, baseSha } = await makeShapeRepo("code");
  const logs: string[] = [];
  const result = await runConfiguredGates({
    config: configWith({
      tests: { command: "bun --version" },
      lint: { command: "exit 9" },
      typecheck: { command: "bun --version" },
    }),
    sandbox,
    cwd: dir,
    log: (m) => logs.push(m),
    baseRef: baseSha,
  });
  const stages = byStage(result.evidence);
  expect(stages["tests"]?.status).toBe("pass");
  expect(stages["lint"]?.status).toBe("fail");
  expect(stages["lint"]?.exitCode).toBe(9);
  expect(stages["typecheck"]?.status).toBe("pass");
  expect(logs.some((l) => l.startsWith("▶ selection: code"))).toBe(true);
  expect(result.evidence.some((e) => String(e.details?.reason ?? "").includes("adaptive"))).toBe(false);
});

test("uncommitted code edit on top of a docs commit → shape code, gates run (worktree layer)", async () => {
  const { dir, baseSha } = await makeShapeRepo("docs");
  // Uncommitted source edit — the gates run against the worktree, so the
  // shape must reflect it even though it is not committed.
  writeFileSync(join(dir, "app.ts"), "export const a = 3;\n");
  const result = await runConfiguredGates({
    config: configWith({ lint: { command: "exit 9" } }),
    sandbox,
    cwd: dir,
    log: () => {},
    baseRef: baseSha,
  });
  const lint = result.evidence.find((e) => e.stage === "lint");
  expect(lint?.status).toBe("fail"); // ran and failed — not adaptively skipped
  expect(String(lint?.details?.reason ?? "")).not.toContain("adaptive");
});

test("no baseRef → shape unknown: no adaptive skips (backward compatible)", async () => {
  const logs: string[] = [];
  const result = await runConfiguredGates({
    config: configWith({ tests: { command: "bun --version" }, lint: { command: "exit 9" } }),
    sandbox,
    cwd: cleanDir,
    log: (m) => logs.push(m),
  });
  const stages = byStage(result.evidence);
  expect(stages["lint"]?.status).toBe("fail"); // ran despite docs-unfriendly config
  expect(logs.some((l) => l.startsWith("▶ selection: unknown"))).toBe(true);
  expect(result.evidence.some((e) => String(e.details?.reason ?? "").includes("adaptive"))).toBe(false);
});
// ── Docs-driven development (R4): mandated docs-conformance wiring ────────

test("docs disabled → docs-conformance contributes skip evidence and never counts as configured", async () => {
  const result = await runConfiguredGates({
    config: configWith({ tests: { command: "bun --version" }, security: { enabled: true } }, DOCS_OFF),
    sandbox,
    cwd: cleanDir,
    log: () => {},
  });
  expect(result.configuredGates).toBe(2); // tests + security only — docs-conformance never counts
  const docsEv = result.evidence.find((e) => e.stage === "docs-conformance");
  expect(docsEv?.status).toBe("skip");
  expect(JSON.stringify(docsEv?.details?.reason)).toContain("docs enforcement not enabled");
});

test("docs enabled without a base ref → docs-conformance errors fail-closed (valid docset, changed files uncomputable)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-pipeline-docs-"));
  repoDirs.push(dir);
  writeDocset(dir);
  const result = await runConfiguredGates({
    config: configWith({ tests: { command: "bun --version" } }),
    sandbox,
    cwd: dir,
    log: () => {},
  });
  const docsEv = result.evidence.find((e) => e.stage === "docs-conformance");
  expect(docsEv?.status).toBe("error");
  expect(JSON.stringify(docsEv?.details?.reason)).toContain("base ref required");
  expect(result.configuredGates).toBe(1); // docs-conformance never counts toward configured gates
});

// ── Property-based test generation wiring (propertyGeneration gate) ──────

test("propertyGeneration disabled → contributes no evidence at all", async () => {
  const result = await runConfiguredGates({
    config: configWith({ propertyGeneration: { enabled: false } }),
    sandbox,
    cwd: cleanDir,
    log: () => {},
  });
  expect(result.configuredGates).toBe(0);
  expect(result.evidence.some((e) => e.stage === "property-generation")).toBe(false);
});

test("propertyGeneration enabled without a base ref → error evidence (diff cannot be produced)", async () => {
  const result = await runConfiguredGates({
    config: configWith({ propertyGeneration: { enabled: true } }),
    sandbox,
    cwd: cleanDir,
    log: () => {},
  });
  expect(result.configuredGates).toBe(1);
  const pg = result.evidence.find((e) => e.stage === "property-generation");
  expect(pg?.status).toBe("error");
  expect(String(pg?.details?.reason)).toContain("requires a base ref");
});

test("propertyGeneration enabled + docs-only change → adaptively skipped", async () => {
  const { dir, baseSha } = await makeShapeRepo("docs");
  const result = await runConfiguredGates({
    config: configWith({ propertyGeneration: { enabled: true } }),
    sandbox,
    cwd: dir,
    log: () => {},
    baseRef: baseSha,
  });
  expect(result.configuredGates).toBe(1);
  const pg = result.evidence.find((e) => e.stage === "property-generation");
  expect(pg?.status).toBe("skip");
  expect(String(pg?.details?.reason)).toContain("adaptive selection: docs-only change");
});

test("countConfiguredGates counts an enabled propertyGeneration gate", () => {
  expect(countConfiguredGates(configWith({ propertyGeneration: { enabled: true } }))).toBe(1);
  expect(countConfiguredGates(configWith({ propertyGeneration: { enabled: false } }))).toBe(0);
});

// ── Checkout-freeze tests ─────────────────────────────────────────────────

/**
 * Checkout-freeze captures verdict-relevant artifacts (diffText, changedLines,
 * changedFiles) BEFORE command stages run, passes them to read-only stages
 * (coverage, ai-review, propertygen, specconformance, docs-conformance), and
 * detects mutation after command stages by re-computing and comparing.
 */

test("checkout-freeze captures artifacts when baseRef is present", async () => {
  const { dir, baseSha } = await makeShapeRepo("code");
  const logs: string[] = [];
  await runConfiguredGates({
    config: configWith({ tests: { command: "exit 0" } }),
    sandbox,
    cwd: dir,
    log: (m) => logs.push(m),
    baseRef: baseSha,
  });
  // Freeze capture logged
  expect(logs.some((l) => l.includes("checkout-freeze: capturing verdict-relevant artifacts"))).toBe(true);
  // Mutation detection logged (no mutation in this test)
  expect(logs.some((l) => l.includes("checkout-freeze: verifying working tree coherence"))).toBe(true);
  expect(logs.some((l) => l.includes("checkout-freeze: working tree coherent"))).toBe(true);
});

test("checkout-freeze absent when baseRef is undefined", async () => {
  const logs: string[] = [];
  await runConfiguredGates({
    config: configWith({ tests: { command: "exit 0" } }),
    sandbox,
    cwd: cleanDir,
    log: (m) => logs.push(m),
    // baseRef NOT passed
  });
  // No freeze capture when baseRef absent
  expect(logs.some((l) => l.includes("checkout-freeze"))).toBe(false);
});

test("checkout-freeze detects mutation when command stage dirties the tree", async () => {
  const { dir, baseSha } = await makeShapeRepo("code");
  // Command that writes a new file (mutates the working tree)
  const result = await runConfiguredGates({
    config: configWith({
      tests: { command: "echo 'new content' > mutated.txt && exit 0" },
    }),
    sandbox,
    cwd: dir,
    log: () => {},
    baseRef: baseSha,
  });
  // Mutation detected → error evidence with checkout-freeze stage
  const cf = result.evidence.find((e) => e.stage === "checkout-freeze");
  expect(cf?.status).toBe("error");
  expect(String(cf?.details?.reason)).toContain("command stages mutated the working tree");
  // Clean up the mutated file
  rmSync(join(dir, "mutated.txt"), { force: true });
});

test("read-only stages judge frozen artifacts even when mutation detected", async () => {
  const { dir, baseSha } = await makeShapeRepo("code");
  // Coverage enabled + command that mutates the tree
  const result = await runConfiguredGates({
    config: configWith({
      tests: { command: "echo 'mutated' > extra.txt && exit 0" },
      coverage: { command: "bun test", enabled: true },
    }),
    sandbox,
    cwd: dir,
    log: () => {},
    baseRef: baseSha,
  });
  // Coverage stage should still run (judging frozen artifacts)
  const cov = result.evidence.find((e) => e.stage === "coverage");
  expect(cov?.status).toBeDefined(); // pass, fail, or error — it ran
  // Mutation detected
  const cf = result.evidence.find((e) => e.stage === "checkout-freeze");
  expect(cf?.status).toBe("error");
  // Clean up
  rmSync(join(dir, "extra.txt"), { force: true });
});

test("checkout-freeze does not false-positive on gitignored build artifacts", async () => {
  const { dir, baseSha } = await makeShapeRepo("code");
  // Create a .gitignore that ignores build artifacts
  writeFileSync(join(dir, ".gitignore"), "node_modules/\n*.log\n");
  // Command that creates a gitignored file (should NOT trigger mutation)
  const result = await runConfiguredGates({
    config: configWith({
      tests: { command: "mkdir -p node_modules && echo 'build artifact' > node_modules/cache.log && exit 0" },
    }),
    sandbox,
    cwd: dir,
    log: () => {},
    baseRef: baseSha,
  });
  // No mutation detected (gitignored files don't appear in the diff)
  const cf = result.evidence.find((e) => e.stage === "checkout-freeze");
  expect(cf).toBeUndefined(); // No error evidence → no mutation flagged
  // Clean up
  rmSync(join(dir, ".gitignore"), { force: true });
  rmSync(join(dir, "node_modules"), { recursive: true, force: true });
});
