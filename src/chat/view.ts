/**
 * The chat screen's text geometry — pure helpers, no rendering and no color.
 *
 * Design: colour reports state and nothing else (green = a verification command
 * passed, amber = a person is needed, red = failed), so these helpers carry
 * meaning in words and glyphs that survive NO_COLOR.
 */

import stringWidth from "string-width";

/** Display names for the built-in tools; other tools keep their own name. */
const TOOL_LABELS: Readonly<Record<string, string>> = {
  read_file: "Read",
  write_file: "Write",
  edit_file: "Update",
  run_command: "Bash",
  web_fetch: "Fetch",
  exit_plan_mode: "Plan",
  grep: "Search",
  glob: "List",
  todo: "Todos",
};

/** Look-only tools: successive successful calls share one row. */
const QUIET: Readonly<Record<string, string>> = { read_file: "read", grep: "search", glob: "list" };

export function isQuiet(tool: string, ok: boolean): boolean {
  return ok && QUIET[tool] !== undefined;
}

/** `Read 3 files, 1 search` — what a run of look-only calls did. */
export function quietSummary(calls: readonly string[]): string {
  const count = (kind: string): number => calls.filter((c) => QUIET[c] === kind).length;
  const part = (n: number, one: string, many: string): string => (n === 0 ? "" : `${String(n)} ${n === 1 ? one : many}`);
  const reads = count("read");
  const parts = [
    part(reads, "file read", "files read"),
    part(count("search"), "search", "searches"),
    part(count("list"), "listing", "listings"),
  ].filter((p) => p !== "");
  return parts.join(", ");
}

/** A test or typecheck run: the only tool results that count as verification. */
const VERIFICATION = /^(?:(?:bun|npm|yarn|pnpm)(?: run)? (?:test|typecheck)|(?:bunx |npx )?tsc)(?: |$)/;

export type ToolMark = "verified" | "ran" | "failed";

/** A command with shell control can exit 0 after its test failed, so it verifies nothing. */
export function toolMark(tool: string, detail: string, ok: boolean, exit?: string, check = false): ToolMark {
  if (!ok) return "failed";
  const verifies = check || (tool === "run_command" && VERIFICATION.test(detail) && !/[;&|\n]/.test(detail));
  if (!verifies) return "ran";
  return exit === undefined ? "verified" : "failed";
}

/** A tool row's text; a check Shepherd ran itself says so. */
export function rowLine(tool: string, detail: string, width: number, check = false): string {
  const by = check ? "Shepherd check: " : "";
  return `${by}${toolLine(tool, detail, width - by.length)}`;
}

/** Shape carries the verdict too, so it survives NO_COLOR. */
export const MARK_GLYPHS: Record<ToolMark, string> = { verified: "✓", ran: "⏺", failed: "✗" };

/** `Name(detail)` on one row. */
export function toolLine(tool: string, detail: string, width: number): string {
  const label = TOOL_LABELS[tool] ?? tool;
  if (detail === "") return truncateEnd(label, width);
  const room = width - stringWidth(label) - 2;
  return room > 0 ? `${label}(${truncateEnd(detail, room)})` : truncateEnd(label, width);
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

export interface Footer {
  left: string;
  right: string;
}

/** What the footer says on the left when the mode is the default one. */
export const FOOTER_HINT = "/help for commands";

const MODE_LABELS: Readonly<Record<string, string>> = {
  edits: "⏵⏵ accept edits on",
  plan: "⏸ plan mode on",
  auto: "⏵⏵ auto mode on",
  bypass: "⏵⏵ bypass permissions on",
};

/**
 * The line under the input, fitted to ONE row at any width: the mode (or the
 * hint) on the left; on the right the model, and context use once it matters.
 */
export function footer(input: { width: number; fraction: number; warnAt: number; mode: string; model: string }): Footer {
  const label = MODE_LABELS[input.mode];
  const full = label === undefined ? FOOTER_HINT : `${label} (shift+tab to cycle)`;
  const left = truncateEnd(stringWidth(full) <= input.width ? full : (label ?? full), input.width);
  const context = input.fraction >= input.warnAt ? `context ${String(Math.round(input.fraction * 100))}%` : "";
  const room = input.width - stringWidth(left) - 3;
  const right = [context, input.model].filter((p) => p !== "").join(" · ");
  return { left, right: room > 8 ? truncateEnd(right, room) : "" };
}
