# background-tasks: background jobs in the interactive chat

Close the C4 feature-parity gap: tool execution is strictly sequential — a
long-running command (a test suite, a build, a dev server) blocks the whole
turn until it finishes or times out, and the model can do nothing else while
it runs. Crush ships a `jobs` tool (list/output/kill over background shells);
OpenCode's shell tool has a background mode with structured results; Claude
Code's Bash takes `run_in_background`. Shepherd already owns the machinery —
runner.ts spawns `sh -c` detached (own process group) and kills the whole tree
(SIGTERM, then SIGKILL after a grace beat) — but nothing exposes it as a
capability: no job registry, no launch seam, no poll/kill tool.

## Goal

Give `shepherd chat` background jobs: `run_command` gains an optional
`run_in_background` flag that launches the command detached and returns
immediately with a job id, and a new `jobs` tool (list/output/kill) manages
the registry. Jobs are process state — owned by the interactive launch,
killed on exit, never persisted — and the capability stays strictly scoped:
subagents, print mode, the task runner, and the gate fix-loop do not get it
(their lifetimes and bounds-first verification semantics make backgrounding
dishonest). Parallel/batch tool execution is deliberately out of scope.

## Requirements

- R1: A new module `src/chat/jobs.ts` owns the job domain: a
  `BackgroundJobRegistry` constructed with `{ cwd, sandbox }` (the chat
  sandbox — `CHAT_SANDBOX` becomes exported from session.ts). `start(command)`
  spawns `sh -c` detached (own process group, stdin ignored — the same spawn
  shape as runner.ts local mode) and returns immediately with an incrementing
  integer job id (from 1) and status "running". stdout and stderr drain into
  one chronological tail-keeping buffer capped at `MAX_JOB_OUTPUT_CHARS`
  (16,000 — mirrors MAX_COMMAND_OUTPUT_CHARS): overflow is dropped from the
  front and a `truncated` flag is set. A concurrent-running cap
  `MAX_CONCURRENT_JOBS` (8) bounds fan-out — beyond it, start reports an
  honest error. An exit watcher moves the job to "completed" with its exit
  code (null when killed by signal) and a finished timestamp. `kill(id)`
  sends SIGTERM to the process group, escalates to SIGKILL after a 1-second
  grace (reusing the exported killProcessTree), and marks the job "killed";
  unknown ids and already-finished jobs come back as honest errors — the
  registry never throws. Finished jobs are retained for listing/output until
  more than `MAX_RETAINED_JOBS` (32) are finished, then the oldest finished
  jobs are pruned, so registry memory stays bounded in a long session.
  `dispose()` kills every running job the same way, waits with a bounded
  grace, and is safe to call more than once. `list()` and `output(id)` return
  plain snapshots for the tool layer.

- R2: `run_command` gains an OPTIONAL `run_in_background` schema property
  (type ["boolean","null"]) — present only when a registry is wired in.
  Absent, null, or false takes the existing foreground path unchanged (all
  existing call sites and tests pass untouched; the strict validator's
  optional-field semantics cover the omission). `run_in_background: true`
  keeps the same command validation (non-empty, ≤ MAX_COMMAND_CHARS) and the
  same permission gate (action run_command, command-string resource,
  banned-wrapper rail — the launch is gated exactly like the foreground run),
  then hands the command to the registry and returns immediately: an ok tool
  result naming the job id and pointing at the jobs tool. `timeout_ms` does
  not apply to background jobs — kill and session exit are their bounds.
  With no registry the property is absent from the schema, so an attempt
  fails closed at validation ("unknown field — the tool schema is strict").

- R3: A new `jobs` tool (factory in src/tools/index.ts, added by
  workspaceTools only when a registry is present) follows the strict
  convention — required `["action","task_id"]`, both nullable (null action
  means "list"; task_id is unused for list). `action: "list"` prints one line
  per job (id, status, exit code when finished, truncated command, elapsed
  time) or "no background jobs". `action: "output"` with a task_id returns
  status, exit code, and the tail-kept output (with the truncation note when
  set); a running job reports partial output and "still running".
  `action: "kill"` stops a running job and confirms; an unknown id or an
  already-finished job is an honest error. The tool's permission action is
  "jobs" — not the command action — so managing harness-owned processes is
  default-allow; the launching command was already gated at launch time.

- R4: Wiring is opt-in per context. `ChatSessionOptions` gains `jobs?` and
  forwards it to workspaceTools; `ChatLaunchOptions` gains `jobs?` and passes
  it through to every session the TUI builds (fresh and resumed alike — one
  registry per process). `cmdChat` (src/index.ts) creates the registry from
  the workspace cwd and the exported CHAT_SANDBOX, and after `waitUntilExit()`
  disposes it (killing every running job) before stopping MCP servers — the
  same teardown pattern MCP clients already follow. Subagents (task.ts),
  print mode, the task runner, and the gate fix-loop (fixLoop.ts) construct
  workspaceTools without a registry — no background capability, schema-level
  fail-closed; the fix-loop stays foreground-only by design, since
  verification must await real command results, never narrate a backgrounded
  one.

