# lsp-diagnostics: language-server diagnostics for workspace files via configured stdio LSP servers (D2)

Shepherd verifies code at PR boundaries, but during a coding session the agent gets no language-level feedback after edits — type errors and lint diagnostics only surface when the test/typecheck gate runs. This bundle adds LSP diagnostics: a stdio JSON-RPC language-server client (the same NDJSON machinery as the MCP client), a registry that routes workspace files to user-configured language servers by file extension, and a strict-schema `lsp_diagnostics` tool the agent calls with workspace-relative paths to get honest per-file diagnostics (severity, position, source, message). Servers come only from the `lspServers` config section; without at least one enabled server the tool does not exist anywhere (fail-closed by absence, the C4 jobs precedent). Collection is push-based (`textDocument/publishDiagnostics`); pull-based servers are out of scope. The tool rides the same extraTools reach as `mcp_resource` (interactive chat, print mode, task runner); fix-loop, loop/task, and evals never wire a registry.

## Goal

Give Shepherd agents language-server diagnostics mid-session: configured `lspServers` spawn as stdio children, files route to a server by extension, and `lsp_diagnostics` returns per-file diagnostics with honest 1-based positions and severity names — never fabricating "clean" when the server did not report. The client never throws (every failure is a result object), the registry is bounded and disposable, and the tool is absent unless at least one enabled server is configured.

## Requirements

- R1: **Config — `lspServers` section, fail-closed** (src/config/index.ts). New top-level key `lspServers`: a mapping of server name → entry with closed key set `LSP_SERVER_KEYS` = {command, args, env, extensions, languageId, timeoutMs, enabled}, validated the way `mcpServers` is: the name key is a non-empty string, `command` is a required non-empty string, `args` is an optional array of strings, `env` is an optional mapping of strings, `extensions` is a REQUIRED non-empty array of dot-prefixed strings (a server with no extensions is never routed — ConfigError), `languageId` is an optional string, `timeoutMs` is an optional finite positive number, `enabled` is an optional boolean defaulting to true. Any unknown key or wrong type throws ConfigError (fail-closed). The config template gains commented `lspServers` example lines beside the existing `mcpServers` lines. An absent or empty section means no LSP anywhere. The validated entry type `LspServerConfig` and the optional `lspServers` field on `ShepherdConfig` live in src/types.ts — the same home as `McpServerConfig`.
- R2: **Client — stdio LSP, never throws** (new src/lsp/client.ts). `LspClient` mirrors src/mcp/client.ts: spawn `command` + `args` with cwd = workspace root, speak JSON-RPC 2.0 NDJSON over stdio, keep the last ~4KB of server stderr for diagnostics (appended to error messages, MCP precedent). Handshake: `initialize` request (params: processId, clientInfo {name: "shepherd"}, rootUri = file URL of the workspace root, capabilities {}, initializationOptions) → response, then the `initialized` notification. Per-file analysis: `textDocument/didOpen` (uri, languageId, version 1, full text) on first sight of a file; `textDocument/didChange` (full-text sync, version++) on every later request — each request re-reads the file fresh from disk. Server-pushed `textDocument/publishDiagnostics` notifications resolve per-uri waiters (the FIRST push per request wins). `requestDiagnostics(uri, languageId, text): Promise<outcome>` NEVER throws: timeout (per-server `timeoutMs`, default 60_000), server death, or malformed frame all return `{ ok: false, reason }` result objects; server death rejects all pending waiters at once (MCP precedent). `stop()` is idempotent and bounded: best-effort `shutdown` request + `exit` notification, then kill an actually-alive child (a second stop is a no-op). `start()` throws `LspError` on spawn/handshake failure — the registry catches it per server.
- R3: **Registry — extension routing, lazy start** (new src/lsp/registry.ts). `LspRegistry(servers, root)` is built from validated config entries (enabled servers only, config order preserved): routes a path by file extension (case-insensitive, dot-prefixed; the FIRST matching server in config order wins). Lazy: a server's client starts on the first file routed to it; a start failure is cached per server and every later file for that server returns the honest error result (no spawn storm). `diagnostics(files)` takes `{ relPath, absPath }` pairs, reads each file fresh from disk, routes it, calls `requestDiagnostics`, and returns per-file results `{ relPath, ok: true, diagnostics } | { relPath, ok: false, reason }` — never throws; a path whose extension matches no server returns the honest reason "no language server configured for this file type"; an unreadable/missing file returns an honest read error. `dispose()` stops every client, bounded and idempotent.
- R4: **Tool — strict schema, honest formatting** (src/tools/index.ts). New exported `lspDiagnosticsTool(registry)`: a `ToolExecutor` with strict schema `{ paths: array of strings }`, `paths` required, `additionalProperties: false` (unknown fields rejected — the C4 precedent). Caps enforced in execute with honest notes: at most 20 paths per call (beyond → a truncation note line, not a silent drop) and at most 100 diagnostics per file (`[truncated at 100 diagnostics for <path>]`, the MAX_GREP_OUTPUT_CHARS note style). Workspace confinement via the existing `resolveWorkspacePath` (outside the workspace → is_error, same as file tools). Output: one line per diagnostic `<workspace-relative path>:<line>:<col> [severity] <source>: <message>` — LSP 0-based positions converted to 1-based (line + 1, character + 1), severity mapped 1=error 2=warning 3=information 4=hint, the `source:` segment omitted when the diagnostic has none; a file the server reported with an EMPTY list renders `<path>: no diagnostics` (a timeout or failure never renders as clean); per-file failures render honest `<path>: <reason>` lines. execute never throws. The tool exists only when a registry is wired (the caller builds it — fail-closed by absence).
- R5: **Wiring — same reach as MCP tools** (src/index.ts). New builder beside `startMcpServers`: constructs an `LspRegistry` ONLY when `config.lspServers` carries at least one enabled entry, and returns the tool executor or undefined. The tool rides `extraTools` into every surface MCP tools reach (cmdChat, cmdChatPrint, cmdTask); the registry disposes where MCP clients and jobs dispose. Fix-loop, loop/task, and evals never wire a registry — absent by construction (they call `workspaceTools` directly and never pass extraTools). Subagent reach matches MCP tools exactly (the tool rides the same inherited extraTools list).
- R6: **Permission resource line, no policy change** (src/loop/step.ts). `toolResource` gains one line: `lsp_diagnostics` → the comma-joined requested paths (approval display + hook observability). No permission policy change: the tool default-allows like file tools (non-COMMAND actions); users may add explicit rules with action "lsp_diagnostics". The plan-mode allowlist is UNCHANGED — the tool is not added to the read-only allowlist (excluded by absence → unknown-tool is_error, the mcp_resource precedent).
- R7: **Docs, no TUI surface** (README.md, .shepherd/docs/DESIGN.md, .shepherd/docs/PLAN.md). README documents the `lspServers` config shape, the `lsp_diagnostics` tool, and the limitations (push-only collection, surface reach, user-installed servers). DESIGN.md gains the D2 architecture block + decisions; PLAN.md gains the D2 phase + completion criterion. No TUI changes: no slash command, no /help line, no connection note (lazy start; failures surface honestly inside tool results).

