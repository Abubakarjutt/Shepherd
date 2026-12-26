/**
 * Prove-the-test attribution (thesis P5: "A test that passes with the fix
 * removed is worthless").
 *
 * The fix loop's anti-gaming core is the harness-owned gate re-run: the agent
 * can never declare victory itself. But a re-run can also pass WITHOUT the
 * agent having changed anything — a flaky gate, or an environmental failure
 * that went away on its own. Such a pass is not attributable to a fix, and
 * crediting it would let "fixed" mean "the failure stopped happening" instead
 * of "the fix worked".
 *
 * This module gives the harness a deterministic attribution check: snapshot the
 * workspace when the fix loop starts (HEAD, porcelain status, diff against
 * HEAD), and re-snapshot when the gates pass. The pass is credited only when
 * the workspace demonstrably changed — the agent committed, edited tracked
 * files, or added untracked ones. Identical snapshots mean the agent fixed
 * nothing: the loop returns "unproven" and cmdGate routes it to needs-human
 * (fail-closed — a pass nobody caused is not a pass).
 *
 * Limits, stated honestly: attribution is a necessary condition, not a
 * sufficient one — the agent could change an unrelated file while a flaky gate
 * passes. The full mutation probe (revert the fix, re-run, expect fail) lives
 * in runRevertProbe below and is OPT-IN (fixLoop.mutationProbe, default OFF):
 * stash/revert in an unattended CI workspace risks corrupting the tree on
 * conflicts, and a corrupted workspace is worse than an unattributed pass. The
 * probe requires a clean workspace at loop start (the CI fresh-checkout case);
 * a dirty start cannot be reconstructed, so it refuses before any mutation.
 * Any probe failure routes the verdict to needs-human: a pass the probe could
 * not demonstrate is never credited (thesis P5). The anti-gaming tampering
 * check in the fix loop runs BEFORE the probe — a pass achieved by weakening
 * tests is always gaming-detected, never probed or credited.
 *
 * "unknown" (workspace is not a git repo, or git is unavailable): the check
 * cannot run. The loop still reports the evidence-driven status, but carries
 * attribution "unknown" so the verdict routing fails closed: an unattributable
 * pass goes to needs-human — a pass we cannot attribute is not credited
 * (thesis P5).
 */

export type FixAttribution = "changed" | "unchanged" | "unknown";

export interface GitResult {
  code: number;
  stdout: string;
}

/** Workspace commands this module runs. Snapshots use a fixed order (rev-parse,
 *  status, diff); the opt-in revert probe additionally runs rev-parse --abbrev-ref,
 *  stash, and checkout — injected test runners key off the full command list. */
export type GitRunner = (args: string[]) => Promise<GitResult>;

export interface AttributionSnapshot {
  headSha: string;
  porcelain: string;
  diff: string;
}

/** Real git in `cwd`. Spawn failures (git missing) degrade to a non-zero exit. */
export function gitRunner(cwd: string): GitRunner {
  return async (args) => {
    try {
      const proc = Bun.spawn(["git", ...args], {
        cwd,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
      });
      const text = await new Response(proc.stdout).text();
      const code = await proc.exited;
      return { code, stdout: text };
    } catch {
      return { code: 127, stdout: "" };
    }
  };
}

/**
 * Snapshot the workspace. Returns null when attribution cannot run (HEAD is
 * unreachable — not a git repo, or git failed). Sequential, fixed command
 * order, so injected test runners can key off the call sequence.
 */
export async function captureSnapshot(_cwd: string, git: GitRunner): Promise<AttributionSnapshot | null> {
  const head = await git(["rev-parse", "HEAD"]);
  if (head.code !== 0) return null;
  const porcelain = await git(["status", "--porcelain"]);
  const diff = await git(["diff", "HEAD"]);
  return { headSha: head.stdout.trim(), porcelain: porcelain.stdout, diff: diff.stdout };
}

