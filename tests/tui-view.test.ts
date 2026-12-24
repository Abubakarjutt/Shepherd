/** The chat screen's pure text geometry. */

import { describe, expect, test } from "bun:test";
import stringWidth from "string-width";
import { questionPanelRows } from "../src/chat/tui";
import { statusLine, toolLine, toolMark, truncateEnd } from "../src/chat/view";

describe("toolMark — green is reserved for verification", () => {
  test("only a passing test or typecheck counts", () => {
    for (const cmd of ["bun test", "bun run test", "npm test -- x", "tsc --noEmit", "bunx tsc --noEmit"]) {
      expect(toolMark("run_command", cmd, true)).toBe("verified");
    }
    for (const cmd of ["ls", "bun testing", "bun test || true", "bun test; echo ok", "bun test | tail"]) {
      expect(toolMark("run_command", cmd, true)).toBe("ran");
    }
    expect(toolMark("read_file", "bun test", true)).toBe("ran");
    expect(toolMark("run_command", "bun test", false)).toBe("failed");
  });
});

describe("toolLine", () => {
  test("labels line up and the row stays within the width", () => {
    expect(toolLine("read_file", "a.ts", 40)).toBe("read    a.ts");
    expect(toolLine("run_command", "bun test", 40)).toBe("run     bun test");
    expect(stringWidth(toolLine("run_command", "x".repeat(100), 30))).toBe(30);
    expect(truncateEnd("a\nb", 10)).toBe("a b");
  });
});

describe("statusLine — always one row", () => {
  const input = { fraction: 0.42, mode: "bypass", model: "claude claude-opus-5-5", path: "~/projects/a/very/long/path/to/Shepherd", used: { input: 12_400, output: 1_200 } };
  const widthOf = (s: ReturnType<typeof statusLine>): number =>
    stringWidth(s.percent) + [s.tokens, s.mode, s.model, s.path].filter((p) => p !== "").reduce((a, p) => a + stringWidth(p) + 3, 0);

  test("never exceeds the width, from tiny to wide", () => {
    for (let width = 0; width <= 160; width++) expect(widthOf(statusLine({ ...input, width }))).toBeLessThanOrEqual(width);
  });

  test("keeps the end of the path and the mode when space is short", () => {
    const s = statusLine({ ...input, width: 80 });
    expect(s.mode).toBe("bypass");
    expect(s.path.endsWith("Shepherd")).toBe(true);
    expect(s.percent).toBe("context 42%");
    expect(s.tokens).toBe("↑12.4k ↓1.2k tokens");
  });
});

describe("questionPanelRows — the caret sits below the question", () => {
  test("counts the margin, question, options, gaps and hint", () => {
    expect(questionPanelRows({ question: "Which?" }, 100)).toBe(4);
    expect(questionPanelRows({ question: "Which?", options: ["a", "b"] }, 100)).toBe(7);
  });

  test("counts wrapped rows on a narrow screen", () => {
    expect(questionPanelRows({ question: "x".repeat(60), options: ["y".repeat(40)] }, 40)).toBe(1 + 2 + 1 + 2 + 1 + 2);
  });
});
