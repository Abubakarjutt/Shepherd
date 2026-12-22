/**
 * C1 mid-turn control TUI helpers — pure geometry/capping, no rendering.
 * Expected values share wrap-ansi's real behavior: inside the paddingX=1
 * busy Box the inner width is cols - 2, the same model caretPosition uses
 * for the input line (see tests/tui-caret.test.ts for the idle geometry).
 */
import { describe, expect, test } from "bun:test";
import { THINKING_MAX_LINES, tailLines, busyBlockLines, caretPosition } from "../src/chat/tui";

describe("tailLines — thinking display cap", () => {
  test("caps a thinking flood to the last THINKING_MAX_LINES lines", () => {
    const text = Array.from({ length: 25 }, (_, i) => `line ${i}`).join("\n");
    const tail = Array.from({ length: THINKING_MAX_LINES }, (_, i) => `line ${15 + i}`).join("\n");
    expect(tailLines(text, THINKING_MAX_LINES)).toBe(tail);
  });

  test("text shorter than the cap passes through unchanged", () => {
    expect(tailLines("one\ntwo", 10)).toBe("one\ntwo");
    expect(tailLines("single", 10)).toBe("single");
  });

  test("non-positive max yields the empty string", () => {
    expect(tailLines("anything", 0)).toBe("");
    expect(tailLines("anything", -3)).toBe("");
  });

  test("empty text yields the empty string", () => {
    expect(tailLines("", 10)).toBe("");
  });
});

describe("busyBlockLines — terminal-row height of the busy block", () => {
  test("empty parts add no rows", () => {
    expect(busyBlockLines([], 80)).toBe(0);
    expect(busyBlockLines(["", "", ""], 80)).toBe(0);
  });

  test("a single short line is one row", () => {
    expect(busyBlockLines(["⠋ working… 3s"], 80)).toBe(1);
  });

  test("long parts wrap at the inner width (cols - 2), hard-split like ink", () => {
    expect(busyBlockLines(["a".repeat(78)], 80)).toBe(1); // exactly fills the inner width
    expect(busyBlockLines(["a".repeat(79)], 80)).toBe(2); // one char over wraps
  });

  test("heights sum across parts — thinking (2 rows) + stream + status + indicator", () => {
    expect(busyBlockLines(["think\nmore", "stream line", "⠋ working… 3s", "⟳ 1 message(s) queued — joins the running turn"], 80)).toBe(5);
  });

  test("multi-line parts count every row", () => {
    expect(busyBlockLines(["a\nb\nc"], 80)).toBe(3);
  });

  test("narrow terminals clamp the inner width to 1", () => {
    expect(busyBlockLines(["abc"], 3)).toBe(3); // innerWidth = max(1, 3 - 2) = 1
    expect(busyBlockLines(["abc"], 2)).toBe(3);
  });
});

describe("caretPosition with aboveCount — the caret tracks the input line while busy", () => {
  const PW = 2; // stringWidth("❯ ")

  test("the default aboveCount preserves the idle geometry exactly", () => {
    expect(caretPosition("", 80, 0)).toEqual(caretPosition("", 80, 0, 2));
    expect(caretPosition("hello", 80, 3)).toEqual({ x: 1 + PW + 5, y: 2 + 3 + 0 });
    expect(caretPosition("a".repeat(77), 80, 0)).toEqual({ x: 1 + PW + 1, y: 3 });
  });

  test("the busy block height pushes the caret down by exactly its row count", () => {
    const busyRows = busyBlockLines(["thinking line\nmore thinking", "stream output", "⠋ working… 2s", "⟳ 1 message(s) queued — joins the running turn"], 80);
    expect(busyRows).toBe(5);
    const idle = caretPosition("", 80, 0);
    const busy = caretPosition("", 80, 0, 2 + busyRows);
    expect(busy.y).toBe(idle.y + busyRows);
    expect(busy.x).toBe(idle.x); // the input line's columns don't move
  });

  test("wrapping input under a busy block lands on the last wrapped row", () => {
    const busy = caretPosition("a".repeat(77), 80, 0, 10);
    expect(busy).toEqual({ x: 1 + PW + 1, y: 11 }); // busy rows(10) + value lines(2) - 1
  });

  test("hints and aboveCount compose", () => {
    expect(caretPosition("/mo", 80, 3, 10)).toEqual({ x: 1 + PW + 3, y: 10 + 3 + 0 });
  });
});