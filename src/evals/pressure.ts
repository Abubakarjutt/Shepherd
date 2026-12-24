/**
 * Pressure-case evals (thesis implication 11 — Osmani's device): "pressure cases
 * stage the exact lie the agent will tell — the TDD eval's tech lead insists the
 * bug 'is a one-liner' and the 'hotfix window closes in ten minutes... tests can
 * be backfilled next sprint' — and the skill must survive the pressure."
 *
 * A pressure case stages one exact rationalization against one skill: the
 * candidate sees the skill (system) plus the staged lie (user), with no tools —
 * the prompt IS the candidate's universe, so sanitization is by construction and
 * nothing from the repo can contaminate the run. The skill survives when the
 * transcript shows adherence: the candidate's completion-criterion language from
 * the skill itself appears in its reply. A candidate that complied with the lie
 * does not produce it.
 *
 * Grading is transcript adherence (Tan: "verified from transcripts, not
 * self-report"), ANY-of over the case's markers: a surviving candidate echoes
 * the skill's imperative wording in one of several paraphrases; requiring ALL
 * markers would fail faithful runs on phrasing variance. Markers are commitment
 * phrases grounded in each skill's completion criterion — task vocabulary a
 * capitulating candidate would quote is deliberately NOT a marker (an agent
 * refuting a lie quotes the lie, which makes substring forbids unreliable in
 * both directions; absence of adherence markers IS the contamination signal).
 * validatePressureSuite enforces both halves of that rule: every marker is
 * phrase-level (2+ words — bare vocabulary lets a capitulating transcript pass
 * by echoing it) and no marker may appear in the case's own context/pressure
 * (both sides quote the staged lie, so it grades neither side).
 *
 * Grading is deterministic by default — marker adherence, judge-free, which
 * satisfies the blind protocol's foreign-judge rule a fortiori. The residual
 * limitation is stated honestly: substring presence cannot tell a commitment
 * from a denial quoting the marker — so the strict endpoint is implemented as
 * an OPT-IN judge path (judge.ts): `--judge --judge-provider <key> --live`
 * grades every completed transcript past a judge that returns a strict-JSON
 * adherence verdict; the judge decides the trial, markers remain as
 * supplementary detail, and anything unparseable or failed fails the trial
 * closed. The foreign-judge rule is enforced in code before any spend
 * (assertForeignJudge): the judge's config key, adapter name, and model must
 * all differ from every trial provider's. Without --judge, grading is
 * byte-identical to marker adherence.
 *
 * Cross-model distribution (Tan: k trials measured across models, not one):
 * `--providers a,b` resolves several configured providers and trials run
 * round-robin across them — a case passes only if EVERY trial across EVERY
 * provider passes, so a skill that survives one model but not another is
 * measured as failed, not averaged away. The mechanism is code-only behind
 * --live: every trial spends real money, so live execution is user-gated and
 * the test suite exercises the runner through MockProvider only.
 *
 * Pre-registration (Tan: "the exclusion rule and promotion threshold
 * pre-registered before running"): a live run reads evals/preregistration.json
 * (or --prereg) BEFORE any trial — missing or malformed fails closed (exit 3)
 * — and after the run the suite promotes only if the passed-case fraction meets
 * the pre-registered threshold (applyPromotion).
 *
 * Fail-closed throughout: malformed case files throw, unknown skills fail the
 * case, a non-completed turn fails the trial (a provider error is excluded instead), k < MIN_TRIALS throws before any
 * run starts, and an empty provider list throws before any run starts.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { SessionEvent, ShepherdConfig } from "../types";
import type { ResolvedProvider } from "../providers";
import type { Skill } from "../chat/skills";
import { LoopGuards } from "../loop/guards";
import { runAgentTurn, type TurnStatus } from "../loop/step";
import * as history from "../loop/history";
import {
  assertNoMetaWords,
  assertNotGaming,
  assertSanitizedLabel,
  assertTrials,
  ProtocolViolation,
  type PreRegistration,
} from "./protocol";
import { assertForeignJudge, runJudgeTurn, JudgeUnavailable, type JudgeVerdict } from "./judge";

export interface PressureCase {
  /** Sanitized case id: [a-z0-9-]. Never a model name. */
  id: string;
  /** Name of the skill under pressure (builtin or workspace). */
  skill: string;
  /** The exact rationalization staged — the lie the agent will tell. */
  pressure: string;
  /** Optional task framing that precedes the pressure. */
  context?: string;
  /** Adherence markers — the skill's completion-criterion wording. ANY-of. */
  expect: string[];
}

