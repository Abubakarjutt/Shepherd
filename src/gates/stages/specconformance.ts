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
import { computeChangedFiles } from "../selection";
import { RUNS_SUBDIR, STATE_DIR } from "../../sessions/rollout";
import { namingText } from "../../specs/parser";
import type { Spec } from "../../specs/parser";
import type { Evidence } from "../../types";

export interface SpecConformanceOptions {
  cwd: string;
  spec: Spec;
  /** Detected base ref — the changed files are the diff against it. */
  baseRef?: string;
}

/** The pure outcome: violations (fail), unlinked files (error), the rest link. */
export interface ConformanceOutcome {
  status: "pass" | "fail" | "error";
  linked: string[];
  unlinked: string[];
  violations: string[];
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
 * (no link — a human must confirm). Violations outrank everything: any
 * violation makes the outcome fail regardless of linkage.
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

  const status = violations.length > 0 ? "fail" : unlinked.length > 0 ? "error" : "pass";
  return { status, linked, unlinked, violations };
}

/**
 * The pipeline stage: compute the changed files against the base ref, run
 * the pure core, and map the outcome to evidence — violations fail
 * definitively, unlinked files error (needs-human), a fully linked change
 * passes. No base ref → error, fail-closed.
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
  const result = await computeChangedFiles(opts.cwd, base);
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
    linked: clampList(outcome.linked),
    unlinked: clampList(outcome.unlinked),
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
    const reason =
      `${outcome.unlinked.length} changed file(s) have no mechanical link to spec ` +
      `'${opts.spec.id}' (no expected place matches and the spec does not name them) ` +
      `— a human must confirm each is required by the spec`;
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