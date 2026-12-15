# Crush Architecture Blueprint (for a verification-focused harness)

Source: shallow clone at `/Users/Apple/projects/Shepherd/research/repos/crush` (Dec 2026 HEAD, module `github.com/charmbracelet/crush`, Go 1.27, CGO disabled). Analysis read-only; citations below are repo-relative paths.

## 1. Stack & layout

- **TUI**: Bubble Tea v2 (`charm.land/bubbletea/v2`), lipgloss v2, glamour v2 (markdown), Chroma (syntax). UI in `internal/ui/` (has its own AGENTS.md); theme system in `internal/ui/styles/` (token-driven `quickstyle.go` + per-theme overrides).
- **CLI**: cobra commands in `internal/cmd/` (root, `run`, login, models, stats, sessions, plugin, projects). `internal/cmd/run.go` = headless one-shot mode: `crush run "prompt"` non-interactive, `--session` for follow-ups, stdin piping.
- **LLM abstraction**: `charm.land/fantasy` — provider protocol normalization AND the agent/tool loop primitives (`fantasy.AgentTool`, `fantasy.LanguageModel`, `StepResult`, `StopCondition`, `RetryableError`). Crush does not hand-roll its loop.
- **Provider catalog**: `charm.land/catwalk` — remote provider/model catalog with on-disk cache and embedded fallback (`internal/config/provider.go`, `CATWALK_URL` env override).
- **Persistence**: SQLite via sqlc (`internal/db/sql/` raw queries, `internal/db/migrations/`).
- **Other key packages**: `internal/agent` (loop, coordinator, subagents), `internal/hooks` (hook engine), `internal/permission`, `internal/session`, `internal/message`, `internal/compaction`, `internal/lsp`, `internal/config` + `internal/shellconfig` (crushrc), `internal/plugins`, `internal/skills`, `internal/shell` (bash exec + background jobs), `internal/pubsub`, `internal/backend` (wiring), `internal/app/app.go` (top-level assembly).
- Config is a service (`config.Service`), not globals. Pub/sub decouples agent/UI/services.

## 2. Agent loop

`internal/agent/agent.go` (3,510 lines — a god object; avoid this shape). `sessionAgent.Run` drives a turn:

- **Streaming with callbacks**: `OnToolCall` (persist tool-call records mid-stream, sanitize malformed JSON input), `OnToolResult` (persist tool results; mark interrupted results when ctx cancelled), `OnStepFinish` (map finish reason, update session usage/cost, persist).
- **Termination**: `turnFinish()` (agent.go ~L771) maps `fantasy.FinishReason` → message-level `EndTurn | ToolUse | MaxTokens | ContentFilter | error_finish`. A tool response can set `StopTurn = true` (e.g. permission denial — `NewPermissionDeniedResponse` in `internal/agent/tools/tools.go`), which converts a `ToolUse` finish into `EndTurn` so the model is NOT called again. No exception-driven control flow.
- **Stop conditions** (`StopWhen` slice, agent.go ~L1373): (a) auto-summarize trigger — compares used tokens vs context window with reserve (`compaction.ShouldCompact`) unless a custom `autoSummarizeThreshold` is set; (b) loop detection — `hasRepeatedToolCalls(steps, window=10, maxRepeats=5)` (`internal/agent/loop_detection.go`).
- **Retries**: retryable network errors via `fantasy.RetryableError` (`internal/agent/request_guard.go`). Provider safety refusals are wrapped by `refusalRetryModel` (`internal/agent/refusal_retry.go`) which converts a refusal into a retryable error with a bounded retry budget in ctx — self-correction at the provider level.
- **Turn hooks**: `TurnStart` fired at entry; `TurnEnd` fired via `defer` with the final assistant message and error (`turnEndEvent`). `StopFailure` event when the turn ends on a provider error.
- **RunComplete**: authoritative terminal pub/sub event per turn (`publishRunComplete`, `notify.RunComplete`); `OnComplete` callback can replace it. Every recursive/subagent run publishes its own RunComplete (`internal/agent/run_marker.go`, `agent.go` ~L541).
- **Concurrency**: session-busy guards, `sessionLock`, `csync.Map` for dispatched subagents, cancellation-on-entry handling. Background agents (`agent_background.go`), external triggers via channels (`channel.go`, MCP SSE channels).
- **Coordinator** (`internal/agent/coordinator.go`): manages named agents ("coder", "task", "plan"); dispatches detached subagents tracked by parent session + label; agent dispatch tools (`agent_send/agent_status/agent_stop` templates).

## 3. Tool system

