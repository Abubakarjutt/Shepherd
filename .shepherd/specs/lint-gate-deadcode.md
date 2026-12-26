# lint-gate-deadcode — the gate runs lint, and knip finds unused files and exports

## Goal

Lint errors cannot merge, and dead code the compiler cannot see is found.

## Requirements

- R1: Lint gate — the gate runs `bun run lint` as its lint stage.
- R2: Knip — `bun run deadcode` runs knip with no findings; the dead exports it finds are removed. Exports used inside their own file are not findings.
- R3: Changes existing tests: `package.json`, `.shepherd.yaml`. `package.json` gains a `deadcode` script and the knip dependency, with `test`, `typecheck` and `lint` unchanged; `.shepherd.yaml` gains a lint stage. No existing check changes.

## Out of scope

Making knip a gate stage.

## Expected places

- .shepherd.yaml
- package.json
- bun.lock
- knip.json
- README.md
- src/index/tools.ts
- src/plugins/index.ts
- src/providers/index.ts
- src/types.ts

## Acceptance checks

- `bun run typecheck`, `bun run lint`, `bun run deadcode` and `bun run test` pass.

## Risks

A new development dependency, `knip`. A pull request with a lint warning now fails the gate.