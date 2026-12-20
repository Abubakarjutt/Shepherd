/**
 * runRevertProbe tests — the opt-in mutation probe (prove-the-test full form,
 * thesis P5): revert the workspace to the pre-fix state, re-run the gates,
 * expect fail. A scripted git runner keys off the FULL command list (the probe
 * runs rev-parse --abbrev-ref / stash / checkout, which the snapshot-only
 * scriptedGit in fixLoop.test.ts would misroute) and records the call sequence
 * so the exact protocol — and the restore-on-every-path guarantee — is asserted.
 *
 * ALL git access is injected; no real git, workspace, or API is touched.
 */

import { test, expect } from "bun:test";
import { runRevertProbe, type AttributionSnapshot, type GitRunner } from "../src/gates/proveTest";

interface ProbeStep {
  /** Response for `rev-parse HEAD` (snapshots). */
  head?: string;
  /** Response for `rev-parse --abbrev-ref HEAD`. */
  branch?: string;
  /** Response for `status --porcelain`. */
  status?: string;
  /** Response for `diff HEAD`. */
  diff?: string;
  /** Exit code for the command at this position (default 0). */
  code?: number;
}

/**
 * Positional git script: every call consumes one step; commands are keyed by
 * shape (rev-parse HEAD / rev-parse --abbrev-ref / status / everything else).
 * Steps beyond the script fail like a missing repo. Calls are recorded as
 * joined argument lists for sequence assertions.
 */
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

/** The three steps one snapshot consumes (rev-parse HEAD, status, diff). */
function snap(head: string, status = "", diff = ""): ProbeStep[] {
  return [{ head }, { status }, { diff }];
}

const cleanStart: AttributionSnapshot = { headSha: "aaaa1111", porcelain: "", diff: "" };
const failGates = async (): Promise<Array<{ status: string }>> => [{ status: "fail" }];
const passGates = async (): Promise<Array<{ status: string }>> => [{ status: "pass" }];

// ── verdicts ─────────────────────────────────────────────────────────────

test("proven: committed fix, gates fail again after revert — exact call sequence", async () => {
  const { git, calls } = probeGit([
    ...snap("bbbb2222"), // end snapshot — post-fix, clean
    { branch: "main" }, // rev-parse --abbrev-ref HEAD
    {}, // stash push — ok (nothing left over; real git exits 0)
    {}, // checkout aaaa1111 — revert to pre-fix commit
    {}, // checkout main — restore re-attaches the branch
    ...snap("bbbb2222"), // verify snapshot — matches end
  ]);
  const result = await runRevertProbe("/ws", git, cleanStart, failGates);
  expect(result.status).toBe("proven");
  expect(result.detail).toContain("gates failed again");
  expect(result.detail).toContain("caused by the fix");
  expect(calls).toEqual([
    "rev-parse HEAD",
    "status --porcelain",
    "diff HEAD",
    "rev-parse --abbrev-ref HEAD",
    "stash push --include-untracked -m shepherd-revert-probe",
    "checkout aaaa1111",
    "checkout main",
    "rev-parse HEAD",
    "status --porcelain",
    "diff HEAD",
  ]);
});

test("proven: uncommitted fix — the stash IS the revert, pop restores, no checkout", async () => {
  const dirty = " M a.txt\n";
  const dirtyDiff = "diff --git a/a.txt b/a.txt\n";
  const { git, calls } = probeGit([
    ...snap("aaaa1111", dirty, dirtyDiff), // end snapshot — dirty
    { branch: "main" },
    {}, // stash push — saves the leftovers, cleaning the worktree to pre-fix
    {}, // stash pop — restore
    ...snap("aaaa1111", dirty, dirtyDiff), // verify — matches end
  ]);
  const result = await runRevertProbe("/ws", git, cleanStart, failGates);
  expect(result.status).toBe("proven");
  expect(calls.some((c) => c.startsWith("checkout"))).toBe(false);
  expect(calls).toContain("stash pop");
});

test("flaky-pass: gates still pass after revert — restore still runs", async () => {
  const { git, calls } = probeGit([
    ...snap("aaaa1111", " M a.txt\n", "diff"),
    { branch: "main" },
    {}, // stash
    {}, // pop — restore ran despite the negative verdict
    ...snap("aaaa1111", " M a.txt\n", "diff"),
  ]);
  const result = await runRevertProbe("/ws", git, cleanStart, passGates);
  expect(result.status).toBe("flaky-pass");
  expect(result.detail).toContain("STILL passed");
  expect(result.detail).toContain("not caused by the fix");
  expect(calls).toContain("stash pop");
  expect(calls).toHaveLength(9);
});

test("error evidence after revert counts as failing → proven", async () => {
  // committed case: stash, revert checkout, restore checkout, verify
  const { git } = probeGit([...snap("bbbb2222"), { branch: "main" }, {}, {}, {}, ...snap("bbbb2222")]);
  const result = await runRevertProbe("/ws", git, cleanStart, async () => [{ status: "error" }]);
  expect(result.status).toBe("proven");
});

// ── fail-closed guards and errors ────────────────────────────────────────

