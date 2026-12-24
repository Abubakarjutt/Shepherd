# DESIGN — Docs-driven development enforcement

## Context

Shepherd already owns the enforcement points this feature needs. The interactive
loop (`runAgentTurn` in src/loop/step.ts) runs every tool call through hooks, then
the permission gate. The gate pipeline (src/gates/pipeline.ts) assembles mandated
and configured stages into evidence. The task runner (src/chat/taskRunner.ts)
builds the goal prompt for autonomous work. The change-spec machinery (src/specs)
already parses specs and loads them tamper-proof from the base ref. Docs-driven
development slots into these existing seams rather than adding new ones.

## Architecture

Three layers, each independently testable:

1. **Docset model** (src/docs/docset.ts) — the closed kind set
   PRD / DESIGN / PLAN, the required headings per kind (PRD: Problem, Goals,
   Non-Goals, Success Criteria; DESIGN: Context, Architecture, Decisions, Risks;
   PLAN: Phases, Test Plan, Completion Criteria), path helpers, and heading
   normalization. Config `require` relaxes the mandate, never invents kinds.
2. **Validation + enforcement** (src/docs/validate.ts, src/docs/enforce.ts) —
   fence-aware heading parsing, per-section content checks, docset checking
   (missing / unreadable / malformed), and `createDocsGate`: a ToolPolicy that
   blocks `write_file`/`edit_file` on source/test-classified paths while the
   docset is incomplete. Wired into the chat session and forwarded to subagent
   delegates so a delegate cannot bypass the mandate.
3. **Verification** (src/gates/stages/docs.ts) — the `docs-conformance` stage:
   check the docset from the worktree, compute code-kind changed files against
   the base ref (harness state `.shepherd/**` filtered out), and apply the
   spec-driven rule: code changed + no loaded spec is a fail. Mandated: never
   adaptively skipped, never counted in configuredGates.

Surfaces: the `docs` config section (src/config/index.ts) with validation; the
`shepherd docs init|check` CLI (src/index.ts); the task-runner goal prompt and
chat system prompt mandate phrases; `specIdForGoal` for the change-spec path.

**Mid-turn control (C1)** adds four optional seams to the same loop, so the
headless surfaces (print mode, gate fix loop, task runner) behave identically
without them:

1. **Thinking display** (src/providers/anthropic.ts) — `thinking_delta` stream
   events forward through `onThinking` on ProviderStepOptions. Display-only: the
   TUI renders them dim and capped to the last 10 lines (a pure tail-lines
   helper), and the existing stripThinking pass keeps thinking blocks out of
   persisted history and the resume transcript. The OpenAI wire protocol has no
   equivalent, so that adapter never calls the seam.
2. **Interrupt** (src/loop/step.ts) — the `interrupted` seam is checked at the
   top of every iteration (after the wall guard, before the provider call) and
   before each tool execution inside a tool_use block. When it fires mid-block,
   the remaining tools receive synthetic tool_result blocks so every tool_use
   has a matching result and history stays valid for the next model call; the
   turn settles with the new status "interrupted". Boundary-only: an in-flight
   tool is never cancelled.
3. **Steering** (src/loop/history.ts `appendSteering`) — the `takeSteering`
   seam drains user-typed texts at the iteration top, AFTER the interrupt check
   and BEFORE the provider call, into ONE user message the model sees on its
   next step (the same single-message shape as tool results).
4. **Session + TUI** (src/chat/session.ts, src/chat/tui.tsx) — the session owns
   the control state (`requestInterrupt` / `queueSteering` / `drainSteering` /
   queue-length getter; the interrupt flag resets at each `send()`), and the TUI
   accepts input while busy: Esc requests an interrupt with "applies at the next
   safe point" feedback, typed text + Enter queues steering (echoed with a
   queued marker, counted in the busy area). After a turn settles, any remaining
   queue automatically starts the next turn.

**Todo visibility (C2)** is a host-side TUI view over the existing `todo` tool
— no loop/provider/session seam changes: `src/chat/tui.tsx` reads
`session.getTodos()` through a memo keyed on session identity + history length
(the rail's context-meter pattern), so /clear (list empties), /resume (new
session) and mid-turn todo updates all reflect without an event seam. The panel
renders between the activity area and the bottom rail whenever the list is
non-empty: a done-counter header plus one row per item, styled by status
(completed ✓ green, in_progress ▶ cyan bold, pending ○ dim). Rows are
width-truncated (string-width-based, ellipsis reserving one column) so each
occupies exactly one terminal line inside the paddingX=1 Box — the panel height
is structurally computable (0 when empty, else header + N rows) and the caret
math counts those rows like the busy block's.

**Multimodal attachments (C3)** give the interactive chat image input through
three seams, all in the chat surface (print mode, the task runner, and
subagents stay single-argument — attachments are out of scope there):

