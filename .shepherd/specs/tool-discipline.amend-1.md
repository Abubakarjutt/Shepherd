# tool-discipline: amendment 1 — the test double and the abort signal

The shared mock provider copies the options it is given, and an abort signal cannot be copied.

## Requirements

- R6: Changes existing tests: `tests/mockProvider.ts`. The mock leaves the abort signal out of what it records; no assertion changes.

## Expected places

- tests/mockProvider.ts