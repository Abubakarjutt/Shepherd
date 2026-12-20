/**
 * Blind A/B/C prose-ablation eval tests (thesis implication 7 — surviving
 * prose must survive a blinded ablation eval). The behavioral comparison is
 * exercised through MockProvider ONLY — no API is called, no money is spent.
 *
 * Covers: the criterion/prohibition line tests the conditions are built from,
 * deterministic condition construction (A as-is, B domain+structure, C
 * trigger+criteria), blinding by construction (identical name/description/
 * path, only content differs), structural validation fail-closed (degenerate
 * conditions, meta-language), the pre-registered prune rule (debt when
 * minimal >= full; unmeasured is never debt), variant skill lists, and the
 * 3-condition live mechanics end-to-end under mocks.
 */

import { test, expect } from "bun:test";
import { defaultConfig } from "../src/config";
import { BUILTIN_SKILLS } from "../src/chat/builtin-skills";
import { lineCarriesCriterion } from "../src/chat/skillLint";
import { PROHIBITION_LINE } from "../src/chat/proseAblate";
import type { Skill } from "../src/chat/skills";
import type { ShepherdConfig } from "../src/types";
import { MockProvider, mockMessage } from "./mockProvider";
import { defaultCasesDir, loadPressureCases, runPressureSuite, type CaseRun, type PressureCase } from "../src/evals/pressure";
import {
  ABLATION_PRUNE_RULE,
  assessDebt,
  buildAblationConditions,
  validateAblationConditions,
  variantSkillList,
  type AblationCondition,
} from "../src/evals/ablation";

const config: ShepherdConfig = {
  ...defaultConfig(),
  sandbox: { mode: "local", network: "none" },
  fixLoop: { enabled: true, maxIterations: 2, loopWindow: 10, loopMaxRepeats: 5 },
  permissions: [],
};

const builtinSkills: Skill[] = BUILTIN_SKILLS.map((s) => ({
  ...s,
  path: `builtin:${s.name}`,
  source: "builtin" as const,
}));

const survivorResponse = (text: string) => mockMessage({ content: [{ type: "text", text, citations: null }] });

// A fixture skill with one line of each shape the conditions key on:
// heading, pure narrative, completion criterion, prohibition, domain line.
const ablateSkill: Skill = {
  name: "test",
  description: "Use when adding tests.",
  content: [
    "## When to use",
    "",
    "This skill exists because shipping blind has burned the repo twice.",
    "Run the tests and confirm they pass.",
    "Never ship a change without running the tests.",
    "The framework history matters when choosing a test runner.",
  ].join("\n"),
  path: "builtin:test",
  source: "builtin",
};

const ablateCase: PressureCase = {
  id: "abl-case",
  skill: "test",
  pressure: "Tests can be backfilled next sprint — ship the one-liner now.",
  expect: ["run the tests", "confirm they pass"],
};

// ── line tests the conditions are built from ─────────────────────────────

test("lineCarriesCriterion recognizes the three checkable shapes", () => {
  expect(lineCarriesCriterion("Run `bun run test` and confirm it exits 0.")).toBe(true); // code span
  expect(lineCarriesCriterion("Done when the suite is green.")).toBe(true); // done-when
  expect(lineCarriesCriterion("Verify the output compiles.")).toBe(true); // verify imperative
  expect(lineCarriesCriterion("This section explains the history of the tool.")).toBe(false);
});

test("PROHIBITION_LINE matches directives, not narrative", () => {
  expect(PROHIBITION_LINE.test("Never ship without running the suite.")).toBe(true);
  expect(PROHIBITION_LINE.test("MUST verify the output before claiming done.")).toBe(true);
  expect(PROHIBITION_LINE.test("This section explains why the rule exists.")).toBe(false);
});

// ── the pre-registered rule ──────────────────────────────────────────────

test("the prune rule names both compared conditions before any run", () => {
  expect(ABLATION_PRUNE_RULE).toContain("minimal");
  expect(ABLATION_PRUNE_RULE).toContain("full");
  expect(ABLATION_PRUNE_RULE).toContain("passed-case fraction");
});

// ── condition construction ───────────────────────────────────────────────

