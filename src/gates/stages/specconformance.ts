/**
 * Spec conformance (A8) — the deterministic half of spec review, wired into
 * the pipeline whenever a change spec is loaded. The prose acceptance checks
 * stay with ai-review's "spec compliance" criterion; this stage judges only
 * what mechanics can decide:
 *
 *   - Out of scope: a changed file that hits an item of the spec's Out of
 *     scope section is a definitive violation → fail. (PRGate's scope.py has
 *     no out-of-scope check; failing here is Shepherd's deliberate extension
 *     of the parser's documented semantics — naming a file there says the
 *     task must not touch it.)
 *   - Linkage: every other changed file must have a mechanical link to the
 *     spec — an expected place that glob-matches it, or a whole-token mention
 *     in the spec's naming text. Files with no link route to needs-human
 *     ("when unsure, don't say Blocked" — an unlinked file is not proof the
 *     change is wrong, only that the mechanics cannot account for it).
 *   - Changelogs: CHANGELOG/CHANGES/NEWS files link only as companions of a
 *     linked change, never alone (PRGate rule 6).
 *   - Coverage (SatisFix — Wang & Zhang, "Eliciting and Mitigating
 *     Specification Satisficing in Coding Agents", 2026): agents satisfy
 *     part of a spec and skip the rest, so every mechanically checkable
 *     expected place must be touched by the diff — a missed place routes to
 *     needs-human instead of a silent pass. Prose-shaped places stay with
 *     ai-review.
 *
 * Deviations from PRGate, deliberate:
 *   - whole-token matching also tries the basename (PRGate matches full paths
 *     and symbol quals; Shepherd has no symbol-level analysis and the file is
 *     the unit). Over-detection is in the safe direction — a wrong link only
 *     reduces needs-human noise; the fail direction is governed by
 *     out-of-scope, not by links.
 *   - import-graph reachability (PRGate rules 2–3) is not ported.
 *
 * No base ref → error (fail-closed): the changed files cannot be computed,
 * and conformance without them would be a silent pass.
 */

import { escapeRegExp, globMatch, isGlob } from "../glob";
import { computeChangedFiles, type ChangedFilesResult } from "../selection";
import { RUNS_SUBDIR, STATE_DIR } from "../../sessions/rollout";
import { namingText } from "../../specs/parser";
import type { Spec } from "../../specs/parser";
import type { Evidence } from "../../types";

export interface SpecConformanceOptions {
  cwd: string;
  spec: Spec;
  /** Detected base ref — the changed files are the diff against it. */
  baseRef?: string;
  /** Frozen changed-files snapshot captured at pipeline start — when present,
   *  conformance judges this snapshot instead of recomputing from the live
   *  working tree. Backward-compatible: absent → compute from cwd/baseRef as before. */
  frozenChangedFiles?: ChangedFilesResult;
}

/** The pure outcome: violations (fail), unlinked files and missed declared
 * places (error), the rest link. */
export interface ConformanceOutcome {
  status: "pass" | "fail" | "error";
  linked: string[];
  unlinked: string[];
  violations: string[];
  /** Declared expected places the diff never touched, in spec order. */
  missed: string[];
}

// Lists in evidence are bounded so a large change cannot blow the report.
const MAX_LIST = 20;
const EXCERPT_LIMIT = 2000;

// CHANGELOG-family files (PRGate `_CHANGELOG_RE`): companions, never core.
const CHANGELOG_RE = /^(?:CHANGELOG|CHANGES|NEWS)(?:\.(?:md|markdown|rst|txt))?$/i;

/** Out-of-scope items keep backticks verbatim in the parser; strip them here. */
function stripBackticks(item: string): string {
  return item.replace(/^[`]+|[`]+$/g, "");
}

function basenameOf(file: string): string {
  return file.slice(file.lastIndexOf("/") + 1);
}

