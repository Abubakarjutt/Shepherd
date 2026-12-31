/**
 * Task-adaptive gate selection (A3).
 *
 * The harness decides which configured gates apply from the *change shape* —
 * a deterministic classification of the files changed since the base ref. The
 * model never chooses which gates to skip: selection is mechanical, visible
 * in the log, and every skip is recorded as evidence (same shape as a
 * disabled gate's skip), so the verdict always shows what was considered.
 *
 * Fail-closed rule: anything uncertain (no base ref, git failure, empty diff)
 * yields shape "unknown" → NO adaptation → every configured gate runs. Only a
 * confidently docs-only change skips code gates, and tests + security are the
 * verification floor — they are never adaptively skipped.
 *
 * Like the other inspection calls (diff.ts, detectHeadSha) these run git
 * directly on the runner, not through the gate sandbox: selection is about
 * what the workspace looks like, and in docker mode the workspace (including
 * .git) is mounted at /workspace so host-side git sees the same tree.
 */

import type { GateStageId } from "../types";

/** What a change looks like, mechanically, from its changed files. */
export type ChangeShape =
  /** Every changed file is documentation prose — code gates may skip. */
  | "docs-only"
  /** Anything else (source, tests, config, deps) — all gates run. */
  | "code"
  /** Shape could not be determined — no adaptation, fail-closed. */
  | "unknown";

/** Mechanical file kinds the classifier assigns. */
export type FileKind = "docs" | "config-ci" | "deps" | "tests" | "source";

export interface SelectionResult {
  shape: ChangeShape;
  /** Changed files (deduped, repo-relative) — empty when shape is unknown. */
  files: string[];
  /** Per-kind counts over `files`. */
  kinds: Partial<Record<FileKind, number>>;
  /** Why the shape is unknown (only set for "unknown"). */
  reason?: string;
}

/**
 * Stages adaptive selection may skip for a docs-only change. `tests` and
 * `security` are deliberately absent — the verification floor. `ingest` and
 * `hooks` live outside the pipeline and are never selection inputs.
 */
const ADAPTIVE_SKIP_STAGES: readonly GateStageId[] = [
  "lint",
  "typecheck",
  "build",
  "advanced-tests",
  "runtime",
  "coverage",
  "ai-review",
  "property-generation",
];

/** True when this stage may be adaptively skipped for a docs-only change. */
export function adaptivelySkipped(stage: GateStageId): boolean {
  return ADAPTIVE_SKIP_STAGES.includes(stage);
}

const DOC_EXTENSIONS = new Set([".md", ".markdown", ".txt", ".rst", ".adoc", ".asciidoc"]);
const DOC_BASENAME = /^(readme|changelog|contributing|license|copying|notice|authors|code_of_conduct)(\.[a-z0-9]+)?$/i;
const TEST_DIRS = new Set(["tests", "test", "__tests__", "spec"]);
const DEP_BASENAMES = new Set([
  "package.json",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
  "go.mod",
  "go.sum",
  "Cargo.toml",
  "Cargo.lock",
  "pyproject.toml",
  "Pipfile",
  "Pipfile.lock",
  "poetry.lock",
]);
/**
 * Code-bearing extensions. A file under docs/ with one of these is source,
 * not prose — fail-closed: a code change must keep the code gates running
 * even when it lives in a documentation folder.
 */
const CODE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".pyi", ".go", ".rs", ".rb", ".java", ".kt", ".kts", ".swift",
  ".c", ".h", ".cpp", ".cc", ".cxx", ".hpp", ".hh", ".cs", ".php",
  ".sh", ".bash", ".zsh", ".fish", ".sql", ".vue", ".svelte", ".dart",
  ".scala", ".sc", ".clj", ".cljs", ".lua", ".pl", ".pm", ".ex", ".exs",
  ".erl", ".hrl", ".hs", ".ml", ".mli", ".r", ".jl", ".groovy",
]);

/**
 * Classify one repo-relative path. Order matters: tests are matched first
 * (over-detection is safe — a misclassified test file keeps the shape at
 * "code", which only ADDS verification), then the exact-basename kinds
 * (deps manifests, config-ci) — which must precede the generic doc-extension
 * rules so e.g. requirements.txt is deps, not docs — then docs, then source.
 */
export function classifyFile(path: string): FileKind {
  const normalized = path.replace(/\\/g, "/");
  const segments = normalized.split("/");
  const base = segments[segments.length - 1] ?? "";
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot).toLowerCase() : "";

  // Tests: directory membership or test-file naming patterns.
  if (base === "conftest.py") return "tests";
  if (/\.(test|spec)\.[a-z0-9]+$/i.test(base)) return "tests";
  if (/_test\.[a-z0-9]+$/i.test(base)) return "tests";
  if (segments.some((s) => TEST_DIRS.has(s))) return "tests";

  // Dependencies: manifests and lockfiles (exact basenames).
  if (DEP_BASENAMES.has(base)) return "deps";
  if (/^requirements.*\.txt$/i.test(base)) return "deps";

  // Config/CI: Shepherd config, GitHub workflows, container definitions.
  if (base === ".shepherd.yaml" || base === ".shepherd.yml") return "config-ci";
  if (segments[0] === ".github") return "config-ci";
  if (/^dockerfile/i.test(base) || /^docker-compose|^compose\.(yml|yaml)$/i.test(base)) return "config-ci";
  // Extensionless dotfiles (.gitignore, .npmrc, .editorconfig, .envrc, ...) are
  // configuration by convention — never tests, never source — so they must not
  // fall through to the source fallback. Narrow: a dotfile WITH an extension
  // (.babelrc.js, .travis.yml) is not matched and keeps its current kind.
  if (base.startsWith(".") && base.lastIndexOf(".") === 0) return "config-ci";

  // Docs: prose extensions, well-known doc basenames, or anything under a
  // docs/ directory that is not code-bearing.
  if (DOC_EXTENSIONS.has(ext)) return "docs";
  // A basename like LICENSE or NOTICE only means prose when it is not code, and
  // CMakeLists.txt is a build script despite its extension.
  if (base === "CMakeLists.txt") return "source";
  if (DOC_BASENAME.test(base) && !CODE_EXTENSIONS.has(ext)) return "docs";
  if (segments.includes("docs") && !CODE_EXTENSIONS.has(ext)) return "docs";

  return "source";
}