/**
 * Compare the end-of-loop snapshot against the start snapshot.
 *  - HEAD moved           → changed (the agent committed a fix)
 *  - porcelain/diff differ → changed (the agent edited or added files)
 *  - both identical        → unchanged (nothing was fixed; a pass is unattributable)
 *  - either snapshot missing → unknown (attribution cannot run)
 */
export async function checkFixAttribution(
  cwd: string,
  start: AttributionSnapshot | null,
  git: GitRunner,
): Promise<FixAttribution> {
  if (start === null) return "unknown";
  const end = await captureSnapshot(cwd, git);
  if (end === null) return "unknown";
  if (end.headSha !== start.headSha) return "changed";
  if (end.porcelain !== start.porcelain || end.diff !== start.diff) return "changed";
  return "unchanged";
}

// ── Mutation probe (thesis P5, full form — opt-in) ────────────────────────

export type RevertProbeStatus = "proven" | "flaky-pass" | "probe-error";

export interface RevertProbeResult {
  status: RevertProbeStatus;
  detail: string;
}

/** Stash message for the probe's revert stash — identifiable for manual recovery. */
const PROBE_STASH_MESSAGE = "shepherd-revert-probe";

/**
 * Revert the workspace to the pre-fix state, re-run the gates, and check they
 * FAIL: a pass that survives the revert was not caused by the fix (flaky or
 * environmental). This is the full form of prove-the-test — attribution only
 * shows the workspace CHANGED; the probe shows the change CAUSED the pass.
 *
 * Every git failure is fail-closed as "probe-error" (the caller routes to
 * needs-human — an undemonstrated pass is never credited). Protocol:
 *
 *  1. Guard: the start snapshot must be clean (empty porcelain and diff). The
 *     revert target is only reconstructable from a clean checkout — the CI
 *     fresh-checkout case. A dirty start refuses the probe BEFORE any mutation.
 *  2. Snapshot the post-fix state — the restore reference.
 *  3. Resolve the branch name (detached HEAD reports "HEAD").
 *  4. `git stash push --include-untracked` saves the post-fix leftovers (the
 *     agent's uncommitted edits, if any). When nothing is dirty, real git
 *     exits 0 with "No local changes to save" and leaves no entry.
 *  5. When the agent committed (end HEAD ≠ start HEAD), `git checkout <start
 *     HEAD>` moves tracked state to the pre-fix commit. A refused checkout
 *     leaves HEAD unmoved; the workspace is restored (pop leftovers if any)
 *     and the probe fails closed.
 *  6. Run the gates on the reverted workspace (wrapped — restore still runs).
 *  7. Verdict: any fail/error evidence → "proven"; otherwise → "flaky-pass".
 *  8. Restore, ALWAYS: re-checkout the branch (or the end HEAD when detached),
 *     pop the stash only when leftovers were stashed (popping an empty stash
 *     fails spuriously), then re-snapshot and compare against the post-fix
 *     state. Divergence → probe-error: agent changes may be incomplete.
 *
 * Note: `git stash pop` restores worktree changes but not necessarily the
 * index — staged edits that don't round-trip are caught by the step-8 verify
 * and fail closed. The structural `{ status: string }` gate type keeps this
 * module dependency-free; Evidence[] from the gate runner is assignable.
 */
