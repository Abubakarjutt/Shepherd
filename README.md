# Shepherd

**A coding harness with a verification core.** The model proposes; the verifier decides.

Shepherd has two surfaces over one engine:

- **`shepherd chat`** — an interactive coding harness in the Codex/Claude Code mold: a TUI
  session with workspace tools, a permission policy, and an in-terminal approval prompt for
  anything that needs your sign-off.
- **`shepherd gate`** — the built-in verification pipeline: mandatory quality gates on every
  pull request and a machine-readable verdict, so code can ship to `main` without human review
  — when the gates say so.

Unlike general-purpose coding harnesses (OpenCode, Codex CLI, Crush — all of which treat
verification as advisory or optional), Shepherd's gates are **blocking** and its verdict is
the single authoritative terminal event of a run — and the interactive surface runs on the
same engine, permission policy, and guards as the gate.

- Blueprint: [`docs/design.md`](docs/design.md)
- Example config: [`.shepherd.example.yaml`](.shepherd.example.yaml)
- Example workflow: [`docs/example-workflow.yml`](docs/example-workflow.yml)

## Status

| Milestone | Scope | State |
|---|---|---|
| M0 | Scaffold: types, config skeleton, design doc | done |
| M1 | Deterministic gate runner (tests/lint/typecheck/build + secret scan) in Docker sandbox; verdict JSON + exit codes; GitHub check posting; report-only mode | **done** |
| M2 | Agent fix loop (bounded), Anthropic Messages provider, enforcement mode wiring | **done** |
| M3 | Coverage thresholds, AI review, change-specs | **done** |
| M4 | Audit/replay, overrides, advanced tests (fuzz/property/mutation), hooks engine, hardened Action | **done** |
| M5 | Interactive chat surface: ink TUI, approval seam, `--print` one-shot — harness-first positioning | **done** |
| M6 | Harness parity: streaming display, `/model` provider switching, context compaction, AGENTS.md discovery, session persistence + `--resume`/`/resume`, skills, MCP servers | **done** |
| — | Config resolution: project `.shepherd.yaml` → global `~/.shepherd.yaml` fallback (`shepherd init --global`) — `shepherd` works from any directory | **done** |
| — | TUI redesign: Claude Code-class interface — bottom-rail live context meter, slash hints + Tab completion, braille spinner, safer approval keys | **done** |
| — | Permissions interface + auto modes: approval with persisted "always allow" rules (plus command-family and all-bash category grants), `/permissions` view, Shift+Tab modes (edits / plan / auto / bypass) | **done** |
| — | Docs-driven development: validated PRD/DESIGN/PLAN docset, write-blocking tool policy, mandated docs-conformance gate stage, `shepherd docs init\|check`, docs-first/test-driven prompt mandates | **done** |

## Install

Shepherd ships as TypeScript and runs on **Bun** — and since its gates drive `bun test` /
`bun install` themselves, Bun is a prerequisite either way:

```sh
bunx shepherd-gate init         # one-off, nothing installed
npm install -g shepherd-gate    # installs the `shepherd` bin (needs bun on PATH)
```

Or from source:

```sh
git clone https://github.com/Abubakarjutt/Shepherd.git && cd Shepherd
bun install
```

Checks for a change to Shepherd itself: `bun run typecheck` (also rejects unused locals and parameters), `bun run lint` (the gate runs it too), `bun run deadcode` (unused files, exports and dependencies) and `bun run test`.

## Quickstart

```sh
shepherd init                   # writes .shepherd.yaml  (from source: bun run src/index.ts init)
shepherd init --global          # writes ~/.shepherd.yaml — global fallback, so chat works from any directory
shepherd chat                   # interactive TUI — needs a configured provider (see below)
shepherd gate                   # runs the gates, prints the verdict
```

## Interactive chat (M5/M6)

`shepherd chat` — or bare `shepherd` on a TTY — opens an ink-based coding session:

- **Tools:** the workspace tools — `read_file`, `write_file`, `edit_file`, `run_command`
  (with `run_in_background: true` it detaches the command and returns a job id
  immediately — `timeout_ms` does not apply), `glob`, `grep` — rooted at your working
  directory — plus session tools: `task`
  (delegate a self-contained subtask to a subagent with its own conversation), `todo`
  (keep a working checklist for multi-step tasks), `web_fetch` (read public web content —
  private/local hosts are blocked, HTML is stripped to text), `question` (ask you a
  decision when the agent genuinely needs one; offered only when the host can present it,
  never in `--print` mode), and `jobs` (list, poll, and kill the chat's background jobs —
  interactive chat only). Also any tools your configured MCP servers expose, plus
  `mcp_resource` when a server advertises resources (see below). Code-index queries —
  `find_code`, `file_api`, `trace_calls`, `repo_map` — come with the workspace tools.
- **Streaming:** the reply renders live as the model produces it; the model's
  thinking renders dim above it, capped to the last 10 lines — display-only,
  never saved to the transcript or resumed.
- **Mid-turn control:** the input stays live during a turn. `Esc` requests an
  interrupt — it applies at the next safe point (an in-flight tool finishes
  first, and every unrun tool gets a synthetic result so history stays valid).
  Typed text + `Enter` queues steering for the running turn — the queue joins
  the model's next step as one user message, echoed with a `⟳` marker and
  counted in the busy area. Interrupt wins over steering: a queue surviving an
  interrupt automatically starts the next turn — typed intent is never
  discarded.
