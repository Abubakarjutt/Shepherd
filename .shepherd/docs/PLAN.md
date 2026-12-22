# PLAN — Docs-driven development enforcement

## Phases

1. **Docset model + validation** — docset.ts (kinds, headings, paths,
   normalization) and validate.ts (fence-aware heading parse, section content
   checks, checkDocSet missing/unreadable/malformed).
2. **Enforcement seam** — enforce.ts createDocsGate (ToolPolicy over file
   writes), wired into ChatSession, subagent delegates, and runAgentTurn's
   toolPolicy option (after hooks, before the permission gate).
3. **Verification stage** — gates/stages/docs.ts docs-conformance plus pipeline
   wiring (mandated; disabled contributes skip evidence) and the config docs
   section validation.
4. **Surfaces** — `shepherd docs init|check` CLI, task-runner goal-prompt
   mandate, chat system-prompt rules, specIdForGoal slug.
5. **Dogfood + land** — this docset and the change spec committed first
   (bootstrap PR), then the feature PR reviewed against the spec loaded from
   the base ref.
6. **C1 mid-turn control** — providers (`onThinking` seam, `thinking_delta`
   drain) → loop (`interrupted` / `takeSteering` seams, `appendSteering`,
   synthetic tool_results, "interrupted" status) → session (control state,
   flag reset per send) → TUI (busy input, thinking render, queue indicator,
   caret height math, auto-continue).
7. **C2 todo visibility** — TUI panel only: pure helpers (`TODO_MARKERS`,
   width-aware truncation, `todoPanelRows` / `todoPanelHeader` /
   `todoPanelLines`), memoized `getTodos()` read, caret height math, styled
   render between the activity area and the bottom rail.
8. **C3 multimodal attachments** — src/chat/images.ts loader (path resolution
   against cwd, 5 MiB cap, case-insensitive extension → media_type map, base64
   encoding, `AttachmentError`, `validateImageBlocks`, `IMAGE_TOKEN_ESTIMATE`)
   → `Session.send()` fourth-parameter seam (fail-closed validation before the
   history push, images-ahead-of-text content) → `estimateTokens` fixed-
   constant image accounting (payload-size independent, exact K × constant
   delta) → TUI (`/attach`, `📎` indicator line + caret math, snapshot-consume
   per send, `/clear` + `/resume` clearing). Persistence round-trips verbatim
   with no changes; the OpenAI boundary rejects image blocks (existing pin).
9. **C4 background jobs** — src/chat/jobs.ts registry (detached `sh -c` spawn,
   sequential ids, tail-keeping 16k output buffer + truncated flag, exit
   watcher, SIGTERM→SIGKILL escalation kill, bounded idempotent dispose,
   oldest-first retention prune past 32, 8-concurrent cap, honest errors that
   never throw) → tools/index.ts (`run_command.run_in_background` optional
   property + launch branch where `timeout_ms` does not apply; `jobs`
   list/output/kill tool; both surfaces only when the registry is wired —
   otherwise strict schema validation fails closed) → session.ts
   (`ChatSessionOptions.jobs` optional, exported `CHAT_SANDBOX`) → tui.tsx
   (`ChatLaunchOptions.jobs`) → index.ts (`cmdChat` builds one registry per
   chat process, `await jobs.dispose()` before MCP teardown). Jobs are process
   state: interrupts leave them running; one shared registry is visible across
   sessions.

## Test Plan

- tests/docs.test.ts — pure model (kinds, headings, normalization), fence-aware
  heading parsing, section validation including the lines.length sentinel
  regression, checkDocSet I/O (missing/malformed/unreadable), the gate policy
  (block/allow/unblock, docs-dir never blocked, non-write tools unjudged), and
  the docs-conformance stage over real git fixtures.
- tests/config.test.ts — docs section defaults, normalization, and every
  validation error (non-boolean enabled, unsafe dir, empty require, unknown
  kind, non-array, unknown keys).
- tests/step.test.ts — the toolPolicy seam over the real runAgentTurn: source
  write blocked while incomplete, docs-dir write allowed, non-write tools
  unjudged, write unblocked after scaffolding.
- tests/cli.test.ts — docs init (idempotent, never overwrites), docs check
  (pass/fail exit codes, malformed detection, enabled:false skip, usage).
- tests/pipeline.test.ts — docs disabled contributes skip evidence and never a
  configured gate.
- tests/taskRunner.test.ts + tests/specs.test.ts — goal-prompt mandate phrases
  (present by default, absent when disabled) and the spec-id slug rules.
