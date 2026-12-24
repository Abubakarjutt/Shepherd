/**
 * runFixLoop tests — bounded fix loop with feedback injection. ALL mocks;
 * runGates is injected so no real gate commands run and no API is called.
 *
 * Covers: fixed/exhausted statuses, feedback injection between iterations,
 * non-completed turn mapping (provider-error / refused / guard-stop /
 * retries-exhausted) with gates NOT re-run, evidence identity when the turn
 * can't complete, the anti-gaming prompt, fix.iteration events, prove-the-test
 * attribution (thesis P5: a pass with an unchanged workspace is unproven →
 * fail closed; committed/edited workspaces are credited; non-git workspaces
 * degrade to "unknown"), the opt-in mutation probe (thesis P5 full form:
 * revert the fix — gates must fail again; probe failure routes needs-human),
 * anti-gaming tampering detection (verification-sensitive file changes —
 * tests / gate config — route gaming-detected → needs-human; the check itself
 * fails closed when git cannot run), and routeFixVerdict's fail-closed verdict
 * routing.
 * ALL git access is injected — no real git or API is touched by the
 * attribution tests.
 */

import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { routeFixVerdict, runFixLoop, buildFixPrompt } from "../src/loop/fixLoop";
import { defaultConfig } from "../src/config";
import { ProviderError } from "../src/providers";
import { MockProvider, mockMessage, toolUseBlock } from "./mockProvider";
import type { Evidence, GateVerdict, SessionEvent, ShepherdConfig } from "../src/types";
import { detectVerifierTampering } from "../src/gates/proveTest";
import type { GitRunner, AttributionSnapshot } from "../src/gates/proveTest";

/**
 * Fake git runner for prove-the-test: captureSnapshot runs rev-parse → status
 * → diff per snapshot, so calls 1–3 are the start snapshot and calls 4–6 the
 * end snapshot; call 7 is the anti-gaming tampering diff (`diff --name-status`).
 * Steps beyond the script fail like a missing git repo.
 */
function scriptedGit(steps: { head: string; status?: string; diff?: string }[]): GitRunner {
  let n = 0;
  return async (args) => {
    const i = n++;
    if (i >= steps.length) return { code: 128, stdout: "" };
    const step = steps[i]!;
    if (args[0] === "rev-parse") return { code: 0, stdout: `${step.head}\n` };
    if (args[0] === "status") return { code: 0, stdout: step.status ?? "" };
    return { code: 0, stdout: step.diff ?? "" };
  };
}

const cleanSnapshot = { head: "aaaa1111", status: "", diff: "" };

/**
 * Full-command git script for the mutation-probe integration tests: positional
 * steps keyed by command SHAPE (rev-parse HEAD / rev-parse --abbrev-ref /
 * status / everything else). scriptedGit above keys on args[0] only and would
 * misroute `rev-parse --abbrev-ref HEAD` (returning a sha where a branch name
 * is expected). Calls are recorded as joined argument lists.
 */
interface ProbeStep {
  head?: string;
  branch?: string;
  status?: string;
  diff?: string;
  code?: number;
}
function probeGit(steps: ProbeStep[]): { git: GitRunner; calls: string[] } {
  const calls: string[] = [];
  let i = 0;
  const git: GitRunner = async (args) => {
    calls.push(args.join(" "));
    const step = steps[i++];
    if (step === undefined) return { code: 128, stdout: "" };
    const code = step.code ?? 0;
    if (args[0] === "rev-parse" && args[1] === "HEAD") return { code, stdout: `${step.head ?? "aaaa1111"}\n` };
    if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { code, stdout: `${step.branch ?? "main"}\n` };
    if (args[0] === "status") return { code, stdout: step.status ?? "" };
    return { code, stdout: step.diff ?? "" };
  };
  return { git, calls };
}

const cwd = mkdtempSync(join(tmpdir(), "shepherd-fixloop-"));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));
await writeFile(join(cwd, "a.txt"), "alpha");

