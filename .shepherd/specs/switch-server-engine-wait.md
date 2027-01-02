# switch-server-engine-wait

## Goal

switchServer stops the running model before launching the chosen one, but it waits only for the server's listener process to die — the engine child the server spawned can still be alive and holding its memory budget when the launch starts. The live glimmer switch hit exactly this: the old engine was still releasing memory when splash tried to start glimmer, "engine memory budget exceeded" killed the launch, and the restore path had to bring the previous model back. Make the switch wait for the engine children to exit — releasing their memory — before launching the target, so a back-to-back switch is deterministic instead of a race.

## Requirements

- R1: Before stopping the running server, switchServer captures the direct child process ids of the listener pid (the engine the server spawns) through a new `children(pid)` control method.
- R2: After the listener is gone, switchServer waits — bounded, in the same 1-second steps as the stop loop — until every captured child pid is no longer alive (through a new `alive(pid)` control method), then launches the target. When the budget runs out it launches anyway: the engine wait is a mitigation, not a precondition, so a lingering engine cannot leave the machine with no server running.
- R3: ServerControl gains `children(pid: number): number[]` and `alive(pid: number): boolean`; systemControl implements them with `pgrep -P` and `ps -p` on this machine.
- R4: Existing behavior is unchanged: no stop and no wait when nothing runs or the target is already served; the listener-death wait and the restore-on-failure path stay as they are.
- R5: Changes existing tests: `tests/local-models.test.ts` — the fake machine implements the two new control methods (its engine is released immediately by default, so existing tests keep their call order); three new tests cover the wait (launch happens only after the engine exits), the best-effort path (launch happens when the engine never exits), and the real process probes (a nonexistent pid reports no children and no life — the mutants on the probe lines are proven). No existing assertion changes.
- R6: Verification: `bun run test`, `bun run typecheck`, `bun run lint` pass with the new tests included.

## Out of scope

- Retrying the launch after a failure — the engine wait closes the race the live test found; a retry would mask other failures, since a genuinely broken model would fail twice.
- Polling available memory or splash's own budget check — machine-specific and untestable through the control seam.
- splash-side changes to engine shutdown — the engine binary lives outside this repo.
- The restore-on-failure path and the "no launch command" refusal — unchanged.
- Non-macOS process probes — the machine is macOS (pgrep and ps verified); other platforms would need their own probes.

## Expected places

- src/providers/localModels.ts
- tests/local-models.test.ts

## Acceptance checks

- A1: `bun run test` passes with the three new tests; the suite grows by three.
- A2: `bun run typecheck` (tsc --noEmit) passes — the new control methods are typed and the mock implements them.
- A3: `bun run lint` passes.
- A4: A machine whose engine lingers after the stop launches the target only after the engine exits; a machine whose engine never exits still launches (best-effort); the restore path is untouched.

## Risks

- Risk 1 (pid reuse): an engine pid could be reused by another process inside the 60-second wait — negligible on macOS over 60 seconds, and the wait is bounded, so a reused pid only extends the wait by at most the budget.
- Risk 2 (children discovery): if the engine is not a direct child of the server, `children(pid)` returns nothing and the fix degrades to today's behavior — verified a direct child on this machine (server 3822 → engine 3833 via `pgrep -P`).
- Risk 3 (macOS probes): `pgrep -P` and `ps -p` are macOS tools; they are verified on this machine, and the module already uses macOS-only `lsof` for the listener.