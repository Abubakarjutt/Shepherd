# gate-checkout-freeze

## Problem

The gate pipeline runs command stages (tests, lint, typecheck, build, advanced-tests) that mutate the live working tree — they can install dependencies, build artifacts, rewrite files, or otherwise dirty the checkout. Five read-only stages run AFTER command stages: coverage, spec-conformance, docs-conformance, ai-review, and property-generation. These stages recompute verdict-relevant artifacts (diff, changed lines, changed files) from the live working tree, so command-stage mutations leak into later verdicts. A build that writes files can make a docs-only change look like a code change; a test that rewrites HEAD can hide sensitive-path changes; a lint --fix can alter the diff the AI review judges.

Two risks emerged from the scoped spec:

**Risk 1 (false positives)**: Comparing raw `git status --porcelain` before/after command stages flags legitimate build artifacts (gitignored files, generated code) as mutations. The fix is to compare verdict-relevant artifacts instead — git already excludes gitignored files from `porcelain`, `diff`, and `computeChangedFiles` (which uses `ls-files --others --exclude-standard`).

**Risk 2 (backward compatibility)**: Making frozen-artifact options required breaks existing call sites. The fix is to make them strictly optional with backward-compatible defaults — when absent, each stage computes from cwd/baseRef exactly as today.

## Requirements

- R1: Capture verdict-relevant artifacts (diffText, changedLines, changedFiles) at pipeline start, BEFORE any command stage runs, when baseRef is present. Store them as a FrozenArtifacts snapshot.
- R2: Pass frozen artifacts to read-only stages (coverage, spec-conformance, docs-conformance, ai-review, property-generation) via optional fields (frozenChangedLines, frozenChangedFiles, frozenDiffText). When present, stages judge the frozen snapshot instead of recomputing from the live tree.
- R3: After command stages, re-compute the same artifacts and compare against the frozen snapshots. If they differ (text, file counts, line sets), route to needs-human with checkout-freeze error evidence (fail-closed). The frozen snapshots are still used by read-only stages, so their verdicts remain coherent.
- R4: Mutation detection compares verdict-relevant artifacts (not raw porcelain), avoiding false positives on gitignored build artifacts. Git's gitignore semantics already exclude these from diff/computeChangedFiles.
- R5: Frozen-artifact options are strictly optional. When baseRef is absent or frozen is undefined, stages compute from cwd/baseRef exactly as before — no existing call site breaks.
- R6: Add regression tests for backward compatibility (stages called without frozen options behave as before) and mutation detection (command that dirties the tree triggers error; gitignored artifacts do not).

## Acceptance checks

- A1: Pipeline captures FrozenArtifacts when baseRef is present; logs "checkout-freeze: capturing verdict-relevant artifacts".
- A2: Read-only stages accept frozen artifacts and judge them when present; compute from cwd when absent.
- A3: Mutation detection runs after command stages; re-computes artifacts and compares against frozen; routes to needs-human on mismatch.
- A4: Gitignored build artifacts (node_modules/, *.log, generated files) do NOT trigger false-positive mutation detection.
- A5: Existing tests pass without modification (backward compatibility); new tests cover freeze capture, mutation detection, and gitignored-artifact exclusion.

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

## Out of scope

- Changing how command stages run (they still mutate the live tree — that's their job).
- Changing how read-only stages compute artifacts when frozen is absent (backward compat).
- Detecting mutations in stages that run BEFORE command stages (test-integrity runs first, protected).
- Routing specific mutation types to specific handlers (all mutations route to needs-human uniformly).