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

## Completion Criteria

- `bun run typecheck` clean and `bun run test` fully green (no regressions).
- `shepherd docs check` passes on this repo's own docset (dogfood).
- This feature's PR passes the shepherd-gate check with verdict pass — the gate
  judging the docs-driven feature itself, from the base ref.
- The C1 PR passes the shepherd-gate check with verdict pass against spec
  mid-turn-control loaded from the base ref (acceptance checks A1–A4).
- The C2 PR passes the shepherd-gate check with verdict pass against spec
  todo-visibility loaded from the base ref (acceptance checks A1–A4).