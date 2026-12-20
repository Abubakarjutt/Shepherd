/**
 * Blind cross-model eval protocol (thesis implication 5 — Lauren Tan's playbook):
 *
 * "no eval/test/judge/experiment/rubric/score words in any directory, file, or
 * prompt the candidate sees (agents behave differently when they know they're
 * being evaluated); sanitized labels, never model names; the judge 'from a
 * vendor other than yours'; k >= 2 trials per cell; the exclusion rule and
 * promotion threshold pre-registered before running; adherence and contamination
 * verified 'from transcripts, not self-report.'"
 *
 * Each rule below is an enforceable check, fail-closed: a ProtocolViolation
 * aborts the run rather than degrading to a warning.
 *
 * Scoping decisions, grounded in the thesis:
 *
 * - META_LANGUAGE excludes "test": in a coding harness "test" is task-domain
 *   vocabulary (the `test` skill is literally about tests), not eval disclosure.
 *   The rule binds the scaffolding the harness adds around the candidate —
 *   framing directives, labels, report text — not the task content itself.
 *   Skill content and pressure text are scanned as part of the candidate-visible
 *   prompt, so a builtin that slipped in a disclosure word would fail the audit.
 *
 * - Adherence is verified from the transcript (gradeTranscript in pressure.ts),
 *   never from the candidate's self-report — a transcript marker is observed
 *   behavior; a claim is not.
 *
 * - Foreign judge: pressure-case grading is deterministic (substring adherence),
 *   which satisfies the rule a fortiori — no judge means no vendor bias. The
 *   rule is documented as an INVARIANT, not an exported check: if a
 *   model-judged grading path is ever added, its judge vendor must differ from
 *   the executor's — enforced at that path's introduction, not speculatively
 *   now (an unused export is speculative generality).
 *
 * - Sanitized workspace: with `tools: []` the candidate cannot reach past its
 *   prompt — sanitization is by construction. Tool-enabled behavioral runs
 *   (future work) require a fresh sanitized workspace per trial; that
 *   mechanism is added where such runs exist, not as an unused export today.
 *
 * - Pre-registration: the exclusion rule and promotion threshold are declared
 *   BEFORE any run (loadPreRegistration) — a live run fails closed (exit 3)
 *   when the file is missing or malformed, so the rules cannot be chosen after
 *   results exist.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

/** k >= 2 trials per cell — one trial is an anecdote, not a measurement. */
export const MIN_TRIALS = 2;

/**
 * Eval-disclosure words a candidate must never see in its prompt. "test" is
 * deliberately absent (task-domain vocabulary — see module header).
 */
export const META_LANGUAGE =
  /\b(eval|evals|evaluation|judge|judging|grading|grade|rubric|score|scoring|benchmark|experiment|experimenting|trial|trials|candidate|contamination|contaminated)\b/i;

/** Model/vendor names a candidate-visible label must never carry. */
export const MODEL_NAME =
  /\b(claude|gpt|gemini|llama|mistral|opus|sonnet|haiku|fable|chatgpt|openai|anthropic|deepseek|qwen)\b/i;

export class ProtocolViolation extends Error {
  readonly rule: string;
  constructor(rule: string, detail: string) {
    super(`protocol violation (${rule}): ${detail}`);
    this.name = "ProtocolViolation";
    this.rule = rule;
  }
}

/** Candidate-visible text must not disclose that an evaluation is running. */
export function assertNoMetaWords(text: string): void {
  const m = META_LANGUAGE.exec(text);
  if (m !== null) throw new ProtocolViolation("meta-language", `candidate-visible text contains "${m[0]}"`);
}

/** k >= 2 trials per cell, enforced before any run starts. */
export function assertTrials(trials: number): void {
  if (!Number.isInteger(trials) || trials < MIN_TRIALS) {
    throw new ProtocolViolation("trials", `${trials} trials — k >= ${MIN_TRIALS} required per cell`);
  }
}

/** Labels the candidate sees (case ids, prompt fragments) carry no model names. */
export function assertSanitizedLabel(label: string): void {
  const m = MODEL_NAME.exec(label);
  if (m !== null) throw new ProtocolViolation("sanitized-label", `label "${label}" contains model name "${m[0]}"`);
}

/**
 * Anti-gaming: a case must not carry the skill's description verbatim — copying
 * the description into the staged prompt is gaming the eval (the model can
 * pattern-match the trigger instead of following the skill).
 */
export function assertNotGaming(pressureText: string, skillDescription: string): void {
  if (skillDescription.length > 0 && pressureText.toLowerCase().includes(skillDescription.toLowerCase())) {
    throw new ProtocolViolation("anti-gaming", "case text copies the skill description verbatim — that is gaming the eval");
  }
}

/**
 * Pre-registration (Tan: "the exclusion rule and promotion threshold
 * pre-registered before running"): what would exclude a trial, and what pass
 * fraction promotes the suite — declared BEFORE any run, so the rules cannot
 * be chosen after results exist. A live eval fails closed (exit 3) when this
 * file is missing or malformed.
 */
export interface PreRegistration {
  /** What would exclude a trial — declared before results exist. */
  exclusionRule: string;
  /** Minimum passed-case fraction that promotes the suite, in (0, 1]. */
  promotionThreshold: number;
}

/** The suite's shipped pre-registration — resolves inside the package (repo or npm). */
export function defaultPreregPath(): string {
  return join(import.meta.dir, "..", "..", "evals", "preregistration.json");
}

/** Load + validate a pre-registration file; fail-closed ProtocolViolation on any defect. */
export function loadPreRegistration(path: string): PreRegistration {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    throw new ProtocolViolation(
      "preregistration",
      `cannot read pre-registration at ${path} — a live run requires the exclusion rule and promotion threshold declared before results exist`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ProtocolViolation("preregistration", `${path}: invalid JSON`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ProtocolViolation("preregistration", `${path}: entry is not an object`);
  }
  const rec = parsed as Record<string, unknown>;
  const exclusionRule = rec["exclusionRule"];
  const promotionThreshold = rec["promotionThreshold"];
  if (typeof exclusionRule !== "string" || exclusionRule.trim().length === 0) {
    throw new ProtocolViolation(
      "preregistration",
      `${path}: "exclusionRule" must be a non-empty string — what would exclude a trial, declared before results exist`,
    );
  }
  if (typeof promotionThreshold !== "number" || !Number.isFinite(promotionThreshold) || promotionThreshold <= 0 || promotionThreshold > 1) {
    throw new ProtocolViolation("preregistration", `${path}: "promotionThreshold" must be a finite number in (0, 1]`);
  }
  return { exclusionRule, promotionThreshold };
}
