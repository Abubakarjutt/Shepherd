# DESIGN — Docs-driven development enforcement

## Context

Shepherd already owns the enforcement points this feature needs. The interactive
loop (`runAgentTurn` in src/loop/step.ts) runs every tool call through hooks, then
the permission gate. The gate pipeline (src/gates/pipeline.ts) assembles mandated
and configured stages into evidence. The task runner (src/chat/taskRunner.ts)
builds the goal prompt for autonomous work. The change-spec machinery (src/specs)
already parses specs and loads them tamper-proof from the base ref. Docs-driven
development slots into these existing seams rather than adding new ones.

## Architecture

Three layers, each independently testable:

1. **Docset model** (src/docs/docset.ts) — the closed kind set
   PRD / DESIGN / PLAN, the required headings per kind (PRD: Problem, Goals,
   Non-Goals, Success Criteria; DESIGN: Context, Architecture, Decisions, Risks;
   PLAN: Phases, Test Plan, Completion Criteria), path helpers, and heading
   normalization. Config `require` relaxes the mandate, never invents kinds.
2. **Validation + enforcement** (src/docs/validate.ts, src/docs/enforce.ts) —
   fence-aware heading parsing, per-section content checks, docset checking
   (missing / unreadable / malformed), and `createDocsGate`: a ToolPolicy that
   blocks `write_file`/`edit_file` on source/test-classified paths while the
   docset is incomplete. Wired into the chat session and forwarded to subagent
   delegates so a delegate cannot bypass the mandate.
3. **Verification** (src/gates/stages/docs.ts) — the `docs-conformance` stage:
   check the docset from the worktree, compute code-kind changed files against
   the base ref (harness state `.shepherd/**` filtered out), and apply the
   spec-driven rule: code changed + no loaded spec is a fail. Mandated: never
   adaptively skipped, never counted in configuredGates.

Surfaces: the `docs` config section (src/config/index.ts) with validation; the
`shepherd docs init|check` CLI (src/index.ts); the task-runner goal prompt and
chat system prompt mandate phrases; `specIdForGoal` for the change-spec path.

**Mid-turn control (C1)** adds four optional seams to the same loop, so the
headless surfaces (print mode, gate fix loop, task runner) behave identically
without them:

1. **Thinking display** (src/providers/anthropic.ts) — `thinking_delta` stream
   events forward through `onThinking` on ProviderStepOptions. Display-only: the
   TUI renders them dim and capped to the last 10 lines (a pure tail-lines
   helper), and the existing stripThinking pass keeps thinking blocks out of
   persisted history and the resume transcript. The OpenAI wire protocol has no
   equivalent, so that adapter never calls the seam.
2. **Interrupt** (src/loop/step.ts) — the `interrupted` seam is checked at the
   top of every iteration (after the wall guard, before the provider call) and
   before each tool execution inside a tool_use block. When it fires mid-block,
   the remaining tools receive synthetic tool_result blocks so every tool_use
   has a matching result and history stays valid for the next model call; the
   turn settles with the new status "interrupted". Boundary-only: an in-flight
   tool is never cancelled.
3. **Steering** (src/loop/history.ts `appendSteering`) — the `takeSteering`
   seam drains user-typed texts at the iteration top, AFTER the interrupt check
   and BEFORE the provider call, into ONE user message the model sees on its
   next step (the same single-message shape as tool results).
4. **Session + TUI** (src/chat/session.ts, src/chat/tui.tsx) — the session owns
   the control state (`requestInterrupt` / `queueSteering` / `drainSteering` /
   queue-length getter; the interrupt flag resets at each `send()`), and the TUI
   accepts input while busy: Esc requests an interrupt with "applies at the next
   safe point" feedback, typed text + Enter queues steering (echoed with a
   queued marker, counted in the busy area). After a turn settles, any remaining
   queue automatically starts the next turn.

**Todo visibility (C2)** is a host-side TUI view over the existing `todo` tool
— no loop/provider/session seam changes: `src/chat/tui.tsx` reads
`session.getTodos()` through a memo keyed on session identity + history length
(the rail's context-meter pattern), so /clear (list empties), /resume (new
session) and mid-turn todo updates all reflect without an event seam. The panel
renders between the activity area and the bottom rail whenever the list is
non-empty: a done-counter header plus one row per item, styled by status
(completed ✓ green, in_progress ▶ cyan bold, pending ○ dim). Rows are
width-truncated (string-width-based, ellipsis reserving one column) so each
occupies exactly one terminal line inside the paddingX=1 Box — the panel height
is structurally computable (0 when empty, else header + N rows) and the caret
math counts those rows like the busy block's.