const config: ShepherdConfig = {
  ...defaultConfig(),
  sandbox: { mode: "local", network: "none" },
  fixLoop: { enabled: true, maxIterations: 2, loopWindow: 10, loopMaxRepeats: 5 },
  permissions: [],
};

const failedEvidence: Evidence[] = [
  { stage: "tests", status: "fail", exitCode: 1, durationMs: 10, outputExcerpt: "1 fail" },
];

const passEvidence: Evidence[] = [{ stage: "tests", status: "pass", exitCode: 0, durationMs: 5 }];

test("fixes the root cause; re-run gates pass on iteration 1", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage()); // end_turn
  let gateCalls = 0;
  const runGates = async (): Promise<Evidence[]> => {
    gateCalls++;
    return passEvidence;
  };
  const result = await runFixLoop({ config, provider, cwd, runId: "run_fix", failedEvidence, runGates });
  expect(result.status).toBe("fixed");
  expect(result.iterations).toBe(1);
  expect(gateCalls).toBe(1);
  expect(result.finalEvidence[0]?.status).toBe("pass");
  // Anti-gaming system prompt reaches the model...
  expect(provider.stepCalls[0]?.system).toContain("without gaming the gates");
  // ...and the first user message carries the failed-gate evidence.
  const firstUser = JSON.stringify(provider.stepCalls[0]?.messages[0]);
  expect(firstUser).toContain("stage: tests");
  expect(firstUser).toContain("status: fail");
  expect(firstUser).toContain("exit code: 1");
  expect(firstUser).toContain("1 fail");
});

test("gate-failure feedback is injected between iterations", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  provider.enqueue(mockMessage());
  let gateCalls = 0;
  const runGates = async (): Promise<Evidence[]> => {
    gateCalls++;
    return gateCalls === 1
      ? [{ stage: "tests", status: "fail", exitCode: 1, durationMs: 5, outputExcerpt: "still 1 fail" }]
      : passEvidence;
  };
  const result = await runFixLoop({ config, provider, cwd, runId: "run_fix", failedEvidence, runGates });
  expect(result.status).toBe("fixed");
  expect(result.iterations).toBe(2);
  expect(gateCalls).toBe(2);
  const second = provider.stepCalls[1];
  expect(second?.messages.length).toBe(3);
  expect(String(second?.messages[2]?.content)).toContain("Iteration 1 finished but the gates still fail");
  expect(String(second?.messages[2]?.content)).toContain("still 1 fail");
});

test("exhausted iterations keep failing evidence — never silently pass", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  provider.enqueue(mockMessage());
  let gateCalls = 0;
  const stillFail: Evidence[] = [{ stage: "tests", status: "fail", exitCode: 1, durationMs: 5, outputExcerpt: "1 fail" }];
  const runGates = async (): Promise<Evidence[]> => {
    gateCalls++;
    return stillFail;
  };
  const result = await runFixLoop({ config, provider, cwd, runId: "run_fix", failedEvidence, runGates });
  expect(result.status).toBe("exhausted");
  expect(result.iterations).toBe(2);
  expect(result.reason).toBe("fix loop exhausted 2 iterations — gates still failing");
  expect(gateCalls).toBe(2);
  expect(result.finalEvidence[0]?.status).toBe("fail");
});

test("provider errors map to provider-error; gates are NOT re-run", async () => {
  const provider = new MockProvider();
  provider.enqueueError(new ProviderError("authentication", "bad key"));
  let gateCalls = 0;
  const runGates = async (): Promise<Evidence[]> => {
    gateCalls++;
    return passEvidence;
  };
  const result = await runFixLoop({ config, provider, cwd, runId: "run_fix", failedEvidence, runGates });
  expect(result.status).toBe("provider-error");
  expect(result.reason).toContain("provider error (authentication)");
  expect(gateCalls).toBe(0);
  expect(result.finalEvidence).toBe(failedEvidence); // same reference — evidence unchanged
});

