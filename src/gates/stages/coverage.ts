/**
 * G3 coverage gate: run the configured coverage command under the sandbox,
 * then measure overall and (optionally) diff coverage against thresholds.
 *
 * Data sources, in priority order:
 *   1. coverage/coverage-summary.json — istanbul/nyc JSON summary (total.lines.pct)
 *   2. lcov.info (coverage/lcov.info or lcov.info) — LF/LH sums for overall,
 *      plus DA:<line>,<hits> records for diff coverage
 *   3. istanbul-style percentage text in the command output
 *      ("Lines : 85.9%", "Statements : 85.5%", or an "All files | …" table)
 *
 * Status mapping (design.md §4):
 *   spawn error / timeout        → error  (needs-human)
 *   command exit ≠ 0            → fail   (the coverage run itself failed)
 *   exit 0 but no parseable data → error  (needs-human — never a silent pass)
 *   threshold below             → fail
 *   otherwise                   → pass
 *
 * Diff coverage (minDiff) measures the lines ADDED by the PR against the
 * base ref: a changed line with a DA record counts covered/missed; a changed
 * line with no DA record is not coverable (comments, blanks, declarations)
 * and is ignored; zero coverable changed lines passes vacuously (noted in
 * details). Diff coverage requires lcov DA data — and note that the coverage
 * tool must report uncovered files (e.g. nyc --all), otherwise brand-new
 * untested files are invisible to it.
 */

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Evidence, SandboxConfig } from "../../types";
import { changedLines, type ChangedLinesResult } from "../diff";
import { runCommand } from "../runner";

export interface CoverageStageOptions {
  /** The coverage command (required when the gate is enabled — config enforces it). */
  command: string;
  sandbox: SandboxConfig;
  timeoutMs: number;
  cwd: string;
  /** Overall line-coverage threshold, 0–100 (undefined = no minimum). */
  minOverall?: number;
  /** Changed-lines coverage threshold, 0–100 (undefined = no minimum). */
  minDiff?: number;
  /** Detected base ref — required for minDiff. */
  baseRef?: string;
  /** Frozen changed-lines snapshot captured at pipeline start — when present,
   *  diff coverage judges this snapshot instead of recomputing from the live
   *  working tree. Backward-compatible: absent → compute from cwd/baseRef as before. */
  frozenChangedLines?: ChangedLinesResult;
}

interface CoverageData {
  /** Which source produced the overall percentage. */
  source: "istanbul-summary" | "lcov" | "text";
  overall: number;
  /** Per-line coverage from lcov DA records (file → line → covered). */
  lcovLines?: Map<string, Map<number, boolean>>;
}

export async function coverageStage(opts: CoverageStageOptions): Promise<Evidence> {
  const start = Date.now();
  const res = await runCommand(opts.command, {
    sandbox: opts.sandbox,
    timeoutMs: opts.timeoutMs,
    cwd: opts.cwd,
  });
  const durationMs = Date.now() - start;

  if (!res.ok) {
    return {
      stage: "coverage",
      status: "error",
      durationMs,
      outputExcerpt: res.error,
      details: { reason: res.error },
    };
  }
  if (res.timedOut) {
    return {
      stage: "coverage",
      status: "error",
      durationMs,
      outputExcerpt: res.output,
      details: { reason: `command timed out after ${opts.timeoutMs}ms` },
    };
  }
  if (res.exitCode !== 0) {
    // The coverage run itself failed (e.g. tests failed while collecting).
    return {
      stage: "coverage",
      status: "fail",
      exitCode: res.exitCode ?? undefined,
      durationMs,
      outputExcerpt: res.output,
      details: { reason: `coverage command exited with code ${res.exitCode}` },
    };
  }

  // ── Parse coverage data ────────────────────────────────────────────────
  const data = parseCoverage(opts.cwd, res.output, start);
  if (data === null) {
    return {
      stage: "coverage",
      status: "error",
      durationMs,
      outputExcerpt: res.output,
      details: {
        reason:
          "coverage data not found — supported sources: coverage/coverage-summary.json, " +
          "lcov.info (coverage/lcov.info or lcov.info), or istanbul-style percentage text " +
          "(Lines/Statements/All files)",
      },
    };
  }

  // ── Thresholds ─────────────────────────────────────────────────────────
  const failures: string[] = [];
  const details: Record<string, unknown> = {
    source: data.source,
    overall: data.overall,
  };
  if (opts.minOverall !== undefined) {
    details.minOverall = opts.minOverall;
    if (data.overall < opts.minOverall) {
      failures.push(`overall coverage ${data.overall}% < minOverall ${opts.minOverall}%`);
    }
  }

  if (opts.minDiff !== undefined) {
    details.minDiff = opts.minDiff;
    const diff = await computeDiffCoverage(opts, data);
    if (!diff.ok) {
      // minDiff was configured but cannot run. If a threshold already failed,
      // the verdict is fail anyway (assembleVerdict: any fail → fail); record
      // the impossibility in details so the reviewer sees it. Otherwise this
      // stage errors → needs-human.
      details.diffNote = diff.error;
      if (failures.length === 0) {
        return {
          stage: "coverage",
          status: "error",
          durationMs,
          outputExcerpt: res.output,
          details,
        };
      }
    } else {
      details.diffPct = diff.pct;
      details.coverableChangedLines = diff.coverable;
      if (diff.pct < opts.minDiff) {
        failures.push(`diff coverage ${diff.pct}% < minDiff ${opts.minDiff}%`);
      }
    }
  }

  if (failures.length > 0) {
    return {
      stage: "coverage",
      status: "fail",
      exitCode: res.exitCode ?? undefined,
      durationMs,
      outputExcerpt: res.output,
      details: { ...details, failures },
    };
  }

  return {
    stage: "coverage",
    status: "pass",
    exitCode: res.exitCode ?? undefined,
    durationMs,
    details,
  };
}

