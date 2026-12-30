# spec-coverage: the gate checks that the diff covers the spec's declared places

Shepherd is spec-first, but spec-conformance only judges the files a diff touches: it fails files that hit out-of-scope items and routes files with no mechanical link to the spec to needs-human — yet a diff that satisfies the spec superficially and leaves declared places untouched passes silently. Research on specification satisficing (SatisFix — Wang & Zhang, "Eliciting and Mitigating Specification Satisficing in Coding Agents", 2026) shows coding agents satisfy part of a spec and skip the rest, and that reporting and checking each violation against the spec lifts correctness. This spec adds the coverage direction to the existing stage: every mechanically checkable expected place must be touched by the diff, and a missed place routes to needs-human. Pure mechanics — no model calls.

## Goal

Close the spec→file direction of spec conformance: verify that every declared expected place is actually touched by the diff, and route a diff that misses declared places to needs-human instead of passing it silently.

## Requirements

- R1: checkSpecConformance gains a coverage check: after stripping backticks and trimming, an expected place ending in "/" is covered when any changed file starts with it, and any other place isGlob accepts is covered when some changed file glob-matches it; prose-shaped places (accepted by neither rule) are left to ai-review and never counted missed.
- R2: coverage runs only when the changed set is non-empty — an empty diff keeps passing vacuously — and every uncovered checked place lands in a new missed list on the outcome, in spec order, with backticks stripped.
- R3: a non-empty missed list routes the outcome to error (needs-human) alongside unlinked files; out-of-scope violations still outrank everything and keep failing definitively.
- R4: the stage wrapper reports missed places — count and clamped list in details, and a reason naming them in outputExcerpt — so a human sees which declared places the diff never touched.
- R5: Changes existing tests: `tests/specconformance.test.ts` — fixtures that passed while leaving a declared glob place untouched now cover every declared place, and new tests pin the coverage semantics (missed place → error, prose place skipped, empty diff vacuous).

## Out of scope

- src/gates/pipeline.ts
- The spec parser and namingText — place parsing, linkage and naming text stay exactly as they are.
- Out-of-scope, linkage and changelog-companion semantics — they stay exactly as they are.
- Acceptance-check coverage — prose acceptance checks stay with ai-review's spec-compliance criterion.

## Expected places

- src/gates/stages/specconformance.ts
- tests/specconformance.test.ts
- README.md

## Acceptance checks

- A1: A diff touching every mechanically checkable expected place passes; a diff missing one declared place errors with the missed place named in reason and excerpt.
- A2: An empty diff passes vacuously, an out-of-scope touch still fails, and an unlinked file still errors — the existing verdicts are unchanged.
- A3: A prose-shaped expected place is never counted missed.
- A4: bun run test passes with the updated fixtures and the new coverage tests.

## Risks

- A spec whose expected places the implementation legitimately skips now routes to needs-human; the human confirms the omission or amends the spec — the deliberate SatisFix friction.
- A malformed place with attached prose is not glob-matchable and reports missed; the flag surfaces the malformed spec to a human.
- Coverage judges only what mechanics can decide: a diff that touches every declared place but implements them wrong still passes this stage — ai-review's spec-compliance criterion and the acceptance checks remain the qualitative half.