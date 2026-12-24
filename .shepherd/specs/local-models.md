# local-models: /model restarts a one-model local server with the chosen model

Splash holds one model at a time, so the other model the user keeps on disk never appeared in /model.

## Goal

Both models are listed, and choosing the unloaded one switches the server to it.

## Requirements

- R1: **Declared models.** `localModels:` maps a model id to a provider and a launch command; `/model` lists the unloaded ones marked as needing a restart.
- R2: **Home only.** Launch commands are read only from `~/.shepherd.yaml`, never from a project config.
- R3: **Confirm.** Nothing is stopped or started until the user presses y.
- R4: **Safe stop.** Only a server on this machine whose served model is declared is stopped; the command outlives chat and logs to `~/.shepherd/logs/`.
- R5: **Failure.** If the new model does not start, the previous one is started again and the reason is shown with the log tail.
- R6: **While loading.** Messages are not sent until the server is ready.

## Out of scope

- Downloading models.
- Running two models at once.
- Restarting from print mode, the task runner or the gate.

## Expected places

- src/types.ts
- src/config/index.ts
- src/providers/index.ts
- src/providers/localModels.ts
- src/chat/models.ts
- src/chat/tui.tsx
- src/index.ts
- tests/local-models.test.ts
- README.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green.
- A3: `bun run src/index.ts docs check` passes.

## Risks

- A restart cuts off other users of the server, including other chat sessions.