# gate-trust: a PR cannot choose its own gate, and an uncommitted fix is not a pass

Two ways remain for `shepherd gate` to report `pass` for something it did not verify. The config is read from the PR checkout, so a PR can weaken the gate that judges it. After the auto-fix loop, `pass` is reported for the head commit although the fix exists only in the runner's workspace.

## Goal

A `pass` means the gate defined on the base branch passed on the commit the verdict names.

## Requirements

- R1: **Config from the base ref.** When `shepherd gate` resolves a base ref and the config file lies inside the repository, the config is parsed from that ref, for default discovery and for `--config` alike. This covers every section: gates, sandbox, enforcement, permissions, hooks, approvers, providers, docs. A config outside the repository (the global file, or an outside `--config` path) is read as it is.
- R2: **Base config unavailable.** If the file is absent at the base ref, or the ref cannot be read, the run uses the checkout's config and its verdict cannot be `pass`: a pass becomes `needs-human` with the reason stated. A recorded override does not lift this.
- R3: **No base ref.** With no base ref at all, the checkout's config is used, as today.
- R4: **Local escape.** `gate --worktree-config` uses the checkout's config, for trying a config change before committing it. It is a usage error when `GITHUB_ACTIONS` is set.
- R5: **Visibility.** The ingest evidence records the config source (`base`, `worktree` or `outside-repo`), and the log says when the checkout's config differs from the one in use.
- R6: **A fix is never a pass.** When the fix loop ends `fixed`, the verdict is `needs-human`, and the reason says that the gates passed on uncommitted edits which must be committed and gated again. Other fix-loop outcomes are routed as today.

## Out of scope

- Committing or pushing the fix from CI, and keeping the patch as an artifact.
- Sending PRs that change the config to a person. With a required check and no overrides in CI, that would make every config change unmergeable.
- `shepherd task`, chat, `override` and `audit`.
- Sensitive-area routing and overrides in CI.

## Expected places

- src/index.ts
- src/config/index.ts
- src/loop/fixLoop.ts
- tests/gate-trust.test.ts
- tests/fixLoop.test.ts
- tests/cli.test.ts
- README.md
- docs/design.md

## Acceptance checks

- A1: A branch that replaces a failing tests command with `true` is judged by the base command and fails.
- A2: A branch that deletes the config, adds an approver or relaxes the security allowlist is judged by the base config.
- A3: A config that is new in the branch yields `needs-human`, not `pass`, even with every gate green.
- A4: `--worktree-config` uses the checkout's config locally and exits 3 under `GITHUB_ACTIONS`.
- A5: A `fixed` fix-loop result routes to `needs-human`; the existing test expecting `pass` changes with it.
- A6: `bun run typecheck`, `bun run test` and `bun run src/index.ts docs check` pass.

## Risks

- This does not make the gate tamper-proof. Test files, `package.json` scripts and the workflow file still come from the PR, and this repository's own workflow runs the PR's copy of Shepherd (`uses: ./`).
- A config change takes effect only after it merges. A PR that renames a gated script must keep the old name until the new config is on the base branch.
- In `enforce` mode the auto-fix loop can no longer unblock a PR. It spends model calls on a fix that CI then discards with the runner; locally the edits stay in the workspace.