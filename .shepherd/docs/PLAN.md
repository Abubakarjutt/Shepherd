# PLAN — Docs-driven development enforcement

## Phases

1. **Docset model + validation** — docset.ts (kinds, headings, paths,
   normalization) and validate.ts (fence-aware heading parse, section content
   checks, checkDocSet missing/unreadable/malformed).
2. **Enforcement seam** — enforce.ts createDocsGate (ToolPolicy over file
   writes), wired into ChatSession, subagent delegates, and runAgentTurn's
   toolPolicy option (after hooks, before the permission gate).
3. **Verification stage** — gates/stages/docs.ts docs-conformance plus pipeline
   wiring (mandated; disabled contributes skip evidence) and the config docs
   section validation.
4. **Surfaces** — `shepherd docs init|check` CLI, task-runner goal-prompt
   mandate, chat system-prompt rules, specIdForGoal slug.
5. **Dogfood + land** — this docset and the change spec committed first
   (bootstrap PR), then the feature PR reviewed against the spec loaded from
   the base ref.
6. **C1 mid-turn control** — providers (`onThinking` seam, `thinking_delta`
   drain) → loop (`interrupted` / `takeSteering` seams, `appendSteering`,
   synthetic tool_results, "interrupted" status) → session (control state,
   flag reset per send) → TUI (busy input, thinking render, queue indicator,
   caret height math, auto-continue).
7. **C2 todo visibility** — TUI panel only: pure helpers (`TODO_MARKERS`,
   width-aware truncation, `todoPanelRows` / `todoPanelHeader` /
   `todoPanelLines`), memoized `getTodos()` read, caret height math, styled
   render between the activity area and the bottom rail.
8. **C3 multimodal attachments** — src/chat/images.ts loader (path resolution
   against cwd, 5 MiB cap, case-insensitive extension → media_type map, base64
   encoding, `AttachmentError`, `validateImageBlocks`, `IMAGE_TOKEN_ESTIMATE`)
   → `Session.send()` fourth-parameter seam (fail-closed validation before the
   history push, images-ahead-of-text content) → `estimateTokens` fixed-
   constant image accounting (payload-size independent, exact K × constant
   delta) → TUI (`/attach`, `📎` indicator line + caret math, snapshot-consume
   per send, `/clear` + `/resume` clearing). Persistence round-trips verbatim
   with no changes; the OpenAI boundary rejects image blocks (existing pin).
9. **C4 background jobs** — src/chat/jobs.ts registry (detached `sh -c` spawn,
   sequential ids, tail-keeping 16k output buffer + truncated flag, exit
   watcher, SIGTERM→SIGKILL escalation kill, bounded idempotent dispose,
   oldest-first retention prune past 32, 8-concurrent cap, honest errors that
   never throw) → tools/index.ts (`run_command.run_in_background` optional
   property + launch branch where `timeout_ms` does not apply; `jobs`
   list/output/kill tool; both surfaces only when the registry is wired —
   otherwise strict schema validation fails closed) → session.ts
   (`ChatSessionOptions.jobs` optional, exported `CHAT_SANDBOX`) → tui.tsx
   (`ChatLaunchOptions.jobs`) → index.ts (`cmdChat` builds one registry per
   chat process, `await jobs.dispose()` before MCP teardown). Jobs are process
   state: interrupts leave them running; one shared registry is visible across
   sessions.
10. **C5 hooks matcher + Stop event** — config validation (matcher accepted
    only on preToolUse/postToolUse entries, `hooks.stop` array with
    `{command, timeoutMs}` entries, fail-closed ConfigError on matcher
    elsewhere or non-string) → src/hooks/tools.ts (`matcherMatches` exact
    alternation, entry filtering in runPreToolHooks/runPostToolHooks) →
    src/hooks/stop.ts (`runStopHooks` stdin protocol, exit-code classification,
    first-reason-wins block aggregation) → src/loop/step.ts (`settleCompleted`
    at both completed points, `MAX_STOP_CONTINUATIONS` cap, feedback-append
    continuation, generalized `emitHookEvents`) → session/tui/taskRunner/index
    wiring (`stopHooks` option plumbed to every chat-built session; subagents,
    fix loop, and the task tool do not forward it).
11. **C6 plan mode** — src/permissions/policy.ts + src/types.ts (`PermissionMode`
    four states; cycle default → edits → plan → bypass; `modeAutoApproves`
    returns false for plan — capability restriction, not approval relaxation) →
    src/chat/planMode.ts (`PLAN_MODE_READ_ONLY_TOOLS` allowlist,
    `filterPlanModeTools` order-preserving filter, `createExitPlanModeTool` —
    strict `{plan: string}` schema, empty plan is_error, approval seam
    ApprovalRequest `{tool: "exit_plan_mode", resource: plan}`, reject →
    revise-and-retry is_error, approve → onApproved + "Plan approved") →
    src/chat/prompt.ts (`PLAN_MODE_NOTE`) → src/loop/step.ts (`plan-approved`
    TurnStatus + `planApproved` seam, checked after interrupt and before the
    steering drain) → src/chat/session.ts (constructor-body `exitPlanTool`
    wiring — only when the approval seam exists and no custom tool already
    takes the name; `onPlanApproved` flips currentMode to default; send()
    samples plan mode per send — restricted toolset + note system +
    planApproved seam — consumes the `plan-approved` settle, appends framed
    plan feedback, and re-issues ONE full-toolset turn with the same guards) →
    src/chat/tui.tsx (four-mode cycle, `/mode plan`, magenta rail badge,
    plan-approval prompt with approve/reject-only keys — no "always" — 2000-char
    plan render, mode-exit + system item on approval) → src/chat/taskRunner.ts
    (`TaskStatus` += `plan-approved` — unreachable-at-runtime passthrough,
    fail-closed needs-human mapping).
