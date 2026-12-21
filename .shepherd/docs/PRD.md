# PRD — Docs-driven development enforcement

## Problem

Shepherd's verification core decides what ships, but nothing in the harness decides
whether the work was ever specified. Agents (and people) start editing code before
the problem, the design, and the plan exist on paper — "code without a spec is
guessing" (Osmani's agent-skills phases DEFINE → PLAN → BUILD → VERIFY; Kiro's
requirements/design/tasks trio; GitHub Spec-Kit). The consequences are observable:
work proceeds from intent alone, reviews have nothing to check conformance against,
and a task runner that decomposes a goal has no document to decompose *from*.

Today the only spec-shaped artifact is the optional change spec (G0): a PR may name
one, and review judges prose compliance when it is loaded — but nothing requires a
spec, nothing requires design or planning documents, and nothing stops the first
`write_file` from happening before any document exists.

## Goals

- Require a **docset** — PRD.md, DESIGN.md, PLAN.md — under `.shepherd/docs/`
  before any source or test file is written, with structural validation (required
  headings, non-empty sections) rather than existence alone.
- Enforce it **deterministically in the harness**: a tool policy blocks
  `write_file`/`edit_file` on source/test-classified paths while the docset is
  missing or malformed, and never blocks writes inside the docs dir (no deadlock).
- Enforce it **in verification**: a mandated `docs-conformance` gate stage that
  runs on every gate, checks the docset from the worktree, and applies the
  spec-driven rule — code changes require a loaded change spec.
- Make the mandate **config-driven but closed**: `docs.enabled`, `docs.dir`,
  `docs.require` (subset of PRD/DESIGN/PLAN — config relaxes, never invents).
- Give the agent surfaces the mandate in their prompts: the `shepherd task` goal
  prompt and the chat system prompt carry docs-first + test-driven rules.
- Provide `shepherd docs init|check` for scaffolding and validation.

## Non-Goals

- Not a documentation generator or template library — the harness validates
  structure, not prose quality (that stays with review criteria).
- Not adaptive gate selection — docs-conformance is mandated and never skipped.
- Not enforcing docset content semantics (no judging of "is this a good PRD").
- Not changing the change-spec format or the base-ref tamper-proof loading rule.
- Not requiring docs for harness-state writes: `.shepherd/**` is never blocked
  and never counts as product code.

## Success Criteria

- `shepherd docs check` exits 0 on a well-formed docset, 1 with named problems on
  missing/malformed docs, and respects `docs.enabled: false`.
- A gate run with code changes and no loaded change spec fails docs-conformance
  with an actionable reason (SHEPHERD_SPEC or a `Spec:` PR-description line).
- The chat/task tool policy blocks source writes before the docset validates and
  unblocks them after — proven by tests over the real `runAgentTurn` seam.
- `bun run test` and `bun run typecheck` pass on the full suite.