# remove-oauth: drop kind oauth, and keep harness-supplied @file literal

The user decided to remove the OAuth provider and to stop text they did not type from attaching files.

## Goal

Providers authenticate with API keys only, and MCP prompt replies and continuation prompts never attach workspace files. This supersedes the provider-oauth spec.

## Requirements

- R1: **No OAuth.** Remove the OAuth provider, its token stores, the `shepherd auth` command and their tests. `kind: oauth` is a config error.
- R2: **Literal prompts.** MCP prompt turns and continuation prompts (chat and task runner) are not scanned for mentions. The typed command line and the task goal still are.

## Out of scope

- Deleting tokens already stored in a keychain or token file.
- Skill messages, which still expand mentions.
- Rewriting the historical provider-oauth spec.

## Expected places

- src/providers/oauth.ts
- src/providers/index.ts
- src/auth/login.ts
- src/index.ts
- src/config/index.ts
- src/types.ts
- src/evals/judge.ts
- src/chat/tui.tsx
- src/chat/taskRunner.ts
- tests/oauth.test.ts
- tests/auth-login.test.ts
- tests/open-items.test.ts
- README.md
- .shepherd/docs/DESIGN.md
- .shepherd/docs/PLAN.md
- .shepherd/feature-map-shepherd.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green.
- A3: `bun run src/index.ts docs check` passes.

## Risks

- A config that still says `kind: oauth` stops loading until edited.