- **Self-documenting tools**: each tool = Go implementation + embedded `.md` description template (`internal/agent/tools/bash.md.tpl`, `edit.md`, `lsp_diagnostics.md`...). Descriptions rendered through Go templates at runtime (`renderToolDescription`, `tools.go`).
- **Built-ins** (~35): bash, edit, multiedit, write, view, glob, grep/rg, ls, `lsp_diagnostics`, `lsp_symbols/definition/call_hierarchy/rename/replace_symbol/restart`, fetch/web_search/web_fetch/sourcegraph, todos, question (asks the user), recall, terminal, download, jobs (list/output/kill for background shells), crush_info/crush_logs, agent dispatch tools, custom tools, MCP tools.
- **Custom tools**: shell-command declarations in config become agent tools (`internal/agent/tools/custom.go`, `GetCustomTools`).
- **Permissions** (`internal/permission/permission.go`): three modes — `Normal` (prompt for non-safe), `Yolo` (never prompt, still refuses dangerous commands), `Sysadmin` (never prompt, refuse nothing). Grant/GrantPersistent/Deny with `GrantKey` scoping so "allow for this session" covers a narrow rule set; mode changes broadcast via pubsub.
- **Bash gating** (`internal/agent/tools/bash.go`, `safe.go`): built-in `defaultBlockedCommands` dangerous-command list (config-extensible); `safeCommands` = read-only command forms that skip prompts entirely (including read-only git with deny-flag lists); `autoApproved()` combines user safe-command config + shell checks. Yolo mode returns a structured "blocked" explanation telling the model how to proceed.
- **Hook wrapping**: `wrapToolsWithHooks` (`internal/agent/hooked_tool.go`) decorates every tool at the coordinator level; hooks run BEFORE permission checks.

## 4. Provider abstraction

- fantasy normalizes Anthropic/OpenAI/Gemini/Bedrock/Copilot/Hyper/MiniMax/Vercel/etc. Provider catalog synced from Catwalk (`internal/config/provider.go`) with cache + embedded fallback; per-model metadata (context window, pricing) feeds compaction and cost tracking (`modelForStepCost`).
- BYOK via crushrc builtins (`provider`, `model`) — config is a Bash script with registered builtins (`internal/shellconfig/`); `crush.json` deprecated but supported, deep-merged.
- **Provider plugins**: `*.sh` files in `~/.config/crush/plugins/` run at config load with the user's shell privileges; `crush plugin install author/repo@ref` fetches from GitHub root, records resolved commit + per-file digests in `.plugin.json` lock (`internal/plugins/`). Trust is documented, not enforced (no signatures/prompts).
- Auth: OAuth (`internal/oauth`), AWS SSO refresh (`aws_sso_refresh.go`), GPG pinentry + SSH askpass with native dialogs (`internal/pinentry`, `internal/sshaskpass`). Gateway/routing support (gateway transport, opencode routing tests).

## 5. Context management

- **System prompts**: Go templates `internal/agent/templates/{coder,task,plan,initialize,agentic_fetch,agent_*}.md.tpl` loaded by `internal/agent/prompts.go`; per-tool prompts too.
- **Project context files**: reads AGENTS.md, CRUSH.md, CLAUDE.md, GEMINI.md (+ `.local` variants) from wd; `InitializeAs` (default AGENTS.md) picks the file created during project init; `ContextPaths`/`GlobalContextPaths` config keys (`internal/config/config.go` ~L31-555).
- **LSP-enhanced context**: `internal/lsp` manager auto-discovers LSPs, starts on demand; tools notify LSPs then pull diagnostics/symbols/call-hierarchy as *model-driven* context (no automatic post-edit diagnostic injection).
- **Compaction** (`internal/compaction/`): `ShouldCompact(used, contextWindow, maxOutputTokens)` with reserve logic — fixed buffer above a 200k-token window, ratio-based below (`compaction.go`); plus `prune.go`, `split_turn.go`, `checkpoint.go`, `ledger.go`, `transcript.go`, `estimate.go`. Auto-summarize runs as a StopWhen condition (pre-model-call), can be blocked by `PreCompact` hook, `PostCompact` fires after. `ObserveMemory` distills each completed turn into a ledger (`internal/agent/observe.go`).

## 6. Sessions & state

- SQLite-backed `internal/session/session.go`: CRUD, usage/cost accounting per session, parent-session chains (`ParentSessionID`, `CreateTaskSession` for subagents, `CreateTitleSession` for titles), `RootID` ancestry walk bounded by depth. Subagent sessions point at parents without FKs.
- Every tool call/result persisted as message rows mid-turn (survives cancellation; final writes use detached context).
- Resume: `crush run --session <id>`; sessions list/stats commands. Concurrency: busy-state guards, locks, pubsub brokers.

## 7. Verification & quality hooks (MOST IMPORTANT)

**Crush has NO built-in autonomous quality gate.** Verification is delegated to three mechanisms:

