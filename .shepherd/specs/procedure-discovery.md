# procedure-discovery: mining recurring tool sequences from session logs

The procedural-memory journal grows only when the model chooses to call record_procedure or a person records an approach manually — the harness's own observed behavior never feeds it, even when the same tool sequence repeats across sessions for similar tasks. Research on recurring-task discovery (Recurring-task discovery, 2026; Voyager, 2023) shows that mining repeated action sequences from execution traces and promoting them into reusable skills is a deterministic, model-free way to grow procedural memory. This spec adds discoverProcedures: mine the session logs for contiguous tool-call windows that appear in two or more distinct sessions, derive each candidate's task from the most recent observing session's own intent text, and record the strongest candidates as procedures with source "telemetry" through `shepherd learn discover`. No model calls — the mining is pure window counting.

## Goal

Grow procedural memory from observed behavior: deterministically mine the session logs for recurring tool-call sequences across distinct sessions and record the strongest candidates as procedures, without model calls.

## Requirements

- R1: **discoverProcedures(cwd)** — in src/loop/learning.ts, scan every *.jsonl session log in sessionsDir(cwd) tolerantly (missing directory, unreadable files and malformed lines are skipped, never thrown). Per session: sessionId is the file-name stem; tools are the ordered tool names taken from message events whose content is an array — blocks with type "tool_use" and a non-empty string name; startedAt is the at string of the session.start event ("" when absent); intent is the trimmed entry.text of the FIRST session.intent event in file order carrying an object entry with a non-empty string text ("" when none). Mine contiguous windows of exactly DISCOVER_NGRAM (3) tool names over each session's tool list; the window key is the names joined with " → "; a key is a candidate when observed in DISCOVER_MIN_SESSIONS (2) or more DISTINCT sessions. Rank candidates by distinct-session count desc, then occurrences desc, then key asc; keep the top DISCOVER_MAX (5). Each candidate's task derives from the most recently started OBSERVING session (startedAt desc, sessionId asc tie-break): its intent trimmed and sliced to DISCOVER_TASK_MAX (200) characters; empty falls back to "recurring tool sequence". Returns an exported DiscoverResult { candidates, totalCandidates } where each candidate is { approach (the window key), task, sessions (sorted asc), occurrences } and totalCandidates counts every key meeting the threshold before the cap.
- R2: **Procedure source "telemetry"** — the exported ProcedureSource union and PROC_SOURCES gain "telemetry", so parseProcedure validates telemetry-sourced records and they round-trip through readProcedures. The record_procedure tool is unchanged — its schema still takes only task and approach and hardcodes source "model".
- R3: **CLI `shepherd learn discover`** — src/index.ts runs discovery between the audit and list handlers. A corpus with zero candidates prints `procedure discovery: no recurring tool sequences found` and exits 0. Otherwise it prints the summary `procedure discovery: N recorded · N already covered · N beyond cap` (beyond cap = totalCandidates − kept candidates), then one line per kept candidate: a newly recorded one prints `recorded <id> — <approach> (<n> sessions)`; one whose approach string already exists in the procedures journal (any source) prints `already covered — <approach>` and is not recorded again. Recording goes through recordProcedure with source "telemetry" and the derived task and approach (no sessionId — the candidate spans sessions). The usage line becomes `shepherd learn [collect|audit|discover|list|search|record|resolve|procedure]`, the usage fallback matches it, and the learn help text gains the discover description while preserving every asserted phrase verbatim.
- R4: **Docs** — README.md documents `learn discover` beside the existing learn commands; no heading loses its content.
- R5: **Tests** — mining (the two-session threshold with a one-session rejection, the exactly-3-name window and the verbatim " → " join, ranking with tie-breaks, the cap of 5 with the beyond-cap count, task derivation from the most recent observing session's intent with the fallback and the 200-character slice, tool_use extraction excluding non-tool_use blocks, string content and non-string names, malformed lines and files tolerated) and the CLI (the no-candidates line, the summary with recorded/covered lines and exit 0, the dedupe against an existing approach string, the usage line naming discover) are covered by NEW test blocks in tests/learning.test.ts reusing the existing freshDir/writeSessionLog/runCli helpers; zero live API calls. Every changed help-prose line is covered by a verbatim assertion.
- R6: **Changes to existing tests:** the two existing verbatim usage-string assertions in tests/learning.test.ts — the learn help test and the usage-fallback test — change from "[collect|audit|list|search|record|resolve|procedure]" to "[collect|audit|discover|list|search|record|resolve|procedure]"; no other existing test line changes.

## Out of scope

- Automatic recording during a live session — discovery is an explicit CLI command; the harness never mines on its own.
- Longer n-grams, overlapping or non-contiguous windows — exactly-3 contiguous tool names only.
- Semantic task writing — the task is the observing session's own intent text, never model-written prose.
- Auditing the procedures journal — journal-trust's audit covers findings.jsonl; procedures get the same treatment in a later iteration.
- Report integration — discovery surfaces through the CLI only, not the deterministic report.
- Changes to record_procedure, record_finding, retrieval, known-issues injection, or the live telemetry hook.

## Expected places

- src/loop/learning.ts
- src/index.ts
- tests/learning.test.ts
- README.md

## Acceptance checks

- A1: discoverProcedures returns only window keys observed in two or more distinct sessions, ranked by sessions desc, occurrences desc, key asc, capped at 5 with totalCandidates reported; the task comes from the most recently started observing session's intent (trimmed, sliced to 200) with the "recurring tool sequence" fallback; malformed lines and files are skipped and the function never throws.
- A2: `shepherd learn discover` prints the no-candidates line on an empty corpus, otherwise the summary and one line per kept candidate (recorded with id and session count; already covered without recording again) and exits 0; recording uses source "telemetry" and parseProcedure accepts it; the usage line and help text list discover and preserve "(record_finding), and manual records" and "procedure <record|list|search>" verbatim.
- A3: the record_procedure tool schema is unchanged (task/approach only, source stays "model"); a discovered procedure round-trips through readProcedures and appears in `learn procedure list`.
- A4: README documents `learn discover` beside the existing learn commands.
- A5: `bun run test`, `bun run typecheck`, `bun run lint` pass; the only existing-test changes are the two declared usage-string assertions.

## Risks

- Session logs are local-only and not versioned: a fresh clone mines nothing and discover reports no recurring sequences honestly.
- Tool-name n-grams capture structure, not meaning: two sessions sharing a window may have been doing different work — the task line names the most recent observing session's intent so a person can judge a recorded procedure before trusting it.
- Discovery can record a procedure for a sequence the model never intended as reusable — the source "telemetry" and the per-candidate output make the provenance explicit; procedures are append-only, so a person judges rather than trusts blindly.
- Mining reads every session log on every run; logs are few and small, and the work is deterministic and local, so cost stays negligible.