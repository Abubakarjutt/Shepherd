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
 * passes. The full mutation probe (revert the fix, re-run, expect fail) is
 * deliberately NOT done here: stash/revert in an unattended CI workspace risks
 * corrupting the tree on conflicts, and a corrupted workspace is worse than an
 * unattributed pass.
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

/** Workspace commands this module runs, in a fixed order (rev-parse, status, diff). */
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
export async function captureSnapshot(cwd: string, git: GitRunner): Promise<AttributionSnapshot | null> {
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