function clamp(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function clampList(list: string[]): string[] {
  return list.length > MAX_LIST ? [...list.slice(0, MAX_LIST), `… ${list.length - MAX_LIST} more`] : list;
}

/**
 * Whether `needle` appears in `text` as a whole token — no word character or
 * dot before or after. Faithful to PRGate's `whole()`: "app.ts" matches in
 * "src/app.ts" (a slash precedes) but not inside "myapp.ts" or "app.tsx".
 */
function whole(needle: string, text: string): boolean {
  return new RegExp(`(?<![\\w.])${escapeRegExp(needle)}(?![\\w.])`).test(text);
}

/**
 * Whether a changed file hits an out-of-scope item: a trailing "/" makes it a
 * directory scope (prefix match); a glob item matches structurally; a literal
 * item matches the full path or the bare filename (case-sensitive). Prose
 * items ("the legacy auth module") match nothing at file level — ai-review's
 * spec-compliance criterion covers those.
 */
function outOfScopeHit(file: string, item: string): boolean {
  const t = stripBackticks(item).trim();
  if (t === "") return false;
  if (t.endsWith("/")) return file.startsWith(t);
  if (isGlob(t)) return globMatch(file, t);
  return file === t || basenameOf(file) === t;
}

/**
 * The pure conformance core: classify each changed file as a violation
 * (out-of-scope hit), linked (mechanical link to the spec), or unlinked
 * (no link — a human must confirm), and check coverage: every mechanically
 * checkable expected place must be touched by the diff. Violations outrank
 * everything: any violation makes the outcome fail regardless of linkage or
 * coverage.
 */
export function checkSpecConformance(spec: Spec, files: string[]): ConformanceOutcome {
  const violations: string[] = [];
  const rest: string[] = [];
  for (const file of files) {
    const hit = spec.outOfScope.some((item) => outOfScopeHit(file, item));
    if (hit) violations.push(file);
    else rest.push(file);
  }

  const text = namingText(spec);
  const globPlaces = spec.expectedPlaces.filter(isGlob);

  // Changelog files are companions: they link only when a real linked change
  // exists, never alone (PRGate rule 6).
  const core: string[] = [];
  const changelogs: string[] = [];
  for (const file of rest) {
    if (CHANGELOG_RE.test(basenameOf(file))) changelogs.push(file);
    else core.push(file);
  }

  const linked: string[] = [];
  const unlinked: string[] = [];
  let coreLinked = 0;
  for (const file of core) {
    const byPlace = globPlaces.some((g) => globMatch(file, g));
    const byName = whole(file, text) || whole(basenameOf(file), text);
    if (byPlace || byName) {
      linked.push(file);
      coreLinked++;
    } else {
      unlinked.push(file);
    }
  }
  if (coreLinked > 0) linked.push(...changelogs);
  else unlinked.push(...changelogs);

  // Coverage: every mechanically checkable expected place must be touched by
  // the diff. A place ending in "/" is a directory (prefix match); any other
  // place isGlob accepts matches structurally — literal paths, bare filenames
  // and globs alike; prose-shaped places ("the legacy auth module") are left
  // to ai-review and never counted missed. Coverage runs only over a
  // non-empty changed set: an empty diff keeps passing vacuously.
  const missed: string[] = [];
  if (files.length > 0) {
    for (const place of spec.expectedPlaces) {
      const t = stripBackticks(place).trim();
      if (t === "") continue;
      if (t.endsWith("/")) {
        if (!files.some((f) => f.startsWith(t))) missed.push(t);
      } else if (isGlob(t)) {
        if (!files.some((f) => globMatch(f, t))) missed.push(t);
      }
    }
  }

  const status =
    violations.length > 0 ? "fail" : unlinked.length > 0 || missed.length > 0 ? "error" : "pass";
  return { status, linked, unlinked, violations, missed };
}

/**
 * The pipeline stage: compute the changed files against the base ref, run
 * the pure core, and map the outcome to evidence — violations fail
 * definitively, unlinked files and missed declared places error
 * (needs-human), a fully covering change passes. No base ref → error,
 * fail-closed.
 */
export async function specConformanceStage(opts: SpecConformanceOptions): Promise<Evidence> {
  const started = Date.now();
  const base = opts.baseRef?.trim();
  if (base === undefined || base === "") {
    return {
      stage: "spec-conformance",
      status: "error",
      durationMs: 0,
      details: {
        spec: opts.spec.id,
        reason: "base ref required — cannot compute the changed files spec conformance judges",
      },
    };
  }
  const result = opts.frozenChangedFiles ?? await computeChangedFiles(opts.cwd, base);
  const durationMs = Date.now() - started;
  if (!result.ok) {
    return {
      stage: "spec-conformance",
      status: "error",
      durationMs,
      details: {
        spec: opts.spec.id,
        reason: `change detection failed: ${result.error}`,
      },
    };
  }

  // Harness run artifacts (.shepherd/runs/*.jsonl) are written inside cwd
  // during this very run — they are not part of the change and must not be
  // judged by conformance.
  const files = result.files.filter((f) => !f.startsWith(`${STATE_DIR}/${RUNS_SUBDIR}/`));
  const outcome = checkSpecConformance(opts.spec, files);
  const details: Record<string, unknown> = {
    spec: opts.spec.id,
    files: files.length,
    linkedCount: outcome.linked.length,
    unlinkedCount: outcome.unlinked.length,
    missedCount: outcome.missed.length,
    linked: clampList(outcome.linked),
    unlinked: clampList(outcome.unlinked),
    missed: clampList(outcome.missed),
  };

  if (outcome.status === "fail") {
    const reason =
      `${outcome.violations.length} changed file(s) touch an out-of-scope item ` +
      `of spec '${opts.spec.id}' — the spec says these must not be touched`;
    return {
      stage: "spec-conformance",
      status: "fail",
      durationMs,
      details: { ...details, violations: clampList(outcome.violations), violationCount: outcome.violations.length, reason },
      outputExcerpt: clamp(reason, EXCERPT_LIMIT),
    };
  }
  if (outcome.status === "error") {
    // Missed places first — the human sees what the spec declared and the
    // diff never touched — then the unlinked reason, verbatim.
    const reasons: string[] = [];
    if (outcome.missed.length > 0) {
      reasons.push(
        `${outcome.missed.length} declared place(s) of spec '${opts.spec.id}' ` +
          `are not touched by the diff: ${clampList(outcome.missed).join(", ")} ` +
          `— a human must confirm the change is complete or amend the spec`,
      );
    }
    if (outcome.unlinked.length > 0) {
      reasons.push(
        `${outcome.unlinked.length} changed file(s) have no mechanical link to spec ` +
          `'${opts.spec.id}' (no expected place matches and the spec does not name them) ` +
          `— a human must confirm each is required by the spec`,
      );
    }
    const reason = reasons.join("; ");
    return {
      stage: "spec-conformance",
      status: "error",
      durationMs,
      details: { ...details, reason },
      outputExcerpt: clamp(reason, EXCERPT_LIMIT),
    };
  }
  if (files.length === 0) {
    details.note = "no changed files — conformance passes vacuously";
  }
  return { stage: "spec-conformance", status: "pass", durationMs, details };
}