---
name: verify-shepherd
description: Use when you need to run Shepherd's real surfaces end-to-end before claiming the harness works.
---

# verify-shepherd

Shepherd is one engine with two surfaces: the interactive chat harness and the blocking gate. This skill drives the real CLI — launch, doctor, drive, evidence, cleanup — never a mock of itself.

## Launch

The app is the CLI: every surface is a subcommand of one entry point.

- `bun run src/index.ts --help` — starts the entry point and prints the command catalog; every subcommand name is read from that printed output, never from memory.
- Installed form: `shepherd --help` — the `shepherd-gate` package, runnable from any directory via the global config fallback.
- Self-verification suite: `bun run test` — Do not run bare `bun test`: discovery must ignore `research/**`, third-party clones whose tests must never execute.

## Doctor

Is this instance worth driving? A broken instance produces evidence about the harness, not the app — check before driving.

- `bun --version` — runtime resolved.
- `ls node_modules/.bin/tsc` — typecheck dependency resolved (`bun install` state).
- `.shepherd.yaml` present and parsing — every command loads it; `--config <path>` beats project and global config.
- Provider reachability gates only the model surfaces: `curl -s -o /dev/null -w "%{http_code}" <baseUrl>/models` — 200 means reachable. A down provider does not block the deterministic drives; it marks chat/task unverified. Never start or restart the user's model server — report it and stop that surface.
- Skill-sensitive commands — `lint-skills` and the structural-validation subcommand — run under an isolated HOME (`HOME=<tmpdir> bun run src/index.ts ...`) — a real user skills directory shadows builtins (precedence workspace > claude-project > claude-user > builtin) and contaminates protocol checks. The structural-validation subcommand's name is read from the `--help` catalog.

## Drive

Exercise the real behavior; capture each command's output verbatim with its exit code.

- Structural protocol validation — run the structural-validation subcommand (name in the `--help` catalog) with the `pressure` argument; fails closed on meta-language in any assembled prompt text.
- `bun run src/index.ts lint-skills` — every discovered skill linted; exit 1 on any error-level issue.
- `bun run src/index.ts gate` — the full verification pipeline over this repo (tests + typecheck + security + docs stages); the verdict is the terminal event.
- Model surface, only with a reachable provider: `bun run src/index.ts chat --print "reply with exactly: ok" [--config <path>]` — a real request through the real provider, not a mock of itself.

## Evidence

Success and failure are both observable — verify side effects, not just exit codes.

- Launch: `--help` prints the command catalog; the usage path exits 3 by design — a printed catalog with exit 3 is a healthy launch, not a failure.
- Doctor: each check's observed value — version string, dependency path, HTTP code.
- Drive: the structural-validation run prints "protocol checks clean"; `lint-skills` prints its summary with 0 errors; `gate` prints the verdict line. Capture all of it verbatim.
- Failure: any non-zero exit, any violation line, or a verdict other than pass — STOP and report the observed output verbatim; Do not paper over it with a green unit test.

The run is complete only when every drive command's output and exit code is captured verbatim.

## Cleanup

- The gate reaps its own tracked process group; a drive run leaves nothing persistent.
- Kill only what you started, by process id — Never kill by process name, and Never touch the user's model server.
- Remove the isolated HOME and any scratch files you created; `git status` clean after the run — do not leave the workspace dirty.