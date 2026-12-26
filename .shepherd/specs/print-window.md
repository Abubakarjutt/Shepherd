# print-window: chat --print and task use the server's context window

`chat --print` and `task` assume a 200k window unless `contextWindow` is configured. A local model with a smaller window is then sent a history it cannot hold, and nothing is trimmed in time. The chat screen already asks the server.

## Goal

Both commands manage history against the model's real window.

## Requirements

- R1: **Ask.** When no `contextWindow` is configured, `chat --print` and `task` take the window the server's model list reports for the model.
- R2: **Configured wins.** A configured `contextWindow` is used and the server is not asked.
- R3: **No answer.** A server that cannot be listed, or reports no window, leaves the built-in default; the command still runs.

## Out of scope

- A window for a model switched to inside a session.

## Expected places

- src/providers/index.ts
- src/index.ts
- bench/run.ts
- tests/print-window.test.ts

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green.

## Risks

- One model-list request at start, limited to 3 seconds.