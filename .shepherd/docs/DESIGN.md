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