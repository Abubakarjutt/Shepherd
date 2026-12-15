# OpenCode Architecture Analysis (v2.5.1, Dec 2026)

Source: shallow clone at `/Users/Apple/projects/Shepherd/research/repos/opencode` (github.com/anomalyco/opencode, MIT).
Purpose: blueprint input for a NEW harness focused on **automated verification testing** (quality gates so code ships to main without human review).

> Important context: this clone is a fundamentally rewritten codebase — Effect-TS based, SQLite event-sourced sessions, Location-scoped service containers, Rust parity packages. It is NOT the older sst/opencode structure (no `packages/opencode/src/session/index.ts` style). Everything below reflects what is actually in this clone.

---

## 1. Stack & Layout

- **Runtime/tooling**: Bun 1.4.4 workspaces + Turbo (`/package.json`). Scripts: `dev` = `bun run --cwd packages/cli src/index.ts`; `lint` = oxlint + ast-grep + a `check-greys.ts` guard; `check` = lint + typecheck. Root `test` script is a guard that says "do not run tests from root" — tests run per-package (`AGENTS.md` repo root). Patched dependencies include `@ai-sdk/openai-compatible`, `@modelcontextprotocol/client@2.4.0`, solid-js, vite.
- **Effect-TS 4.1.0 everywhere**: `Context.Service`, `Layer`, `Effect.gen`, `Stream`, `Fiber`, `Deferred`, `Cause/Exit`, Effect `Schema` (not zod) for core types, tagged errors and enum unions.
- **Dependency direction** (enforced by `AGENTS.md`): `schema` → `core` → `protocol` → `server`. `client` depends on schema+protocol only. `sdk` composes client+core+server.
- **33 packages under `/packages`**: `ai`, `ai-rs` (Rust), `cli`, `cli-rs` (Rust), `client`, `codemode`, `core`, `data`, `desktop`, `effect-drizzle-sqlite`, `http-recorder`, `httpapi-codegen`, `identity`, `latex`, `locale`, `merman`, `nav-menus`, `plugin`, `plugin-browser`, `plugins` (cloudflare/figma/s3/vercel artifacts), `process-daemon`, `protocol`, `schema`, `script`, `sdk`, `server`, `simulation`, `theme`, `tui`, `ui`, `util`.
- **"Location"**: a workspace-scoped service container (`core/src/location.ts`); session execution is process-global (`SessionExecution`) with Location-scoped `SessionRunner`. This is how multi-project/multi-machine support works.
- **TUI**: OpenTUI (`@opentui/core`, solid-js) in `packages/tui`. Server: Effect HTTP API (`packages/server/src/api.ts`, `routes.ts`) with OpenAPI codegen (`packages/httpapi-codegen`, `packages/protocol/openapi.json`).

---

## 2. Agent Loop

Files: `packages/core/src/session/runner/{index,llm,step,retry}.ts`, `packages/core/src/session/{prompt,inbox}.ts`.