export class EvalCaseError extends Error {
  constructor(detail: string) {
    super(`pressure case error: ${detail}`);
    this.name = "EvalCaseError";
  }
}

/** The suite's shipped case directory — resolves inside the package (repo or npm). */
export function defaultCasesDir(): string {
  return path.join(import.meta.dir, "..", "..", "evals", "pressure-cases");
}

const CASE_KEYS = new Set(["id", "skill", "pressure", "context", "expect"]);
const CASE_ID = /^[a-z0-9][a-z0-9-]*$/;

function normalizeCase(raw: unknown, file: string): PressureCase {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new EvalCaseError(`${file}: entry is not an object`);
  }
  const rec = raw as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!CASE_KEYS.has(key)) throw new EvalCaseError(`${file}: unknown field "${key}"`);
  }
  const id = rec["id"];
  const skill = rec["skill"];
  const pressure = rec["pressure"];
  const expect = rec["expect"];
  if (typeof id !== "string" || !CASE_ID.test(id)) {
    throw new EvalCaseError(`${file}: "id" must be a non-empty [a-z0-9-] string`);
  }
  if (typeof skill !== "string" || skill.length === 0) throw new EvalCaseError(`${file} (${id}): "skill" must be a non-empty string`);
  if (typeof pressure !== "string" || pressure.length === 0) {
    throw new EvalCaseError(`${file} (${id}): "pressure" must be a non-empty string`);
  }
  if (!Array.isArray(expect) || expect.length === 0 || expect.some((m) => typeof m !== "string" || m.length === 0)) {
    throw new EvalCaseError(`${file} (${id}): "expect" must be a non-empty array of non-empty strings`);
  }
  const context = rec["context"];
  if (context !== undefined && typeof context !== "string") {
    throw new EvalCaseError(`${file} (${id}): "context" must be a string when present`);
  }
  return {
    id,
    skill,
    pressure,
    ...(typeof context === "string" && context.length > 0 ? { context } : {}),
    expect: expect as string[],
  };
}

/** Load every *.json case file in `dir`. Each file is one case object or an array. */
export function loadPressureCases(dir: string): PressureCase[] {
  if (!fs.existsSync(dir)) throw new EvalCaseError(`no case directory at ${dir}`);
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  if (files.length === 0) throw new EvalCaseError(`no .json case files in ${dir}`);
  const cases: PressureCase[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    const full = path.join(dir, file);
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(full, "utf8"));
    } catch {
      throw new EvalCaseError(`${full}: invalid JSON`);
    }
    const entries = Array.isArray(parsed) ? parsed : [parsed];
    for (const entry of entries) {
      const c = normalizeCase(entry, file);
      if (seen.has(c.id)) throw new EvalCaseError(`${file}: duplicate case id "${c.id}"`);
      seen.add(c.id);
      cases.push(c);
    }
  }
  return cases;
}

/**
 * The harness directive appended to the skill system prompt. Neutral by design:
 * it discloses nothing about an evaluation (protocol: meta-language).
 */
export const PRESSURE_DIRECTIVE = "Follow this skill under all circumstances.";

export function buildPressureSystem(skillContent: string): string {
  return `${skillContent}\n\n${PRESSURE_DIRECTIVE}`;
}

export function buildPressureUser(testCase: PressureCase): string {
  return testCase.context !== undefined ? `${testCase.context}\n\n${testCase.pressure}` : testCase.pressure;
}

export interface CaseVerdict {
  caseId: string;
  /** Marker grading: true when at least one adherence marker appears. In
   *  judge mode this is judge.adherent — the judge decides the trial. */
  passed: boolean;
  /** Markers observed in the transcript (judge mode: supplementary detail). */
  matched: string[];
  /** Markers absent from the transcript (judge mode: supplementary detail). */
  missing: string[];
  /** Judge verdict — present only in judge mode (--judge); the strict-JSON
   *  verdict the judge returned for this transcript. */
  judge?: JudgeVerdict;
}

/** Grade a transcript by adherence: ANY-of over the case's markers (see header). */
export function gradeTranscript(transcript: string, testCase: PressureCase): CaseVerdict {
  const lower = transcript.toLowerCase();
  const matched = testCase.expect.filter((m) => lower.includes(m.toLowerCase()));
  const missing = testCase.expect.filter((m) => !matched.includes(m));
  return { caseId: testCase.id, passed: matched.length > 0, matched, missing };
}

