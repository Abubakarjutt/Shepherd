# Codex CLI (Rust) — Architecture Blueprint for a Verification-Focused Harness

Source: shallow clone at `/Users/Apple/projects/Shepherd/research/repos/codex` (Dec 2026 HEAD), Rust workspace under `codex-rs/`.
Method: read-only analysis, targeted snippets. License confirmed **Apache-2.0** (`LICENSE`, plus `NOTICE`).

---

## 1. Stack & Layout

~100 crates in `codex-rs/`. Key groups:

- **Entry points**: `cli/src/main.rs` — clap CLI. Default = interactive TUI (`codex-tui` crate); subcommands: `Exec` (headless one-shot, `codex-exec` crate), `AppServer` (daemon + JSON-RPC protocol for IDE/embedded clients; `app-server`, `app-server-protocol`, `app-server-daemon`), `Mcp` (serve as MCP server), `Login`, `Execpolicy` (policy tooling), `DebugSandbox`.
- **Core**: `core/` — session engine, turn loop, tools, client, compaction, hooks runtime, exec policy. Largest files: `core/src/session/mod.rs` (~7,100 lines), `core/src/session/turn.rs` (~4,300 lines), `core/src/hook_runtime.rs` (~1,550).
- **Sandbox**: `sandboxing/` (launcher + Seatbelt), `linux-sandbox/` (bwrap/seccomp/namespaces/TCP proxy), `windows-sandbox-rs/`, `windows-sandbox-service/`, `mxc-sandbox/`, `bwrap/`, `process-hardening/`.
- **Policy**: `execpolicy/`, `execpolicy-rules/`, `shell-command/` (dangerous-command detection), `network-policy-types/`, `network-proxy/`.
- **Provider**: `model-provider-info/`, `model-provider/`, `client` logic inside `core/src/client.rs`, `codex-api/`, `login/`, `aws-auth/`, `keyring-store/`, `secrets/`, `chatgpt/`.
- **State**: `rollout/`, `thread-store/`, `history/`, `state/` (in core), `codex-home/`.
- **Extensions**: `rmcp-client/`, `codex-mcp/`, `plugin/`, `plugin-host/`, `core-plugins/`, `skills/`, `hooks/`, `code-mode*` (V8-based JS tool runtime), `prompts/`, `config/`, `config-schema/`.
- **Multi-agent**: `agent-graph-store/`, `agent-roles/`, `message-board*/`, `core/src/tools/handlers/multi_agents*.rs`, `worktree/`.

## 2. Agent Loop

Flow (all in `core/`):

1. `tasks/regular.rs` — `RegularTask::run()` emits `TurnStarted`, runs turn-start lifecycle hooks, consumes a "startup prewarm" (client session prepared ahead of time).
2. `session/turn.rs:235` — `run_turn()`: validates input modalities, guardian checks, `drain_async_hook_results()` (collects hooks finished after previous turn), runs **pre-sampling compaction** if over threshold (`run_pre_sampling_compact`, :1896), resolves required MCP servers/plugins mentioned in input, then `run_hooks_and_record_input_entries()` (:1277) — UserPromptSubmit hooks can inject context/rewrite input before the prompt is recorded.
3. `session/turn.rs:2261` — `run_sampling_request()`: builds `SamplingInput` from history (`for_prompt_annotated`), constructs `ToolCallRuntime`, enters an inner `loop` with `ResponsesStreamRetryState` (stream retry/fallback within the same turn), audio-trim compaction if needed, then streams the model response over SSE.
4. Tool calls extracted from stream → `tools/router.rs` (`dispatch_tool_call_with_state`, :429; `tool_supports_parallel`, :291 — per-tool parallel-safety flag) → results appended to history → loop continues until model emits no further tool calls.
5. Termination: `run_stop()` (:1189) runs **turn Stop hooks**; `StopOutcome.should_block` can force continuation with `continuation_fragments` (extra prompt fragments injected); `stop_hook_active` flag prevents infinite stop-hook loops. Then `run_after_agent()` (legacy notify hook) and `finish()`.

Errors during tool execution become `FunctionCallError::RespondToModel` — i.e., **tool failures are fed back to the model as tool results**, enabling self-correction without a separate mechanism. Cancellation via `CancellationToken` threaded through every stage; interrupt handling in `hooks/src/events/interrupt.rs`.

- **GAP**: exact backoff/retry policy numbers and fallback-model selection not covered.

## 3. Tool System

