# chat-auto-continue: the chat TUI continues pending checklist work automatically — Esc stops, stall detection pauses

The interactive chat TUI only runs a turn when the user types (or when the C1 steering queue fires after an interrupt). A turn that settles with checklist items still incomplete simply stops — the model cannot keep working, and the user must manually re-prompt "continue" over and over. The task runner (`shepherd task`) already continues automatically while the checklist is incomplete, but the chat surface does not. The top harnesses (Claude Code, Codex, Crush) all keep working through pending plan/checklist items and stop only when the user interrupts or a genuine decision is needed — a harness that silently halts with work pending is not acceptable.

## Goal

When a chat turn settles with status `completed` or `guard-stop` and checklist items remain incomplete, the TUI automatically issues a continuation turn carrying the remaining checklist — mirroring the task runner's continuation. The user intervenes only when the harness genuinely needs a decision: approvals still surface during continuation turns, `Esc` interrupts and stops the loop, and stall detection pauses circling when the checklist has not changed for `task.stallLimit` turns.

## Requirements

- R1: **Export the continuation helpers** (src/chat/taskRunner.ts). `checklistKey` and `buildContinuePrompt` become exported (currently module-private); signatures and behavior unchanged. The task runner keeps using both; `tests/runner.test.ts` stays untouched.
- R2: **`stallLimit` launch option** (src/chat/tui.tsx). `ChatLaunchOptions` and `ChatAppProps` gain `stallLimit?: number` (default 3 when absent); `launchChat` passes it through to `ChatApp`.
- R3: **Pure decision helper** (src/chat/tui.tsx). New exported pure function `decideContinuation(todos: readonly TodoItem[], lastStatus: TurnStatus | null, prevStalls: number, prevKey: string | null, stallLimit: number): ContinuationDecision` with `ContinuationDecision = { action: "continue" | "paused" | "idle"; stalls: number; key: string | null; announce?: boolean; prompt?: string; remaining?: number }`. Semantics: `idle` when `lastStatus` is neither `completed` nor `guard-stop` (including `null`) or when the incomplete list is empty; otherwise `key = checklistKey(incomplete)`, `stalls = key === prevKey ? prevStalls + 1 : 0`; `stalls >= stallLimit` → `paused` with `announce` set only when `stalls === stallLimit` exactly (once per stall episode, no re-announce after pausing); else → `continue` with `prompt = buildContinuePrompt(incomplete, stalls, lastStatus)` and `remaining = incomplete.length`.
- R4: **Turn-status memory** (src/chat/tui.tsx). `runTurn` records the settled status — `lastTurnStatus.current = result.status` after `send` resolves, `null` on the catch path. New refs: `lastTurnStatus` (`TurnStatus | null`, initial `null`), `continueStalls` (0), `lastContinueKey` (`null`).
- R5: **Session-swap reset** (src/chat/tui.tsx). A reset effect keyed on `[session]` clears all three refs; it is declared BEFORE the settle effect so it runs first on the same commit — a `/resume` or `/fork` never triggers a spurious continuation from a stale status or the previous session's checklist.
- R6: **Settle effect merge** (src/chat/tui.tsx). The todo continuation merges INTO the existing C1 steering effect (one effect — two separate effects would race on `busy → false`). The steering queue takes precedence: drain and run as today; otherwise evaluate `decideContinuation` against the `todos` memo and update the stall/key refs, then: `continue` → system item `▶ continuing — N checklist item(s) incomplete (Esc stops)` plus `void runTurn(prompt, prompt, false)` (echo=false — the prompt is harness-authored, not user-typed); `paused` with `announce` → system item `paused — checklist unchanged for N turns — type to continue or re-scope`. Deps: `[busy, session, todos, runTurn, stallLimit]`.
- R7: **Config wiring** (src/index.ts). `cmdChat` passes `stallLimit: config.task.stallLimit` to `launchChat` (`config.task` is always defined; default 3). Print mode and the task runner are unchanged.
- R8: **README** (README.md). A new bullet after "Mid-turn control" documents auto-continue: the chat keeps working while checklist items remain incomplete, `Esc` stops it, approvals still surface during continuation turns, and unchanged checklists pause after `task.stallLimit` turns with a note.
- R9: **Mock-only tests** (tests/tui-auto-continue.test.ts, new). Pure `decideContinuation` unit tests: idle on `null` status and on non-continuable statuses (`interrupted`, `provider-error`, `refused`); idle on an empty incomplete list; continue on `completed` + incomplete and on `guard-stop` + incomplete; stall counting with reset when the key changes; `paused` at the limit with `announce` exactly once (stalls beyond the limit stay unannounced); the continuation prompt carries the checklist items verbatim. No session, no provider, zero live API calls.

## Out of scope

- Task runner behavior — `shepherd task` continuation, stall detection, and bounds are unchanged (`tests/runner.test.ts` untouched).
- No turn cap, token budget, or wall clock for interactive continuation — `Esc` and stall detection are the controls (the task runner's bounds stay task-only).
- No mirror confirmation turn for "all completed but unsettled" — `buildContinuePrompt`'s empty-incomplete branch stays task-runner-only.
- Print mode and the task runner never auto-continue — their settle semantics are unchanged.
- `src/loop/step.ts`, `src/chat/session.ts`, `src/chat/todo.ts` — unchanged.
- Steering-after-interrupt behavior — unchanged (the queue keeps precedence in the merged effect).

## Expected places

- src/chat/taskRunner.ts
- src/chat/tui.tsx
- src/index.ts
- README.md
- tests/tui-auto-continue.test.ts

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is fully green — every existing test passes unchanged. Zero live API calls.
- A3: `bun run src/index.ts docs check` passes.
- A4: Behavior proof: a `completed` turn with incomplete todos issues exactly one continuation turn carrying the remaining checklist verbatim; `Esc` (`interrupted`) stops continuation; unchanged checklist for `stallLimit` turns pauses with exactly one note; a session swap never continues spuriously.
- A5: The diff touches exactly the expected places.

## Risks

- Effect races: continuation and steering merged into one effect with steering precedence; `runTurn` re-sets `busy` synchronously, so the screen never shows an idle gap between turns and the effect cannot double-fire a continuation.
- Stale status after a session swap: the reset effect runs first on the same commit; `lastTurnStatus` starts `null` → `idle`, so resume/fork never continue spuriously.
- Infinite loops: stall detection pauses when the checklist is unchanged for `stallLimit` turns; `Esc` interrupts at any point; a blocker todo changes the checklist key, so genuine progress resets the stall count while circling on a blocker still pauses.
- `plan-approved` never reaches the TUI (`send` consumes it internally); were it ever seen, `decideContinuation` treats it as idle.
- Continuation turns carry no attachments and no user echo — the transcript shows the `▶ continuing` note instead, keeping the history honest.