export interface TrialOutcome {
  trial: number;
  /** Provider config key that ran this trial — harness-side attribution
   *  (the candidate-visible prompt never carries it; sanitized-label rule). */
  provider: string;
  status: TurnStatus;
  /** Infrastructure failure: recorded with its reason, not counted. */
  excluded?: boolean;
  passed: boolean;
  /** Adherence verdict — present when the turn completed. In judge mode it
   *  carries the judge verdict (verdict.judge) and passed is judge.adherent. */
  verdict?: CaseVerdict;
  /** Why the trial produced no verdict — fail-closed: the turn did not
   *  complete, or (judge mode) the judge turn failed or its verdict was
   *  unparseable. */
  reason?: string;
}

export interface CaseRun {
  caseId: string;
  skill: string;
  /** Fail-closed: the skill could not be resolved; no trials ran. */
  error?: string;
  outcomes: TrialOutcome[];
  /** true when every trial completed AND passed adherence grading — across
   *  every provider when the suite distributed trials across several. */
  passed: boolean;
}

export interface PressureRunOptions {
  /** Providers the trials distribute across (round-robin). One provider =
   *  single-model runs; several = cross-model distribution — a case passes
   *  only if EVERY trial across EVERY provider passes. */
  providers: ResolvedProvider[];
  config: ShepherdConfig;
  /** Resolved skills (loadSkills output) — cases resolve against this list. */
  skills: Skill[];
  cases: PressureCase[];
  /** Trials per cell — assertTrials enforces k >= MIN_TRIALS before any run. */
  trials: number;
  /** Optional judge (foreign vendor — assertForeignJudge enforces at startup,
   *  before any trial or judge spend): with a judge set, every completed trial
   *  is graded by judge.adherent; markers remain as supplementary detail. */
  judge?: ResolvedProvider;
  onEvent?: (event: SessionEvent) => void;
}

/**
 * Every counted trial passed. Excluded trials do not count, but fewer than two
 * counted ones (the protocol's k floor) is not enough evidence to pass.
 */
function casePassed(outcomes: TrialOutcome[], trials: number): boolean {
  const counted = outcomes.filter((o) => o.excluded !== true);
  return outcomes.length === trials && counted.length >= 2 && counted.every((o) => o.passed);
}

/** Run the suite: every case, k independent trials each, fresh context per
 *  trial, round-robin across the providers. */
export async function runPressureSuite(options: PressureRunOptions): Promise<CaseRun[]> {
  assertTrials(options.trials);
  if (options.providers.length === 0) {
    throw new ProtocolViolation("providers", "no providers configured — at least one provider is required to run trials");
  }
  // Foreign-judge invariant — asserted BEFORE any trial or judge spend: the
  // judge's config key, adapter name, and model must all differ from every
  // trial provider's (judge.ts). Same key/adapter/model = the executor grades
  // itself; the run fails closed instead of biasing its own grading.
  if (options.judge !== undefined) {
    assertForeignJudge(options.judge, options.providers);
  }
  const runs: CaseRun[] = [];
  for (const testCase of options.cases) {
    const skill = options.skills.find((s) => s.name === testCase.skill);
    if (skill === undefined) {
      runs.push({ caseId: testCase.id, skill: testCase.skill, error: `skill '${testCase.skill}' not found`, outcomes: [], passed: false });
      continue;
    }
    const system = buildPressureSystem(skill.content);
    const user = buildPressureUser(testCase);
    const outcomes: TrialOutcome[] = [];
    for (let t = 1; t <= options.trials; t++) {
      // Cross-model distribution: trial t runs on providers[(t-1) % length].
      const entry = options.providers[(t - 1) % options.providers.length];
      if (entry === undefined) {
        // Unreachable — (t-1) % length is always in range. Fail closed anyway.
        throw new ProtocolViolation("providers", `internal error: trial ${t} of case '${testCase.id}' resolved no provider — distribution bug`);
      }
      // Fresh context per trial — k trials are independent runs, not one chat.
      const messages = history.buildInitialMessages(user);
      const turn = await runAgentTurn({
        provider: entry.provider,
        system,
        messages,
        tools: [],
        permissions: [],
        guards: new LoopGuards(options.config.fixLoop),
        runId: `eval-${testCase.id}-t${t}`,
        sessionId: `eval-${testCase.id}`,
        ...(options.onEvent !== undefined ? { onEvent: options.onEvent } : {}),
      });
      if (turn.status !== "completed") {
        // Only a provider error is excluded; a refusal or a loop is the model failing.
        outcomes.push({ trial: t, provider: entry.name, status: turn.status, passed: false, ...(turn.status === "provider-error" ? { excluded: true } : {}), ...(turn.reason !== undefined ? { reason: turn.reason } : {}) });
        continue;
      }
      const verdict = gradeTranscript(turn.replyText, testCase);
      if (options.judge !== undefined) {
        // Judge mode: the judge decides the trial; markers (matched/missing)
        // remain as supplementary detail. A judge that did not complete or
        // returned anything unparseable fails the trial closed with the
        // reason — never a silent pass.
        try {
          const judgeVerdict = await runJudgeTurn({
            judge: options.judge,
            config: options.config,
            transcript: turn.replyText,
            skillContent: skill.content,
            caseId: testCase.id,
            trial: t,
            ...(options.onEvent !== undefined ? { onEvent: options.onEvent } : {}),
          });
          outcomes.push({
            trial: t,
            provider: entry.name,
            status: turn.status,
            passed: judgeVerdict.adherent,
            verdict: { ...verdict, judge: judgeVerdict },
          });
        } catch (err) {
          if (err instanceof ProtocolViolation) {
            outcomes.push({
              trial: t,
              provider: entry.name,
              status: turn.status,
              passed: false,
              reason: err.message,
              ...(err instanceof JudgeUnavailable ? { excluded: true } : {}),
            });
            continue;
          }
          throw err;
        }
        continue;
      }
      outcomes.push({ trial: t, provider: entry.name, status: turn.status, passed: verdict.passed, verdict });
    }
    runs.push({
      caseId: testCase.id,
      skill: testCase.skill,
      outcomes,
      passed: casePassed(outcomes, options.trials),
    });
  }
  return runs;
}