12. **C7 checkpoints + rewind** — src/chat/checkpoints.ts (`CheckpointEntry`,
    MAX_CHECKPOINTS = 20, `CheckpointStore` — capture with structuredClone deep
    copy + oldest-first pruning, newest-first `list`, deterministic preview
    (80-char truncation / "(attachment)" / "(empty conversation)", never
    throws), `rehydrate` under the same cap) → src/chat/persistence.ts
    (`session.checkpoint` + `session.rewind` SessionEvent variants, single-pass
    replay — checkpoint snapshots the current replayed messages, rewind
    restores a deep copy (unknown id throws fail-closed), reset clears both,
    LoadedSession carries the reconstructed checkpoints) → src/chat/session.ts
    (`checkpoints` option — only cmdChat wires it; capture after attachment
    validation and before the user message push (an AttachmentError send
    captures nothing), best-effort marker writes with loud console.error;
    `rewindToCheckpoint` — in-place fresh deep copy with the checkpoint
    retained, measured baseline reset, todo cleared, persistFrom tracked;
    `checkpoints()` listing; reset clears the store) → src/chat/tui.tsx
    (`/checkpoints` newest-first numbered rows, `/rewind <n>` fresh-listing-at-
    selection + system marker item, idle-only dispatch, help text + hints) →
    src/index.ts (loadResume carries checkpoints, cmdChat → launchChat
    `checkpoints: true` — print mode and the task runner never enable).
13. **C8 cost tracking** — src/chat/cost.ts (`UsageLedger` — keyed by the
    provider's CURRENT model string so a /model hot-swap starts a separate
    entry, `note` clamps missing/negative/non-finite counts to 0 (never
    throws), `entries()` copies in first-seen order; `estimateModelCost` —
    priced components only, cache tokens excluded + flagged when no cache
    price is configured, unpriced model → `estimate: null`; `formatTokenCount`
    / `formatCost` / `costReportLines` pure never-throws formatters) →
    src/types.ts + src/config/index.ts (`ModelPricing`, closed `pricing:`
    record — `inputPerMTok`/`outputPerMTok` required, cache fields optional,
    finite ≥ 0 with 0 = free/local legal, unknown fields → ConfigError,
    commented template example) → src/chat/session.ts (`pricing` option,
    `recordUsage` feeds the ledger every step, `costUsage()` pairs tokens with
    estimates, `reset()` PRESERVES the ledger — billing is fact) →
    src/chat/tui.tsx (`/cost` system item, hint + help entries) → src/index.ts
    (cmdChat → launchChat wires `pricing` — print mode and the task runner
    never wire it, so their sessions report tokens only).
14. **C9 MCP resources + prompts** — src/mcp/client.ts (capability-gated
    discovery: `advertisedCapabilities` reads the initialize capabilities and
    probes resources/list + prompts/list ONLY when advertised, any failure
    degrades to an empty list, invalid entries skipped, defensive-copy
    accessors; `readResource`/`getPrompt` never throw — text joins, blob
    placeholders from decoded byte counts, `{ok:false}` on malformed/dead
    servers; exported `sanitizeMcpName` + `joinContentBlocks` shared across
    both surfaces) → src/mcp/resourceTool.ts (`mcp_resource` — fail-closed by
    absence, strict {action, server, uri} schema, list rows, unique/
    ambiguous-refuse/not-found reads, execute never throws) →
    src/mcp/prompts.ts (`buildPromptCommands` — `/mcp_<server>_<prompt>`
    naming with collision suffixes + bound invoke; pure `parsePromptArgs` /
    `renderPromptText`) → src/chat/tui.tsx (`mcpPrompts` launch option,
    dispatch between /attach and the generic slash fallback, hints + Tab
    completion, help line) → src/index.ts (startMcpServers returns
    promptCommands and pushes the resource tool into extraTools for all three
    surfaces, connected note reports the counts, cmdChat wires `mcpPrompts` —
    print/task never do). No new config keys, no SessionEvent/persistence
    changes.
15. **C10 @-mentions** — src/chat/mentions.ts (`MentionError`, strict
    `parseMentions`/`lastAtToken`/`replaceTrailingToken`, never-throwing
    `resolveMention` via the exported `resolveWorkspacePath` — regular files
    only, 1 MB cap, NUL byte → binary rejection, `relPath` against
    `realpath(cwd)`; `expandMentions` — byte-identical without mentions,
    `[file:]` framing in first-occurrence order, dedup by resolved path,
    first-violation throw; `listMentionCandidates` — git ls-files enumeration
    with a bounded sorted walk fallback) → src/chat/session.ts (`send()`
    expands after `validateImageBlocks`, before checkpoint capture and history
    push — `MentionError` leaves history, checkpoints, and the provider
    untouched) → src/chat/taskRunner.ts (`mention-error` status routes
    needs-human naming the token) → src/index.ts (cmdChatPrint catches
    `MentionError` → log + EXIT_CONFIG_ERROR) → src/chat/tui.tsx (idle-only
    mention hints, episode-cached candidate list cleared at turn start, lone-Tab
    completion keeping the `@`, caret counts hint rows, one `/help` line) →
    tests/at-mentions.test.ts (syntax/resolve/expand pins, git + walk fixtures,
    fail-closed session seam with untouched history/checkpoints, task-runner
    routing — MockProvider + tmpdir fixtures only) → README.md +
    .shepherd/docs/DESIGN.md + .shepherd/docs/PLAN.md (C10 blocks). No new
    config keys, no SessionEvent/persistence changes, plan-mode allowlist
    unchanged.
