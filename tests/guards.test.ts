/**
 * Loop-guard tests — repeat-window stuck detection, token budget (input +
 * cache-creation + output; cache-read excluded), wall clock, and fingerprinting.
 */

import { test, expect } from "bun:test";
import { LoopGuards, toolCallFingerprint } from "../src/loop/guards";
import { mockUsage } from "./mockProvider";
import type { FixLoopConfig } from "../src/types";

const base: FixLoopConfig = { enabled: true, maxIterations: 1, loopWindow: 10, loopMaxRepeats: 5 };

test("repeat window stops a circling agent", () => {
  const guards = new LoopGuards({ ...base, loopMaxRepeats: 3 });
  expect(guards.noteToolCall("read_file:a").ok).toBe(true);
  expect(guards.noteToolCall("read_file:a").ok).toBe(true);
  const third = guards.noteToolCall("read_file:a");
  expect(third.ok).toBe(false);
  expect(third.reason).toBe("tool call repeated 3 times within the last 10 calls — stopping fix loop (agent is stuck)");
  // A distinct call still passes.
  expect(guards.noteToolCall("read_file:b").ok).toBe(true);
});

test("window trimming keeps alternating calls below the repeat cap", () => {
  const guards = new LoopGuards({ ...base, loopWindow: 2, loopMaxRepeats: 3 });
  for (let i = 0; i < 10; i++) {
    const check = guards.noteToolCall(i % 2 === 0 ? "read_file:a" : "read_file:b");
    expect(check.ok).toBe(true);
  }
});

test("token budget: exactly-at-budget passes, one token over fails", () => {
  const guards = new LoopGuards({ ...base, tokenBudget: 1000 });
  expect(guards.noteUsage({ input_tokens: 1000, output_tokens: 0 }).ok).toBe(true);
  expect(guards.tokensSoFar()).toBe(1000);
  const over = guards.noteUsage({ input_tokens: 0, output_tokens: 1 });
  expect(over.ok).toBe(false);
  expect(over.reason).toBe("token budget exceeded (1001 > 1000) — stopping fix loop");
});

test("cache-creation counts; cache-read is excluded", () => {
  const guards = new LoopGuards(base);
  guards.noteUsage({ input_tokens: 400, output_tokens: 100, cache_creation_input_tokens: 50 });
  expect(guards.tokensSoFar()).toBe(550);
  // A full BetaUsage with heavy cache reads only counts input + output + cache-creation.
  const g2 = new LoopGuards(base);
  g2.noteUsage(mockUsage({ input_tokens: 500, output_tokens: 0, cache_read_input_tokens: 10_000 }));
  expect(g2.tokensSoFar()).toBe(500);
});

test("wall clock fires only past the limit", () => {
  const expired = new LoopGuards({ ...base, wallClockTimeoutMs: 1000 }, Date.now() - 2000);
  const check = expired.checkWallClock();
  expect(check.ok).toBe(false);
  expect(check.reason).toBe("wall-clock timeout (1000ms) — stopping fix loop");

  const fresh = new LoopGuards({ ...base, wallClockTimeoutMs: 1000 });
  expect(fresh.checkWallClock().ok).toBe(true);

  const unlimited = new LoopGuards(base);
  expect(unlimited.checkWallClock().ok).toBe(true);
});

test("tokensSoFar accumulates across steps", () => {
  const guards = new LoopGuards(base);
  guards.noteUsage({ input_tokens: 100, output_tokens: 50 });
  guards.noteUsage({ input_tokens: 200, output_tokens: 25 });
  expect(guards.tokensSoFar()).toBe(375);
});

test("toolCallFingerprint: stable, input-sensitive, and total on circular input", () => {
  expect(toolCallFingerprint("read_file", { path: "a.ts" })).toBe(toolCallFingerprint("read_file", { path: "a.ts" }));
  expect(toolCallFingerprint("read_file", { path: "a.ts" })).not.toBe(toolCallFingerprint("read_file", { path: "b.ts" }));
  expect(toolCallFingerprint("read_file", { path: "a.ts" })).not.toBe(toolCallFingerprint("write_file", { path: "a.ts" }));
  const circular: Record<string, unknown> = {};
  circular["self"] = circular;
  expect(toolCallFingerprint("run_command", circular)).toBe("run_command:[object Object]");
});