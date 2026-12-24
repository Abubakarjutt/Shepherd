/**
 * The approval prompt's options and keys — pure, no rendering.
 *
 * Laid out as Claude Code's: a numbered list with a pointer. One difference is
 * deliberate: Enter confirms only a pointer the person has moved, so a stray
 * Enter never allows anything.
 */

export type ApprovalChoice = "allow" | "always" | "always-family" | "always-all" | "deny";

export interface ApprovalOption {
  /** The number that picks it directly. */
  key: string;
  label: string;
  choice: ApprovalChoice;
}

export function approvalOptions(tool: string): ApprovalOption[] {
  // C6: a saved rule would let later plans run unreviewed, so no "always" here.
  if (tool === "exit_plan_mode") {
    return [
      { key: "1", label: "Yes, start with full tools", choice: "allow" },
      { key: "2", label: "No, keep planning (esc)", choice: "deny" },
    ];
  }
  return [
    { key: "1", label: "Yes", choice: "allow" },
    { key: "2", label: "Yes, and don't ask again for this", choice: "always" },
    { key: "3", label: "No (esc)", choice: "deny" },
  ];
}

/** The word a "command family" rule would cover; "" when there is none to offer. */
export function commandFamily(tool: string, resource: string): string {
  return tool === "run_command" ? (resource.trim().split(/\s+/)[0] ?? "") : "";
}

export interface Pointer {
  index: number;
  /** Set by the arrows; until then Enter does nothing. */
  moved: boolean;
}

export const POINTER_START: Pointer = { index: 0, moved: false };

export interface KeyPress {
  upArrow?: boolean;
  downArrow?: boolean;
  return?: boolean;
  escape?: boolean;
}

/** What a key does while an approval waits: decide, move the pointer, or nothing. */
export function approvalKey(
  tool: string,
  resource: string,
  pointer: Pointer,
  input: string,
  key: KeyPress,
): { choice: ApprovalChoice } | { pointer: Pointer } | null {
  const options = approvalOptions(tool);
  if (key.upArrow === true || key.downArrow === true) {
    const step = key.upArrow === true ? -1 : 1;
    return { pointer: { index: (pointer.index + step + options.length) % options.length, moved: true } };
  }
  if (key.return === true) {
    const chosen = pointer.moved ? options[pointer.index] : undefined;
    return chosen === undefined ? null : { choice: chosen.choice };
  }
  const typed = input.toLowerCase();
  if (key.escape === true || typed === "n" || typed === "3") return { choice: "deny" };
  if (typed === "y") return { choice: "allow" };
  const numbered = options.find((o) => o.key === typed);
  if (numbered !== undefined) return { choice: numbered.choice };
  if (tool === "exit_plan_mode") return null;
  if (typed === "a") return { choice: "always" };
  if (typed === "f" && commandFamily(tool, resource) !== "") return { choice: "always-family" };
  if (typed === "b" && tool === "run_command") return { choice: "always-all" };
  return null;
}
