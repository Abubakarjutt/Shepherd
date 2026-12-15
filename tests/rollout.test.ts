/**
 * Durable rollout tests — append-only JSONL write/read roundtrip, strict read
 * semantics (a corrupted line fails the read), run-id validation, and
 * newest-first listing. Filesystem only: no subprocesses, no API calls.
 */

import { test, expect, afterAll } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Rollout,
  isValidRunId,
  latestRunId,
  listRunIds,
  readRollout,
  rolloutPath,
  runsDir,
} from "../src/sessions/rollout";
import type { SessionEvent } from "../src/types";

const baseDir = mkdtempSync(join(tmpdir(), "shepherd-rollout-"));
afterAll(() => rmSync(baseDir, { recursive: true, force: true }));

function freshDir(prefix: string): string {
  return mkdtempSync(join(baseDir, `${prefix}-`));
}

const RUN_A = "11111111-1111-4111-8111-111111111111";
const RUN_B = "22222222-2222-4222-8222-222222222222";

function started(runId: string): SessionEvent {
  return { type: "gate.started", runId, headSha: "a".repeat(40), at: "2026-01-01T00:00:00.000Z" };
}

function verdictEvent(runId: string): SessionEvent {
  return {
    type: "verdict",
    runId,
    verdict: "pass",
    at: "2026-01-01T00:00:01.000Z",
    document: {
      verdict: "pass",
      runId,
      headSha: "a".repeat(40),
      evidence: [],
      fixIterations: 0,
      createdAt: "2026-01-01T00:00:01.000Z",
    },
  };
}

test("append + strict read roundtrips events in order", () => {
  const dir = freshDir("roundtrip");
  const roll = new Rollout(dir, RUN_A);
  expect(roll.append(started(RUN_A))).toBe(true);
  expect(roll.append(verdictEvent(RUN_A))).toBe(true);
  // The nested .shepherd/runs directory is created on first append.
  expect(existsSync(runsDir(dir))).toBe(true);

  const read = readRollout(dir, RUN_A);
  if (!read.ok) throw new Error(read.error);
  expect(read.path).toBe(rolloutPath(dir, RUN_A));
  expect(read.events).toHaveLength(2);
  expect(read.events[0]?.type).toBe("gate.started");
  const last = read.events[read.events.length - 1];
  expect(last?.type).toBe("verdict");
});

test("corrupted line fails the strict read (append-only, never edited)", () => {
  const dir = freshDir("corrupt");
  const roll = new Rollout(dir, RUN_A);
  roll.append(started(RUN_A));
  roll.append(verdictEvent(RUN_A));

  // Tamper with the second line — the audit must catch it.
  const path = rolloutPath(dir, RUN_A);
  const lines = readFileSync(path, "utf8").split("\n");
  lines[1] = "{not json";
  writeFileSync(path, lines.join("\n"));

  const read = readRollout(dir, RUN_A);
  expect(read.ok).toBe(false);
  if (read.ok) return;
  expect(read.error).toContain("rollout line 2");
  expect(read.error).toContain("invalid JSON");
});

test("valid JSON that is not an event object fails the strict read", () => {
  const dir = freshDir("non-event");
  mkdirSync(runsDir(dir), { recursive: true });
  writeFileSync(rolloutPath(dir, RUN_A), `${JSON.stringify({ foo: 1 })}\n`);
  let read = readRollout(dir, RUN_A);
  expect(read.ok).toBe(false);
  if (read.ok) return;
  expect(read.error).toContain("not a JSON event object");

  writeFileSync(rolloutPath(dir, RUN_A), `${JSON.stringify([1, 2])}\n`);
  read = readRollout(dir, RUN_A);
  expect(read.ok).toBe(false);
});

test("invalid run ids are rejected before touching the filesystem", () => {
  expect(isValidRunId(RUN_A)).toBe(true);
  expect(isValidRunId(RUN_A.toUpperCase())).toBe(true); // the UUID regex is case-insensitive
  expect(isValidRunId("not-a-uuid")).toBe(false);
  expect(isValidRunId("11111111-1111-4111-8111")).toBe(false); // too short
  expect(isValidRunId("../../etc/passwd")).toBe(false); // never a path fragment
  expect(isValidRunId(`${RUN_A}.jsonl`)).toBe(false);

  const dir = freshDir("badid");
  const read = readRollout(dir, "not-a-uuid");
  expect(read.ok).toBe(false);
  if (read.ok) return;
  expect(read.error).toContain("invalid run id");
});

test("missing rollout → not-found error, not a crash", () => {
  const dir = freshDir("missing");
  const read = readRollout(dir, RUN_A);
  expect(read.ok).toBe(false);
  if (read.ok) return;
  expect(read.error).toContain("rollout not found");
});

test("listRunIds returns newest first; latestRunId picks it", () => {
  const dir = freshDir("listing");
  new Rollout(dir, RUN_A).append(started(RUN_A));
  new Rollout(dir, RUN_B).append(started(RUN_B));
  // Deterministic mtimes: A is older than B regardless of write order timing.
  const older = new Date(Date.now() - 10_000);
  utimesSync(rolloutPath(dir, RUN_A), older, older);
  utimesSync(rolloutPath(dir, RUN_B), new Date(), new Date());

  expect(listRunIds(dir)).toEqual([RUN_B, RUN_A]);
  expect(latestRunId(dir)).toBe(RUN_B);
});

test("listing ignores non-rollout files and empty directories", () => {
  const dir = freshDir("filtering");
  mkdirSync(runsDir(dir), { recursive: true });
  writeFileSync(join(runsDir(dir), "notes.txt"), "x");
  writeFileSync(join(runsDir(dir), "deadbeef.jsonl"), "x"); // not a UUID → filtered

  expect(listRunIds(dir)).toEqual([]);
  expect(latestRunId(dir)).toBeNull();
  // A directory with no runs dir at all is also empty, not an error.
  expect(listRunIds(freshDir("empty"))).toEqual([]);
  expect(latestRunId(freshDir("empty2"))).toBeNull();
});