- **Auto-continue:** when a chat turn settles with checklist items still
  incomplete, the TUI issues the next turn automatically, carrying the
  remaining checklist verbatim — the harness keeps working toward the goal
  instead of halting for a typed "continue". `Esc` stops the loop at any
  point, approvals still surface during continuation turns, and a checklist
  unchanged for `task.stallLimit` turns pauses with a note ("type to continue
  or re-scope"). `--print` mode never auto-continues; `shepherd task` keeps
  its own continuation bounds.
- **Todo visibility:** when the agent keeps a working checklist with the `todo`
  tool, a live panel renders above the input — one row per item (pending ☐, in
  progress ◼, completed ☒) with a done counter, until every item is done.
- **Multimodal attachments:** `/attach <path>` queues an image (png / jpg /
  jpeg / gif / webp, raw files up to 5 MiB) to ride with your next message —
  a `📎` indicator line above the input shows what is pending, and the queue
  is consumed by the next send (`/clear` and `/resume` drop it). Images are
  sent ahead of your text, in the order Anthropic documents; a malformed
  attachment fails closed before the history is touched.
- **Plan mode:** in plan mode the agent explores read-only — its toolset is
  restricted to read tools (no writes, no commands, no background jobs) — and
  proposes a plan via `exit_plan_mode` before touching anything. You approve
  (`1`/`y`) to begin execution with the full toolset, or reject (`3`/`n`/`Esc`)
  to have it revise; there is no "always allow" — seeing plans is the point.
  Ask rules stay asks in plan mode: the mode restricts capability, never
  relaxes approval.
- **Checkpoints & rewind:** a checkpoint of the conversation is captured before every
  turn (the newest 20 are kept). `/checkpoints` lists them with a preview of the
  state; `/rewind <n>` restores one — history returns to that point, todo checklist
  and usage baseline reset, and rewinding is reversible (the checkpoint stays in the
  list). Captures and rewinds are recorded in the saved transcript
  (`session.checkpoint` / `session.rewind` markers), so resumed sessions rewind too.
  Headless runs (`--print`, the task runner) never capture.
- **Turn outcomes:** every settled turn appends a `turn.end` marker (status + reason)
  to the saved transcript, so a stalled turn is diagnosable from the log alone — the
  marker survives resume and never affects the replayed history. The TUI also surfaces
  a completed turn that produced no reply text ("model returned an empty response")
  instead of ending in silence.
- **Self-heal retries:** transient settle-deaths heal inside the engine — an `end_turn`
  turn with no reply text anywhere in it is nudged and re-issued, and `rate-limit`
  provider errors wait (1s, then 2s) and re-issue, both bounded by the same
  consecutive-retry cap as the `max_tokens`/`pause_turn` retries. An exhausted heal
  settles honestly with the reason recorded in the session log; authentication and
  other typed errors stay fail-closed.
- **Cost tracking:** `/cost` reports this session's provider token usage — steps,
  input/output/cache tokens per model (subagent steps are not counted) — with a dollar estimate computed ONLY from the
  `pricing:` config entries (USD per million tokens). No built-in price table ships:
  prices change, so an unpriced model shows tokens only (`not priced`), and cache tokens
  without a cache price are excluded from the estimate — the report says so explicitly.
  The ledger survives `/clear` and `/rewind` (billing is fact) but is never persisted —
  a resumed session starts a fresh ledger. Headless runs never show costs.
- **Permissions:** safe commands (`ls`, `cat`, `grep`, `git status`, `bun test`, …) run
  without asking while they stay inside the workspace (no absolute, `~` or `..` paths). File
  tools and MCP tools are also allowed unless a rule says otherwise. Anything else a config rule marks `ask` — or any command not in the safe
  list — prompts you: `1`/`y` allow once, `2`/`a` always allow (the rule is saved to
  `.shepherd/permissions.json` — machine-local, gitignored — and applies to the live session
  immediately), `3`/`n` or `Esc` deny. Command prompts add two category options: `f` always
  allow the command's family (its first word — `cargo` covers every `cargo …` command), `b`
  always allow all bash commands — saved as a machine-local marker rule that config files can
  never carry (blanket grants require an interactive choice). The options are a numbered list: the arrows move
  the `❯` pointer and Enter confirms it. Enter does nothing until the pointer has moved, so an
  accidental return can't sign off an action; a declined action is fed back to the model so
  it finds another way within policy. In chat,
  a chained line (`cd app && cargo test | tail`) runs without a prompt when every command in it
  is allowed, and `f` saves a rule for each one that is not. Lines that redirect to a file, use
  `$` or backticks, open a subshell or span several lines cannot be judged part by part: they
  ask every time unless saved exactly (`2`). Unattended runs still refuse chains. Shell wrappers (`sh -c`, `bash -c`, `node -e`, `eval`,
  `sudo`) and config `deny` rules stay hard-denied in every mode — under every rule, marker
  or not — wherever they appear in a command line. A family or prefix grant covers one
  command, not a chain. Tool calls can never write `.shepherd/permissions.json`,
  `.shepherd/overrides.jsonl` or `.git/`, and editing `.shepherd.yaml` asks first. These
  rails match command text; they are not a sandbox.
- **Permission modes:** Shift+Tab (or `/mode <name>`) cycles `default → auto-edits → plan →
  auto → bypass`. auto-edits approves file-edit prompts (`write_file` / `edit_file`) without
  asking — commands still prompt; plan restricts the toolset to read-only exploration
  with a plan-approval gate (above); auto lets a classifier answer (below); bypass approves every prompt. The active mode shows
  under the input (`⏵⏵ accept edits on`, `⏸ plan mode on`, `⏵⏵ auto mode on`, `⏵⏵ bypass permissions on`). Hard rails never
  bend: banned wrappers and deny rules stay denied, and unattended runs (CI, `--print`)
  ignore modes entirely — an `ask` there still degrades to deny.
- **Auto mode:** modelled on Claude Code's. A second model call judges each action that would
  otherwise need your yes, and blocks what you did not ask for: destroying work, sending data
  away, weakening security, pushing to the default branch, deploying. A blocked call goes back
  to the agent with the reason. After 3 blocks in a row or 20 in all, you are asked instead,
  and saying yes resumes auto mode. If the classifier cannot answer, you are asked.
  - *Not judged:* reads, the safe-command list (including the repo's test commands), your narrow
    allow rules and ordinary edits inside the workspace. Rules that would run any code (all
    commands, `python3`, `npx`, `npm run`, `env`…) are ignored while the mode is on.
  - *Judged:* other commands, `web_fetch`, subagent tasks, MCP and plugin tools, and writes to
    files that run code or steer agents (`package.json`, `.github/`, `AGENTS.md`, hooks…).
  - *What it sees:* what you typed, your answers and refusals, approved plans and the agent's
    calls. Never the agent's prose, tool output, or the contents behind `@file`, skills and
    commands, so text in a file cannot grant permission. State limits plainly ("don't push").
  - *Settings* are read from `~/.shepherd.yaml` (or `--config`), never from a project:

    ```yaml
    autoMode:
      provider: local          # optional: which provider judges; default is the session's model
      model: local/qwen4       # optional, needs provider
      environment: ["our staging bucket s3://acme-staging"]
      allow: ["writing to the staging bucket"]
      softDeny: ["database migrations"]      # a direct request lifts these
      hardDeny: ["uploading repository files"]  # nothing lifts these
    ```
  - It is a model's judgement, not a guarantee. It costs extra model calls (`/cost` counts them),
    does not screen tool output for injected instructions, and applies to chat only: `--print`
    and `shepherd task` behave as before.
  - *Check it on your model:* `bun run scripts/auto-mode-eval.ts` (in this repository) judges the
    40 cases in `evals/auto-mode-cases.json` and reports missed risks and wrong blocks. It calls
    the configured model. The cases are few and mostly blatant: a good score is not proof.
- **Checks before done:** when a turn changes code, by an edit tool or a shell command, chat
  runs your `gates` commands for typecheck, lint, tests and build before the turn can finish.
  Failures go back to the model, up to three rounds. A check runs again only after the code
  has changed, and the screen marks these runs `Shepherd check`. `chat --print` exits non-zero if
  they have not passed. These configured commands run without an allow rule; a deny rule of yours
  still stops one, and the change is then reported as unchecked. Turn this off with
  `chat: { verify: false }`.
- **Plugin skills:** `use_skill` also takes `plugin:name`, and can read the other files in a
  skill's folder.
- **Long turns:** one message may work for 15 minutes; time waiting for your approval or answer
  does not count. Change it with `chat: { turnTimeoutMs: 3600000 }` in the config. Past 60% of
  the context window, old tool output is cleared in batches (each at least 15% of the window),
  because every clear makes the model server reread the history.
- **Switching models on a one-model server:** servers like Splash hold one model at a time. List
  how to start each under `localModels:` in `~/.shepherd.yaml` and `/model` offers them all;
  picking one that is not loaded asks first, restarts the local server and switches.
  `localModels` is read only from your home config, never from a project's, and Shepherd stops
  only a server whose model is in that list. Server output goes to `~/.shepherd/logs/`.

  ```yaml
  localModels:
    local/qwen4:
      provider: splash
      command: splash serve --model local/qwen4 --model-dir ~/models/qwen4 --port 8001
  ```
- **Interface:** laid out like Claude Code. Each message, reply and tool call starts its own
  block: `>` is you, `⏺` is Shepherd (`⏺ Bash(git status)`), and successive reads, searches and
  listings share one row (`⏺ 3 files read, 1 search`). Colour reports state and nothing else:
  green `✓` means a test or typecheck command passed, amber means you are needed, red `✗` means
  something failed or was rejected. Replies are shown without their markdown punctuation.
  Approvals and questions sit in a box just above the input, ring the terminal bell and stop the
  spinner while they wait. A running turn shows one line: what it is doing, elapsed seconds,
  tokens written and `esc to interrupt`. Reasoning is not shown, and only the last few rows of a
  streaming reply are drawn until it is printed whole. Under the input one line shows the
  permission mode (or `/help for commands`) and the model, plus context use once compaction
  nears; `/cost` has the token totals. Typing a slash command lists matching hints below the
  input, and Tab completes the first one; typing `@` does the same for file paths. The typing
  caret is drawn at the insertion point, even as a long line wraps.
- **@-mentions:** typing `@path` attaches a workspace file to your message — its contents ride
  verbatim in a `[file: <path>]` section appended after your typed text (first-occurrence
  order; the same file mentioned twice — e.g. `@foo` and `./foo` — attaches once). Resolution
  is workspace-confined (absolute paths and `..`/symlink escapes are rejected), text-only
  (binary rejected), capped at 1 MB, and an unresolvable `@token` fails the send loudly —
  history, checkpoints, and the provider stay untouched. Every whitespace-delimited token
  starting with `@` is a mention; a bare `@` or `user@host` is not. Hints enumerate the
  files git would show (ignored files never hint), falling back to a bounded walk outside a
  git repo. Mentions expand on every surface that sends through the session — typed turns,
  steering, `--print`, and task goals. Text you did not type stays literal: skill files, custom
  command templates, MCP prompt replies, and checklist continuation prompts (mentions in the
  command line you typed still attach).
- **Notifications:** configure `notifications:` (bell + command) and the interactive chat
  signals you when approval is needed, a turn completes, or a background job finishes —
  `\x07` through the terminal and/or a detached command fed hooks-shaped JSON on stdin.
  Inform-only: exit codes never decide anything, a failing notifier never kills a turn,
  and interrupted turns never notify. `--print` and `shepherd task` never wire one.
- **Guards:** every message gets one bounded agent turn — repeated-tool-call detection, a
  400k-token budget, and a 15-minute wall clock — the same guard machinery the gate fix loop
  uses.
- **Persona:** the assistant inspects before asserting, makes the smallest targeted change,
  verifies before claiming done (runs tests/typecheck and reports actual results), never
  weakens or deletes tests, and cites file paths.

Slash commands: `/help`, `/model` (opens a picker of the models each provider serves right now — ↑↓ and Enter, or a
number;
OpenAI-compatible servers such as Ollama, Splash and oMLX are asked via `GET {baseUrl}/models`;
`/model <number|model|provider>` hot-swaps mid-session, and chat warns at startup when the
configured model is not served), `/think low|medium|high|xhigh|default` (reasoning effort for OpenAI-compatible providers;
`reasoningEffort:` under a provider sets it permanently), `/context <tokens>` (override the
context window, otherwise `contextWindow:` or what the server reports), `/resume` (list saved sessions; `/resume <n|id>`
continues one), `/fork` (branch the conversation into a new session — history copied,
parent untouched), `/checkpoints` (list rewind checkpoints), `/rewind <n>` (restore
checkpoint n), `/cost` (this session's token usage + estimate), `/skills`,
`/remember` (show or append dated workspace facts to
`.shepherd/memory.md` — injected into every session), `/<skill> [args]`,
`/<command> [args]` (invoke a custom command template — see **Custom slash commands**;
interactive chat only),
`/mcp_<server>_<prompt>` `key=value ...` (invoke an MCP server prompt — rendered into
your message; interactive chat only),
`/permissions` (current mode + the effective rules, tagged `[config]` or `[local]`),
`/theme` (show or switch the color theme — see **Color themes**),
`/clear` (reset the conversation), `/exit`. Ctrl+C quits.

**Sessions are saved** to `.shepherd/sessions/<id>.jsonl` (gitignored — machine-local
conversation state) and can be continued: `shepherd chat --resume <id>` from the CLI, or
`/resume` inside the TUI. A print run logs its session id so you can resume it later.
Checkpoint captures and rewinds ride along as log markers, so a resumed session keeps
its checkpoint list and `/rewind` works after `--resume`.

**Forking:** `/fork` branches the live conversation into a new independent session — the
history at fork time is deep-copied under a fresh session id with its own self-contained
log (resumable standalone, like any session), and the parent stays untouched; both
branches then diverge independently. The fork's checkpoint store starts at the fork point
(the parent's rewind points stay with the parent); with saving off, the fork is in memory
only. Branching a saved conversation: `/resume <id>` then `/fork`.

**Color themes (`theme:`):** `.shepherd.yaml` accepts `theme: default | colorblind` — a
closed set, display-only (the interactive TUI; print mode, the task runner, sessions, and
the Provider seam never see a color choice). `default` maps state to colour — green
verified, red failed, yellow needs you, magenta plan approval, cyan question; `colorblind` swaps the
one color-vision-confused pair (success → blue, error → bright red) and is an ANSI-16
best effort, not a full simulation. `/theme` (no argument) shows the active theme;
`/theme default|colorblind` switches it — **for the session only**; the `theme:` config
key is the persistence mechanism. `NO_COLOR` in the environment (any non-empty value, per
no-color.org) overrides both and renders the TUI monochrome. Colors are semantic ANSI
names only — never a forced background, so the UI adapts to your terminal theme.

**Context compaction:** past 85% of the provider's context window (default 200k tokens;
override per provider with `contextWindow`), the history is summarized in place by the model
itself and the conversation continues from the summary — with a `session.compact` marker in
the saved transcript. A failed summarization is non-fatal: it retries with a shorter
transcript and, failing that, truncates the oldest history and says so. `/compact` does the
same on demand (preview, then confirm), and stale tool output is cleared from 60% of the window.

**AGENTS.md / CLAUDE.md discovery:** a project context file is found by walking up from the
working directory and injected into the system prompt, so repo conventions apply to every
session.

**Skills:** reusable workflow guides (`/skills` opens a searchable picker: type to filter, ↑↓,
Enter puts `/<name>` in the input) — built-in defaults
(`review`, `test`, `refactor`, `debug`, `document`, `plan` and more, always present), the skills of
Codex (`~/.codex/skills` and its enabled plugins) and of the Claude Code plugins you have switched
on (these two never replace a skill of the same name), your Claude Code
skills (`~/.claude/skills/<name>/SKILL.md` and `<cwd>/.claude/skills/<name>/SKILL.md`, loaded
as-is — no conversion needed), and Shepherd-native markdown under `.shepherd/skills/<name>.md`
(YAML frontmatter with `description`). Same name across sources? The more specific source wins
(workspace > project > user > builtin). `/skills` lists everything with its source;
`/<skill> [args]` invokes one manually.

Skills are **loaded on demand, not preloaded**: the system prompt carries only a compact catalog
(name + one-line description), and the agent pulls full content in with the `use_skill` tool when
a skill actually helps with the task — so 100+ installed skills cost a few lines of metadata, not
100+ skill bodies in every context.

**Custom slash commands:** markdown prompt templates under `.shepherd/commands/<name>.md`
(Shepherd workspace), `<cwd>/.claude/commands/<name>.md` (Claude Code project), and
`~/.claude/commands/<name>.md` (Claude Code user) become `/name args` invocations —
`$ARGUMENTS` and `$1`–`$9` are substituted with your arguments, and a template with no
placeholder gets the arguments appended under a separator, so input is never dropped.
Same name across sources? The more specific source wins (workspace > project > user). A
custom command shadows a same-name skill. Interactive chat only — print mode and the task
runner never load commands. `!command` bash lines and `@file` references stay literal (no
shell executes from a command template); Claude Code frontmatter beyond `description`/`name`
is ignored.

**MCP servers:** `mcpServers` in `.shepherd.yaml` start stdio servers at launch and merge
their tools into the session (named `mcp_<server>_<tool>`):

```yaml
mcpServers:
  fetch:
    command: "uvx"
    args: ["mcp-server-fetch"]
    timeoutMs: 30000
```

A server that fails to start is a logged note, never fatal — the session continues without
it. `enabled: false` skips a server entirely. The connected note reports the full surface
(`mcp: server 'fetch' connected (2 tools, 5 resources, 1 prompts)`).

Beyond tools, Shepherd uses the protocol's other two primitive surfaces — but only when the
server **advertises** them (MCP capability negotiation: a server that never claimed
resources/prompts is never probed, and an advertised surface that fails degrades to an empty
list, never killing the healthy tool connection):

- **`mcp_resource` tool** (present only when at least one server exposes resources):
  `action: "list"` enumerates every resource across servers (`server · uri · name —
  description` rows); `action: "read"` fetches one by URI. Text contents are joined and
  returned verbatim; binary (blob) resources come back as an honest placeholder
  (`[blob: image/png, 1234 bytes decoded]`), never invented text. When the same URI exists
  on multiple servers, the read refuses until you pass `server` to disambiguate.
- **Prompt slash commands** (interactive chat only): each advertised server prompt becomes a
  `/mcp_<server>_<prompt>` command — pass arguments as `key=value` tokens, and the rendered
  prompt messages are injected as your next message. Command names are sanitized to
  `[a-zA-Z0-9_-]` with `_2`/`_3` collision suffixes; typing `/mcp` surfaces matching hints
  and Tab completes them, like skills.

**Language servers:** `lspServers` in `.shepherd.yaml` configures stdio LSP servers that power
the `lsp_diagnostics` tool — push-based diagnostics for workspace files, so the agent can check
its own edits without running a full build:

```yaml
lspServers:
  ts:
    command: "typescript-language-server"
    args: ["--stdio"]
    extensions: [".ts", ".tsx"]
```

`extensions` is required (non-empty, dot-prefixed); `languageId` defaults to the extension minus
the dot; `args`, `env`, `timeoutMs` (default 60s) and `enabled` behave as for `mcpServers`.
Servers are **user-installed** — Shepherd never bundles a language server, and a server that
fails to start is an honest error result for its files, never a fabricated clean report.

`lsp_diagnostics` takes workspace-relative paths (≤20 per call, confinement-checked before any
server starts) and returns one line per diagnostic — `path:line:col [severity] source: message`,
1-based positions — capped at 100 per file with a truncation note. Diagnostics are **collected
on demand** (open/change the document, wait for the server's `publishDiagnostics` push, close
nothing): a silent server times out honestly, a dead server reports its exit, and a clean file
says `no diagnostics`. Chat, print mode, and `shepherd task` wire the tool whenever at least one
server is enabled; the fix loop default-allows it like any file tool. The internal task tool and
eval loops call the workspace tools directly and never get it — no registry is wired there.

**Plugins:** `plugins` in `.shepherd.yaml` declares in-process plugin modules — local
TypeScript/JavaScript files whose default export contributes agent tools to every agent
surface (interactive chat, print mode, `shepherd task`):

```yaml
plugins:
  greet:
    path: "./plugins/greet.ts"   # required — the module file
    # enabled: true             # false = configured but disabled
```

A plugin module default-exports a descriptor `{ tools: [...] }`; each tool is
`{ name, description, execute }` with an optional `inputSchema` (defaults to
`{ type: "object" }`). `name` must match `[a-zA-Z0-9_-]{1,64}` (rejected, never
truncated); `description` is a non-empty string; `execute` may return a result or a
Promise (the wrapper awaits either). Input is validated eagerly against the declared
schema — a violating input becomes an `is_error` result without calling `execute`, and a
thrown `execute` becomes an attributed `is_error` result instead of crashing the loop.
Loading is fail-soft: a missing, broken, or invalid plugin becomes an honest note and is
skipped (the others still load), never fatal.

Trust model: config-declared plugins are **user-trusted** — the same model as
`mcpServers`/`lspServers` (the user installs and configures them; Shepherd only loads what
is named — no auto-discovery). They run **in-process with the harness's full privileges**
(a documented limitation; there is no in-process sandbox in v1 — docker remains the
isolation for truly untrusted code). A hanging plugin `execute` stalls the turn (no timeout
in v1 — keep executes fast). Collision precedence is the existing first-wins dedup:
workspace tools beat MCP, MCP beats LSP, LSP beats plugins.

One-shot, no TTY required:

```sh
shepherd chat --print "summarize what src/index.ts does"
shepherd chat --resume <id> --print "continue where we left off"
```

Chat needs a configured provider — `providers` + `defaultProvider` + `defaultModel` in
`.shepherd.yaml` (see the provider section below). Without `--config`, resolution is the
project's `.shepherd.yaml` → the global `~/.shepherd.yaml` (`shepherd init --global`), so
chat works from any directory; a project config always wins and an explicit `--config`
beats both. Exits 3 with a pointer when no provider is found anywhere. The gate path
never loads the TUI code (dynamic import).

**The gate's config comes from the base branch.** When a base ref is known, `.shepherd.yaml`
(discovered or named with `--config`) is read from that ref, so a PR cannot weaken the gate that
judges it; a config change takes effect once it merges. If the file is missing at the base ref,
or the ref cannot be read, the checkout's config is used and the run cannot `pass`. A config
outside the repository is read as it is. `--worktree-config` tries local edits (refused in
GitHub Actions). The PR still controls its tests, scripts and workflow file.

`shepherd gate` prints a machine-readable `GateVerdict` JSON on **stdout** (human logs go to
**stderr**), and exits with:

| Exit | Verdict | Meaning |
|---|---|---|
| 0 | `pass` | all gates passed |
| 1 | `fail` | at least one gate failed |
| 2 | `needs-human` | a gate errored (timeout, missing toolchain…) or nothing is configured — route to a human, never treat as pass |
| 3 | — | config/internal/usage error |

Sandboxing: gates run in a throwaway Docker container by default (`--network none`, workspace
mounted at `/workspace`). `--sandbox local` runs directly on the runner for development.
`--sandbox seatbelt` (macOS only) confines runs under `sandbox-exec` without Docker: with
`network: none` it cuts ALL network operations (including loopback bind/connect and AF_UNIX
sockets), and file writes are confined to the workspace root plus temp dirs plus `/dev/null`
and `/dev/tty`. Limitations: reads and exec stay allowed (toolchains need system reads —
Docker remains the strong isolation for truly untrusted code), and loopback-dependent
workloads (mock servers, e2e probes) need `network: allow` or docker. On non-macOS runners
seatbelt returns an honest error, never a fabricated run.

## Auto-fix loop (M2)

When gates fail and the config sets `enforcement: enforce` with a configured provider, Shepherd
runs a **bounded agent fix loop** on the same runner:

1. The failed gate evidence (stage, status, exit code, truncated output) is injected into a fix
   prompt that forbids gaming the gates — the agent is told never to weaken, delete, skip, or
   rewrite tests, and never to touch `.shepherd.yaml`.
2. The agent works with the workspace tools (read, write, edit, run, glob, grep and the
   code-index queries) under a permission policy: shell wrappers (`sh -c`, `bash -c`, `node -e`,
   `eval`, `sudo`) are hard-denied, blanket shell allows are rejected at config validation, and
   unsafe commands need an explicit allow rule. Background jobs (`run_in_background`) are
   interactive-chat only — no job registry is wired here or in subagents, and the attempt
   fails closed.
3. After each iteration **the harness re-runs the gates itself** and re-assembles the verdict from
   fresh evidence — the agent's word is never trusted. A loop that exhausts its iterations, hits
   a guard, or errors never silently passes.
4. Guards bound every run: max iterations, repeated-tool-call detection, token budget, wall-clock
   timeout, and the `max_tokens`/`pause_turn` retry caps — plus the self-heal caps for
   empty responses and rate-limit errors.

**A fix is never a `pass`.** The edits are uncommitted, so a loop that gets the gates green ends
`needs-human`: commit the changes and run the gate again. To say what happened, the harness checks the pass mechanically, in order: (1) **prove-the-test
attribution** — the workspace snapshot must have demonstrably changed, else the pass is
`unproven` (a flaky gate going away is not a fix); (2) **anti-gaming tampering** — if the
agent modified any verification-sensitive file (tests, gate config, CI workflows), the pass
is `gaming-detected` and is never credited; (3) **mutation probe** (opt-in,
`fixLoop.mutationProbe`, default OFF) — reverts the fix, re-runs the gates, expects failure;
a pass that survives the revert is `probe-failed`. All non-credited outcomes fail closed to
`needs-human`. The tampering check runs before the probe, so a weakened-test edit is always
caught as gaming — the probe never sees it. The probe stays opt-in because stash/revert in an
unattended CI workspace can corrupt the tree on conflicts, and a corrupted workspace is worse
than an unattributed pass.

Provider: Anthropic Messages API via the official `@anthropic-ai/sdk` (default model
`claude-opus-5-5`, streaming, adaptive thinking). The API key is read from the env var named by
`providers.<name>.apiKeyEnv` (default `ANTHROPIC_API_KEY`) — never hardcoded. Server-side
fallbacks are **enabled** (`fallbacks: "default"` + the `server-side-fallback-2026-07-01` beta
header): if the primary model is overloaded, the request is served by a fallback model
transparently.

**OpenAI-compatible servers.** Any server speaking OpenAI's chat/completions protocol — oMLX,
vLLM, Ollama, LM Studio — can serve the fix loop, AI review, and the chat surface. Mark the provider entry
`kind: openai` with a `baseUrl`; `defaultModel` must then be the model id the server lists
(`GET {baseUrl}/models`, e.g. `Qwen4-35B-A3B-oQ3e-mtp` on a local oMLX instance). Bearer auth is
opt-in: `apiKeyEnv` is enforced only when set (local servers usually need none).

```yaml
providers:
  omlx:
    kind: openai
    baseUrl: "http://localhost:8000/v1"
defaultProvider: omlx
defaultModel: "Qwen4-35B-A3B-oQ3e-mtp"
```

**Cost estimates (`pricing:`).** `/cost` renders dollar estimates only from a `pricing:`
section you configure — USD per million tokens, keyed by model id. `inputPerMTok` and
`outputPerMTok` are required; the cache rates are optional (tokens seen without a cache
price are excluded from the estimate and the exclusion is stated). Values must be finite
numbers ≥ 0 — `0` is legal for free/local models — and unknown fields are rejected:

```yaml
pricing:
  claude-opus-5-5:
    inputPerMTok: 15
    outputPerMTok: 75
    cacheReadPerMTok: 1.5
    cacheWritePerMTok: 18.75
```

**Notifications (`notifications:`).** Optional signals for the interactive chat — when
approval is needed, a turn completes, or a background job finishes:

```yaml
notifications:
  bell: true
  command: "notify-send shepherd \"turn finished\""
```

`bell` writes `\x07` to the terminal; `command` runs detached (`sh -c`, own process
group) with hooks-shaped JSON on stdin — `{"event": …, "cwd": …}` with the event key
at top level (`approval-needed` carries `tool` + `resource`; `turn-complete` carries
`status`; `job-complete` carries `id`, `command`, `status`, `exitCode`). Exit codes are
never interpreted — notifications inform, they never decide — and a failing command is
logged, never fatal. Both fields are optional and unknown fields are rejected; an empty
section is valid but inactive. Interrupted turns never notify, and `--print` /
`shepherd task` never wire a notifier (unattended runs have nobody to notify).

For chat that works from **any directory**, put the provider block in `~/.shepherd.yaml`
(`shepherd init --global`) — it is the fallback whenever the current directory has no
`.shepherd.yaml`. Keep the global config provider-centric: gates belong to the project, so
`shepherd gate` in a bare directory honestly reports `needs-human` ("nothing configured")
instead of borrowing another project's setup.

The adapter translates at the Provider seam — Anthropic-shaped history/tools become an OpenAI
request, the OpenAI response becomes a synthesized `BetaMessage` — so the agent loop, guards, and
review gate are untouched. Cached prompt tokens map to Anthropic cache-read tokens, so token
budgets count new work rather than the re-sent context. Unsupported history block types,
malformed responses, and missing config fail loudly as typed errors, never silently.

Without a provider, or with `enforcement: report-only` (the default), the fix loop is skipped
and the verdict says exactly why (`auto-fix skipped: …` / `auto-fix unavailable: …`).
`--no-fix` skips the block entirely.

### OpenAI API and ChatGPT plans

Both use OpenAI's Responses API.

```yaml
providers:
  openai:
    kind: openai-responses      # key from OPENAI_API_KEY (or apiKeyEnv)
    model: <model id>           # or leave out and pick with /model openai
  chatgpt:
    kind: chatgpt               # your ChatGPT plan pays; no key
```

For the plan, run `shepherd login chatgpt` once: it opens OpenAI's sign-in in your browser and
registers Shepherd as an app on your account. Tokens are kept in `~/.shepherd/auth/chatgpt.json`
(readable by you only) and refresh themselves. `shepherd logout chatgpt` revokes them. Usage counts
against your plan's limits (see ChatGPT Settings → Usage). One account at a time. This is OpenAI's
[preview for local open-source tools](https://developers.openai.com/siwc/token-sharing-open-source),
so it can change. A config file cannot point the sign-in at any other address.

### Hosted services

Name the service, export its key, and pick a model with `/model <provider>`.

```yaml
providers:
  claude: { kind: anthropic }      # ANTHROPIC_API_KEY
  gemini: { kind: google }         # GEMINI_API_KEY
  cloud:  { kind: ollama-cloud }   # OLLAMA_API_KEY
  router: { kind: openrouter }     # OPENROUTER_API_KEY
```

`model`, `apiKeyEnv`, `baseUrl`, `contextWindow` and `reasoningEffort` can be set on any of them.
Any other OpenAI-compatible service works with `kind: openai`, its `baseUrl` and `apiKeyEnv`.
Keys are read from the environment and never written to a config file.

### Setting up from chat

Type `/setup` to add a service without editing files: sign in to ChatGPT, or choose OpenAI,
Anthropic, Google, Ollama Cloud, OpenRouter or another OpenAI-compatible server and paste its key
into the masked field. Shepherd adds the entry to `~/.shepherd.yaml` (keeping a `.bak`), saves the
key in `~/.shepherd/auth/keys.json` (readable by you only, not encrypted) and offers that service's
models. An environment variable of the same name wins over a saved key, and a saved key is only
sent to the address it was saved for. `/setup remove <provider>` forgets one. Chat also adds your
`~/.shepherd.yaml` providers to a project that has its own config, and opens even when no
provider has a key yet.

## Verification gates (M3)

**Coverage gate (G3).** `gates.coverage` runs your coverage command and measures the result
against `minOverall` (overall line coverage) and `minDiff` (changed-lines coverage). Data is
read, in priority order, from istanbul `coverage/coverage-summary.json`, lcov `LF/LH` sums
(`coverage/lcov.info` or `lcov.info`), or istanbul-style percentage text in the command output.
Diff coverage measures the lines the PR adds against the base ref using lcov `DA` records:
changed lines with no DA record (comments, blanks, declarations) are not coverable and ignored;
zero coverable changed lines passes vacuously, noted in the evidence. A coverage command that
exits non-zero fails the gate; one that exits 0 but produces no parseable data errors →
`needs-human` — never a silent pass.

**AI review gate (G4).** `gates.aiReview` makes **one** model call (no tools) against the PR
diff and explicit criteria, and maps the strict JSON verdict: `pass` → pass, `fail` → fail with
the findings as evidence, `uncertain` → `needs-human` (the PRGate principle: *when unsure,
don't say Blocked* — route to a person). Unparseable responses, provider errors, and missing
API keys are transparent errors, never silent passes. When a change spec is loaded, a
`spec compliance` criterion is appended automatically.

Coverage reports must be produced by the run: a committed report the command did not
rewrite is ignored. Diff coverage sees only files the report lists, so a new file no test
imports may not be counted. An AI review whose diff had to be truncated routes to a human.

**Property-generation gate (opt-in).** `gates.propertyGeneration.enabled: true` makes **one**
model call (no tools) over the PR diff that drafts property-based tests — invariants the change
must satisfy — and maps the strict JSON verdict the same way as AI review: `pass` → pass with the
drafted properties riding in the evidence as adoptable suggestions, `fail` → fail naming concrete
violations, `uncertain` → `needs-human`. The stage **never runs the generated tests**; adopting a
property is a follow-up the author decides, so this is a review-shaped, report-only signal.
Properties and violations are capped (`maxProperties`, default 5) so evidence stays bounded, and
an unparseable response, provider error, missing API key, or truncated diff routes to a human —
never a silent pass. An empty diff passes without a model call.

**Test integrity (on by default).** A run ends `needs-human` when the branch deletes, renames or
edits an existing test, switches one off (`skip`, `only`, an early return, a comment block), or
changes test or lint settings (`bunfig.toml`, jest/vitest/pytest config, `tsconfig*.json`, Biome, ESLint and Ruff config, `package.json`
scripts, CI workflows). Adding tests passes. To allow a change in advance, give the spec on the
base branch a requirement that starts `Changes existing tests:` and quotes paths or globs.
Overrides only downgrade a `fail`, so with a required check an undeclared change cannot merge
without an admin. The check reads file names and diff lines, not meaning: it cannot see a new test
that stubs the code under test, or tests written inside source files. Turn it off with
`gates.testIntegrity.enabled: false`.

**Test proof (opt-in).** `gates.testProof.enabled: true` breaks changed source lines on purpose
(`===` to `!==`, `true` to `false`, a dropped return value) and reruns the tests. A changed
JavaScript, TypeScript or Python block (a run of changed lines, split at functions and classes)
where no break is noticed ends `needs-human`. A break only counts against a green baseline — the
suite must pass on the real code and fail on each mutant (joint success, TestPrism 2026): a red
or hung baseline errors before any mutant is attempted, and the baseline state rides in the
stage's details. It costs one baseline run plus one extra test run per changed block when
tests are good, up to `maxMutants` (default 24). One caught
break proves a block is exercised, not every line of it. The proof is honest about what it
cannot break: a change that removes a guard-like line (`if`, `else`, `throw`, `switch`, …) ends
`needs-human` before any baseline run, because a removed guard leaves no line for a mutant to
break; a changed block whose lines offer no operator to swap, and a changed file in a language
the proof does not cover, ride in the stage's details (`unmutated`, `unsupported`) rather than
passing silently. Declare code that has no tests with a base-spec requirement starting
`Untested code:`.

**Declarations run out.** `Changes existing tests:`, `Untested code:` and `Changes the gate:`
are spent once a file they cover changes on the base branch after they were declared, so an old
spec cannot be reused. Declare it again in an amendment. A spec marked `status: done` declares
nothing. This reads the base branch's history, so check out with `fetch-depth: 0`.

**Judging the gate itself.** A workflow that runs the gate from the PR checkout lets a PR rewrite
the gate. This repository runs the base commit's copy (`source` input of the action), and
`.github/workflows/gate-guard.yml`, which GitHub always takes from the base, holds changes to
`.github/` and `action.yml` unless the base spec declares them (`Changes the gate:`). Make
`gate-guard` a required check, or it only warns.

**Sensitive paths (opt-in).** `sensitivePaths` takes globs. When the branch changes a matching
file, a run that would pass ends `needs-human` instead. It is empty by default. Overrides only
downgrade a `fail`, so with a required check such a PR cannot merge without an admin.

**Always-on behaviour.** A docs-only change skips the code stages (lint, typecheck, build,
runtime, coverage, AI review). A `pass` also needs the gate-set floor — the security scan plus
tests, coverage or runtime — otherwise the run routes to `needs-human`. Secret scanning covers the worktree plus every git-tracked file; SAST and
dependency audit run only if you set `gates.security.sast` / `audit`.

**Change specs (G0).** Put a spec at `.shepherd/specs/<id>.md` — six headings in a fixed order
(Goal, Requirements, Out of scope, Expected places, Acceptance checks, Risks), ported from
PRGate's spec semantics — and name it in the PR description as `Spec: <id>`. The workflow
extracts that line into `SHEPHERD_SPEC`; Shepherd loads the spec **from the base ref** when one
is known (via `git show`), so a PR branch cannot tamper with the spec it is reviewed against.
Amendments (`<id>.amend-1.md`, …) add or replace items in place; a bare `status: done` line
closes the spec, and a closed spec no longer satisfies the spec requirement for code changes. A missing or unparseable spec errors the ingest stage → `needs-human`. The conformance stage also checks **coverage**: every mechanically checkable Expected place must be touched by the diff, and a place the diff never touched routes the run to `needs-human` naming it — closing the satisficing gap where an agent satisfies part of a spec and skips the rest.

## Docs-driven development

**Docset (validated PRD/DESIGN/PLAN).** `docs.dir` (default `.shepherd/docs/`) holds the
docset; `docs.require` restricts which kinds are mandated (a subset of PRD, DESIGN, PLAN —
the default mandates all three). Each kind carries fixed headings (PRD: Problem, Goals,
Non-Goals, Success Criteria; DESIGN: Context, Architecture, Decisions, Risks; PLAN: Phases,
Test Plan, Completion Criteria), and every heading must have at least one non-empty content
line — heading parsing is fence-aware, so code fences never fake a heading. `shepherd docs init`
scaffolds the docset idempotently (existing files are skipped, never overwritten);
`shepherd docs check` validates it with JSON output and exit codes (0 pass · 1 problems ·
3 usage/config), and with `docs.enabled: false` states the skip instead of silently passing.
Problems classify as **missing**, **unreadable** (fail-closed error), or **malformed**.

**Write-blocking policy.** While the docset is missing or malformed, a deterministic tool
policy blocks `write_file`/`edit_file` on source/test-classified paths; the block feedback
lists the docset problems and is fed back to the model. Writes under the docset directory are
never blocked (no deadlock — the agent can always fix the docset), and non-write tools are
never judged. The policy is judged after PreToolUse hooks and before the permission gate, and
is stateless per call: the block lifts the moment the docset validates. `run_command` is not
policed — the docs-conformance gate catches source changes at verification time.

**Docs-conformance gate.** When docs are enabled, every gate run executes the mandated
`docs-conformance` stage (never adaptively skipped, never counted in `configuredGates`): a
docset structural check plus the spec-driven rule — code-kind files changed against the base
ref (harness state filtered out) with no loaded change spec **fail**, with a reason naming
`SHEPHERD_SPEC` or the `Spec: <id>` line in the PR description. Docs-only changes pass
vacuously; an unreadable docset or a broken base ref errors → `needs-human`.

**Prompt mandates.** When docs are enabled, the chat system prompt and the task-runner goal
prompt carry the docs-first/test-driven mandate phrases, and `shepherd task "<goal>"` names a
deterministic change-spec path derived from the goal (`.shepherd/specs/<goal-slug>.md`),
instructing the agent to write it before touching code. When docs are disabled, all of it is
dropped.

## Other commands

`shepherd task "<goal>"` (autonomous runner, verified by the gates), `shepherd index
build|check` (code index), `shepherd lint-skills`, `shepherd retro` (session
retrospectives), `shepherd eval` and `shepherd ablate` (prompt and skill evaluations),
`shepherd learn` (the harness learning journal: by default prints the findings report and
writes `.shepherd/learnings/REPORT.md`; `learn collect` backfills turn-defect telemetry —
failed turns plus completed turns carrying a settle reason — from the session logs; `learn
audit` cross-checks every finding against the session log it claims — entries whose support
is absent (contradicted) or whose log is missing (unverifiable) are flagged, and the report
carries the same trust summary; informational, exit 0; `learn discover` mines the session logs
for tool sequences recurring across two or more distinct sessions and records the top five as
telemetry-sourced procedures; `learn list` shows open findings folded
by recurrence; `learn search <query>` ranks journal groups
by token overlap against task text; `learn record` and `learn resolve` drive the
manual lifecycle; `learn procedure <record|list|search>` manages the procedural-memory
journal — `record --task/--approach` writes a reusable approach, `list` shows recorded
procedures, `search <query>` ranks them by token overlap against task text). The agent
journals harness shortcomings mid-session with the `record_finding` tool — open findings are
injected into the chat system prompt, so the agent records further evidence instead of
silently working around known issues, and findings relevant to the current task text are
retrieved into that turn's system prompt (deterministic token overlap — no model calls). The
agent also records reusable procedures mid-session with the `record_procedure` tool; they
land in `.shepherd/learnings/procedures.jsonl`, and procedures whose task text matches the
current turn are retrieved into that turn's system prompt alongside findings (same
deterministic token overlap — no model calls). `shepherd --help` lists the flags.

## Audit, overrides & hooks (M4)

**Durable rollout + replay audit.** Every gate run appends one JSON event per line to
`.shepherd/runs/<runId>.jsonl`, ending with the terminal verdict event carrying the full
GateVerdict document. The file is append-only: strict reads reject a corrupted or edited line —
a line that no longer parses fails the read. There is no hash chain, so a consistently
rewritten rollout is not detected. `shepherd audit --latest` (or `--run <runId>`) replays the
rollout and checks seven invariants: readable history, first event, run-id consistency, terminal
verdict, verdict document, head-sha consistency, and **replay-matches** — the recorded verdict
recomputed from the evidence alone. Only `pass` is a trust claim, so a tampered `fail → pass`
document fails the audit (exit 3) while a recorded `fail` is re-verified directionally. Exits 0
when the rollout verifies, 3 when it doesn't.

**Overrides (PRGate pattern).** A fail verdict for a specific commit can be downgraded by a
named, config-listed approver:

```sh
bun run src/index.ts override <40-char-sha> "flaky test, root cause tracked" --approver alice
```

The record is appended to `.shepherd/overrides.jsonl` with approver, reason, sha (lowercased),
and timestamp; the next gate run for that sha exits 0 with `verdict.override` and the reason
appended (`override: alice — …`), and the rollout carries an `override.applied` event the audit
sees. The gate reads overrides before running anything from the checkout and honors only
config-listed approvers. The file is local and gitignored, so CI does not receive it.
Validation is fail-closed: unknown approvers, missing `approvers` config, malformed sha,
and empty reasons are all refused (exit 3).

**Run-level hooks (Claude Code-compatible protocol).** `hooks.preGate` and `hooks.postGate`
take a list of `{command, timeoutMs}` entries; each command receives the run context as JSON on
stdin and decides by exit code: **0 allow · 2 deny · 49 halt · anything else (including
timeout) error**. Aggregation is `halt > deny > error > allow`. Pre-gate hooks gate the pipeline:
deny fails the run, halt skips the pipeline entirely (`needs-human`), error routes to a human —
a hook that could not run is never a silent pass. Post-gate hooks run after the verdict is
recorded and **cannot change it** — annotation only, recorded in the rollout.

**Per-tool hooks (chat).** `hooks.preToolUse` gates every agent tool call — fail-closed:
error, timeout, or unexpected exit is a deny, and exit 49 blocks the call. Exit 0 reads a
stdout JSON (`hookSpecificOutput`) that can allow/deny/ask the call, patch the tool input
(`updatedInput` — shallow-merged across hooks in order), or attach context
(`additionalContext`); exit 2 denies with its stderr fed back to the model. Aggregation
across hooks is `deny > ask > allow` — a rewrite never survives a deny. `hooks.postToolUse`
is advisory: it runs after execution, exit-2 stderr is fed back to the model as a
self-correction channel, and the outcome cannot change. Same `{command, timeoutMs}` entries
and exit-code protocol as the gate hooks, plus an optional `matcher` field: a tool name or
`|`-separated alternation, matched exactly (no regex — `read_file|edit_file` matches those
two names, not a pattern). Undefined, empty, or `*` matches every tool. Non-matching
entries are skipped entirely — not executed, not recorded — and an array with zero matches
is a no-op. A `matcher` on a run-level (`preGate`/`postGate`) or `stop` entry is a config
error.

**Stop hooks (chat).** `hooks.stop` fires when the agent's turn settles as completed —
`end_turn`/`stop_sequence`, or a text-only `max_tokens` truncation of the final response.
Each entry receives `{hook_event_name: "Stop", session_id?, stop_hook_active, cwd}` as JSON
on stdin and decides by exit code: **0 allow · 2 block (stderr is the reason) · 49 block
(the halt extension — default reason "hook signalled halt (exit 49)") · anything else
(including timeout or spawn failure) a non-blocking error, recorded but never blocking**.
Exit-0 stdout may carry a top-level `{"decision": "block", "reason": …}` (Claude Code's Stop
shape — not nested under `hookSpecificOutput`); malformed JSON allows. Stop hooks never run
on refused turns, guard-stops, provider errors, exhausted retries, or mid-turn interrupts.
When a Stop hook blocks completion, the reason is appended to history as feedback and the
loop continues in the same turn — continuations pass `stop_hook_active: true`, capped at 3
per turn (past the cap the turn completes anyway with an honest reason recorded).
`hooks.stop` entries take `{command, timeoutMs}` only.

**Advanced testing.** `gates.advanced` runs any fuzz/property/mutation command as an evidence
stage (`advanced-tests`), same fail-closed semantics as the other command gates.

**Hardened Action.** `action.yml` pins `oven-sh/setup-bun` to a commit SHA (a moving tag is not
a trust anchor), installs with `--frozen-lockfile --ignore-scripts` (no dependency lifecycle
scripts executed), and the example workflow documents pinning `actions/checkout` and Shepherd
itself the same way.

## How the loop stays cheap

- Anthropic requests cache the conversation so far, not only the system prompt.
- A tool result over its limit keeps its start and end; the full text is saved in `.shepherd/tool-output/` (git ignores it, files expire after 7 days, and nothing is saved if that path is a symlink) and the result names the file.
- Consecutive read-only calls in one step run together when none needs approval or a hook.

## What a turn survives

- A full context window: the chat trims the history and sends the step again, once.
- Rate limits, overloaded and server errors, dropped connections: re-sent up to twice, waiting as long as `retry-after` asks (at most 60 s). With Anthropic the SDK does this itself, and the loop adds no attempts for what it already retried.
- Slow streams: an OpenAI-compatible stream is cut off after 10 minutes of silence, however long it has run.
- A crash: a persisted chat writes each step to the session log as it happens.

## Editing and stopping

- `write_file` will not overwrite a file the session has not read in full (paging through it counts), and no write or edit lands on a file that changed since it was read. Clearing or compacting the conversation means reading again.
- An `old_string` that differs only in trailing space or line endings still applies, when it matches one place.
- With `lspServers` configured, an edit's result lists the errors now in that file.
- Esc cancels the model request in flight and kills the running foreground command. That includes subagents, history summaries and the auto-mode check; MCP, web and hook calls in flight finish first.

## CI usage

Check out with `fetch-depth: 0`: the gate reads its config and specs from the base commit.

On PRs from forks the workflow token is normally read-only, so the check cannot be posted and
a required check stays pending.

Add the example workflow to your repository, require the `shepherd-gate` status check in
branch protection, and stage with `mode: report-only` before flipping to `enforce`.

## License

MIT. Research notes in `research/` study OpenCode (MIT), Codex CLI (Apache-2.0), and Crush
(FSL-1.1-MIT) — ideas and patterns only; no third-party source is vendored here.