test("dirty start refuses the probe before any mutation", async () => {
  const { git, calls } = probeGit([]);
  let gateRuns = 0;
  const gates = async (): Promise<Array<{ status: string }>> => {
    gateRuns++;
    return [];
  };
  const porcelainDirty = await runRevertProbe("/ws", git, { ...cleanStart, porcelain: " M a.txt\n" }, gates);
  expect(porcelainDirty.status).toBe("probe-error");
  expect(porcelainDirty.detail).toContain("dirty");
  const diffDirty = await runRevertProbe("/ws", git, { ...cleanStart, diff: "diff --git a/a.txt" }, gates);
  expect(diffDirty.status).toBe("probe-error");
  expect(calls).toHaveLength(0); // guard fires before even a snapshot
  expect(gateRuns).toBe(0);
});

test("unsnapshottable workspace aborts before any mutation", async () => {
  const { git, calls } = probeGit([{ code: 128 }]); // rev-parse HEAD fails → snapshot null
  let gateRuns = 0;
  const result = await runRevertProbe("/ws", git, cleanStart, async () => {
    gateRuns++;
    return [];
  });
  expect(result.status).toBe("probe-error");
  expect(result.detail).toContain("cannot snapshot");
  expect(calls).toHaveLength(1);
  expect(gateRuns).toBe(0);
});

test("branch-resolution failure aborts before any mutation", async () => {
  const { git, calls } = probeGit([...snap("bbbb2222"), { code: 1 }]);
  let gateRuns = 0;
  const result = await runRevertProbe("/ws", git, cleanStart, async () => {
    gateRuns++;
    return [];
  });
  expect(result.status).toBe("probe-error");
  expect(result.detail).toContain("branch");
  expect(calls.some((c) => c.startsWith("stash"))).toBe(false);
  expect(calls.some((c) => c.startsWith("checkout"))).toBe(false);
  expect(gateRuns).toBe(0);
});

test("stash failure aborts; gates never run; tracked state untouched", async () => {
  const { git, calls } = probeGit([...snap("bbbb2222"), { branch: "main" }, { code: 1 }]);
  let gateRuns = 0;
  const result = await runRevertProbe("/ws", git, cleanStart, async () => {
    gateRuns++;
    return [];
  });
  expect(result.status).toBe("probe-error");
  expect(result.detail).toContain("could not stash");
  expect(calls.some((c) => c.startsWith("checkout"))).toBe(false);
  expect(gateRuns).toBe(0);
});

test("checkout refusal restores the workspace (HEAD never moved) and fails closed", async () => {
  const { git, calls } = probeGit([
    ...snap("bbbb2222"), // end — clean, committed
    { branch: "main" },
    {}, // stash ok
    { code: 1 }, // checkout aaaa1111 REFUSED
    ...snap("bbbb2222"), // verify — HEAD never moved, matches end
  ]);
  const result = await runRevertProbe("/ws", git, cleanStart, failGates);
  expect(result.status).toBe("probe-error");
  expect(result.detail).toContain("refused");
  expect(result.detail).toContain("workspace restored");
  expect(calls.some((c) => c.startsWith("checkout main"))).toBe(false); // no restore checkout needed
  expect(calls).toHaveLength(9);
});

test("restore divergence fails closed — agent changes may be incomplete", async () => {
  const { git } = probeGit([
    ...snap("aaaa1111", " M a.txt\n", "diff"), // end — dirty
    { branch: "main" },
    {}, // stash
    {}, // pop
    ...snap("aaaa1111", " M b.txt\n", "diff"), // verify — porcelain differs!
  ]);
  const result = await runRevertProbe("/ws", git, cleanStart, failGates);
  expect(result.status).toBe("probe-error");
  expect(result.detail).toContain("diverged");
});

test("stash pop failure reports the stash for manual recovery; verify is skipped", async () => {
  const { git, calls } = probeGit([
    ...snap("aaaa1111", " M a.txt\n", "diff"),
    { branch: "main" },
    {}, // stash ok
    { code: 1 }, // pop FAILS
  ]);
  const result = await runRevertProbe("/ws", git, cleanStart, failGates);
  expect(result.status).toBe("probe-error");
  expect(result.detail).toContain("stash pop failed");
  expect(result.detail).toContain("git stash list");
  expect(calls).toHaveLength(6); // restore aborted at pop — verify snapshot never ran
});

test("gate throw during probe still restores the workspace", async () => {
  const { git, calls } = probeGit([
    ...snap("aaaa1111", " M a.txt\n", "diff"),
    { branch: "main" },
    {}, // stash
    {}, // pop — restore ran despite the throw
    ...snap("aaaa1111", " M a.txt\n", "diff"),
  ]);
  const result = await runRevertProbe("/ws", git, cleanStart, async () => {
    throw new Error("gate runner exploded");
  });
  expect(result.status).toBe("probe-error");
  expect(result.detail).toContain("gate runner exploded");
  expect(calls).toContain("stash pop");
});

test("detached HEAD restores by end sha, not branch name", async () => {
  const { git, calls } = probeGit([
    ...snap("bbbb2222"), // end — committed
    { branch: "HEAD" }, // detached
    {}, // stash
    {}, // checkout aaaa1111 (revert)
    {}, // checkout bbbb2222 (restore — end sha)
    ...snap("bbbb2222"),
  ]);
  const result = await runRevertProbe("/ws", git, cleanStart, failGates);
  expect(result.status).toBe("proven");
  expect(calls).toContain("checkout bbbb2222");
  expect(calls.some((c) => c === "checkout HEAD")).toBe(false);
});
