# harness-learning-loop: the harness records its own shortcomings — telemetry, model-recorded findings, and an improvement report

The session-retro loop (.shepherd/retros/, `shepherd retro`) learns session-level lessons and promotes evidence-backed principles into the chat prompt — but the harness keeps no memory of its own defects. Turn failures are visible per session (turn.end markers) and nothing aggregates them; the model cannot report harness shortcomings it hits mid-session; and no report exists from which harness-improvement work is driven. This spec adds the harness-level loop: an append-only findings journal, automatic turn-failure telemetry, a model-callable recorder, a resolve lifecycle, and a deterministic report whose recurrence signal shows which fixes did not stick.

## Goal

A harness-level learning journal at .shepherd/learnings/findings.jsonl (committed — findings are repo-level evidence, unlike machine-local sessions/runs): append-only record + resolve events with content-derived ids for idempotent recording, deterministic telemetry collection from session logs, a record_finding tool on every ChatSession surface, manual record/resolve CLI, and a deterministic markdown report (REPORT.md) folded from the journal. Open findings are injected into the chat system prompt (capped, never throws) so the agent records evidence instead of silently working around known issues. The loop complements — and does not touch — the session-retro loop. No new config surface, no model calls in any new code path.

## Requirements

- R1: **Findings journal** (src/loop/learning.ts). Append-only JSONL at .shepherd/learnings/findings.jsonl: record events {id, at, source: "telemetry"|"model"|"user", kind: "bug"|"shortcoming"|"gap", component, summary, evidence, sessionId?} and resolve events {id, at, outcome: "resolved"|"wontfix", note}. A record id is "LF-" + the first 12 hex chars of sha256 over source|kind|component|summary|evidence|sessionId|at — content-derived, so recording identical content twice is idempotent and needs no coordination. Reads are tolerant: malformed or unparseable lines are skipped and counted, never thrown; the write side is strict (R5). Folding groups occurrences by identity (kind|component|whitespace-normalized lowercase summary) into groups carrying the occurrence list, first/last seen, resolution state, and recurrence (an unresolved occurrence dated after a resolve in the same group).
- R2: **Live turn telemetry** (src/chat/session.ts, src/loop/learning.ts). One shared mapping — telemetryFinding(status, reason, sessionId, at) — decides what is a harness defect: provider-error and retries-exhausted → bug; guard-stop → shortcoming; completed carrying a settle reason → shortcoming; interrupted, refused, and plan-approved → nothing (user-driven or flow state). Component "engine"; summary "turn ended: <status>" (completed-with-reason: "turn ended: completed with a settle reason") so recurrence groups per status; evidence quotes session, status, reason, and timestamp. The send() finally block records best-effort — under its own guard so a journal failure never kills the turn — reusing the same timestamp as the turn.end marker so collection dedupes against it.
- R3: **Telemetry collection** (src/loop/learning.ts, src/index.ts). `shepherd learn collect` scans .shepherd/sessions/*.jsonl raw and tolerantly (unreadable files and malformed lines skipped and counted, never thrown), harvests every turn.end marker through the R2 mapping, and records it with source "telemetry". Idempotent: content-derived ids dedupe against live records and against re-runs. Prints counts (new, already recorded, sessions scanned, malformed skipped). Exit 0.
- R4: **Model-recorded findings** (src/tools/recordFinding.ts, src/chat/session.ts). A record_finding tool registered in the ChatSession toolset — reaching chat, chat --print, and the task runner; subagent children run on workspaceTools and do not get it. Strict input: kind (enum bug|shortcoming|gap), component (≤80 chars), summary (≤300), evidence (≤2000) — all required; validateToolInput covers presence and type, the enum and length caps are enforced in execute. Source "model" with the session id as provenance. The result confirms the recorded id; a duplicate reports the existing id, not an error; failures return isError results, never thrown. The tool description tells the model to record harness defects — not the user's project — with the observation as evidence.
- R5: **Manual record + resolve lifecycle** (src/index.ts). `shepherd learn record --kind <kind> --component <name> --summary <text> --evidence <text>` records a finding with source "user"; missing or invalid flags are usage errors (exit 3). `shepherd learn resolve <id> --note <text> [--wontfix]` appends a resolve event; resolving an unknown id or an already-resolved id is a usage error (exit 3) — recurrence is expressed by recording again, not by re-resolving. The note is required: a resolution without "what fixed it" is not evidence.
- R6: **Deterministic report** (src/loop/learning.ts, src/index.ts). `shepherd learn` (default) folds the journal into markdown: open findings grouped by identity, sorted by occurrence count then last seen, each occurrence listing id, source, session, and evidence; a Recurrence watch section for groups whose unresolved occurrences post-date a resolve — the fix did not stick; a recent resolved/won't-fix section (capped 20); a telemetry summary (counts by source and kind); the malformed-line count; and an improvement footer pointing at the spec-first flow. The report is written to .shepherd/learnings/REPORT.md and printed. An empty journal yields an explicit empty-state report. Exit 0.
- R7: **Listing** (src/index.ts). `shepherd learn list [--all]` prints one line per open group (kind, component, occurrence count, summary, first/last seen, ids); --all includes resolved groups. Exit 0.
- R8: **Known-issues injection** (src/chat/session.ts). The chat system prompt gains a capped section — top 5 open groups, ≤1500 chars, never throws — listing known harness issues and instructing the model to record further evidence with record_finding instead of silently working around them. Placed beside the promoted-principles section; an empty journal injects nothing.
- R9: **Changes existing tests:** `tests/chat.test.ts` — the two exact tool-count assertions change (13 → 14 with record_finding in the session toolset, 14 → 15 with the question seam); no other existing test line changes.
- R10: **Mock-only tests** (tests/learning.test.ts). Journal: id derivation, idempotent re-record, malformed-line tolerance, resolve lifecycle (unknown/already-resolved errors), fold grouping and recurrence. Telemetry: the mapping table, collect idempotency, malformed-session skip. Report: sections, sort order, empty state, REPORT.md write. Injection: cap and empty. Tool: a valid record lands with source model and sessionId; invalid kind, missing field, and over-cap inputs return isError. CLI via spawn: record/collect/list/resolve/report exit codes and output, usage errors exit 3, help names learn. Zero live API calls.
- R11: **README** (README.md). The "Other commands" section gains `shepherd learn` (report/collect/list/record/resolve) and a note that the agent records harness shortcomings mid-session via record_finding.

## Out of scope

- Gate-run telemetry (.shepherd/runs/) — a fail/needs-human verdict is usually the gate working as intended; too noisy to journal.
- Tool-error telemetry from session messages — legitimate failures during debugging dominate; the model records what matters via record_finding.
- Auto-resolve, model-written report narrative, or any model call inside the learning loop — the report is deterministic; improvement is spec-first and human/agent-driven.
- Journal pruning or compaction, cross-machine sync, and fix-loop or subagent-child recording.
- New config knobs, new TurnStatus members, new session-event types, and any change to the session-retro loop.

## Expected places

- src/loop/learning.ts
- src/tools/recordFinding.ts
- src/chat/session.ts
- src/index.ts
- tests/learning.test.ts
- tests/chat.test.ts
- README.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is fully green — the new tests/learning.test.ts plus the declared count updates in tests/chat.test.ts; zero live API calls.
- A3: `bun run src/index.ts docs check` passes.
- A4: Behavioral proof, deterministic: a fixture session log with failed turn.end markers yields findings via `shepherd learn collect` and re-collection adds nothing; `shepherd learn record`/`resolve` work and unknown ids exit 3; the report lists the open finding, flags recurrence after resolve-then-recur, and writes REPORT.md; a mock ChatSession turn settling provider-error lands a telemetry finding, and record_finding lands a model-sourced finding.
- A5: The diff touches exactly the expected places.

## Risks

- The journal grows unboundedly — append-only by design; the report caps display (top open groups, recent 20 resolved) and folding is linear over records.
- Evidence strings may quote project content into committed files — capped at 2000 chars, the retro files set the precedent, and the committer reviews what lands.
- Concurrent appends from parallel sessions — append-only writes plus fold dedup-by-id make double records harmless.
- The injected section could bloat the prompt — capped at 5 groups / 1500 chars and never throws; an empty journal injects nothing.
- Telemetry noise — only non-user-driven settle failures are harvested; interrupted, refused, and plan-approved turns are skipped.
- Reason-string variability could split recurrence groups — summaries are status-stable; the varying detail lives in per-occurrence evidence.