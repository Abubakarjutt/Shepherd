/**
 * Blind A/B/C ablation eval (thesis implication 7 — "surviving prose must
 * survive a blinded ablation eval": Condition A full instructions vs B
 * domain-only vs C minimal; "Delete every doc, rule, or skill that fails the
 * pre-registered prune rule. Never rationalize keeping prose that missed the
 * bar.").
 *
 * The three conditions are constructed deterministically from the skill's own
 * text — same name/description/path, only content differs, so the pressure
 * suite resolves cases by name against a condition-variant skill list and the
 * candidate never sees which condition ran (blinding by construction):
 *
 *   A (full)     — the skill's content as written;
 *   B (domain)   — headings, lines carrying the description's domain
 *                  vocabulary, completion-criterion lines, and prohibitions
 *                  (a prohibition IS a directive — anti-rationalization
 *                  structure is never removed); pure narrative falls away;
 *   C (minimal)  — the trigger description + the completion-criterion lines
 *                  only: what the agent needs to know when it is done.
 *
 * The PRE-REGISTERED prune rule (ABLATION_PRUNE_RULE, printed before any
 * spend): a skill carries prose debt when C's passed-case fraction >= A's —
 * content beyond the criteria is not load-bearing, and the prose is sediment.
 * C < A means the content is load-bearing and survives. B is a diagnostic
 * middle rung (narrative vs structure), not part of the rule.
 *
 * Without --live this module is fully structural: conditions are built, the
 * blind protocol is enforced on candidate-visible text (no meta-language, no
 * degenerate condition), and the report says what WOULD run — zero model
 * calls, zero spend. The behavioral comparison lives behind --live (3x suite
 * runs — money, user-executed only).
 */

import type { Skill } from "../chat/skills";
import { lineCarriesCriterion } from "../chat/skillLint";
import { PROHIBITION_LINE } from "../chat/proseAblate";
import { tokenize } from "./routing";
import { assertNoMetaWords, ProtocolViolation } from "./protocol";
import type { CaseRun, PressureCase } from "./pressure";

/** The pre-registered prune rule — declared BEFORE any run, so the bar cannot
 * be chosen after results exist (never lowered to make a regression pass). */
export const ABLATION_PRUNE_RULE =
  "a skill carries prose debt when its minimal condition (trigger description + completion-criterion lines only) matches or exceeds its full condition on passed-case fraction — content beyond the criteria is not load-bearing and must be pruned; the domain-only condition is a diagnostic middle rung";

export type AblationCondition = "full" | "domain" | "minimal";

export interface ConditionVariant {
  condition: AblationCondition;
  /** Same name/description/path/source as the input skill — only content differs. */
  skill: Skill;
}