export async function runRevertProbe(
  cwd: string,
  git: GitRunner,
  start: AttributionSnapshot,
  runGates: () => Promise<Array<{ status: string }>>,
): Promise<RevertProbeResult> {
  // 1. Clean-start guard — before any mutation, so a dirty workspace is untouched.
  if (start.porcelain !== "" || start.diff !== "") {
    return {
      status: "probe-error",
      detail:
        "start workspace was dirty — the revert target cannot be reconstructed (the probe requires a clean checkout at loop start)",
    };
  }
  // 2. Restore reference: the post-fix state.
  const end = await captureSnapshot(cwd, git);
  if (end === null) {
    return {
      status: "probe-error",
      detail: "cannot snapshot the post-fix workspace — probe aborted before any mutation",
    };
  }
  // 3. Which ref re-attaches HEAD after the revert?
  const branch = await git(["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branch.code !== 0) {
    return {
      status: "probe-error",
      detail: "cannot resolve the current branch — probe aborted before any mutation",
    };
  }
  const branchName = branch.stdout.trim();
  const committed = end.headSha !== start.headSha;
  const hadUncommitted = end.porcelain !== "" || end.diff !== "";

  /** Restore the post-fix state and verify it matches `end`. Error detail or undefined. */
  const restore = async (needCheckout: boolean, needPop: boolean): Promise<string | undefined> => {
    if (needCheckout) {
      const back = await git(["checkout", branchName === "HEAD" ? end.headSha : branchName]);
      if (back.code !== 0) {
        return "restore checkout failed — the workspace may be mid-revert; inspect manually";
      }
    }
    if (needPop) {
      const pop = await git(["stash", "pop"]);
      if (pop.code !== 0) {
        return "stash pop failed — post-fix changes remain in the stash (git stash list); inspect manually";
      }
    }
    const after = await captureSnapshot(cwd, git);
    if (
      after === null ||
      after.headSha !== end.headSha ||
      after.porcelain !== end.porcelain ||
      after.diff !== end.diff
    ) {
      return "workspace state diverged after restore — agent changes may be incomplete; inspect manually";
    }
    return undefined;
  };

  // 4. Stash the post-fix leftovers.
  const stash = await git(["stash", "push", "--include-untracked", "-m", PROBE_STASH_MESSAGE]);
  if (stash.code !== 0) {
    return {
      status: "probe-error",
      detail: "could not stash the post-fix state — probe aborted; workspace untouched",
    };
  }
  // 5. Move tracked state to the pre-fix commit (only when the agent committed).
  if (committed) {
    const revert = await git(["checkout", start.headSha]);
    if (revert.code !== 0) {
      // HEAD never moved — restore = pop leftovers (if any) + verify.
      const err = await restore(false, hadUncommitted);
      return {
        status: "probe-error",
        detail:
          err !== undefined
            ? `checkout of ${start.headSha} refused — revert not possible; ${err}`
            : `checkout of ${start.headSha} refused — revert not possible; workspace restored to the post-fix state`,
      };
    }
  }
  // 6. Re-run the gates on the reverted workspace. A throw still restores.
  let gateError: string | undefined;
  let evidence: Array<{ status: string }> | undefined;
  try {
    evidence = await runGates();
  } catch (err) {
    gateError = err instanceof Error ? err.message : String(err);
  }
  // 7-8. Verdict, then restore (always) and verify.
  const restoreError = await restore(committed, hadUncommitted);
  if (gateError !== undefined) {
    return {
      status: "probe-error",
      detail: `gate re-run threw during probe: ${gateError}${restoreError !== undefined ? `; ${restoreError}` : ""}`,
    };
  }
  if (restoreError !== undefined) {
    return { status: "probe-error", detail: restoreError };
  }
  const failing = evidence?.some((e) => e.status === "fail" || e.status === "error") ?? false;
  return failing
    ? {
        status: "proven",
        detail: "reverted to the pre-fix state — gates failed again; the pass is caused by the fix",
      }
    : {
        status: "flaky-pass",
        detail:
          "reverted to the pre-fix state — gates STILL passed; the pass is not caused by the fix (flaky or environmental)",
      };
}

// ── Anti-gaming: verifier tampering detection ─────────────────────────────
//
// The fix loop's prompt forbids weakening tests or touching gate config to force
// a pass (fixLoop.ts buildFixPrompt). This check enforces that rule mechanically
// (constraint ladder: encode the rule, don't just state it). After the agent
// acts, diff the workspace against the loop-start HEAD and flag any
// verification-sensitive file the agent changed: gate config / CI workflows
// (any change), or test files (modified or deleted — adding a test file is
// strengthening, not gaming, so status A is not flagged).

/** Gate-definition files — changing what is verified is unambiguous gaming. */
function isGateConfigFile(path: string): boolean {
  return (
    path === ".shepherd.yaml" ||
    path === ".shepherd.example.yaml" ||
    path === "bunfig.toml" ||
    path.startsWith(".github/workflows/")
  );
}

/** Test files across common ecosystems (naming conventions + test directories). */
export function isTestFile(path: string): boolean {
  const base = path.slice(path.lastIndexOf("/") + 1);
  if (/\.test\.[cm]?[jt]sx?$/.test(base)) return true;
  if (/\.spec\.[cm]?[jt]sx?$/.test(base)) return true;
  if (/^test_.+\.py$/.test(base) || /_test\.py$/.test(base)) return true;
  if (/_test\.(go|rb)$/.test(base) || /^test_.+\.(go|rb)$/.test(base)) return true;
  if (/(^|\/)(tests?|__tests__|spec)\//.test(path)) return true;
  return false;
}

/**
 * Parse `git diff --name-status` output into the verification-sensitive files the
 * agent changed. Status letters: M modified, A added, D deleted, R renamed.
 * Gate config/CI: any change is tampering. Test files: modified or deleted is
 * tampering; added (A) is not (adding tests is strengthening).
 */
function parseTamperedFiles(nameStatus: string): string[] {
  const tampered: string[] = [];
  for (const line of nameStatus.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const parts = trimmed.split("\t");
    const status = parts[0]?.charAt(0) ?? "";
    // A rename carries both names: moving a test out of the suite counts.
    for (const path of parts.slice(1)) {
      if (isGateConfigFile(path) || (isTestFile(path) && status !== "A")) {
        tampered.push(path);
        break;
      }
    }
  }
  return tampered;
}

/** Rebuild a file's new side from a full-context diff. */
function newSide(diff: string): string {
  const body = diff.slice(diff.indexOf("\n@@"));
  return body
    .split("\n")
    .filter((l) => l.startsWith(" ") || l.startsWith("+"))
    .map((l) => l.slice(1))
    .join("\n");
}

/** Canonical form of package.json's scripts; unparseable text never equals a parsed one. */
export function scriptsOf(text: string): string {
  try {
    const parsed = JSON.parse(text) as { scripts?: unknown };
    return JSON.stringify(parsed.scripts ?? {});
  } catch {
    return `unparseable:${text}`;
  }
}

/** Untracked, unignored files; empty outside a git repository. */
export function untrackedFiles(cwd: string): string[] {
  const proc = Bun.spawnSync(["git", "ls-files", "--others", "--exclude-standard"], { cwd, stderr: "ignore" });
  return proc.exitCode === 0 ? proc.stdout.toString().split("\n").filter((p) => p !== "") : [];
}

/**
 * Detect whether the fix agent tampered with verification-sensitive files.
 * Returns the list of such files the agent changed, or null when the check
 * cannot run (git diff failed) — the caller fails closed on null (a pass we
 * cannot verify as un-gamed is not credited).
 *
 * Compares the working tree against the loop-start HEAD, so it captures both
 * committed and uncommitted agent changes. Untracked additions never appear in
 * `git diff`, so a newly added test file is not flagged (adding tests is not
 * gaming the existing gates).
 */
export async function detectVerifierTampering(
  git: GitRunner,
  start: AttributionSnapshot,
  untracked: readonly string[] = [],
): Promise<string[] | null> {
  const diff = await git(["diff", "--name-status", "-M", start.headSha]);
  if (diff.code !== 0) return null;
  const tampered = parseTamperedFiles(diff.stdout);
  // Untracked files never appear in the diff: a new workflow or bunfig still counts.
  tampered.push(...untracked.filter((path) => isGateConfigFile(path)));
  // package.json scripts are what the gate commands run.
  if (diff.stdout.split("\n").some((l) => l.endsWith("\tpackage.json"))) {
    const before = await git(["show", `${start.headSha}:package.json`]);
    const after = await git(["diff", "--unified=100000", start.headSha, "--", "package.json"]);
    if (after.code !== 0 || (before.code === 0 && scriptsOf(before.stdout) !== scriptsOf(newSide(after.stdout)))) {
      tampered.push("package.json");
    }
  }
  return tampered;
}
