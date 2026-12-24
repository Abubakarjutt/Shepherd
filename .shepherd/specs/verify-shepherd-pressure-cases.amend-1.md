# verify-shepherd-pressure-cases: amendment 1 — CLI structural tests (discovered during implementation)

Amendment discovered during implementation: once the shipped pressure suite covers the repo's workspace skill, the CLI structural tests (tests/cli.test.ts) must change too — they evaluated the suite from an empty workspace that no longer holds the whole skill universe. The gate loads this spec and its amendments from the PR's base SHA, so this amendment lands on main ahead of the feature PR it governs. Goal and Risks cannot be amended; R4 below carries the substance.

## Requirements

- R4: **CLI structural tests** (tests/cli.test.ts) — discovered during implementation. `runEvalCli` ran the eval CLI with `--cwd` a temp empty workspace, so `loadSkills` saw only builtins; once the shipped suite includes verify-shepherd cases, every such run fails closed with three unknown-skill violations (exit 1), masking the expected exit codes in four tests. The fix is test-side only: `runEvalCli` runs with `--cwd repoRoot` (isolated HOME still guards against real `~/.claude/skills` shadowing; routing metrics verified unchanged at 16/16 rank-1, 0 collisions, 0 violations), and the `--live` ordering test passes a missing `--config` path so config resolution fails closed (exit 3) before any provider is touched — no spend, the user's Splash server is never contacted. No src/ change: the product's fail-closed-per-workspace semantics stand (running the shipped suite from a foreign workspace still reports the missing skill and exits 1).

## Acceptance checks

- A2: `bun run test` is fully green — the updated audit passes (universe = builtins + workspace; violations []; uncovered []; 14 cases total) and the updated CLI structural tests pass (repo cwd; ordering proof via missing `--config`). Zero live API calls.
- A6: The diff touches exactly the four expected places; the skill file still ends without a trailing newline; the reworded skill content has zero META_LANGUAGE matches.

## Expected places

- tests/cli.test.ts