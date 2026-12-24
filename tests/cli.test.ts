/**
 * CLI end-to-end tests — spawn `bun src/index.ts gate` against temp repos
 * (plain dirs and small git fixtures).
 *
 * Configs are report-only or provider-less, so the fix loop is doubly
 * inactive and NO API calls happen (every model-spending run requires
 * explicit user approval — this suite never spends).
 */

import { test, expect, afterAll } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadOverrides } from "../src/ci/overrides";
import { EXIT_CODES, EXIT_CONFIG_ERROR } from "../src/gates/verdict";
import { latestRunId, listRunIds, readRollout, rolloutPath } from "../src/sessions/rollout";
import type { GateVerdict, OverrideRecord, SessionEvent } from "../src/types";

const repoRoot = join(import.meta.dir, "..");
const tempDirs: string[] = [];

// Spawned gates inherit this environment. A base ref or spec belonging to the
// repo under test (the suite itself runs inside a gate) means nothing in a fixture.
// Fixtures have no base branch; inside Actions that alone would block a pass.
delete process.env.GITHUB_ACTIONS;
for (const name of ["SHEPHERD_BASE_SHA", "SHEPHERD_BASE_REF", "SHEPHERD_SPEC"]) delete process.env[name];

function makeRepo(configYaml: string): { dir: string; configPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-cli-"));
  tempDirs.push(dir);
  const configPath = join(dir, ".shepherd.yaml");
  // Docs enforcement is OFF in these fixtures unless the config states it:
  // they test gate/verdict behavior, not the docs-driven policy (docs has its
  // own suite below). Without this, the mandated docs-conformance stage fails
  // every fixture that carries no docset.
  const withDocs = configYaml.includes("docs:") ? configYaml : `${configYaml}\ndocs:\n  enabled: false\n`;
  writeFileSync(configPath, withDocs);
  return { dir, configPath };
}

afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

async function runGate(
  dir: string,
  configPath: string,
  extraArgs: string[] = [],
  env: Record<string, string | undefined> = { ...process.env },
): Promise<{ exitCode: number; stdout: string; stderr: string; verdict: GateVerdict }> {
  const proc = Bun.spawn(
    ["bun", join(repoRoot, "src/index.ts"), "gate", "--cwd", dir, "--config", configPath, "--sandbox", "local", ...extraArgs],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe", env },
  );
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const exitCode = await proc.exited;
  return { exitCode, stdout, stderr, verdict: JSON.parse(stdout) as GateVerdict };
}

/** Like runGate but returns raw stdout/stderr — for config-error paths where
 *  stdout carries no verdict JSON (the run exits before the pipeline). */
async function runGateRaw(
  dir: string,
  configPath: string,
  extraArgs: string[] = [],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(
    ["bun", join(repoRoot, "src/index.ts"), "gate", "--cwd", dir, "--config", configPath, "--sandbox", "local", ...extraArgs],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env } },
  );
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const exitCode = await proc.exited;
  return { exitCode, stdout, stderr };
}