- **Drain loop** (`runner/index.ts`): `SessionRunner.drain(input {sessionID, at, promotable, interruption, stopReason})` → `DrainResult` Complete/Moved/Reloaded. `reach()` decides boundary rules: prompts **steer by default**; step boundaries take steers; idle boundary takes queued input.
- **One step = one `llm.stream` call** (`runner/step.ts`, 517 lines). `AGENTS.md` states the invariant verbatim: "Each step is one explicit llm.stream call that continues from reloaded history. Do not add an in-memory tool loop." Each step continues from **reloaded durable history** — no in-memory loop state.
- **Step outcome** is a tagged enum (`step.ts`): `Completed{needsContinuation}`, `Retry`, `RecoverFull`, `Compacted`, `TrimMedia`, `RequireSignature`, `OutputLimit`. Recovery classification inside `attempt()`: MediaLimit/PayloadTooLarge → TrimMedia; ContextOverflow → Compacted; empty reasoning signature → RequireSignature; network retry-full → RecoverFull. OutputLimit allows max 2 continuations; 3 consecutive `assistant+length` → `StepFailedError` (streak detection in `runner/llm.ts`).
- **Tool calls forked as fibers** with `uninterruptibleMask`; cooperative stop (`COOPERATIVE_STOP=5s`) then `interruptAll`; `makeCancel` Deferred gate. `classifyToolExits` separates typed declines (permission `DeclinedError`) from defects.
- **LLM drain** (`runner/llm.ts`, 611 lines): Position Fresh/Continue/BetweenTurns; `MAX_STEPS_PROMPT`; idle boundary triggers `hooks.trigger("session", "experimental.idle", ...)` where plugins can admit input to keep the session working; step boundary triggers `experimental.step` hook injecting synthetic context messages ("Hook output is context, not input"). Restart recovery: `settleStaleCompactions` / `settleStaleToolCalls`.
- **Retry** (`runner/retry.ts`, 76 lines + `core/src/model-retry.ts`): policy = exponential from 2s capped 10s per gap, 10 retries, jittered; provider `retryAfter` honored but capped at 15 min (`RETRY_AFTER_MAX`); unreachable-network failures get their own budget (2s→30s gaps, up to 1 hour window); certificate failures never retried; timeouts capped at 3 retries; one-shot generations retry only "not sent" failures. `session.retry` hook can veto or adjust delay.
- **Prompt admission** (`session/prompt.ts`): `prepare()` triggers `session.prompt` hook (plugins can rewrite text/files/skills/metadata/delivery), materializes attachments (concurrency 8), resizes decodable images. Inbox rows (`session/inbox.ts`) with `wake_on_restart`, `Promotable` = "input"|"steer", `Reach` adds "control".

---

## 3. Tool System

Files: `packages/core/src/tool.ts` (1011 lines), `tool/runtime.ts`, `tool/AGENTS.md` (injected guidance), `tool/plugin/*` (34 plugins), `tool/model-policy.ts`.

- **Registry**: Location-scoped `Tool.Service` with **transform-based registration** — built-ins, MCP servers, and plugins all register via `Tool.Service.transform` with dispose + precedence; codemode can override. Effective-name precedence resolves conflicts.
- **Built-in tool plugins** (`tool/plugin/`): artifact, automation, cancel, cd, classify, codemode-agents, codemode-worker, cross-session, edit (393 lines), env-secret, file-diff, glob, grep, image-generate (494), machine, mcp-events, mcp-resource, opencode (326), patch (354), question, read (438), session-interrupt, session-search, shell (896), skill, subagent (270), todo, video-generate (552), wait (309), webfetch, websearch, write.
- **Model-dependent tool surface** (`tool/model-policy.ts`): GPT-5+ gets `patch`; all others get `edit`+`write`; `websearch` hidden unless configured; full Code Mode hides glob/grep/webfetch.
- **Untrusted boundary** (`tool/runtime.ts`): `definition()/codecFor()/decode()/settle()/execute()` — JSON-Schema decoded to Effect codec at the boundary; `Tool.Error` enforced; permission errors settled via `findSettlement`.
- **Execute hooks** (`tool.ts` ~240-320): `execute.before` (may fail with Tool.Error, input mutable) and `execute.after` (runs on both success and failure, status completed|error) — the only tool hook that may fail is `execute.before` (`plugin/hooks.ts`).
- **Permission model** (`core/src/permission.ts`, 504 lines; `schema/src/permission.ts`; `permission/policy.ts`):
  - `Rule {action, resource, effect: allow|deny|ask}`; `Ruleset` ordered; **last-match-wins**; layered policy: `override` (defaults → agent → session) vs `fallback` (saved "always" approvals, never override deny/allow). `PermissionPolicy` composes these.
  - `evaluateInput()`: agent permissions + session permissions → ManagedPolicy.statements → savedPolicy fallback → `hooks.trigger("permission","evaluate")` override → **Unattended context**: when nobody is present (scheduled/unattended runs), `ask` degrades to `deny` — "Permission X needs approval, and nobody is present to give it."
  - Reply "always" → `PermissionSaved.add` per project. Reject with a message → `CorrectedError(feedback)` — typed, model continues with the feedback (self-correction loop). Plain reject → `DeclinedError` — defect, ends turn.
  - Default agent permissions (`schema/src/agent.ts`): allow everything, ask for `read *.env` / `*.env.*`, allow `*.env.example`.
  - Path case-insensitivity handled per platform/machine (`permission/policy.ts` `ignoresCase`).
