/**
 * Trigger/routing eval (thesis implication 10 — Osmani's tier-2 device):
 * does each skill's DESCRIPTION actually route its situation to it? The
 * router here is the same shape the catalog uses — a situation query is
 * matched against skill descriptions by stemmed TF-IDF cosine — so this
 * eval measures the trigger text itself, deterministically, with no model
 * calls and no spend.
 *
 *   - rank1 floor (MIN_RANK1_FLOOR = 95%): the fraction of situation queries
 *     whose expected skill ranks FIRST. The floor is a regression bar —
 *     "never lower it to make a regression pass"; the CLI exposes it for
 *     calibration only, and a miss means the DESCRIPTION is wrong, not the bar.
 *   - collision check (COLLISION_THRESHOLD = 0.75): two descriptions whose
 *     cosine is that high are near-duplicates — the router cannot tell them
 *     apart, so a collision is an ERROR (fix the description, don't merge the
 *     skills).
 *   - anti-gaming: a query that copies the expected description verbatim is
 *     gaming the eval (the router pattern-matches the trigger instead of the
 *     situation) — protocol.ts's assertNotGaming, reused here.
 *
 * Queries are SITUATIONS ("the login endpoint returns 500 after a deploy"),
 * written to share the description's vocabulary naturally — copying the
 * description verbatim fails the anti-gaming check, and a query that shares
 * no vocabulary with its skill is a bad fixture, not a router defect.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { Skill } from "../chat/skills";
import { assertNotGaming, assertSanitizedLabel, ProtocolViolation } from "./protocol";

/** Regression bar for rank-1 hits, in percent. Never lower it to pass. */
export const MIN_RANK1_FLOOR = 95;

/** Pairwise description cosine at/above which two skills collide (router ambiguity). */
export const COLLISION_THRESHOLD = 0.75;

export interface RoutingCase {
  /** Sanitized case id: [a-z0-9-]. Never a model name. */
  id: string;
  /** The situation query — natural phrasing, never the description verbatim. */
  query: string;
  /** Name of the skill that MUST rank first. */
  expect: string;
}

export class RoutingCaseError extends Error {
  constructor(detail: string) {
    super(`routing case error: ${detail}`);
    this.name = "RoutingCaseError";
  }
}

/** The suite's shipped routing-case file — resolves inside the package (repo or npm). */
export function defaultRoutingCasesPath(): string {
  return path.join(import.meta.dir, "..", "..", "evals", "routing-cases.json");
}

const ROUTING_KEYS = new Set(["id", "query", "expect"]);
const ROUTING_ID = /^[a-z0-9][a-z0-9-]*$/;

function normalizeCase(raw: unknown, file: string): RoutingCase {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new RoutingCaseError(`${file}: entry is not an object`);
  }
  const rec = raw as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!ROUTING_KEYS.has(key)) throw new RoutingCaseError(`${file}: unknown field "${key}"`);
  }
  const id = rec["id"];
  const query = rec["query"];
  const expect = rec["expect"];
  if (typeof id !== "string" || !ROUTING_ID.test(id)) {
    throw new RoutingCaseError(`${file}: "id" must be a non-empty [a-z0-9-] string`);
  }
  if (typeof query !== "string" || query.length === 0) {
    throw new RoutingCaseError(`${file} (${id}): "query" must be a non-empty string`);
  }
  if (typeof expect !== "string" || expect.length === 0) {
    throw new RoutingCaseError(`${file} (${id}): "expect" must be a non-empty string`);
  }
  return { id, query, expect };
}

