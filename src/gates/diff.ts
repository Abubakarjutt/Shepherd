/**
 * Diff infrastructure shared by G3 (diff coverage) and G4 (AI review).
 *
 * These are Shepherd's own inspection calls — like detectHeadSha in the CLI
 * they run git directly on the runner, not through the gate sandbox. In
 * docker mode the workspace (including .git) is mounted at /workspace, so
 * host-side git sees the same tree the container does.
 */

export interface BaseRef {
  /** The ref/sha to diff against. Always used three-dot (`<base>...HEAD`),
   *  i.e. against the merge-base, so unrelated base commits don't pollute
   *  the diff. */
  ref: string;
  source: "env-sha" | "env-ref" | "git" | "stale-sha";
  /** When source is "stale-sha": the SHEPHERD_BASE_SHA value that was
   *  superseded — a strict ancestor of `ref`, i.e. main advanced after the
   *  event was created and the frozen SHA no longer marks the base the
   *  checkout was merged onto. */
  superseded?: string;
}

const BASE_REF_CANDIDATES = ["origin/main", "origin/master", "main", "master"];

/**
 * Detect the base ref to diff against, in priority order:
 *   1. SHEPHERD_BASE_SHA  — exact base commit (CI: github.event.pull_request.base.sha).
 *      The event SHA is frozen at PR-creation time; when the first existing
 *      base candidate strictly contains it AND the checkout has advanced
 *      beyond that candidate (the CI merge-commit topology), the candidate
 *      IS the base the checkout was merged onto — return it as source
 *      "stale-sha" with the superseded SHA recorded. Otherwise (the
 *      candidate IS the checkout, diverged history, unresolvable SHA, no
 *      candidate) keep the env SHA exactly as before, fail-closed.
 *   2. SHEPHERD_BASE_REF  — named ref (CI or local override); current by nature.
 *   3. git rev-parse --verify of origin/main, origin/master, main, master
 * Returns null when no base can be resolved — callers then treat diff-dependent
 * gates (coverage minDiff, ai-review) as error/needs-human.
 */
export async function detectBaseRef(cwd: string): Promise<BaseRef | null> {
  const sha = process.env.SHEPHERD_BASE_SHA?.trim();
  if (sha) {
    // The first existing candidate decides. If it strictly contains the event
    // SHA, diffing/spec-loading against the frozen SHA would drag in every
    // main-side change since PR creation (and miss amendments that landed
    // after it) — substitute the candidate. But substitution is only correct
    // when the checkout actually advanced PAST the candidate: CI checks out
    // the merge commit built on the current base head, so the candidate is a
    // strict ancestor of HEAD. When the candidate IS HEAD — a local
    // single-branch run with the change committed on main — substituting
    // would empty the diff and blind the gate, so the env SHA is kept.
    // Diverged histories and unresolvable SHAs also keep the env SHA:
    // fail-closed as today.
    for (const candidate of BASE_REF_CANDIDATES) {
      if (!(await gitRefExists(cwd, candidate))) continue;
      if ((await isStrictAncestor(cwd, sha, candidate)) && (await isStrictAncestor(cwd, candidate, "HEAD"))) {
        return { ref: candidate, source: "stale-sha", superseded: sha };
      }
      break;
    }
    return { ref: sha, source: "env-sha" };
  }
  const ref = process.env.SHEPHERD_BASE_REF?.trim();
  if (ref) return { ref, source: "env-ref" };
  for (const candidate of BASE_REF_CANDIDATES) {
    if (await gitRefExists(cwd, candidate)) return { ref: candidate, source: "git" };
  }
  return null;
}

/**
 * True when `a` is an ancestor of `b` AND the two resolve to different SHAs
 * (merge-base --is-ancestor alone exits 0 for equal revs). An unresolvable
 * `a` (force-pushed away) fails closed → false.
 */