16. **C11 notifications** — src/chat/notify.ts (`NotifyEvent` union —
    approval-needed {tool, resource} / turn-complete {status} / job-complete
    {id, command, status, exitCode}; `createNotifier(section, host)` returns
    undefined when the section is absent or carries neither effect — inactive
    by absence; bell writes `\x07` through an injectable write seam, command
    spawns detached `sh -c` (own process group) with hooks-shaped JSON
    `{...event, cwd}` on stdin — event key at top level, stdout/stderr ignored,
    exit codes never interpreted or awaited; injectable log seam; never throws)
    → src/config/index.ts + src/types.ts (`notifications: { bell?: boolean;
    command?: string }` closed record NOTIFICATION_KEYS — bell boolean, command
    non-empty after trim, unknown → ConfigError, missing → undefined, empty
    section valid-but-inactive; config template unchanged) →
    src/chat/session.ts (`ChatSessionOptions.notify`; approval wrap fires
    approval-needed BEFORE the prompt — the wrapped seam is forwarded to
    subagent task tools as-is; `send()` fires turn-complete for every status
    except "interrupted"; defensive notifySafe wraps) → src/chat/jobs.ts
    (`onJobFinished` fires ONCE after the finishedAt stamp + prune — completed
    and killed converge; defensive) → src/index.ts + src/chat/tui.tsx (cmdChat
    builds the notifier from config, `ChatLaunchOptions.notify` forwards to
    every session fresh AND resumed, registry onJobFinished adapts the
    snapshot; print/task never wire — inactive by absence; no new TUI surface)
    → tests/notifications.test.ts (config validation, notifier units with real
    `cat >` spawns, session seams, job callbacks, task-runner smoke —
    MockProvider + tmpdir fixtures only, zero live API calls) → README.md +
    .shepherd/docs/DESIGN.md + .shepherd/docs/PLAN.md (C11 blocks). No
    SessionEvent/persistence changes, plan-mode allowlist unchanged, no new
    tool schemas.
17. **D1 custom slash commands** — src/chat/commands.ts (`CustomCommand`
    {name, description, template, path, source}; `loadCustomCommands(cwd,
    homeDir)` three sources — claude-user < ~/.claude/commands, claude-project
    <cwd>/.claude/commands, workspace <cwd>/.shepherd/commands (.md|.markdown),
    precedence workspace > project > user, name frontmatter override via the
    skills.ts exports, sanitization, skip-not-throw, sorted by name;
    `renderCustomCommand` $ARGUMENTS/$1-$9 one-pass substitution + framed-request
    append when no placeholder + empty placeholder-only render;
    `resolveSlashInvocation` command-over-skill resolver carrying the /name args
    regex) → src/chat/skills.ts (export-only: parseFrontmatter + descriptionOf —
    no behavior change) → src/chat/tui.tsx (launchChat loads commands beside
    skills with the real home, optional `customCommands` prop, dispatch branch
    replaces the inline skill regex with the resolver — empty render errors
    BEFORE the queue is consumed, snapshot-consumed exactly once, hints + Tab
    completion passes between built-ins and skills, /help line) →
    tests/commands.test.ts (discovery/precedence/sanitization/skips, rendering
    substitution/append/empty, resolver shadowing/args/null — tmpdir fixtures,
    fresh isolated homeDir per writing test, zero live API calls) → README.md +
    .shepherd/docs/DESIGN.md + .shepherd/docs/PLAN.md (D1 blocks). No new config
    keys, no SessionEvent/persistence changes, plan-mode allowlist unchanged, no
    tool schemas — print/task/subagents never load commands.
18. **D2 lsp diagnostics** — src/lsp/client.ts (`LspClient` NDJSON JSON-RPC
    stdio client: initialize → initialized handshake, didOpen v1 / didChange
    version bumps, `requestDiagnostics` never throws — timeout/death/
    malformed/superseded/stopped/not-running are honest results;
    `normalizeDiagnostics` filters malformed entries; `stop()` idempotent
    never-throws, stdin no-op listener never detached) → src/lsp/registry.ts
    (`LspRegistry` extension routing — first match in config order,
    case-insensitive, languageId defaults to extension minus dot; lazy start;
    cached single-flight start failure; routing checked BEFORE the read;
    bounded idempotent `dispose()`) → src/config/index.ts + src/types.ts
    (`lspServers` closed record LSP_SERVER_KEYS — name regex, command
    required, extensions REQUIRED non-empty dot-prefixed, args/env/languageId/
    timeoutMs/enabled optional, unknown → ConfigError; enabled:false parsed but
    never routed) → src/tools/index.ts (`lsp_diagnostics` tool — strict
    `{paths}` schema ≤20, defensive execute, confinement FIRST before any
    server starts, 1-based `path:line:col [severity] source: message` lines,
    100-per-file + 20-path truncation notes, `no diagnostics` only on an actual
    empty push) → src/index.ts (startLspRegistry builder; chat/print/task build
    it beside MCP, extraTools ternary, dispose on every exit path including
    MentionError) → src/loop/step.ts (toolResource: comma-joined string paths —
    raw-input defensive filter; default-allowed, plan-mode allowlist unchanged)
    → tests/lsp.test.ts (fixture stdio servers in a tmpdir workspace —
    handshake/cwd/rootUri, happy path + 0-based→1-based + severity names +
    source omission, silent timeout, death, malformed, didChange bump,
    concurrent supersede, routing first-match/case-insensitive/unknown/
    missing-file, lazy start, cached failure, enabled:false, dispose kills
    children, strict schema, both truncation notes, confinement — zero live
    language servers, zero live API calls) → tests/config.test.ts (lspServers
    parse + fail-closed rejects) → README.md + .shepherd/docs/DESIGN.md +
    .shepherd/docs/PLAN.md (D2 blocks). Internal task tool and eval loops never
    wire a registry — the tool is absent there by construction.
