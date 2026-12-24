/**
 * C2 todo-visibility TUI helpers — pure panel geometry, no rendering.
 * The panel renders inside a paddingX=1 Box, so the inner width is
 * cols - 2 (clamped to 1) — the same wrap model busyBlockLines and
 * caretPosition use (see tests/tui-midturn.test.ts). Every row must fit
 * exactly one terminal line so the panel height is structurally computable.
 */
import { describe, expect, test } from "bun:test";
import stringWidth from "string-width";
import { TODO_MARKERS, todoPanelRows, todoPanelHeader, todoPanelLines } from "../src/chat/tui";
import type { TodoItem } from "../src/chat/todo";

function item(content: string, status: TodoItem["status"]): TodoItem {
  return { content, status };
}

describe("TODO_MARKERS — status glyphs", () => {
  test("each status maps to its marker", () => {
    expect(TODO_MARKERS.completed).toBe("☒");
    expect(TODO_MARKERS.in_progress).toBe("◼");
    expect(TODO_MARKERS.pending).toBe("☐");
  });

  test("every marker is one terminal column wide", () => {
    for (const marker of Object.values(TODO_MARKERS)) {
      expect(stringWidth(marker)).toBe(1);
    }
  });
});

describe("todoPanelHeader — done counter", () => {
  const list = [item("a", "completed"), item("b", "in_progress"), item("c", "pending")];

  test("counts completed over total", () => {
    expect(todoPanelHeader(list, 80)).toBe("todos (1/3 done)");
    expect(todoPanelHeader([item("a", "completed"), item("b", "completed"), item("c", "completed")], 80)).toBe("todos (3/3 done)");
    expect(todoPanelHeader([], 80)).toBe("todos (0/0 done)");
  });

  test("truncates width-aware at narrow cols, ellipsis included", () => {
    const header = todoPanelHeader(list, 12); // inner width 10
    expect(stringWidth(header)).toBeLessThanOrEqual(10);
    expect(header.endsWith("…")).toBe(true);
  });

  test("pathological widths still fit one line", () => {
    for (const cols of [1, 2, 3]) {
      expect(stringWidth(todoPanelHeader(list, cols))).toBeLessThanOrEqual(Math.max(1, cols - 2));
    }
  });
});

describe("todoPanelRows — one-line checklist rows", () => {
  const list = [item("read the spec", "completed"), item("implement panel", "in_progress"), item("write tests", "pending")];

  test("preserves order, marker, and status", () => {
    const rows = todoPanelRows(list, 80);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toEqual({ marker: "☒", content: "read the spec", status: "completed" });
    expect(rows[1]).toEqual({ marker: "◼", content: "implement panel", status: "in_progress" });
    expect(rows[2]).toEqual({ marker: "☐", content: "write tests", status: "pending" });
  });

  test("empty list yields no rows", () => {
    expect(todoPanelRows([], 80)).toEqual([]);
  });

  test("every row fits exactly one terminal line at any width", () => {
    const wide = [item("x".repeat(300), "pending"), item("🎉".repeat(40), "in_progress"), item("ok", "completed")];
    for (const cols of [1, 2, 3, 5, 8, 20, 80, 200]) {
      const innerWidth = Math.max(1, cols - 2);
      for (const row of todoPanelRows(wide, cols)) {
        const rowWidth = stringWidth(row.marker) + (row.content !== "" ? 1 + stringWidth(row.content) : 0);
        expect(rowWidth).toBeLessThanOrEqual(innerWidth);
      }
    }
  });

  test("content budget reserves the marker and its separating space", () => {
    // cols 20 → inner 18; marker (1) + space (1) → content budget 16.
    const rows = todoPanelRows([item("y".repeat(30), "pending")], 20);
    expect(stringWidth(rows[0]!.content)).toBe(16);
    expect(rows[0]!.content.endsWith("…")).toBe(true);
  });

  test("budget exhausted at pathological widths → marker-only rows", () => {
    for (const cols of [1, 2, 3]) {
      const rows = todoPanelRows(list, cols);
      for (const row of rows) {
        expect(row.content).toBe("");
      }
    }
  });

  test("wide characters truncate by visual width, not char count", () => {
    // 🎉 is 2 columns; budget 5 → two emoji + ellipsis = width 5, never 3 emoji.
    const rows = todoPanelRows([item("🎉🎉🎉🎉", "pending")], 8); // inner 6, budget 4
    expect(rows[0]!.content).toBe("🎉…");
    expect(stringWidth(rows[0]!.content)).toBeLessThanOrEqual(4);
  });

  test("content exactly at budget passes through without an ellipsis", () => {
    const rows = todoPanelRows([item("z".repeat(16), "pending")], 20);
    expect(rows[0]!.content).toBe("z".repeat(16));
    expect(rows[0]!.content.endsWith("…")).toBe(false);
  });

  test("whitespace is flattened so rows stay single-line", () => {
    const rows = todoPanelRows([item("fix  the\n  bug", "pending")], 80);
    expect(rows[0]!.content).toBe("fix the bug");
  });
});

describe("todoPanelLines — structural panel height", () => {
  test("empty list adds no rows", () => {
    expect(todoPanelLines([])).toBe(0);
  });

  test("header + one row per item", () => {
    expect(todoPanelLines([item("a", "pending")])).toBe(2);
    expect(todoPanelLines(Array.from({ length: 5 }, (_, i) => item(`t${i}`, "pending" as const)))).toBe(6);
  });
});