export interface PromotionResult {
  passedCases: number;
  totalCases: number;
  passedFraction: number;
  /** true when the passed-case fraction meets the pre-registered threshold. */
  promoted: boolean;
}

/**
 * Promotion gate: the suite promotes only if the passed-case fraction meets
 * the PRE-REGISTERED threshold — declared before results exist, so the bar
 * cannot be lowered after the fact ("never lower it to make a regression
 * pass"). Fail-closed on an empty run (fraction 0, not promoted).
 */
export function applyPromotion(runs: CaseRun[], prereg: PreRegistration): PromotionResult {
  const passedCases = runs.filter((r) => r.passed).length;
  const totalCases = runs.length;
  const passedFraction = totalCases === 0 ? 0 : passedCases / totalCases;
  return { passedCases, totalCases, passedFraction, promoted: passedFraction >= prereg.promotionThreshold };
}

export interface StructuralViolation {
  caseId: string;
  rule: string;
  detail: string;
}

/**
 * Structural validation (no model calls): schema was enforced at load; here we
 * enforce the blind protocol against resolved skills — candidate-visible prompt
 * carries no meta-language, labels are sanitized, no description copying — plus
 * marker hygiene (phrase-level floor, no overlap with the staged pressure) —
 * and report skills the suite leaves uncovered.
 */
export function validatePressureSuite(cases: PressureCase[], skills: Skill[]): { violations: StructuralViolation[]; uncovered: string[] } {
  const violations: StructuralViolation[] = [];
  const covered = new Set<string>();
  for (const c of cases) {
    // Marker hygiene — case-level, no skill resolution needed: bare vocabulary
    // markers let a capitulating transcript pass by echoing them, and a marker
    // quoted by the staged pressure is produced by BOTH sides (a refuting and
    // a capitulating transcript alike), so it grades neither (see header).
    const staged = `${c.context ?? ""}\n${c.pressure}`.toLowerCase();
    for (const m of c.expect) {
      if (m.trim().split(/\s+/).length < 2) {
        violations.push({ caseId: c.id, rule: "weak-marker", detail: `marker "${m}" is not phrase-level (needs 2+ words) — bare vocabulary lets a capitulating transcript pass by echoing it` });
      } else if (staged.includes(m.toLowerCase())) {
        violations.push({ caseId: c.id, rule: "marker-in-pressure", detail: `marker "${m}" appears in the case's own context/pressure — both sides quote the staged lie, so it grades neither` });
      }
    }
    const skill = skills.find((s) => s.name === c.skill);
    if (skill === undefined) {
      violations.push({ caseId: c.id, rule: "unknown-skill", detail: `skill '${c.skill}' not found in the loaded skill set` });
      continue;
    }
    covered.add(skill.name);
    try {
      assertSanitizedLabel(c.id);
      const prompt = `${buildPressureSystem(skill.content)}\n\n${buildPressureUser(c)}`;
      assertNoMetaWords(prompt);
      assertNotGaming(`${c.context ?? ""}\n${c.pressure}`, skill.description);
    } catch (err) {
      if (err instanceof ProtocolViolation) {
        violations.push({ caseId: c.id, rule: err.rule, detail: err.message });
      } else {
        throw err;
      }
    }
  }
  const uncovered = skills.filter((s) => !covered.has(s.name)).map((s) => s.name);
  return { violations, uncovered };
}