## Decisions

- **Block at the tool-policy seam, after hooks and before the permission gate** —
  the policy judges the final merged input and is deterministic; a hook could
  let a blocked write through, so enforcement sits below hooks.
- **Only write_file/edit_file are judged** — run_command can write too, but
  blocking it would break every build/test command; the mandate targets the
  agent's direct file edits, and the gate stage catches the rest at verification.
- **Docs-dir writes are never blocked** — otherwise the first docset write would
  deadlock: the document that unblocks the mandate could not be written.
- **checkDocSet is stateless per call** — no caching; the block lifts the moment
  the docset validates, proven by tests that scaffold docs between calls.
- **Unreadable docs are error, missing/malformed are fail** — a definitive
  violation outranks an undecidable file (mirrors spec-conformance ordering).
- **The spec-driven rule lives in docs-conformance, not spec-conformance** —
  spec-conformance judges a loaded spec; docs-conformance judges whether code
  changed without one. Both read the spec from the base ref when known (the
  tamper-proof principle, unchanged).
- **Config validation fails closed on `require: []`** — an empty list silently
  means ALL kinds in normalization; an explicit error is clearer than a surprise.
- **C1: interrupt is checked BEFORE steering at every boundary** — Esc wins:
  a pending queue survives the interrupt and starts the next turn instead of
  being consumed by a turn that never began (typed intent is never discarded).
- **C1: interrupt is boundary-only** — an in-flight provider call or tool run
  finishes first; the alternative (aborting mid-stream) would corrupt history.
  Synthetic tool_results for unrun blocks keep every tool_use matched, unlike
  guard-stop which drops collected results because the conversation ends there.
- **C1: thinking is display-only** — never persisted, never resumed; the cap
  (last 10 lines) keeps a reasoning flood from pushing the stream off screen.
- **C1: steering joins as ONE user message** — consecutive user messages are
  accepted and merged by the Anthropic API; a provider that rejects the shape
  surfaces it as provider-error rather than silently misbehaving.
- **C2: read-through memo, not an event seam** — `getTodos()` keyed on session
  identity + history length reflects /clear, /resume and mid-turn updates for
  free; an event-driven mirror would need bridge wiring and risk stale state.
- **C2: one-line rows by construction** — width-aware truncation (not wrap-
  ansi) keeps the panel height computable without re-implementing ink's wrap
  model, and nested single-line Text coloring stays safe.

## Risks

- **Heading-parser false positives** (fences, indented code, tabs) — mitigated:
  fence-aware parsing (``` and ~~~), 4-space/tab indentation is not a heading,
  normalization strips punctuation ("Non-Goals" ≡ "nongoals"); regression tests
  cover the sentinel bug class (section end must be lines.length, not heading
  count).
- **Mandate friction on doc-only repos** — docs-conformance passes when the
  docset exists and code files are zero; disabling is explicit (`docs.enabled:
  false`) and the skip evidence keeps "verified nothing" distinguishable.
- **CI bootstrap chicken-and-egg** — the spec must exist at the base ref for the
  gate to load it, so the first spec-driven PR needs the docset and spec landed
  first (two-PR landing for this very feature).
- **run_command bypass** — an agent could write via shell; accepted: the gate's
  docs-conformance still fails the PR at verification, and the tool policy's job
  is steering the agent's direct edits, not sandboxing the shell.
- **C1 interrupt latency** — Esc during a long model call or an in-flight tool
  waits for that unit to finish; the TUI says "applies at the next safe point"
  so the user is never left guessing.
- **C1 auto-continue chains** — a queue remaining after a settle starts the next
  turn; an interrupt plus typed steering yields the queue as the next turn, the
  non-destructive choice.
- **Ambiguous-width markers on CJK terminals** — ✓/▶/○ may render wider than
  string-width assumes on some terminals; cosmetic only, the same class as the
  existing ✓/✗/▸ glyphs elsewhere in the TUI.
- **Long items truncate** — content beyond the row budget is cut with an
  ellipsis; the full text remains visible in the todo tool's own rendered
  output in the transcript.