- **Shell gating** (`core/src/shell/permissions.ts`): `ShellParse.scan(command, program, cwd)` extracts subcommands/directories → per-subcommand shell permission requests with save patterns + external_directory requests. `UnverifiableError` blocks eval-style commands when deny rules exist ("rewrite it without eval or other dynamic execution"); unanalyzable commands are never saved as approvals.
- **Shell tool** (`tool/plugin/shell.ts`, 896 lines): default timeout 2 min, max 10 min; Code Mode 10 min/2 h; background mode with explicit "DO NOT poll" instruction; structured output `{exitCode, signal, truncated, fullOutputPath, output}`; exposes `OPENCODE_SESSION_ID`.
- **Sandboxing**: no OS sandbox found in this clone — permission rules + workspace/Location scoping + `external_directory` asks are the containment story. Paired machines (`machine:` prefixes) route execution elsewhere.
- **Code Mode** (`packages/codemode`): tools exposed as a JS API ("psychoscript" host); programs call `tools.<path>(...)` statically extracted from AST and authorized at creation; no model call, no fetch for automation code actions. `jsonSchemaToTypeScript` generates types.

---

## 4. Provider Abstraction

Files: `packages/ai/src/{provider,protocols/*,auth-source}.ts`, `schema/src/config/provider.ts`, `core/src/credential/`, `core/src/models-dev`.

- **`@opencode/ai`**: `Definition {api?, capabilities?, compatibility?, limits?, cost?, modalities?}`; **54 wire-protocol implementations** in `ai/src/protocols/` (openai-chat, openai-responses, anthropic-messages, bedrock-converse, gemini, google-interactions, xai/zai/meta/alibaba/mistral/cohere/venice chats, speech/transcription, video, embeddings, decisions). WebSocket transport interceptors supported.
- **BYOK**: `schema/src/config/provider.ts` — per-provider settings overlays (headers/body), model settings, cost overrides (USD per million tokens, tiered context), limits; `AuthSource` (`ai/src/auth-source.ts`) = custom handler | built-in; credentials stored via `core/src/credential` (SQLite); OAuth flows incl. MCP server OAuth (`core/src/mcp/oauth.ts`); `models.dev` integration (`core/src/models-dev`) supplies model catalog; provider packages generated (`core/src/provider-packages.generated.ts`).
- **Request preparation** (`core/src/session/model-request.ts`, 687 lines): `Prepared {event, request, options, context, retry, executeTool}`; hook chain: `session.model.request` (baseURL/headers override), `http.request`/`http.response` wrappers, `experimental.ws.*` interceptors. Media bounding constants: IMAGE 25MiB trigger/15MiB target; AUDIO/VIDEO {60MiB,4}/{30MiB,2}; token estimate error 0.15 (~4 chars/token); output token fallback 32k, max 256k.
- `executeTool` in model-request recovers `DeclinedError`/`QuestionTool.CancelledError` defects into typed tool failures.

---

## 5. Context Management

Files: `core/src/session/{context,system-prompt}.ts`, `session/runner/prompt/system.txt`, `session/compaction.ts` (1345 lines), `instructions/*`.

