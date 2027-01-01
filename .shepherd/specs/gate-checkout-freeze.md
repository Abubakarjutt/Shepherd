# gate-checkout-freeze

## Goal

Command stages (tests, lint, typecheck, build, advanced-tests) mutate the live working tree, and five read-only stages (coverage, spec-conformance, docs-conformance, ai-review, property-generation) recompute verdict-relevant artifacts from that tree afterward — so command-stage mutations leak into later verdicts. Capture the verdict-relevant artifacts at pipeline start, judge them in the read-only stages, and detect post-command-stage mutations so a stale or dirtied checkout cannot silently shape a verdict.

## Requirements

- R1: Capture verdict-relevant artifacts (diffText, changedLines, changedFiles) at pipeline start, before any command stage runs, when baseRef is present. Store them as a FrozenArtifacts snapshot.
- R2: Pass frozen artifacts to read-only stages (coverage, spec-conformance, docs-conformance, ai-review, property-generation) via optional fields (frozenChangedLines, frozenChangedFiles, frozenDiffText). When present, stages judge the frozen snapshot instead of recomputing from the live tree.
- R3: After command stages, re-compute the same artifacts and compare against the frozen snapshots. If they differ (text, file counts, line sets), route to needs-human with checkout-freeze error evidence (fail-closed). The frozen snapshots are still used by read-only stages, so their verdicts remain coherent.
- R4: Mutation detection compares verdict-relevant artifacts (not raw porcelain), avoiding false positives on gitignored build artifacts. Git's gitignore semantics already exclude these from diff/computeChangedFiles.
- R5: Frozen-artifact options are strictly optional. When baseRef is absent or frozen is undefined, stages compute from cwd/baseRef exactly as before — no existing call site breaks.
- R6: Add regression tests for backward compatibility (stages called without frozen options behave as before) and mutation detection (command that dirties the tree triggers error; gitignored artifacts do not).
- R7: Changes existing tests: `tests/open-items.test.ts` — the sensitive-path case whose command resets HEAD now also trips mutation detection; its expectation changes to the mutation reason. No other existing test line changes.

## Out of scope

- Changing how command stages run (they still mutate the live tree — that's their job).
- Changing how read-only stages compute artifacts when frozen is absent (backward compat).
- Detecting mutations in stages that run BEFORE command stages (test-integrity runs first, protected).
- Routing specific mutation types to specific handlers (all mutations route to needs-human uniformly).

## Expected places

- src/gates/pipeline.ts
- src/gates/stages/coverage.ts
- src/gates/stages/aireview.ts
- src/gates/stages/propertygen.ts
- src/gates/stages/specconformance.ts
- src/gates/stages/docs.ts
- src/types.ts
- tests/pipeline.test.ts
- tests/open-items.test.ts

## Acceptance checks

- A1: Pipeline captures FrozenArtifacts when baseRef is present; logs "checkout-freeze: capturing verdict-relevant artifacts".
- A2: Read-only stages accept frozen artifacts and judge them when present; compute from cwd when absent.
- A3: Mutation detection runs after command stages; re-computes artifacts and compares against frozen; routes to needs-human on mismatch.
- A4: Gitignored build artifacts (node_modules/, *.log, generated files) do NOT trigger false-positive mutation detection.
- A5: Existing tests pass except the declared open-items change; new tests cover freeze capture, mutation detection, and gitignored-artifact exclusion.

## Risks

- Risk 1 (false positives): comparing raw git status --porcelain before/after command stages flags legitimate build artifacts (gitignored files, generated code) as mutations. Fixed by comparing verdict-relevant artifacts instead — git already excludes gitignored files from porcelain, diff, and computeChangedFiles.
- Risk 2 (backward compatibility): making frozen-artifact options required breaks existing call sites. Fixed by making them strictly optional with backward-compatible defaults — when absent, each stage computes from cwd/baseRef exactly as today.