// ── Changed-file computation ─────────────────────────────────────────────

export type ChangedFilesResult = { ok: true; files: string[] } | { ok: false; error: string };

/**
 * Everything that changed relative to the base, in three layers unioned:
 *   1. committed changes (`git diff --name-status -M -z <base>...HEAD`,
 *      three-dot = merge-base semantics, the same convention coverage/ai-review use),
 *   2. uncommitted worktree changes (`git diff --name-status -M -z HEAD` — the
 *      gates run against the worktree, and the fix loop edits it in place),
 *   3. untracked files (`git ls-files --others --exclude-standard`).
 * `-z` keeps paths exact (no core.quotePath mangling of spaces/unicode).
 *
 * Rename detection (A7): with `-M`, git reports moves as R entries carrying
 * BOTH the old and new path; both enter the changed set. Classification is
 * fail-closed, so a file moved between lands is judged at both addresses —
 * a move out of source land (src/foo.ts → docs/foo.md) keeps the shape at
 * "code" instead of silently becoming docs-only. A pure rename (R100) changes
 * no content: behavior preservation is enforced by the tests + security floor
 * (never adaptively skipped) and the runtime probes when enabled.
 */
export async function computeChangedFiles(cwd: string, baseRef: string): Promise<ChangedFilesResult> {
  const committed = await runGitPaths(cwd, ["diff", "--name-status", "-M", "-z", `${baseRef}...HEAD`]);
  if (!committed.ok) return { ok: false, error: committed.error };
  const worktree = await runGitPaths(cwd, ["diff", "--name-status", "-M", "-z", "HEAD"]);
  if (!worktree.ok) return { ok: false, error: worktree.error };
  const untracked = await runGitPaths(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (!untracked.ok) return { ok: false, error: untracked.error };

  const files = new Set<string>();
  for (const text of [committed.text, worktree.text]) {
    for (const p of parseNameStatus(text)) files.add(p);
  }
  for (const p of untracked.text.split("\0")) {
    if (p !== "") files.add(p);
  }
  return { ok: true, files: [...files] };
}

/**
 * Parse `git diff --name-status -z` output: NUL-separated fields — a status
 * token (possibly with a similarity score, e.g. "R100") followed by one path,
 * except rename/copy (R/C), which carry the old AND new path. Returns every
 * path (both sides of a rename), skipping empty tokens.
 */
function parseNameStatus(text: string): string[] {
  const tokens = text.split("\0");
  const paths: string[] = [];
  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i] ?? "";
    if (status === "") {
      i++;
      continue;
    }
    const letter = status[0] ?? "";
    const pathCount = letter === "R" || letter === "C" ? 2 : 1;
    for (let p = 0; p < pathCount; p++) {
      const t = tokens[i + 1 + p];
      if (t !== undefined && t !== "") paths.push(t);
    }
    i += 1 + pathCount;
  }
  return paths;
}

const FAIL_CLOSED = "adaptive selection disabled — fail-closed: every configured gate runs";

/**
 * Determine the change shape for adaptive selection. Never throws; anything
 * uncertain resolves to "unknown" (no adaptation), so a missing base ref or
 * a broken git environment can only ever ADD verification, never remove it.
 */
export async function selectChangeShape(cwd: string, baseRef: string | undefined): Promise<SelectionResult> {
  if (baseRef === undefined || baseRef.trim() === "") {
    return { shape: "unknown", files: [], kinds: {}, reason: `no base ref — ${FAIL_CLOSED}` };
  }
  const result = await computeChangedFiles(cwd, baseRef);
  if (!result.ok) {
    return { shape: "unknown", files: [], kinds: {}, reason: `change detection failed: ${result.error} — ${FAIL_CLOSED}` };
  }
  if (result.files.length === 0) {
    return { shape: "unknown", files: [], kinds: {}, reason: `no changed files since base — ${FAIL_CLOSED}` };
  }
  const kinds: Partial<Record<FileKind, number>> = {};
  for (const f of result.files) {
    const kind = classifyFile(f);
    kinds[kind] = (kinds[kind] ?? 0) + 1;
  }
  const shape: ChangeShape = kinds.docs === result.files.length ? "docs-only" : "code";
  return { shape, files: result.files, kinds };
}

// ── Git runner ───────────────────────────────────────────────────────────

type GitPathsResult = { ok: true; text: string } | { ok: false; error: string };

async function runGitPaths(cwd: string, args: string[]): Promise<GitPathsResult> {
  try {
    const proc = Bun.spawn(["git", ...args], {
      cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) {
      const msg = stderr.trim() || `git ${args[0]} exited with code ${code}`;
      return { ok: false, error: `${msg} (args: ${args.join(" ")})` };
    }
    return { ok: true, text: stdout };
  } catch (err) {
    return {
      ok: false,
      error: `failed to run git: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}