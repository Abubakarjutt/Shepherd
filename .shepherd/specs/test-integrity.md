# change: test-integrity — a green run cannot be bought by weakening the tests

## Goal

The gate passes a bug when the same branch deletes, skips or rewrites the failing tests, or points the test command elsewhere. Such changes go to a person unless the base spec declared them.

## Requirements

- R1: A gate stage `test-integrity` runs before any command from the checkout and compares the working tree with the merge base. It never counts toward the configured gates.
- R2: It ends `error` (needs-human) when an existing test is deleted, renamed, has lines edited or removed, or is switched off by added lines (skip, only, early return, if (false), block comment).
- R3: It does the same for changes to test settings (bunfig, jest, vitest, playwright, pytest and tsconfig files, CI workflows, package.json scripts) and for a new test file that can switch tests off.
- R4: Added tests pass. String contents do not count as skip markers.
- R5: Only a spec read from the base ref can excuse a change, by a requirement starting "Changes existing tests:" with quoted paths or globs.
- R6: It is on by default; `gates.testIntegrity.enabled: false` turns it off. With no base ref it is skipped and says so.
- R7: Changes existing tests: `tests/pipeline.test.ts`, `tests/test-integrity.test.ts`.

## Out of scope

- Detecting tests that stub the code under test, or tests inside source files.
- Changing overrides or branch protection.

## Expected places

- `src/gates/stages/testIntegrity.ts`
- `src/gates/pipeline.ts`
- `src/gates/proveTest.ts`
- `src/types.ts`
- `src/config/index.ts`
- `src/index.ts`
- `tests/test-integrity.test.ts`
- `tests/pipeline.test.ts`
- `README.md`

## Acceptance checks

- A1: A bug with its failing test deleted, skipped, rewritten or hidden by bunfig ends needs-human.
- A2: A change that only adds tests passes.
- A3: `bun run test`, `bun run typecheck` and the docs check are green.

## Risks

- Honest edits to existing tests now need to be declared in the spec, or an admin.