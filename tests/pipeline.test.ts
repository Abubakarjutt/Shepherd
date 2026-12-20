/**
 * runConfiguredGates tests — command stages run sequentially, security/
 * coverage/ai-review stages run when enabled (skip evidence otherwise),
 * configuredGates counts only real gates. Local sandbox; commands are trivial
 * echoes/exits.
 */

import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countConfiguredGates, runConfiguredGates } from "../src/gates/pipeline";
import { defaultConfig } from "../src/config";
import type { Evidence, ShepherdConfig } from "../src/types";

const cleanDir = mkdtempSync(join(tmpdir(), "shepherd-pipeline-"));
afterAll(() => rmSync(cleanDir, { recursive: true, force: true }));

const sandbox = { mode: "local" as const, network: "none" as const };

function configWith(gates: ShepherdConfig["gates"]): ShepherdConfig {
  return { ...defaultConfig(), gates, sandbox };
}

function byStage(evidence: Evidence[]): Record<string, Evidence> {
  return Object.fromEntries(evidence.map((e) => [e.stage, e]));
}

test("command stages run and report pass/fail from exit codes", async () => {
  const logs: string[] = [];
  const result = await runConfiguredGates({
    config: configWith({ tests: { command: "exit 3" }, typecheck: { command: "echo ok" } }),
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
  const result = await runConfiguredGates({ config: configWith({}), sandbox, cwd: cleanDir, log: () => {} });
  expect(result.configuredGates).toBe(0);
  // Every mandated gate category contributes skip evidence — the verdict shows
  // each was considered, and "verified nothing" stays distinguishable.
  expect(result.evidence.length).toBe(4);
  expect(result.evidence.map((e) => e.stage)).toEqual(["runtime", "security", "coverage", "ai-review"]);
  for (const ev of result.evidence) {
    expect(ev.status).toBe("skip");
    expect(ev.details?.reason).toContain("not enabled");
  }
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
    config: configWith({ advanced: { command: "exit 5" } }),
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