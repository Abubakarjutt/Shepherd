# learning-retrieval: bind past-run lessons to the current task

The learnings journal records findings and resolutions, and the open findings
are injected into the chat system prompt as a static known-issues list. That
list is fixed at session construction — always the same top open groups — so a
resolved lesson, or an open group outside the top five, never reaches a task it
would have helped with. This spec adds relevance retrieval: score journal
groups against the current turn's task text and bind the matching lessons to
that turn's system prompt, the way AEB (arXiv 2612.33228) binds experience to
the task at hand. Retrieval is deterministic token overlap — no model calls, no
embeddings — and the journal module stays pure.

## Goal

Make the learnings journal reach the turns it is relevant to: retrieve journal
groups matching the current task text and inject them into that turn's system
prompt, alongside the existing static known-issues injection, with a `learn
search` CLI surface for the person.

## Requirements

- R1: **Retrieval over folded groups** — `retrieveFindings(cwd, query)` in src/loop/learning.ts tokenizes the query (lowercase, split on non-alphanumerics, drop tokens under 3 chars and a fixed stopword list), scores each folded group by distinct query-token overlap against its component, summary, occurrence evidence and resolve notes, keeps scores of at least 1, ranks by score descending then lastSeen descending then identity ascending, and caps the result at an exported `RETRIEVED_MAX_GROUPS` of 3. It reads the journal tolerantly (malformed lines skipped), never throws, and makes no model calls — the module stays deterministic.
- R2: **A lessons section, deduplicated against the static injection** — `retrievedLessonsSection(cwd, query)` renders "# Lessons from past runs (retrieved for this task)" with state tags and resolve notes for retrieved groups, within an exported `RETRIEVED_MAX_CHARS` budget of 800 with a truncation tail line, skipping identities already covered by `knownIssuesSection` (the top `KNOWN_ISSUES_MAX_GROUPS` open groups) so the prompt carries each finding once; it returns null for an empty query, an unreadable or empty journal, or nothing retrieved, and never throws.
- R3: **Per-turn binding in chat** — `send()` in src/chat/session.ts scores the turn's expanded text and appends the lessons section to that turn's system prompt (both the plan phase and the plan-approved continuation re-issue), recomputed on every send; the section is never persisted into message history. `shepherd task` goals flow through `send()` and need no runner change.
- R4: **`shepherd learn search <query>`** — src/index.ts prints ranked matches (score, state, kind, component, summary, ids, resolve notes); a missing or empty query prints the usage line and exits `EXIT_CONFIG_ERROR`. The help text and the `learn` usage line gain `search`.
- R5: **Docs** — README.md documents `learn search` and the per-turn retrieval beside the existing `shepherd learn` section; no heading loses its content.
- R6: **New tests only** — retrieval, section rendering, CLI and per-turn binding are covered by NEW test blocks in tests/learning.test.ts and tests/chat.test.ts (fresh tmpdir journals, MockProvider, runCli for the CLI; zero live API calls). No existing test is edited.

## Out of scope

- Model- or embedding-based retrieval, and any model call in the retrieval path.
- Changes to the static `knownIssuesSection` injection or its caps.
- Scoring steering messages, plan feedback, or harness-written continuation prompts beyond the turn text already passed to `send()`.
- Retrieval for the task-tool subagent prompts or non-chat harness paths.
- Config toggles or tunable retrieval parameters beyond the two exported caps.
- Parametric learning (ReTTT-style LoRA updates).

## Expected places

- src/loop/learning.ts
- src/chat/session.ts
- src/index.ts
- tests/learning.test.ts
- tests/chat.test.ts
- README.md

## Acceptance checks

- A1: `retrieveFindings` returns matching groups ranked by token overlap, capped at 3, and returns an empty list for an empty query, a missing journal, or a journal of only malformed lines without throwing.
- A2: `retrievedLessonsSection` renders the lessons header with state tags and resolve notes, skips identities the static known-issues injection already carries, stays within 800 chars, and returns null when nothing is retrieved.
- A3: a chat turn whose task text matches a resolved finding carries "# Lessons from past runs (retrieved for this task)" in the provider's system prompt; a turn whose text matches nothing carries no lessons section; the section appears in message history nowhere.
- A4: `shepherd learn search <query>` prints ranked matches, and with no query prints usage and exits `EXIT_CONFIG_ERROR`; the help text lists `search`.
- A5: `bun run test`, `bun run typecheck` and `bun run lint` pass with the new tests; the full suite shows no failures.

## Risks

- Token overlap is coarse: a short task text can match a group on one incidental word. The score-1 threshold, the 3-group cap and the known-issues dedupe bound the noise, and the section stays within 800 chars.
- Retrieval reads and tokenizes the journal on every send; the journal is small and the work deterministic, so per-turn cost stays negligible.
- A resolved lesson whose note is stale could mislead a turn; the section tags every line with its state and occurrence count so the model can weigh it.