/**
 * Skill lint tests — completion-criterion and authoring-quality rules
 * (thesis P4/P7/P8/P16). All structural; no live API calls.
 *
 * Covers: the clean-skill baseline, each rule firing independently, and the
 * builtin audit — every embedded skill must lint with zero errors AND zero
 * warnings before commit (the audit gate is "clean builtins").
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

test("no-duration-criteria: a duration criterion is an error", () => {
  const issues = lintSkill({ ...clean, content: `${clean.content}\nDone after 30 minutes of work.` });
  const dur = issues.find((i) => i.rule === "no-duration-criteria");
  expect(dur?.level).toBe("error");
  expect(dur?.message).toContain("after 30 minutes");
});

test("model-neutrality: model-specific references warn (WikiSkill risk)", () => {
  const issues = lintSkill({ ...clean, content: `${clean.content}\nOn Claude this needs a special flag.` });
  const model = issues.find((i) => i.rule === "model-neutrality");
  expect(model?.level).toBe("warning");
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
