/**
 * Command-gate policy shared by config validation and the pipeline runtime
 * guard (A7). Both consumers import from here; this module is a leaf (type-only
 * import), so no cycle is possible.
 */
import type { AdvancedTestKind } from "../types";

/** The advanced-testing kinds a config must declare (design §4: fuzz/property/mutation). */
export const ADVANCED_TEST_KINDS: readonly AdvancedTestKind[] = ["fuzz", "property", "mutation"];

/** Commands that verify nothing on their own — a gate configured with one is theater. */
const TRIVIAL_COMMANDS = new Set(["echo", "printf", "true", ":"]);

/** Shell operators that make a command more than its first token. */
const SHELL_OPERATORS = /[|&;<>$`]/;

/**
 * True when a command is a bare no-op: its first token is one of echo/printf/
 * true/: AND nothing else in the string carries shell structure (pipes, chains,
 * redirections, expansions). Deliberately conservative — `true && bun test`
 * runs real work and is NOT rejected; a false accept only lets a quirky real
 * command through, while a false reject would break valid configs.
 */
export function isTrivialCommand(command: string): boolean {
  const trimmed = command.trim();
  if (trimmed === "") return true;
  const [first, ...rest] = trimmed.split(/\s+/);
  if (first === undefined || !TRIVIAL_COMMANDS.has(first)) return false;
  const remainder = rest.join(" ");
  return !SHELL_OPERATORS.test(remainder);
}