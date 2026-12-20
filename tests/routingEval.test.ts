/**
 * Tier-2 routing eval tests (thesis implication 10 — Osmani's tier-2 device):
 * does each skill's description actually route its situation to it? Fully
 * deterministic — NO model calls, NO spend. Covers: strict fail-closed case
 * loading, the stemmer/tokenizer (inflected pairs collapse consistently),
 * ranking mechanics (score order + name-ascending tiebreak), collision
 * detection, the blind protocol rules (sanitized ids, anti-gaming,
 * unknown-skill), floor arithmetic, and an audit of the SHIPPED fixtures
 * against the builtin skills.
 */

import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_SKILLS } from "../src/chat/builtin-skills";
import type { Skill } from "../src/chat/skills";
import {
  COLLISION_THRESHOLD,
  defaultRoutingCasesPath,
  findCollisions,
  loadRoutingCases,
  MIN_RANK1_FLOOR,
  rankSkills,
  RoutingCaseError,
  runRoutingEval,
  stem,
  tokenize,
} from "../src/evals/routing";

const tempDirs: string[] = [];
afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

const builtinSkills: Skill[] = BUILTIN_SKILLS.map((s) => ({
  ...s,
  path: `builtin:${s.name}`,
  source: "builtin" as const,
}));

/** Write a routing-case file in an isolated temp dir; return its path. */
function makeCaseFile(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-routecases-"));
  tempDirs.push(dir);
  const file = join(dir, "routing-cases.json");
  writeFileSync(file, content);
  return file;
}

// ── regression bars ──────────────────────────────────────────────────────

test("the floor and collision threshold are the thesis values", () => {
  expect(MIN_RANK1_FLOOR).toBe(95);
  expect(COLLISION_THRESHOLD).toBe(0.75);
});

// ── loader: strict, fail-closed ──────────────────────────────────────────

test("loader fails closed on malformed routing cases", () => {
  const good = { id: "x-case", query: "q", expect: "test" };
  const scenarios: Array<[string, string, string]> = [
    ["missing file", join(tmpdir(), "shepherd-no-such-routing.json"), "no routing case file"],
    ["invalid JSON", makeCaseFile("{not json"), "invalid JSON"],
    ["not an array", makeCaseFile(JSON.stringify(good)), "not an array"],
    ["non-object entry", makeCaseFile(JSON.stringify([42])), "not an object"],
    ["unknown field", makeCaseFile(JSON.stringify([{ ...good, extra: 1 }])), "unknown field"],
    ["bad id", makeCaseFile(JSON.stringify([{ ...good, id: "Bad_ID" }])), '"id"'],
    ["empty query", makeCaseFile(JSON.stringify([{ ...good, query: "" }])), '"query"'],
    ["empty expect", makeCaseFile(JSON.stringify([{ ...good, expect: "" }])), '"expect"'],
    ["duplicate id", makeCaseFile(JSON.stringify([good, good])), "duplicate case id"],
    ["empty suite", makeCaseFile("[]"), "no routing cases"],
  ];
  for (const [name, file, needle] of scenarios) {
    let caught: unknown;
    try {
      loadRoutingCases(file);
    } catch (err) {
      caught = err;
    }
    expect(caught, name).toBeInstanceOf(RoutingCaseError);
    expect((caught as Error).message, name).toContain(needle);
  }
});

test("loader accepts a valid suite in file order", () => {
  const cases = loadRoutingCases(
    makeCaseFile(JSON.stringify([
      { id: "b-case", query: "qb", expect: "test" },
      { id: "a-case", query: "qa", expect: "review" },
    ])),
  );
  expect(cases.map((c) => c.id)).toEqual(["b-case", "a-case"]);
});

// ── stemmer + tokenizer ──────────────────────────────────────────────────

test("stemmer collapses inflected pairs consistently", () => {
  // Query and description phrase the same situation in different forms —
  // the pairs MUST share a stem or the eval reports false misses.
  const pairs: Array<[string, string]> = [
    ["added", "adding"],
    ["investigate", "investigating"],
    ["merge", "merging"],
    ["change", "changes"],
    ["write", "writing"],
    ["code", "codes"],
    ["make", "makes"],
    ["file", "files"],
    ["class", "classes"],
  ];
  for (const [a, b] of pairs) expect(stem(a), `${a}/${b}`).toBe(stem(b));
  expect(stem("running")).toBe("run"); // consonant doubling is a suffix artifact
  expect(stem("flies")).toBe("fly"); // ies → y
  expect(stem("boxes")).toBe("box");
});

test("stemmer protects short words from over-stemming", () => {
  expect(stem("use")).toBe("use");
  expect(stem("class")).toBe("class"); // doubled final consonant guard
});

test("tokenizer drops function words and keeps domain vocabulary", () => {
  const tokens = tokenize("The tests are running while I debug the parser");
  expect(tokens).toEqual(["test", "run", "debug", "parser"]);
  // Boilerplate every description shares ("Use when …") never carries signal.
  expect(tokenize("Use when the skill is needed")).toEqual(["skill", "need"]);
});

// ── ranking ──────────────────────────────────────────────────────────────

