# learning-docs-accuracy: the learning loop's docs describe what the code actually does

The harness's first dogfood run of the learning loop (session e3f77ff6, 2026-12-28) recorded two genuine findings against the loop's own documentation, both verified against the source:

- LF-13f7f5eb6c44 (shortcoming): README, `shepherd --help`, the cmdLearn docstring, and the learning.ts module header describe `learn collect` and the live hook as harvesting "failed-turn telemetry" — but the shared R2 mapping also records completed turns carrying a settle reason (and guard-stops) as shortcomings. Harvested turns are not only failed turns.
- LF-7a9f23fcaeb8 (bug): the recordFinding.ts header comment, the model-visible tool description, and three learning.ts comments claim "recording identical content again is idempotent and reports the existing id" — but the content-derived id hashes the record timestamp into the basis, and the model/user paths stamp now() on every call. Re-recording identical content later always appends a new record, which is exactly what recurrence counting depends on; dedupe fires only when the whole record including the timestamp is identical (the live hook and `collect` backfill share one timestamp).

Both are documentation defects: the behavior is correct and already tested (equal-timestamp dedupe, later-timestamp new occurrence, frozen-clock tool duplicate). The docs misdescribe it — and agent-facing docs that misdescribe the harness are exactly what the learning loop exists to catch. This spec corrects the wording; it changes no behavior.

## Goal

Every doc and comment about the learning loop states the true harvest scope and dedupe scope: telemetry covers failed turns (provider-error, retries-exhausted, guard-stop) plus completed turns carrying a settle reason; content-derived ids dedupe only at an identical timestamp, and separate model/user recordings always append new occurrences that recurrence counts. The record_finding description tells the model the truth so it records further evidence instead of expecting repeats to collapse. No behavior changes: findingId, recordFinding, telemetryFinding, collectTelemetry, and the CLI output strings are untouched.

## Requirements

- R1: **Harvest-scope wording** (README.md, src/index.ts, src/loop/learning.ts). Every place describing the live hook / `learn collect` telemetry stops saying "failed-turn": the README "Other commands" paragraph, the `shepherd --help` learn entry, the cmdLearn docstring, and the learning.ts module header now describe turn-defect telemetry — failed turns plus completed turns carrying a settle reason. The DEFECT_KIND mapping itself is unchanged.
- R2: **Dedupe-scope wording** (src/tools/recordFinding.ts, src/loop/learning.ts). The unconditional idempotency claims are replaced with the real scope: ids cover the record timestamp, identical content dedupes only when recorded at the same timestamp (live hook vs `collect` backfill share one timestamp), and separate model/user recordings stamp now() and append new occurrences — recurrence counts them. Touchpoints: the recordFinding.ts header comment, the learning.ts module header property bullet, the findingId comment, and the recordFinding doc comment.
- R3: **The tool description stops promising blanket idempotency** (src/tools/recordFinding.ts). The description's last sentence now states that identical content recorded later appends a new occurrence and tells the model to record further evidence instead of repeating a finding. The rest of the description is unchanged.
- R4: **A test pins the corrected description** (tests/learning.test.ts). One new mock-only test: the record_finding tool description contains the new dedupe-scope sentence and contains no "idempotent" claim. Existing behavior tests are unchanged — they already test the true semantics (equal-timestamp dedupe, later-timestamp new occurrence, frozen-clock tool duplicate).
- R5: **No behavior changes anywhere.** findingId's basis, recordFinding's duplicate logic, telemetryFinding's mapping, collectTelemetry, and every CLI output string are untouched. The changed lines are comments, markdown, one model-visible description string, and one added test.

## Out of scope

- Any behavior change to the learning loop, and making the model path truly idempotent — that would suppress the separate occurrences recurrence counting depends on.
- Editing the landed harness-learning-loop spec — specs are immutable history; its R1/R3 wording claims are superseded by this spec for all living docs.
- The .shepherd/learnings/ gitignore question (open design decision, not part of this fix).
- Tool-count assertions in tests/chat.test.ts — no toolset changes here.

## Expected places

- src/loop/learning.ts
- src/tools/recordFinding.ts
- src/index.ts
- README.md
- tests/learning.test.ts

## Acceptance checks

- A1: The record_finding tool description states the true dedupe scope — identical content recorded later appends a new occurrence (recurrence counts them) — and contains no "idempotent" claim; the new mock-only test in tests/learning.test.ts pins the description.
- A2: The harvest-scope wording — the README "Other commands" paragraph, the `shepherd --help` learn entry, the cmdLearn docstring, and the learning.ts module header — describes turn-defect telemetry (failed turns plus completed turns carrying a settle reason), and no place describes the live hook or `learn collect` as failed-turn-only.
- A3: The dedupe-scope wording — the recordFinding.ts header comment, the learning.ts module-header property bullet, the findingId comment, and the recordFinding doc comment — states that ids cover the record timestamp: identical content dedupes only when recorded at the same timestamp, while separate model/user recordings stamp now() and append new occurrences that recurrence counts.
- A4: No behavior changes — findingId's basis, recordFinding's duplicate logic, telemetryFinding's mapping, collectTelemetry, and every CLI output string are untouched; the full suite, typecheck, and lint pass.

## Risks

- The record_finding description is read by the agent mid-session: wrong wording would mislead it. The corrected sentence matches tested behavior (equal-timestamp dedupe, later-timestamp new occurrence, frozen-clock tool duplicate), and the new test pins the description itself.
- Recurrence counting depends on later re-records appending new occurrences: making the model path truly idempotent would suppress them, so true idempotency is explicitly out of scope.
- The harvest/dedupe wording outside the tool description is not test-pinned (only the model-visible description is pinned, per R4) — the remaining eight touchpoints rest on review of this PR's diff, and a future docs edit could reintroduce a blanket claim.