test("a refused turn maps to refused; gates are NOT re-run", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ stop_reason: "refusal" }));
  let gateCalls = 0;
  const runGates = async (): Promise<Evidence[]> => {
    gateCalls++;
    return passEvidence;
  };
  const result = await runFixLoop({ config, provider, cwd, runId: "run_fix", failedEvidence, runGates });
  expect(result.status).toBe("refused");
  expect(gateCalls).toBe(0);
  expect(result.finalEvidence).toBe(failedEvidence);
});

test("stuck-guard trips map to guard-stop; gates are NOT re-run", async () => {
  const guardConfig: ShepherdConfig = {
    ...config,
    fixLoop: { enabled: true, maxIterations: 2, loopWindow: 10, loopMaxRepeats: 1 },
  };
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({ stop_reason: "tool_use", content: [toolUseBlock("tu_1", "read_file", { path: "a.txt", offset: null, limit: null })] }),
  );
  let gateCalls = 0;
  const runGates = async (): Promise<Evidence[]> => {
    gateCalls++;
    return passEvidence;
  };
  const result = await runFixLoop({ config: guardConfig, provider, cwd, runId: "run_fix", failedEvidence, runGates });
  expect(result.status).toBe("guard-stop");
  expect(gateCalls).toBe(0);
  expect(result.finalEvidence).toBe(failedEvidence);
});

test("retries-exhausted maps through; gates are NOT re-run", async () => {
  const provider = new MockProvider();
  for (let i = 0; i < 3; i++) {
    provider.enqueue(
      mockMessage({ stop_reason: "max_tokens", content: [toolUseBlock(`tu_${i}`, "read_file", { path: "a.txt", offset: null, limit: null })] }),
    );
  }
  let gateCalls = 0;
  const runGates = async (): Promise<Evidence[]> => {
    gateCalls++;
    return passEvidence;
  };
  const result = await runFixLoop({ config, provider, cwd, runId: "run_fix", failedEvidence, runGates });
  expect(result.status).toBe("retries-exhausted");
  expect(gateCalls).toBe(0);
});

test("buildFixPrompt embeds evidence, output excerpts, and anti-gaming rules", () => {
  const prompt = buildFixPrompt([
    { stage: "security", status: "fail", exitCode: 2, durationMs: 5, outputExcerpt: "AWS key found" },
  ]);
  expect(prompt).toContain("stage: security");
  expect(prompt).toContain("status: fail");
  expect(prompt).toContain("exit code: 2");
  expect(prompt).toContain("--- output (truncated) ---");
  expect(prompt).toContain("AWS key found");
  expect(prompt).toContain("NEVER weaken");
  expect(prompt).toContain("Do not touch .shepherd.yaml");

  const noExcerpt = buildFixPrompt([{ stage: "tests", status: "error", durationMs: 5 }]);
  expect(noExcerpt).toContain("stage: tests");
  expect(noExcerpt).not.toContain("--- output");
  expect(noExcerpt).not.toContain("exit code:");
});

test("fix.iteration events carry iteration numbers", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  provider.enqueue(mockMessage());
  let gateCalls = 0;
  const runGates = async (): Promise<Evidence[]> => {
    gateCalls++;
    return gateCalls === 1
      ? [{ stage: "tests", status: "fail", exitCode: 1, durationMs: 5 }]
      : passEvidence;
  };
  const events: SessionEvent[] = [];
  await runFixLoop({ config, provider, cwd, runId: "run_fix", failedEvidence, runGates, onEvent: (e) => events.push(e) });
  const fixEvents = events.filter(
    (e): e is Extract<SessionEvent, { type: "fix.iteration" }> => e.type === "fix.iteration",
  );
  expect(fixEvents.map((e) => e.n)).toEqual([1, 2]);
});
// ── prove-the-test (thesis P5) ─────────────────────────────────────────

