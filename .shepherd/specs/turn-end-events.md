# turn-end-events: every settled turn is recorded — silent empty responses surface

A shepherd session stalled mid-task on 2026-12-24: the turn settled at a loop boundary, the session went idle, and nothing in `.shepherd/sessions/<id>.jsonl` recorded why — the log carries `session.start`/`message`/marker events but never a turn outcome, so a stalled turn is indistinguishable from a hung one after the fact. Worse, a completed turn whose model returned no reply text and no tool calls renders as total silence in the TUI (the assistant item is gated on `reply !== ""`) — the user cannot tell "finished" from "died". This bundle closes both gaps: every settled turn leaves a `turn.end` marker (status + reason) in the session log, and the TUI surfaces empty completions as a system notice. No retry or resilience behavior changes — observability and visibility only.

## Goal

Every settled turn leaves a `turn.end` marker (status + reason) in the session log when persistence is enabled, making stalls diagnosable from the log alone; the TUI never ends a turn silently — a completed turn with no reply text renders a notice instead of nothing.

## Requirements

- R1: **turn.end event** (src/chat/persistence.ts). `SessionLogEvent` gains `{ type: "turn.end"; status: TurnStatus; reason?: string; at: string }` — `TurnStatus` is a type-only import from `../loop/step` (no runtime coupling). Replay gains `case "turn.end"` and ignores the marker unconditionally: it carries no reconstruction state (unlike the state-carrying markers, no fail-closed validation — a malformed shape is simply skipped); a corrupt JSON line still fails loudly as before. `listSessions` is unaffected (messageCount unchanged by markers).
- R2: **Record on settle** (src/chat/session.ts). `send()` holds the settled `AgentTurnResult` in a variable declared before the `try`; the `finally` block — after the message persistence, inside the same best-effort try/catch (a write failure logs and never kills the turn) — appends a `turn.end` marker carrying the result's `status` and `reason` when `persist` is enabled and the turn settled (result defined). Every settled status is recorded, including `interrupted` (the C11 notify skip is about user presence, not logging). A `send()` path that throws before settling (attachment/mention validation) records nothing — those surfaces already show a TUI error item.
- R3: **Empty-response notice** (src/chat/tui.tsx). Exported pure helpers, following the established tui-helper pattern (pure, no rendering): an `EMPTY_RESPONSE_NOTICE` constant — "model returned an empty response — the turn produced no reply text" — and `emptyResponseNotice(status: TurnStatus, replyText: string): string | undefined`, returning the notice only when status is `"completed"` and replyText is `""`. The send handler renders it as a system item when the turn completed with an empty reply; non-completed turns keep the existing `turn ended (<status>)` line.
- R4: **Mock-only tests** (tests/persistence.test.ts, tests/chat.test.ts, tests/tui-empty-response.test.ts — new). Replay ignores `turn.end` markers (history identical with and without them); `send()` with persist records `turn.end` on completed turns — including an empty-reply completion (MockProvider enqueues an `end_turn` message with no content blocks) — and records status + reason on a provider-error settle (`enqueueError`); `emptyResponseNotice` returns the notice only for completed + empty (other statuses, or a non-empty reply, yield undefined). Zero live API calls anywhere.
- R5: **README** (README.md). One bullet under the session features: turn outcomes are recorded in the saved transcript as `turn.end` markers (status + reason), and the TUI surfaces a completed turn with no reply text as a notice instead of silence.

## Out of scope

- Retry/resilience behavior — empty responses and provider errors settle exactly as today; the chosen scope is observability + visibility, not self-heal.
- `send()` throw paths (attachment/mention validation) — no marker; the TUI already surfaces those immediately as error items.
- docs/design.md — milestone records are historical; untouched (the pattern recent bundles follow).
- Notice wording beyond the exported constant; any change to the `turn ended (<status>)` line.

## Expected places

- src/chat/persistence.ts
- src/chat/session.ts
- src/chat/tui.tsx
- tests/persistence.test.ts
- tests/chat.test.ts
- tests/tui-empty-response.test.ts
- README.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is fully green — the new tests pass through mock providers; all existing tests pass unchanged. Zero live API calls.
- A3: `bun run src/index.ts docs check` passes.
- A4: A session log carrying `turn.end` markers resumes identically — replay ignores the markers; `listSessions` messageCount is unchanged.
- A5: The diff touches exactly the expected places.

## Risks

- Log growth: one line per settled turn — negligible against the message events already logged per turn.
- Forward compatibility: an older build reading a log with `turn.end` markers fails loudly on the unknown event type (replay's default case) — intended; the same install writes and reads its own logs.
- Empty-response notice false positives: a model that legitimately finishes after tool work with no summary text gets the notice — informational (a system item, never an error), and it never blocks or retries.