19. **D3 seatbelt sandbox** — src/types.ts (`SandboxMode` gains `"seatbelt"` +
    doc-comment line) → src/gates/seatbelt.ts (NEW — pure deterministic
    `seatbeltProfile(root, network)` in the exact last-match-wins rule order:
    version 1, allow default, deny network* iff none, write-confinement deny
    over realpath'd root + /tmp + /private/tmp + /private/var/folders +
    /var/folders, /dev/null+/dev/tty allow LAST; `seatbeltArgv` →
    `["sandbox-exec", "-p", profile, "sh", "-c", command]`;
    `seatbeltAvailable()` = platform === darwin) → src/gates/runner.ts
    (seatbelt branch after local/before docker: honest platform-guard error on
    non-macOS — docker-missing precedent, never throws; realpathSync cwd for
    the profile root with try/catch fallback; detached spawnTracked mirroring
    local mode so timeout kills the whole tree through sandbox-exec) →
    src/config/index.ts (mode validation accepts seatbelt, message names all
    three modes, built-entry passthrough, template comment names all three;
    SANDBOX_KEYS + defaults unchanged) → src/index.ts (`--sandbox seatbelt`:
    type, help, validation message) → src/chat/jobs.ts + src/gates/stages/
    runtime.ts (guard messages name both non-local modes — `sandbox.mode`
    substring kept) → tests/seatbelt.test.ts (pure platform-independent
    profile tests pinning rule order + determinism + argv shape; macOS-gated
    execution tests with fresh tmpdir fixtures per writing test — echo/
    workspace-write/$HOME-write-denied//tmp-write//dev/null, bun -e loopback
    probe EPERM under none vs ECONNREFUSED under allow, exit-code propagation,
    stdin passthrough, timeout tree-kill, stderr capture; Linux-gated honest-
    error test; zero live API calls) → tests/config.test.ts (seatbelt mode
    accepted) → README.md + .shepherd/docs/DESIGN.md + .shepherd/docs/PLAN.md
    (D3 blocks). Defaults unchanged — gate stays docker, task-runner stays
    local, chat jobs stay local; seatbelt is always explicit opt-in.
20. **D4 plugin system** — src/types.ts (`PluginSpec = { path: string; enabled?:
    boolean }` + doc comment — user-trusted, in-process full privileges;
    `ShepherdConfig.plugins?: Record<string, PluginSpec>`) → src/plugins/index.ts
    (NEW — `PluginTool` + `PluginDescriptor` types; `loadPlugins(config, cwd)`
    fail-soft loader: iterate config.plugins in order, `enabled: false` → note +
    skip, resolve path + dynamic import + strict descriptor/tool validation
    (closed keys, `[a-zA-Z0-9_-]{1,64}` name) + wrap tools + loaded note, ANY
    failure → failed-to-load note naming the plugin, never throws;
    `wrapPluginTool` → ToolExecutor with eager validateToolInput (is_error
    WITHOUT calling execute) + try/catch attributed execute, input_schema defaults
    `{ type: "object" }`) → src/config/index.ts (`"plugins"` joins TOP_LEVEL_KEYS,
    PLUGIN_SPEC_KEYS closed, name pattern + required non-empty path + optional
    enabled boolean, template comment) → src/index.ts (all three surfaces call
    loadPlugins beside startLspRegistry; extraTools append AFTER MCP + LSP for
    workspace > MCP > LSP > plugins precedence; chat joins plugin notes into
    mcpNotes, print/task never display notes) → tests/plugins.test.ts (fresh tmpdir
    fixtures per writing test — valid load + wrapped execute returns the plugin's
    content, disabled note, missing module, invalid descriptor, invalid tool name
    failing the whole plugin, eager validation short-circuit, thrown execute
    attributed, async execute, inputSchema default, multiple-plugin order,
    no-plugins absent; zero live API calls) → tests/config.test.ts (plugins parse
    + fail-closed rejects) → README.md + .shepherd/docs/DESIGN.md +
    .shepherd/docs/PLAN.md (D4 blocks). Defaults unchanged — no `plugins:` key =
    zero behavior change; the fix loop, eval loops, and the internal task tool never
    wire plugins (absent by construction, the D2 precedent).