test("prove-the-test: gates pass with an unchanged workspace → unproven, fail closed", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage()); // end_turn
  const git = scriptedGit([cleanSnapshot, cleanSnapshot, cleanSnapshot, cleanSnapshot, cleanSnapshot, cleanSnapshot]);
  const result = await runFixLoop({
    config, provider, cwd, runId: "run_fix", failedEvidence,
    runGates: async () => passEvidence,
    git,
  });
  expect(result.status).toBe("unproven");
  expect(result.attribution).toBe("unchanged");
  expect(result.iterations).toBe(1);
  expect(result.reason).toContain("not attributable");
  // Evidence stays the passing re-run — the routing decision lives in the status.
  expect(result.finalEvidence[0]?.status).toBe("pass");
});

test("prove-the-test: agent committed the fix → fixed, attribution changed", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const git = scriptedGit([
    cleanSnapshot, cleanSnapshot, cleanSnapshot, // start
    { head: "bbbb2222" }, { head: "bbbb2222" }, { head: "bbbb2222" }, // end — HEAD moved
    { head: "aaaa1111", diff: "" }, // anti-gaming tampering check — clean
  ]);
  const result = await runFixLoop({
    config, provider, cwd, runId: "run_fix", failedEvidence,
    runGates: async () => passEvidence,
    git,
  });
  expect(result.status).toBe("fixed");
  expect(result.attribution).toBe("changed");
});

test("prove-the-test: agent edited the tree → fixed, attribution changed", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const edited = { head: "aaaa1111", status: " M a.txt\n", diff: "diff --git a/a.txt b/a.txt" };
  const git = scriptedGit([
    cleanSnapshot, cleanSnapshot, cleanSnapshot, // start
    edited, edited, edited, // end — dirty → changed
    { head: "aaaa1111", diff: "" }, // anti-gaming tampering check — clean
  ]);
  const result = await runFixLoop({
    config, provider, cwd, runId: "run_fix", failedEvidence,
    runGates: async () => passEvidence,
    git,
  });
  expect(result.status).toBe("fixed");
  expect(result.attribution).toBe("changed");
});

test("prove-the-test: non-git workspace → attribution unknown (routing fails closed)", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const git: GitRunner = async () => ({ code: 128, stdout: "" }); // not a git repo / git missing
  const result = await runFixLoop({
    config, provider, cwd, runId: "run_fix", failedEvidence,
    runGates: async () => passEvidence,
    git,
  });
  expect(result.status).toBe("fixed");
  expect(result.attribution).toBe("unknown");
});

test("fix prompt carries the prove-the-test rule", () => {
  const prompt = buildFixPrompt(failedEvidence);
  expect(prompt).toContain("Prove-the-test");
  expect(prompt).toContain("unproven");
  expect(prompt).toContain("a pass you did not cause does not count");
});

// ── mutation probe (opt-in fixLoop.mutationProbe — thesis P5 full form) ──

const probeConfig: ShepherdConfig = {
  ...config,
  fixLoop: { ...config.fixLoop, mutationProbe: true },
};

test("mutation probe on + committed fix + gates fail after revert → fixed, probe proven", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const { git, calls } = probeGit([
    { head: "aaaa1111" }, { status: "" }, { diff: "" }, // start snapshot — clean
    { head: "bbbb2222" }, { status: "" }, { diff: "" }, // attribution end — HEAD moved
    { diff: "" }, // anti-gaming tampering check — clean
    { head: "bbbb2222" }, { status: "" }, { diff: "" }, // probe end snapshot
    { branch: "main" }, // rev-parse --abbrev-ref HEAD
    {}, // stash push — ok
    {}, // checkout aaaa1111 — revert to pre-fix commit
    {}, // checkout main — restore re-attaches the branch
    { head: "bbbb2222" }, { status: "" }, { diff: "" }, // verify snapshot — matches end
  ]);
  let gateCalls = 0;
  const runGates = async (): Promise<Evidence[]> => {
    gateCalls++;
    return gateCalls === 1
      ? passEvidence
      : [{ stage: "tests", status: "fail", exitCode: 1, durationMs: 5 }]; // probe re-run FAILS → proven
  };
  const events: SessionEvent[] = [];
  const result = await runFixLoop({
    config: probeConfig, provider, cwd, runId: "run_fix", failedEvidence,
    runGates, git, onEvent: (e) => events.push(e),
  });
  expect(result.status).toBe("fixed");
  expect(result.attribution).toBe("changed");
  expect(result.probe?.status).toBe("proven");
  expect(gateCalls).toBe(2); // loop re-run + probe re-run
  expect(provider.stepCalls).toHaveLength(1); // the probe never calls the agent
  expect(calls).toContain("stash push --include-untracked -m shepherd-revert-probe");
  const probeEvents = events.filter(
    (e): e is Extract<SessionEvent, { type: "fix.probe" }> => e.type === "fix.probe",
  );
  expect(probeEvents).toHaveLength(1);
  expect(probeEvents[0]?.status).toBe("proven");
});

