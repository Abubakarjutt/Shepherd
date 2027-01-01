/**
 * Docs conformance (docs-driven development R4) — the MANDATED gate stage.
 * Unlike the command gates it runs no commands, so it is never adaptively
 * skipped and never counts toward configuredGates; when docs enforcement is
 * enabled the pipeline runs it on every gate run (disabled → skip evidence,
 * owned by the pipeline).
 *
 * Two judgments, in order:
 *   1. Docset structure (worktree): missing/malformed → fail; unreadable →
 *      error (fail-closed — a docset that cannot be read is never a silent
 *      pass); valid → continue.
 *   2. Spec-driven rule: code-kind changed files against the base ref. Harness
 *      state under .shepherd/** is filtered out first (PRD non-goals:
 *      .shepherd/** never counts as product code). Code changes with no loaded
 *      spec → fail, naming SHEPHERD_SPEC or a `Spec:` PR-description line.
 *
 * Status ordering fail > error > pass mirrors spec-conformance. A missing base
 * ref errors (fail-closed): the changed files cannot be computed — but the
 * docset check still runs first, so a broken docset fails even without one.
 */

import { classifyFile, computeChangedFiles, type ChangedFilesResult } from "../selection";
import { STATE_DIR } from "../../sessions/rollout";
import type { DocProblem } from "../../docs/docset";
import { checkDocSet } from "../../docs/validate";
import type { Spec } from "../../specs/parser";
import type { DocsConfig, Evidence } from "../../types";

export interface DocsConformanceOptions {
  cwd: string;
  docs: DocsConfig;
  /** Detected base ref — the changed files are the diff against it. */
  baseRef?: string;
  /** Loaded change spec (null/undefined = not loaded). */
  spec?: Spec | null;
  /** Frozen changed-files snapshot captured at pipeline start — when present,
   *  conformance judges this snapshot instead of recomputing from the live
   *  working tree. Backward-compatible: absent → compute from cwd/baseRef as before. */
  frozenChangedFiles?: ChangedFilesResult;
}

// Lists in evidence are bounded so a large change cannot blow the report.
const MAX_LIST = 20;
const EXCERPT_LIMIT = 2000;

function clamp(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function clampList(list: string[]): string[] {
  return list.length > MAX_LIST ? [...list.slice(0, MAX_LIST), `… ${list.length - MAX_LIST} more`] : list;
}

/** Harness state (.shepherd/**) never counts as product code (PRD non-goals). */
function isHarnessState(file: string): boolean {
  return file.startsWith(`${STATE_DIR}/`);
}

/** Step 1's pure mapping: docset problems → status (fail > error > pass). */
export function docsetStatus(problems: DocProblem[]): "pass" | "fail" | "error" {
  if (problems.some((p) => p.type === "missing" || p.type === "malformed")) return "fail";
  if (problems.some((p) => p.type === "unreadable")) return "error";
  return "pass";
}

/** Step 2's pure mapping: code-kind changed files vs. spec presence. */
export function specDrivenStatus(codeFileCount: number, hasSpec: boolean): "pass" | "fail" {
  return codeFileCount > 0 && !hasSpec ? "fail" : "pass";
}

/**
 * The pipeline stage: docset structural check first (worktree), then the
 * spec-driven rule over the changed files against the base ref.
 */
export async function docsConformanceStage(opts: DocsConformanceOptions): Promise<Evidence> {
  const started = Date.now();

  // ── Step 1: docset structure (worktree) ─────────────────────────────────
  const docset = checkDocSet(opts.cwd, opts.docs);
  const structure = docsetStatus(docset.problems);
  if (structure !== "pass") {
    const unreadable = docset.problems.filter((p) => p.type === "unreadable").length;
    const reason =
      structure === "fail"
        ? `docset incomplete or malformed — ${docset.problems.length} problem(s) in ${opts.docs.dir}/ (run \`shepherd docs check\`)`
        : `docset could not be read — ${unreadable} unreadable file(s) in ${opts.docs.dir}/ (fail-closed: an unreadable docset is never a silent pass)`;
    return {
      stage: "docs-conformance",
      status: structure,
      durationMs: Date.now() - started,
      details: {
        dir: opts.docs.dir,
        problems: clampList(docset.problems.map((p) => p.detail)),
        problemCount: docset.problems.length,
        unreadableCount: unreadable,
        reason,
      },
      outputExcerpt: clamp(reason, EXCERPT_LIMIT),
    };
  }

  // ── Step 2: spec-driven rule ────────────────────────────────────────────
  const base = opts.baseRef?.trim();
  if (base === undefined || base === "") {
    return {
      stage: "docs-conformance",
      status: "error",
      durationMs: Date.now() - started,
      details: {
        dir: opts.docs.dir,
        reason: "base ref required — cannot compute the changed files docs conformance judges",
      },
    };
  }
  const result = opts.frozenChangedFiles ?? await computeChangedFiles(opts.cwd, base);
  const durationMs = Date.now() - started;
  if (!result.ok) {
    return {
      stage: "docs-conformance",
      status: "error",
      durationMs,
      details: { dir: opts.docs.dir, reason: `change detection failed: ${result.error}` },
    };
  }

  const files = result.files.filter((f) => !isHarnessState(f));
  const codeFiles = files.filter((f) => {
    const kind = classifyFile(f);
    return kind === "source" || kind === "tests";
  });
  // A spec marked `status: done` no longer licenses code changes.
  const hasSpec = opts.spec !== null && opts.spec !== undefined && !opts.spec.closed;
  const status = specDrivenStatus(codeFiles.length, hasSpec);

  if (status === "fail") {
    const reason =
      `${codeFiles.length} code file(s) changed against the base ref but no change spec is loaded — ` +
      "docs-driven development requires a spec for code changes: set SHEPHERD_SPEC or add a `Spec: <id>` line to the PR description";
    return {
      stage: "docs-conformance",
      status: "fail",
      durationMs,
      details: {
        dir: opts.docs.dir,
        files: files.length,
        codeFiles: clampList(codeFiles),
        codeFileCount: codeFiles.length,
        reason,
      },
      outputExcerpt: clamp(reason, EXCERPT_LIMIT),
    };
  }

  const details: Record<string, unknown> = {
    dir: opts.docs.dir,
    files: files.length,
    codeFileCount: codeFiles.length,
  };
  if (codeFiles.length > 0 && opts.spec !== undefined && opts.spec !== null) {
    details.spec = opts.spec.id;
  } else {
    details.note = "no code-kind changes — the spec-driven rule passes vacuously";
  }
  return { stage: "docs-conformance", status: "pass", durationMs, details };
}