1. **Hook engine** (`internal/hooks/`, 203+126 lines; docs in `docs/integrations/hooks/`): user shell commands on 14 events — `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `PermissionRequest/Result`, `SessionStart/End`, `TurnStart/End`, `StopFailure`, `Interrupt`, `PreCompact` (blockable), `PostCompact`. Claude Code-compatible JSON-over-stdin/stdout protocol plus exit codes: exit 2 blocks the tool call; a custom "halt" exit code 49 (chosen to avoid accidental collision with 1-30/64-78/128+) halts the whole turn. Decisions: `deny > allow > none`, deny wins, halt sticky; hooks can rewrite tool input (shallow-merge JSON patch), replace tool output, append context, or halt. Runner executes hooks in parallel with timeouts and dedup (`runner.go`). `PostToolUseFailure` carries the error text — this is the self-correction channel: a user hook can inject "tests failed, fix X" context after any tool error. `TurnEnd` carries `last_assistant_message`.
2. **Model-driven checks**: the coder prompt instructs the model to run bash/test commands itself; `lsp_diagnostics` tool pulls compiler/LSP errors on demand; `question` tool for user input.
3. **Loop guards**: repeated-identical-tool-call detection halts runaway turns; `StopTurn` responses end turns without model retry; refusal retries handle provider safety refusals.

Additional verification-adjacent machinery: `RunComplete` pubsub event (authoritative turn terminal signal with success/error), background job reports (`job_report.go`, `job_result.go`) so subagent test runs report back, `settle.go` (settle-on-read), accepted-run tracking (`BeginAccepted`), containment/pathcheck tests for bash/write tools (`internal/agent/tools/pathcheck.go`).

**For Shepherd**: the hook engine is directly reusable as the gate substrate, but Shepherd must add what Crush lacks — a *required* gate (e.g. TurnEnd blocked unless tests/lint/build passed, or RunComplete gated on verification results) rather than advisory hooks.

## 8. Extension points

- **MCP**: full client in `internal/agent/tools/mcp/` — tools (with cap tests), resources, prompts, SSE channels as event triggers, lifecycle/process management.
- **Custom tools** (config-declared shell commands), **custom agents** (coder/task/plan named agents + dispatch tools), **skills** (`internal/skills/`: catalog, manager, builtin skills, trust checks).
- **Plugins**: GitHub-sourced crushrc scripts with commit-pinned digest locks.
- **Channels**: external systems can trigger turns (SSE/MCP channels) — the seed of headless automation.
- Config schema published at repo root (`schema.json`); jsonschema-tagged config structs.

## 9. License — FSL-1.1-MIT (`LICENSE.md`, 134 lines)

- **Grant**: use/copy/modify/derivative/redistribute for any **Permitted Purpose** = any purpose OTHER than a **Competing Use**.
- **Competing Use** (prohibited): making the software available to others in a commercial product/service that (1) substitutes for Crush, (2) substitutes for any Charm product/service built using Crush, or (3) offers **the same or substantially similar functionality** as Crush.
- **Explicitly permitted**: internal use; non-commercial education; non-commercial research; professional services provided to licensees.
- **Patents**: license included for Permitted Purposes; terminates if you patent-assert against the software.
- **Redistribution**: derivatives inherit FSL terms; must keep license + copyright notices. No trademark rights.
- **Future license**: each version irrevocably converts to **MIT on the second anniversary** of its release date — after that, unrestricted.
- Note: file ends with a separate MIT license (c. Kujtim Hoxha, 2025) covering an embedded/derived portion — check per-file headers when copying code.

**Verdict for Shepherd**: building a derivative harness for *internal* automated verification is squarely a Permitted Purpose — allowed today. Shipping a commercial harness whose functionality is "substantially similar" to Crush (a general AI coding agent) would be a Competing Use until 2 years after each release's publication; a genuinely different product (verification/quality-gate focus rather than a general coding assistant) is arguably outside the clause but carries interpretation risk. Code copied from Crush must carry FSL terms; MIT-equivalence arrives per-version on its 2-year anniversary.

## 10. Top takeaways for a verification-focused harness

**ADOPT**
1. Hook engine with Claude Code-compatible protocol (events, JSON stdin/stdout, exit 2 / exit 49 halt, deny>allow>none aggregation, input/output rewriting) — proven, portable gate substrate.
2. Tool = code + embedded rendered markdown description; per-tool `.md` files keep prompts versioned with code.
3. `StopTurn`-style response signaling and mapped finish reasons instead of exception-driven loop control; `StopWhen` conditions (budget + loop detection) evaluated between steps.
4. Permission modes (Normal/Yolo/Sysadmin) + safe-command auto-approve lists — the Yolo/Sysadmin path is what makes headless CI runs possible without prompt deadlocks.
5. SQLite persistence with parent-session chains for subagent runs + a single authoritative terminal event (RunComplete) to hang gates on.
6. Provider abstraction via a fantasy-like layer + catalog sync (catwalk) so BYOK/local models are config, not code.

**AVOID**
1. God-object agent (3,510-line `agent.go`) — split loop/step/turn concerns.
2. Bash-script config (crushrc) and unverified plugin trust — clever but expands shell-attack surface; use declarative config + signed/verified extensions.
3. Interactive-first architecture — Crush's TUI is primary and headless `run` is bolted on; Shepherd should be headless-first with TUI optional.
4. Advisory-only verification — Crush never *requires* a test pass; Shepherd's core value is making gates mandatory (block TurnEnd/RunComplete until verification passes).

GAP: not covered — fantasy library internals (external dep, not in repo), UI package details, `internal/plan` internals, exact coder.md.tpl prompt text, channel protocol details, `internal/ledger` semantics.