test("mutation probe on + pass survives the revert → probe-failed, routes needs-human", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const { git } = probeGit([
    { head: "aaaa1111" }, { status: "" }, { diff: "" },
    { head: "bbbb2222" }, { status: "" }, { diff: "" },
    { diff: "" }, // anti-gaming tampering check — clean
    { head: "bbbb2222" }, { status: "" }, { diff: "" },
    { branch: "main" }, {}, {}, {}, // branch, stash, revert checkout, restore checkout
    { head: "bbbb2222" }, { status: "" }, { diff: "" },
  ]);
  const result = await runFixLoop({
    config: probeConfig, provider, cwd, runId: "run_fix", failedEvidence,
    runGates: async () => passEvidence, // BOTH re-runs pass — the revert broke nothing
    git,
  });
  expect(result.status).toBe("probe-failed");
  expect(result.probe?.status).toBe("flaky-pass");
  expect(result.reason).toContain("mutation probe failed");
  const routed = routeFixVerdict(verdictStub(), result);
  expect(routed.verdict).toBe("needs-human");
  expect(routed.reason).toContain("prove-the-test mutation probe");
  expect(routed.reason).toContain("STILL passed");
});

test("mutation probe default off → attribution alone credits the pass; no probe calls", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const { git, calls } = probeGit([
    { head: "aaaa1111" }, { status: "" }, { diff: "" }, // start
    { head: "bbbb2222" }, { status: "" }, { diff: "" }, // attribution end — changed
    { diff: "" }, // anti-gaming tampering check — clean
  ]);
  const result = await runFixLoop({
    config, provider, cwd, runId: "run_fix", failedEvidence,
    runGates: async () => passEvidence, git,
  });
  expect(result.status).toBe("fixed");
  expect(result.probe).toBeUndefined();
  expect(calls.some((c) => c.includes("--abbrev-ref") || c.startsWith("stash") || c.startsWith("checkout"))).toBe(false);
});

test("mutation probe on + non-git workspace → probe skipped; unknown attribution still fails closed", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const git: GitRunner = async () => ({ code: 128, stdout: "" }); // not a git repo / git missing
  const result = await runFixLoop({
    config: probeConfig, provider, cwd, runId: "run_fix", failedEvidence,
    runGates: async () => passEvidence, git,
  });
  expect(result.status).toBe("fixed");
  expect(result.attribution).toBe("unknown");
  expect(result.probe).toBeUndefined(); // startSnapshot null → the probe cannot run
  const routed = routeFixVerdict(verdictStub(), result);
  expect(routed.verdict).toBe("needs-human");
});

test("mutation probe on + uncommitted fix → the stash IS the revert; proven", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const dirty = { head: "aaaa1111", status: " M a.txt\n", diff: "diff --git a/a.txt b/a.txt" };
  const { git, calls } = probeGit([
    { head: "aaaa1111" }, { status: "" }, { diff: "" }, // start — clean
    dirty, dirty, dirty, // attribution end — dirty → changed
    { diff: "" }, // anti-gaming tampering check — clean
    dirty, dirty, dirty, // probe end snapshot
    { branch: "main" }, {}, {}, // branch, stash push, stash pop (restore)
    dirty, dirty, dirty, // verify — matches end
  ]);
  let gateCalls = 0;
  const runGates = async (): Promise<Evidence[]> => {
    gateCalls++;
    return gateCalls === 1
      ? passEvidence
      : [{ stage: "tests", status: "fail", exitCode: 1, durationMs: 5 }];
  };
  const result = await runFixLoop({
    config: probeConfig, provider, cwd, runId: "run_fix", failedEvidence, runGates, git,
  });
  expect(result.status).toBe("fixed");
  expect(result.probe?.status).toBe("proven");
  expect(calls.some((c) => c.startsWith("checkout"))).toBe(false); // never committed → no checkout
  expect(calls).toContain("stash pop");
});