- tests/providers.test.ts + tests/openai-provider.test.ts — `thinking_delta`
  reaches `onThinking` alongside `text_delta`; the drain fires with only
  `onThinking` set; iterator-less streams skip safely; the OpenAI path never
  calls the seam (plain and streaming).
- tests/step.test.ts — interrupt at the iteration top (provider never called),
  interrupt between tool blocks (in-flight tool runs, the rest get synthetic
  results, history valid), steering drains as ONE user message at the next
  boundary, interrupt wins over steering (drain never runs), `onThinking`
  forwarding and its absence without the seam.
- tests/chat.test.ts — `requestInterrupt` mid-turn settles "interrupted", the
  flag resets at `send()` start, the queue survives an interrupt and drains,
  `queueSteering` injection, `onThinking` passthrough, thinking never persisted.
- tests/tui-midturn.test.ts — `tailLines` cap, `busyBlockLines` wrap math
  (inner width cols - 2), `caretPosition` `aboveCount` (the caret tracks the
  input line while busy; the default preserves the idle geometry).
- tests/tui-todo.test.ts — status markers, header done counter + width-aware
  truncation, the one-line row guarantee across pathological widths,
  emoji/wide-char visual-width truncation, whitespace flattening, structural
  panel height.
- tests/images.test.ts — loader fixtures (relative/absolute paths, every
  supported extension case-insensitively, missing/directory/oversized/empty/
  no-extension rejections with honest errors), formatBytes bands, the
  validator's malformed-shape table with `attachments[i]` index reporting, and
  the never-throws contract.
- tests/chat-images.test.ts — the send() seam: images ahead of the text in
  queue order, the provider receives blocks intact, no/empty attachments keep
  the plain-string content, malformed blocks fail closed (history untouched,
  provider never called, first violation reported), and the JSONL
  round-trip carries image blocks verbatim into the next turn.
- tests/compaction.test.ts (C3 section) — payload-size independence, the exact
  K × IMAGE_TOKEN_ESTIMATE delta, the JSON fast path preserved for image-free
  messages, no threshold spike at max attachment size, and image survival
  through the clearing pass, clip/remove, text-only, merge, verbatim tail, and
  replacement building.
- tests/tui-attach.test.ts — evaluateAttach outcomes (feedback + block on
  success, honest error + null on every rejection), the one-line indicator
  guarantee across pathological widths with ellipsis, and structural height
  (0 empty / 1 otherwise).
- The OpenAI image-rejection pin already exists in tests/openai-provider.test
  .ts ("throws loudly on unsupported history block types") — no new test.
- tests/jobs.test.ts — registry lifecycle: incrementing ids, merged
  stdout+stderr, non-zero exit as data, tail-keeping buffer + truncated flag,
  kill + finishedAt stamp, SIGTERM→SIGKILL escalation (a trap-ignoring loop),
  honest errors for unknown ids / empty command / finished-kill / the
  8-job cap, bounded idempotent dispose, oldest-first retention prune past 32,
  and the docker-sandbox refusal.
- tests/chat-jobs.test.ts — the wiring seams: the jobs tool + run_in_background
  property present when wired, absent + strictly rejected when unwired (schema
  level and loop-level tool errors), mock-turn launch returning the job id
  immediately, timeout_ms ignored for background launches, jobs-tool validation
  (action / task_id / unknown job), list + kill formatting, two sessions
  sharing one registry, mid-turn interrupt leaving jobs running, and kill
  through the tool loop.

## Completion Criteria

- `bun run typecheck` clean and `bun run test` fully green (no regressions).
- `shepherd docs check` passes on this repo's own docset (dogfood).
- This feature's PR passes the shepherd-gate check with verdict pass — the gate
  judging the docs-driven feature itself, from the base ref.
- The C1 PR passes the shepherd-gate check with verdict pass against spec
  mid-turn-control loaded from the base ref (acceptance checks A1–A4).
- The C2 PR passes the shepherd-gate check with verdict pass against spec
  todo-visibility loaded from the base ref (acceptance checks A1–A4).
- The C3 PR passes the shepherd-gate check with verdict pass against spec
  multimodal loaded from the base ref (acceptance checks A1–A5: full
  `bun run test` + typecheck green, mock providers only, zero live API calls).
- The C4 PR passes the shepherd-gate check with verdict pass against spec
  background-tasks loaded from the base ref (acceptance checks A1–A6: full
  `bun run test` + typecheck green, mock providers only, zero live API calls).