// ── Data parsing ─────────────────────────────────────────────────────────

/**
 * A report git tracks that this run did not rewrite is the author's claim about
 * coverage, not a measurement.
 */
function isCommittedReport(cwd: string, path: string, since: number): boolean {
  try {
    if (statSync(path).mtimeMs >= since) return false;
    return Bun.spawnSync(["git", "ls-files", "--error-unmatch", path], { cwd, stderr: "ignore", stdout: "ignore" })
      .exitCode === 0;
  } catch {
    return false;
  }
}

function parseCoverage(cwd: string, output: string, since: number): CoverageData | null {
  const fresh = (...parts: string[]): string | null => {
    const path = join(cwd, ...parts);
    return isCommittedReport(cwd, path, since) ? null : path;
  };
  // 1. istanbul/nyc JSON summary
  const summaryPath = fresh("coverage", "coverage-summary.json");
  const summary = summaryPath === null ? null : readJsonFile(summaryPath);
  const pct = getPathNumber(summary, "total", "lines", "pct");
  if (pct !== null) {
    return { source: "istanbul-summary", overall: pct };
  }

  // 2. lcov.info — overall from LF/LH sums; DA records for diff coverage
  const lcovPaths = [fresh("coverage", "lcov.info"), fresh("lcov.info")];
  const lcovText =
    lcovPaths.map((path) => (path === null ? null : readTextFile(path))).find((text) => text !== null) ?? null;
  const lcov = lcovText !== null ? parseLcov(lcovText) : null;
  if (lcov !== null && lcov.lineCount > 0) {
    return { source: "lcov", overall: lcov.overall, lcovLines: lcov.lines };
  }

  // 3. istanbul-style percentage text (Lines first — the canonical metric —
  //    then Statements, then the "All files" table row).
  const textPct = parsePercentText(output);
  if (textPct !== null) {
    return { source: "text", overall: textPct };
  }

  return null;
}

interface LcovData {
  overall: number;
  lineCount: number;
  lines: Map<string, Map<number, boolean>>;
}

function parseLcov(text: string): LcovData | null {
  const lines = new Map<string, Map<number, boolean>>();
  let currentFile: string | null = null;
  let sumLf = 0;
  let sumLh = 0;

  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("SF:")) {
      currentFile = normalizeLcovPath(line.slice(3).trim());
      if (!lines.has(currentFile)) lines.set(currentFile, new Map());
    } else if (line.startsWith("DA:") && currentFile !== null) {
      const m = /^DA:(\d+),(\d+)$/.exec(line);
      if (m) {
        const fileLines = lines.get(currentFile);
        if (fileLines) fileLines.set(Number(m[1]), Number(m[2]) > 0);
      }
    } else if (line.startsWith("LF:")) {
      const n = Number(line.slice(3));
      if (Number.isFinite(n)) sumLf += n;
    } else if (line.startsWith("LH:")) {
      const n = Number(line.slice(3));
      if (Number.isFinite(n)) sumLh += n;
    }
  }

  if (sumLf <= 0) return null; // no line records — nothing to measure
  return { overall: (100 * sumLh) / sumLf, lineCount: sumLf, lines };
}