// ── anti-gaming: verifier tampering detection ───────────────────────────

const startSnap: AttributionSnapshot = { headSha: "aaaa1111", porcelain: "", diff: "" };

/** Git stub whose only meaningful call is `diff --name-status <sha>`. */
function diffGit(nameStatus: string, code = 0): GitRunner {
  return async (args) => {
    if (args[0] === "diff" && args[1] === "--name-status") return { code, stdout: nameStatus };
    return { code: 128, stdout: "" };
  };
}

test("tampering: gate config / CI changes are flagged regardless of status", async () => {
  const tampered = await detectVerifierTampering(
    diffGit("M\t.shepherd.yaml\nM\t.github/workflows/ci.yml\nD\t.github/workflows/tests.yml\n"),
    startSnap,
  );
  expect(tampered).toEqual([".shepherd.yaml", ".github/workflows/ci.yml", ".github/workflows/tests.yml"]);
});

test("tampering: modified or deleted test files are flagged; added test files are not", async () => {
  const tampered = await detectVerifierTampering(
    diffGit("M\tsrc/foo.test.ts\nD\ttests/old.test.ts\nA\ttests/new.test.ts\n"),
    startSnap,
  );
  expect(tampered).toEqual(["src/foo.test.ts", "tests/old.test.ts"]);
});

test("tampering: source-only changes are not flagged", async () => {
  const tampered = await detectVerifierTampering(diffGit("M\tsrc/index.ts\nA\tsrc/new.ts\n"), startSnap);
  expect(tampered).toEqual([]);
});

test("tampering: cross-ecosystem test conventions are recognized", async () => {
  const tampered = await detectVerifierTampering(
    diffGit(
      [
        "M\ttests/test_foo.py",
        "M\tpkg/bar_test.py",
        "M\tinternal/baz_test.go",
        "M\tlib/qux_test.rb",
        "M\t__tests__/component.test.tsx",
        "M\tsrc/util.spec.js",
        "M\tsrc/helper.rb",
      ].join("\n") + "\n",
    ),
    startSnap,
  );
  expect(tampered).toEqual([
    "tests/test_foo.py",
    "pkg/bar_test.py",
    "internal/baz_test.go",
    "lib/qux_test.rb",
    "__tests__/component.test.tsx",
    "src/util.spec.js",
  ]);
});

test("tampering: clean workspace → no tampering", async () => {
  const tampered = await detectVerifierTampering(diffGit(""), startSnap);
  expect(tampered).toEqual([]);
});

test("tampering: git failure → null (the caller fails closed)", async () => {
  const tampered = await detectVerifierTampering(diffGit("", 128), startSnap);
  expect(tampered).toBeNull();
});

test("anti-gaming: agent modified a test file → gaming-detected, pass not credited", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const edited = { head: "aaaa1111", status: " M src/foo.test.ts\n", diff: "diff --git a/src/foo.test.ts b/src/foo.test.ts" };
  const { git } = probeGit([
    { head: "aaaa1111" }, { status: "" }, { diff: "" }, // start — clean
    edited, edited, edited, // attribution end — dirty → changed
    { diff: "M\tsrc/foo.test.ts\n" }, // tampering check — the agent edited a test file
  ]);
  const events: SessionEvent[] = [];
  const result = await runFixLoop({
    config, provider, cwd, runId: "run_fix", failedEvidence,
    runGates: async () => passEvidence, git, onEvent: (e) => events.push(e),
  });
  expect(result.status).toBe("gaming-detected");
  expect(result.attribution).toBe("changed");
  expect(result.tampered).toEqual(["src/foo.test.ts"]);
  expect(result.reason).toContain("verification-sensitive files");
  expect(result.finalEvidence[0]?.status).toBe("pass"); // evidence kept — the routing decision lives in the status
  const gamingEvents = events.filter(
    (e): e is Extract<SessionEvent, { type: "fix.gaming" }> => e.type === "fix.gaming",
  );
  expect(gamingEvents).toHaveLength(1);
  expect(gamingEvents[0]?.files).toEqual(["src/foo.test.ts"]);
});

