# open-items: the decisions and leftovers from the docs audit

The audit left product decisions and smaller defects open. The user decided: sensitive paths are an opt-in list, the SQLite store is dropped from the design, and command templates keep `@file` literal.

## Goal

Implement those decisions and fix the remaining defects that have one clear answer.

## Requirements

- R1: **Sensitive paths.** A top-level `sensitivePaths` list of globs, empty by default. A run that would pass ends `needs-human` when a changed file matches, or when the list is set and the changed files cannot be computed.
- R2: **Storage.** The design documents JSONL as the store; SQLite is removed as a goal.
- R3: **Mentions.** A command template is not scanned for mentions; the typed line is. A failed mention keeps queued attachments.
- R4: **History and cost.** A turn with no text is never stored; `/cost` counts compaction calls and a guard-tripping step.
- R5: **Rails.** Safe-list commands naming paths outside the workspace lose auto-approval; web_fetch checks DNS answers; an ask rule does not prompt twice for `exit_plan_mode`.
- R6: **Gate.** A closed spec no longer satisfies the spec requirement; the fix loop applies the docs write block; the OAuth adapter counts as the Anthropic vendor for the foreign-judge rule; the action fails closed on an unknown verdict or mode.

## Out of scope

- Overrides in CI.
- The OAuth request itself, which cannot be verified without a live account.
- MCP-rendered prompts and continuation prompts still expand mentions, as at-mentions R4 says.
- The wording of evals/preregistration.json.

## Expected places

- .shepherd.example.yaml
- .shepherd/docs/DESIGN.md
- .shepherd/docs/PLAN.md
- action.yml
- docs/design.md
- README.md
- src/chat/mentions.ts
- src/chat/session.ts
- src/chat/tui.tsx
- src/config/index.ts
- src/evals/judge.ts
- src/gates/stages/docs.ts
- src/index.ts
- src/loop/fixLoop.ts
- src/loop/step.ts
- src/permissions/policy.ts
- src/tools/webFetch.ts
- src/types.ts
- tests/chat.test.ts
- tests/open-items.test.ts

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green, including tests/open-items.test.ts.
- A3: `bun run src/index.ts docs check` passes.

## Risks

- A PR flagged by `sensitivePaths` cannot merge past a required check without an admin.
- Unattended runs can no longer read absolute or parent paths with safe-list commands unless a rule allows it.