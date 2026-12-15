/**
 * Override record tests — append/load roundtrip, lenient read (malformed
 * lines are counted but can never *grant* a pass), last-wins +
 * case-insensitive lookup, and sha validation. Filesystem only; no API calls.
 */

import { test, expect, afterAll } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OVERRIDES_FILE,
  appendOverride,
  findOverride,
  isValidSha,
  loadOverrides,
  overridesPath,
} from "../src/ci/overrides";
import type { OverrideRecord } from "../src/types";

const baseDir = mkdtempSync(join(tmpdir(), "shepherd-overrides-"));
afterAll(() => rmSync(baseDir, { recursive: true, force: true }));

function freshDir(prefix: string): string {
  return mkdtempSync(join(baseDir, `${prefix}-`));
}

const SHA_1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SHA_2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
/** Mixed-case 40-hex sha — exercises the case-insensitive match path. */
const SHA_MIXED = "abcdef0123456789abcdef0123456789ABCDEFAB";

function record(overrides: Partial<OverrideRecord> & Pick<OverrideRecord, "headSha">): OverrideRecord {
  return {
    approver: "alice",
    reason: "flaky test, root cause tracked",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

test("append + load roundtrip; the file lands at .shepherd/overrides.jsonl", () => {
  const dir = freshDir("roundtrip");
  const rec = record({ headSha: SHA_1 });
  const path = appendOverride(dir, rec);
  expect(path).toBe(overridesPath(dir));
  // The .shepherd directory is created when missing.
  expect(existsSync(join(dir, OVERRIDES_FILE))).toBe(true);

  const load = loadOverrides(dir);
  expect(load.path).toBe(path);
  expect(load.badLines).toBe(0);
  expect(load.records).toEqual([rec]);

  // Appends accumulate in order (append order = chronology).
  appendOverride(dir, record({ headSha: SHA_2, approver: "bob" }));
  const load2 = loadOverrides(dir);
  expect(load2.records.map((r) => r.approver)).toEqual(["alice", "bob"]);
});

test("missing file means no overrides — not an error", () => {
  const dir = freshDir("missing");
  const load = loadOverrides(dir);
  expect(load.records).toEqual([]);
  expect(load.badLines).toBe(0);
});

test("malformed lines are counted and never trusted", () => {
  const dir = freshDir("badlines");
  appendOverride(dir, record({ headSha: SHA_1 }));
  const path = overridesPath(dir);
  // Garbage JSON…
  appendFileSync(path, "not json\n");
  // …valid JSON, wrong shape (empty approver)…
  appendFileSync(path, `${JSON.stringify({ approver: "", reason: "x", headSha: SHA_2, createdAt: "2026-01-01T00:00:00.000Z" })}\n`);
  // …valid JSON, non-sha headSha (a corrupted record can never grant a pass).
  appendFileSync(path, `${JSON.stringify({ approver: "bob", reason: "y", headSha: "short", createdAt: "2026-01-01T00:00:00.000Z" })}\n`);

  const load = loadOverrides(dir);
  expect(load.records).toHaveLength(1);
  expect(load.records[0]?.headSha).toBe(SHA_1);
  expect(load.badLines).toBe(3);
});

test("findOverride: last record wins, match is case-insensitive", () => {
  const records: OverrideRecord[] = [
    record({ headSha: SHA_1, approver: "alice" }),
    record({ headSha: SHA_MIXED, approver: "bob" }), // stored mixed-case
    record({ headSha: SHA_1, approver: "carol", reason: "second look" }),
  ];
  // Two records for SHA_1 → the last one wins.
  expect(findOverride(records, SHA_1)?.approver).toBe("carol");
  // Mixed-case record matched with a lowercase query (and vice versa).
  expect(findOverride(records, SHA_MIXED.toLowerCase())?.approver).toBe("bob");
  expect(findOverride(records, SHA_MIXED.toUpperCase())?.approver).toBe("bob");
  // No match → null.
  expect(findOverride(records, "cccccccccccccccccccccccccccccccccccccccc")).toBeNull();
  expect(findOverride([], SHA_1)).toBeNull();
});

test("isValidSha accepts 40 hex chars (either case), rejects everything else", () => {
  expect(isValidSha(SHA_1)).toBe(true);
  expect(isValidSha(SHA_1.toUpperCase())).toBe(true);
  expect(isValidSha(SHA_MIXED)).toBe(true);
  expect(isValidSha(SHA_1.slice(0, 39))).toBe(false); // one char short
  expect(isValidSha(`${SHA_1}a`)).toBe(false); // one char long
  expect(isValidSha("g".repeat(40))).toBe(false); // not hex
  expect(isValidSha("")).toBe(false);
  expect(isValidSha(`sha-${SHA_1}`)).toBe(false); // decorated
});