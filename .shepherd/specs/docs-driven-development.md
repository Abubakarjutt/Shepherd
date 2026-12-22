# Docs-driven development enforcement

## Goal

Enforce documentation-first, spec-driven, test-driven development in Shepherd: a
validated PRD/DESIGN/PLAN docset must exist before source or test edits, code
changes require a loaded change spec at verification time, and the agent surfaces
carry the docs-first and test-driven mandate — all deterministic, fail-closed,
and configurable.

## Requirements

- R1: A docset model with a closed kind set PRD/DESIGN/PLAN and required headings per kind (PRD: Problem, Goals, Non-Goals, Success Criteria; DESIGN: Context, Architecture, Decisions, Risks; PLAN: Phases, Test Plan, Completion Criteria), under a configurable directory defaulting to .shepherd/docs.
- R2: Fence-aware heading validation that checks each required heading exists and carries at least one non-empty content line; docset problems classify as missing, unreadable (fail-closed error), or malformed.
- R3: A deterministic tool policy that blocks write_file/edit_file on source/test-classified paths while the docset is missing or malformed, never blocks paths under the docs directory, and leaves non-write tools unjudged; wired into the chat session and forwarded to subagent delegates.
- R4: A mandated docs-conformance gate stage that runs on every gate (never adaptively skipped, never counted in configuredGates): a docset structural check plus the spec-driven rule — code-kind changed files against the base ref (harness state filtered out) with no loaded change spec is a fail with an actionable reason naming SHEPHERD_SPEC or the `Spec:` PR-description line.
- R5: A docs config section (enabled, dir, require) with closed-set validation — require is a subset of the known kinds, an empty list is rejected, dir must be a safe relative path; defaults mandate all three kinds.
- R6: `shepherd docs init|check` CLI — an idempotent scaffold that never overwrites existing docs, and structural validation with JSON output and exit codes (0 pass, 1 problems, 3 usage/config errors), respecting docs.enabled false.
- R7: The task-runner goal prompt and chat system prompt carry docs-first and test-driven mandate phrases when docs are enabled, and drop them when disabled.
- R8: A deterministic goal-to-spec-id slug (specIdForGoal) naming the change-spec path the task writes.

## Out of scope

- Third-party code under research clones (read-only analysis, never executed)
- npm publish workflow (held pending authentication)
- LSP suite, Seatbelt sandbox, plugins, custom slash commands, session fork, provider OAuth, themes (deferred items)
- Changing the change-spec format or the base-ref tamper-proof loading rule

## Expected places

- src/docs/**
- src/gates/**
- src/chat/**
- src/config/**
- src/index.ts
- src/loop/**
- src/specs/**
- src/types.ts
- tests/**
- README.md

## Acceptance checks

- A1: `shepherd docs check` exits 0 on a well-formed docset and exits 1 naming missing/malformed problems; `docs init` is idempotent and never overwrites existing docs.
- A2: A gate run whose base ref is known, with code-kind changes and no loaded change spec, fails docs-conformance with a reason naming SHEPHERD_SPEC or the `Spec:` PR-description line.
- A3: The tool policy blocks a source write while the docset is incomplete, allows docs-directory writes (no deadlock), leaves non-write tools unjudged, and unblocks source writes once the docset is well-formed — proven over the real runAgentTurn seam.
- A4: The full suite (`bun run test`) and `bun run typecheck` pass, and this feature's own PR passes the shepherd-gate check with verdict pass.

## Risks

- Heading-parser false positives on fences and indented code — mitigated by fence-aware parsing and normalization regression tests.
- run_command can still write files — accepted: the verification stage catches it at the gate; the tool policy steers direct edits.
- CI bootstrap: the spec must exist at the base ref before a spec-driven PR can pass — this feature lands as a bootstrap PR (docset + spec) followed by the feature PR.