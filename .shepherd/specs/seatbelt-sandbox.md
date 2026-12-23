# seatbelt-sandbox: macOS Seatbelt sandbox mode for the runCommand seam (D3)

Shepherd runs gate stages and agent commands through one seam — `runCommand` in src/gates/runner.ts — with two sandbox modes: `docker` (throwaway container, network cut by default, workspace mounted at /workspace) and `local` (direct on the runner, trusted repos only). macOS users without Docker have no middle option: full container isolation, or unsandboxed execution. This bundle adds a third mode: `seatbelt` — commands run under macOS `sandbox-exec` (the Seatbelt MAC framework) with a generated profile that cuts ALL network operations when `network: none` (TCP/IP, loopback bind/connect, and AF_UNIX sockets — verified EPERM) and confines file writes to the workspace root plus temp directories (`/tmp`, `/private/tmp`, `/private/var/folders`, `/var/folders`) plus `/dev/null` and `/dev/tty`. Seatbelt resolves symlinks before path matching (verified), so the profile carries the realpath'd workspace root and matches both access forms. Reads and exec stay allowed — a documented limitation; docker remains the strong isolation for truly untrusted code. The profile is a pure deterministic function (testable on any platform), the runner branch mirrors local mode's detached spawn/timeout semantics, and every surface that enumerates modes (config validation, CLI flag, jobs guard, runtime-stage guard, config template) names seatbelt honestly. Defaults are unchanged — gate stays docker, task runner stays local, chat jobs stay local; seatbelt is always an explicit opt-in.

## Goal

Give macOS users a real sandbox without Docker: `sandbox.mode: seatbelt` (or `--sandbox seatbelt`) runs gate stages and agent commands under `sandbox-exec` with a generated Seatbelt profile — full network cut when `network: none`, file writes confined to the workspace root + temp dirs + `/dev/null`/`/dev/tty` — with an honest platform guard on non-macOS runners. The profile generator is pure and deterministic; the runner branch never throws (platform guard and spawn failures come back as `{ ok: false, error }` result objects, the docker-missing precedent); timeout kills the whole tree through sandbox-exec exactly like local mode.

## Requirements