21. **D5 session fork** — src/chat/persistence.ts (`SessionLogEvent` gains
    `{ type: "session.fork"; parentId; messages; at }`; replay REPLACES the
    history with the carried messages — the session.compact mechanism — so the
    fork's log is self-contained; fail-closed on a corrupt marker (parentId a
    non-empty string, messages an array); checkpoints NOT carried — the fork's
    store starts at the fork point; header doc comment) → src/chat/tui.tsx
    (`/fork` handler beside the `/resume` block in the idle-gated dispatch:
    argument → honest note, empty history → `nothing to fork yet` + no session,
    else `crypto.randomUUID()` + `structuredClone(session.messages)` +
    `makeSession({ sessionId: forkId, messages })` through the existing
    `resumeFrom` seam; when `persisted` → `appendSessionEvent` session.fork
    marker in try/catch (write failure → honest in-memory-only note, the switch
    still proceeds); `setSession(next)` + `setAttachments([])`;
    `appendSessionEvent` joins the persistence import; BUILTIN_HINTS +
    HELP_TEXT gain `/fork`; header doc comment D5 paragraph) →
    tests/persistence.test.ts (fork marker replaces history, post-fork
    checkpoint snapshots post-fork history, corrupt markers fail loudly) →
    tests/session-fork.test.ts (NEW — MockProvider + fresh tmpdir per persist
    scenario: fork built exactly as the TUI handler does, loadSession returns
    fork-time history + own start meta, parent log unchanged, fork send()
    independent, checkpoint store starts empty + first capture IS the fork
    point + rewind restores fork-time history, post-fork log round-trip,
    saving-off in-memory-only; zero live API calls) → README.md +
    .shepherd/docs/DESIGN.md + .shepherd/docs/PLAN.md (D5 blocks). No new
    config keys — `/fork` is a command, not configuration; print mode, the
    task runner, and subagents never fork (absent by construction, the C4/C7
    precedent); src/chat/session.ts, src/index.ts, and src/config/index.ts
    UNCHANGED (the fork rides the existing resumeFrom + makeSession seams).
22. **D6 provider OAuth** — src/types.ts (`ProviderEntryConfig.kind` gains
    `"oauth"`; `apiKeyEnv` ignored for it; `model`/`contextWindow` identical to
    `kind: "anthropic"`; header doc comment) → src/providers/oauth.ts (NEW —
    `OAuthTokenStore { get, set, remove }` over `OAuthToken { accessToken,
    refreshToken, expiresAt, scopes }`; `KeychainTokenStore` via the `security`
    CLI execFileSync arg-array seam; `EncryptedFileTokenStore` — AES-256-GCM,
    workspace-path-derived key, `.shepherd/oauth-tokens.json`; `createTokenStore`
    platform switch; `startOAuthFlow` — random-port callback server + PKCE S256
    + state validation + token exchange + loud timeout; `OAuthProvider` wrapping
    `AnthropicProvider` with transparent refresh 5 minutes before expiry; typed
    `ProviderError` kind `"authentication"` on every unavailable path) →
    src/providers/index.ts (`kind: "oauth"` branch in `resolveProviderEntry` —
    baseUrl validated as a URL, `apiKeyEnv` ignored, synchronous construction;
    unknown-kind message names all three kinds) → src/auth/login.ts (NEW —
    `cmdAuthLogin` runs the flow for every `kind: "oauth"` provider;
    `cmdAuthStatus` prints expiry + scopes, never the token; `cmdAuthLogout`
    removes stored tokens; all failures throw — the CLI wrapper exits 3) →
    src/index.ts (COMMANDS/RUNNERS/HELP registration for `shepherd auth` only —
    the wire-protocol paths stay unchanged) → src/config/index.ts (kind
    validation accepts `"oauth"`) → tests/oauth.test.ts +
    tests/auth-login.test.ts (NEW — mock token stores, mock callback server +
    exchange seam, fresh tmpdir per scenario; zero live API calls) → README.md +
    .shepherd/docs/DESIGN.md + .shepherd/docs/PLAN.md (D6 blocks). No new config
    keys beyond `kind: "oauth"`; OAuth is Anthropic-specific — OpenAI-compatible
    servers keep Bearer auth via `apiKeyEnv`; print mode, the task runner, and
    subagents fail loudly when OAuth is required (absent by construction);
    src/providers/openai.ts and src/chat/session.ts UNCHANGED (OAuth rides the
    existing AnthropicProvider wire protocol).
23. **D7 TUI color themes** — src/types.ts (`theme?: "default" | "colorblind"`
    on `ShepherdConfig` — closed set, doc comment; display-only) →
    src/chat/theme.ts (NEW — `ThemeRole`/`ThemePalette`/`ThemeName` (derived from
    `ShepherdConfig["theme"]` — one source of truth); `THEME_NAMES`/`DEFAULT_THEME`;
    `PALETTES` — `default` = exactly the pre-D7 hardcoded colors, `colorblind`
    swaps success→blue + error→redBright; `MONOCHROME`; `resolveTheme(name, env)`
    with NO_COLOR precedence (any non-empty value wins, `NO_COLOR=""` does not)
    and a loud throw on unknown names; pure `handleThemeCommand(arg, current)` →
    `ThemeCommandResult` status/switch/invalid) → src/config/index.ts (`theme` in
    `TOP_LEVEL_KEYS`; validation accepts only the two names, else `ConfigError`;
    omission materializes no value) → src/chat/tui.tsx (`ChatLaunchOptions.theme?`
    + `ChatAppProps.theme?`; session-local `themeName` state seeded from config;
    `resolveTheme(themeName, process.env)` per render; EVERY semantic color site
    becomes a palette lookup; `meterColor` returns semantic roles; `/theme`
    dispatch beside `/mode` + BUILTIN_HINTS + HELP_TEXT) → src/index.ts (cmdChat
    passes `theme: config.theme` into `launchChat` — the only edit there) →
    tests/theme.test.ts (NEW — pure helpers only: palette equality, NO_COLOR
    precedence, all three /theme branches, config validation incl. unknown-key
    rejection; no rendering, no live API calls) → README.md +
    .shepherd/docs/DESIGN.md + .shepherd/docs/PLAN.md (D7 blocks). Display-only —
    sessions, the Provider seam, print mode, and the task runner never see a color
    choice; `/theme` switching is session-local (the `theme:` key persists);
    NO_COLOR overrides every theme.