- **Base system prompt** (`session/runner/prompt/system.txt`, 16 lines): "You are an AI agent running in OpenCode, a coding agent harness" + sections # Harness (GFM, `<system-update>`, `<background-result>` XML, parallel tool calls, `${OPENCODE_TOOL_GUIDANCE}`), # Communication, # Working in codebases. `system-prompt.ts` injects tool guidance (prefer dedicated tools over shell, no separator chaining; edit oldString uniqueness/replaceAll).
- **System assembly** (`model-request.ts` `baseTranscript()`): `system = [agent.system ?? SessionSystemPrompt.make(toolNames), Instructions.join(initial) with metadata.experimental.instructions]`.
- **Instruction system** (`instructions/index.ts`): sources keyed by canonical-JSON hash; `Source {key, read, initial, changed, removed}`; `Admission {delta, blobs}`; renders initial/changed/removed. Discovery (`instruction-discovery.ts`): AGENTS.md project + global, CLAUDE.md fallback, env, cwd, skills, MCP, machine instructions.
- **Built-in instructions** (`instructions/builtins.ts`): date ("Today's date: ...") and an `<env>` block (working directory, workspace root, git yes/no, platform, preferred temp dir).
- **Compaction** (`session/compaction.ts`): Settings `{auto, buffer (default 15% & min 16k free), keep (verbatim tokens), background}`; triggers auto/overflow/manual; outcome skipped/completed/failed; background **precompute** summary; native replacement windows; `metadata.keepID`; tail limit 40%; media token math for Gemini. `SessionCompaction.result` hook can skip the model request entirely.
- **Token budgeting**: `session/context-usage.ts`, `util/token.ts`; `WINDOW_HEADROOM 0.01`; `outputLimit()` fits remaining room.
- **Media recovery**: `MAX_MEDIA_RECOVERIES=4`; TrimMedia outcome trims media and retries.

---

## 6. Sessions & State

Files: `core/src/session/sql.ts`, `session.ts` (648 lines), `session/inbox.ts`, `session/execution.ts`, `snapshot.ts`.

- **Durable event-sourced sessions**: SQLite via `bun:sqlite` + drizzle-orm (`effect-drizzle-sqlite`). `session_v2` table columns: parent_id, fork_session_id, fork_boundary (**branching**), permission ruleset JSON, model {id, providerID, variant}, cost, tokens (input/output/reasoning/cache_read/cache_write), revert, time_busy/idle/viewed, idle_outcome, time_suspended (**execution claim**), resume_attempts.
- **Write-ahead execution claims**: a session run claims execution (`time_suspended`); on restart, `SessionRestart` (`server/src/routes.ts` imports `session/execution/restart`) settles stale tool calls/compactions. Inbox rows carry `wake_on_restart`.
- **Forking/branching**: fork_session_id + fork_boundary in SQL; `session.fork` hook trigger (`session.ts:426`).
- **Snapshots** (`core/src/snapshot.ts`): content-addressed git-tree captures per step → file diffs recorded in `Step.Ended` events; restore for revert. Config: `snapshots: boolean`.
- **Client-server**: `packages/server` (Effect HttpApiBuilder routes), `packages/client` (contract, rpc-runtime, service-probe), `packages/sdk` (contracts, opencode.ts, tool.ts). CLI (`packages/cli/src/index.ts`) boots Effect NodeRuntime, commands via lazy-imported handlers (acp, api, auth, upgrade...), server-process management, plugin startup service. ACP (Agent Client Protocol) support for editor integration.

---

## 7. VERIFICATION & QUALITY HOOKS (the key area)

**Direct answer: OpenCode has NO built-in test/lint/build quality gate.** Verification happens through (a) permission-gated shell tool at model discretion, (b) an automatic post-write formatter, (c) plugin hooks that can inject checks, (d) Automation for scheduled/unattended runs, (e) snapshots for revert. LSP diagnostics are schema-ready but **not implemented** (explicit TODOs).

Implemented quality mechanisms:

