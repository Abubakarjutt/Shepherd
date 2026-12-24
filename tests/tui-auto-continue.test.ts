/**
 * chat-auto-continue — decideContinuation is pure: no session, no provider,
 * zero live API. The settle decision mirrors the task runner's continuation:
 * completed/guard-stop with incomplete items continues carrying the checklist
 * verbatim; anything else is idle; an unchanged checklist for stallLimit turns
 * pauses with exactly one announce.
 */
import { test, expect } from "bun:test";
import { decideContinuation } from "../src/chat/tui";
import type { TodoItem } from "../src/chat/todo";
import type { TurnStatus } from "../src/loop/step";

const item = (content: string, status: TodoItem["status"] = "pending"): TodoItem => ({ content, status });

test("idle on a null status — a turn that never ran cannot continue", () => {
  const d = decideContinuation([item("write the parser")], null, 0, null, 3);
  expect(d.action).toBe("idle");
  expect(d.stalls).toBe(0);
  expect(d.key).toBeNull();
  expect(d.prompt).toBeUndefined();
});

test("idle preserves the stall/key memory across non-continuable statuses", () => {
  const others: TurnStatus[] = ["interrupted", "provider-error", "refused", "retries-exhausted", "plan-approved"];
  for (const status of others) {
    const d = decideContinuation([item("write the parser")], status, 2, "prev-key", 3);
    expect(d.action).toBe("idle");
    expect(d.stalls).toBe(2);
    expect(d.key).toBe("prev-key");
  }
});

test("idle on an empty incomplete list — all completed or no checklist", () => {
  const done = decideContinuation([item("write the parser", "completed")], "completed", 1, "old-key", 3);
  expect(done.action).toBe("idle");
  expect(done.stalls).toBe(1);
  expect(done.key).toBe("old-key");
  const none = decideContinuation([], "guard-stop", 0, null, 3);
  expect(none.action).toBe("idle");
});

test("continue on completed + incomplete — fresh key, zero stalls, remaining count", () => {
  const todos = [item("write the parser", "completed"), item("wire the CLI"), item("add tests")];
  const d = decideContinuation(todos, "completed", 0, null, 3);
  expect(d.action).toBe("continue");
  expect(d.stalls).toBe(0);
  expect(d.remaining).toBe(2);
  expect(d.key).not.toBeNull();
  expect(d.announce).toBeUndefined();
});

test("continue on guard-stop + incomplete", () => {
  const d = decideContinuation([item("wire the CLI", "in_progress")], "guard-stop", 0, null, 3);
  expect(d.action).toBe("continue");
  expect(d.remaining).toBe(1);
});

test("the continuation prompt carries the incomplete checklist verbatim", () => {
  const todos = [item("write the parser", "completed"), item("wire the CLI", "in_progress"), item("add tests")];
  const d = decideContinuation(todos, "completed", 0, null, 3);
  expect(d.prompt).toContain("- [in_progress] wire the CLI");
  expect(d.prompt).toContain("- [pending] add tests");
  // completed items never ride the continuation prompt
  expect(d.prompt).not.toContain("write the parser");
  expect(d.prompt).toContain("Act on them this turn");
});

test("stall counting — an unchanged key increments, a changed key resets", () => {
  const todos = [item("wire the CLI"), item("add tests")];
  const first = decideContinuation(todos, "completed", 0, null, 5);
  expect(first.stalls).toBe(0);
  const second = decideContinuation(todos, "completed", first.stalls, first.key, 5);
  expect(second.stalls).toBe(1);
  const third = decideContinuation(todos, "completed", second.stalls, second.key, 5);
  expect(third.stalls).toBe(2);
  // re-planning (different item) changes the fingerprint → the episode resets
  const replanned = decideContinuation([item("rewrite in Rust")], "completed", third.stalls, third.key, 5);
  expect(replanned.stalls).toBe(0);
  expect(replanned.key).not.toBe(third.key);
  // a status change inside the incomplete list also changes the fingerprint
  const progressed = decideContinuation([item("wire the CLI", "in_progress"), item("add tests")], "completed", replanned.stalls, replanned.key, 5);
  expect(progressed.stalls).toBe(0);
});

test("paused at the stall limit with announce exactly once — beyond the limit stays quiet", () => {
  const todos = [item("wire the CLI")];
  const d1 = decideContinuation(todos, "completed", 0, null, 2);
  expect(d1.action).toBe("continue");
  const d2 = decideContinuation(todos, "completed", d1.stalls, d1.key, 2);
  expect(d2.action).toBe("continue");
  const d3 = decideContinuation(todos, "completed", d2.stalls, d2.key, 2);
  expect(d3.action).toBe("paused");
  expect(d3.announce).toBe(true);
  expect(d3.stalls).toBe(2);
  // circling past the limit: still paused, but the note never repeats
  const d4 = decideContinuation(todos, "completed", d3.stalls, d3.key, 2);
  expect(d4.action).toBe("paused");
  expect(d4.announce).toBeUndefined();
  const d5 = decideContinuation(todos, "completed", d4.stalls, d4.key, 2);
  expect(d5.action).toBe("paused");
  expect(d5.announce).toBeUndefined();
  // a changed checklist resets the episode — continuation resumes
  const changed = decideContinuation([item("wire the CLI"), item("add tests")], "completed", d5.stalls, d5.key, 2);
  expect(changed.action).toBe("continue");
  expect(changed.stalls).toBe(0);
});