/** Generic CLI runner for non-gate commands (override, audit). */
async function runCli(
  args: string[],
  env: Record<string, string | undefined> = { ...process.env },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["bun", join(repoRoot, "src/index.ts"), ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env,
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const exitCode = await proc.exited;
  return { exitCode, stdout, stderr };
}

test("fail verdict exits 1 and notes the fix loop was skipped in report-only", async () => {
  const { dir, configPath } = makeRepo(`gates:\n  tests:\n    command: "exit 7"\n`);
  const { exitCode, verdict, stderr } = await runGate(dir, configPath);
  expect(exitCode).toBe(EXIT_CODES.fail);
  expect(verdict.verdict).toBe("fail");
  expect(verdict.runId.length > 0).toBe(true);
  expect(verdict.reason).toContain('auto-fix skipped: enforcement is "report-only"');
  expect(stderr).toContain("shepherd gate");
});

test("--no-fix disables the fix loop path entirely", async () => {
  const { dir, configPath } = makeRepo(`gates:\n  tests:\n    command: "exit 7"\n`);
  const { exitCode, verdict } = await runGate(dir, configPath, ["--no-fix"]);
  expect(exitCode).toBe(EXIT_CODES.fail);
  expect(verdict.verdict).toBe("fail");
  expect(verdict.reason ?? "").not.toContain("auto-fix");
});

test("passing gates exit 0 with a full verdict document", async () => {
  const { dir, configPath } = makeRepo(`gates:\n  tests:\n    command: "bun --version"\n  security:\n    enabled: true\n`);
  const { exitCode, verdict } = await runGate(dir, configPath);
  expect(exitCode).toBe(EXIT_CODES.pass);
  expect(verdict.verdict).toBe("pass");
  expect(verdict.runId).toBeTruthy();
  expect(verdict.evidence.some((e) => e.stage === "tests" && e.status === "pass")).toBe(true);
});

test("gate emits the verbatim VERDICT line on stderr — stdout stays jq-pure JSON", async () => {
  const ok = makeRepo(`gates:\n  tests:\n    command: "bun --version"\n  security:\n    enabled: true\n`);
  const pass = await runGate(ok.dir, ok.configPath);
  expect(pass.exitCode).toBe(EXIT_CODES.pass);
  expect(pass.stderr).toContain("VERDICT: pass");
  const bad = makeRepo(`gates:\n  tests:\n    command: "exit 7"\n`);
  const fail = await runGate(bad.dir, bad.configPath);
  expect(fail.exitCode).toBe(EXIT_CODES.fail);
  expect(fail.stderr).toContain("VERDICT: fail");
  // needs-human: a missing spec file routes the run to a human — same verbatim line.
  const env: Record<string, string | undefined> = { ...process.env, SHEPHERD_SPEC: "no-such-spec" };
  const human = await runGate(ok.dir, ok.configPath, [], env);
  expect(human.exitCode).toBe(EXIT_CODES["needs-human"]);
  expect(human.stderr).toContain("VERDICT: needs-human");
});

test("--json-out writes the verdict file", async () => {
  const { dir, configPath } = makeRepo(`gates:\n  tests:\n    command: "bun --version"\n  security:\n    enabled: true\n`);
  const out = join(dir, "verdict.json");
  const { exitCode } = await runGate(dir, configPath, ["--json-out", out]);
  expect(exitCode).toBe(EXIT_CODES.pass);
  const written = (await Bun.file(out).json()) as GateVerdict;
  expect(written.verdict).toBe("pass");
  expect(written.runId).toBeTruthy();
});

test("enforce mode with no providers keeps fail and says why", async () => {
  const { dir, configPath } = makeRepo(`enforcement: enforce\ngates:\n  tests:\n    command: "exit 7"\n`);
  const { exitCode, verdict } = await runGate(dir, configPath);
  expect(exitCode).toBe(EXIT_CODES.fail);
  expect(verdict.verdict).toBe("fail");
  expect(verdict.reason).toContain("auto-fix unavailable: no providers configured");
});

test("enforce mode with a provider but no API key keeps fail and names the env var", async () => {
  const { dir, configPath } = makeRepo(
    `enforcement: enforce\nproviders:\n  anthropic:\n    apiKeyEnv: SHEPHERD_TEST_KEY\ngates:\n  tests:\n    command: "exit 7"\n`,
  );
  const env = { ...process.env };
  delete env["SHEPHERD_TEST_KEY"];
  const { exitCode, verdict } = await runGate(dir, configPath, [], env);
  expect(exitCode).toBe(EXIT_CODES.fail);
  expect(verdict.verdict).toBe("fail");
  expect(verdict.reason).toContain("SHEPHERD_TEST_KEY is not set");
});

// ── A4: gate-set floor ──────────────────────────────────────────────────

test("below-floor config (behavior without security) → pass downgraded to needs-human", async () => {
  // tests command passes, but no security scan → below the floor.
  const { dir, configPath } = makeRepo(`gates:\n  tests:\n    command: "bun --version"\n`);
  const { exitCode, verdict } = await runGate(dir, configPath);
  expect(exitCode).toBe(EXIT_CODES["needs-human"]);
  expect(verdict.verdict).toBe("needs-human");
  expect(verdict.reason).toContain("gate-set floor not met");
  expect(verdict.reason).toContain("security scan not enabled");
  // The gates still ran and passed — the floor is a config-shape verdict, not a gate failure.
  expect(verdict.evidence.some((e) => e.stage === "tests" && e.status === "pass")).toBe(true);
});

test("security-only config (no behavior verification) → needs-human with the behavior reason", async () => {
  const { dir, configPath } = makeRepo(`gates:\n  security:\n    enabled: true\n`);
  const { exitCode, verdict } = await runGate(dir, configPath);
  expect(exitCode).toBe(EXIT_CODES["needs-human"]);
  expect(verdict.verdict).toBe("needs-human");
  expect(verdict.reason).toContain("gate-set floor not met");
  expect(verdict.reason).toContain("no behavior verification");
});

test("floor-met config (tests + security) → pass is unaffected", async () => {
  const { dir, configPath } = makeRepo(`gates:\n  tests:\n    command: "bun --version"\n  security:\n    enabled: true\n`);
  const { exitCode, verdict } = await runGate(dir, configPath);
  expect(exitCode).toBe(EXIT_CODES.pass);
  expect(verdict.verdict).toBe("pass");
  expect(verdict.reason ?? "").not.toContain("gate-set floor");
});

// ── A6: security sast end-to-end ────────────────────────────────────────

test("security sast runs under the sandbox and a failing scanner fails the gate", async () => {
  const { dir, configPath } = makeRepo(
    `gates:\n  tests:\n    command: "bun --version"\n  security:\n    enabled: true\n    sast: "exit 1"\n`,
  );
  const { exitCode, verdict } = await runGate(dir, configPath);
  expect(exitCode).toBe(EXIT_CODES.fail);
  expect(verdict.verdict).toBe("fail");
  const sec = verdict.evidence.find((e) => e.stage === "security");
  expect(sec?.status).toBe("fail");
  const sast = sec?.details?.sast as { exitCode?: number } | undefined;
  expect(sast?.exitCode).toBe(1);
});

test("security sast passing → gate passes (floor met, scanner clean)", async () => {
  const { dir, configPath } = makeRepo(
    `gates:\n  tests:\n    command: "bun --version"\n  security:\n    enabled: true\n    sast: "exit 0"\n`,
  );
  const { exitCode, verdict } = await runGate(dir, configPath);
  expect(exitCode).toBe(EXIT_CODES.pass);
  expect(verdict.verdict).toBe("pass");
  const sec = verdict.evidence.find((e) => e.stage === "security");
  expect(sec?.status).toBe("pass");
});

// ── A7: audit slot + command validation end-to-end ──────────────────────

test("dependency audit runs in the security slot — failing audit fails the gate", async () => {
  const { dir, configPath } = makeRepo(
    `gates:\n  tests:\n    command: "bun --version"\n  security:\n    enabled: true\n    audit: "exit 1"\n`,
  );
  const { exitCode, verdict } = await runGate(dir, configPath);
  expect(exitCode).toBe(EXIT_CODES.fail);
  expect(verdict.verdict).toBe("fail");
  const sec = verdict.evidence.find((e) => e.stage === "security");
  expect(sec?.status).toBe("fail");
  const audit = sec?.details?.audit as { exitCode?: number } | undefined;
  expect(audit?.exitCode).toBe(1);
});

test("dependency audit passing → gate passes (floor met, audit clean)", async () => {
  const { dir, configPath } = makeRepo(
    `gates:\n  tests:\n    command: "bun --version"\n  security:\n    enabled: true\n    audit: "exit 0"\n`,
  );
  const { exitCode, verdict } = await runGate(dir, configPath);
  expect(exitCode).toBe(EXIT_CODES.pass);
  const sec = verdict.evidence.find((e) => e.stage === "security");
  expect(sec?.status).toBe("pass");
});

test("advanced stage with declared kinds runs and reports", async () => {
  const { dir, configPath } = makeRepo(
    `gates:\n  tests:\n    command: "bun --version"\n  security:\n    enabled: true\n  advanced:\n    command: "exit 0"\n    kinds: ["fuzz", "property"]\n`,
  );
  const { exitCode, verdict } = await runGate(dir, configPath);
  expect(exitCode).toBe(EXIT_CODES.pass);
  const adv = verdict.evidence.find((e) => e.stage === "advanced-tests");
  expect(adv?.status).toBe("pass");
  expect(adv?.exitCode).toBe(0);
});

test("A7 validation: no-op command gate → config error exit 3 (fail-closed at load)", async () => {
  const { dir, configPath } = makeRepo(`gates:\n  tests:\n    command: "echo ok"\n`);
  const { exitCode, stderr } = await runGateRaw(dir, configPath);
  expect(exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(stderr).toContain("config error");
  expect(stderr).toContain("no-op command");
});

test("A7 validation: advanced without declared kinds → config error exit 3", async () => {
  const { dir, configPath } = makeRepo(`gates:\n  advanced:\n    command: "bun run test:fuzz"\n`);
  const { exitCode, stderr } = await runGateRaw(dir, configPath);
  expect(exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(stderr).toContain("config error");
  expect(stderr).toContain("kinds");
});

// ── M3: coverage gate end-to-end ────────────────────────────────────────

test("coverage above threshold exits 0", async () => {
  const { dir, configPath } = makeRepo(
    `gates:\n  coverage:\n    enabled: true\n    command: "echo 'Lines: 91.5%'"  \n    minOverall: 80\n  security:\n    enabled: true\n`,
  );
  const { exitCode, verdict } = await runGate(dir, configPath);
  expect(exitCode).toBe(EXIT_CODES.pass);
  expect(verdict.verdict).toBe("pass");
  const cov = verdict.evidence.find((e) => e.stage === "coverage");
  expect(cov?.status).toBe("pass");
  expect(cov?.details?.overall).toBe(91.5);
});

test("coverage below threshold exits 1", async () => {
  const { dir, configPath } = makeRepo(
    `gates:\n  coverage:\n    enabled: true\n    command: "echo 'Lines: 50%'"  \n    minOverall: 80\n`,
  );
  const { exitCode, verdict } = await runGate(dir, configPath);
  expect(exitCode).toBe(EXIT_CODES.fail);
  expect(verdict.verdict).toBe("fail");
  const cov = verdict.evidence.find((e) => e.stage === "coverage");
  expect(cov?.status).toBe("fail");
});

// ── M3: git fixture for diff-dependent gates ─────────────────────────────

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

/** A git repo on `main` with a base commit and one change commit. The change
 *  is a CODE file (app.ts) — a docs-only change would be adaptively selected
 *  (A3) and skip ai-review, which is not what these tests exercise. */
async function makeGitRepo(): Promise<{ dir: string; configPath: string; baseSha: string }> {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-cli-git-"));
  tempDirs.push(dir);
  const configPath = join(dir, ".shepherd.yaml");
  await git(dir, "init", "-b", "main");
  await git(dir, "config", "user.email", "shepherd@test.local");
  await git(dir, "config", "user.name", "Shepherd Test");
  await git(dir, "config", "commit.gpgsign", "false");
  writeFileSync(join(dir, "app.ts"), "export const a = 1;\n");
  await git(dir, "add", ".");
  await git(dir, "commit", "-m", "base");
  const baseSha = (await git(dir, "rev-parse", "HEAD")).trim();
  writeFileSync(join(dir, "app.ts"), "export const a = 2;\n");
  await git(dir, "add", ".");
  await git(dir, "commit", "-m", "change");
  return { dir, configPath, baseSha };
}

test("aiReview enabled with no providers routes to needs-human (exit 2)", async () => {
  const { dir, configPath, baseSha } = await makeGitRepo();
  writeFileSync(configPath, `gates:\n  aiReview:\n    enabled: true\ndocs:\n  enabled: false\n`);
  const env: Record<string, string | undefined> = { ...process.env, SHEPHERD_BASE_SHA: baseSha };
  delete env["SHEPHERD_SPEC"];
  const { exitCode, verdict } = await runGate(dir, configPath, [], env);
  expect(exitCode).toBe(EXIT_CODES["needs-human"]);
  expect(verdict.verdict).toBe("needs-human");
  const ar = verdict.evidence.find((e) => e.stage === "ai-review");
  expect(ar?.status).toBe("error");
  expect(JSON.stringify(ar?.details?.reason)).toContain("no providers configured");
});

// ── M3: change-spec (SHEPHERD_SPEC) ─────────────────────────────────────

const VALID_SPEC = `# Add rate limiting

## Goal
Limit API requests per user to prevent abuse.

## Requirements
- R1: The limiter tracks requests per user id.

## Out of scope
- docs/

## Expected places
- \`src/limiter.ts\`

## Acceptance checks
- A1: Over-limit requests return 429.

## Risks
False positives under shared NAT.
`;

test("SHEPHERD_SPEC naming a missing spec → ingest error → needs-human (exit 2)", async () => {
  const { dir, configPath } = makeRepo(`gates:\n  tests:\n    command: "bun --version"\n  security:\n    enabled: true\n`);
  const env: Record<string, string | undefined> = { ...process.env, SHEPHERD_SPEC: "no-such-spec" };
  const { exitCode, verdict } = await runGate(dir, configPath, [], env);
  expect(exitCode).toBe(EXIT_CODES["needs-human"]);
  expect(verdict.verdict).toBe("needs-human");
  const ingest = verdict.evidence.find((e) => e.stage === "ingest");
  expect(ingest?.status).toBe("error");
  expect(JSON.stringify(ingest?.details?.specError)).toContain("not found");
});

test("SHEPHERD_SPEC with a valid worktree spec → ingest pass; conformance needs a base ref (needs-human)", async () => {
  const { dir, configPath } = makeRepo(`gates:\n  tests:\n    command: "bun --version"\n  security:\n    enabled: true\n`);
  const specDir = join(dir, ".shepherd", "specs");
  mkdirSync(specDir, { recursive: true });
  writeFileSync(join(specDir, "rate-limit.md"), VALID_SPEC);
  const env = { ...process.env, SHEPHERD_SPEC: "rate-limit" };
  const { exitCode, verdict } = await runGate(dir, configPath, [], env);
  // A8: the spec loaded, but conformance cannot compute the changed files
  // without a base ref — fail-closed to needs-human rather than silently
  // skipping. (makeRepo is a plain dir, so no base ref is detectable.)
  expect(exitCode).toBe(EXIT_CODES["needs-human"]);
  expect(verdict.verdict).toBe("needs-human");
  const ingest = verdict.evidence.find((e) => e.stage === "ingest");
  expect(ingest?.status).toBe("pass");
  const spec = ingest?.details?.spec as Record<string, unknown> | undefined;
  expect(spec?.id).toBe("rate-limit");
  expect(spec?.source).toBe("worktree");
  const conf = verdict.evidence.find((e) => e.stage === "spec-conformance");
  expect(conf?.status).toBe("error");
  expect(JSON.stringify(conf?.details?.reason)).toContain("base ref required");
});

// ── A8: spec conformance + native `Spec:` extraction (GITHUB_EVENT_PATH) ──

/** A git repo whose BASE commit carries the config and the spec file, so
 *  loadSpec reads the spec from the base ref (tamper-proof) and nothing
 *  untracked pollutes the changed-file set conformance judges. The change
 *  commit modifies app.ts. */
async function makeSpecRepo(
  configYaml: string,
  specText: string,
  specId: string,
): Promise<{ dir: string; configPath: string; baseSha: string }> {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-cli-spec-"));
  tempDirs.push(dir);
  const configPath = join(dir, ".shepherd.yaml");
  await git(dir, "init", "-b", "main");
  await git(dir, "config", "user.email", "shepherd@test.local");
  await git(dir, "config", "user.name", "Shepherd Test");
  await git(dir, "config", "commit.gpgsign", "false");
  // Docs enforcement off unless the config states it — these fixtures test
  // spec-conformance, and the mandated docs-conformance stage would otherwise
  // fail them for carrying no docset.
  const withDocs = configYaml.includes("docs:") ? configYaml : `${configYaml}\ndocs:\n  enabled: false\n`;
  writeFileSync(configPath, withDocs);
  const specDir = join(dir, ".shepherd", "specs");
  mkdirSync(specDir, { recursive: true });
  writeFileSync(join(specDir, `${specId}.md`), specText);
  writeFileSync(join(dir, "app.ts"), "export const a = 1;\n");
  await git(dir, "add", ".");
  await git(dir, "commit", "-m", "base");
  const baseSha = (await git(dir, "rev-parse", "HEAD")).trim();
  writeFileSync(join(dir, "app.ts"), "export const a = 2;\n");
  await git(dir, "add", ".");
  await git(dir, "commit", "-m", "change");
  return { dir, configPath, baseSha };
}

/** An event JSON file OUTSIDE the repo — untracked files inside the repo
 *  would pollute the changed set conformance judges. */
function makeEvent(body: string | null): string {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-cli-event-"));
  tempDirs.push(dir);
  const path = join(dir, "event.json");
  writeFileSync(path, JSON.stringify({ pull_request: { body } }));
  return path;
}

const APP_SPEC = `# App change

## Goal
Bump the app constant.

## Requirements
- R1: app.ts exports a.

## Out of scope
- legacy/

## Expected places
- \`app.ts\`

## Acceptance checks
- A1: a is 2.

## Risks
None.
`;

const FORBID_SPEC = `# Forbidden

## Goal
Do not touch the app.

## Requirements
- R1: Keep the app untouched.

## Out of scope
- \`app.ts\`

## Expected places
- \`src/other.ts\`

## Acceptance checks
- A1: nothing changes.

## Risks
None.
`;

const OTHER_SPEC = `# Other work

## Goal
Work elsewhere.

## Requirements
- R1: Touch src/other.ts.

## Out of scope
- legacy/

## Expected places
- \`src/other.ts\`

## Acceptance checks
- A1: done.

## Risks
None.
`;

test("A8: `Spec: <id>` line in the PR description is extracted natively → conformance pass (exit 0)", async () => {
  const { dir, configPath, baseSha } = await makeSpecRepo(PASS_CONFIG, APP_SPEC, "app-change");
  const eventPath = makeEvent("Bumps the constant.\nSpec: app-change\n");
  const env: Record<string, string | undefined> = { ...process.env, SHEPHERD_BASE_SHA: baseSha, GITHUB_EVENT_PATH: eventPath };
  delete env["SHEPHERD_SPEC"];
  const { exitCode, verdict } = await runGate(dir, configPath, [], env);
  expect(exitCode).toBe(EXIT_CODES.pass);
  const ingest = verdict.evidence.find((e) => e.stage === "ingest");
  expect(ingest?.status).toBe("pass");
  const spec = ingest?.details?.spec as Record<string, unknown> | undefined;
  expect(spec?.id).toBe("app-change");
  expect(spec?.source).toBe("base"); // read from the base ref — tamper-proof
  const conf = verdict.evidence.find((e) => e.stage === "spec-conformance");
  expect(conf?.status).toBe("pass"); // app.ts is an expected place → linked
});

test("A8: a malformed `Spec:` line in the PR description → ingest error → needs-human (exit 2)", async () => {
  const { dir, configPath, baseSha } = await makeSpecRepo(PASS_CONFIG, APP_SPEC, "app-change");
  const eventPath = makeEvent("Something.\nSpec: Bad ID\n");
  const env: Record<string, string | undefined> = { ...process.env, SHEPHERD_BASE_SHA: baseSha, GITHUB_EVENT_PATH: eventPath };
  delete env["SHEPHERD_SPEC"];
  const { exitCode, verdict } = await runGate(dir, configPath, [], env);
  expect(exitCode).toBe(EXIT_CODES["needs-human"]);
  expect(verdict.verdict).toBe("needs-human");
  const ingest = verdict.evidence.find((e) => e.stage === "ingest");
  expect(ingest?.status).toBe("error");
  // The report shows the accepted form so the author can fix the line.
  expect(JSON.stringify(ingest?.details?.specError)).toContain("Spec: <id>");
});

test("A8: touching an out-of-scope file → spec-conformance fail → verdict fail (exit 1)", async () => {
  const { dir, configPath, baseSha } = await makeSpecRepo(PASS_CONFIG, FORBID_SPEC, "forbid");
  const env: Record<string, string | undefined> = { ...process.env, SHEPHERD_SPEC: "forbid", SHEPHERD_BASE_SHA: baseSha };
  const { exitCode, verdict } = await runGate(dir, configPath, [], env);
  expect(exitCode).toBe(EXIT_CODES.fail);
  expect(verdict.verdict).toBe("fail");
  const conf = verdict.evidence.find((e) => e.stage === "spec-conformance");
  expect(conf?.status).toBe("fail");
  expect(conf?.details?.violations).toContain("app.ts");
  expect(verdict.reason).toContain("spec-conformance: fail");
});

test("A8: a changed file the spec does not account for → needs-human (exit 2)", async () => {
  const { dir, configPath, baseSha } = await makeSpecRepo(PASS_CONFIG, OTHER_SPEC, "other-work");
  const env: Record<string, string | undefined> = { ...process.env, SHEPHERD_SPEC: "other-work", SHEPHERD_BASE_SHA: baseSha };
  const { exitCode, verdict } = await runGate(dir, configPath, [], env);
  expect(exitCode).toBe(EXIT_CODES["needs-human"]);
  const conf = verdict.evidence.find((e) => e.stage === "spec-conformance");
  expect(conf?.status).toBe("error");
  expect(conf?.details?.unlinkedCount).toBe(1);
  expect(JSON.stringify(conf?.details?.reason)).toContain("no mechanical link");
});

// ── M4: durable rollout, audit/replay, overrides, hooks ─────────────────

interface AuditReport {
  ok: boolean;
  runId: string;
  eventCount: number;
  checks: Array<{ name: string; ok: boolean; detail: string }>;
  recordedVerdict: string | null;
  replayedVerdict: string | null;
  overrideApplied?: OverrideRecord;
}

const PASS_CONFIG = `gates:\n  tests:\n    command: "bun --version"\n  security:\n    enabled: true\n`;
const FAIL_CONFIG = `gates:\n  tests:\n    command: "exit 7"\n`;

test("gate writes a durable rollout ending with the terminal verdict document", async () => {
  const { dir, configPath } = makeRepo(PASS_CONFIG);
  const { exitCode, verdict } = await runGate(dir, configPath);
  expect(exitCode).toBe(EXIT_CODES.pass);

  const runIds = listRunIds(dir);
  expect(runIds).toHaveLength(1);
  const runId = runIds[0];
  if (runId === undefined) throw new Error("no rollout written");
  const read = readRollout(dir, runId);
  if (!read.ok) throw new Error(read.error);
  expect(read.events[0]?.type).toBe("gate.started");
  const last = read.events[read.events.length - 1];
  expect(last?.type).toBe("verdict");
  if (last === undefined || last.type !== "verdict") throw new Error("last event is not the verdict");
  // The terminal event carries the full document — same run, same verdict as stdout.
  expect(last.document.runId).toBe(verdict.runId);
  expect(last.document.verdict).toBe(verdict.verdict);
  expect(last.document.evidence).toEqual(verdict.evidence);
});

test("audit --latest verifies a clean pass run (exit 0, every check ok)", async () => {
  const { dir, configPath } = makeRepo(PASS_CONFIG);
  const gate = await runGate(dir, configPath);
  const audit = await runCli(["audit", "--latest", "--cwd", dir]);
  expect(audit.exitCode).toBe(0);
  const report = JSON.parse(audit.stdout) as AuditReport;
  expect(report.ok).toBe(true);
  expect(report.runId).toBe(gate.verdict.runId);
  expect(report.recordedVerdict).toBe("pass");
  expect(report.checks.every((c) => c.ok)).toBe(true);
  expect(report.checks.map((c) => c.name)).toEqual([
    "rollout-readable",
    "first-event",
    "runid-consistent",
    "terminal-verdict",
    "verdict-document",
    "head-sha-consistent",
    "replay-matches",
  ]);
});

test("corrupted rollout line → audit exit 3 (append-only history is the trust anchor)", async () => {
  const { dir, configPath } = makeRepo(PASS_CONFIG);
  await runGate(dir, configPath);
  const runId = latestRunId(dir);
  if (runId === null) throw new Error("no rollout written");
  appendFileSync(rolloutPath(dir, runId), "corrupted-not-json\n");

  const audit = await runCli(["audit", "--latest", "--cwd", dir]);
  expect(audit.exitCode).toBe(EXIT_CONFIG_ERROR);
  const report = JSON.parse(audit.stdout) as AuditReport;
  expect(report.ok).toBe(false);
  expect(report.checks[0]?.name).toBe("rollout-readable");
  expect(report.checks[0]?.ok).toBe(false);
});

test("tampered fail→pass verdict document → audit catches the replay mismatch (exit 3)", async () => {
  const { dir, configPath } = makeRepo(FAIL_CONFIG);
  const gate = await runGate(dir, configPath);
  expect(gate.exitCode).toBe(EXIT_CODES.fail);

  // Flip the terminal document's verdict to pass — the evidence still says fail.
  const runId = latestRunId(dir);
  if (runId === null) throw new Error("no rollout written");
  const path = rolloutPath(dir, runId);
  const lines = readFileSync(path, "utf8").split("\n").filter((l) => l.trim() !== "");
  const lastLine = lines[lines.length - 1];
  if (lastLine === undefined) throw new Error("empty rollout");
  const event = JSON.parse(lastLine) as { type: string; verdict?: string; document?: { verdict?: string } };
  expect(event.type).toBe("verdict");
  event.verdict = "pass";
  if (event.document !== undefined) event.document.verdict = "pass";
  lines[lines.length - 1] = JSON.stringify(event);
  writeFileSync(path, `${lines.join("\n")}\n`);

  const audit = await runCli(["audit", "--latest", "--cwd", dir]);
  expect(audit.exitCode).toBe(EXIT_CONFIG_ERROR);
  const report = JSON.parse(audit.stdout) as AuditReport;
  expect(report.ok).toBe(false);
  // Only PASS is a trust claim — the replay must earn it, and this one doesn't.
  expect(report.checks.filter((c) => !c.ok).map((c) => c.name)).toEqual(["replay-matches"]);
  expect(report.recordedVerdict).toBe("pass");
  expect(report.replayedVerdict).toBe("fail");
});

test("audit validation: no runs / invalid run id / missing flags → exit 3", async () => {
  const { dir } = makeRepo(PASS_CONFIG);
  const noRuns = await runCli(["audit", "--latest", "--cwd", dir]);
  expect(noRuns.exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(noRuns.stderr).toContain("no runs found");

  const badId = await runCli(["audit", "--run", "not-a-uuid", "--cwd", dir]);
  expect(badId.exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(badId.stderr).toContain("invalid run id");

  const noFlag = await runCli(["audit", "--cwd", dir]);
  expect(noFlag.exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(noFlag.stderr).toContain("usage: shepherd audit");
});

// ── M4: override command ─────────────────────────────────────────────────

const SHA = "1234567890abcdef1234567890abcdef12345678"; // 40 hex chars
const APPROVERS_CONFIG = `gates:\n  tests:\n    command: "exit 7"\napprovers:\n  - alice\n`;

test("override rejects missing sha / bad sha / empty reason / missing approver", async () => {
  const { dir, configPath } = makeRepo(APPROVERS_CONFIG);
  const base = ["override", "--cwd", dir, "--config", configPath];

  const missingSha = await runCli(base);
  expect(missingSha.exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(missingSha.stderr).toContain("usage: shepherd override");

  const badSha = await runCli([...base, "not-a-sha", "some reason", "--approver", "alice"]);
  expect(badSha.exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(badSha.stderr).toContain("invalid sha");

  const noReason = await runCli([...base, SHA, "--approver", "alice"]);
  expect(noReason.exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(noReason.stderr).toContain("requires a reason");

  const noApprover = await runCli([...base, SHA, "flaky", "test"]);
  expect(noApprover.exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(noApprover.stderr).toContain("--approver");
});

test("override rejects unlisted approvers and a config without approvers", async () => {
  const { dir, configPath } = makeRepo(APPROVERS_CONFIG);
  const notListed = await runCli(["override", SHA, "flaky test", "--approver", "bob", "--cwd", dir, "--config", configPath]);
  expect(notListed.exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(notListed.stderr).toContain('approver "bob" is not listed in config approvers');

  // No approvers configured → overrides are refused outright (fail-closed).
  const noApproversRepo = makeRepo(FAIL_CONFIG);
  const noApprovers = await runCli([
    "override", SHA, "flaky test", "--approver", "alice",
    "--cwd", noApproversRepo.dir, "--config", noApproversRepo.configPath,
  ]);
  expect(noApprovers.exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(noApprovers.stderr).toContain("no approvers configured");
});

test("override records a valid downgrade: JSON on stdout, JSONL record on disk", async () => {
  const { dir, configPath } = makeRepo(APPROVERS_CONFIG);
  // Mixed-case input sha is stored lowercased — the gate matches case-insensitively.
  const out = await runCli([
    "override", SHA.toUpperCase(), "flaky test, root cause tracked", "--approver", "alice",
    "--cwd", dir, "--config", configPath,
  ]);
  expect(out.exitCode).toBe(0);
  const rec = JSON.parse(out.stdout) as OverrideRecord;
  expect(rec.approver).toBe("alice");
  expect(rec.reason).toBe("flaky test, root cause tracked");
  expect(rec.headSha).toBe(SHA);
  expect(rec.createdAt.length > 0).toBe(true);
  expect(out.stderr).toContain("override recorded in");

  const load = loadOverrides(dir);
  expect(load.badLines).toBe(0);
  expect(load.records).toEqual([rec]);
});

test("fail verdict + recorded override → gate exits 0, override surfaced on the verdict", async () => {
  const { dir, configPath } = await makeGitRepo();
  writeFileSync(configPath, APPROVERS_CONFIG);
  // The gate reads the config from the base ref, so the approvers must be committed.
  await git(dir, "add", ".shepherd.yaml");
  await git(dir, "commit", "-qm", "approvers");
  const failed = await runGate(dir, configPath);
  expect(failed.exitCode).toBe(EXIT_CODES.fail);

  const headSha = (await git(dir, "rev-parse", "HEAD")).trim();
  const rec = await runCli([
    "override", headSha, "flaky test, root cause tracked", "--approver", "alice",
    "--cwd", dir, "--config", configPath,
  ]);
  expect(rec.exitCode).toBe(0);

  const rerun = await runGate(dir, configPath);
  expect(rerun.exitCode).toBe(EXIT_CODES.pass);
  expect(rerun.verdict.verdict).toBe("pass");
  expect(rerun.verdict.override?.approver).toBe("alice");
  expect(rerun.verdict.override?.reason).toBe("flaky test, root cause tracked");
  expect(rerun.verdict.reason).toContain("override: alice — flaky test, root cause tracked");

  // The override is recorded in the rollout, and the audit stays consistent
  // (the override special case: a recorded pass earned by an approved downgrade).
  const runId = latestRunId(dir);
  if (runId === null) throw new Error("no rollout written");
  const read = readRollout(dir, runId);
  if (!read.ok) throw new Error(read.error);
  const applied = read.events.find((e) => e.type === "override.applied");
  expect(applied).toBeDefined();

  const audit = await runCli(["audit", "--latest", "--cwd", dir]);
  expect(audit.exitCode).toBe(0);
  const report = JSON.parse(audit.stdout) as AuditReport;
  expect(report.ok).toBe(true);
  expect(report.overrideApplied?.approver).toBe("alice");
});

// ── M4: run-level hooks ──────────────────────────────────────────────────

test("pre-gate hook deny (exit 2) → fail verdict; the pipeline still ran", async () => {
  const { dir, configPath } = makeRepo(
    `gates:\n  tests:\n    command: "bun --version"\n  security:\n    enabled: true\nhooks:\n  preGate:\n    - command: "exit 2"\n`,
  );
  const { exitCode, verdict, stderr } = await runGate(dir, configPath);
  expect(exitCode).toBe(EXIT_CODES.fail);
  expect(verdict.verdict).toBe("fail");
  const hooks = verdict.evidence.find((e) => e.stage === "hooks");
  expect(hooks?.status).toBe("fail");
  expect(hooks?.details?.decision).toBe("deny");
  expect(verdict.reason).toContain("hooks: fail");
  // Deny blocks the verdict, not the gates — evidence still shows tests passing.
  expect(verdict.evidence.some((e) => e.stage === "tests" && e.status === "pass")).toBe(true);
  expect(stderr).toContain("pre-gate hooks: deny");
});

test("pre-gate hook halt (exit 49) → needs-human; the pipeline is skipped entirely", async () => {
  const { dir, configPath } = makeRepo(
    `gates:\n  tests:\n    command: "bun --version"\n  security:\n    enabled: true\nhooks:\n  preGate:\n    - command: "exit 49"\n`,
  );
  const { exitCode, verdict, stderr } = await runGate(dir, configPath);
  expect(exitCode).toBe(EXIT_CODES["needs-human"]);
  expect(verdict.verdict).toBe("needs-human");
  // Only ingest + hooks evidence — no gate stages ran.
  expect(verdict.evidence.map((e) => e.stage)).toEqual(["ingest", "hooks"]);
  const hooks = verdict.evidence.find((e) => e.stage === "hooks");
  expect(hooks?.status).toBe("error"); // halt routes as an error → never a silent pass
  expect(hooks?.details?.decision).toBe("halt");
  expect(stderr).toContain("pipeline skipped");
});

test("pre-gate hook error (exit 1) → needs-human; the gates still ran", async () => {
  const { dir, configPath } = makeRepo(
    `gates:\n  tests:\n    command: "bun --version"\n  security:\n    enabled: true\nhooks:\n  preGate:\n    - command: "exit 1"\n`,
  );
  const { exitCode, verdict } = await runGate(dir, configPath);
  expect(exitCode).toBe(EXIT_CODES["needs-human"]);
  expect(verdict.verdict).toBe("needs-human");
  const hooks = verdict.evidence.find((e) => e.stage === "hooks");
  expect(hooks?.status).toBe("error");
  expect(hooks?.details?.decision).toBe("error");
  expect(verdict.evidence.some((e) => e.stage === "tests" && e.status === "pass")).toBe(true);
});

test("post-gate hook cannot change the verdict — annotation only, recorded in the rollout", async () => {
  const { dir, configPath } = makeRepo(
    `gates:\n  tests:\n    command: "bun --version"\n  security:\n    enabled: true\nhooks:\n  postGate:\n    - command: "exit 2"\n`,
  );
  const { exitCode, verdict, stderr } = await runGate(dir, configPath);
  expect(exitCode).toBe(EXIT_CODES.pass);
  expect(verdict.verdict).toBe("pass");
  expect(stderr).toContain("verdict unchanged");

  const runId = latestRunId(dir);
  if (runId === null) throw new Error("no rollout written");
  const read = readRollout(dir, runId);
  if (!read.ok) throw new Error(read.error);
  const hookEvents = read.events.filter((e) => e.type === "hook");
  expect(hookEvents).toHaveLength(1);
  const hookEvent = hookEvents[0];
  if (hookEvent === undefined || hookEvent.type !== "hook") throw new Error("unexpected event");
  expect(hookEvent.event).toBe("post-gate");
  expect(hookEvent.decision).toBe("deny");
  // The terminal verdict document is unaffected by post-gate hooks.
  const last = read.events[read.events.length - 1];
  expect(last?.type).toBe("verdict");
});

// ── eval pressure CLI (structural path — no model calls) ────────────────

/** Isolated HOME + the repo as cwd: the shipped pressure suite covers the
 *  builtins AND the repo's workspace skill (verify-shepherd), so the skill
 *  universe must include workspace skills. Isolated HOME still guards against
 *  the real ~/.claude/skills shadowing case skills with contaminated content. */
async function runEvalCli(args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const home = mkdtempSync(join(tmpdir(), "shepherd-evalhome-"));
  tempDirs.push(home);
  return runCli([...args, "--cwd", repoRoot], { ...process.env, HOME: home });
}

test("eval pressure structural check passes on the shipped fixtures", async () => {
  const { exitCode, stderr } = await runEvalCli(["eval", "pressure"]);
  expect(exitCode).toBe(0);
  expect(stderr).toContain("protocol checks clean");
  expect(stderr).not.toContain("violation");
});

test("eval pressure rejects k < 2 trials before any run (exit 3)", async () => {
  const { exitCode, stderr } = await runEvalCli(["eval", "pressure", "--trials", "1"]);
  expect(exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(stderr).toContain("k >= 2");
});

test("eval pressure --judge without --live exits 3 before any spend (judge-graded-evals)", async () => {
  // The judge gate runs BEFORE pre-registration/config/case loading: judging
  // is a live-run mode, so a judge without --live is a usage error, not a run.
  const { exitCode, stderr } = await runEvalCli([
    "eval", "pressure", "--judge", "--judge-provider", "shepherd-no-such-provider",
  ]);
  expect(exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(stderr).toContain("--judge requires --live");
});

test("eval pressure --judge --live without --judge-provider exits 3 (judge-graded-evals)", async () => {
  // --live is present, so the missing-provider half of the gate fires: a
  // judge with no named provider has nothing to grade with. No spend either
  // way — the gate precedes config and provider resolution.
  const { exitCode, stderr } = await runEvalCli(["eval", "pressure", "--judge", "--live"]);
  expect(exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(stderr).toContain("--judge requires --judge-provider");
});

test("eval pressure --live fails closed when the pre-registration file is missing (exit 3)", async () => {
  // The pre-registration check runs BEFORE config/provider resolution — a live
  // run with no declared exclusion rule/threshold costs nothing and never starts.
  const { exitCode, stderr } = await runEvalCli([
    "eval", "pressure", "--live", "--prereg", join(tmpdir(), "shepherd-no-such-prereg.json"),
  ]);
  expect(exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(stderr).toContain("preregistration");
  expect(stderr).not.toContain("config error");
});

test("eval pressure --live reads the shipped pre-registration before config (ordering proof)", async () => {
  // Isolated HOME + repo cwd: the shipped default prereg loads and is printed,
  // THEN a missing --config fails closed (exit 3). Proves rules are read — and
  // the shipped fixture is valid — before any provider is touched (no spend).
  const { exitCode, stderr } = await runEvalCli([
    "eval", "pressure", "--live", "--config", join(tmpdir(), "shepherd-no-such-config.yaml"),
  ]);
  expect(exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(stderr).toContain("pre-registration:");
  expect(stderr).toContain("promotion threshold");
  expect(stderr).toContain("config error");
});

test("eval with an unknown subcommand prints usage and exits 3", async () => {
  const { exitCode, stderr } = await runCli(["eval", "foo"]);
  expect(exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(stderr).toContain("usage: shepherd eval pressure");
});

test("eval routing structural check passes on the shipped fixtures (deterministic, no spend)", async () => {
  const { exitCode, stdout, stderr } = await runEvalCli(["eval", "routing"]);
  expect(exitCode).toBe(0);
  expect(stdout).toContain("routing: review-01");
  expect(stderr).toContain("16/16 rank-1 (100% >= floor 95)");
  expect(stderr).toContain("0 collision(s)");
  expect(stderr).toContain("0 violation(s)");
});

test("eval routing rejects a non-numeric --min-rank1 before any run (exit 3)", async () => {
  const { exitCode, stderr } = await runEvalCli(["eval", "routing", "--min-rank1", "abc"]);
  expect(exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(stderr).toContain("must be a number in 0-100");
  expect(stderr).toContain("never lower the floor");
});

test("eval routing rejects an out-of-range --min-rank1 (exit 3)", async () => {
  const { exitCode, stderr } = await runEvalCli(["eval", "routing", "--min-rank1", "150"]);
  expect(exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(stderr).toContain("must be a number in 0-100");
});

test("eval routing accepts a calibration floor and reports the real fraction", async () => {
  const { exitCode, stdout, stderr } = await runEvalCli(["eval", "routing", "--min-rank1", "50"]);
  expect(exitCode).toBe(0);
  expect(stderr).toContain("100% >= floor 50");
  expect(stdout).toContain("routing: review-01");
});

test("eval ablation structural check passes on the shipped fixtures (no spend)", async () => {
  const { exitCode, stdout, stderr } = await runEvalCli(["eval", "ablation"]);
  expect(exitCode).toBe(0);
  // Per-skill condition sizes on stdout; the clean-check summary on stderr.
  expect(stdout).toContain("eval ablation: author-a-skill — A ");
  expect(stderr).toContain("structural check clean");
  expect(stderr).toContain("spends money");
  expect(stderr).not.toContain("violation");
});

test("task with no goal exits 3 with a usage message; stdout stays empty", async () => {
  const { exitCode, stdout, stderr } = await runCli(["task"]);
  expect(exitCode).toBe(EXIT_CONFIG_ERROR);
  // stdout is reserved for the result JSON — usage goes to stderr only.
  expect(stdout).toBe("");
  expect(stderr).toContain("usage: shepherd task");
});

test("task with a goal but no configured provider exits 3 (no API call happens)", async () => {
  const { dir, configPath } = makeRepo(`gates:\n  tests:\n    command: "exit 0"\n`);
  const { exitCode, stderr } = await runCli(["task", "do the thing", "--cwd", dir, "--config", configPath]);
  expect(exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(stderr).toContain("no providers configured");
});

test("usage help lists every dispatched command (COMMANDS/HELP drift guard)", async () => {
  // The command list is read from the live source (COMMANDS in src/index.ts),
  // so a command dispatched without a HELP entry fails here — the two edit
  // sites for "add a command" cannot drift.
  const src = readFileSync(join(repoRoot, "src/index.ts"), "utf8");
  const m = /const COMMANDS = \[([^\]]*)\] as const/.exec(src);
  if (m === null) throw new Error("COMMANDS list not found in src/index.ts");
  const commands = [...m[1]!.matchAll(/"([a-z-]+)"/g)].map((x) => x[1]!);
  expect(commands.length).toBeGreaterThan(0);

  // Unknown command → usage path (exit 3, HELP on stderr; stdin is not a TTY).
  const { exitCode, stderr } = await runCli(["not-a-command"]);
  expect(exitCode).toBe(EXIT_CONFIG_ERROR);
  for (const cmd of commands) {
    expect(stderr, `HELP is missing "shepherd ${cmd}"`).toContain(`shepherd ${cmd}`);
  }
});

// ── Docs-driven development (R6): shepherd docs init|check ──────────────

const DOCS_ON_CONFIG = `gates:\n  tests:\n    command: "exit 0"\ndocs:\n  enabled: true\n`;
const DOCS_OFF_CONFIG = `gates:\n  tests:\n    command: "exit 0"\ndocs:\n  enabled: false\n`;

test("docs init scaffolds the docset; reruns skip existing files and never overwrite", async () => {
  const { dir, configPath } = makeRepo(DOCS_ON_CONFIG);
  const r1 = await runCli(["docs", "init", "--cwd", dir, "--config", configPath]);
  expect(r1.exitCode).toBe(EXIT_CODES.pass);
  const j1 = JSON.parse(r1.stdout);
  expect(j1.ok).toBe(true);
  expect(j1.created).toEqual([".shepherd/docs/PRD.md", ".shepherd/docs/DESIGN.md", ".shepherd/docs/PLAN.md"]);
  expect(j1.skipped).toEqual([]);
  for (const kind of ["PRD", "DESIGN", "PLAN"]) {
    expect(readFileSync(join(dir, ".shepherd", "docs", `${kind}.md`), "utf8")).toContain("## ");
  }
  // Rerun: existing files are skipped; user content is preserved (never overwritten).
  writeFileSync(join(dir, ".shepherd", "docs", "PRD.md"), "# PRD — mine\n");
  const r2 = await runCli(["docs", "init", "--cwd", dir, "--config", configPath]);
  expect(r2.exitCode).toBe(EXIT_CODES.pass);
  const j2 = JSON.parse(r2.stdout);
  expect(j2.created).toEqual([]);
  expect(j2.skipped).toEqual([".shepherd/docs/PRD.md", ".shepherd/docs/DESIGN.md", ".shepherd/docs/PLAN.md"]);
  expect(readFileSync(join(dir, ".shepherd", "docs", "PRD.md"), "utf8")).toBe("# PRD — mine\n");
});

test("docs check passes on a scaffolded docset (exit 0, JSON ok + kinds)", async () => {
  const { dir, configPath } = makeRepo(DOCS_ON_CONFIG);
  await runCli(["docs", "init", "--cwd", dir, "--config", configPath]);
  const { exitCode, stdout, stderr } = await runCli(["docs", "check", "--cwd", dir, "--config", configPath]);
  expect(exitCode).toBe(EXIT_CODES.pass);
  const j = JSON.parse(stdout);
  expect(j.ok).toBe(true);
  expect(j.dir).toBe(".shepherd/docs");
  expect(j.kinds).toEqual(["PRD", "DESIGN", "PLAN"]);
  expect(stderr).toContain("docset well-formed");
});

test("docs check fails on a malformed docset (exit 1, problems on stderr + JSON)", async () => {
  const { dir, configPath } = makeRepo(DOCS_ON_CONFIG);
  await runCli(["docs", "init", "--cwd", dir, "--config", configPath]);
  // Gut the PRD: headings present but empty → malformed.
  writeFileSync(join(dir, ".shepherd", "docs", "PRD.md"), "# PRD\n\n## Problem\n\n## Goals\n\n## Non-Goals\n\n## Success Criteria\n");
  const { exitCode, stdout, stderr } = await runCli(["docs", "check", "--cwd", dir, "--config", configPath]);
  expect(exitCode).toBe(EXIT_CODES.fail);
  const j = JSON.parse(stdout);
  expect(j.ok).toBe(false);
  expect(j.problems).toHaveLength(4); // all four PRD headings have no content
  for (const p of j.problems) {
    expect(p.type).toBe("malformed");
    expect(p.kind).toBe("PRD");
  }
  expect(stderr).toContain("[malformed] PRD");
  expect(stderr).toContain("has no content");
});

test("docs check with docs.enabled false → stated skip (exit 0), never a silent pass", async () => {
  const { dir, configPath } = makeRepo(DOCS_OFF_CONFIG);
  const { exitCode, stdout, stderr } = await runCli(["docs", "check", "--cwd", dir, "--config", configPath]);
  expect(exitCode).toBe(EXIT_CODES.pass);
  expect(JSON.parse(stdout)).toEqual({ ok: true, skipped: true, reason: "docs enforcement disabled" });
  expect(stderr).toContain("docs enforcement disabled");
});

test("docs init works even with docs enforcement disabled — scaffolding is unconditional", async () => {
  const { dir, configPath } = makeRepo(DOCS_OFF_CONFIG);
  const { exitCode, stdout } = await runCli(["docs", "init", "--cwd", dir, "--config", configPath]);
  expect(exitCode).toBe(EXIT_CODES.pass);
  expect(JSON.parse(stdout).created).toHaveLength(3);
});

test("docs with missing/invalid subcommand → usage exit 3, stdout stays empty", async () => {
  const missing = await runCli(["docs"]);
  expect(missing.exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(missing.stdout).toBe("");
  expect(missing.stderr).toContain("usage: shepherd docs");
  const invalid = await runCli(["docs", "bogus"]);
  expect(invalid.exitCode).toBe(EXIT_CONFIG_ERROR);
  expect(invalid.stdout).toBe("");
  expect(invalid.stderr).toContain("usage: shepherd docs");
});