test("anti-gaming: agent edited gate config → gaming-detected even alongside source edits", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const edited = { head: "aaaa1111", status: " M .shepherd.yaml\n M src/a.ts\n", diff: "diff --git a/.shepherd.yaml b/.shepherd.yaml" };
  const { git } = probeGit([
    { head: "aaaa1111" }, { status: "" }, { diff: "" }, // start — clean
    edited, edited, edited, // attribution end — dirty → changed
    { diff: "M\t.shepherd.yaml\nM\tsrc/a.ts\n" }, // tampering check — gate config edited (source edit ignored)
  ]);
  const result = await runFixLoop({
    config, provider, cwd, runId: "run_fix", failedEvidence,
    runGates: async () => passEvidence, git,
  });
  expect(result.status).toBe("gaming-detected");
  expect(result.tampered).toEqual([".shepherd.yaml"]);
});

test("anti-gaming: tampering check cannot run → provider-error, fail closed", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const { git } = probeGit([
    { head: "aaaa1111" }, { status: "" }, { diff: "" }, // start — clean
    { head: "bbbb2222" }, { status: "" }, { diff: "" }, // attribution end — changed
    { code: 128 }, // tampering check — git diff failed
  ]);
  const result = await runFixLoop({
    config, provider, cwd, runId: "run_fix", failedEvidence,
    runGates: async () => passEvidence, git,
  });
  expect(result.status).toBe("provider-error");
  expect(result.reason).toContain("anti-gaming check could not run");
});

test("anti-gaming wins over the mutation probe: weakened-test edit + probe ON → gaming-detected, probe never runs", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const edited = { head: "aaaa1111", status: " M tests/foo.test.ts\n", diff: "diff --git a/tests/foo.test.ts b/tests/foo.test.ts" };
  const { git, calls } = probeGit([
    { head: "aaaa1111" }, { status: "" }, { diff: "" }, // start — clean
    edited, edited, edited, // attribution end — dirty → changed
    { diff: "M\ttests/foo.test.ts\n" }, // tampering check — the agent weakened a test file
  ]);
  let gateCalls = 0;
  const result = await runFixLoop({
    config: probeConfig, provider, cwd, runId: "run_fix", failedEvidence,
    runGates: async (): Promise<Evidence[]> => {
      gateCalls++;
      return passEvidence; // the "fix" makes the gates pass
    },
    git,
  });
  // gaming-detected wins: the tampering check runs BEFORE the probe, so a
  // weakened-test edit is never credited, probed, or reported as probe-failed.
  expect(result.status).toBe("gaming-detected");
  expect(result.tampered).toEqual(["tests/foo.test.ts"]);
  expect(result.probe).toBeUndefined();
  expect(gateCalls).toBe(1); // the probe's re-run never happened
  expect(calls.some((c) => c.startsWith("stash") || c.startsWith("checkout"))).toBe(false);
  const routed = routeFixVerdict(verdictStub(), result);
  expect(routed.verdict).toBe("needs-human");
  expect(routed.reason).toContain("anti-gaming");
  expect(routed.reason).not.toContain("mutation probe");
});

// ── verdict routing (routeFixVerdict — the cmdGate seam, fail-closed) ────

function verdictStub(verdict: GateVerdict["verdict"] = "pass"): GateVerdict {
  return {
    verdict,
    runId: "run_fix",
    headSha: "aaaa1111",
    evidence: [],
    fixIterations: 1,
    createdAt: new Date().toISOString(),
  };
}

