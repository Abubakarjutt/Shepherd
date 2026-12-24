# claude-style-tui: the chat screen is laid out like Claude Code

The user found the screen cluttered and asked for it to look like Claude Code.

## Goal

A screen with the conversation, what is running now, and little else.

## Requirements

- R1: **Transcript.** User lines start with `>`, replies and tool calls with a bullet; a tool call reads `Name(detail)`. Successive successful reads, searches and listings share one row. A successful checklist call prints no row.
- R2: **Markdown.** A reply is shown without heading, bold, code or fence markers. Code contents are unchanged.
- R3: **Live area.** One spinner line states the activity, elapsed seconds, tokens written and how to interrupt. The checklist is shown while an item is open.
- R4: **Decisions.** Approvals, questions and pickers sit in a rounded box. Keys do what they did; Enter still never allows.
- R5: **Footer.** One row under the input: the permission mode, or a help hint; then the model, and context use once compaction nears. This replaces tui-design R4 and token-counter R1; `/cost` keeps the totals.
- R6: **Quiet.** A mode change or interrupt adds no transcript line. Command hints sit below the input.
- R7: **State.** Green stays reserved for a passing test or typecheck.
- R8: Changes existing tests: `tests/tui-view.test.ts`, `tests/tui-todo.test.ts`.

## Out of scope

- Key bindings and commands.
- Tool results under a call.
- Theme names and palette values.

## Expected places

- src/chat/tui.tsx
- src/chat/view.ts
- src/chat/markdown.ts
- tests/tui-view.test.ts
- tests/tui-todo.test.ts
- README.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green.
- A3: `bun run src/index.ts docs check` passes.

## Risks

- The screen has no automated rendering test, so layout is checked by hand.
- The markdown rendering is partial: tables and links print as written.