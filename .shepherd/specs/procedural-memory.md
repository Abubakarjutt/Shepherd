# procedural-memory: distill reusable procedures from what worked

The learnings journal records findings — declarative knowledge of what went
wrong — and retrieves them by task text. But it never consolidates PROCEDURAL
knowledge: the reusable approach that fixed a class of problem, or the strategy
that made a run succeed. WASP-Mem (arXiv 2611.04003) shows that agent-organized
procedural memory — distilling execution and feedback into reusable actions —
beats rigid schemas and lets an agent learn continually without training. This
spec adds a procedures journal: the harness records reusable procedures (when to
apply them, and the approach), retrieves them by task text, and binds them to
the turn's system prompt alongside the retrieved lessons. The agent records its
own procedures through a tool (WASP-Mem's agent-driven organization); retrieval
is deterministic token overlap — no model calls, no embeddings — and the journal
module stays pure.

## Goal

Give the harness procedural memory: record reusable procedures distilled from
what worked, retrieve the procedures relevant to the current task, and bind them
to that turn's system prompt beside the retrieved lessons, with a `learn
procedure` CLI surface for the person.

## Requirements

- R1: **Procedures journal** — `.shepherd/learnings/procedures.jsonl`, append-only, content-derived ids ("PR-" + a sha256 prefix covering task, approach, source, sessionId and timestamp). `procedureId(input)` derives the id; `recordProcedure(cwd, input)` appends a `ProcedureRecord` {id, at, source, task, approach, sessionId?} and reports an existing record as a duplicate when identical content lands at the same timestamp; `readProcedures(cwd)` reads tolerantly (malformed lines skipped and counted, never thrown). No model calls — the module stays deterministic.
- R2: **record_procedure tool** — src/tools/recordProcedure.ts exports `createRecordProcedureTool(cwd, sessionId)`, a model-facing ToolExecutor (source "model", session provenance) with a strict schema {task, approach}, both required, `additionalProperties: false`. `task` names the situation the procedure applies to; `approach` is the reusable strategy. Length caps are enforced in the tool (the shared validator does not check them); failures return isError results, never thrown. It is wired on the ChatSession toolset beside record_finding in src/chat/session.ts.
- R3: **Retrieval and section** — `retrieveProcedures(cwd, query)` in src/loop/learning.ts tokenizes the query with the existing `tokenize`, scores each procedure by distinct token overlap against its task and approach, keeps scores of at least 1, ranks by score descending then `at` descending, and caps the result at an exported `PROCEDURES_MAX_GROUPS` of 3. `proceduresSection(cwd, query)` renders "# Procedures from past runs (retrieved for this task)" within an exported `PROCEDURES_MAX_CHARS` budget of 600 with a truncation tail line. Both read tolerantly, never throw, and retrieve nothing for an empty query, a missing journal, or a malformed-only journal.
- R4: **Per-turn binding in chat** — `send()` in src/chat/session.ts appends the procedures section to that turn's system prompt (both the plan phase and the plan-approved continuation re-issue), recomputed on every send; the section is never persisted into message history. `shepherd task` goals flow through `send()` and need no runner change.
- R5: **`shepherd learn procedure <record|list|search>`** — src/index.ts records a manual procedure (`--task`, `--approach`), lists recorded procedures, and prints ranked `search` matches (score, task, approach, ids). A missing subcommand, or a missing/empty search query, prints the usage line and exits `EXIT_CONFIG_ERROR`. The `learn` help text gains the `procedure` subcommand.
- R6: **Docs** — README.md documents the procedures journal, the record_procedure tool, and `learn procedure` beside the existing learnings section; no heading loses its content.
- R7: **New tests** — the journal, tool, retrieval, section, CLI and per-turn binding are covered by NEW test blocks in tests/learning.test.ts and tests/chat.test.ts (fresh tmpdir journals, MockProvider, runCli for the CLI; zero live API calls).
- R8: **Changes existing tests:** `tests/chat.test.ts` — the two exact tool-count assertions change (14 → 15 with record_procedure in the session toolset, 15 → 16 with the question seam); no other existing test line changes.

## Out of scope

- Model- or embedding-based retrieval, and any model call in the retrieval path.
- Automatic distillation or trace-mining from session logs — the agent or the person records procedures explicitly; this spec does not mine execution traces.
- Wiki-page organization, interlinking, or agent-driven deduplication beyond WASP-Mem's source inspiration.
- Changes to the findings journal, the static known-issues injection, or learning-retrieval.
- A resolve/lifecycle for procedures — they are append-only records, never resolved or folded into recurrence groups.
- Config toggles or tunable parameters beyond the two exported caps.
- Parametric learning (ReTTT-style LoRA updates).

## Expected places

- src/loop/learning.ts
- src/tools/recordProcedure.ts
- src/chat/session.ts
- src/index.ts
- tests/learning.test.ts
- tests/chat.test.ts
- README.md

## Acceptance checks

- A1: `recordProcedure` appends with a "PR-" id; identical content at the same timestamp reports the existing record as a duplicate; `readProcedures` skips malformed lines and counts them without throwing.
- A2: the record_procedure tool validates its input, enforces the length caps, returns isError on a bad input rather than throwing, and records source "model" with session provenance.
- A3: `retrieveProcedures` returns matching procedures ranked by token overlap, capped at 3, and returns an empty list for an empty query, a missing journal, or a malformed-only journal without throwing.
- A4: `proceduresSection` renders the procedures header within 600 chars with a truncation tail, and returns null when nothing is retrieved.
- A5: a chat turn whose task text matches a procedure carries "# Procedures from past runs (retrieved for this task)" in the provider's system prompt; a turn matching nothing carries no procedures section; the section appears in message history nowhere.
- A6: `shepherd learn procedure record|list|search` records, lists and searches; a missing subcommand or empty search query prints usage and exits `EXIT_CONFIG_ERROR`; the help text lists `procedure`.
- A7: `bun run test`, `bun run typecheck` and `bun run lint` pass with the new tests plus the declared count updates in tests/chat.test.ts; the full suite shows no failures.

## Risks

- Token overlap is coarse: a short task text can match a procedure on one incidental word. The score-1 threshold and the 3-procedure cap bound the noise, and the section stays within 600 chars.
- A model-recorded procedure can be low-quality, redundant, or stale; the section tags each entry and caps the count, and the person can review them via `learn procedure list`.
- Retrieval reads and tokenizes the journal on every send; the journal is small and the work deterministic, so per-turn cost stays negligible.