1. **Post-edit formatter** (`core/src/formatter.ts` + `formatter/builtins.ts`, `file-write.ts`): `FileWrite.commit` writes text (preserving BOM) → runs `Formatter.file(target)` → re-reads formatted text. 25 built-in formatters auto-detected via which/findUp/dependency checks: gofmt, mix, oxfmt, prettier, biome, zig, clang-format, ktlint, ruff, air, uv, rubocop, standardrb, htmlbeautifier, dart, ocamlformat, terraform, latexindent, gleam, shfmt, nixfmt, rustfmt, pint, ormolu, cljfmt, dfmt. Formatter runs in local env only; exit 0 → success. Config `formatter` section can enable/disable/override. **This is a real, automatic quality gate** — but formatting only, not tests.
2. **Permission gating of edit/shell** (`permission.ts`, `file-write.ts`): every write calls `permission.assert` action "edit" with diff-preview metadata; shell commands parsed per-subcommand. Unattended runs degrade ask→deny.
3. **Plugin hooks as quality gates** (`plugin/src/effect/*.ts`, `core/src/plugin/hooks.ts`): domains {aisdk, session, permission, push, shell, tool}. Key hooks for verification:
   - `tool.execute.before/after` — observe/rewrite/fail every tool call (after sees both outcomes).
   - `session.experimental.step` — at every step boundary, plugins inject synthetic context (e.g., "tests must pass before continuing"); output is context, not input.
   - `session.experimental.idle` — before going idle, plugins can admit queued input to keep working (a natural place for a "run tests, if failing re-enqueue" gate).
   - `permission.evaluate` — programs can override allow/deny/ask decisions.
   - `shell.create.before` — mutate command/cwd/timeout/env before shell runs.
   - `session.retry`, `model.request`, `http.request/response` — request-level interception.
4. **CorrectedError self-correction loop** (`permission.ts`): rejecting a tool call with a message produces `CorrectedError(feedback)` — the model gets structured feedback and continues; this is the built-in "reject-with-guidance" correction path.
5. **Automation** (`core/src/automation.ts` 1628 lines, `schema/src/automation.ts`): config-gated (`automations: boolean`, default true) scheduled runs — triggers `at|every|cron|event` (MCP push events), actions `prompt|code|shell`, targets existing session or spawned subagent (`runSessionID = ses_aut_<id>_<run>`), status active/paused/done, outcomes fired/late/skipped/disabled/failed/expired, timeout, LeaderLease for multi-server. Unattended permission rules apply. **This is the mechanism for "nightly verification runs" without humans.**
6. **Snapshots + revert** (`snapshot.ts`, config `snapshots`): per-step git-tree snapshots → diffs in Step.Ended → restore. A verification harness can snapshot before/after a gate run.
7. **TODOs proving intent** (not implemented): `file-mutation.ts:191` "TODO: Notify LSP and collect diagnostics after LSP runtime exists"; `tool/plugin/write.ts` "Publish watcher/file-edit events after watcher integration exists", "Add snapshots / undo after design exists", "Add LSP notification and diagnostics after LSP runtime exists". LSP config schema exists (`schema/src/config/lsp.ts`, `lsp-event.ts`) — servers, extensions, env, initialization — but no runtime collecting diagnostics.
8. **Tests happen via the shell tool at model discretion** — no forced test-run gate, no post-edit test hook. The `todo` tool is experimental/opt-in (`config/flag.ts`: optInOnly = todo, codemode_wait, env_secrets, model_speeds).

---

## 8. Extension Points

- **MCP** (`core/src/mcp/`): client, connection, event-stream, lifecycle, oauth, pool, resilience, socket-client, stdio, target, instructions. MCP servers register via `Tool.Service.transform` (`mcp/index.ts:615`) with per-server child scopes, identity-keyed OAuth integrations (sha1 of name+url), retained tools/skills published as bus events (`McpEvent.ToolsChanged` → `SkillsChanged`). MCP servers can also supply instructions and skills (`<server>:<SKILL.md URI>`).
- **Plugins** (`packages/plugin`): async activation (`Plugin.awaitActivation`), hook domains above, promise-based + Effect-based APIs, npm-package plugin sources (`config/plugin.ts` ordered directives), plugin hosts (`core/src/plugin/host.ts`, push send hook at :350), plugin update service, SDK plugins (`plugin/sdk.ts`). Built-in tools are themselves plugins (`Plugin id "opencode.tool.write"` etc.).
- **Custom agents** (`schema/src/agent.ts`): `{id, name, model?, request, system?, instructions?, description?, mode: subagent|primary|all, hidden, color, steps?, permissions}`; config `agents` record overrides built-ins. Subagent tool spawns child sessions running in background with `<background-result>` notifications, `wait` tool, follow-up by sessionID.
- **Custom commands** (`schema/src/config/command.ts`): `{template, description?, agent?, model?, subagent?}` — slash commands.
- **Config schema** (`schema/src/config.ts`): shell, model, default_agent, update, share, enterprise, username, timezone, **automations**, **permissions** (Ruleset), **policies**, agents, snapshots, watcher, **formatter**, **lsp**, media, tool_output, mcp, compaction, skills, commands, instructions, references, websearch, plugins, worktree, warming, providers. Feature flags (`config/flag.ts`): on in dev, off in releases except optInOnly.
- **Skills** (`core/src/skill.ts`, config `skills` paths/URLs): discoverable instruction bundles, attachable to prompts.

