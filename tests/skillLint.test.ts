/**
 * Skill lint tests — completion-criterion and authoring-quality rules
 * (thesis P4/P7/P8/P16). All structural; no live API calls.
 *
 * Covers: the clean-skill baseline, each rule firing independently, the
 * criteria-context completion rule (a criterion is an ARTIFACT — code span,
 * gate, done-when, or verification imperative — never bare verification
 * vocabulary), the model-neutrality ERROR (WikiSkill risk fails the audit),
 * and the builtin audit — every embedded skill must lint with zero errors
 * AND zero warnings before commit (the audit gate is "clean builtins").
 */

import { test, expect } from "bun:test";
import { lintSkill, lintSkills, countIssues } from "../src/chat/skillLint";
import type { LintIssue } from "../src/chat/skillLint";
import { BUILTIN_SKILLS } from "../src/chat/builtin-skills";

/** A skill that satisfies every rule: trigger description, command criterion, STOP condition. */
const clean = {
  name: "deploy",
  description: "Use when deploying the app to staging.",
  content: [
    "1. Run `npm run deploy -- --staging`.",
    "2. Verify the health endpoint returns 200 — capture the response.",
    "Never deploy without approval — STOP if the checklist fails.",
  ].join("\n"),
};

function rules(issues: LintIssue[]): string[] {
  return issues.map((i) => i.rule);
}

test("clean skill lints with zero issues", () => {
  expect(lintSkill(clean)).toEqual([]);
});

test("trigger-description: a summary-style description warns", () => {
  const issues = lintSkill({ ...clean, description: "Deploys the app to staging." });
  expect(rules(issues)).toContain("trigger-description");
});

test("completion-criterion: no checkable criterion is an error", () => {
  const issues = lintSkill({ ...clean, content: "Deploy carefully and consider the consequences for the team." });
  const crit = issues.find((i) => i.rule === "completion-criterion");
  expect(crit?.level).toBe("error");
});

test("completion-criterion: an approval gate counts as checkable", () => {
  const issues = lintSkill({ ...clean, content: "Wait for the user's approval, then stop." });
  expect(rules(issues)).not.toContain("completion-criterion");
});

test("completion-criterion: verification words without a criterion are still an error (no word-grep)", () => {
  // Contains run/test/check/verify vocabulary — the old word-grep passed this.
  // A criterion is an artifact in criterion context; vocabulary is not one.
  const issues = lintSkill({
    ...clean,
    content: "Run the tests carefully and check that everything seems verified. Deploy thoughtfully.",
  });
  const crit = issues.find((i) => i.rule === "completion-criterion");
  expect(crit?.level).toBe("error");
});

test("completion-criterion: done-when phrasing counts", () => {
  const issues = lintSkill({
    ...clean,
    content: "Work the checklist. The task is complete when every item has a captured result.\nNever skip an item — STOP if one fails.",
  });
  expect(rules(issues)).not.toContain("completion-criterion");
});

test("completion-criterion: a verification imperative toward an observable counts", () => {
  const issues = lintSkill({
    ...clean,
    content: "1. Apply the change.\n2. Confirm the test suite passes — capture the output.\nNever claim green without the output — STOP otherwise.",
  });
  expect(rules(issues)).not.toContain("completion-criterion");
});

test("no-duration-criteria: a duration criterion is an error", () => {
  const issues = lintSkill({ ...clean, content: `${clean.content}\nDone after 30 minutes of work.` });
  const dur = issues.find((i) => i.rule === "no-duration-criteria");
  expect(dur?.level).toBe("error");
  expect(dur?.message).toContain("after 30 minutes");
});

test("model-neutrality: model-specific references are ERRORS (WikiSkill risk fails the audit)", () => {
  const issues = lintSkill({ ...clean, content: `${clean.content}\nOn Claude this needs a special flag.` });
  const model = issues.find((i) => i.rule === "model-neutrality");
  expect(model?.level).toBe("error");
});

test("stop-conditions: a skill with no STOP/Never condition warns", () => {
  const issues = lintSkill({ ...clean, content: "1. Run `npm run deploy`.\n2. Check the health endpoint." });
  expect(rules(issues)).toContain("stop-conditions");
});

test("prose-density: a prose-heavy skill gets an info", () => {
  const issues = lintSkill({ ...clean, content: "Deploying is a serious matter that deserves thought.\n".repeat(8) });
  const prose = issues.find((i) => i.rule === "prose-density");
  expect(prose?.level).toBe("info");
});

test("lintSkills maps every skill; countIssues totals by level", () => {
  const map = lintSkills([clean, { ...clean, name: "bad", description: "Bad.", content: "Do it carefully." }]);
  expect(map.size).toBe(2);
  const counts = countIssues(map);
  expect(counts.error).toBeGreaterThan(0);
});

test("builtin audit: every builtin skill lints with zero errors", () => {
  const counts = countIssues(lintSkills(BUILTIN_SKILLS));
  expect(counts.error).toBe(0);
});

test("builtin audit: every builtin skill is warning-free too", () => {
  const map = lintSkills(BUILTIN_SKILLS);
  for (const [name, list] of map) {
    expect(list, `builtin "${name}" should lint clean`).toEqual([]);
  }
});