/** Load the routing-case file; fail-closed on schema defects or an empty suite. */
export function loadRoutingCases(filePath: string): RoutingCase[] {
  if (!fs.existsSync(filePath)) throw new RoutingCaseError(`no routing case file at ${filePath}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    throw new RoutingCaseError(`${filePath}: invalid JSON`);
  }
  if (!Array.isArray(parsed)) throw new RoutingCaseError(`${filePath}: entry is not an array`);
  const cases: RoutingCase[] = [];
  const seen = new Set<string>();
  for (const entry of parsed) {
    const c = normalizeCase(entry, filePath);
    if (seen.has(c.id)) throw new RoutingCaseError(`${filePath}: duplicate case id "${c.id}"`);
    seen.add(c.id);
    cases.push(c);
  }
  if (cases.length === 0) throw new RoutingCaseError(`${filePath}: no routing cases`);
  return cases;
}

// ── tokenizer: lowercase, split, stopword, stem ────────────────────────────

/**
 * Function words only — the trigger boilerplate every description shares
 * ("Use when …"), plus grammar glue. Domain words are NEVER stopped: they
 * are the signal the eval measures.
 */
const STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "but", "of", "to", "in", "on", "at", "for", "with", "without",
  "is", "are", "was", "were", "be", "been", "it", "its", "this", "that", "these", "those",
  "i", "you", "we", "they", "them", "my", "your", "our", "their",
  "do", "does", "did", "can", "could", "should", "would", "will", "must", "not", "no",
  "if", "then", "than", "so", "as", "by", "from", "up", "out",
  "when", "where", "what", "how", "why", "need", "want", "use", "using",
  "just", "only", "also", "very", "really", "please", "any", "some", "all",
  "before", "after", "while", "during", "into", "over", "under", "again",
  "have", "has", "had", "may", "might", "about", "there", "here", "one", "two",
]);

function dropDoubled(base: string): string {
  // Consonant doubling: "running" → "runn" → "run" (a doubled final consonant
  // is an artifact of the suffix, not part of the stem).
  if (base.length >= 3) {
    const last = base[base.length - 1] ?? "";
    const prev = base[base.length - 2] ?? "";
    if (last !== "" && last === prev && !"aeiou".includes(last)) return base.slice(0, -1);
  }
  return base;
}

/**
 * Deterministic suffix stripper — plural (s/es/ies), gerund (ing), past (ed),
 * and a trailing-e normalization so "code"/"codes" and "change"/"changes"
 * collapse to one stem. Not linguistically perfect, but CONSISTENT: the eval
 * measures stem-to-stem agreement between query and description, and a
 * consistent stripper makes "investigate"/"investigating" match.
 */
export function stem(word: string): string {
  const w = word.toLowerCase();
  if (w.length > 4 && w.endsWith("ies")) return `${w.slice(0, -3)}y`;
  if (w.length > 4 && w.endsWith("ing")) return dropDoubled(w.slice(0, -3));
  if (w.length > 4 && w.endsWith("ed")) return dropDoubled(w.slice(0, -2));
  if (w.length > 3 && w.endsWith("es")) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  // Same length floor as the es rule: "codes" → "cod" must meet "code" → "cod",
  // not leave the singular protected while its plural collapses.
  if (w.length > 3 && w.endsWith("e")) return w.slice(0, -1);
  return w;
}

/** Tokenize: lowercase, split on non-alphanumerics, drop stopwords, stem. */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw === "") continue;
    if (STOPWORDS.has(raw)) continue;
    out.push(stem(raw));
  }
  return out;
}

// ── smoothed TF-IDF over descriptions ──────────────────────────────────────

/** Sublinear term frequency: 1 + ln(count) — repeated words matter less. */
function tfWeights(tokens: ReadonlyArray<string>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const t of tokens) counts.set(t, (counts.get(t) ?? 0) + 1);
  const out = new Map<string, number>();
  for (const [t, n] of counts) out.set(t, 1 + Math.log(n));
  return out;
}

/**
 * Smoothed IDF over the description corpus: ln((1 + N) / (1 + df)) + 1.
 * Tokens that appear only in the query (df = 0) get the corpus-max weight —
 * they legitimately count against the query norm (a query word no description
 * carries is a non-match, not a free score).
 */
function buildIdf(docs: ReadonlyArray<ReadonlyArray<string>>, extraTokens: ReadonlyArray<string>): Map<string, number> {
  const df = new Map<string, number>();
  for (const doc of docs) {
    for (const t of new Set(doc)) df.set(t, (df.get(t) ?? 0) + 1);
  }
  const n = docs.length;
  const vocabulary = new Set<string>();
  for (const doc of docs) for (const t of doc) vocabulary.add(t);
  for (const t of extraTokens) vocabulary.add(t);
  const out = new Map<string, number>();
  for (const t of vocabulary) {
    const d = df.get(t) ?? 0;
    out.set(t, Math.log((1 + n) / (1 + d)) + 1);
  }
  return out;
}

function vectorize(tokens: ReadonlyArray<string>, idf: Map<string, number>): Map<string, number> {
  const tf = tfWeights(tokens);
  const out = new Map<string, number>();
  for (const [t, w] of tf) {
    const idfWeight = idf.get(t);
    if (idfWeight !== undefined) out.set(t, w * idfWeight);
  }
  return out;
}

/** Cosine similarity over the union of vector keys (missing key = 0 weight). */
export function cosineSimilarity(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const [t, v] of a) {
    normA += v * v;
    const bv = b.get(t);
    if (bv !== undefined) dot += v * bv;
  }
  for (const [, v] of b) normB += v * v;
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export interface RankedSkill {
  name: string;
  score: number;
}

/** Rank every skill against a situation query: score desc, name asc tiebreak. */
export function rankSkills(query: string, skills: ReadonlyArray<Skill>): RankedSkill[] {
  const queryTokens = tokenize(query);
  const docs = skills.map((s) => tokenize(s.description));
  const idf = buildIdf(docs, queryTokens);
  const queryVector = vectorize(queryTokens, idf);
  const ranked: RankedSkill[] = skills.map((s, i) => ({
    name: s.name,
    score: cosineSimilarity(queryVector, vectorize(docs[i] ?? [], idf)),
  }));
  ranked.sort((x, y) => y.score - x.score || x.name.localeCompare(y.name));
  return ranked;
}

export interface Collision {
  a: string;
  b: string;
  similarity: number;
}

/** Pairwise description collisions — near-duplicate triggers the router cannot separate. */
export function findCollisions(skills: ReadonlyArray<Skill>): Collision[] {
  const tokenDocs = skills.map((s) => tokenize(s.description));
  const idf = buildIdf(tokenDocs, []);
  const docs = tokenDocs.map((t) => vectorize(t, idf));
  const collisions: Collision[] = [];
  for (let i = 0; i < skills.length; i++) {
    for (let j = i + 1; j < skills.length; j++) {
      const a = skills[i];
      const b = skills[j];
      if (a === undefined || b === undefined) continue;
      const similarity = cosineSimilarity(docs[i] ?? new Map(), docs[j] ?? new Map());
      if (similarity >= COLLISION_THRESHOLD) collisions.push({ a: a.name, b: b.name, similarity });
    }
  }
  return collisions;
}

// ── the eval ───────────────────────────────────────────────────────────────

export interface RoutingVerdict {
  caseId: string;
  query: string;
  expect: string;
  /** true when the expected skill ranked first. */
  hit: boolean;
  rank1: string;
  rank1Score: number;
  /** Score of the expected skill — null when it is not in the loaded set (unknown-skill violation). */
  expectScore: number | null;
  /** Top 3 — the tuning signal for description fixes on a miss. */
  top: RankedSkill[];
}

export interface RoutingViolation {
  caseId: string;
  rule: string;
  detail: string;
}

export interface RoutingReport {
  verdicts: RoutingVerdict[];
  hits: number;
  total: number;
  /** hits / total, in [0, 1]. Unknown-skill and anti-gaming cases count as misses. */
  rank1Fraction: number;
  floor: number;
  meetsFloor: boolean;
  collisions: Collision[];
  violations: RoutingViolation[];
}

/**
 * Run the routing eval: every case ranked against the loaded skills, the
 * rank-1 fraction checked against the floor, description collisions checked,
 * and the blind protocol enforced (sanitized ids, anti-gaming). Deterministic —
 * no model calls, no spend, safe in CI.
 */
export function runRoutingEval(cases: ReadonlyArray<RoutingCase>, skills: ReadonlyArray<Skill>, floor: number = MIN_RANK1_FLOOR): RoutingReport {
  const violations: RoutingViolation[] = [];
  const verdicts: RoutingVerdict[] = [];
  let hits = 0;
  for (const c of cases) {
    try {
      assertSanitizedLabel(c.id);
      const expected = skills.find((s) => s.name === c.expect);
      if (expected === undefined) {
        violations.push({ caseId: c.id, rule: "unknown-skill", detail: `expected skill '${c.expect}' not found in the loaded skill set` });
        continue;
      }
      assertNotGaming(c.query, expected.description);
      const ranked = rankSkills(c.query, skills);
      const top = ranked.slice(0, 3);
      const first = ranked[0];
      const rank1 = first?.name ?? "(none)";
      const rank1Score = first?.score ?? 0;
      const expectScore = ranked.find((r) => r.name === c.expect)?.score ?? null;
      const hit = rank1 === c.expect;
      if (hit) hits += 1;
      verdicts.push({ caseId: c.id, query: c.query, expect: c.expect, hit, rank1, rank1Score, expectScore, top });
    } catch (err) {
      if (err instanceof ProtocolViolation) {
        violations.push({ caseId: c.id, rule: err.rule, detail: err.message });
      } else {
        throw err;
      }
    }
  }
  const collisions = findCollisions(skills);
  const total = cases.length;
  const rank1Fraction = total === 0 ? 0 : hits / total;
  return {
    verdicts,
    hits,
    total,
    rank1Fraction,
    floor,
    meetsFloor: rank1Fraction * 100 >= floor,
    collisions,
    violations,
  };
}
