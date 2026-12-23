# checkpoints: interactive conversation checkpoints + /rewind (C7)

The C feature-parity bucket of the 2026-12-18 gap report names "no checkpoints/rewind snapshots" against Claude Code's interactive rewind. The "per-step git snapshots" lines in docs/design.md are gate-side blueprint/prior-art text (OpenCode core, Codex turn_diff_tracker), not an interactive claim — the parity gap is the conversation surface: capture a restorable state before each accepted turn, list it, and rewind history to any of them. This bundle lands that surface as an interactive-only feature (only `shepherd chat` wires it), with durable markers in the session JSONL so resumed sessions keep rewinding across restarts.

## Goal

Give `shepherd chat` conversation checkpoints: every accepted send() snapshots the pre-turn history into a bounded in-memory store plus a small log marker, `/checkpoints` lists them newest-first, and `/rewind <n>` restores history in place to a chosen checkpoint — reversible (checkpoints after the target are retained), fail-closed on unknown selections, and reconstructable from the append-only session log on resume.

## Requirements

- R1: **Capture before the turn, interactive only.** A session built with checkpoint enablement (a new `checkpoints` option — only `shepherd chat` wires it; print mode, task runner, subagents, and the gate path never enable it) captures one checkpoint per send(), AFTER attachment validation and BEFORE the user message is pushed: a send that throws AttachmentError creates no checkpoint. Each capture deep-copies the whole history (structuredClone) so later mutations cannot corrupt the snapshot. Capture is best-effort — a failed capture or marker write logs loudly and skips, never killing the turn (the same honesty as every other session write).
- R2: **Bounded store, newest-first listing.** The in-memory store keeps at most MAX_CHECKPOINTS (20) checkpoints, pruning oldest-first by insertion order; the public `checkpoints()` listing returns newest-first, and `/checkpoints` renders numbered rows with preview + timestamp.
- R3: **Deterministic preview.** Each checkpoint carries a preview of the captured state: the truncated text (80 chars + ellipsis) of the last user/text message in the snapshot, "(attachment)" when the last message is image-only, "(empty conversation)" when history is empty — computed by a helper in the new module, never throws.
- R4: **Rewind restores in place, reversibly.** `/rewind <n>` (1-based against a fresh newest-first listing — the selection reads the list at selection time, never a stale reference) restores history to checkpoint n: messages are replaced in place with a FRESH deep copy of the snapshot (the checkpoint itself stays in the store, so rewinding is reversible), the measured-token baseline resets, the todo checklist clears (the checklist belonged to the discarded turns), and persistFrom tracks the replacement. An unknown/non-numeric selection, or a rewind that throws, produces a loud error item and mutates nothing. Commands dispatch only while idle (busy/pending gating), so a rewind cannot race a running turn. On success the TUI appends a system marker item; the transcript is append-only (ink Static renders each item once), so discarded turns stay visible above the marker — the marker documents the rewind rather than hiding history.
- R5: **Durable log markers, single-pass replay.** When persistence is on, capture appends a `session.checkpoint {checkpointId, at, preview?}` event and rewind appends `session.rewind {checkpointId, at}` to the session JSONL — no sidecar file, no verbatim message dumps. loadSession replays in one pass over the existing strict-replay rules: a checkpoint event snapshots the CURRENT replayed messages (exact pre-turn state by event order — the marker precedes the message events it guards), a rewind marker restores a deep copy of the looked-up checkpoint, and session.reset clears both messages and the checkpoint map. A rewind marker naming an unknown checkpointId throws — fail-closed like every other corrupt-log case.
- R6: **Resume rehydrates.** LoadedSession carries the reconstructed checkpoints (newest MAX_CHECKPOINTS, each with its snapshot messages); resumeFrom carries them into the new session, so `/resume` and `--resume` keep rewinding across restarts. Rehydration deep-copies and respects the same cap/prune rules.
- R7: **Reset clears.** session.reset() clears the checkpoint store along with messages and the todo checklist — checkpoints belonged to the cleared conversation; /checkpoints after /clear reports none.
- R8: **Headless never captures.** Print mode, task runner, subagents, and the gate path build sessions without enablement: no capture, no checkpoint events in their logs — fail-closed by absence, the C4 jobs precedent.

## Out of scope

- Workspace file/code restoration — checkpoints are conversation state only; no git snapshots of the working tree (the gate-side per-step snapshot blueprint in docs/design.md stays untouched).
- Session fork/branching — rewind is in place; no parallel timelines.
- A config key for checkpoint enablement — interactive-only wiring, no .shepherd.yaml section.
- A confirmation prompt on rewind — the command is explicit and the action is recoverable (checkpoints after the target are retained).
- Compaction-undo machinery beyond the stated interaction: checkpoints remain valid deep copies, and rewinding to a pre-compaction checkpoint restores the pre-compaction history (a feature, stated — the compaction marker stays in the log and replay order reconstructs correctly).
- New SessionEvent union variants / status-rail events — the TUI surfaces checkpoints through the command handler and system items; src/types.ts is untouched.

## Expected places

- `src/chat/checkpoints.ts`
- `src/chat/persistence.ts`
- `src/chat/session.ts`
- `src/chat/tui.tsx`
- `src/index.ts`
- `tests/checkpoints.test.ts`
- `README.md`
- `.shepherd/docs/DESIGN.md`
- `.shepherd/docs/PLAN.md`

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is fully green including the new tests/checkpoints.test.ts — capture timing (the checkpoint precedes the user message; an AttachmentError send captures nothing), deep-copy isolation (mutating live history does not touch snapshots), cap/prune at 20, preview cases (empty/text-truncation/attachment), rewind restores + reversibility (rewinding twice to the same checkpoint), unknown-id fail-closed (both the session method and the log replay), reset clears, persist=false in-memory only (no log events), the log round-trip reconstructs checkpoints + rewind via loadSession, resume rehydration respects the cap, and print/task-runner sessions never capture.
- A3: `bun run src/index.ts docs check` passes.
- A4: README documents /checkpoints + /rewind under the chat commands; .shepherd/docs/DESIGN.md and PLAN.md carry the C7 block (every docs heading keeps at least one non-empty content line).
- A5: Zero live API calls in the new tests — MockProvider only; loadSkills-touching tests pass an isolated homeDir.
- A6: The interactive surface is wired only through cmdChat → launchChat (checkpoints: true); cmdChatPrint, taskRunner, and subagents pass no enablement, and their logs stay free of checkpoint events.

## Risks

- Memory: up to 20 deep copies of the history — bounded, and the structuredClone cost at capture is one copy per accepted send; capture is best-effort, so a failure degrades to a skipped checkpoint, never a dead turn.
- Log divergence: best-effort persistence means a failed marker write diverges the log from memory (same honesty as every other session write); replay reconstructs from what was written, and the in-memory store keeps working.
- Rewinding across compaction restores the pre-compaction history — stated as a feature; the replay order (checkpoint snapshot → compact marker → rewind marker) reconstructs correctly and the compaction marker is never rewritten.
- Transcript honesty: discarded turns stay visible above the rewind marker (ink Static is append-only); the marker documents the rewind rather than pretending history never happened.
- Numbering drift: /rewind <n> reads a fresh listing at selection time (no stored reference), so an auto-continued turn between listing and selection shifts rows and the fresh read reflects that honestly — a stale reference could instead point at a pruned checkpoint.