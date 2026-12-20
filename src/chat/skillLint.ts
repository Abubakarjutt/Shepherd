/**
 * Skill lint — completion-criterion and authoring-quality checks at author
 * time (thesis P4/P7/P8/P16). A skill is a workflow, not an essay:
 *
 *   - the description is a TRIGGER (when to reach for it), not a summary;
 *   - the completion criterion must be CHECKABLE (a command, an artifact,
 *     an approval gate) — never a duration ("after 30 minutes", "next
 *     sprint" is an aspiration, not a constraint);
 *   - the skill carries imperative STOP conditions so it cannot be gamed
 *     silently (anti-rationalization);
 *   - the skill is MODEL-NEUTRAL — a workaround tuned to one model's
 *     failures makes stronger models worse (WikiSkill, arXiv:2608.27454);
 *   - prose is measured: a skill that is mostly prose without commands is
 *     flagged for ablation (prose is debt, commands are structure).
 *
 * Levels: error = fails the audit (must fix before commit), warning =
 * should fix, info = maintenance signal.
 */

export type LintLevel = "error" | "warning" | "info";

export interface LintIssue {
  level: LintLevel;
  /** Stable rule id — tests and the CLI report these. */
  rule: string;
  message: string;
}

export interface LintTarget {
  name: string;
  description: string;
  content: string;
}

/** A completion criterion is checkable when it names a command, an observable artifact, or an approval gate. */
const CHECKABLE = /`[^`]+`|\brun\b|\btest\b|\bverif|\bcheck|\blint\b|\btypecheck\b|\bevidence\b|\bverdict\b|\bexit code\b|\bapproved?\b|\bapproval\b/i;

/** Durations are never completion criteria (P4). */
const DURATION = /\bafter \d+\s*(minutes?|hours?|days?|weeks?)\b|\bnext sprint\b|\beventually\b|\bsoon\b|\bthis quarter\b/i;

/** Model-specific references — the WikiSkill risk (P16). */
const MODEL_SPECIFIC = /\b(Claude|GPT[-\w]*|Gemini|Copilot|Llama|ChatGPT|OpenAI|Anthropic)\b/;

/** Imperative stop/never conditions — the anti-rationalization seam (P8). */
const STOP_CONDITION = /\bSTOP\b|\bNever\b|\bDo not\b|\bdon't\b/i;

/** A trigger-style description names the situation that loads the skill (P7). */
const TRIGGER = /\buse when\b|\bwhen\b/i;

/**
 * Lint one skill. Returns every issue found (empty = clean).
 * Rules: trigger-description, completion-criterion, no-duration-criteria,
 * model-neutrality, stop-conditions, prose-density.
 */
export function lintSkill(skill: LintTarget): LintIssue[] {
  const issues: LintIssue[] = [];
  const { description, content } = skill;

  if (!TRIGGER.test(description)) {
    issues.push({
      level: "warning",
      rule: "trigger-description",
      message: "description summarizes instead of triggering — start it with \"Use when …\" naming the situation that should load this skill",
    });
  }

  if (!CHECKABLE.test(content)) {
    issues.push({
      level: "error",
      rule: "completion-criterion",
      message: "no checkable completion criterion — name the command, artifact, or approval gate that proves done; a dimension with no command is an aspiration",
    });
  }

  const dur = content.match(DURATION);
  if (dur !== null) {
    issues.push({
      level: "error",
      rule: "no-duration-criteria",
      message: `completion criterion is a duration ("${dur[0]}") — criteria are checkable, never time-based`,
    });
  }

  const model = content.match(MODEL_SPECIFIC);
  if (model !== null) {
    issues.push({
      level: "warning",
      rule: "model-neutrality",
      message: `model-specific reference ("${model[0]}") — a skill tuned to one model's failures makes stronger models worse; write the procedure, not the workaround`,
    });
  }

  if (!STOP_CONDITION.test(content)) {
    issues.push({
      level: "warning",
      rule: "stop-conditions",
      message: "no imperative STOP/Never/Do-not condition — the skill can be gamed silently; add red flags with STOP conditions",
    });
  }

  // Prose density: structured lines (lists, code spans, headings) vs prose.
  const lines = content.split("\n").filter((l) => l.trim() !== "");
  const structured = lines.filter((l) => /^\s*([-*]|\d+[.)])\s|^#{1,6}\s|`/.test(l)).length;
  const density = lines.length === 0 ? 0 : structured / lines.length;
  if (density < 0.3 && lines.length > 6) {
    issues.push({
      level: "info",
      rule: "prose-density",
      message: `prose-heavy (${Math.round((1 - density) * 100)}% non-structured lines) — convert constraints to commands or ablate the prose`,
    });
  }

  return issues;
}

/** Lint every skill; the audit gate is "zero errors across all skills". */
export function lintSkills(skills: ReadonlyArray<LintTarget>): Map<string, LintIssue[]> {
  const out = new Map<string, LintIssue[]>();
  for (const s of skills) out.set(s.name, lintSkill(s));
  return out;
}

/** Count issues by level across a lint map — for the CLI summary line. */
export function countIssues(issues: ReadonlyMap<string, LintIssue[]>): Record<LintLevel, number> {
  const counts: Record<LintLevel, number> = { error: 0, warning: 0, info: 0 };
  for (const list of issues.values()) for (const i of list) counts[i.level] += 1;
  return counts;
}
