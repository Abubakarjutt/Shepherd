/**
 * Prose-ablation tests — thesis implication 7 (anti-sediment). Deterministic
 * scoring, no model calls. Covers: narrative sections become candidates,
 * directive-bearing sections are never candidates regardless of score,
 * scoring line/actionable counts, apply-removal with preamble/frontmatter
 * protection and blank-run collapse, in-place file rewrite, and the builtin
 * audit — every shipped skill must survive ablation (no pure-narrative debt).
 */

import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ABLATION_BAR,
  ablateFile,
  applyAblation,
  findCandidates,
  scoreSections,
} from "../src/chat/proseAblate";
import { BUILTIN_SKILLS } from "../src/chat/builtin-skills";

const root = mkdtempSync(join(tmpdir(), "shepherd-ablate-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const narrative = `## Background
The team believed documentation should explain the reasoning behind each rule.
Over time the section grew as people added context about how the approach evolved.
It describes the history of the process in flowing paragraphs without commands.
Nothing in here tells an agent what to do, in any way, at any point.`;

const directive = `## Rules
1. Run \`bun run test\` before every commit.
2. Never push without reading the diff.
3. Always record the exit code in the report.`;

test("bar and pure-narrative scoring", () => {
  expect(ABLATION_BAR).toBe(0.2);
  const reports = scoreSections(narrative);
  expect(reports.length).toBe(1);
  const r = reports[0]!;
  expect(r.heading).toBe("Background");
  expect(r.lines).toBe(4);
  expect(r.actionable).toBe(0);
  expect(r.score).toBe(0);
  expect(r.candidate).toBe(true);
});

test("directive-heavy section is never a candidate", () => {
  const reports = scoreSections(directive);
  const r = reports[0]!;
  expect(r.actionable).toBe(3);
  expect(r.score).toBe(1);
  expect(r.candidate).toBe(false);
});

test("strong markers veto candidacy regardless of prose ratio", () => {
  // Low actionable ratio (5 narrative lines + 1 marker line → 0.2 < bar? no:
  // 1/6 ≈ 0.17) but the marker line itself is actionable AND strong.
  const mixed = `## History
The section narrates the evolution of the process at length here.
It explains why early drafts looked the way they did back then.
More flowing prose follows with no commands whatsoever in sight.
Additional narration pads the section out beyond any useful point.
Still describing what happened rather than giving the agent directions.
Always keep this sentence as a strong-marker test.`;
  const reports = scoreSections(mixed);
  const r = reports[0]!;
  expect(r.score).toBeLessThan(ABLATION_BAR);
  expect(r.candidate).toBe(false); // STRONG_MARKERS veto
});

test("headings and blanks are structure, not content lines", () => {
  const withSubheadings = `## Rules
### Sub
- Run the tests.

- Check the lint.`;
  const r = scoreSections(withSubheadings)[0]!;
  expect(r.lines).toBe(2); // "### Sub" and blanks excluded
  expect(r.actionable).toBe(2);
  expect(r.candidate).toBe(false);
});

test("empty section scores 1 and is never a candidate", () => {
  const r = scoreSections("## Empty\n")[0]!;
  expect(r.lines).toBe(0);
  expect(r.score).toBe(1);
  expect(r.candidate).toBe(false);
});

test("apply removes only candidates, protects preamble, collapses blanks", () => {
  const doc = `---
name: example-skill
description: Use when doing X.
---
# Example Skill

Some intro prose before any heading.

${narrative}

${directive}
`;
  const { content, removed } = applyAblation(doc);
  expect(removed).toEqual(["Background"]);
  // Preamble + title + intro are structurally protected.
  expect(content).toContain("name: example-skill");
  expect(content).toContain("# Example Skill");
  expect(content).toContain("Some intro prose");
  // Candidate gone, directive section kept.
  expect(content).not.toContain("## Background");
  expect(content).toContain("## Rules");
  expect(content).toContain("Run `bun run test`");
  // No triple blank runs left by the removal.
  expect(content).not.toMatch(/\n\n\n/);
});

test("apply with nothing to remove leaves content untouched", () => {
  const doc = `${directive}\n`;
  const { content, removed } = applyAblation(doc);
  expect(removed).toEqual([]);
  expect(content).toBe(doc);
});

test("ablateFile reports and rewrites in place", () => {
  const file = join(root, "skill.md");
  const doc = `# Skill\n\n${narrative}\n\n${directive}\n`;
  writeFileSync(file, doc, "utf8");

  // Report mode: file untouched.
  const report = ablateFile(file, false);
  expect(report.candidates.length).toBe(1);
  expect(report.candidates[0]?.heading).toBe("Background");
  expect(readFileSync(file, "utf8")).toBe(doc);

  // Apply mode: candidate removed in place.
  const applied = ablateFile(file, true);
  expect(applied.candidates.length).toBe(1);
  const next = readFileSync(file, "utf8");
  expect(next).not.toContain("## Background");
  expect(next).toContain("## Rules");
  // Second pass finds no debt.
  expect(ablateFile(file, false).candidates.length).toBe(0);
});

test("builtin skills survive ablation — no narrative debt", () => {
  for (const skill of BUILTIN_SKILLS) {
    const candidates = findCandidates(skill.content);
    expect(candidates, `${skill.name} has narrative debt: ${candidates.map((c) => c.heading).join(", ")}`).toEqual([]);
  }
});