---

## 9. License

`/LICENSE` — standard MIT, "Copyright (c) 2025 opencode". **Everything is copyable with attribution** — code, prompt text (`system.txt`), formatter lists, permission semantics. No CLA/DCO issues found; no separate license files per package observed. Rust parity packages (ai-rs, cli-rs, desktop) are in-repo and equally MIT.

---

## 10. Top Takeaways for a Verification-Focused Harness

**ADOPT:**

1. **Durable event-sourced sessions with write-ahead execution claims** (`session/sql.ts`, `session/inbox.ts`). Sessions survive restarts; stale tool calls/compactions are settled on boot. A verification harness that runs long gate loops needs this — a crashed test run must not lose state.
2. **One step = one model call, reloaded from durable history** (`runner/step.ts` + AGENTS.md invariant). No in-memory tool loop. Makes the loop resumable, replayable, and auditable — essential for proving "the gate ran."
3. **Permission rulesets with last-match-wins + Unattended ask→deny degradation** (`permission/policy.ts`, `permission.ts`). For unattended verification runs, `ask` becoming `deny` is exactly right: nobody present → refuse. Adopt the CorrectedError pattern (reject-with-feedback → model continues) as the self-correction primitive.
4. **Automatic post-write formatter hook** (`file-write.ts` + `formatter/builtins.ts`). Cheap, universal, language-auto-detected. Extend this exact seam to post-write **test/lint/typecheck** runs — it's the single highest-leverage place to add a gate.
5. **Hook domains with `experimental.step`/`experimental.idle` admission** (`plugin/src/effect/session.ts`). Plugins injecting synthetic context at step boundaries and keeping sessions alive at idle = a plugin-driven "run tests before continuing / re-run on failure" gate without touching core.
6. **Automation with cron/event triggers + unattended subagents** (`schema/src/automation.ts`). Scheduled verification runs, child sessions per run (`ses_aut_<id>_<run>`), outcomes recorded, timeout enforcement.
7. **Per-step git snapshots** (`snapshot.ts`) for before/after diffs and revert when a gate fails.
8. **ShellParse per-subcommand permissions + UnverifiableError on eval-style commands** (`shell/permissions.ts`). Never let an unanalyzable command through when deny rules exist.

**AVOID:**

1. **Effect-TS everywhere** unless you want it — the learning curve is steep and the codebase is heavily typed-functional; the *concepts* (tagged errors, scopes, fibers) transfer without the library.
2. **No built-in verification gate is the gap to fill, not copy** — OpenCode trusts the model to run tests via shell. For a ship-to-main harness, make the gate structural: mandatory post-edit checks, mandatory pre-merge suite, blocking outcomes.
3. **Don't copy the 54-protocol provider layer wholesale** — start with 2-3 wire protocols; the abstraction (`ai/src/provider.ts` Definition + protocols/) is the right shape though.
4. **Avoid in-prompt polling instructions** ("DO NOT poll") — OpenCode fights this with background-result notifications + `wait` tool; adopt the notification model, not the instruction model.
5. **Don't build on the Location/multi-machine complexity initially** — it solves pairing/multi-server problems a single-machine verification harness doesn't have yet.

---

*All file paths cited are relative to `/Users/Apple/projects/Shepherd/research/repos/opencode/`. Exploration was read-only (rg/find/sed/ls); no repo code was executed.*