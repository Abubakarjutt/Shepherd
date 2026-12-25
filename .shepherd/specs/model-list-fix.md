# model-list-fix: read the standard model list first

Since the ChatGPT provider, a server that sends `models` beside `data`, as Splash does, lists as empty: `/model` shows nothing and chat assumes a 200k window.

## Goal

Local servers list their models and report their window again.

## Requirements

- R1: **Order.** When a listing has `data`, it is used; `models` is read only when there is no `data`.

## Out of scope

- The window assumed by `chat --print` when none is configured.

## Expected places

- src/providers/discovery.ts
- tests/model-list.test.ts

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green.

## Risks

- None known.