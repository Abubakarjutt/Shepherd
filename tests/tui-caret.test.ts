/**
 * Caret-position math for the TUI input line — pure geometry, no rendering.
 * Expected values come from wrap-ansi's real behavior at cols=80, where the
 * value wraps at maxWidth = 80 - 2 - width("❯ ") = 76.
 */
import { describe, expect, test } from "bun:test";
import stringWidth from "string-width";
import { caretPosition } from "../src/chat/tui";

const PW = stringWidth("❯ "); // the prompt — width 2

describe("caretPosition", () => {
  test("empty input sits just past the prompt", () => {
    expect(caretPosition("", 80, 0)).toEqual({ x: 1 + PW, y: 2 });
  });

  test("short input tracks the end of the text", () => {
    expect(caretPosition("hello", 80, 0)).toEqual({ x: 1 + PW + 5, y: 2 });
  });

  test("input that exactly fills the width stays on one line", () => {
    expect(caretPosition("a".repeat(76), 80, 0)).toEqual({ x: 1 + PW + 76, y: 2 });
  });

  test("one character over wraps — caret lands on the second line", () => {
    expect(caretPosition("a".repeat(77), 80, 0)).toEqual({ x: 1 + PW + 1, y: 3 });
  });

  test("long word is hard-split; caret follows the last fragment", () => {
    expect(caretPosition("a".repeat(150), 80, 0)).toEqual({ x: 1 + PW + 74, y: 3 });
  });

  test("word wrap breaks at spaces", () => {
    expect(caretPosition(`aaa ${"b".repeat(76)}`, 80, 0)).toEqual({ x: 1 + PW + 76, y: 3 });
  });

  test("trailing space wraps to a new row the caret then sits on", () => {
    expect(caretPosition(`${"a".repeat(76)} `, 80, 0)).toEqual({ x: 1 + PW + 1, y: 3 });
  });

  test("wide characters (emoji, CJK) measure two columns each", () => {
    expect(caretPosition("🎉".repeat(40), 80, 0)).toEqual({ x: 1 + PW + 4, y: 3 });
    expect(caretPosition("你".repeat(40), 80, 0)).toEqual({ x: 1 + PW + 4, y: 3 });
  });

  test("slash hints push the input line down", () => {
    expect(caretPosition("/mo", 80, 3)).toEqual({ x: 1 + PW + 3, y: 5 });
  });

  test("narrow terminals stay consistent (maxWidth clamps to 1)", () => {
    // "hello" hard-splits to five one-column rows — Box width clamps the same way.
    expect(caretPosition("hello", 5, 0)).toEqual({ x: 1 + PW + 1, y: 6 });
  });
});