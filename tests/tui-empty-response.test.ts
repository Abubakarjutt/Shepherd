/**
 * turn-end-events TUI helpers — emptyResponseNotice is pure: the notice fires
 * ONLY for a completed turn whose reply text is empty (the case that otherwise
 * renders nothing and looks like a hang). Every non-completed status renders
 * the `turn ended (<status>)` line instead, so it never needs the notice.
 */
import { test, expect } from "bun:test";
import { EMPTY_RESPONSE_NOTICE, emptyResponseNotice } from "../src/chat/tui";
import type { TurnStatus } from "../src/loop/step";

test("completed + empty reply → the empty-response notice", () => {
  expect(emptyResponseNotice("completed", "")).toBe(EMPTY_RESPONSE_NOTICE);
  expect(EMPTY_RESPONSE_NOTICE).toContain("empty response");
});

test("completed + non-empty reply → no notice (the assistant item renders)", () => {
  expect(emptyResponseNotice("completed", "done")).toBeUndefined();
});

test("every non-completed status → no notice (the turn-ended line covers them)", () => {
  const others: TurnStatus[] = [
    "refused",
    "guard-stop",
    "provider-error",
    "retries-exhausted",
    "interrupted",
    "plan-approved",
  ];
  for (const status of others) {
    expect(emptyResponseNotice(status, "")).toBeUndefined();
    expect(emptyResponseNotice(status, "text")).toBeUndefined();
  }
});