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

## Completion Criteria

- `bun run typecheck` clean and `bun run test` fully green (no regressions).
- `shepherd docs check` passes on this repo's own docset (dogfood).
- This feature's PR passes the shepherd-gate check with verdict pass — the gate
  judging the docs-driven feature itself, from the base ref.