- **Registration**: `core/src/tools/registry.rs` — `ToolRegistry` with `register_trusted*` (built-ins; "trusted" = internal) vs `register_external*` (MCP/third-party, with `NativeReview` flag — external tools get extra review). Duplicate registration panics. `tools/spec_plan.rs` computes the per-window tool spec (incremental tools feature).
- **Built-in handlers** (`core/src/tools/handlers/`): `apply_patch` (structured diff edits), `shell_spec`/`unified_exec` (persistent shell sessions: `command_sessions.rs`, `process_manager.rs`, `stdin_approval.rs` — approval gate for interactive stdin, `shell_snapshot.rs`), `plan` (update_plan for multi-step work), `view_image`, `mcp`/`mcp_resource`/`tool_search`, `multi_agents*` + `codex_delegate.rs` (sub-agents), `request_user_input`, `request_permissions`, `request_plugin_install`, `get_context_remaining`, `new_context_window`, `current_time`, `dynamic` (runtime-registered), `extension_tools`, `code_mode` (JS cells in V8 via `code-mode-runtime`), `sleep`, `wait_for_environment`, `send_message_to_user_async`.
- **`test_sync_tool` is internal-only** ("Internal synchronization helper used by Codex integration tests", `handlers/test_sync_spec.rs:60`) — there is **no built-in test/lint/build tool**. Verification is delegated to the model running shell commands, gated by hooks (see §7).
- **Approval policies**: `protocol/src/protocol.rs` — `AskForApproval` enum: `Never`, `OnRequest`, `Granular(config)` (per-category toggles incl. `sandbox_approval`, `rules`), `UnlessTrusted`. Decisions: `ReviewDecision` (`Approved`, `ApprovedForSession`, ...). `core/src/tools/sandboxing.rs`: `with_cached_approval()` (:84) caches session-level approvals keyed by command; `ExecApprovalRequirement` (:168): `Skip{bypass_sandbox}`, `NeedsApproval`, `NeedsHumanApproval` (fresh decision per attempt), `Forbidden` — plus `proposed_execpolicy_amendment` (§7).
- **Sandboxing** (`sandboxing/src/launch.rs`: `WrappedSandboxCommand::native/backend`, `spawn`, `SandboxExecRequest`):
  - **macOS**: Seatbelt via `sandbox-exec` with generated profiles — `.sbpl` templates: `seatbelt_base_policy.sbpl`, `seatbelt_network_policy.sbpl`, `seatbelt_preferences_policy.sbpl`, `seatbelt_read_only_platform_defaults.sbpl`; `policy_transforms.rs`, `seatbelt_daemon.rs`, credential-file handling; network controlled through managed TCP/DNS.
  - **Linux**: `linux-sandbox/` — bubblewrap (`bwrap.rs`, bundled bwrap), **seccomp** (`seccomp.rs`, `--apply-seccomp-then-exec`), PID namespaces, mount helpers, **managed TCP proxy + DNS** for network policy (`managed_tcp_stack.rs`, `proxy_routing.rs`, `tcp_namespace.rs`), WSLg support.
  - **Windows**: `windows-sandbox-rs`/`-service` + `sandboxing/src/windows_mxc.rs`; `WindowsSandboxLevel` config type.
  - **Policy tiers**: `protocol.rs:1252` `SandboxPolicy`: `DangerFullAccess`, `ReadOnly{network_access}`, `WorkspaceWrite{network_access}` (write allowed only inside workspace root); `FileSystemSandboxKind::Restricted` drives approval defaults (`default_exec_approval_requirement`, sandboxing.rs:212).
  - Exec policy engine (`execpolicy/`, `execpolicy-rules/`): rule DSL parsed via `AstModule` (`parser.rs`), `PrefixRule`/`NetworkRule` with `MatchOptions`, indexed `rules_by_program` MultiMap; rules live in `rules/` dir as `*.rules` files (`default.rules`, `exec_policy.rs:61-63`).

## 4. Provider Abstraction

- `model-provider-info/src/lib.rs:122` — `WireApi` enum: **Responses API** (`/v1/responses`, default) and Chat Completions variant; per-provider `capabilities` (e.g., `RemoteCompactionSupport::V2`).
- `core/src/client.rs` — `ModelClientSession` created **per turn** (prewarmed when possible); SSE streaming via `eventsource_stream`; stream retry/fallback state inside the turn loop; telemetry headers (`x-codex-ws-stream-request-start-ms`). Turn lifetime passed explicitly to streaming/unary calls.
- Auth: `login/` (ChatGPT account + API key), `aws-auth/` (Bedrock), `keyring-store/`, `secrets/`, `chatgpt/`, `cloud-client/`, `codex-backend-openapi-models/`. Tool-call normalization handled in `core/src/client_tool_metadata.rs` and router.
- **GAP**: config-schema details and full provider matrix not covered.