### Later bundles and the audit of 2026-12-24

- Landed through their own change specs: turn-end-events, turn-self-heal, openai-cached-tokens,
  approval-categories, chat-auto-continue, docs-audit-fixes, gate-trust and open-items.

## Test Plan

- tests/docs.test.ts — pure model (kinds, headings, normalization), fence-aware
  heading parsing, section validation including the lines.length sentinel
  regression, checkDocSet I/O (missing/malformed/unreadable), the gate policy
  (block/allow/unblock, docs-dir never blocked, non-write tools unjudged), and
  the docs-conformance stage over real git fixtures.
- tests/config.test.ts — docs section defaults, normalization, and every
  validation error (non-boolean enabled, unsafe dir, empty require, unknown
  kind, non-array, unknown keys).
- tests/step.test.ts — the toolPolicy seam over the real runAgentTurn: source
  write blocked while incomplete, docs-dir write allowed, non-write tools
  unjudged, write unblocked after scaffolding.
- tests/cli.test.ts — docs init (idempotent, never overwrites), docs check
  (pass/fail exit codes, malformed detection, enabled:false skip, usage).
- tests/pipeline.test.ts — docs disabled contributes skip evidence and never a
  configured gate.
- tests/taskRunner.test.ts + tests/specs.test.ts — goal-prompt mandate phrases
  (present by default, absent when disabled) and the spec-id slug rules.
- tests/providers.test.ts + tests/openai-provider.test.ts — `thinking_delta`
  reaches `onThinking` alongside `text_delta`; the drain fires with only
  `onThinking` set; iterator-less streams skip safely; the OpenAI path never
  calls the seam (plain and streaming).
- tests/step.test.ts — interrupt at the iteration top (provider never called),
  interrupt between tool blocks (in-flight tool runs, the rest get synthetic
  results, history valid), steering drains as ONE user message at the next
  boundary, interrupt wins over steering (drain never runs), `onThinking`
  forwarding and its absence without the seam.
- tests/chat.test.ts — `requestInterrupt` mid-turn settles "interrupted", the
  flag resets at `send()` start, the queue survives an interrupt and drains,
  `queueSteering` injection, `onThinking` passthrough, thinking never persisted.
- tests/tui-midturn.test.ts — `tailLines` cap, `busyBlockLines` wrap math
  (inner width cols - 2), `caretPosition` `aboveCount` (the caret tracks the
  input line while busy; the default preserves the idle geometry).
- tests/tui-todo.test.ts — status markers, header done counter + width-aware
  truncation, the one-line row guarantee across pathological widths,
  emoji/wide-char visual-width truncation, whitespace flattening, structural
  panel height.
- tests/images.test.ts — loader fixtures (relative/absolute paths, every
  supported extension case-insensitively, missing/directory/oversized/empty/
  no-extension rejections with honest errors), formatBytes bands, the
  validator's malformed-shape table with `attachments[i]` index reporting, and
  the never-throws contract.
- tests/chat-images.test.ts — the send() seam: images ahead of the text in
  queue order, the provider receives blocks intact, no/empty attachments keep
  the plain-string content, malformed blocks fail closed (history untouched,
  provider never called, first violation reported), and the JSONL
  round-trip carries image blocks verbatim into the next turn.
- tests/compaction.test.ts (C3 section) — payload-size independence, the exact
  K × IMAGE_TOKEN_ESTIMATE delta, the JSON fast path preserved for image-free
  messages, no threshold spike at max attachment size, and image survival
  through the clearing pass, clip/remove, text-only, merge, verbatim tail, and
  replacement building.
- tests/tui-attach.test.ts — evaluateAttach outcomes (feedback + block on
  success, honest error + null on every rejection), the one-line indicator
  guarantee across pathological widths with ellipsis, and structural height
  (0 empty / 1 otherwise).
- The OpenAI image-rejection pin already exists in tests/openai-provider.test
  .ts ("throws loudly on unsupported history block types") — no new test.
- tests/jobs.test.ts — registry lifecycle: incrementing ids, merged
  stdout+stderr, non-zero exit as data, tail-keeping buffer + truncated flag,
  kill + finishedAt stamp, SIGTERM→SIGKILL escalation (a trap-ignoring loop),
  honest errors for unknown ids / empty command / finished-kill / the
  8-job cap, bounded idempotent dispose, oldest-first retention prune past 32,
  and the docker-sandbox refusal.
- tests/chat-jobs.test.ts — the wiring seams: the jobs tool + run_in_background
  property present when wired, absent + strictly rejected when unwired (schema
  level and loop-level tool errors), mock-turn launch returning the job id
  immediately, timeout_ms ignored for background launches, jobs-tool validation
  (action / task_id / unknown job), list + kill formatting, two sessions
  sharing one registry, mid-turn interrupt leaving jobs running, and kill
  through the tool loop.
