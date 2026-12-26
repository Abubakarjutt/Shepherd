# lint-and-dead-code: amendment 1 — declare the two configuration changes

The gate holds changes to package scripts and compiler settings, which the spec did not declare.

## Requirements

- R5: Changes existing tests: `package.json`, `tsconfig.json`. `package.json` gains a `lint` script and the Biome dependency, with `test` and `typecheck` unchanged; `tsconfig.json` gains `noUnusedLocals` and `noUnusedParameters`. Both only add checks.

## Expected places

- package.json
- tsconfig.json