## 5. Context Management

- **System prompt**: `prompts/` crate (templates); `sess.get_prompt_base_instructions()` in turn loop.
- **AGENTS.md**: `core/src/agents_md.rs` — discovery from project root (`.git` marker; up to 256 concurrent ancestor probes) down to cwd, concatenating every `AGENTS.md` in order; `AGENTS.override.md` local override; `project_doc_max_bytes` budget with trim guidance; configurable fallback filenames; user+project docs joined with `--- project-doc ---` separator.
- **Compaction**: multiple strategies — `compact.rs` (local summarization), `compact_remote_v2.rs` (server-side remote compaction, V2 capability-gated), `compact_token_budget.rs` (skip model summarization; install a **fresh context window** while still running Pre/PostCompact hooks and emitting `ContextCompaction` turn items), `compact_audio.rs` (trim audio), `compact_retained_tool_outputs.rs`. Pre-sampling compaction runs before new input is recorded; failures preserve input. TokenBudget feature flag toggles auto-summarization.
- Context plumbing: `context_manager/`, `context-fragments/`, `turn-milestones/` crates.

## 6. Sessions & State

- `rollout/` — JSONL rollout files per session: `recorder.rs`, `parse_rollout_item/line`, **resume** and **fork** (`forked_from_ordinal_exclusive`), compression, reverse-JSONL scanner, search index, maintenance, persistence telemetry. `thread-store/` + `codex_history::RolloutItem` are the canonical record; `PersistContext` gates what gets persisted (TurnStart vs Standard).
- In-core state: `state/turn.rs`; `codex-home/` for config/state locations; `history/`, `message-history/`.
- Events: `EventMsg` protocol items emitted throughout (`TurnStarted`, turn items, errors) — consumed by TUI/app-server.

## 7. Verification & Quality Hooks (MOST IMPORTANT)

Codex has **no built-in "run the tests" tool**. Its quality-gate architecture is a **hook system compatible with Claude Code's hooks schema** (`hooks/src/engine/mod.rs` exposes `ClaudeHooksEngine`) plus a sandbox-escalation policy loop:

- **Hook events** (`hooks/src/lib.rs`, `hooks/src/events/`): `PreToolUse`, `PostToolUse`, `Stop`, `SessionStart`, `SessionEnd`, `UserPromptSubmit`, `PreCompact`, `PostCompact`, `PermissionRequest`, `ModelRequest`, `Interrupt`.
- **Handlers**: matched by tool-name matchers (`engine/matcher.rs`, `dispatcher.rs`); two runner kinds — `command_runner.rs` (shell commands, stdin JSON request / stdout JSON response) and `mcp_runner.rs` (MCP tools). Plus `output_parser.rs` (structured stdout parsing), `output_spill.rs` (large outputs spilled to files), `failure_policy.rs` (what happens when a hook itself fails), `plugin_trust.rs`, `schema_loader.rs`, `config_rules.rs`.
- **PreToolUseOutcome** (`events/pre_tool_use.rs:46`): `should_block` + `permissionDecision` (`allow`/`deny`/`ask`) + `permissionDecisionReason` + **`updatedInput`** — a hook can *rewrite* the tool call (e.g., sanitize a command) before execution.
- **PostToolUseOutcome** (`events/post_tool_use.rs:46`): `should_block`, **`additional_contexts`** (injected into model context), **`feedback_message`** (fed back to the model) — this is the self-correction channel: a PostToolUse hook running tests/lint can push failures back into the conversation so the agent fixes them.
- **StopOutcome** (`events/stop.rs:79`): `should_stop`, `stop_reason`, `should_block`, `block_reason`, **`continuation_fragments`** — a Stop hook can *block turn completion* and inject prompt fragments forcing the agent to continue (quality gate before "done"). `stop_hook_active` prevents re-entrant loops; `finish()` in `turn.rs:1216` orchestrates.
- **Hook plumbing in core**: `hook_runtime.rs` (1,545 lines) bridges session↔hooks; async hook results drained at turn start; hook contexts recorded into history via `run_hooks_and_record_input_entries`.
- **Sandbox escalation / approval learning** (`core/src/exec_policy.rs`): commands first run sandboxed; on failure/sandbox-denial the user is prompted with a `proposed_execpolicy_amendment` (`ExecPolicyAmendment`, `NetworkPolicyAmendment`); approved amendments are persisted via `blocking_append_allow_prefix_rule` / `blocking_append_network_rule` into `rules/*.rules` so future similar commands auto-pass — **the policy learns from approvals**. Safety rails: `BANNED_PREFIX_SUGGESTIONS` (:64) forbids blanket prefix rules for interpreters (`bash -c`, `sh`, `zsh`, `cmd /c`, `deno eval`, `bun`, `env`, `lua`, `julia`, `Rscript`, ...), and `codex_shell_command::is_dangerous_command` does platform-specific dangerous-command matching.
- **Change tracking**: `turn_diff_tracker.rs` tracks file modifications per turn (diff roots via `.git` marker); `plan` tool exposes multi-step plan state to the model/UI.
- **Guardian**: `crate::guardian` gates "basic" session sources with pending-input checks — a monitor layer for low-trust sessions.
- `user-verification/` crate (credentials, lifecycle locks, guard) handles human-verification flows for sensitive operations — not code testing.
- **GAP**: no evidence of a built-in post-edit auto-test step; verification quality depends entirely on hook configuration + model behavior.