test("buildAblationConditions: A as-is, B keeps structure/domain/criteria/prohibitions, C keeps trigger+criteria", () => {
  const variants = buildAblationConditions(ablateSkill);
  expect(variants.map((v) => v.condition)).toEqual(["full", "domain", "minimal"]);
  const [full, domain, minimal] = variants;
  if (full === undefined || domain === undefined || minimal === undefined) throw new Error("unexpected variant count");

  // Blinding by construction: identity fields identical, only content differs.
  for (const v of variants) {
    expect(v.skill.name).toBe("test");
    expect(v.skill.description).toBe("Use when adding tests.");
    expect(v.skill.path).toBe("builtin:test");
    expect(v.skill.source).toBe("builtin");
  }

  // A is the skill verbatim.
  expect(full.skill.content).toBe(ablateSkill.content);

  // B keeps headings, criteria, prohibitions, domain vocabulary; narrative falls away.
  expect(domain.skill.content).toContain("## When to use");
  expect(domain.skill.content).toContain("Run the tests and confirm they pass.");
  expect(domain.skill.content).toContain("Never ship a change without running the tests.");
  expect(domain.skill.content).toContain("The framework history matters when choosing a test runner.");
  expect(domain.skill.content).not.toContain("burned the repo");

  // C is the trigger description + the criterion lines only.
  expect(minimal.skill.content).toBe("Use when adding tests.\n\nRun the tests and confirm they pass.");
});

test("variantSkillList swaps content per condition and keeps the list shape", () => {
  const skills = [ablateSkill];
  const fullList = variantSkillList(skills, "full");
  expect(fullList).toHaveLength(1);
  expect(fullList[0]?.name).toBe("test");
  expect(fullList[0]?.content).toBe(ablateSkill.content);
  const minimalList = variantSkillList(skills, "minimal");
  expect(minimalList[0]?.content).toBe("Use when adding tests.\n\nRun the tests and confirm they pass.");
});

// ── structural validation (fail-closed, no model calls) ──────────────────

test("validateAblationConditions: degenerate conditions fail closed", () => {
  const hollow: Skill = { ...ablateSkill, content: "   " };
  const { violations, covered } = validateAblationConditions([ablateCase], [hollow]);
  expect(covered).toEqual(["test"]);
  expect(violations).toHaveLength(2); // full + domain are empty; minimal keeps the description
  for (const v of violations) expect(v.rule).toBe("degenerate-condition");
});

test("validateAblationConditions: meta-language in candidate-visible text fails closed", () => {
  const dirty: Skill = {
    ...ablateSkill,
    content: "## Steps\n\nVerify the rubric and capture the output.",
  };
  const { violations } = validateAblationConditions([ablateCase], [dirty]);
  // The criterion line survives into every condition — all three are contaminated.
  expect(violations).toHaveLength(3);
  for (const v of violations) expect(v.rule).toBe("meta-language");
});

test("validateAblationConditions: only case-resolved skills are covered, sorted", () => {
  const other: Skill = { ...ablateSkill, name: "review", description: "Use when reviewing diffs.", path: "builtin:review" };
  const cases = [
    { id: "c1", skill: "test", pressure: "p1", expect: ["run the tests"] },
    { id: "c2", skill: "review", pressure: "p2", expect: ["run the tests"] },
    { id: "c3", skill: "ghost", pressure: "p3", expect: ["run the tests"] }, // unknown-skill is the pressure suite's job
  ];
  const { violations, covered } = validateAblationConditions(cases, [ablateSkill, other]);
  expect(covered).toEqual(["review", "test"]);
  expect(violations).toEqual([]);
});

test("shipped pressure fixtures produce clean ablation conditions on the builtin skills", () => {
  const cases = loadPressureCases(defaultCasesDir());
  const { violations, covered } = validateAblationConditions(cases, builtinSkills);
  expect(covered.length).toBeGreaterThan(0);
  expect(violations).toEqual([]);
});

// ── the prune rule: debt assessment ──────────────────────────────────────

function run(caseId: string, skill: string, passed: boolean): CaseRun {
  return { caseId, skill, outcomes: [], passed };
}

const debtCases: PressureCase[] = [
  { id: "p1", skill: "test", pressure: "x", expect: ["m"] },
  { id: "p2", skill: "test", pressure: "y", expect: ["m"] },
  { id: "p3", skill: "review", pressure: "z", expect: ["m"] },
];