## Out of scope

- Pull-based diagnostics (`textDocument/documentDiagnostic` requests) — push-based `publishDiagnostics` collection only; a server that never pushes yields an honest timeout note. Pull support is a future bundle.
- Automatic post-edit diagnostic injection — the agent must call `lsp_diagnostics`; no edit_file/write_file result augmentation.
- Hover, completion, references, formatting, code actions, workspace symbols — diagnostics only (this bundle is the diagnostics suite).
- Language-server installation or management — users install servers; Shepherd never downloads or npm-installs them.
- Fix-loop / loop-task / eval wiring — surfaces that never pass extraTools never see the tool.
- LSP over TCP or sockets — stdio children only (the MCP trust model).
- Multi-root workspaces — a single rootUri (the workspace root).
- Incremental text sync — full-document didChange only.
- Permission-policy changes, plan-mode allowlist changes, SessionEvent/persistence changes, TUI surfaces — none change (no new events, no slash command, no /help line, no connection note).
- Diagnostics caching across calls — every call re-reads files fresh (no staleness, no cache invalidation to get wrong).

## Expected places

- src/lsp/client.ts
- src/lsp/registry.ts
- src/config/index.ts
- src/types.ts
- src/tools/index.ts
- src/index.ts
- src/loop/step.ts
- tests/lsp.test.ts
- tests/config.test.ts
- README.md
- .shepherd/docs/DESIGN.md
- .shepherd/docs/PLAN.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is fully green including new tests/lsp.test.ts — fixture LSP servers are local Bun children speaking NDJSON JSON-RPC over stdio (the tests/mcp.test.ts fixture pattern; zero live language servers): happy path (didOpen → publishDiagnostics collected, 0-based→1-based conversion, severity names, source omission), silent server (timeout → honest reason, never "clean"), server death (pending waiters fail honestly), malformed frame (honest error), didChange version bump on a second call with fresh content, registry routing (first-match config order, case-insensitive extensions, unknown extension → honest no-server reason), lazy start + cached start failure, tool strict schema (unknown field rejected, missing paths rejected), the 20-path and 100-diagnostic truncation notes, workspace confinement (outside path → is_error), dispose kills children (idempotent, bounded); config validation tests in tests/config.test.ts (lspServers fail-closed: unknown keys → ConfigError, extensions required non-empty dot-prefixed, timeoutMs finite positive, enabled default true, empty section → no tool).
- A3: `bun run src/index.ts docs check` passes.
- A4: README documents lspServers + lsp_diagnostics (config shape, tool behavior, limitations); DESIGN.md and PLAN.md carry the D2 blocks (every docs heading keeps ≥1 non-empty content line; no trailing newlines in docs/spec files).
- A5: Zero live API calls and zero real language servers in new tests — fixture children in tmpdir workspaces only.
- A6: The tool exists only when at least one enabled lspServers entry is configured; fix-loop/loop-task/evals never wire a registry; skills, commands, MCP, jobs, and permissions behavior is unchanged; no SessionEvent/persistence/plan-mode-allowlist/permission-policy/TUI changes.

## Risks

- Pull-only servers never push publishDiagnostics — every call returns an honest timeout note. Accepted: documented limitation; pull support is a future bundle.
- Servers spawn from user config — arbitrary local process execution, the same trust model as mcpServers and hooks (the user configures, Shepherd executes). Documented in README.
- Slow analysis or silent servers consume up to timeoutMs per call — bounded by the per-server timeout (default 60s), and the tool returns an honest reason instead of waiting forever.
- Full-text didChange re-sends whole file contents on every request — heavy for very large files, but keeps results fresh with no cache staleness; output is capped so context never blows up.
- LanguageId defaults to the extension minus the dot (".ts" → "ts"), which real servers may not accept ("typescript") — users override with the languageId key; documented.
- Diagnostics are point-in-time — the agent must re-call after further edits; there is no live watch. Accepted: tool-driven honesty per call.