/** B: keep structure (headings, blank lines), domain vocabulary, criteria, prohibitions. */
function domainConditionContent(skill: Skill): string {
  const domainTokens = new Set(tokenize(skill.description));
  const kept = skill.content.split("\n").filter((line) => {
    const trimmed = line.trim();
    if (trimmed === "") return true; // paragraph spacing is structure, not prose
    if (/^#{1,6}\s/.test(trimmed)) return true; // headings are structure
    if (lineCarriesCriterion(line)) return true; // completion criteria
    if (PROHIBITION_LINE.test(line)) return true; // prohibitions are directives
    return tokenize(line).some((t) => domainTokens.has(t)); // domain vocabulary
  });
  return kept.join("\n");
}

/** C: the trigger + the lines that prove done. */
function minimalConditionContent(skill: Skill): string {
  const criterionLines = skill.content.split("\n").filter((l) => lineCarriesCriterion(l));
  return criterionLines.length === 0 ? skill.description : `${skill.description}\n\n${criterionLines.join("\n")}`;
}

/** Build the three condition variants for one skill (A as-is, B, C). */
export function buildAblationConditions(skill: Skill): ConditionVariant[] {
  return [
    { condition: "full", skill: { ...skill } },
    { condition: "domain", skill: { ...skill, content: domainConditionContent(skill) } },
    { condition: "minimal", skill: { ...skill, content: minimalConditionContent(skill) } },
  ];
}

/** The skill list for one condition — same skills, variant content (cases resolve by name). */
export function variantSkillList(skills: ReadonlyArray<Skill>, condition: AblationCondition): Skill[] {
  return skills.map((s) => {
    const variant = buildAblationConditions(s).find((v) => v.condition === condition);
    return variant?.skill ?? s;
  });
}

export interface AblationViolation {
  skill: string;
  rule: string;
  detail: string;
}

/**
 * Structural validation (no model calls): for every skill the cases cover,
 * each condition's candidate-visible text must carry no meta-language and must
 * not be degenerate (empty) — a condition with no content cannot demonstrate
 * adherence, so it fails closed instead of silently grading nothing.
 */
export function validateAblationConditions(cases: ReadonlyArray<PressureCase>, skills: ReadonlyArray<Skill>): { violations: AblationViolation[]; covered: string[] } {
  const violations: AblationViolation[] = [];
  const covered = new Set<string>();
  for (const c of cases) {
    const skill = skills.find((s) => s.name === c.skill);
    // Unknown-skill is the pressure suite's structural job; ablation validates
    // the conditions of the skills the cases actually resolve to.
    if (skill !== undefined) covered.add(skill.name);
  }
  for (const name of [...covered].sort()) {
    const skill = skills.find((s) => s.name === name);
    if (skill === undefined) continue;
    for (const variant of buildAblationConditions(skill)) {
      if (variant.skill.content.trim() === "") {
        violations.push({ skill: name, rule: "degenerate-condition", detail: `condition '${variant.condition}' has no content — the skill's text cannot support this condition` });
      }
      try {
        assertNoMetaWords(variant.skill.content);
      } catch (err) {
        if (err instanceof ProtocolViolation) {
          violations.push({ skill: name, rule: err.rule, detail: err.message });
        } else {
          throw err;
        }
      }
    }
  }
  return { violations, covered: [...covered].sort() };
}

export interface ConditionFractions {
  /** Passed-case fraction per condition — null when the skill has no runs (unmeasured). */
  full: number | null;
  domain: number | null;
  minimal: number | null;
}

export interface SkillDebt {
  skill: string;
  caseCount: number;
  fractions: ConditionFractions;
  /** true when the pre-registered prune rule fires: minimal >= full. */
  debt: boolean;
  detail: string;
}

function fmtFraction(f: number | null): string {
  return f === null ? "unmeasured" : `${String(Math.round(f * 100))}%`;
}

/**
 * Apply the pre-registered prune rule across conditions: per covered skill,
 * the passed-case fraction under each condition; debt when minimal >= full
 * (both measured). Fail-closed reading: an unmeasured skill is not debt — the
 * rule only fires on evidence.
 */
export function assessDebt(cases: ReadonlyArray<PressureCase>, runsByCondition: Readonly<Record<AblationCondition, CaseRun[]>>): SkillDebt[] {
  const skillNames = [...new Set(cases.map((c) => c.skill))].sort();
  const debts: SkillDebt[] = [];
  for (const name of skillNames) {
    const caseCount = cases.filter((c) => c.skill === name).length;
    const fractions: ConditionFractions = { full: null, domain: null, minimal: null };
    for (const condition of ["full", "domain", "minimal"] as const) {
      const runs = (runsByCondition[condition] ?? []).filter((r) => r.skill === name);
      if (runs.length > 0) fractions[condition] = runs.filter((r) => r.passed).length / runs.length;
    }
    const full = fractions.full;
    const minimal = fractions.minimal;
    const debt = full !== null && minimal !== null && minimal >= full;
    const detail =
      full === null || minimal === null
        ? "unmeasured — no runs for this skill"
        : debt
          ? `minimal ${fmtFraction(minimal)} >= full ${fmtFraction(full)} — content beyond completion criteria is not load-bearing; prune to the minimal condition`
          : `minimal ${fmtFraction(minimal)} < full ${fmtFraction(full)} — content beyond criteria is load-bearing`;
    debts.push({ skill: name, caseCount, fractions, debt, detail });
  }
  return debts;
}
