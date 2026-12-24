# chain-grants: "don't ask again" covers chained commands

Saving a command word never covered a chained line, so the same question came back.

## Goal

After choosing `f`, the same line is not asked about again.

## Requirements

- R1: **Chains.** In chat, a chained line runs without a prompt when an allow rule or the safe list covers every command in it.
- R2: **Limits.** A line with a file redirect, `$`, backtick, subshell, group, second line or open quote is not judged part by part. Deny and ask rules apply to each command.
- R3: **Folders.** After a `cd` that may leave the workspace, the safe list covers nothing later in the line.
- R4: **Saving.** `f` names and saves the first word of each command not yet allowed, and is not offered when that could not stop the question.
- R5: **Unattended.** Runs without a person decide as before.
- R6: Changes existing tests: `tests/approval.test.ts`.

## Out of scope

- What `2` and `b` save.
- Removing saved rules.

## Expected places

- src/permissions/policy.ts
- src/chat/approval.ts
- src/chat/tui.tsx
- tests/chain-grants.test.ts
- tests/approval.test.ts
- README.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is green.
- A3: `bun run src/index.ts docs check` passes.

## Risks

- Saved words now reach into chains: a rule for `rm` runs `cd x && rm -rf y` once `cd` is saved too.