- R1: **Types — SandboxMode extension** (src/types.ts). `SandboxMode = "docker" | "local" | "seatbelt"`. The doc comment block above the type gains a seatbelt line: macOS `sandbox-exec` confinement — full network cut when network=none (including loopback and AF_UNIX sockets), file writes confined to the workspace root + temp dirs + /dev/null//dev/tty, reads and exec allowed (limitation — docker remains the strong isolation), macOS only.
- R2: **Profile generator — pure, deterministic** (new src/gates/seatbelt.ts). Three exports:
  - `seatbeltProfile(root: string, network: SandboxNetwork): string` — pure; `root` is embedded verbatim (the runner realpath's the cwd before calling); same input always yields the identical string. Profile shape, in this exact order (Seatbelt is last-match-wins — verified empirically; order is load-bearing):
    1. `(version 1)`
    2. `(allow default)` — baseline: reads, exec, and mach IPC stay allowed
    3. `(deny network*)` — present ONLY when `network === "none"`; cuts every network operation including loopback bind/connect and AF_UNIX sockets (stricter than docker's isolated loopback — documented; loopback-dependent workloads use `network: allow` or docker)
    4. `(deny file-write* (require-not (subpath "<root>" "/tmp" "/private/tmp" "/private/var/folders" "/var/folders")))` — write confinement; both temp-path forms are listed because Seatbelt resolves symlinks before matching (verified), so the realpath'd root matches either access form
    5. `(allow file-write* (literal "/dev/null") (literal "/dev/tty"))` — LAST so it wins over rule 4 for these two devices (verified: allow-after-deny wins, allow-before-deny loses)
  - `seatbeltArgv(profile: string, command: string): string[]` → `["sandbox-exec", "-p", profile, "sh", "-c", command]` — the profile rides as a single argv element (no shell interpolation hazard); the command goes through `sh -c` exactly like local mode.
  - `seatbeltAvailable(): boolean` → `process.platform === "darwin"` — sandbox-exec ships with every macOS at /usr/bin/sandbox-exec; the platform check is the availability check.
- R3: **Runner — seatbelt branch** (src/gates/runner.ts). In `runCommand`, after the local branch and before the docker branch: when `sandbox.mode === "seatbelt"`: (a) `!seatbeltAvailable()` → the full honest-error RunResult shape (`{ ok: false, exitCode: null, timedOut: false, durationMs: 0, output: "", stdout: "", stderr: "", error }`, the docker-missing precedent) with error `sandbox.mode is "seatbelt" but this runner is not macOS — sandbox-exec is unavailable (use --sandbox local or docker)`; (b) otherwise realpath the cwd for the profile root (`try { realpathSync(cwd) } catch { keep the resolved form }` — a truly unusable cwd surfaces honestly through spawnTracked's existing `failed to spawn` error, so runCommand never throws), then `spawnTracked(seatbeltArgv(seatbeltProfile(root, sandbox.network ?? "none"), command), cwd, timeoutMs, opts.stdinData, true)` — detached like local mode, so timeout kills the whole process tree through sandbox-exec (SIGTERM → SIGKILL grace beat, existing semantics). stdin passthrough is native (no docker `-i` equivalent needed). The module doc comment gains a seatbelt paragraph.
- R4: **Config — mode validation + template** (src/config/index.ts). `sandbox.mode` validation accepts `"docker" | "local" | "seatbelt"`; the error message becomes `${path}:sandbox.mode: expected "docker", "local", or "seatbelt"`. `SANDBOX_KEYS` unchanged; built-entry default stays `mode: "docker"`. The config template's sandbox example comment names all three modes: docker isolates gate runs (network off), seatbelt confines on macOS via sandbox-exec, local runs on the CI runner. No default changes — existing configs behave identically.
- R5: **CLI — --sandbox flag** (src/index.ts). The options type becomes `sandbox?: "docker" | "local" | "seatbelt"`; `parseArgs` accepts seatbelt; the invalid-value message becomes `invalid --sandbox: "${v}" (expected docker, local, or seatbelt)`; the help line becomes `--sandbox <mode>    docker | local | seatbelt — overrides config`. Gate default stays docker; task-runner default stays local; chat `CHAT_SANDBOX` stays local (src/chat/session.ts unchanged).
- R6: **Jobs + runtime-stage guards — honest messages** (src/chat/jobs.ts, src/gates/stages/runtime.ts). Background jobs remain local-only: the guard message becomes `background jobs require the local sandbox (got "${this.sandbox.mode}") — docker and seatbelt background jobs are out of scope` (it currently names only docker, which would mislead a seatbelt user), and the doc comment near the CHAT_SANDBOX usage gains seatbelt. The runtime-stage guard (v1 requires local) keeps its requirement but its explanation generalizes: `runtime gate requires sandbox.mode "local" (got "${sandbox.mode}") — launching and probing the app on the runner; docker and seatbelt cannot serve the loopback probe`. Existing tests pin only the `sandbox.mode` substring — both messages keep it.
- R7: **Docs** (README.md, .shepherd/docs/DESIGN.md, .shepherd/docs/PLAN.md). README's Sandboxing paragraph gains seatbelt: what it confines (full network cut when network=none including loopback/unix sockets; writes confined to workspace + temp + /dev/null//dev/tty), macOS-only (honest error elsewhere), and the limitations (reads and exec stay allowed — docker remains the strong isolation; loopback-dependent workloads need network=allow or docker). DESIGN.md gains the D3 architecture block + risk items; PLAN.md gains the D3 phase + completion criterion.

## Out of scope

- Read confinement — seatbelt allows reads everywhere (toolchains need system + cache reads); docker remains the filesystem-isolation mode for untrusted code. Documented limitation.
- Exec confinement — `(allow default)` permits exec anywhere; confinement would be brittle across every toolchain path.
- Loopback allowance — seatbelt network=none cuts everything including loopback bind/connect and AF_UNIX sockets; Seatbelt cannot separate TCP bind from unix listen (both are `network-bind`, verified), so a loopback-only allowance is not expressible. Loopback-server workloads use network=allow or docker.
- Linux sandbox modes (bubblewrap, nsjail) — macOS Seatbelt only; non-macOS runners get the honest platform-guard error.
- Chat background jobs under seatbelt — jobs remain local-only (the guard message names both non-local modes).
- Runtime-stage support under seatbelt — v1 requires local (the guard message generalizes; the stage probes a launched app on loopback, which network=none cuts and docker isolates away).
- Per-command or user-editable profiles — one generated profile per run; the profile shape is closed (no profile injection from config or command strings).
- Default changes — gate default stays docker, task-runner default stays local; seatbelt is always explicit opt-in.
- Profile-file mode (`sandbox-exec -f`) — the inline `-p` profile string only.
- mach IPC / SysV shm / POSIX message-queue confinement — allowed by default (system-service necessity).
- TUI surfaces, slash commands, SessionEvent/persistence, permission policy — none change.

## Expected places

- src/types.ts
- src/gates/seatbelt.ts
- src/gates/runner.ts
- src/config/index.ts
- src/index.ts
- src/chat/jobs.ts
- src/gates/stages/runtime.ts
- tests/seatbelt.test.ts
- tests/config.test.ts
- README.md
- .shepherd/docs/DESIGN.md
- .shepherd/docs/PLAN.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is fully green including new tests/seatbelt.test.ts. Pure profile tests (platform-independent): `(version 1)` header; `(allow default)` before every `(deny` rule; `(deny network*)` present iff network=none and absent when network=allow; the write-confinement deny lists the root verbatim plus all four temp-path forms; the `/dev/null`+`/dev/tty` allow comes AFTER the write deny (the last-match-wins order pin); determinism (same input → identical string); `seatbeltArgv` exact shape; `seatbeltAvailable()` equals `process.platform === "darwin"`. macOS-gated execution tests (`test.skipIf(process.platform !== "darwin")`, tmpdir fixtures only, realpathSync for cwd assertions — the macOS tmpdir symlink pattern): echo runs and stdout is captured; a workspace write succeeds (proves the realpath'd profile matches symlink-form access); a `$HOME` write fails (non-zero exit, file absent — confinement beyond workspace); a `/tmp` write succeeds; `/dev/null` write exits 0; a loopback connect probe (`bun -e` with `node:net`) reports EPERM under network=none and ECONNREFUSED under network=allow (the connection attempt reached the stack — deterministic discriminator); exit-code propagation (exit 3); stdin passthrough (`cat`); timeout kills the tree through sandbox-exec (`sleep 30` with a short timeoutMs → timedOut, exitCode null); stderr capture. Linux-gated tests (`test.skipIf(process.platform === "darwin")`): seatbelt on a non-macOS runner returns the honest `{ ok: false, error }` naming sandbox-exec unavailable — never a fabricated run. Config test: `mode: seatbelt` parses and validates. All new tests pass isolated; zero live API calls.
- A3: `bun run src/index.ts docs check` passes.
- A4: README documents seatbelt (Sandboxing paragraph: confinement, macOS-only, limitations); DESIGN.md and PLAN.md carry the D3 blocks (every docs heading keeps ≥1 non-empty content line; no trailing newlines in docs/spec files).
- A5: Zero live API calls in new tests; macOS execution tests use fresh tmpdir fixture dirs per writing test; the `$HOME`-write test asserts file absence and writes nothing (the denial is the assertion).
- A6: Defaults unchanged (gate docker, task-runner local, chat jobs local); existing docker/local behavior unchanged (the runner's local and docker branches are untouched); skills, commands, MCP, LSP, jobs, permissions, plan-mode behavior unchanged; no SessionEvent/persistence/TUI changes.

## Risks

- Seatbelt is last-match-wins (verified empirically): rule order in the generated profile is load-bearing — the /dev/null+/dev/tty allow must come after the write deny. The pure tests pin the order so a future refactor cannot silently invert it.
- `(deny network*)` also cuts AF_UNIX sockets — toolchains needing local sockets fail honestly under network=none. Verified on the macOS dev machine: Shepherd's own suite is unaffected except exactly 24 loopback-dependent tests (OpenAI wire-protocol mock servers, webFetch Bun.serve, runtime e2e fetch probe) fail under the cut and all 1210 pass under write-confinement with network=allow. Documented; network=allow is the escape hatch.
- Reads and exec remain allowed — untrusted code can read host files (~/.ssh) and exec host binaries. With the network cut and write confinement, exfiltration via network and persistence via writes are blocked, but captured output could echo secret content into logs — docker remains the mode for truly untrusted code. Documented in README.
- macOS tmpdir is a symlink (/tmp → /private/tmp, /var → /private/var): the profile carries the realpath'd root and both temp-path forms; Seatbelt resolves symlinks before matching (verified), so both access forms match.
- sandbox-exec is legacy on macOS (Apple ships it but has not extended it); accepted — it is the only userspace MAC sandbox available without entitlements, and it ships with every macOS version.
- The profile string is passed as a single argv element (no shell in the path); a workspace root containing Scheme-special characters (quotes) would produce a malformed profile — pathological, and docker mode has the same unescaped-mount parity; documented as a limitation.