/** The chat screen's pure text geometry. */

import { describe, expect, test } from "bun:test";
import stringWidth from "string-width";
import { questionPanelRows } from "../src/chat/tui";
import { renderMarkdown } from "../src/chat/markdown";
import { FOOTER_HINT, footer, isQuiet, quietSummary, toolLine, toolMark, truncateEnd } from "../src/chat/view";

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
  test("names the tool and keeps the row within the width", () => {
    expect(toolLine("read_file", "a.ts", 40)).toBe("Read(a.ts)");
    expect(toolLine("run_command", "bun test", 40)).toBe("Bash(bun test)");
    expect(toolLine("jobs", "", 40)).toBe("jobs");
    expect(stringWidth(toolLine("run_command", "x".repeat(100), 30))).toBe(30);
    expect(truncateEnd("a\nb", 10)).toBe("a b");
  });
});

describe("quiet calls — look-only tools share a row", () => {
  test("only successful reads, searches and listings are folded", () => {
    expect(isQuiet("read_file", true)).toBe(true);
    expect(isQuiet("read_file", false)).toBe(false);
    expect(isQuiet("run_command", true)).toBe(false);
    expect(isQuiet("edit_file", true)).toBe(false);
  });

  test("counts what the run did", () => {
    expect(quietSummary(["read_file", "grep", "read_file", "glob"])).toBe("2 files read, 1 search, 1 listing");
    expect(quietSummary(["grep", "grep"])).toBe("2 searches");
  });
});

describe("footer — always one row", () => {
  const input = { fraction: 0.2, warnAt: 0.6, mode: "default", model: "claude-opus-5-5" };

  test("never exceeds the width, in any mode", () => {
    for (const mode of ["default", "edits", "plan", "bypass"]) {
      for (let width = 0; width <= 120; width++) {
        const f = footer({ ...input, mode, width, fraction: 0.9 });
        expect(stringWidth(f.left) + (f.right === "" ? 0 : stringWidth(f.right) + 3)).toBeLessThanOrEqual(width);
      }
    }
  });

  test("shows the hint by default and the mode when one is on", () => {
    expect(footer({ ...input, width: 100 }).left).toBe(FOOTER_HINT);
    expect(footer({ ...input, mode: "bypass", width: 100 }).left).toBe("⏵⏵ bypass permissions on (shift+tab to cycle)");
    expect(footer({ ...input, mode: "bypass", width: 30 }).left).toBe("⏵⏵ bypass permissions on");
  });

  test("context use appears only once it matters", () => {
    expect(footer({ ...input, width: 100 }).right).toBe("claude-opus-5-5");
    expect(footer({ ...input, width: 100, fraction: 0.72 }).right).toBe("context 72% · claude-opus-5-5");
  });
});

describe("renderMarkdown — a reply without its punctuation", () => {
  const plain = (text: string): string => renderMarkdown(text).replace(/\u001b\[\d+m/g, "");

  test("drops heading, bold, code and fence markers", () => {
    expect(plain("## Changes\n**a** and `b`\n* item\n```ts\nconst x = `y`;\n```")).toBe("Changes\na and b\n- item\n  const x = `y`;");
  });

  test("leaves code contents and lone asterisks alone", () => {
    expect(plain("`**kwargs` and 2 ** 8")).toBe("**kwargs and 2 ** 8");
  });
});

describe("questionPanelRows — the caret sits below the question", () => {
  test("counts the margin, question, options, gaps and hint", () => {
    expect(questionPanelRows({ question: "Which?" }, 100)).toBe(6);
    expect(questionPanelRows({ question: "Which?", options: ["a", "b"] }, 100)).toBe(9);
  });

  test("counts wrapped rows on a narrow screen", () => {
    expect(questionPanelRows({ question: "x".repeat(60), options: ["y".repeat(40)] }, 40)).toBe(3 + 2 + 1 + 2 + 1 + 2);
  });
});
