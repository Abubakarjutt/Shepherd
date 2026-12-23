# notifications: terminal bell + notification command for approval/turn/job events (C11)

Shepherd's chat is terminal-bound: when a long turn finishes, a background job exits, or an approval prompt appears while the user has tabbed away, nothing signals them. This bundle adds notifications: an optional `notifications:` config section carrying a terminal bell (`\x07`) and/or an external command invoked with the event as JSON on stdin. Three events fire: approval-needed (before the approval prompt is presented), turn-complete (when a turn ends), job-complete (when a background job exits — completed or killed). Notifications inform, never decide: exit codes are not interpreted, the command is detached fire-and-forget, and failures never kill a turn or a job. The wiring is interactive-chat-only; print mode and the task runner never build a notifier.

## Goal

Give `shepherd chat` optional notifications: when approval is needed, a turn completes, or a background job finishes, the harness rings the terminal bell and/or invokes a configured command with the event as hooks-shaped JSON. Unconfigured = absent = inactive by construction. No notification failure may ever kill a turn, a job, or the chat process.

## Requirements

- R1: **Config section — closed keys, fail-closed.** `notifications: { bell?: boolean; command?: string }` — closed record (`NOTIFICATION_KEYS`) in src/config/index.ts, typed on `ShepherdConfig.notifications` (src/types.ts). `bell` must be a boolean; `command` must be a string non-empty after trim; unknown fields → ConfigError; a missing section → undefined. Both fields are optional — an empty section is valid but inactive (no bell, no command).
- R2: **Notifier — inform-only, never throws** (new src/chat/notify.ts). `createNotifier(section, host)` returns a `NotifyFn` or `undefined`: undefined when the section is absent or carries neither bell nor command (inactive by absence — sessions hold no notifier at all). `NotifyEvent` union: `{event:"approval-needed", tool, resource}` | `{event:"turn-complete", status}` | `{event:"job-complete", id, command, status, exitCode}`. The bell writes `\x07` through an injectable `write` seam (default `process.stdout.write`). The command spawns `sh -c` detached (own process group) with hooks-shaped JSON `{event, cwd, ...payload}` on stdin — the `event` key at top level, the same shape family the hooks engine uses — stdout/stderr ignored. Exit codes are never interpreted and never awaited: notifications inform, they do not decide (the opposite of hooks). Spawn/write failures surface through an injectable `log` seam; `createNotifier` and the returned `NotifyFn` never throw.
- R3: **Session seams** (src/chat/session.ts). `ChatSessionOptions` gains `notify?: NotifyFn`. Approval wrap: when a notify is present, the approval seam fires `{event:"approval-needed", tool, resource}` BEFORE the prompt is presented; the wrapped seam is forwarded to subagent task tools as-is, so delegate approvals notify too. `send()` fires `{event:"turn-complete", status}` right before returning for every status except `"interrupted"` (a user-steered interrupt means the user is right there). Every notify call inside the session is wrapped defensively — a throwing notifier can never kill a turn.
- R4: **Job completion** (src/chat/jobs.ts). `BackgroundJobRegistryOptions` gains `onJobFinished?: (job: {id, command, status, exitCode}) => void`. The exit watcher fires it ONCE after stamping `finishedAt` and pruning — covering both natural completion (status `"completed"`, exit code) and kill (status `"killed"`, exitCode null). The callback is wrapped defensively: a throw never skips pruning and never escapes the watcher.
- R5: **Wiring — interactive chat only** (src/index.ts, src/chat/tui.tsx). cmdChat builds the notifier from `config.notifications` (cwd + log) and passes it to launchChat: `ChatLaunchOptions` gains `notify?: NotifyFn` and makeSession forwards it to every session the TUI builds (fresh AND resumed alike). The registry gains an `onJobFinished` that adapts the finished-job snapshot into the job-complete event. cmdChatPrint and the task runner never wire notify — print/task sessions carry no notifier (inactive by absence; the C4/C7/C8 precedent). No new TUI surface: no slash command, no hints, no transcript items.
- R6: **Semantics pins.** No SessionEvent or persistence changes — notifications are fire-and-forget process state (no JSONL markers; resume never re-fires past events). No plan-mode allowlist changes. No new tool schemas. Bell writes do not interfere with ink rendering. The config template is unchanged — notifications is optional UX; the README documents the section.

## Out of scope

- Per-event filtering or routing — one command receives all events; no event-type subsets.
- Command timeouts, exit-code interpretation, retries, queues, dedup — fire-and-forget only.
- Desktop/notification-center integration beyond the configured command (the user's command owns that).
- Print mode / task runner / subagent-host notification wiring — absent by construction.
- Notification history or any TUI surface for notifications.
- Rate limiting — every approval and every turn notifies when configured.

## Expected places

- `src/chat/notify.ts`
- `src/chat/session.ts`
- `src/chat/jobs.ts`
- `src/config/index.ts`
- `src/types.ts`
- `src/chat/tui.tsx`
- `src/index.ts`
- `tests/notifications.test.ts`
- `README.md`
- `.shepherd/docs/DESIGN.md`
- `.shepherd/docs/PLAN.md`

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is fully green including new tests/notifications.test.ts — config validation (bell boolean, command non-empty after trim, unknown keys → ConfigError, missing section, empty section valid), notifier units (bell through the write seam, command spawn lands the stdin JSON in a temp file with the event key, inactive absence returns undefined, never throws), session seams (approval-needed fires with tool + resource before the approval resolves on a MockProvider run_command turn, turn-complete fires on a completed turn, interrupted does not fire, a throwing notify never kills the turn), jobs (onJobFinished fires on completed with the exit code and on killed with null), task-runner smoke under a notifications config (needs-human routing unaffected) — MockProvider + tmpdir fixtures only, zero live API calls.
- A3: `bun run src/index.ts docs check` passes.
- A4: README documents the notifications config section and the feature; DESIGN.md and PLAN.md carry the C11 blocks (every docs heading keeps ≥1 non-empty content line).
- A5: Zero live API calls in new tests — MockProvider and deterministic tmpdir fixtures only.
- A6: cmdChat wires the notifier and the job callback into every session the TUI builds; print/task-runner never wire notify; no SessionEvent/persistence changes; plan-mode allowlist unchanged.

## Risks

- Bell during ink rendering — `\x07` writes interleave with TUI frames. Mitigated: terminals render the bell independent of the frame buffer, and the write seam keeps it testable.
- Command spawns during dispose — killed-job notifications fire while the chat is shutting down. Accepted: detached fire-and-forget; the exit path never awaits them.
- Notification spam on busy sessions — every approval and every completed turn notifies. Accepted: inform-only and user-configured; rate limiting is out of scope.
- JSON payload drift — the hooks-shaped stdin contract is inform-only; user commands parse it at their own risk. Mitigated: the shape is documented in the README and pinned by tests.