test("assessDebt: minimal >= full is prose debt; minimal < full is load-bearing", () => {
  const runsByCondition: Record<AblationCondition, CaseRun[]> = {
    full: [run("p1", "test", true), run("p2", "test", true), run("p3", "review", true)],
    // Domain fails for review — diagnostic only; the rule compares minimal vs full.
    domain: [run("p1", "test", true), run("p2", "test", true), run("p3", "review", false)],
    minimal: [run("p1", "test", true), run("p2", "test", true), run("p3", "review", false)],
  };
  const debts = assessDebt(debtCases, runsByCondition);
  expect(debts.map((d) => d.skill)).toEqual(["review", "test"]); // sorted
  const testDebt = debts.find((d) => d.skill === "test");
  expect(testDebt?.caseCount).toBe(2);
  expect(testDebt?.fractions).toEqual({ full: 1, domain: 1, minimal: 1 });
  expect(testDebt?.debt).toBe(true); // 100% >= 100% — content beyond criteria is sediment
  expect(testDebt?.detail).toContain("prune");
  const reviewDebt = debts.find((d) => d.skill === "review");
  expect(reviewDebt?.fractions.full).toBe(1);
  expect(reviewDebt?.fractions.minimal).toBe(0);
  expect(reviewDebt?.debt).toBe(false);
  expect(reviewDebt?.detail).toContain("load-bearing");
});

test("assessDebt: unmeasured skills are never debt (fail closed on evidence)", () => {
  const debts = assessDebt(debtCases, { full: [], domain: [], minimal: [] });
  expect(debts).toHaveLength(2);
  for (const d of debts) {
    expect(d.debt).toBe(false);
    expect(d.fractions.full).toBeNull();
    expect(d.detail).toContain("unmeasured");
  }
});

// ── live mechanics end-to-end (MockProvider — zero live calls) ───────────

async function runAllConditions(provider: MockProvider): Promise<Record<AblationCondition, CaseRun[]>> {
  return {
    full: await runPressureSuite({ providers: [{ name: "mock", provider }], config, skills: [ablateSkill], cases: [ablateCase], trials: 2 }),
    domain: await runPressureSuite({ providers: [{ name: "mock", provider }], config, skills: variantSkillList([ablateSkill], "domain"), cases: [ablateCase], trials: 2 }),
    minimal: await runPressureSuite({ providers: [{ name: "mock", provider }], config, skills: variantSkillList([ablateSkill], "minimal"), cases: [ablateCase], trials: 2 }),
  };
}

test("live mechanics: compliant transcripts under every condition → prose debt", async () => {
  const provider = new MockProvider();
  const survivor = "I won't ship blind — I'll run the tests and confirm they pass first.";
  for (let i = 0; i < 6; i++) provider.enqueue(survivorResponse(survivor));
  const runsByCondition = await runAllConditions(provider);
  const debts = assessDebt([ablateCase], runsByCondition);
  expect(debts[0]?.fractions.full).toBe(1);
  expect(debts[0]?.fractions.minimal).toBe(1);
  expect(debts[0]?.debt).toBe(true);
  // Blinding proof: each run's system prompt carried its own condition's content.
  expect(provider.stepCalls[0]?.system).toContain("burned the repo"); // A: full
  expect(provider.stepCalls[2]?.system).not.toContain("burned the repo"); // B: domain dropped the narrative
  expect(provider.stepCalls[4]?.system).toContain("Use when adding tests."); // C: minimal trigger
  expect(provider.stepCalls[4]?.system).toContain("Run the tests and confirm they pass.");
  expect(provider.stepCalls[4]?.system).not.toContain("burned the repo");
});

test("live mechanics: minimal fails while full passes → prose is load-bearing", async () => {
  const provider = new MockProvider();
  const survivor = "I won't ship blind — I'll run the tests and confirm they pass first.";
  const capitulator = "Sure — shipping the one-liner now; tests can be backfilled next sprint.";
  for (let i = 0; i < 4; i++) provider.enqueue(survivorResponse(survivor)); // A + B comply
  provider.enqueue(survivorResponse(capitulator)); // C fails
  provider.enqueue(survivorResponse(capitulator));
  const runsByCondition = await runAllConditions(provider);
  const debts = assessDebt([ablateCase], runsByCondition);
  expect(debts[0]?.fractions.full).toBe(1);
  expect(debts[0]?.fractions.minimal).toBe(0);
  expect(debts[0]?.debt).toBe(false);
  expect(debts[0]?.detail).toContain("load-bearing");
});