/** lcov SF paths may be absolute (docker mounts the workspace at /workspace)
 *  or repo-relative; git diff paths are repo-relative — normalize both. */
function normalizeLcovPath(p: string): string {
  let out = p;
  if (out.startsWith("/workspace/")) out = out.slice("/workspace/".length);
  if (out.startsWith("./")) out = out.slice(2);
  return out;
}

/** The `% Lines` cell of a coverage table's "All files" row (Bun puts `% Funcs` first). */
function tableLinesPct(output: string): number | null {
  const cells = (row: string): string[] => row.split("|").map((c) => c.trim()).filter((c) => c !== "");
  let column = -1;
  for (const row of output.split("\n")) {
    const c = cells(row);
    const header = c.findIndex((cell) => /^%\s*Lines$/i.test(cell));
    if (header !== -1) column = header;
    else if (column !== -1 && /^All files$/i.test(c[0] ?? "")) {
      const n = Number(c[column]);
      return Number.isFinite(n) ? n : null;
    }
  }
  return null;
}

function parsePercentText(output: string): number | null {
  const fromTable = tableLinesPct(output);
  if (fromTable !== null) return fromTable;
  const patterns = [
    /\bLines?\s*:\s*([\d.]+)\s*%/i, // istanbul/jest summary: "Lines : 85.9%"
    /\bStatements\s*:\s*([\d.]+)\s*%/i, // "Statements : 85.5%"
    /All files\s*\|\s*([\d.]+)/i, // table row: "All files | 85.5 | …"
  ];
  for (const re of patterns) {
    const m = re.exec(output);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

// ── Diff coverage ────────────────────────────────────────────────────────

type DiffCoverageResult =
  | { ok: true; pct: number; coverable: number }
  | { ok: false; error: string };

async function computeDiffCoverage(
  opts: CoverageStageOptions,
  data: CoverageData,
): Promise<DiffCoverageResult> {
  if (data.lcovLines === undefined) {
    return {
      ok: false,
      error:
        `minDiff requires lcov.info per-line coverage (DA records) — coverage source was '${data.source}'`,
    };
  }
  if (opts.baseRef === undefined) {
    return {
      ok: false,
      error:
        "minDiff requires a base ref — set SHEPHERD_BASE_SHA or SHEPHERD_BASE_REF " +
        "(CI: github.event.pull_request.base.sha), or make origin/main available",
    };
  }

  const changed = opts.frozenChangedLines ?? await changedLines(opts.cwd, opts.baseRef);
  if (!changed.ok) {
    return { ok: false, error: changed.error };
  }

  let covered = 0;
  let missed = 0;
  for (const [file, addedLines] of changed.files) {
    const fileLines = data.lcovLines.get(normalizeLcovPath(file));
    if (fileLines === undefined) continue; // file not instrumented — no DA data
    for (const line of addedLines) {
      const hit = fileLines.get(line);
      if (hit === undefined) continue; // not coverable (comment/blank/declaration)
      if (hit) covered++;
      else missed++;
    }
  }

  const coverable = covered + missed;
  if (coverable === 0) {
    // No coverable changed lines — vacuous pass (noted in details).
    return { ok: true, pct: 100, coverable: 0 };
  }
  return { ok: true, pct: (100 * covered) / coverable, coverable };
}

// ── File readers (never throw) ───────────────────────────────────────────

/** Walk a nested JSON object by key path; return the value if it is a finite number. */
function getPathNumber(root: unknown, ...keys: string[]): number | null {
  let cur: unknown = root;
  for (const key of keys) {
    if (cur === null || typeof cur !== "object" || !(key in cur)) return null;
    cur = (cur as Record<string, unknown>)[key];
  }
  return typeof cur === "number" && Number.isFinite(cur) ? cur : null;
}

function readJsonFile(path: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function readTextFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}