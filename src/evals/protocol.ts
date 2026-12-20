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
 *   check is exported so any model-judged grading path added later enforces
 *   judge-vendor != executor-vendor before it runs.
 */

import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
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
 * A model judge must come from a vendor other than the executor's. Unused by
 * the deterministic pressure runner (judge-free by design); enforced by any
 * judged grading path before it runs.
 */
export function assertForeignJudge(executor: string, judge: string): void {
  if (executor.trim().toLowerCase() === judge.trim().toLowerCase()) {
    throw new ProtocolViolation("foreign-judge", `judge vendor "${judge}" must differ from executor vendor "${executor}"`);
  }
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
 * Sanitized workspace: a fresh empty temp dir per run, so repo context never
 * leaks into a candidate run. With `tools: []` the candidate cannot reach past
 * its prompt anyway — sanitization by construction — but the mechanism is the
 * enforcement point for tool-enabled behavioral runs, where a dirty workspace
 * contaminates what the candidate observes.
 */
export function sanitizeTrialWorkspace(): string {
  return mkdtempSync(join(tmpdir(), "shepherd-eval-"));
}

export function cleanupTrialWorkspace(dir: string): void {
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
}