- R5: Lifecycle semantics are pinned by tests: a C1 interrupt stops the turn,
  not the jobs (they are process state, managed via the jobs tool or session
  exit — launching returns immediately, so no new long await enters the tool
  loop); /clear and /resume within one process leave jobs running (the
  registry outlives any single session, and two sessions sharing one registry
  both see the same jobs); jobs are not persisted to the JSONL log and are
  not compaction subjects — after a cross-process resume, old job ids come
  back as honest unknown-id errors; guards, token accounting, and the
  wall-clock guard are untouched (launching is instantaneous, jobs consume no
  provider tokens).

- R6: The docset (DESIGN/PLAN) and README.md document the feature — the jobs
  tool, the run_in_background flag, and the process-state lifecycle model.

## Out of scope

- Parallel or batched tool execution — gating every block then executing a
  batch would interrupt gated-but-unexecuted blocks too, changing the
  C1-pinned interrupt-boundary semantics (block i executes, interrupt check,
  remaining blocks get synthetic results); its value is latency, not
  capability.
- Asynchronous completion notifications, TUI job indicators, and in-prompt
  polling instructions — a new injection seam into the loop; v1 is the poll
  model via the jobs tool, transcript-visible (the future notifications
  bundle follows the OpenCode lesson: notification model over instruction
  model).
- Background jobs in subagents, print mode, the task runner, or the gate
  fix-loop — lifetimes and bounds-first verification semantics make them
  dishonest; attempts fail closed at schema validation.
- Job persistence across process restarts, and cross-process resume of jobs.
- Docker-sandbox background jobs — CHAT_SANDBOX is local mode; docker is
  gate-only, and the registry spawns under the same sandbox config as the
  foreground run_command.
- Wall-clock auto-timeouts for jobs — kill and session exit are the bounds;
  the concurrency cap and output cap bound fan-out and memory.
- stdin interaction with jobs — they are fire-and-forget (stdin ignored).
- npm publish (held for the user's EOTP auth).

## Expected places

- `src/chat/**`
- `src/tools/**`
- `src/index.ts`
- `tests/**`
- `README.md`
- `.shepherd/docs/**`

## Acceptance checks

- A1: Registry lifecycle unit tests with deterministic short-lived `sh -c`
  commands: start returns an id and "running" immediately; output keeps the
  last MAX_JOB_OUTPUT_CHARS of a >16k-char command with the truncated flag
  set; kill marks "killed" (SIGTERM→SIGKILL escalation); dispose kills every
  running job, waits bounded, and is idempotent; the 9th concurrent start is
  an honest error; finished-job retention prunes past 32; unknown ids and
  finished-job operations are honest errors — the registry never throws.
- A2: Mock-provider tool turns: `run_in_background: true` returns an
  immediate ok "started" tool_result naming the job, the registry shows the
  job running, and the turn completes without waiting for the command; jobs
  list/output/kill behave per R3; foreground run_command (flag absent/null/
  false) is unchanged — existing tools tests pass untouched.
- A3: Schema and wiring: workspaceTools without a registry offers no
  run_in_background property and no jobs tool, and strict validation rejects a
  run_in_background attempt ("unknown field"); with a registry both are
  present and a ChatSession carrying the jobs option includes the jobs tool;
  the subagent toolset (task.ts path) and the fix-loop toolset (fixLoop.ts
  path) carry neither.
- A4: Lifecycle semantics: an interrupt during a running job leaves the job
  running; two ChatSessions sharing one registry both see the same jobs
  (/resume within one process preserves them); an unknown job id after a
  cross-process resume is an honest error; dispose kills running jobs before
  returning (unit) and the cmdChat exit path awaits it before MCP teardown
  (wiring, the same pattern stopMcpServers follows).
- A5: README (jobs tool + run_in_background), DESIGN (registry lifecycle,
  process-state model), and PLAN (C4 bundle) document the feature; `bun run
  src/index.ts docs check` passes.
- A6: The full `bun run test` suite and typecheck pass with mock providers
  only (zero live API calls); the feature PR passes the shepherd-gate verdict
  pass against spec background-tasks loaded from the base ref.

## Risks

- Orphaned jobs on abnormal parent exit: detached process groups outlive a
  crashed parent — dispose covers the normal exit path only; the concurrency
  cap and output cap bound what a runaway fan-out can accumulate.
- No wall-clock bound on jobs: a forgotten job runs until killed or the
  process exits; kill via the jobs tool is the bound, and a future
  notifications bundle would surface completions.
- Poll model: the model learns of a completion only when it calls the jobs
  tool, and the user sees job state only through transcript tool lines — a
  completion nobody polls stays invisible until the next jobs call.
- Tail-keeping drops early output of chatty jobs (the truncated flag and the
  output note say so); the full output is not recoverable after the cap.
- Jobs are process state, not session state: /resume within one process keeps
  them, a cross-process resume cannot — old ids fail honestly, and the JSONL
  transcript keeps tool results naming ids that no longer exist.
- The optional run_in_background property deviates from the strict
  all-fields-required convention — deliberate, for backward compatibility with
  every existing run_command call site and test input; absent means
  foreground, which the validator's optional-field semantics already support.
- Background jobs inherit the workspace cwd and CHAT_SANDBOX (local mode —
  network isolation is enforced only in docker mode, which is gate-only), the
  same trust class as the foreground run_command; the launch gate is unchanged.