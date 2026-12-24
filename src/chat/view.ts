/**
 * The chat screen's text geometry — pure helpers, no rendering and no color.
 *
 * Design: colour reports state and nothing else (green = a verification command
 * passed, amber = a person is needed, red = failed), so these helpers carry
 * meaning in words and glyphs that survive NO_COLOR.
 */

import stringWidth from "string-width";
import { formatTokenCount } from "./cost";

/** Short column labels for the built-in tools; other tools keep their own name. */
const TOOL_LABELS: Readonly<Record<string, string>> = {
  read_file: "read",
  write_file: "write",
  edit_file: "edit",
  run_command: "run",
  web_fetch: "fetch",
  exit_plan_mode: "plan",
};

const LABEL_WIDTH = 7;

/** A test or typecheck run: the only tool results that count as verification. */
const VERIFICATION = /^(?:(?:bun|npm|yarn|pnpm)(?: run)? (?:test|typecheck)|(?:bunx |npx )?tsc)(?: |$)/;

export type ToolMark = "verified" | "ran" | "failed";

/** A command with shell control can exit 0 after its test failed, so it verifies nothing. */
export function toolMark(tool: string, detail: string, ok: boolean): ToolMark {
  if (!ok) return "failed";
  return tool === "run_command" && VERIFICATION.test(detail) && !/[;&|\n]/.test(detail) ? "verified" : "ran";
}

export const MARK_GLYPHS: Record<ToolMark, string> = { verified: "✓", ran: "·", failed: "✗" };

/** `label   detail`, the label padded so details line up down the log. */
export function toolLine(tool: string, detail: string, width: number): string {
  const label = TOOL_LABELS[tool] ?? tool;
  return truncateEnd(`${label.padEnd(LABEL_WIDTH)} ${detail}`.trimEnd(), width);
}

/** One line, cut to `width` terminal columns with an ellipsis. */
export function truncateEnd(text: string, width: number): string {
  const line = text.replace(/[\r\n\t]+/g, " ");
  if (stringWidth(line) <= width) return line;
  let out = "";
  for (const ch of line) {
    if (stringWidth(out + ch) > width - 1) break;
    out += ch;
  }
  return width > 0 ? `${out}…` : "";
}

/** Keeps the END of a path — the folder you are in matters more than its root. */
function truncateStart(text: string, width: number): string {
  if (stringWidth(text) <= width) return text;
  const chars = [...text];
  let out = "";
  while (chars.length > 0) {
    const next = `${chars[chars.length - 1] ?? ""}${out}`;
    if (stringWidth(next) > width - 1) break;
    out = next;
    chars.pop();
  }
  return `…${out}`;
}

export interface StatusLine {
  percent: string;
  tokens: string;
  mode: string;
  model: string;
  path: string;
}

const GAP = 3;

/**
 * The status line under the input, fitted to ONE row at any width: context use
 * and mode are kept, then the token totals, the model, and the path gets what
 * is left.
 */
export function statusLine(input: {
  width: number;
  fraction: number;
  mode: string;
  model: string;
  path: string;
  /** Session totals: everything sent to the model, and everything it wrote. */
  used: { input: number; output: number };
}): StatusLine {
  let room = input.width;
  const take = (text: string, gap = GAP): string => {
    const fitted = room > gap ? truncateEnd(text, room - gap) : "";
    if (fitted !== "") room -= stringWidth(fitted) + gap;
    return fitted;
  };
  const percent = take(`context ${String(Math.round(input.fraction * 100))}%`, 0);
  const mode = input.mode === "" ? "" : take(input.mode);
  const tokens = take(`↑${formatTokenCount(input.used.input)} ↓${formatTokenCount(input.used.output)} tokens`);
  const model = take(input.model);
  const path = room > GAP + 8 ? truncateStart(input.path, room - GAP) : "";
  return { percent, tokens, mode, model, path };
}