- tests/hooks-matcher.test.ts — config validation (matcher + timeoutMs
  co-existence on tool hooks, matcher rejected on preGate/stop entries,
  non-string matcher rejected, empty matcher normalizes to undefined),
  matcherMatches semantics (undefined/empty/`*` match all, exact
  alternation, case sensitivity, no regex interpretation), and the loop
  integration over real sh -c hooks: non-matching entries skipped (marker file
  proves non-execution), zero matches a no-op, matching deny blocks the tool
  call and emits the hook event.
- tests/hooks-stop.test.ts — the stdin protocol (hook_event_name, session_id
  presence/absence, stop_hook_active), the exit-code matrix over real hooks
  (0 allow, 0 JSON block, malformed JSON allow, 2 block w/ stderr, 49 block
  w/ default reason, unexpected exit as non-blocking error), timeout
  classification, multi-hook aggregation (first reason wins, error+block mix),
  the loop integration (block → feedback appended → continuation with
  stop_hook_active: true → allow; cap reached after 3 with honest reason;
  never fires on refused/interrupted/provider-error/max_tokens-without-
  truncation statuses except the text-only truncation), and the wiring seams
  (ChatSession fires, empty array unset, task runner forwards, subagent
  delegates never fire).
- tests/plan-mode.test.ts — filterPlanModeTools keeps the allowlist and drops
  write/execution tools (fail-closed by absence), the approve flow (plan-mode
  phase 1 toolset has exit_plan_mode + read tools but not write_file/
  run_command/task, phase 2 has the full toolset without exit_plan_mode, the
  PLAN_MODE_NOTE rides only the plan-mode system prompt, the approval request
  shape, the framed plan feedback into history, and the execution turn's
  results), the reject flow (mode stays plan, is_error revise message),
  empty-plan fail-closed (seam never called), no-seam fail-closed (both
  exit_plan_mode and write_file unknown-tool is_error), per-send sampling
  (mode change between sends restores the full toolset), and the loop seam
  ordering (interrupt beats plan-approved; planApproved settles before any
  provider step). tests/permissions.test.ts additions — plan auto-approves
  nothing, the four-state cycle, plan never downgrades ask rules, hard rails
  include plan.
- tests/checkpoints.test.ts — capture timing (the checkpoint precedes the user
  message; an AttachmentError send captures nothing), deep-copy isolation
  (mutating live history does not touch snapshots), cap/prune at 20 (oldest
  pruned, newest leads, clear), preview cases (empty, 81-char truncation with
  ellipsis, "(attachment)", "(non-text state)"), rewind restores +
  reversibility (rewinding twice to the same checkpoint, forward to a later
  one), unknown-id fail-closed (session method AND log replay), reset clears,
  persist=false in-memory only (no log events), the log round-trip
  reconstructs checkpoints + rewind via loadSession (including the
  compaction-interaction rewind), resume rehydration respects the cap with
  tamper isolation, and non-enabled sessions never capture (their logs carry
  no checkpoint/rewind events). MockProvider only; isolated homeDir.
- tests/cost.test.ts — ledger accumulation (multiple steps per model,
  per-model keying across a /model hot-swap via setProvider, first-seen
  order, malformed-usage clamping — missing/negative/NaN/Infinity fields → 0,
  entries() copy isolation), estimate math (priced components exact, cache
  tokens excluded + flagged without a cache price and counted with one, zero
  cache never flags, free 0 pricing legal), formatting helpers (999 / 1.2k /
  3.4M token counts with the 999999→1000k boundary; ≥$1 2-decimals vs <$1
  up-to-4-decimals with trailing-zero stripping; invalid → "0"/"$0.00"),
  costReportLines shapes (empty ledger message, priced row + totals, unpriced
  "not priced" + pricing-status note, explicit cache-exclusion note, mixed
  rows summing priced estimates only), config pricing validation (valid parse
  — required + optional cache fields + zero = free, fail-closed ConfigError —
  unknown field, non-number, negative, non-finite, missing required, section
  or entry not a mapping; template comment; YAML round-trip through loadConfig),
  and session wiring (MockProvider usage grows the ledger across sends,
  costUsage() structure + estimate + cacheExcluded flag, reset() PRESERVES the
  ledger, pricing option reaches the session, tokens-only shape when pricing
  is unset). MockProvider only; zero live API calls; no loadSkills surface,
  so no isolated homeDir needed.