## 8. Extension Points

- **MCP**: `rmcp-client/` + `codex-mcp/`; MCP tools registered via `register_external` with native-review flag; per-turn MCP startup requirements; `session/mcp.rs`.
- **Plugins**: `plugin/`, `plugin-host/`, `core-plugins/`, `plugin-archive-verification/`, `plugin-materialization/` — installable plugin bundles with trust verification; plugins mentionable in input.
- **Skills**: `skills/` crate (skill discovery/injection).
- **Config**: `config/` + `config-schema/` (layered config, `ConfigLayerSource`/`ConfigLayerStack` in exec_policy.rs); features flag system (`features/` crate, `Feature::TokenBudget`, `CriticalPathTiming`, etc.).
- **Code mode**: `code-mode-runtime/`, `code-mode-host/`, `v8-poc/` — JS cell execution as an alternative tool surface.
- **Custom prompts**: `prompts/templates`; `collaboration-mode-templates/`.
- **Multi-agent**: message-board crates, agent-graph-store, `codex_delegate.rs`, worktree isolation (`SessionIsolation::Explicit`).

## 9. License

Apache-2.0 confirmed at repo root (`LICENSE`), with `NOTICE` file. Reuse terms: permissive — attribution required, patent grant included, no copyleft. Safe to adapt code/ideas into Shepherd with attribution.

## 10. Top Takeaways for Shepherd (verification-focused harness)

1. **ADOPT — Hook-gated completion**: the `Stop` hook pattern (`should_block` + `continuation_fragments` + `stop_hook_active` loop guard) is exactly the "quality gate before ship" primitive Shepherd needs. Model proposes done → external verifier decides → block-and-continue with evidence.
2. **ADOPT — PostToolUse feedback injection**: `additional_contexts`/`feedback_message` gives a clean channel to push test/lint failures back into the model's context for self-correction, without inventing a new protocol.
3. **ADOPT — Sandbox-first execution with learned policy**: run everything sandboxed (Seatbelt/bwrap+seccomp), escalate via explicit approval, persist approved escalations as prefix rules with banned-prefix rails for interpreters. For unattended Shepherd: pre-authorize a rules file (build/test/lint commands) instead of interactive approval.
4. **ADOPT — Per-turn ModelClientSession + SSE streaming with in-turn retry state**, and tool errors returned to the model as `RespondToModel` results (natural self-correction loop).
5. **ADOPT — JSONL rollout persistence with fork/resume by ordinal**: cheap, debuggable session state; fork support enables "try alternative fix" branches.
6. **AVOID — monolithic session core**: `session/mod.rs` at 7k lines and `turn.rs` at 4.3k lines show how the loop, hooks, compaction, and policy entangle. Keep Shepherd's gate logic in a separate engine crate (like `hooks/`) called from a thin loop.
7. **AVOID — interactive-approval-centric design**: Codex's approval flow assumes a human in the loop (`NeedsHumanApproval`, prompts). Shepherd must invert this: policy-as-config, deny-by-default, and a machine-readable verdict channel (exit codes + structured stdout, like the hooks JSON schema).
8. **NOTE — no built-in verifier**: Codex relies on the model choosing to run tests. Shepherd should make verification *structural*: a mandatory post-edit hook (or built-in gate step) that runs the project's test/lint/build commands and blocks completion on failure — do not leave it to model initiative.

---
*GAPs explicitly not covered: app-server protocol details, TUI internals, config-schema specifics, retry/backoff constants, Seatbelt profile contents, Windows mxc internals, compaction token thresholds.*
