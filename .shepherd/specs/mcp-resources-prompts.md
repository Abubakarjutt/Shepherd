# mcp-resources-prompts: MCP resources + prompt slash commands (C9)

The 2026-12-18 gap report names MCP resources and prompts as a parity gap: Shepherd's stdio MCP client exposes a server's tools as ToolExecutors but ignores the protocol's other two primitive surfaces — resources (readable content items addressed by URI) and prompts (server-defined message templates). Claude Code surfaces MCP prompts as slash commands and gives the model access to server resources. This bundle extends the client with optional-capability discovery, gives the model an honest `mcp_resource` tool (list/read), and turns server prompts into `/mcp_<server>_<prompt>` slash commands in the interactive chat. Optional capabilities degrade gracefully — a server's tool surface must not die because resources/prompts are missing or broken.

## Goal

Give `shepherd chat` (and the print/task tool surfaces) MCP resources and prompts: connected servers expose their resources through an `mcp_resource` tool (list + read, text or honest blob placeholder — never binary decoded), and their prompts appear as slash commands that render the template into one user turn. Discovery is best-effort at startup; failures degrade to empty lists, never kill a healthy server connection.

## Requirements

- R1: **Optional-capability discovery.** In `start()`, after `tools/list`, the client best-effort requests `resources/list` and `prompts/list`. These are optional server capabilities: a JSON-RPC error, timeout, or malformed result degrades to an empty list — never fatal (`tools/list` stays the fatal core contract). Parsed entries are validated per item: resources need `uri` + `name` strings (invalid entries skipped, same as schema-less tools); prompts need a `name` string with optional `arguments` array of `{name, description?, required?}`. New accessors `mcpResources()` / `mcpPrompts()` return defensive copies (isolation like `toolExecutors()`). Types: `McpResourceInfo {uri, name, title?, description?, mimeType?}`, `McpPromptInfo {name, description?, arguments?: McpPromptArgument[]}`.
- R2: **Resource read + prompt get — never throw.** `readResource(uri)` issues `resources/read` and returns `{ok:true, text}` (multiple contents joined with "\n") or `{ok:false, error}` — blob content becomes an honest placeholder `[blob: <mimeType>, <N> bytes decoded]`, never decoded or rendered as text. `getPrompt(name, args?)` issues `prompts/get` with an arguments map and returns `{ok:true, messages: [{role, text}]}` or `{ok:false, error}` — message content blocks render through the same honest block renderer as tool results (export `joinContentBlocks` from client.ts so both surfaces share one renderer: text → text, image → `[image: <mime>]`, resource → text or `[resource: <uri>]`). Unknown uri/prompt surfaces the server's JSON-RPC error as `{ok:false, error}`. A dead server rejects pending requests — both methods return `{ok:false, error}` rather than hanging or throwing.
- R3: **`mcp_resource` tool — fail-closed by absence.** New module `src/mcp/resourceTool.ts`: `createMcpResourceTool(clients)` returns a `ToolExecutor` named `mcp_resource` only when at least one connected client exposes resources; otherwise `undefined` (the tool is absent, not an error — C4 registry precedent). Strict schema `{action: "list" | "read", server?: string, uri?: string}`. `list` enumerates all resources across clients as `server · uri · name — description` rows. `read` requires `uri` (optional `server` disambiguator): exact unique match → `readResource`; same uri on multiple servers → is_error listing candidates; no match → is_error hinting `action:"list"`. `execute` never throws — every failure is an is_error ToolResult (tool contract).
- R4: **Prompt slash commands — cmdChat only.** New module `src/mcp/prompts.ts`: `buildPromptCommands(clients)` maps every server prompt to an `McpPromptCommand {command, server, prompt, description?, arguments, invoke}` — command name `/mcp_<sanitized-server>_<sanitized-prompt>` using the same sanitization + collision-suffix logic as executor names (export a shared `sanitizeMcpName` from client.ts; `executorNameFor` refactors to use it). `invoke(args)` is bound to the client and returns the `getPrompt` result. `parsePromptArgs(tokens, declared)` is pure: whitespace-separated `name=value` tokens; unknown name → error listing declared args; missing required → error; a prompt declaring no arguments given tokens → error. `renderPromptText(messages)` joins rendered message text with "\n\n". TUI (`src/chat/tui.tsx`): `ChatLaunchOptions.mcpPrompts?: McpPromptCommand[]` → `ChatApp`; dynamic typing hints and Tab completion (same as skills, descriptions truncated); dispatch `/mcp_...`: parse failure → error item, no turn; `invoke` failure → error item, no turn; success → rendered text sent as one user turn via `runTurn(commandLine, renderedText, true, queued)` (same pattern as skill invocation — echoed command line, queued attachments ride along). `/help` gains one static line about the `/mcp_<server>_<prompt>` pattern.
- R5: **Wiring.** `startMcpServers` (src/index.ts) returns `{clients, extraTools, notes, promptCommands}`: the `createMcpResourceTool` result is appended to `extraTools` (riding all three surfaces where MCP tools ride — cmdChat, cmdChatPrint, cmdTask); `promptCommands` is passed only to cmdChat → `launchChat` (print/task never get prompt commands — interactive-only by absence, C4/C6/C7 precedent). Connection notes carry counts: `mcp: server '<name>' connected (N tools, M resources, K prompts)`.
- R6: **Semantics pins.** Resources/prompts are fetched once at startup — no subscriptions/`listChanged` (out of scope). No new SessionEvents; no persistence changes (process state, like jobs). The plan-mode allowlist is unchanged — `mcp_resource` is not added (new tools stay excluded by default, C6 safe-direction lesson; plan mode keeps the built-in read tools only).
- R7: **Deterministic helpers.** Command naming, argument parsing, and message rendering are pure exported functions (unit-tested without a pty, like C8's `costReportLines`).

## Out of scope

- `resources/listChanged` subscriptions and prompt-argument completion beyond `name=value` tokens.
- Desktop/OS notifications or a bell for prompt invocation — existing TUI rendering is the surface.
- Adding `mcp_resource` to the plan-mode read-only allowlist (stated in R6 — safe direction).
- Prompt commands in the print/task surfaces (interactive-only, R5).
- Resource templates (`resources/templates/list`) — the list/read primitives only.
- Binary/blob rendering — placeholders only (R2).
- Per-server config toggles for resources/prompts — capability discovery is automatic.

## Expected places

- `src/mcp/client.ts`
- `src/mcp/resourceTool.ts`
- `src/mcp/prompts.ts`
- `src/chat/tui.tsx`
- `src/index.ts`
- `tests/mcp-resources-prompts.test.ts`
- `README.md`
- `.shepherd/docs/DESIGN.md`
- `.shepherd/docs/PLAN.md`

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is fully green including new tests/mcp-resources-prompts.test.ts — client discovery (resources/prompts parsed, invalid entries skipped, a server without capabilities degrades to empty lists with tools unaffected, readResource text join + blob placeholder + unknown uri error, getPrompt rendering + arguments + unknown prompt error, dead server → ok:false not throw), resource tool (undefined without resources, list rows, read unique/ambiguous/not-found, unknown action is_error, execute never throws), prompt helpers (command naming + collision suffix, parsePromptArgs valid/missing-required/unknown-name/no-argument-prompt, renderPromptText join + image placeholder), zero live API calls (fixture servers are deterministic bun child processes).
- A3: `bun run src/index.ts docs check` passes.
- A4: README documents MCP resources/prompts under chat commands (prompt slash-command pattern + mcp_resource tool); DESIGN.md and PLAN.md carry the C9 block (every docs heading keeps ≥1 non-empty content line).
- A5: Zero live API calls in new tests — fixture MCP servers only (deterministic child processes).
- A6: The resource tool rides extraTools on all three surfaces where MCP servers start (chat/print/task); prompt commands reach cmdChat only; the plan-mode allowlist is unchanged; no new config keys; no SessionEvent/persistence changes.

## Risks

- Optional-capability degradation: a server that errors on resources/list silently loses its resource surface (empty list) — tools remain intact; startup notes carry counts so the gap stays diagnosable.
- Ambiguous uri: the same uri on multiple servers requires the `server` disambiguator — the tool errors honestly rather than guessing.
- Blob honesty: binary resources render as a size/mime placeholder — the model sees existence, not content; stated, never decoded.
- Prompt command naming collisions: two servers whose sanitized names collide get suffixes (same logic as executor names) — commands stay unique and honest.