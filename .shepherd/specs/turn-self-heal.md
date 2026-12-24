# turn-self-heal: bounded self-heal retries — empty responses and rate-limit errors

The mid-task stall forensics (session c30802db, 2026-12-24) showed turns dying through settle paths with zero recovery: `turn-end-events` (spec f1504a7, feature 816f113) made those deaths visible and persistent, but the harness still does not heal them. Two transient death classes inside the shared engine deserve bounded self-heal so chat, the task runner, and the fix loop all recover: (1) `end_turn`/`stop_sequence` that produces no reply text anywhere in the turn — the model says nothing, the turn settles into silence (now surfaced as a notice, never recovered); (2) `rate-limit` provider errors — settle immediately without retry, while `connection` drops already re-issue up to the cap. Authentication, api, and unknown errors stay fail-closed: a bad key does not heal by trying again.

## Goal

Bounded self-heal retries inside `runAgentTurn` (src/loop/step.ts) for the two transient settle-death classes, reusing the existing consecutive-retry counter and cap (`maxConsecutiveRetries`, default 2) — no new config surface, no new `TurnStatus` members, no new event types. An exhausted heal settles honestly with a recorded reason; outcome visibility stays with turn-end-events.

## Requirements

- R1: **Empty-response retry** (src/loop/step.ts). In the `end_turn`/`stop_sequence` case, when the turn-level reply is still empty (`replyParts.length === 0` — no text block anywhere in the turn) and `consecutiveRetries < maxRetries`: increment the counter, append the nudge feedback user message "Your previous response was empty — the turn produced no reply text. Respond now with the actual answer or next step." via `history.appendFeedback`, and continue the loop WITHOUT appending the empty assistant message (an empty-content assistant turn never enters history). The nudge is a plain user message — consecutive user messages are API-safe (they merge; the same shape steering and the plan re-issue rely on).
- R2: **Exhausted empty settles honestly** (src/loop/step.ts). When the cap is reached and the reply is still empty: append the assistant message and settle completed via `settleCompleted` with reason `model returned an empty response ${maxRetries + 1} times in a row` (attempts = initial call + retries, the same counting shape as the max_tokens truncation cap). Stop hooks fire as for any completion; the settled `replyText` stays `""`, so the TUI empty-response notice and the `turn.end` marker (carrying the reason) cover visibility.
- R3: **Rate-limit retry with backoff** (src/loop/step.ts). In the provider catch, a `ProviderError` of kind `"rate-limit"` with `consecutiveRetries < maxRetries`: increment the counter, wait `RATE_LIMIT_BACKOFF_MS * consecutiveRetries` milliseconds (module constant `RATE_LIMIT_BACKOFF_MS = 1000` — the first retry waits 1s, the second 2s), then re-issue the same call. `connection` behavior is unchanged. `authentication`, `api`, and `unknown` remain immediate `provider-error` settles.
- R4: **Counter semantics unchanged** (src/loop/step.ts). Self-heal shares the existing `consecutiveRetries` counter and `maxConsecutiveRetries` cap with the connection / max_tokens / pause_turn retries; a tool-executing turn still resets the counter to 0.
- R5: **Mock-only tests** (tests/step.test.ts). Healed empty: enqueue an empty `end_turn` message (no content blocks) then a good message → completed with reply text, 2 steps, history carries the nudge feedback. Exhausted empty: three empty messages → completed with `replyText` `""`, reason "model returned an empty response 3 times in a row", 3 steps. Healed rate-limit: `enqueueError(new ProviderError("rate-limit", …))` then a good message → completed, 2 steps. Exhausted rate-limit: three rate-limit errors → provider-error, 3 steps. The existing "typed provider errors are not retried" test is retitled to name authentication specifically (assertions unchanged — authentication is never retried); all existing retry-cap tests stay green untouched. Zero live API calls.
- R6: **README** (README.md). One new bullet "**Self-heal retries:**" after the "Turn outcomes" bullet: empty responses nudge the model and re-issue, rate-limit errors wait and re-issue, both bounded by the same consecutive-retry cap, and an exhausted heal settles honestly with the reason recorded in the session log. The guards sentence naming the `max_tokens`/`pause_turn` retry caps is extended to name the two self-heal classes.
- R7: **Existing empty-report tests adapt** (tests/taskTool.test.ts, tests/chat.test.ts). Three existing tests encode the pre-self-heal settle behavior for empty/thinking-only closing messages and are updated to the self-healed flow: the taskTool placeholder test ("empty child report gets an explicit placeholder") enqueues three empty messages — the exhausted heal settles completed with `replyText` `""`, so the placeholder path still fires; the turn-end-events test ("turn-end-events: an empty-reply completion records a completed marker") enqueues three empty messages — the completed marker with empty `replyText` is still recorded; the history-portability test ("thinking blocks are stripped from stored history") enqueues three thinking-only messages for the second send — the exhausted heal appends the thinking-only assistant message, stored as empty-string content at its new index. No other existing test changes.

## Out of scope

- Retrying `authentication`, `api`, or `unknown` provider errors — fail-closed immediate settles.
- Retrying the default stop_reason ("model stopped unexpectedly") — a repeated weird stop repeats.
- New config knobs (reuse `maxConsecutiveRetries`), new `TurnStatus` members, new `SessionEvent` types.
- TUI surfacing of retries themselves — outcome visibility is turn-end-events' job; retries emit the existing per-step `model.step` events.
- Text-only `max_tokens` truncation settling with empty text — already an explicit recorded completion.
- Retry-After header honoring for rate limits — fixed backoff only.

## Expected places

- src/loop/step.ts
- tests/step.test.ts
- tests/taskTool.test.ts
- tests/chat.test.ts
- README.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is fully green — the heal and exhaustion paths pass through mock providers; every existing test passes unchanged except the three named in R7, which are updated to the self-healed behavior. Zero live API calls.
- A3: `bun run src/index.ts docs check` passes.
- A4: A healed turn produces real reply text through the mock (empty → nudge → good message completes with text); an exhausted heal settles honestly with the reason recorded.
- A5: The diff touches exactly the expected places.

## Risks

- A legitimate tool-only turn (work done via tools, no closing text) spends one nudge iteration before settling — bounded by the cap, settles honestly when exhausted, and the TUI already flags such turns as empty responses; acceptable.
- Exhausted rate-limit runs add up to ~3s of backoff — bounded by the same cap.
- The nudge appends a user message after the original user message — the consecutive-user shape the API merges (documented in history.ts, relied on by steering and the plan re-issue).
- Empty-message retries double-spend tokens on the failed attempt — the usage counter already sees them (`turnTokens` accumulates before the settle), so budgets stay honest.