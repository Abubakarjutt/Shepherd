/**
 * Prose ablation (thesis implication 7): "A `no-prose`-style command that
 * ablates agent-facing docs by score and deletes what misses the bar — the
 * opposite of sediment."
 *
 * Agent-facing docs accumulate prose: motivation paragraphs, philosophy,
 * narration of what a rule "means". Sediment is the failure mode — every
 * reread costs tokens, and narrative dilutes the directives that matter.
 *
 * This module scores agent-facing markdown DETERMINISTICALLY (no model call):
 * each `##` section is scored by directive density — the share of its content
 * lines that carry commands, code, steps, or imperatives. A section below the
 * bar with no code spans and no strong prohibitions is an ablation candidate:
 * pure narrative, safe to delete.
 *
 * Fail-closed on safety: candidates are only ever pure-narrative sections.
 * Anything containing a command, a code span, or a strong prohibition marker
 * (Never / Always / MUST / STOP / Do not) is kept no matter its score — a
 * deleted rule is worse than a verbose one. The frontmatter/title preamble is
 * structurally protected (it carries the skill's trigger description).
 *
 * `shepherd ablate` reports candidates (exit 1 when debt is found — same
 * fail-closed style as lint-skills); `--apply` deletes them in place.
 */

import * as fs from "node:fs";

export const ABLATION_BAR = 0.2;

export interface SectionReport {
  /** The `##` heading text. */
  heading: string;
  /** Content lines (headings and blanks excluded). */
  lines: number;
  /** Lines carrying a directive: command, code span, step, or imperative. */
  actionable: number;
  /** actionable / lines (1 when a section has no content lines). */
  score: number;
  candidate: boolean;
}

export interface AblationReport {
  file: string;
  sections: SectionReport[];
  candidates: SectionReport[];
}

/** The strong-prohibition vocabulary — written once, shared by both scorers:
 * a prohibition line IS a directive (actionable), and a section carrying one
 * is never an ablation candidate (safe). */
const PROHIBITIONS = "Never|Always|MUST|STOP|Do not|Don't";

/** A line carries a directive: code, a list/step marker, an imperative verb, or a prohibition.
 * Exported: retro's meditate reuses it to check that a promoted principle is actionable. */
export const ACTIONABLE_LINE = new RegExp(
  "`|^\\s*[-*+]\\s+\\S|^\\s*\\d+[.)]\\s|" +
    PROHIBITIONS +
    "|Run\\b|Check\\b|Verify\\b|Fix\\b|Write\\b|Use\\b|Prefer\\b|Avoid\\b|Capture\\b|Record\\b|Stop\\b|Ask\\b|Report\\b|exit code",
  "i",
);

/** Strong markers — a section containing any of these is never a candidate. */
const STRONG_MARKERS = new RegExp("`|" + PROHIBITIONS, "i");

/** Line-level prohibition test. Exported for the ablation eval's domain-only
 * condition: prohibitions ARE directives — anti-rationalization structure is
 * never removed ("a deleted rule is worse than a verbose one"). */
export const PROHIBITION_LINE = new RegExp(PROHIBITIONS, "i");

interface RawSection {
  heading: string;
  startLine: number; // index of the `##` heading line
  endLine: number; // exclusive — line before the next `##` (or EOF)
}

/** Split markdown into `##` sections. The preamble (frontmatter, title, intro)
 * is structural: it carries the skill's trigger description and is never scored. */
function splitSections(content: string): RawSection[] {
  const lines = content.split("\n");
  const sections: RawSection[] = [];
  let current: RawSection | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const m = /^##\s+(.*)$/.exec(line);
    if (m !== null) {
      if (current !== null) {
        current.endLine = i;
        sections.push(current);
      }
      current = { heading: (m[1] ?? "").trim(), startLine: i, endLine: lines.length };
    }
  }
  if (current !== null) sections.push(current);
  return sections;
}

function scoreSection(content: string, section: RawSection): SectionReport {
  const lines = content.split("\n");
  let actionable = 0;
  let contentLines = 0;
  let hasStrong = false;
  for (let i = section.startLine + 1; i < section.endLine; i++) {
    const line = (lines[i] ?? "").trim();
    if (line === "" || /^#{1,6}\s/.test(line)) continue; // headings/blanks are structure, not prose
    contentLines++;
    if (STRONG_MARKERS.test(line)) hasStrong = true;
    if (ACTIONABLE_LINE.test(line)) actionable++;
  }
  const score = contentLines === 0 ? 1 : actionable / contentLines;
  const candidate = score < ABLATION_BAR && !hasStrong;
  return { heading: section.heading, lines: contentLines, actionable, score, candidate };
}

/** Score every `##` section of a markdown document. */
export function scoreSections(content: string): SectionReport[] {
  return splitSections(content).map((s) => scoreSection(content, s));
}

/** Sections safe to ablate: below the bar, no commands, no strong prohibitions. */
export function findCandidates(content: string): SectionReport[] {
  return scoreSections(content).filter((s) => s.candidate);
}

/** Delete candidate sections in place. Returns the new content + removed headings.
 * Only pure-narrative sections are ever removed (see findCandidates).
 * `precomputed` — the scoreSections output for the SAME content — lets callers
 * that already scored (ablateFile) skip a second scoring pass; a list whose
 * length doesn't match the content's sections falls back to scoring internally
 * rather than misaligning headings with line ranges. */
export function applyAblation(content: string, precomputed?: SectionReport[]): { content: string; removed: string[] } {
  const lines = content.split("\n");
  const sections = splitSections(content);
  const reports =
    precomputed !== undefined && precomputed.length === sections.length
      ? precomputed
      : sections.map((s) => scoreSection(content, s));
  const removed: string[] = [];
  const drop = new Set<number>(); // line indices to remove
  for (const [i, s] of sections.entries()) {
    const report = reports[i];
    if (report?.candidate === true) {
      removed.push(report.heading);
      for (let j = s.startLine; j < s.endLine; j++) drop.add(j);
    }
  }
  if (removed.length === 0) return { content, removed };
  const kept = lines.filter((_, i) => !drop.has(i));
  // Collapse runs of blank lines left by removals (max one consecutive blank).
  const out: string[] = [];
  for (const line of kept) {
    if (line.trim() === "" && (out.at(-1) ?? "").trim() === "") continue;
    out.push(line);
  }
  return { content: out.join("\n"), removed };
}

/** Ablate one file. `apply` rewrites it in place (candidates removed). */
export function ablateFile(filePath: string, apply: boolean): AblationReport {
  const content = fs.readFileSync(filePath, "utf8");
  const sections = scoreSections(content);
  const candidates = sections.filter((s) => s.candidate);
  if (apply && candidates.length > 0) {
    // Score once — the reports above drive the removal (no second scoring pass).
    const { content: next } = applyAblation(content, sections);
    fs.writeFileSync(filePath, next, "utf8");
  }
  return { file: filePath, sections, candidates };
}