- tests/mcp-resources-prompts.test.ts — three deterministic fixture MCP
  servers (bun child processes, NDJSON over stdio — zero live API calls):
  discovery parsing on the full fixture (invalid entries skipped, defensive
  copies), an advertised-but-degraded fixture (resources/list JSON-RPC error +
  prompts/list malformed → empty lists, tools intact, resource tool absent), a
  tools-only fixture (capability gating — unadvertised surfaces never probed,
  so the server's silence on optional calls cannot wedge start()), readResource
  (text join, blob placeholder with the decoded byte count, unknown/malformed →
  ok:false), getPrompt (argument echo, role defaults, mixed-block rendering,
  unknown prompt), dead-server ok:false on both methods, the mcp_resource tool
  (undefined without resources, strict schema shape, exact list rows,
  unique/blob/missing-uri/not-found/bad-action reads, ambiguous uri across two
  clients + server routing + wrong-server refusal), buildPromptCommands
  (naming/sanitization, collision suffixes, uniqueness, bound invoke, dead
  server, cross-server collisions), pure parsePromptArgs cases (valid, value
  containing `=`, missing required, unknown name, no-equals, empty name,
  no-argument prompt, optional omission), renderPromptText joins. Fixture
  clients stopped in finally; isolated tmpdir removed in afterAll.

## Completion Criteria

- `bun run typecheck` clean and `bun run test` fully green (no regressions).
- `shepherd docs check` passes on this repo's own docset (dogfood).
- This feature's PR passes the shepherd-gate check with verdict pass — the gate
  judging the docs-driven feature itself, from the base ref.
- The C1 PR passes the shepherd-gate check with verdict pass against spec
  mid-turn-control loaded from the base ref (acceptance checks A1–A4).
- The C2 PR passes the shepherd-gate check with verdict pass against spec
  todo-visibility loaded from the base ref (acceptance checks A1–A4).
- The C3 PR passes the shepherd-gate check with verdict pass against spec
  multimodal loaded from the base ref (acceptance checks A1–A5: full
  `bun run test` + typecheck green, mock providers only, zero live API calls).
- The C4 PR passes the shepherd-gate check with verdict pass against spec
  background-tasks loaded from the base ref (acceptance checks A1–A6: full
  `bun run test` + typecheck green, mock providers only, zero live API calls).
- The C5 PR passes the shepherd-gate check with verdict pass against spec
  hooks-matcher-stop loaded from the base ref (acceptance checks A1–A6: full
  `bun run test` + typecheck green, mock providers only, zero live API calls,
  existing hook suites unchanged).
- The C6 PR passes the shepherd-gate check with verdict pass against spec
  plan-mode loaded from the base ref (acceptance checks A1–A8: full
  `bun run test` + typecheck green, mock providers only, zero live API calls).
- The C7 PR passes the shepherd-gate check with verdict pass against spec
  checkpoints loaded from the base ref (acceptance checks A1–A6: full
  `bun run test` + typecheck green, mock providers only, zero live API calls).
- The C8 PR passes the shepherd-gate check with verdict pass against spec
  cost-tracking loaded from the base ref (acceptance checks A1–A6: full
  `bun run test` + typecheck green, mock providers only, zero live API calls,
  docs carry the C8 blocks).
- The C9 PR passes the shepherd-gate check with verdict pass against spec
  mcp-resources-prompts loaded from the base ref (acceptance checks A1–A6:
  full `bun run test` + typecheck green, fixture servers only — zero live API
  calls, docs carry the C9 blocks).
- The C10 PR passes the shepherd-gate check with verdict pass against spec
  at-mentions loaded from the base ref (acceptance checks A1–A6: full
  `bun run test` + typecheck green, local git/tmpdir fixtures only — zero
  live API calls, docs carry the C10 blocks).
- The C11 PR passes the shepherd-gate check with verdict pass against spec
  notifications loaded from the base ref (acceptance checks A1–A6: full
  `bun run test` + typecheck green, MockProvider + tmpdir fixtures only —
  zero live API calls, docs carry the C11 blocks).
- The D1 PR passes the shepherd-gate check with verdict pass against spec
  custom-slash-commands loaded from the base ref (acceptance checks A1–A6: full
  `bun run test` + typecheck green, tmpdir fixtures with isolated homeDir —
  zero live API calls, docs carry the D1 blocks).
- The D2 PR passes the shepherd-gate check with verdict pass against spec
  lsp-diagnostics loaded from the base ref (acceptance checks A1–A6: full
  `bun run test` + typecheck green, fixture language servers in tmpdir
  workspaces only — zero live API calls, zero real language servers, docs carry
  the D2 blocks).
- The D3 PR passes the shepherd-gate check with verdict pass against spec
  seatbelt-sandbox loaded from the base ref (acceptance checks A1–A6: full
  `bun run test` + typecheck green, pure profile tests platform-independent +
  macOS-gated execution tests with fresh tmpdir fixtures per writing test —
  zero live API calls, defaults unchanged, docs carry the D3 blocks).
- The D4 PR passes the shepherd-gate check with verdict pass against spec
  plugin-system loaded from the base ref (acceptance checks A1–A6: full
  `bun run test` + typecheck green, fresh tmpdir plugin fixtures per writing
  test — zero live API calls, defaults unchanged, docs carry the D4 blocks).
- The D5 PR passes the shepherd-gate check with verdict pass against spec
  session-fork loaded from the base ref (acceptance checks A1–A6: full
  `bun run test` + typecheck green, MockProvider + fresh tmpdir fixtures per
  persist scenario — zero live API calls, no new config keys, docs carry the
  D5 blocks).
- The D6 PR passes the shepherd-gate check with verdict pass against spec
  provider-oauth loaded from the base ref (acceptance checks A1–A6: full
  `bun run test` + typecheck green, mock token stores + mock callback server
  with fresh tmpdir fixtures — zero live API calls, no new config keys beyond
  `kind: "oauth"`, docs carry the D6 blocks).
- The D7 PR passes the shepherd-gate check with verdict pass against spec
  theme loaded from the base ref (acceptance checks A1–A6: full
  `bun run test` + typecheck green, tests/theme.test.ts pure helpers only —
  no rendering, no live API calls; display-only with sessions/Provider/print/
  task unchanged, docs carry the D7 blocks).