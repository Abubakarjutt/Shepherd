# lint-and-dead-code — a linter, and unused code fails the typecheck

## Goal

Give the repository the two checks the health run found missing.

## Requirements

- R1: Dead code — the typecheck rejects unused locals and parameters, and the unused code it finds is removed.
- R2: Lint — `bun run lint` runs Biome over `src` and `bench` with no warnings; rules that are style only or misread this code are off, each with its reason in the config.
- R3: Changes existing tests: `tests/cli.test.ts`, `tests/cost.test.ts`. Each drops one unused import; no assertion changes.
- R4: Untested code: `src/chat/persistence.ts`, `src/chat/taskRunner.ts`, `src/gates/proveTest.ts`, `src/index/store.ts`, `src/loop/step.ts`, `src/mcp/client.ts`, `src/mcp/resourceTool.ts`, `src/providers/openai.ts`, `src/providers/setup.ts`, `src/providers/types.ts`, `src/tools/index.ts`. Their changes only remove or retype code; behaviour is unchanged.

## Out of scope

Making lint a gate stage. Linting tests. Formatting.

## Expected places

- biome.jsonc
- package.json
- bun.lock
- tsconfig.json
- README.md
- src/chat/persistence.ts
- src/chat/taskRunner.ts
- src/gates/proveTest.ts
- src/index/store.ts
- src/loop/step.ts
- src/mcp/client.ts
- src/mcp/resourceTool.ts
- src/providers/openai.ts
- src/providers/setup.ts
- src/providers/types.ts
- src/tools/index.ts
- tests/cli.test.ts
- tests/cost.test.ts

## Acceptance checks

- `bun run typecheck`, `bun run lint` and `bun run test` pass.

## Risks

A new development dependency, `@biomejs/biome`.