async function isStrictAncestor(cwd: string, a: string, b: string): Promise<boolean> {
  try {
    const anc = Bun.spawn(["git", "merge-base", "--is-ancestor", a, b], {
      cwd,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    if ((await anc.exited) !== 0) return false;
    const shas = Bun.spawn(["git", "rev-parse", a, b], {
      cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const [out, code] = await Promise.all([new Response(shas.stdout).text(), shas.exited]);
    if (code !== 0) return false;
    const [shaA, shaB] = out.trim().split("\n");
    return shaA !== undefined && shaB !== undefined && shaA !== shaB;
  } catch {
    return false;
  }
}

async function gitRefExists(cwd: string, ref: string): Promise<boolean> {
  try {
    const proc = Bun.spawn(["git", "rev-parse", "--verify", "--quiet", ref], {
      cwd,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    const code = await proc.exited;
    return code === 0;
  } catch {
    return false;
  }
}

// ── Changed lines (for diff coverage) ────────────────────────────────────

export type ChangedLinesResult =
  | { ok: true; files: Map<string, Set<number>> }
  | { ok: false; error: string };

/**
 * Parse a zero-context diff from the merge base into the set of lines added on
 * the new side, per file. Hunk headers (`@@ -a,b +c,d @@`) are authoritative:
 * `d` new-side lines starting at `c`. Deletion-only hunks (d=0) contribute
 * nothing; whole new files contribute all their lines.
 */
export async function changedLines(
  cwd: string,
  baseRef: string,
): Promise<ChangedLinesResult> {
  const diff = await runGitDiff(cwd, baseRef, "--unified=0");
  if (diff.error !== undefined) return { ok: false, error: diff.error };

  const files = new Map<string, Set<number>>();
  let current: string | null = null;
  let currentLines: Set<number> | null = null;

  // "+++ " is a file header only between "diff --git" and the first hunk; inside
  // a hunk it is an added line that begins with "++ ".
  let inHeader = false;
  for (const line of diff.text.split("\n")) {
    if (line.startsWith("diff --git ")) inHeader = true;
    else if (line.startsWith("@@ ")) inHeader = false;
    if (inHeader && line.startsWith("+++ ")) {
      // Commit the previous file before switching to the next one.
      if (current !== null && currentLines !== null) files.set(current, currentLines);
      const path = normalizeDiffPath(line.slice(4));
      // "/dev/null" on the +++ side means a deletion — no added lines.
      current = path === "/dev/null" ? null : path;
      currentLines = current === null ? null : new Set<number>();
      continue;
    }
    if (current === null || currentLines === null) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      for (let i = 0; i < count; i++) currentLines.add(start + i);
    }
  }

  // Flush the last file (intermediate files were committed at each header).
  // Empty sets are kept: a file touched with only deletions still counts as
  // "changed" — it simply has no added lines to cover.
  if (current !== null && currentLines !== null) files.set(current, currentLines);
  return { ok: true, files };
}

/** Strip the `b/` (or `a/`) prefix git uses in diff headers. */
function normalizeDiffPath(raw: string): string {
  const path = raw.trim();
  if (path.startsWith("b/")) return path.slice(2);
  if (path.startsWith("a/")) return path.slice(2);
  return path;
}

// ── Diff text (for AI review) ────────────────────────────────────────────

export type DiffTextResult =
  | {
      ok: true;
      /** The diff text (default 3-line context), truncated to maxChars. */
      text: string;
      /** Number of files in the diff (from `diff --git` headers). */
      fileCount: number;
      /** True when the text was truncated to maxChars. */
      truncated: boolean;
    }
  | { ok: false; error: string };

/**
 * Produce the review diff (merge base to working tree, default
 * context), truncated to maxChars characters. An empty diff (no changes
 * since base) yields empty text — callers decide what that means.
 */
export async function diffText(
  cwd: string,
  baseRef: string,
  maxChars = 200_000,
): Promise<DiffTextResult> {
  const diff = await runGitDiff(cwd, baseRef, "--no-color");
  if (diff.error !== undefined) return { ok: false, error: diff.error };

  const fileCount = diff.text.split("\n").filter((l) => l.startsWith("diff --git ")).length;
  if (diff.text.length > maxChars) {
    return { ok: true, text: diff.text.slice(0, maxChars), fileCount, truncated: true };
  }
  return { ok: true, text: diff.text, fileCount, truncated: false };
}

// ── Shared git-diff runner ───────────────────────────────────────────────

interface GitDiffResult {
  text: string;
  error?: string;
}

async function git(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["git", "-c", "core.quotepath=false", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout, stderr };
}

/**
 * The change from the merge base to the working tree, new files included: the
 * same code the command gates run. Committed work alone would hide whatever a
 * task or a fix has not committed yet.
 */
async function runGitDiff(cwd: string, baseRef: string, extraArgs: string): Promise<GitDiffResult> {
  try {
    const tracked = await git(cwd, ["diff", extraArgs, "--merge-base", baseRef]);
    if (tracked.code !== 0) {
      return { text: "", error: `${tracked.stderr.trim() || `git diff exited with code ${tracked.code}`} (base: ${baseRef})` };
    }
    // `.shepherd` holds the harness's own run logs.
    const others = await git(cwd, ["ls-files", "--others", "--exclude-standard", "-z", "--", ".", ":(exclude).shepherd"]);
    if (others.code !== 0) return { text: "", error: `cannot list new files: ${others.stderr.trim()}` };
    let text = tracked.stdout;
    for (const file of others.stdout.split("\0").filter((p) => p !== "")) {
      // Exit 1 means "they differ", which a new file always does.
      text += (await git(cwd, ["diff", extraArgs, "--no-index", "--", "/dev/null", file])).stdout;
    }
    return { text };
  } catch (err) {
    return {
      text: "",
      error: `failed to run git diff: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