1. **Loader** (src/chat/images.ts) — `loadImageAttachment` is the ONLY place a
   file becomes an Anthropic image block: path resolution against the workspace
   cwd, regular-file check, the conservative 5 MiB raw-file cap (base64 expands
   ~1.37×, keeping the payload well inside the API's ~10 MB limit), the
   case-insensitive extension → media_type map (png / jpg / jpeg / gif / webp —
   the SDK's four-literal union), and base64 encoding. It returns a result
   object, never throws; `validateImageBlocks` re-checks queued blocks
   fail-closed (`AttachmentError` naming the offending index) and
   `IMAGE_TOKEN_ESTIMATE` (1,600 — the standard tier's 1,568-visual-token cap
   rounded up) is the single token-accounting constant.
2. **Session** (src/chat/session.ts) — `send()` gained a fourth positional
   parameter: queued blocks are validated BEFORE the history push, so a
   malformed attachment throws with history, guards, and compaction untouched
   and the provider never called. On success the user message content becomes
   `[...images, { type: "text", text }]` — images ride AHEAD of the text, the
   order Anthropic documents; with no attachments the content stays the plain
   string, so every existing call site is unchanged. JSONL persistence needs
   no change: messages serialize verbatim, so image blocks round-trip through
   resume untouched.
3. **Estimation + TUI** (src/chat/compaction.ts, src/chat/tui.tsx) —
   `estimateTokens` excludes image blocks from character accounting and charges
   the fixed constant instead (base64 length says nothing about visual-token
   cost); messages without images keep the exact JSON fast path. The TUI adds
   `/attach <path>` (queue + `📎` indicator line between the todo panel and the
   rail, width-truncated to one terminal line, counted by the caret math),
   snapshot-consumes the queue at each send, and clears it on `/clear` and
   successful `/resume`. The summarizer ladder is text-only by design —
   `mergeTranscript` / `textOnlyTranscript` contribute the message's text and
   drop the images — while the verbatim tail (`selectTail` / `buildReplacement`)
   keeps image blocks byte-identical. Non-Anthropic providers fail at the
   provider boundary: the OpenAI adapter's existing pin rejects image blocks
   with a loud bad-request error.

**Background jobs (C4)** give the interactive chat detached long-running
commands through three seams (print mode, the task runner, and subagents wire
no registry — background jobs fail closed there):

1. **Registry** (src/chat/jobs.ts) — `BackgroundJobRegistry` owns one chat
   process's job lifecycle. `start(command)` spawns `sh -c` detached (stdin
   ignored, stdout/stderr piped and merged into a tail-keeping buffer capped
   at 16,000 chars with a `truncated` flag), assigns sequential ids, and
   returns immediately; an exit watcher stamps status/exit code/`finishedAt`
   and prunes finished jobs oldest-first past 32 retained. `kill(id)` sends
   SIGTERM and escalates to SIGKILL after a 1s grace; killed jobs keep
   `exitCode: null`. `dispose()` is bounded and idempotent — SIGTERM every
   pending job, settle within the grace, SIGKILL, clear timers. The registry
   never throws: every failure (unknown id, finished job, the 8-concurrent cap,
   disposed, non-local sandbox) comes back as an honest error object.
2. **Tool seam** (src/tools/index.ts) — `run_command` grows an optional
   `run_in_background` property (boolean | null) present only when a registry
   is wired; `true` launches via `jobs.start` and returns the job id
   immediately, and `timeout_ms` does not apply. A `jobs` tool
   (list / output / kill) appears alongside it. Without a registry neither
   surface exists — strict input validation rejects `run_in_background` as an
   unknown field, so subagents, the fix loop, and print mode fail closed.
3. **Wiring** (src/chat/session.ts, src/chat/tui.tsx, src/index.ts) —
   `ChatSessionOptions.jobs` is optional; `cmdChat` builds ONE registry per
   chat process (fresh and resumed launches share it) and `await
   jobs.dispose()` between TUI exit and MCP teardown. Jobs are process state:
   a mid-turn interrupt stops the turn but leaves running jobs untouched, and
   two sessions on one registry see each other's jobs.

**Stop hooks + tool matcher (C5)** close the Claude Code-compatibility gap in
the hooks system — entries could not be scoped to tools, and no event fired
when a turn completed:

1. **Matcher** (src/config/index.ts, src/hooks/tools.ts) —
   `hooks.preToolUse` / `hooks.postToolUse` entries accept an optional
   `matcher`: a tool name or `|`-separated alternatives, matched exactly (no
   regex — `read_file|edit_file` matches those two names). Undefined, empty,
   or `*` matches every tool; non-matching entries are skipped entirely — not
   executed, not recorded — and an array with zero matches is a no-op that
   aggregates to allow. Run-level (`preGate`/`postGate`) and `stop` entries
   reject `matcher` at config load (fail-closed ConfigError), as does any
   non-string value.
2. **Stop engine** (src/hooks/stop.ts) — `hooks.stop` entries receive
   `{hook_event_name: "Stop", session_id?, stop_hook_active, cwd}` as JSON on
   stdin. Exit 0 allows (stdout JSON may carry a top-level `{decision:
   "block", reason}` — Claude Code's Stop shape, not nested under
   `hookSpecificOutput`; malformed JSON allows); exit 2 blocks with its stderr
   as the reason; exit 49 blocks as the halt extension (default reason "hook
   signalled halt (exit 49)"); anything else — including timeout and spawn
   failure — is a NON-BLOCKING error, recorded only. Aggregation: any block
   blocks, first reason wins (default "Stop hook blocked completion").
3. **Loop integration** (src/loop/step.ts) — stop hooks fire ONLY at
   `settle("completed")` points: end_turn/stop_sequence and the text-only
   `max_tokens` truncation of the final response. They never fire on refused
   turns, guard-stops, provider errors, exhausted retries, or mid-turn
   interrupts. A blocked completion appends the reason to history via
   `history.appendFeedback` and the loop continues in the same turn;
   continuations pass `stop_hook_active: true` and are capped at
   `MAX_STOP_CONTINUATIONS` (3) per turn — past the cap the turn completes
   anyway with an honest reason recorded. Continuations are normal loop
   iterations, so the token/wall/stuck guards still apply.
4. **Wiring** — `ChatSessionOptions.stopHooks` / `TaskRunnerOptions.stopHooks`
   (the TUI's every session, the task runner's session, and print mode via
   ChatSession fire them; an empty array is unset). Subagent delegates, the
   fix loop, and the task tool do NOT forward stop hooks. Each run is recorded
   as a SessionEvent `{type: "hook", event: "stop", decision}` so the audit
   trail shows every stop pass.

**Plan mode (C6)** adds a fourth permission mode — read-only exploration
with a proposed-plan approval gate — so the agent can survey the codebase and
present a plan before touching anything:

1. **Mode surface** (src/types.ts, src/permissions/policy.ts) —
   `PermissionMode` is `"default" | "edits" | "plan" | "bypass"`; Shift+Tab and
   `/mode` cycle `default → edits → plan → bypass`. `modeAutoApproves` returns
   false for plan: it restricts capability instead of relaxing approval, so
   ask rules stay asks in plan mode.
2. **Toolset filtering** (src/chat/planMode.ts) — `PLAN_MODE_READ_ONLY_TOOLS`
   is an explicit allowlist (read_file, glob, grep, find_code, file_api,
   trace_calls, repo_map, web_fetch, use_skill, question, todo);
   `filterPlanModeTools` keeps only those names, order-preserving. Excluded
   tools fail closed by absence: a plan-mode call to `write_file` or
   `run_command` is simply an unknown-tool is_error — there is no deny path to
   bypass. `createExitPlanModeTool` exposes the proposal surface with a strict
   `{plan: string}` schema (empty plan → is_error, seam never called); it is
   wired in the ChatSession constructor only when an approval seam exists and
   no custom tool already takes the name.
3. **Approval + re-issue** (src/loop/step.ts, src/chat/session.ts) —
   approving `exit_plan_mode` runs the normal approval seam
   (`{tool: "exit_plan_mode", resource: <plan>}`), flips the session mode to
   default, and sets `planApproved`; the loop checks that seam after the
   interrupt check and before the steering drain, settling `plan-approved`.
   `send()` consumes the status internally: it appends framed plan feedback
   ("The user approved your plan — execute it now with the full toolset") and
   re-issues ONE turn with the full toolset, the default system prompt, and
   the same guards — at most one continuation per approval. Rejecting keeps
   plan mode with an is_error revise message; the model revises and calls
   `exit_plan_mode` again.
4. **TUI** (src/chat/tui.tsx) — magenta `plan` rail badge, the plan-approval
   prompt renders the plan (2000-char truncate) with approve/reject-only keys
   (`1/y` approve, `3/n/esc` reject — no "always" option, and the
   always-persist guard excludes exit_plan_mode by construction), and approval
   flips the display mode to default with a system item. PLAN_MODE_NOTE rides
   the plan-mode system prompt only. Plan mode is interactive-only: print and
   task-runner sessions never sample it, so `plan-approved` never surfaces
   there (the task-runner TaskStatus member exists solely for the
   passthrough typecheck — fail-closed needs-human if ever reached).

**Checkpoints & rewind (C7)** captures the conversation state before every accepted turn so `/checkpoints` can list the states and `/rewind <n>` can restore history to any of them — interactive only, with durable markers in the session JSONL:

1. **Checkpoint store** (src/chat/checkpoints.ts) — `CheckpointStore` keeps at most MAX_CHECKPOINTS (20) entries, pruning oldest-first by insertion order; `capture` deep-copies the whole history with `structuredClone` (later mutations cannot corrupt a snapshot), `list` returns newest-first, and each entry carries a deterministic preview (80-char truncation of the last user/text message, "(attachment)" for image-only, "(empty conversation)" when history is empty — computed by a never-throws helper). `rehydrate` rebuilds a store from replayed entries under the same cap.
2. **Session capture + rewind** (src/chat/session.ts) — a session built with `checkpoints: true` captures one checkpoint per send() after attachment validation and before the user message is pushed (an AttachmentError send captures nothing); capture and marker writes are best-effort (loud console.error, never a dead turn). `rewindToCheckpoint` replaces messages in place with a fresh deep copy (the checkpoint stays in the store — rewinding is reversible), resets the measured-token baseline, clears the todo checklist, and tracks persistFrom for the replacement; `checkpoints()` lists newest-first, and `reset()` clears the store along with messages. The store exists only when enablement is set — print/task-runner/subagent sessions never enable it (the C4 jobs precedent), and a rewind on a non-enabled session throws fail-closed.
3. **Durable log markers** (src/chat/persistence.ts) — capture appends `session.checkpoint {checkpointId, preview?, at}` and rewind appends `session.rewind {checkpointId, at}` to the session JSONL (no sidecar file, no verbatim message dumps). loadSession replays in one pass over the strict-replay rules: a checkpoint event snapshots the CURRENT replayed messages (the marker precedes the message events it guards), a rewind marker restores a deep copy of the looked-up checkpoint (unknown id throws — fail-closed like every other corrupt-log case), and session.reset clears both messages and checkpoints. LoadedSession carries the reconstructed checkpoints; resumeFrom rehydrates them, so resumed sessions keep rewinding across restarts.
4. **TUI commands + wiring** (src/chat/tui.tsx, src/index.ts) — `/checkpoints` renders numbered preview + timestamp rows (newest-first); `/rewind <n>` reads the fresh listing at selection time (never a stale reference), restores history, and appends a system marker item — ink Static is append-only, so discarded turns stay visible above the marker (the marker documents the rewind rather than hiding history). Commands dispatch only while idle (busy/pending gating), so a rewind cannot race a running turn. Only cmdChat → launchChat wires `checkpoints: true`; cmdChatPrint and the task runner pass no enablement, so their logs stay free of checkpoint events.

**Cost tracking (C8)** records provider usage per step and renders per-model token totals with optional dollar estimates via `/cost` — estimates come ONLY from user-configured `pricing:` entries, and the ledger survives `/clear` and rewind:

1. **Usage ledger** (src/chat/cost.ts) — `UsageLedger` accumulates steps and token counts (input, output, cache read/write) keyed by model. The key is the provider's CURRENT model string at note time, so a `/model` hot-swap starts a separate entry (R1). `note` clamps every reported count through a never-throws helper: missing, non-finite, or negative → 0, so malformed or foreign-provider usage can never crash a turn. `entries()` returns copies in first-seen order — callers cannot mutate the ledger through them.
2. **Estimates from config only** (src/chat/cost.ts, src/config/index.ts) — `estimateModelCost` sums the priced components: input/output at the required `inputPerMTok`/`outputPerMTok`, cache at the optional `cacheReadPerMTok`/`cacheWritePerMTok`. No built-in price table ships (prices change — invented numbers are lies); a model with no `pricing:` entry yields `estimate: null` ("not priced"). Cache tokens reported without a cache price are EXCLUDED from the estimate and flagged (`cacheExcluded`), and the report states the exclusion explicitly. Config validation is fail-closed like every other section: closed record (`PRICING_KEYS`), finite numbers ≥ 0 (0 = free/local is legal), unknown fields → ConfigError.
3. **Session wiring** (src/chat/session.ts) — `recordUsage` feeds every completed provider step's usage into the ledger; `costUsage()` pairs ledger entries with estimates from the session's `pricing` option. `reset()` (/clear) deliberately does NOT clear the ledger — billing is fact (R6): a discarded turn was still billed, and the report shows it. The ledger is never persisted (no JSONL markers): resume starts a fresh ledger. Pricing is wired only through cmdChat → launchChat (R5/A6); print-mode and task-runner sessions pass no pricing, so their reports are tokens-only.
4. **Report formatting + TUI** (src/chat/cost.ts, src/chat/tui.tsx) — `formatTokenCount` (999 / 1.2k / 3.4M), `formatCost` (≥$1 → 2 decimals; <$1 → up to 4 with trailing zeros stripped; rounds-to-zero → "$0.00"), and `costReportLines` are pure never-throws formatters: per-model rows, an explicit cache-exclusion note, totals summing the priced estimates only, and a pricing-status note when no row is priced. `/cost` renders the report as a system item; the command is interactive-only by absence — print and task-runner have no surface for it.

**MCP resources + prompts (C9)** extends the MCP client beyond tools to the protocol's other two primitive surfaces — resources (readable content addressed by URI) and prompts (server-defined message templates) — as optional capabilities negotiated at initialize, with slash-command invocation in the interactive TUI:

1. **Capability-gated discovery** (src/mcp/client.ts) — after the tools/list handshake, the client probes resources/list and prompts/list ONLY for surfaces the server ADVERTISED in its initialize capabilities (`advertisedCapabilities` reads `capabilities.resources`/`capabilities.prompts` as plain objects). A tools-only server is never probed — its silence on optional calls can never wedge start() (the legacy fixture class stays green); an advertised-but-failing probe degrades to an empty list (JSON-RPC error, timeout, transport death, malformed result all caught). Entries missing uri/name strings are skipped; the accessors return defensive copies.
2. **readResource + getPrompt never throw** (src/mcp/client.ts) — readResource joins text contents verbatim, renders blob resources as an honest placeholder (`[blob: <mime>, N bytes decoded]` from the actual decoded byte count), and surfaces unknown/malformed results as `{ok:false, error}`. getPrompt renders message blocks through the SAME `joinContentBlocks` renderer as tool results (one honest block renderer for both surfaces), defaults missing roles to "user", and returns `{ok:false}` on a dead server or malformed result.
3. **`mcp_resource` tool** (src/mcp/resourceTool.ts) — fail-closed by absence: the tool exists only when at least one connected client exposes resources (strict schema `{action, server, uri}` — all required, nullable unions; execute validates action values itself). `list` renders `server · uri · name — description` rows ("no MCP server exposes resources" when empty); `read` requires a uri, routes by explicit server, and REFUSES ambiguous uris (`exists on multiple servers (a, b) — pass server to disambiguate`) rather than guessing. execute() never throws — every failure is an is_error result.
4. **Prompt slash commands** (src/mcp/prompts.ts) — buildPromptCommands names each advertised prompt `/mcp_<server>_<prompt>` through the shared `sanitizeMcpName` (characters outside [a-zA-Z0-9_-] → `_`, 64-char cap, `_2`/`_3` collision suffixes), so commands stay unique across servers. `parsePromptArgs` is pure: `key=value` tokens, unknown-name and missing-required errors, values may contain `=`. `renderPromptText` joins rendered messages with blank lines; an empty render refuses to send rather than posting nothing.
5. **Wiring** (src/index.ts, src/chat/tui.tsx) — the connected note reports the full surface (`N tools, M resources, K prompts`); the resource tool joins extraTools on all three surfaces (chat, print, task runner — it is a tool, not TUI state); prompt commands are cmdChat-only by absence (print/task never build them — the C4 jobs precedent). The TUI dispatches prompt commands between /attach and the generic slash fallback (the skill regex `/^\/([a-z0-9-]+).../` excludes underscores, so the two cannot collide), with hints + Tab completion. The plan-mode allowlist is unchanged — mcp_resource is not added. No new config keys; no SessionEvent/persistence changes.

**@-mentions (C10)** attach workspace files to human-typed messages: every whitespace-delimited `@path` token resolves under the same confinement rules every file tool enforces, and the file contents ride verbatim after the typed text. Expansion sits at the session seam, and an unresolvable mention fails the turn loudly before any mutation:

1. **Strict syntax** (src/chat/mentions.ts) — `parseMentions` splits on whitespace; a token starting with `@` plus ≥1 character is a mention — bare `@` and mid-token `@` (`email@host`) are not. Tokens are taken literally: no punctuation stripping, no space-containing paths (a stated limitation), no escape syntax. The same rule governs every surface.
2. **Resolution reuses the tool confinement** (src/chat/mentions.ts) — `resolveMention` resolves through the exported `resolveWorkspacePath` (the single confinement rule: absolute paths rejected, lexical escapes rejected, symlink canonicalization), requires a regular file, fits `MENTION_MAX_BYTES` (1 MB — the scan-cap precedent; size messages reuse `formatBytes`), and is text (a NUL byte rejects). It never throws — every failure is `{ok:false, error}` naming the token. `relPath` is computed against `realpath(cwd)`, so `[file:]` headers show workspace-relative paths.
3. **Session-level fail-closed seam** (src/chat/session.ts) — `expandMentions` runs inside `send()` exactly where C3's `validateImageBlocks` sits: before the history push, before checkpoint capture, before guards/compaction. Zero mentions → byte-identical text (the seam is invisible when unused); otherwise the typed text first, then `[file: <relPath>]\n<content>` sections joined by blank lines — first-occurrence order, deduplicated by resolved path (`@foo` and `./foo` attach once). The first unresolvable token throws `MentionError` (same shape as `AttachmentError`): no message pushed, no checkpoint captured, provider never called. Subagents are excluded by construction — the task tool builds `childMessages` directly and never passes through `send()`.
4. **Per-surface error routing** (src/index.ts, src/chat/taskRunner.ts) — the TUI surfaces `MentionError` through the existing runTurn catch as an error item (the typed text stays echoed). Print catches it around `session.send`, logs `mention error: <message>`, and exits with the config-error code. The task runner returns a needs-human result naming the failing token — the session stays resumable for inspection.
5. **Hints + Tab completion** (src/chat/tui.tsx) — while idle, when the input's last token starts with `@`, the hint slot shows up to 6 prefix-matched workspace files from `listMentionCandidates`: `git ls-files --cached --others --exclude-standard` inside a repo (ignored files never hint), falling back to a bounded sorted walk (noise dirs skipped, 500 cap) outside one. The list is cached per mention episode and cleared at turn start; lone Tab replaces the trailing token with the first candidate (keeping the `@`, so the result stays a mention); the slash and mention hint sets are mutually exclusive by construction.

**Notifications (C11)** signal the user when the interactive chat needs them: approval prompts, completed turns, and finished background jobs each fire one event through an optional notifier built from the `notifications:` config section (terminal bell + external command). Inform-only — exit codes are never interpreted, and no failure may kill a turn, a job, or the chat:

1. **Closed config record** (src/config/index.ts, src/types.ts) — `notifications: { bell?: boolean; command?: string }` validates fail-closed like every other section: unknown keys → ConfigError (`NOTIFICATION_KEYS`), `bell` must be a boolean, `command` must be a string non-empty after trim (the value is preserved verbatim — trim is validation, not mutation). A missing section → undefined; an empty section is valid but inactive. The config template is unchanged — notifications is optional UX.
2. **Inform-only notifier** (src/chat/notify.ts) — `createNotifier(section, host)` returns `undefined` when the section is absent or carries neither effect (inactive by absence — sessions hold no notifier at all). The bell writes `\x07` through an injectable `write` seam (default `process.stdout.write`); the command spawns detached (`sh -c`, own process group) with hooks-shaped JSON `{...event, cwd}` on stdin — the `event` key at top level, the same shape family the hooks engine uses — stdout/stderr ignored, exit codes never interpreted and never awaited. Spawn/write failures surface through an injectable `log` seam; the notifier never throws.
3. **Session seams** (src/chat/session.ts) — `ChatSessionOptions.notify` wraps the approval seam so `{event:"approval-needed", tool, resource}` fires BEFORE the prompt is presented; the wrapped seam is forwarded to subagent task tools as-is, so delegate and plan approvals notify too. `send()` fires `{event:"turn-complete", status}` right before the return, for every terminal status except `"interrupted"` (a user-steered interrupt means the user is right there). Every session-side notify call is wrapped defensively — a throwing notifier can never kill a turn or an approval.
4. **Job completion** (src/chat/jobs.ts) — `BackgroundJobRegistryOptions.onJobFinished` fires ONCE after the status transition, the `finishedAt` stamp, and pruning: natural completion (`"completed"` + exit code) and kill (`"killed"`, exitCode null) both converge in the single exit-watcher resolution (dispose's kills too). A throwing callback never skips pruning and never escapes the watcher.
5. **Wiring — interactive chat only** (src/index.ts, src/chat/tui.tsx) — cmdChat builds the notifier from `config.notifications` (cwd + log) and forwards it through `ChatLaunchOptions.notify` to every session the TUI builds, fresh AND resumed alike; the registry's `onJobFinished` adapts the finished-job snapshot into the `job-complete` event. cmdChatPrint and the task runner never wire notify (absent by construction — the C4 precedent); no new TUI surface, no SessionEvent/persistence changes, no new tool schemas, plan-mode allowlist unchanged.

**Custom slash commands (D1)** let users define `/name` prompt templates — markdown files under `.shepherd/commands/` (Shepherd workspace), `<cwd>/.claude/commands/` (Claude Code project), and `~/.claude/commands/` (Claude Code user) — discovered at chat launch, rendered with argument substitution, and sent as one user turn:

1. **Three-source discovery** (src/chat/commands.ts) — `loadCustomCommands(cwd, homeDir)` scans ascending precedence: claude-user, claude-project, workspace (highest — a later source replaces an earlier one with the same sanitized name). Frontmatter parsing, the description fallback, and the name sanitizer ([a-z0-9-], 64-char cap) are shared with the skills system (exported from src/chat/skills.ts — one honest parser, no second dialect); `name` frontmatter overrides the filename stem; empty templates, unreadable entries, directories named like commands, and missing dirs are skipped without error. Output sorted by name.
2. **Honest rendering** — `renderCustomCommand` substitutes `$ARGUMENTS` (the full trimmed args string) and `$1`–`$9` (nth whitespace-split token, empty when absent) in one pass (`.match()` for detection — `.test()` on a /g regex is stateful). A placeholder-free template with non-empty args gets the args appended under a `---` separator, so user input is never silently dropped; a placeholder-only template with no args renders empty and the dispatch reports that honestly without sending a turn (the C9 precedent).
3. **Dispatch — commands before skills** (src/chat/tui.tsx) — the exported pure `resolveSlashInvocation(text, commands, skills)` carries the `/name args` regex (the same shape the inline skill dispatch used) and prefers a custom command over a same-name skill. Built-in TUI commands and MCP prompt commands dispatch ahead of it and are untouched; sanitized command names never contain underscores, so `/mcp_<server>_<prompt>` collisions are impossible by construction. The queued attachment snapshot is consumed exactly once per command/skill turn (C3); an empty render errors BEFORE the queue is consumed, so queued images survive to the next message.
4. **Hints + Tab completion** — custom commands appear between built-ins and skills in both the slash-hint and completion passes (same 48-char truncation, 6-item cap, idle-only single-token `/` gates); `/help` gains one line documenting `/<command>` and its discovery directories.
5. **Interactive-chat-only wiring** — launchChat loads commands once beside skills (real home, so `~/.claude/commands` is discovered in production) and passes them to ChatApp as an optional `customCommands` prop; cmdChatPrint, the task runner, and subagents never load commands (absent by construction — the C9/C11 precedent). No new config keys, no SessionEvent/persistence changes, no tool schemas — commands are user-facing templates; the agent never invokes them (no catalog, no use_command tool), and the plan-mode allowlist is unchanged.

**LSP diagnostics (D2)** gives the agent push-based language-server diagnostics for workspace files — a `lsp_diagnostics` tool backed by user-configured stdio LSP servers (`lspServers` in `.shepherd.yaml`), so it can check its own edits without running a full build. Servers are user-installed; a missing or misbehaving server is an honest error, never a fabricated clean report:

1. **Closed config record** (src/config/index.ts, src/types.ts) — `lspServers: Record<string, LspServerConfig>` validates fail-closed like every other section: server names must match `[a-zA-Z0-9_-]+`, `command` required, `extensions` REQUIRED (non-empty array of dot-prefixed strings — a server that watches nothing is a config bug, not a no-op), `args`/`env`/`languageId`/`timeoutMs`/`enabled` optional (closed `LSP_SERVER_KEYS` record; unknown keys → ConfigError). `enabled: false` entries are parsed but never routed or spawned.
2. **Protocol client** (src/lsp/client.ts) — `LspClient` speaks NDJSON JSON-RPC over stdio: initialize → initialized handshake (clientInfo `{name:"shepherd"}`, rootUri from the workspace, empty capabilities), didOpen v1 / didChange full-text version bumps, and `textDocument/publishDiagnostics` collection keyed per document URI. `requestDiagnostics` NEVER throws — every failure is an honest result: timeout (default 60s, named method), server death (exit code/signal), malformed payload, superseded waiter (concurrent same-uri requests: the newer one wins, the stale waiter gets an honest reason), stopped, not-running. `normalizeDiagnostics` keeps only well-formed entries (string message, numeric 0-based range, severity only when numeric, source only when a non-empty string). `stop()` is idempotent and never throws; the stdin no-op error listener is deliberately never detached (late-EPIPE protection after the child dies).
3. **Lazy registry** (src/lsp/registry.ts) — `LspRegistry` routes files to servers by extension (first match in config order, case-insensitive; `languageId` defaults to the extension minus the dot), starts servers lazily on first routed file, and caches start failures (single-flight — two concurrent files for one dead server get one honest reason, no spawn storm). Unrouted files get "no language server configured" WITHOUT touching disk (routing is checked before the read); unreadable files get "cannot read file"; `dispose()` is bounded (Promise.allSettled) and idempotent, killing every child.
4. **`lsp_diagnostics` tool** (src/tools/index.ts) — fail-closed by absence: the tool exists only when at least one server is enabled (it rides the same extraTools channel as MCP tools). Strict schema `{paths: string[]}` (≤20 per call); execute is defensive — non-object input, non-array paths, and empty paths are is_error results, never throws. Workspace confinement runs FIRST (any escape fails the whole call before any server starts). Rendering: `relPath:line:col [severity] source: message` (0-based LSP → 1-based; severity 1–4 → error/warning/information/hint, missing → "unknown"; source omitted when absent), empty → `no diagnostics`, >100 diagnostics per file → truncation note, >20 paths → truncation note.
5. **Fix-loop resource + wiring** (src/loop/step.ts, src/index.ts) — `toolResource` for lsp_diagnostics is the comma-joined requested paths (strings only — it runs on raw pre-validation input for display and hooks); default-allowed like file tools, plan-mode allowlist unchanged. All three surfaces (chat, print, `shepherd task`) build the registry beside MCP and dispose it on every exit path (including the MentionError path); the internal task tool and eval loops call workspaceTools directly and never get a registry — the tool is absent there by construction.

**Seatbelt sandbox (D3)** gives macOS users a real sandbox without Docker — a third `sandbox.mode`, `seatbelt`, runs gate stages and agent commands under `sandbox-exec` with a generated Seatbelt profile. The profile generator is pure and deterministic; the runner branch mirrors local mode's detached spawn/timeout semantics exactly:

1. **Profile generator — pure, deterministic** (src/gates/seatbelt.ts) — `seatbeltProfile(root, network)` emits the profile in one exact rule order; Seatbelt is last-match-wins (verified empirically), so order is load-bearing: `(version 1)` → `(allow default)` (baseline: reads, exec, and mach IPC stay allowed) → `(deny network*)` ONLY when `network: none` (cuts every network operation — TCP/IP, loopback bind/connect, and AF_UNIX sockets, verified EPERM; stricter than docker's isolated loopback, documented) → write-confinement `(deny file-write* (require-not (subpath ...)))` over the workspace root plus all four temp-path forms (`/tmp`, `/private/tmp`, `/private/var/folders`, `/var/folders`) → `(allow file-write* ...)` for `/dev/null` and `/dev/tty` LAST, so it wins over the write deny for those two devices. `root` is embedded verbatim — the runner realpath's the cwd before calling; Seatbelt resolves symlinks before path matching (verified), so both symlink forms match either access form. `seatbeltArgv` passes the profile as a single argv element (no shell interpolation hazard); the command goes through `sh -c` exactly like local mode. `seatbeltAvailable()` is the platform check — sandbox-exec ships with every macOS.
2. **Runner branch** (src/gates/runner.ts) — after local, before docker. `!seatbeltAvailable()` → the full honest-error RunResult (`sandbox-exec is unavailable` — the docker-missing precedent), never a fabricated run. Otherwise the cwd is realpath'd for the profile root (try/catch — a truly unusable cwd surfaces honestly through spawnTracked's existing spawn error, so runCommand never throws), then detached `spawnTracked` exactly like local mode, so timeout kills the whole tree through sandbox-exec (SIGTERM → grace beat → SIGKILL). stdin passthrough is native — no docker `-i` equivalent needed.
3. **Every mode-enumerating surface names seatbelt honestly** — config validation accepts `"seatbelt"` (the error message names all three modes; `SANDBOX_KEYS` and the built-entry default unchanged), the CLI `--sandbox` flag accepts seatbelt (type, help, validation), the background-jobs guard names both non-local modes (`docker and seatbelt background jobs are out of scope`), and the runtime-stage guard generalizes (`docker and seatbelt cannot serve the loopback probe`). The config template's sandbox comment names all three modes. Defaults unchanged — gate stays docker, task-runner stays local, chat jobs stay local; seatbelt is always an explicit opt-in.
4. **Documented limitations** — reads and exec stay allowed (toolchains need system + cache reads; with the network cut and write confinement, exfiltration and persistence are blocked, but captured output could echo secret content into logs — docker remains the mode for truly untrusted code). `network: none` cuts loopback too: Seatbelt cannot separate TCP bind from unix listen (both are `network-bind`, verified), so loopback-server workloads (mock servers, e2e probes) use `network: allow` or docker. The profile shape is closed — no per-command or user-editable profiles, no injection from config or command strings; the inline `-p` profile string only.

**Plugin system (D4)** adds config-declared in-process plugin modules — local TypeScript/JavaScript files named in `plugins:` config whose default export contributes agent tools to every agent surface. Plugins ride the same `extraTools` channel as MCP and LSP tools; loading is fail-soft and the descriptor contract is validated strictly:

1. **Types + config** (src/types.ts, src/config/index.ts) — `PluginSpec = { path: string; enabled?: boolean }` (`path` is the module file, workspace-relative or absolute; `enabled` defaults true; configured plugins are user-trusted, the mcpServers/lspServers trust model, and run in-process with the harness's full privileges — no in-process sandbox). `ShepherdConfig.plugins?: Record<string, PluginSpec>`. Config validation: `"plugins"` joins TOP_LEVEL_KEYS; `PLUGIN_SPEC_KEYS = { path, enabled }` (closed); each plugin name must match `[a-zA-Z0-9_-]+`, `path` is a required non-empty string, `enabled` an optional boolean — strict (unknown keys / invalid names rejected, the mcpServers precedent). No default changes — no `plugins:` key = zero behavior change.
2. **Loader — fail-soft** (src/plugins/index.ts) — `loadPlugins(config, cwd)` iterates `config.plugins ?? {}` in config order and never throws (the MCP `startMcpServers` precedent): `enabled === false` → disabled note + skip; else resolve `path` against cwd (absolute passes through), `await import(pathToFileURL(abs).href)`, take the default export, validate the descriptor strictly (`{ tools: [...] }` closed keys; each tool `{ name, description, inputSchema?, execute }` closed keys; `name` matches `[a-zA-Z0-9_-]{1,64}` — rejected, never truncated), on success wrap each tool + a loaded note. ANY failure (missing module, import error, missing/invalid default export, descriptor or tool validation failure) → a failed-to-load note naming the plugin + the error, the plugin skipped, the run continues.
3. **Tool wrapping — PluginTool → ToolExecutor** (src/plugins/index.ts) — `definition.input_schema = inputSchema ?? { type: "object" }` (the `strict` flag omitted — the plugin's own schema governs). The wrapped execute: eager `validateToolInput(schema, input)` — a non-null result returns the validation error as `is_error` WITHOUT calling the plugin's execute (the client-owns-validation precedent); else `await tool.execute(input)` in try/catch — a throw returns an attributed `is_error` (`plugin tool "<name>" (plugin "<pluginName>") failed: <message>`), never crashing the loop. Sync and async execute are both supported (the wrapper awaits either).
4. **Wiring — three surfaces, precedence by order** (src/index.ts) — cmdChat, cmdChatPrint, and cmdTask each call `loadPlugins(config, cwd)` beside `startLspRegistry`; plugin tools append AFTER MCP and LSP in extraTools, so the existing first-wins dedup in src/chat/session.ts gives workspace > MCP > LSP > plugins with NO new collision code. Chat passes the plugin notes into the startup-notes channel (`mcpNotes: [...mcp.notes, ...plugins.notes]`); print mode and the task runner load plugins but never display notes (the MCP precedent). session.ts, planMode.ts, fixLoop.ts, taskRunner.ts, and tui.tsx are UNCHANGED — plugins ride extraTools and inherit workspace-wins collision handling, plan-mode exclusion by absence, and fix-loop/eval/internal-task-tool absence by construction (the D2 precedent).

**Session fork (D5)** adds conversation branching — `/fork` deep-copies the live history into a new independent session under a fresh id, with its own self-contained JSONL log; the parent session and its log stay untouched and both branches diverge independently (later turns on either side never touch the other's history). The fork rides the existing `resumeFrom` + `makeSession` seams — src/chat/session.ts, src/index.ts, and src/config/index.ts are UNCHANGED:

1. **Persistence — session.fork marker + strict replay** (src/chat/persistence.ts) — `SessionLogEvent` gains `{ type: "session.fork"; parentId: string; messages: BetaMessageParam[]; at }`: replay REPLACES the history with the carried messages (the `session.compact` mechanism), so the fork's log is self-contained and resumes standalone (`--resume <forkId>` or `/resume <forkId>` reconstructs the full conversation at fork time). Replay is fail-closed (the checkpoint/rewind-marker precedent): `parentId` a non-empty string, `messages` an array — a corrupt marker fails loudly with a line-numbered error. Checkpoints are NOT carried: the fork's checkpoint store starts empty and the first post-fork capture IS the fork point (the checkpoints.ts "no verbatim message dumps" philosophy — the marker carries history once, never checkpoint snapshots). `LoadedSession` is unchanged — `parentId` stays provenance in the log; lineage surfacing is out of scope.
2. **/fork command** (src/chat/tui.tsx) — idle-gated beside `/resume` (the same gating `/resume`, `/checkpoints`, `/rewind` use — a fork mid-turn is not allowed). With an argument → an honest note (`/fork takes no arguments`); empty history → `nothing to fork yet` and NO session is built. Otherwise `crypto.randomUUID()` + `structuredClone(session.messages)` + `makeSession({ sessionId: forkId, messages })` — the fork takes the fresh id and copied history through the EXISTING `resumeFrom` mechanism, inheriting every seam (shared permissions array, bridge approval/event seams, persist flag, checkpoints enablement, pricing, notify, jobs, skills). When `persisted` → `appendSessionEvent(cwd, forkId, { type: "session.fork", parentId, messages, at })` in try/catch — a log-write failure appends an honest note (`fork log write failed (<err>) — the fork is in memory only`) and the switch still proceeds. `setSession(next)` + `setAttachments([])` (the `/resume` precedent); note `forked session <forkId> from <parentId> (N messages)`. The parent session and its log stay untouched.
3. **Hints, help, completion** (src/chat/tui.tsx) — `BUILTIN_HINTS` + `HELP_TEXT` gain `/fork` beside `/resume`; Tab completion derives from `BUILTIN_HINTS` automatically (no new completion code).
4. **Composition + scope** — `/resume <id>` makes a saved session live, then `/fork` branches it (the natural two-step path). Interactive-chat only: print mode, the task runner, and subagents never fork (absent by construction, the C4/C7 precedent); no config keys — `/fork` is a command, not configuration.

**Provider OAuth (D6)** adds `kind: "oauth"` — an OAuth-authenticated Anthropic provider that rides the existing `AnthropicProvider` wire protocol: tokens come from Claude Code's OAuth flow instead of an API key env var, stored in the platform keychain and refreshed before expiry:

1. **Token storage — platform keychain** (src/providers/oauth.ts) — `OAuthTokenStore { get, set, remove }` over `OAuthToken { accessToken, refreshToken, expiresAt, scopes }`. darwin → `KeychainTokenStore` via the `security` CLI (execFileSync arg-array form — no shell interpolation of provider names or token JSON; service `shepherd-oauth-<provider>`, account `shepherd`); other platforms → `EncryptedFileTokenStore` (AES-256-GCM, key = SHA-256 of the workspace path, random per-write IV, `.shepherd/oauth-tokens.json`). Both fail loudly — typed `ProviderError` kind `"authentication"` — when the keychain or file is inaccessible or corrupt; a missing entry is `null`, never an error.
2. **OAuth flow — PKCE + local callback** (src/providers/oauth.ts) — `startOAuthFlow`: random state + PKCE S256 against Anthropic's standard OAuth app (built-in client id, never user-configured), local `Bun.serve` callback server on a random port, browser open, the callback validates pathname + state (mismatch → loud 400 reject), code → token exchange (POST to Anthropic's token endpoint), store + resolve. Interactive-only, with a loud timeout (5-minute default) — print mode and the task runner never start a flow.
3. **Provider wrapper — transparent refresh** (src/providers/oauth.ts) — `OAuthProvider` implements `Provider` and wraps `AnthropicProvider`: `step()` obtains a fresh token (refresh within 5 minutes of `expiresAt`; a failed refresh fails loudly pointing at re-login), then delegates to `new AnthropicProvider({ apiKey: token.accessToken })`. Absent token → typed `ProviderError` kind `"authentication"`: "OAuth requires interactive login — run `shepherd auth login` first".
4. **Resolution + CLI** (src/providers/index.ts, src/auth/login.ts, src/index.ts) — `resolveProviderEntry` gains the `kind: "oauth"` branch (baseUrl validated as a URL; `apiKeyEnv` ignored); resolution stays synchronous — the token is consulted when the provider steps, not when it resolves. `shepherd auth login|status|logout` (src/auth/login.ts): login runs the flow for every `kind: "oauth"` provider; status prints expiry + scopes, never the token; logout removes stored tokens. src/index.ts carries only the COMMANDS/RUNNERS/HELP registration; src/providers/openai.ts and src/chat/session.ts are UNCHANGED — OAuth rides the existing wire protocol, and no config keys are added beyond `kind: "oauth"`.

**Color themes (D7)** adds `theme: default | colorblind` — TUI color themes over a closed set of semantic roles, display-only by construction:

1. **Theme model** (src/chat/theme.ts) — five semantic roles (`accent`, `success`, `error`, `warn`, `highlight`) map to semantic ANSI color names via `ThemePalette`; `ThemeName` derives from `ShepherdConfig["theme"]` so config validation and the TUI can never drift from the closed set. `default` is EXACTLY the pre-D7 hardcoded palette (cyan/green/red/yellow/magenta — zero visual change for unset configs); `colorblind` swaps the one CVD-confused pair (success → blue, error → redBright) as an ANSI-16 best effort. `resolveTheme(name, env)` applies NO_COLOR precedence (any non-empty value → all-undefined monochrome palette, per no-color.org) and throws on unknown names (fail-closed defense in depth — validation and the /theme dispatch guard upstream).
2. **Config key** (src/types.ts, src/config/index.ts) — `theme` joins `TOP_LEVEL_KEYS`; validation accepts only `"default" | "colorblind"` (anything else, including non-strings, is a `ConfigError`); omission materializes no value — the TUI resolves the default by absence.
3. **TUI wiring** (src/chat/tui.tsx) — every semantic color site reads the resolved palette (`resolveTheme(themeName, process.env)` per render, so NO_COLOR is read live); `meterColor` returns semantic roles (`success | warn | error`) instead of raw colors so the context meter follows the theme. `/theme` sits beside `/mode`: no arg → status naming the active theme, valid name → session-local switch, anything else → an honest rejection naming the closed set. The branch logic is the pure `handleThemeCommand(arg, current)` — testable without rendering. Switching is session-local by design; the `theme:` config key is the persistence mechanism (the status/switch notes say so).
4. **Launch wiring** (src/index.ts) — cmdChat passes `theme: config.theme` into `launchChat` (one conditional line); print mode, the task runner, sessions, and the Provider seam never see a color choice — the standing "semantic ANSI colors only, never a forced background" contract is unchanged, and the palette only ever supplies color NAMES.

## Decisions

- **Block at the tool-policy seam, after hooks and before the permission gate** —
  the policy judges the final merged input and is deterministic; a hook could
  let a blocked write through, so enforcement sits below hooks.
- **Only write_file/edit_file are judged** — run_command can write too, but
  blocking it would break every build/test command; the mandate targets the
  agent's direct file edits, and the gate stage catches the rest at verification.
- **Docs-dir writes are never blocked** — otherwise the first docset write would
  deadlock: the document that unblocks the mandate could not be written.
- **checkDocSet is stateless per call** — no caching; the block lifts the moment
  the docset validates, proven by tests that scaffold docs between calls.
- **Unreadable docs are error, missing/malformed are fail** — a definitive
  violation outranks an undecidable file (mirrors spec-conformance ordering).
- **The spec-driven rule lives in docs-conformance, not spec-conformance** —
  spec-conformance judges a loaded spec; docs-conformance judges whether code
  changed without one. Both read the spec from the base ref when known (the
  tamper-proof principle, unchanged).
- **Config validation fails closed on `require: []`** — an empty list silently
  means ALL kinds in normalization; an explicit error is clearer than a surprise.
- **C1: interrupt is checked BEFORE steering at every boundary** — Esc wins:
  a pending queue survives the interrupt and starts the next turn instead of
  being consumed by a turn that never began (typed intent is never discarded).
- **C1: interrupt is boundary-only** — an in-flight provider call or tool run
  finishes first; the alternative (aborting mid-stream) would corrupt history.
  Synthetic tool_results for unrun blocks keep every tool_use matched, unlike
  guard-stop which drops collected results because the conversation ends there.
- **C1: thinking is display-only** — never persisted, never resumed; the cap
  (last 10 lines) keeps a reasoning flood from pushing the stream off screen.
- **C1: steering joins as ONE user message** — consecutive user messages are
  accepted and merged by the Anthropic API; a provider that rejects the shape
  surfaces it as provider-error rather than silently misbehaving.
- **C2: read-through memo, not an event seam** — `getTodos()` keyed on session
  identity + history length reflects /clear, /resume and mid-turn updates for
  free; an event-driven mirror would need bridge wiring and risk stale state.
- **C2: one-line rows by construction** — width-aware truncation (not wrap-
  ansi) keeps the panel height computable without re-implementing ink's wrap
  model, and nested single-line Text coloring stays safe.
- **C3: validation fails closed BEFORE history mutation** — a malformed block
  throws at the top of `send()` with nothing pushed: history, guards, and
  compaction stay untouched and the provider is never called, so a bad
  attachment can never reach the transcript or the wire.
- **C3: images charge a fixed token constant, not base64 characters** —
  Anthropic bills visual tokens by resolution tier (the standard tier caps at
  1,568; rounded up to 1,600), and encoded length says nothing about that
  cost. Charging characters would spike the context meter and spuriously trip
  compaction thresholds; the constant × 4 chars is divisible by 4, so the
  estimate delta is exactly K × 1,600 per queue regardless of payload size.
- **C3: images ride ahead of the text** — the order Anthropic documents for
  mixed image+text content; the queue is snapshot-consumed per send, so what
  the indicator shows is exactly what the next message carries.
- **C4: jobs are process state, not conversation state** — an interrupt stops
  the turn at the next safe point but running jobs continue: they are OS
  processes with their own lifecycle, and killing them on interrupt would
  destroy work the user asked for. Sessions observe jobs through the shared
  registry, so a resumed or parallel session can poll and kill the same jobs.
- **C4: fail closed without a registry** — the background surfaces
  (`run_in_background` property + `jobs` tool) exist only when a registry is
  wired; strict schema validation rejects the field as unknown elsewhere, so
  subagents, the fix loop, and print mode can never launch jobs nothing would
  manage.
- **C4: escalation kill with bounded dispose** — SIGTERM first, SIGKILL after
  a 1s grace; dispose settles within the same bound and is idempotent, so
  chat exit never hangs on a stubborn job or double-kills.
- **C5: matcher is exact alternation, not regex** — `read.*` matches nothing;
  only the literal names listed. Regex would bring ReDoS and quoting hazards
  into config files, and the audit's claim is "this hook ran for this tool",
  which exact names prove without ambiguity.
- **C5: matcher on run-level/stop entries is a config error, not ignored** —
  silently dropping a matcher there would give false confidence that gate or
  stop hooks are scoped; fail-closed at load time is the honest behavior.
- **C5: stop hooks fire only at completed settles** — a block means "keep
  working", so it attaches to the completion path; refused/guard-stop/
  provider-error outcomes are terminal states owned by the loop, and firing
  hooks into them would compete with the loop's own failure handling.
- **C5: stop-hook errors are non-blocking** — a hook that could not run is
  recorded as an error result but never blocks completion. Asymmetric with
  preToolUse (fail-closed deny) by design: blocking the whole turn over hook
  infrastructure failure is worse than the hook's intended effect.
- **C5: continuation cap completes with an honest reason** — a hostile or
  misconfigured stop hook cannot loop forever; after 3 blocks the turn
  completes and the cap note rides in the settle reason, so the cap is
  visible in the transcript instead of silent.
- **C6: exclusion by absence, not by denial** — plan-mode write/execution
  tools are simply not in the toolset; a call to an absent tool is an
  unknown-tool is_error. A deny path would have to be enforced at the policy
  seam and could be reached by tool renames or MCP tools; absence is
  structural and cannot be bypassed.
- **C6: plan restricts capability, never relaxes approval** — `modeAutoApproves`
  is false for plan; ask rules stay asks, hard rails stay hard. The mode's
  job is to bound what the agent CAN do before approval, not to pre-approve
  anything — the opposite polarity of edits/bypass, which is why it falls
  through to false rather than joining the auto-approve table.
- **C6: `plan-approved` is consumed inside send(), never surfaced** — print
  and task-runner sessions never sample plan mode, so the status cannot reach
  their status routing; the TaskRunner TaskStatus member exists only so the
  passthrough typechecks, mapping fail-closed to needs-human if ever reached.
  Keeping the continuation private to the interactive session means the
  approval semantics (one re-issue, same guards) are stated once.
- **C6: at most one continuation per approval** — the re-issue happens exactly
  once inside the same send(); a second approval cannot arrive because
  exit_plan_mode is gone from the execution toolset by construction. The
  approved plan rides into history as framed feedback, so the execution turn
  has the plan verbatim even if the model's own context was compacted.
- **C6: no "always allow" for plan approval** — the TUI approval prompt for
  exit_plan_mode offers approve/reject only, and the always-persist guard
  excludes the tool by construction. "Always allow exit_plan_mode" would mean
  "never see plans" — it defeats the mode's purpose, and persisting it would
  smuggle a mode bypass into the rules file.
- **C7: capture before the turn, never after** — the checkpoint is the state the
  turn will see; capturing after the user message is pushed would put the very
  message the turn answers inside its own snapshot, and an AttachmentError send
  (which must create nothing) would need to retroactively remove a checkpoint.
  Before-the-push ordering makes both cases structural.
- **C7: deep copy at capture AND at restore** — structuredClone on both sides:
  a snapshot must be immune to later history mutations (live message objects are
  shared by the loop), and a restore must not hand the session the same array
  the store holds — rewinding twice to one checkpoint must work.
- **C7: the checkpoint survives its own rewind** — restoring is in place against
  the store, not a removal: checkpoints after the target are retained, so
  rewinding is reversible both ways (forward to a later checkpoint restores the
  post-state; the same checkpoint twice restores identically).
- **C7: interactive-only by absence, not by flag** — enablement is a constructor
  option only cmdChat sets; print/task-runner/subagent sessions simply never
  build the store, so capture, markers, and rewind are unreachable there by
  construction — the C4 jobs-registry precedent applied to checkpoints.
- **C7: fresh listing at selection time** — /rewind <n> re-reads checkpoints()
  when the selection runs, never from a reference captured at listing time; an
  auto-continued turn between the two shifts rows, and the fresh read reflects
  that honestly (a stale reference could instead point at a pruned checkpoint).
- **C8: no built-in price table** — prices change per provider and model; a
  shipped table would make `/cost` estimates quietly wrong the day it goes
  stale. The user's `pricing:` config is the ONLY source of dollar estimates;
  an unpriced model honestly shows tokens only ("not priced").
- **C8: billing is fact — the ledger survives /clear and rewind** — a
  discarded turn still consumed provider tokens; clearing history or rewinding
  does not un-bill it. `reset()` deliberately skips the ledger, and the report
  shows what was billed even after a clear (R6).
- **C8: cache exclusion is stated, not silent** — cache tokens without a cache
  price are excluded from the estimate (counting them at zero would understate;
  guessing a price would invent). The report prints the exclusion note
  explicitly, so a reader knows the estimate covers priced components only.
- **C8: the ledger is process-local, never persisted** — token counts are
  session facts, not conversation state; persisting them would need JSONL
  markers and replay rules for data that is cheap to re-accumulate. Resume
  starts a fresh ledger, and the report says "this session".
- **C8: malformed usage clamps, never throws** — a provider reporting negative
  or non-finite counts (or a foreign provider with a different usage shape)
  gets 0 for those fields; a billing display must never be able to kill a turn.
- **C9: capability negotiation gates probing** — the client asks only about
  surfaces the server advertised in its initialize capabilities. Probing
  unadvertised surfaces would hang against servers that ignore unknown requests
  (the legacy tests/mcp.test.ts fixture class proves that hazard); the
  protocol's capabilities field exists precisely to avoid it.
- **C9: degrade, never kill** — resources/prompts are optional: any discovery
  or read failure yields empty lists or `{ok:false}` results, never a dead
  connection. tools/list stays the fatal core contract — a server that cannot
  list tools still fails start(), unchanged.
- **C9: blobs are placeholders, never invented text** — binary resources render
  as `[blob: <mime>, N bytes decoded]` from the real decoded byte count;
  "decoding" a png into text would be a lie the model could not distinguish
  from content.
- **C9: ambiguous uris refuse rather than guess** — the same uri on multiple
  servers makes `read` fail with the server list until `server` disambiguates;
  picking the first match would silently read the wrong server's content.
- **C9: one naming rule for both surfaces** — executor names and slash commands
  share `sanitizeMcpName` ([a-zA-Z0-9_-], 64-char cap, `_2`/`_3` collision
  suffixes), so `code.review` becomes `mcp_fixture_code_review` everywhere and
  cross-server collisions cannot shadow each other.
- **C9: prompt commands are interactive-only by absence** — only cmdChat builds
  them; print/task-runner sessions never do, so `/mcp_` commands are unreachable
  there by construction (the C4 jobs precedent). mcp_resource stays a plain
  tool on all three surfaces, and the plan-mode allowlist is unchanged — C9
  does not expand plan-mode capability.
- **C10: strict syntax, literal tokens** — a mention is exactly a
  whitespace-delimited token starting with `@` plus ≥1 character. No
  punctuation stripping, no escape syntax: prose carrying `@support` fails
  the turn loudly rather than silently attaching a wrong file or dropping the
  token — guessing at intent is how the wrong file gets attached.
- **C10: one confinement rule, borrowed** — mention resolution reuses the
  exported `resolveWorkspacePath` instead of carrying a second path policy.
  Absolute paths, `..` escapes, and symlink escapes are rejected by exactly
  the rules the file tools enforce; a mention cannot become an escape hatch
  around the file sandbox.
- **C10: expansion at the session seam** — `send()` expands after image
  validation and before checkpoint/history, so every text passing through the
  session (typed turns, steering, skill messages, MCP-rendered prompts,
  print, task goals) gets identical treatment, and subagent delegates are
  excluded by construction. The transcript echo stays the typed text; only
  the provider sees the expanded message.
- **C10: fail closed before any mutation** — the first unresolvable token
  throws `MentionError` before the history push, checkpoint capture, or
  provider call. A half-expanded message would make the model's context
  untrustworthy; a loud error naming the token is recoverable by rephrasing.
- **C10: git-visible enumeration for hints** — candidates come from
  `git ls-files` (tracked + untracked, ignored excluded), so generated and
  vendored files never hint; a non-git workspace falls back to a bounded walk
  with noise dirs skipped. Hint staleness mid-session is accepted as a
  convenience cost — resolution is authoritative and never stale.
- **C11: inform-only, never decides** — notifications announce; they never gate.
  A command's exit code is never interpreted, a failing notifier never kills a
  turn or an approval, and the bell is one `\x07`. This is the opposite of
  hooks: the same stdin shape family, the inverse authority.
- **C11: hooks-shaped stdin** — the command receives `JSON.stringify({...event, cwd})`
  with the `event` key at top level, mirroring the hooks engine's contract: one
  shape, two consumers, no second protocol to document or parse.
- **C11: interrupted does not notify** — a user-steered interrupt means the user
  is right there; `turn-complete` fires for every other terminal status,
  including the final result after plan-approved consumption. The signal stays
  honest: it announces turns the user did not personally end.
- **C11: interactive-chat-only wiring** — print and task runs are unattended by
  design; a bell or desktop command there would fire with nobody to receive it.
  cmdChat is the only surface that builds a notifier (the C4 jobs precedent),
  and the seams stay injectable so tests exercise them without a TTY.
- **C11: exactly-once job completion** — `onJobFinished` fires inside the single
  exit-watcher resolution after the status transition, the `finishedAt` stamp,
  and pruning: completed and killed converge, dispose's kills converge, and the
  callback can neither fire twice nor skip pruning.
- **D1: commands over skills on collision** — a custom command and a skill
  sharing a name: the command wins. Typing `/name` means the user's explicit
  prompt template; the skill is the agent's workflow guide. `/skills` stays
  skills-only.
- **D1: never drop user input** — a placeholder-free template with args gets
  the args appended under a separator rather than ignored; the only
  silently-empty render (placeholder-only template, no args) is surfaced as an
  honest error, never sent as an empty turn.
- **D1: no shell from dispatch** — `!command` lines and `@file` references stay
  literal template text. Claude Code command files with bash blocks do not
  execute under Shepherd — the model sees the literal lines. No arbitrary shell
  executes from TUI dispatch.
- **D1: naive placeholder semantics** — `$1`–`$9` are whitespace-split tokens
  and `$ARGUMENTS` is the raw trimmed string, replaced everywhere including
  inside code fences — the same naive semantics Claude Code uses, pinned by
  tests.
- **D1: parser shared with skills** — frontmatter parsing, the description
  fallback, and the name sanitizer are exported from skills.ts and reused by
  the command loader: one honest parser, no second dialect to document.

### Later bundles and the audit of 2026-12-24

- Turn-end markers and self-heal retries live in the agent loop; a turn with no text is
  never stored.
- Always-allow has category grants (command family, all bash); both rails judge every command
  in a chained line, and tool calls cannot write the grant or override stores.
- Chat auto-continues an unfinished checklist, with stall detection and Esc to stop.
- The gate reads its config from the base ref; a fix-loop success is `needs-human`.
- Sensitive paths are an opt-in list; JSONL is the durable store (no SQLite).

## Risks

- **Heading-parser false positives** (fences, indented code, tabs) — mitigated:
  fence-aware parsing (``` and ~~~), 4-space/tab indentation is not a heading,
  normalization strips punctuation ("Non-Goals" ≡ "nongoals"); regression tests
  cover the sentinel bug class (section end must be lines.length, not heading
  count).
- **Mandate friction on doc-only repos** — docs-conformance passes when the
  docset exists and code files are zero; disabling is explicit (`docs.enabled:
  false`) and the skip evidence keeps "verified nothing" distinguishable.
- **CI bootstrap chicken-and-egg** — the spec must exist at the base ref for the
  gate to load it, so the first spec-driven PR needs the docset and spec landed
  first (two-PR landing for this very feature).
- **run_command bypass** — an agent could write via shell; accepted: the gate's
  docs-conformance still fails the PR at verification, and the tool policy's job
  is steering the agent's direct edits, not sandboxing the shell.
- **C1 interrupt latency** — Esc during a long model call or an in-flight tool
  waits for that unit to finish; the TUI says "applies at the next safe point"
  so the user is never left guessing.
- **C1 auto-continue chains** — a queue remaining after a settle starts the next
  turn; an interrupt plus typed steering yields the queue as the next turn, the
  non-destructive choice.
- **Ambiguous-width markers on CJK terminals** — ✓/▶/○ may render wider than
  string-width assumes on some terminals; cosmetic only, the same class as the
  existing ✓/✗/▸ glyphs elsewhere in the TUI.
- **Long items truncate** — content beyond the row budget is cut with an
  ellipsis; the full text remains visible in the todo tool's own rendered
  output in the transcript.
- **C3 transcript bloat** — base64 payloads expand ~1.37× in the JSONL
  history; accepted for the interactive surface (the 5 MiB raw cap bounds it),
  and the measured provider-usage anchor corrects the meter on the next turn.
- **C3 high-res under-count** — the fixed 1,600 charge matches the standard
  tier's cap; a high-resolution image costs more. Accepted until measured
  anchors correct the estimate — the char-based alternative was worse (it
  spiked thresholds on payload size alone).
- **C3 summarize drops head images** — the summarizer ladder is text-only by
  design; images older than the verbatim tail leave the summary. Accepted:
  recent attachments survive verbatim, and the tail keeps them byte-identical.
- **C3 non-Anthropic providers** — the OpenAI adapter rejects image blocks at
  the provider boundary with a loud bad-request error (pinned by existing
  tests); no silent degradation.
- **C4 orphaned processes** — jobs are detached, so a SIGKILL'd chat process
  (bypassing dispose) can leave children running. Mitigated: dispose runs on
  every normal exit (TUI wait → dispose → MCP teardown) and the kill
  escalation guarantees terminated jobs.
- **C4 tail-keeping output** — past 16,000 chars only the tail survives with a
  `truncated` flag; a long job's full log is not reconstructable. Accepted: the
  cap bounds per-job memory and the flag makes truncation visible, not silent.
- **C4 shell semantics after launch** — jobs run through `sh -c`, so pipes,
  redirects, and `&&` chains work; the permission gate still judges the launch
  call itself (unsafe commands need an allow rule), but after launch the job
  runs whatever the shell interprets. Accepted: the same trust model as
  foreground `run_command`.
- **C5 block-loop burn** — a stop hook that always blocks could consume the
  turn's token budget through continuations. Bounded: MAX_STOP_CONTINUATIONS
  (3) caps per-turn continuations, and because each continuation is a normal
  loop iteration the token/wall/stuck guards still police the total.
- **C5 untrusted block reasons** — exit-2 stderr and exit-0 JSON reasons are
  fed back to the model verbatim; a malicious hook could inject prompt
  content. Accepted: hooks are user-configured commands — the same trust class
  as preToolUse's stderr feedback channel — and the reason is framed as hook
  feedback, not as a user or system message.
- **C5 matcher typos skip hooks silently** — a mistyped tool name means the
  hook never runs and nothing errors. Accepted: identical semantics to Claude
  Code; the audit event trail records which hooks actually ran, so a silently
  skipped hook is diagnosable from the rollout.
- **C6 allowlist drift** — a newly added tool with write or execution
  capability is excluded from plan mode by default (fail-closed), but a newly
  added READ tool stays excluded until someone lists it in
  `PLAN_MODE_READ_ONLY_TOOLS`. Accepted: the failure direction is safe (the
  agent asks rather than silently gaining capability), and the allowlist lives
  next to the tool registry so the omission is visible in review.
- **C6 plan-mode exploration cost** — a plan-mode turn that never calls
  exit_plan_mode burns the turn's token/wall guards and completes without
  execution. Accepted: the guards police it exactly as any other turn, and
  the settle reason makes the outcome visible in the transcript.
- **C6 approval mid-turn races steering** — queued steering text can arrive
  between the approval and the loop's plan-approved check. Accepted: the
  steering drain runs AFTER the planApproved check, so queued text survives
  into the execution turn as one user message — typed intent is never
  discarded, matching the C1 interrupt-over-steering invariant.
- **C7 memory bound** — up to 20 deep copies of the conversation history, plus
  a structuredClone cost at every capture. Accepted: the cap is bounded and
  small, and a failed capture degrades to a skipped checkpoint (best-effort),
  never a dead turn.
- **C7 log divergence** — a failed marker write diverges the session JSONL from
  the in-memory store (same best-effort honesty as every other session write).
  Accepted: replay reconstructs from what was written, and the in-memory store
  keeps working within the process.
- **C7 rewind across compaction** — rewinding to a pre-compaction checkpoint
  restores the pre-compaction history while the compaction marker stays in the
  log. Stated as a feature: the replay order (checkpoint snapshot → compact
  marker → rewind marker) reconstructs correctly and the marker is never
  rewritten.
- **C7 numbering drift** — a turn between listing and selection shifts `/rewind`
  row numbers. Accepted: selection reads the fresh listing at selection time,
  so rows always reflect the store as it is when the command runs.
- **C8 stale pricing config** — a `pricing:` entry that no longer matches the
  provider's current prices makes estimates wrong in the same quiet way a
  missing estimate would not. Accepted: prices are the user's responsibility
  (the config template says to verify against current pricing), and the report
  shows the estimate next to the raw token counts, so a wrong price is
  detectable by inspection.
- **C8 ledger growth** — the ledger accumulates every step of a session.
  Accepted: rows are bounded by the number of models used in one session and
  each row is five counters — memory is negligible even for long sessions, and
  the ledger dies with the process (never persisted).
- **C8 estimates are not billing** — the estimate is derived from config
  prices, excludes unpriced cache components, and says "est.". Accepted: the
  report labels it as an estimate and states exclusions explicitly; actual
  billing belongs to the provider, and Shepherd never claims otherwise.
- **C9 unadvertised-but-supported surfaces** — a server that implements
  resources/prompts without advertising the capabilities is never probed, so
  its surfaces stay invisible. Accepted: capability negotiation is the
  protocol's contract, and probing anyway would hang against servers that
  ignore unknown requests; the connected note's counts make the gap
  inspectable.
- **C9 prompt-command surface growth** — many advertised prompts mean many
  `/mcp_` commands in hints and completion. Accepted: hints are capped and
  completion matches prefixes only; commands are built once at startup, and
  the skill-regex collision class is excluded by construction (underscores).
- **C9 blob byte-count decodes the payload** — the placeholder's byte count
  comes from `Buffer.from(blob, "base64").length`, decoding the whole blob.
  Accepted: the size is bounded by what the server itself sent over stdio, the
  decoded bytes never ride into context (only the count), and a malformed blob
  degrades to `{ok:false}` like any other malformed result.
- **C10: prose carrying `@token` fails the turn** — "contact @support" inside a
  message is a mention that resolves to nothing, and the send fails loudly.
  Accepted: the error names the offending token and history stays untouched,
  so recovery is rephrasing; strict syntax cannot silently drop or guess.
- **C10: 1 MB mentions pressure context** — a mentioned file's full contents
  ride with the message and can push compaction sooner. Accepted: the cap
  matches the scan-cap precedent, binary is rejected, and the compaction
  pipeline handles pressure; the user chooses what to attach.
- **C10: hint staleness mid-session** — files created during a session may miss
  from hints until the next episode clears the cached list. Accepted: hints
  are capped at 6 and convenience-only — resolution is authoritative and
  never stale, so a missing hint costs discovery, not correctness.
- **C11: bell during ink rendering** — `\x07` writes interleave with TUI frames.
  Mitigated: terminals render the bell independent of the frame buffer, and the
  write seam keeps it testable.
- **C11: command spawns during dispose** — killed-job notifications fire while
  the chat is shutting down. Accepted: detached fire-and-forget; the exit path
  never awaits them.
- **C11: notification spam on busy sessions** — every approval and every
  completed turn notifies. Accepted: inform-only and user-configured; rate
  limiting is out of scope.
- **C11: JSON payload drift** — the hooks-shaped stdin contract is inform-only;
  user commands parse it at their own risk. Mitigated: the shape is documented
  in the README and pinned by tests.
- **D1: command shadows skill silently** — `/deploy` dispatches the user's
  template instead of the skill guide when both exist. Accepted: documented
  precedence is the feature — the command is what the user typed; `/skills`
  stays skills-only and hints list commands before skills.
- **D1: built-in names shadow commands** — a command named `help` or `model`
  never dispatches: built-in exact-match commands win first. Accepted:
  deterministic limitation, documented.
- **D1: `!`/`@` lines stay literal** — command templates containing bash blocks
  or file references do not execute or expand under Shepherd. Accepted: no
  arbitrary shell from dispatch; the model sees the literal text.
- **D1: real ~/.claude/commands discovery in production** — launchChat passes
  the real home, so the machine's Claude Code user commands become Shepherd
  slash commands. Mitigated: tests pass isolated homeDir fixtures (fresh per
  test), and discovery is skip-not-throw — a malformed file never breaks
  launch.
- **D1: large templates ride whole** — a command's full body rides with its
  single user turn. Accepted: same as skills — the user writes the template
  and chooses what goes in it.
- **D2: stale or absent pushes** — a server that never answers
  `publishDiagnostics` (silent, slow, or dead) could tempt a fabricated
  "clean" report. Mitigated: the client never invents results — timeout,
  exit, malformed, and superseded are all honest error strings; only an
  actual empty push renders `no diagnostics`.
- **D2: user-installed servers are untrusted code** — `lspServers` commands
  run with the user's privileges. Accepted: same contract as `mcpServers` —
  the user configures and owns their servers; malformed pushes are
  normalized away or reported honestly, never executed.
- **D2: first-call latency** — the first diagnostic for a file pays the
  handshake plus the server's analysis (default timeout 60s). Accepted:
  lazy start, per-call timeout, `timeoutMs` config; a timed-out call is an
  honest result, not a hang.
- **D2: concurrent same-file requests** — two `requestDiagnostics` calls for
  one URI would each wait for a push that belongs to the newer call.
  Mitigated: deterministic supersede — the newer request wins, the stale
  waiter gets an honest "superseded" reason; the loop never serializes on
  a dead waiter.
- **D2: tool absent inside subagents** — the internal task tool and eval
  loops never wire a registry, so subagents cannot ask for diagnostics.
  Accepted: fail-closed by absence (the C4 precedent); `shepherd task` and
  the chat surfaces do wire it.
- **D3: rule order is load-bearing** — Seatbelt is last-match-wins (verified
  empirically): the `/dev/null`+`/dev/tty` allow must come AFTER the write
  deny, or the devices get blocked. Mitigated: the pure tests pin the order,
  so a future refactor cannot silently invert it.
- **D3: `network: none` also cuts AF_UNIX sockets** — toolchains needing
  local sockets fail honestly under the cut. Verified on the macOS dev
  machine: Shepherd's own suite is unaffected except exactly 24
  loopback-dependent tests (OpenAI wire-protocol mock servers, webFetch
  Bun.serve, runtime e2e fetch probe) fail under the cut and all 1210 pass
  under write-confinement with network=allow. Documented; network=allow is
  the escape hatch.
- **D3: reads stay allowed** — untrusted code can read host files (~/.ssh)
  and exec host binaries. Accepted: with the network cut and write
  confinement, exfiltration and persistence are blocked, but captured
  output could echo secret content into logs — docker remains the mode for
  truly untrusted code. Documented in README.
- **D3: macOS tmpdir is a symlink** — `/tmp` → `/private/tmp`, `/var` →
  `/private/var`: the profile carries the realpath'd root and both temp-path
  forms; Seatbelt resolves symlinks before matching (verified), so both
  access forms match.
- **D3: sandbox-exec is legacy** — Apple ships it but has not extended it.
  Accepted: it is the only userspace MAC sandbox available without
  entitlements, and it ships with every macOS version.
- **D3: Scheme-special characters in the workspace root** — a root
  containing quotes would produce a malformed profile. Accepted:
  pathological, and docker mode has the same unescaped-mount parity;
  documented as a limitation.
- **D4: plugin code runs in-process with full privileges** — the module's
  top-level code executes at import (the same as spawning an MCP server),
  and a plugin can read/write anything the harness can. Config-declaration
  is the trust gate (user-trusted, the mcpServers/lspServers model); there
  is no in-process sandbox in v1 — docker remains the isolation for truly
  untrusted code. Documented in README.
- **D4: a hanging execute stalls the turn** — v1 has no timeout on plugin
  execute (the run_command tool has one; plugin execute does not).
  Documented limitation — plugin authors keep executes fast; a stuck plugin
  is the user's to fix.
- **D4: silent precedence** — a plugin tool whose name collides with a
  workspace/MCP/LSP tool name is silently dropped by the existing first-wins
  dedup (src/chat/session.ts). The documented order (workspace > MCP > LSP >
  plugins) is the feature; users control their names.
- **D4: dynamic import caching** — re-importing the same plugin path within
  one process returns the cached module. loadPlugins runs once per launch,
  so this is fine; a mid-session config change would not re-load (hot reload
  is out of scope).
- **D4: descriptor strictness vs ergonomics** — unknown keys in the
  descriptor or a tool entry are rejected with an honest note (typos must
  not silently disable); plugin authors must use exactly the contract keys.
- **D4: Anthropic tool-name constraints** — a plugin tool `name` must match
  `[a-zA-Z0-9_-]{1,64}` and is validated at load (rejected with an honest
  note, never truncated — truncation could create silent collisions);
  over-length or invalid names fail the whole plugin (strict, fail-closed).
- **D5: history duplication per fork** — every `/fork` deep-copies the full
  conversation (`structuredClone`); repeatedly forking a long conversation
  multiplies memory. Accepted: compaction bounds the history size, so the
  duplication stays proportional to the working context. Documented.
- **D5: self-contained-log weight** — the fork marker carries the full
  fork-time history in ONE JSONL line (the `session.compact` precedent — a
  marker carrying replacement history). The fork's log is independent of the
  parent's: corrupting or deleting one never affects the other.
- **D5: checkpoint gap at the fork point** — the fork's checkpoint store
  starts empty; the parent's rewind points stay with the parent session. The
  fork's first capture IS the fork point, so behavior is consistent in-run AND
  across restarts (no hidden gap — the marker carries no checkpoint snapshots,
  per the checkpoints.ts philosophy). Documented limitation.
- **D5: lineage not surfaced** — `parentId` stays provenance inside the fork's
  log; `/resume` listings and LoadedSession do not show "fork of X" in v1
  (surfacing is future work), and the parent's log does not record the fork.
- **D5: in-memory-only fork** — with saving off (`persist=false`), `/fork`
  branches memory only — the fork cannot be resumed later; the startup banner
  communicates the saving state, and the marker-write-failure note says the
  same when a disk error hits.
- **D5: `resumeFrom` mechanism reuse** — the fork takes a FRESH id through
  `ChatSessionOptions.resumeFrom` (the constructor's documented purpose is
  "resume a saved session's identity + history"); using it for a fresh identity
  is deliberate — the semantics are identical (id + history + optional
  checkpoints), so zero new session.ts code. `makeSession` inherits every seam
  identically (permissions, approval, events, persist, checkpoints, pricing,
  notify, jobs, skills).
- **D6: keychain unavailability** — a locked macOS keychain or missing `security`
  CLI fails loudly (typed `ProviderError` kind `"authentication"`); the user
  unlocks the keychain or switches auth method — no silent fallback to an API
  key, and no token is ever written to a plaintext path as a workaround.
- **D6: encrypted-file corruption (linux)** — the deterministic key derives from
  the workspace path, so a moved workspace cannot decrypt its own stored tokens;
  corrupt or foreign-key files fail loudly and the user re-logins
  (`shepherd auth login`). Documented, fail-closed.
- **D6: refresh failure mid-session** — a token within the 5-minute refresh
  window is renewed before each `step()`; a failed refresh fails loudly pointing
  at `shepherd auth login` rather than silently retrying — re-authentication is
  the user's explicit act, and the error names the provider.
- **D6: interactive-only surface** — print mode, the task runner, and subagents
  cannot perform the browser callback; when OAuth is required they fail loudly
  with the typed authentication error (absent by construction — no flow is ever
  started on those paths, and resolution stays synchronous so nothing blocks a
  non-OAuth run).
- **D7: ANSI-16 approximation** — `colorblind` maps roles to ANSI-16 color
  NAMES, not a per-user CVD simulation; terminals vary in how they render
  bright variants. Accepted: the pair that matters (success/error) becomes
  blue/redBright — maximally separated on every ANSI-16 terminal — and the
  limitation is documented rather than silently approximated further.
- **D7: closed-set duplication** — theme names live in two places: the type in
  src/types.ts (the single source of truth) and THEME_NAMES in src/chat/theme.ts,
  derived from `ShepherdConfig["theme"]` so they cannot drift; a third copy in
  config validation is asserted by tests (every THEME_NAMES entry passes
  validation).
- **D7: session-local confusion** — users may expect `/theme` to persist; the
  switch note and README both state that `theme:` in .shepherd.yaml is the
  persistence mechanism. Deliberate: a slash command must not write config files.
- **D7: NO_COLOR precedence** — NO_COLOR (any non-empty value) wins over any
  theme, including `theme: colorblind`; the env check is read per render, so
  exporting it mid-session takes effect immediately. `NO_COLOR=""` is NOT
  monochrome (the no-color.org convention checks emptiness).
- **D7: palette drift** — a future color site added outside the palette would
  silently break the theme contract; the standing review rule (every semantic
  color site reads the palette, never a literal) is the mitigation, and the
  default palette equals the pre-D7 literals exactly so today's renders are
  provably unchanged.