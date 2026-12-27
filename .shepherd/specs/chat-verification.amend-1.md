# chat-verification: amendment 1 — declarations the gate can read

The first spec put a declaration in the middle of a requirement, where the gate does not read it.

## Requirements

- R5: Changes existing tests: `tests/config.test.ts`. The expected default model becomes `local/qwen4` (R4).
- R6: Untested code: `src/chat/tui.tsx`. One line that passes `verify` through to the session; launching the screen needs a terminal.

## Expected places

- tests/chat-verify-print.test.ts