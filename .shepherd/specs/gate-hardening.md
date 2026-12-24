# change: gate-hardening — the branch cannot rewrite its judge, and tests must notice a break

## Goal

CI runs the gate from the pull request, so a branch can switch checks off. A new test that fakes the code it claims to test also passes. Close the first and narrow the second.

## Requirements

- R1: CI runs the gate code of the base commit, started inside that copy, so the branch bunfig.toml and .env are not loaded into the gate process. The action takes the copy through a `source` input.
- R2: A `gate-guard` workflow on pull_request_target checks out the base only and fails a pull request that changes `.github/` or the action file unless the base spec declares them. It never checks out or runs pull request code.
- R3: In the docker sandbox the workspace .git directory is mounted read-only.
- R4: An opt-in `gates.testProof` stage mutates changed lines of JavaScript, TypeScript and Python source, reruns the tests, restores each file, and ends `error` for a changed file where no mutation is noticed. A base spec can declare a file with "Untested code:".
- R5: This repository enables testProof.
- R6: Changes existing tests: `.github/workflows/gate-guard.yml`, `.github/workflows/shepherd-gate.yml`.
- R7: Changes the gate: `.github/**`, `action.yml`.

## Out of scope

- Changing branch protection.
- Judging whether a test asserts the right behaviour.

## Expected places

- `.github/workflows/gate-guard.yml`
- `.github/workflows/shepherd-gate.yml`
- `action.yml`
- `scripts/gate-guard.ts`
- `src/gates/stages/testProof.ts`
- `src/gates/stages/testIntegrity.ts`
- `src/gates/pipeline.ts`
- `src/gates/runner.ts`
- `src/specs/parser.ts`
- `src/types.ts`
- `src/config/index.ts`
- `tests/test-proof.test.ts`
- `.shepherd.yaml`
- `README.md`

## Acceptance checks

- A1: A test that never touches the changed code ends needs-human; a real one passes and the source is restored.
- A2: The guard fails an undeclared workflow change and passes a declared one.
- A3: `bun run test`, `bun run typecheck` and the docs check are green, and CI passes with the gate taken from the base.

## Risks

- testProof adds test reruns to CI time and holds changed code that has no tests.
- gate-guard only warns until branch protection requires it.