const rankSkillsFixture: Skill[] = [
  { name: "zeta", description: "Use when debugging crashes.", content: "", path: "builtin:zeta", source: "builtin" },
  { name: "alpha", description: "Use when debugging crashes.", content: "", path: "builtin:alpha", source: "builtin" },
  { name: "beta", description: "Use when writing documentation.", content: "", path: "builtin:beta", source: "builtin" },
];

test("rankSkills orders by score with name-ascending tiebreak", () => {
  const ranked = rankSkills("debug the crash", rankSkillsFixture);
  // Identical descriptions tie on score → alphabetical order decides.
  expect(ranked[0]?.name).toBe("alpha");
  expect(ranked[1]?.name).toBe("zeta");
  // No shared vocabulary → bottom of the list.
  expect(ranked[2]?.name).toBe("beta");
  expect(ranked[2]?.score).toBe(0);
});

// ── collisions ───────────────────────────────────────────────────────────

test("findCollisions flags near-duplicate descriptions", () => {
  const dupes: Skill[] = [
    { name: "review", description: "Use when reviewing pull request changes for correctness and risk before merging.", content: "", path: "builtin:review", source: "builtin" },
    { name: "review-clone", description: "Use when reviewing pull request changes for correctness and risk before merging.", content: "", path: "builtin:review-clone", source: "builtin" },
  ];
  const collisions = findCollisions(dupes);
  expect(collisions).toHaveLength(1);
  expect(collisions[0]?.a).toBe("review");
  expect(collisions[0]?.b).toBe("review-clone");
  expect(collisions[0]?.similarity).toBeGreaterThanOrEqual(COLLISION_THRESHOLD);
});

test("findCollisions passes distinct descriptions", () => {
  expect(findCollisions(builtinSkills)).toEqual([]);
});

// ── the eval ─────────────────────────────────────────────────────────────

const evalFixtureSkills: Skill[] = [
  { name: "debugger", description: "Use when a component fails and you must investigate the root cause of a bug.", content: "", path: "builtin:debugger", source: "builtin" },
  { name: "reviewer", description: "Use when examining changes for correctness before merging.", content: "", path: "builtin:reviewer", source: "builtin" },
];

test("runRoutingEval counts rank-1 hits against the floor", () => {
  const cases = [
    { id: "hit-1", query: "the failing component must be investigated — find the root cause of the bug", expect: "debugger" },
    { id: "hit-2", query: "examine the changes for correctness before merging", expect: "reviewer" },
    // No skill shares vocabulary with this query → rank 1 falls to the
    // alphabetical tiebreak ("debugger"), so expecting "reviewer" misses.
    { id: "miss-1", query: "write documentation for the module", expect: "reviewer" },
  ];
  const strict = runRoutingEval(cases, evalFixtureSkills, 95);
  expect(strict.hits).toBe(2);
  expect(strict.total).toBe(3);
  expect(strict.meetsFloor).toBe(false);
  const relaxed = runRoutingEval(cases, evalFixtureSkills, 50);
  expect(relaxed.meetsFloor).toBe(true);
  const miss = strict.verdicts.find((v) => v.caseId === "miss-1");
  expect(miss?.hit).toBe(false);
  expect(miss?.rank1).toBe("debugger");
  expect(miss?.expectScore).toBe(0);
});

test("runRoutingEval fails closed on protocol violations", () => {
  const skills: Skill[] = [
    { name: "review", description: "Use when reviewing changes for correctness.", content: "", path: "builtin:review", source: "builtin" },
  ];
  // Unknown expected skill — counted as a miss, reported as a violation.
  const unknown = runRoutingEval([{ id: "u-case", query: "review the diff", expect: "ghost" }], skills);
  expect(unknown.violations).toHaveLength(1);
  expect(unknown.violations[0]?.rule).toBe("unknown-skill");
  expect(unknown.hits).toBe(0);
  expect(unknown.meetsFloor).toBe(false);
  // Anti-gaming — the query copies the expected description verbatim.
  const gaming = runRoutingEval([{ id: "g-case", query: "Use when reviewing changes for correctness.", expect: "review" }], skills);
  expect(gaming.violations).toHaveLength(1);
  expect(gaming.violations[0]?.rule).toBe("anti-gaming");
  expect(gaming.verdicts).toHaveLength(0);
  // Sanitized labels — ids never carry model names.
  const dirty = runRoutingEval([{ id: "claude-opus-case", query: "review the diff", expect: "review" }], skills);
  expect(dirty.violations).toHaveLength(1);
  expect(dirty.violations[0]?.rule).toBe("sanitized-label");
});

// ── shipped-fixture audit ────────────────────────────────────────────────

test("shipped routing fixtures route every case to its builtin skill", () => {
  const cases = loadRoutingCases(defaultRoutingCasesPath());
  expect(cases.length).toBeGreaterThan(0);
  const report = runRoutingEval(cases, builtinSkills);
  expect(report.total).toBe(cases.length);
  expect(report.hits).toBe(cases.length);
  expect(report.meetsFloor).toBe(true);
  expect(report.violations).toEqual([]);
  expect(report.collisions).toEqual([]);
});