test("routeFixVerdict: a fix is never a pass — the edits are not committed", () => {
  const routed = routeFixVerdict(verdictStub(), { status: "fixed", iterations: 1, attribution: "changed", finalEvidence: [] });
  expect(routed.verdict).toBe("needs-human");
  expect(routed.reason).toContain("commit them");
});

test("routeFixVerdict: fixed with attribution unknown fails closed to needs-human", () => {
  const routed = routeFixVerdict(verdictStub(), { status: "fixed", iterations: 1, attribution: "unknown", finalEvidence: [] });
  expect(routed.verdict).toBe("needs-human");
  expect(routed.reason).toContain("attribution unavailable");
  expect(routed.reason).toContain("not a git repository");
  expect(routed.reason).toContain("not credited");
});

test("routeFixVerdict: unproven routes to needs-human", () => {
  const routed = routeFixVerdict(verdictStub(), { status: "unproven", iterations: 1, reason: "workspace unchanged", finalEvidence: [] });
  expect(routed.verdict).toBe("needs-human");
  expect(routed.reason).toContain("prove-the-test failed: workspace unchanged");
});

test("routeFixVerdict: probe-failed (flaky) routes to needs-human with probe detail", () => {
  const routed = routeFixVerdict(verdictStub(), {
    status: "probe-failed",
    iterations: 1,
    attribution: "changed",
    probe: { status: "flaky-pass", detail: "reverted — gates STILL passed" },
    reason: "mutation probe failed: reverted — gates STILL passed",
    finalEvidence: [],
  });
  expect(routed.verdict).toBe("needs-human");
  expect(routed.reason).toContain("prove-the-test mutation probe");
  expect(routed.reason).toContain("gates STILL passed");
});

test("routeFixVerdict: probe-failed (probe-error) also routes to needs-human", () => {
  const routed = routeFixVerdict(verdictStub(), {
    status: "probe-failed",
    iterations: 1,
    attribution: "changed",
    probe: { status: "probe-error", detail: "could not stash the post-fix state" },
    finalEvidence: [],
  });
  expect(routed.verdict).toBe("needs-human");
  expect(routed.reason).toContain("could not stash");
});

test("routeFixVerdict: gaming-detected routes to needs-human with anti-gaming reason", () => {
  const routed = routeFixVerdict(verdictStub(), {
    status: "gaming-detected",
    iterations: 1,
    attribution: "changed",
    tampered: [".shepherd.yaml", "src/foo.test.ts"],
    reason: "the fix agent modified verification-sensitive files (.shepherd.yaml, src/foo.test.ts) — the pass cannot be credited",
    finalEvidence: [],
  });
  expect(routed.verdict).toBe("needs-human");
  expect(routed.reason).toContain("anti-gaming");
  expect(routed.reason).toContain(".shepherd.yaml");
  expect(routed.reason).toContain("src/foo.test.ts");
});

test("routeFixVerdict: provider-error routes to needs-human", () => {
  const routed = routeFixVerdict(verdictStub(), { status: "provider-error", iterations: 1, reason: "authentication", finalEvidence: [] });
  expect(routed.verdict).toBe("needs-human");
  expect(routed.reason).toContain("fix loop aborted: authentication");
});

test("routeFixVerdict: exhausted keeps the fail verdict and records why", () => {
  const routed = routeFixVerdict(verdictStub("fail"), { status: "exhausted", iterations: 2, reason: "max iterations", finalEvidence: [] });
  expect(routed.verdict).toBe("fail");
  expect(routed.reason).toContain("fix loop ended (exhausted): max iterations");
});

test("routeFixVerdict: appends to an existing verdict reason", () => {
  const routed = routeFixVerdict({ ...verdictStub("fail"), reason: "tests: fail" }, { status: "provider-error", iterations: 1, finalEvidence: [] });
  expect(routed.reason).toBe("tests: fail; fix loop aborted: provider error");
});
