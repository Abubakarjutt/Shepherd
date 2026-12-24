# Shepherd — Architecture Blueprint

**Goal:** an AI coding harness with a verification core — the 2026-12-16 pivot makes the interactive harness (Codex/Claude Code-style, `shepherd chat`) the primary surface, with the fixed gate pipeline (`shepherd gate`) as a built-in feature over the same engine. On the CI side it runs on every PR, executes *mandatory* quality gates, auto-fixes failures in a bounded agent loop, and emits a machine-readable verdict that gates merges to `main` — without human review when all gates pass.

**Differentiator:** reverse-engineering of the three top community-reviewed open-source harnesses (OpenCode, Codex CLI, Crush — full analyses in `research/analysis/*.md`) shows **none of them has a structural verification gate**. All three delegate verification to model-discretionary shell execution plus advisory hooks:

- **OpenCode** (MIT): no test/lint/build gate; only an automatic post-edit *formatter*; LSP diagnostics schema-ready but unimplemented (TODOs at `file-mutation.ts:191`, `tool/plugin/write.ts`).
- **Codex CLI** (Apache-2.0): no built-in test/lint/build tool (`test_sync_tool` is internal-only); quality depends on hook configuration + model initiative.
- **Crush** (FSL-1.1-MIT): no autonomous quality gate; hooks are advisory; never requires a test pass.

Shepherd inverts this: **the model proposes; the verifier decides.** Gates are structural, mandatory, blocking.

---

## 1. What we adopt (and from whom)

| Pattern | Source | Shepherd use |
|---|---|---|
| Stop-hook gating: `should_block` + `continuation_fragments` + re-entrancy guard | Codex `hooks/src/events/stop.rs`, `session/turn.rs:1189` | Gate blocks "done" until verdict passes; `gate_hook_active` prevents loops |
| PostToolUse feedback injection (`additional_contexts`, `feedback_message`) | Codex `hooks/src/events/post_tool_use.rs`; Crush `PostToolUseFailure` | Channel pushing gate failures into model context for self-correction |
| Claude Code-compatible hook engine (JSON stdin/stdout, exit 2 = block, exit 49 = halt, deny>allow>halt aggregation) | Crush `internal/hooks/`; Codex `hooks/src/engine` | Gate substrate + user extensibility |
| Durable event-sourced sessions; **one step = one model call reloaded from durable history** | OpenCode `core/src/session/sql.ts`, `runner/step.ts` | Replayable proof "the gate ran"; crash-resilient fix loops |
| Unattended `ask`→`deny` permission degradation | OpenCode `core/src/permission.ts` | CI has no human: anything needing approval is denied |
| `CorrectedError(feedback)` reject-with-guidance | OpenCode `permission.ts` | Typed self-correction primitive |
| Pre-authored execpolicy rules + banned-prefix rails (no blanket `bash -c`/interpreter rules) | Codex `core/src/exec_policy.rs`, `execpolicy/` | build/test/lint commands pre-authorized in config, not interactively |
| Permission modes + safe-command auto-approve lists | Crush `internal/permission/permission.go`, `tools/safe.go` | Headless runs without prompt deadlocks |
| StopWhen loop guards (token budget; repeated-tool-call window 10 / repeats 5) | Crush `internal/agent/loop_detection.go` | Bounded fix iterations; runaway detection |
| SQLite parent-chain sessions + one authoritative terminal event | Crush `internal/session/`, `publishRunComplete` | Fix-run child sessions; hang the verdict on `GateVerdict` |
| Per-step git snapshots / turn diff tracker | OpenCode `core/src/snapshot.ts`; Codex `turn_diff_tracker.rs` | Before/after evidence in gate reports |
| AGENTS.md discovery + reserve-based compaction | Codex `agents_md.rs`; Crush `internal/compaction/` | Project context ingestion |
| Tool = code + embedded markdown description | Crush `internal/agent/tools/*.md.tpl` | Versioned tool prompts |
| Change-specs + override workflow + "when unsure, don't block" | PRGate (user's prior art: `.prgate/specs/`, `/gate override`, verdicts) | Acceptance criteria per PR; escape hatch; `needs-human` routing |

## 2. What we avoid

- **Effect-TS** (OpenCode) — concepts transfer (tagged errors, scopes), the library doesn't. Plain TS tagged unions.
- **Monolithic session cores** (Codex `session/mod.rs` 7k lines / `turn.rs` 4.3k; Crush `agent.go` 3.5k) — thin loop + separate gate engine.
- **54 wire protocols** (OpenCode) — start with 2–3 (Anthropic Messages, OpenAI Responses/Chat).
- **Approval-dependent verification** (Crush, Codex) — the gate runs headless. (The original blueprint made CI the primary surface; the 2026-12-16 pivot made `shepherd chat` primary.)
- **Advisory-only verification** — the entire point is mandatory gates.
- **Bash-script config + unverified plugin trust** (Crush `crushrc`) — declarative YAML config, verified extensions.
- **Location/multi-machine complexity** (OpenCode) — single-machine/CI scope initially.

## 3. System architecture

> The diagram and layout below are the original blueprint. Where the code differs, the
> notes in this section and in §4–§9 say so; **not built** marks a goal that is still open.

```
┌──────────────────────────────────────────────────────┐
│ CI surface (GitHub Action / Docker)                  │
│   shepherd gate --pr <n>  →  GateVerdict (JSON+exit) │
└───────────────┬──────────────────────────────────────┘
                │
┌───────────────▼──────────────────────────────────────┐
│ Gate Engine (separate from the agent loop)           │
│  G0 ingest → G1 tests/lint/typecheck → G5 runtime   │
│  → G2 security → G3 coverage → G4 AI review         │
│  verdict: pass | fail | needs-human                 │
└───────────────┬──────────────────────────────────────┘
                │ failures → feedback injection
┌───────────────▼──────────────────────────────────────┐
│ Agent Fix Loop (thin: one step = one model call)     │
│  bounded iterations + StopWhen-style loop guards     │
│  sandboxed tools: bash / edit / read / grep / snap   │
└───────────────┬──────────────────────────────────────┘
                │
┌───────────────▼──────────────────────────────────────┐
│ Durable state: SQLite event store, JSONL rollouts,   │
│ git snapshots, replayable audit                     │
└──────────────────────────────────────────────────────┘
```

### Directory layout (Bun; single package)

```
shepherd/
  package.json  tsconfig.json  action.yml  .shepherd.example.yaml
  src/
    index.ts          # CLI: chat · task · gate · init · override · audit · index ·
                      #   docs · lint-skills · retro · eval · ablate · auth
    types.ts          # core domain types (tagged unions)
    config/           # .shepherd.yaml schema + loader
    gates/            # pipeline, verdict, sandboxed runner, diff, selection, stages/
    loop/             # agent loop: step, history, guards, fixLoop, task, retro
    chat/             # ChatSession, ink TUI, compaction, persistence, skills, jobs
    tools/            # workspace tools + web_fetch
    permissions/      # policy-as-config; unattended ask→deny, interactive ask→user
    hooks/            # run-level, per-tool and stop hooks
    providers/        # Anthropic Messages (API key or OAuth) + OpenAI chat/completions
    mcp/  lsp/  plugins/  index/   # MCP client, LSP client, plugins, code index
    docs/  specs/     # docset validation + enforcement; change-spec parsing
    sessions/         # JSONL run rollouts
    ci/               # override records
    context/  auth/  evals/
  docs/design.md      # this document
  research/           # reverse-engineering analyses + clones (clones gitignored)
  tests/
```

Durable state is append-only JSONL. The SQLite event store in the diagram is **not built**.

## 4. Gate pipeline & verdict semantics

All five gate categories selected by the user:

- **G0 ingest** — PR diff + changed files as git objects (PRGate approach); language/stack detection; `.shepherd.yaml` config; optional change-spec (`Spec: <id>` line) acceptance criteria.
- **G1 tests + lint + typecheck** — pre-authorized commands (`test`, `lint`, `typecheck`, `build`) run sandboxed. Per-gate `pass | fail | error | skip` + evidence (exit code, truncated output, duration).
- **G2 security** — secret detection (PRGate patterns: AWS key IDs, `sk_live_`, `xoxb-`, private-key bodies — never echoed in reports). SAST and dependency/CVE audit run only as commands you configure (`gates.security.sast` / `audit`); no scanner is built in.
- **G3 coverage** — overall + diff-coverage thresholds from config; under-tested new code fails.
- **G4 AI review + advanced tests** — LLM review of the diff against explicit criteria (correctness, maintainability, spec compliance); fuzz/property/mutation testing where the stack supports it.
- **G5 runtime** — launch the real app, wait for readiness (http or log marker), drive behavior probes (http status/body, command exit/output), scan captured output for forbidden patterns, reap the process tree. Thesis implication 1: *passing tests are evidence, not proof*. Deterministic — no LLM in the verification itself. Failures (never-ready / crash / probe / forbidden output) → fail; could-not-run (non-local sandbox, spawn error, overall timeout) → error → needs-human. v1 requires `sandbox.mode: local` — the docker throwaway container cannot reach a launched app.

**Verdict assembly:**
- `pass` — all gates pass (or config-skipped with recorded reason) → merge allowed.
- `fail` — any gate fails after fix-loop exhaustion → merge blocked; report includes per-gate evidence + override instructions.
- `needs-human` — a gate errored (could not run) or AI review is uncertain. Routing sensitive-area changes (auth, payments, migrations, CI config — PRGate's human-required list) to a person is **not built**. PRGate principle: *when unsure, don't say Blocked* — route to a person.

Machine-readable: exit codes + structured JSON stdout, posted as GitHub check `shepherd-gate`.

## 5. Agent fix loop

- Gate failure evidence is injected as `feedback_message` / `additional_contexts` (Codex/Crush pattern) → model fixes code in the sandbox → gates re-run.
- Bounded: `max_fix_iterations` (default 3) + StopWhen-style guards: repeated-identical-tool-call detection (window 10 / repeats 5), token budget, wall-clock timeout.
- The authoritative terminal event is `GateVerdict`, not RunComplete. Child sessions per fix run are **not built**.
- The loop edits the runner's workspace and does **not** commit or push: in CI a credited fix is not yet part of the PR head.
- Permission denials feed back as `CorrectedError`-style typed feedback instead of killing the turn.
- Exhausted fix loop → verdict `fail` with full evidence. Never silently passes.

## 6. Permissions & sandbox (untrusted PR code)

- **CI:** the Actions runner is an ephemeral VM; with `sandbox: docker` gate commands run with the network off (a registry allowlist is **not built**) and agent commands follow the config's permission rules, never interactive approval.
- **Config trust:** change specs load from the base ref, but `.shepherd.yaml` is read from the PR checkout, so a PR can change its own gates. Loading config from the base ref is **not built**.
- **Local/dev:** Docker container sandbox or Seatbelt (macOS). bubblewrap+seccomp (Linux) is **not built**; `local` mode does not isolate the network.
- **Unattended degradation:** `ask` → `deny` (OpenCode). No interactive approval exists in CI by design.
- **Banned-prefix rails:** no blanket interpreter rules (`bash -c`, `sh`, `deno eval`, …) — Codex `BANNED_PREFIX_SUGGESTIONS`.
- Safe-command auto-approve list for read-only commands (Crush `safe.go`).

## 7. Durable state & audit

- Built: one append-only JSONL rollout per gate run (`.shepherd/runs/`), JSONL chat sessions, and `shepherd audit` replay — "the gate ran" is checkable from the log. Uploading rollouts from CI is left to the workflow.
- **Not built:** SQLite event store, per-step git snapshots in reports (snapshots are taken only to attribute a fix), and settling stale calls after a crash.

## 8. Provider abstraction

- Start: Anthropic Messages + OpenAI Responses/Chat Completions (2–3 protocols).
- BYOK config-driven; provider catalog is config, not code.
- Per-turn client session, SSE streaming, in-turn retry state (Codex).
- **Implemented (2026-12-16):** Anthropic Messages (`kind: anthropic`, default) + an OpenAI
  chat/completions adapter (`kind: openai` — oMLX, vLLM, Ollama, LM Studio). The adapter lives
  entirely at the Provider seam (`src/providers/openai.ts`): it translates Anthropic-shaped
  requests/responses at the boundary, so the agent loop, guards, history, and AI review stay
  provider-agnostic. No Anthropic SDK inside the adapter — plain fetch/JSON. See §11.

## 9. CI integration

- Composite GitHub Action with hardened install (PRGate-style: pinned dependencies, no build scripts from the PR).
- Posts `shepherd-gate` check with verdict + report; branch protection makes it required → `fail` blocks merges.
- Override escape hatch: approvers in `.shepherd.yaml`; `shepherd override <40-char-sha> <reason> --approver <name>` records to the local `.shepherd/overrides.jsonl`, shown on the next run that sees the file. A PR-comment trigger and carrying overrides into CI are **not built**.
- Staged enforcement: report-only first (like PRGate today), then enforcement — configurable per repo.

## 10. License posture

- **Shepherd's own license:** MIT (see `LICENSE`).
- **Reuse:** OpenCode (MIT) and Codex (Apache-2.0) code/patterns copyable with attribution. Crush (FSL-1.1-MIT): ideas/study only — internal-use derivatives are a Permitted Purpose, but copied code inherits FSL terms and a "substantially similar" commercial product is prohibited until each version's 2-year MIT conversion. **Rule: no Crush source in Shepherd's tree; patterns only.**

## 11. Milestones

- **M0 — DONE (2026-12-15):** scaffold, core types, config schema, this blueprint.
- **M1 — DONE (2026-12-15):** deterministic gate runner (G1 command stages: tests/lint/typecheck/build + G2 secret scan) in Docker sandbox (`--network none` default) or local mode; machine-readable GateVerdict (JSON stdout + `--json-out`, exit codes 0/1/2/3); GitHub check posting via composite `action.yml` (`shepherd-gate`, report-only + enforce modes); strict `.shepherd.yaml` validation; `shepherd init` template. Verified: 35/35 unit tests, dogfood gate run passes, 4-case negative smoke suite (fail-with-secret → exit 1; docker-no-image → needs-human exit 2; zero-gates → needs-human exit 2; docker+alpine network isolation → pass with NET-BLOCKED). No LLM yet — mirrors PRGate's safe staging.
- **M2 — DONE (2026-12-15):** agent loop (`runAgentTurn`: streaming Messages API turns, tool-use execution, `max_tokens`/`pause_turn`/connection-error retry caps, refusal handling) + Anthropic Messages provider (official SDK, `claude-opus-5-5` default, adaptive thinking, high effort, eager input streaming, server-side fallbacks enabled via `server-side-fallback-2026-07-01` beta header; BYOK multi-provider later) + bounded fix loop with gate-failure evidence injection and harness-owned gate re-runs (agent output never trusted for the verdict) + loop guards (iteration cap, repeated-tool-call window, token budget, wall clock) + enforcement mode wiring (`report-only` skips the fix loop with a stated reason; `enforce` runs it; missing provider/key degrades transparently; `--no-fix` skips the block). Verified: 120/120 unit tests (mock providers only — zero live API calls in the suite), typecheck clean, dogfood gate passes.
- **M3 — DONE (2026-12-15):** G3 coverage gate (source priority: istanbul `coverage-summary.json` → lcov `LF/LH` sums → istanbul-style percentage text; overall + diff thresholds; diff coverage measured against the base ref from lcov `DA` records — changed lines without DA data are not coverable and ignored, zero coverable changed lines passes vacuously with a note; command exit ≠ 0 → fail, exit 0 without parseable data → error/needs-human, never a silent pass) + G4 AI review gate (one model call, no tools, strict JSON verdict contract; `pass`/`fail`/`uncertain` mapping — uncertain routes to a human, never Blocked; provider-resolution failures are transparent errors; empty diff passes without spending a call; spec-compliance criterion appended only when a change spec is loaded) + change-spec integration (G0: `.shepherd/specs/<id>.md` six-heading format ported from PRGate — exact heading order, `R`/`A` item ids, contiguous `<id>.amend-<n>.md` amendments with in-place replacement, bare `status: done` closes; PR-description `Spec: <id>` line via `SHEPHERD_SPEC`; with a base ref known the spec is read **from the base ref** via `git show` so the PR branch cannot tamper with the spec it is reviewed against). Verified: 201/201 unit tests (mock providers only — zero live API calls in the suite), typecheck clean, dogfood gate passes.
- **M4 — DONE (2026-12-15):** durable rollout (append-only JSONL per run under `.shepherd/runs/<runId>.jsonl`, terminal verdict event carrying the full GateVerdict document; strict reads reject corrupted/edited lines — never fakes a verdict) + `shepherd audit` replay (seven checks: rollout-readable, first-event, runid-consistent, terminal-verdict, verdict-document, head-sha-consistent, replay-matches; directional replayOk — only PASS is a trust claim, so a tampered fail→pass document fails the audit with exit 3; override special case keeps an approved downgrade consistent) + override records (PRGate pattern: `.shepherd/overrides.jsonl`, config-listed approvers required, fail-closed validation, `override.applied` rollout event, gate downgrades fail→pass with approver/reason surfaced on the verdict and in the audit) + run-level hooks engine (Claude Code-compatible exit protocol 0/2/49/other, JSON context on stdin, aggregate halt > deny > error > allow, pre-gate gates the pipeline — halt skips it — post-gate annotates without changing the terminal verdict, hook events recorded in the rollout) + `gates.advanced` stage (fuzz/property/mutation command, evidence stage `advanced-tests`) + hardened `action.yml` (setup-bun pinned to commit SHA `0c5077e…`, `bun install --frozen-lockfile --ignore-scripts`; example workflow pins checkout by SHA and documents doing the same for Shepherd). Verified: 241/241 unit tests across 19 files (mock providers only — zero live API calls in the suite), typecheck clean, dogfood gate passes.
- **M5 — DONE (2026-12-16):** the pivot — Shepherd becomes an interactive coding harness (Codex/Claude Code-style) with the fixed pipeline demoted to a built-in feature. Engine seams: `PermissionDecision.ask` gains an optional `rule` (interactive routes ask → user; the unattended shape is preserved exactly — no `rule` key — for backward compat), `PolicyContext {interactive}` threaded through `evaluatePermission` (config ask rules + non-safe commands keep asking in interactive mode; banned wrappers and config deny rules stay hard-denied in both), `ApprovalRequest {tool, resource, reason}`, and `AgentTurnOptions.approval` callback wired into `executeToolCall` (ask + approval → await the user; declined → tool_result "the user declined this action…"; `tool.call` events now carry `inputSummary` and are emitted before the gate). Chat module: `src/chat/prompt.ts` (coding-assistant persona — inspect before asserting, smallest targeted change, verify before claiming done, never weaken tests, cite paths), `src/chat/session.ts` (`ChatSession`: per-session uuid runId, message persistence across sends, per-send fresh `LoopGuards` — 1 iteration, 400k tokens, 15 min wall clock), `src/chat/tui.tsx` (ink 8 TUI: `Static` transcript, hand-rolled input since ink 8 has no `TextInput`, approval prompt `[y]/[n]`, `/help` `/clear` `/exit`, `ChatBridge` decoupling session launch from render with a safe deny default). CLI: `shepherd chat` subcommand, bare `shepherd` on a TTY launches the same session, `--print <text>` runs a one-shot turn (reply on stdout, exit 0; non-completed exit 3); the gate path dynamically imports the TUI — react/ink never load for `shepherd gate`. Dogfood config gains the local oMLX provider so the repo can run its own harness. Verified: 271/271 unit tests across 21 files (12 new chat tests: approval granted/declined/degraded-to-deny, hard rails identical in both modes, exact ask shapes), typecheck clean, live smokes vs oMLX Qwen4 (demo-dir tool-loop turn + repo-root one-shot, both exit 0).
- **OpenAI-compatible provider — DONE (2026-12-16):** `kind: openai` provider entries for any OpenAI chat/completions server (oMLX, vLLM, Ollama, LM Studio). Wire-protocol adapter at the Provider seam (`src/providers/openai.ts`): Anthropic-shaped system/history/tools → OpenAI request (assistant tool_use → `tool_calls` with JSON-string arguments; user tool_result blocks fan out into `role:"tool"` messages; BetaTool → function tools, Anthropic-side `strict`/`cache_control` dropped), OpenAI response → synthesized BetaMessage (`finish_reason` → stop_reason: stop→end_turn, tool_calls→tool_use, length→max_tokens, content_filter→refusal, unknown passes through to the loop's loud provider-error; prompt/completion_tokens → input/output_tokens for guards; tool-call arguments JSON-parsed — unparseable input passes through raw so validateToolInput's INVALID_JSON tool_result recovery path owns it). Bearer auth opt-in (`apiKeyEnv` enforced only when configured); `baseUrl` + `defaultModel` required for openai kind — missing config raises ProviderResolutionError, loud never silent. Config: provider entries accept `kind` (default `anthropic`); invalid kind values are ConfigErrors. No Anthropic SDK in the adapter (plain fetch/JSON, provider-neutral). Verified: 259/259 unit tests across 20 files (mock Bun.serve on 127.0.0.1 — zero live external calls in the suite), typecheck clean, and a live smoke against the local oMLX server (Qwen4-35B-A3B-oQ3e-mtp @ localhost:8000): plain turn → end_turn + text, tool-call turn → tool_use with parsed `{location}` input, tool_result round-trip → grounded end_turn.
- **M6 — DONE (2026-12-16):** harness parity with Codex/Claude Code — all seven gaps closed. (1) **Streaming display:** `ProviderStepOptions.onDelta` seam — providers surface text deltas (Anthropic streaming; OpenAI SSE `delta.content`), thinking/JSON deltas stay internal, `runAgentTurn` passes the callback through; the TUI renders live text above the status line. (2) **`/model` + provider switching:** every configured provider resolved via `resolveProviderEntry` into a catalog (resolution failures listed as notes, never fatal); `ChatSession.setProvider` hot-swaps mid-session; thinking blocks are stripped from stored history so the conversation is portable across protocols (the OpenAI adapter rejects thinking blocks); the header tracks the config key, not the protocol name. (3) **Context compaction:** `estimateTokens` (JSON chars/4) past 85% of `contextWindow` (per-entry, default 200k) triggers a summarizer call that replaces history in place — `[Compacted conversation summary]` marker + `session.compact` event with before/after estimates; a failed summarization is non-fatal (full history continues, logged); post-compaction turns persist correctly (replay = replacement + additions). (4) **AGENTS.md discovery:** walked up from cwd, injected into the system prompt as `# Project context (AGENTS.md / CLAUDE.md)`. (5) **Session persistence + resume:** append-only JSONL under `.shepherd/sessions/<id>.jsonl` (gitignored) — `session.start`/`message`/`session.compact`/`session.reset` events, strict replay (compact replaces, reset clears), `listSessions` by mtime; TUI `/resume` (list + by number/id) swaps the session live; CLI `--resume <id>` for both surfaces; `--print` logs its session id so one-shot runs are resumable. (6) **Skills:** `.shepherd/skills/<name>.md` with YAML frontmatter (`description`) — `/skills` lists, `/<skill> [args]` injects content + request; malformed frontmatter is skipped, never fatal. (7) **MCP:** `mcpServers` config (command/args/env/timeoutMs/enabled, strict validation) starts stdio JSON-RPC servers at launch; tools merge into the session as `mcp_<server>_<tool>` (workspace tools win name collisions); a server that fails to start is a logged note — the session continues without it; clients are stopped on exit (idempotent, never throws). Verified: 325/325 unit tests across 25 files (mock providers only — zero live external calls in the suite), typecheck clean, live smokes vs oMLX Qwen4 (`--print` one-shot exit 0; remember→`--resume`→recall round-trip exit 0 with the saved id echoed and replayed from JSONL).

- **Config fallback chain — DONE (2026-12-16):** `shepherd` works from any directory. Config resolution without `--config`: the project `.shepherd.yaml` wins, then the global `~/.shepherd.yaml` (written by `shepherd init --global` — a provider-centric template); an explicit `--config` is used as-is (missing → error, never silently swapped); neither → ConfigError pointing at both fixes. The fallback applies uniformly at the shared `loadConfig` used by the gate/chat/override paths. `globalConfigPath()` reads `$HOME` at call time — Bun's `os.homedir()` snapshots HOME at startup, so runtime mutation (test isolation) is only honored via the env var. The global config is deliberately provider-only: `shepherd gate` in a bare directory honestly returns needs-human ("nothing configured") instead of borrowing another project's setup. Verified: 330/330 unit tests across 25 files (5 new fallback-chain tests with HOME-isolated temp dirs), typecheck clean, live smokes from a config-less directory vs oMLX Qwen4: `chat --print` → exit 0 (provider resolved via global config), `gate` → exit 2 needs-human (no gates configured), `init --global` → exit 3 refusing to overwrite an existing config.

- **TUI redesign — DONE (2026-12-17):** the interactive surface rebuilt to Claude Code class with one distinctive element. Layout: `Static` transcript (brand welcome line, cyan `❯` user marks, dim `▸` tool lines whose ✓/✗ verdict is set when the result arrives — no text mutation, red error items) → busy area (braille spinner at 100ms + elapsed seconds + live stream text) → dim `─` separator → persistent bottom rail: live context meter (`ChatSession.contextUsage()` — estimated tokens vs window, memoized so streaming deltas never re-walk history) colored green/yellow/red at 60%/85% (the compaction threshold), `provider · model`, `~/cwd` via HOME-prefix replacement, space-between. Semantic ANSI palette, no forced background; motion only while busy. Slash hints (prefix-matched built-ins + workspace skills, max 6) render above the input; Tab completes the first match. Approval keys: y/Y/1 allow, n/N/2/Esc deny — Enter deliberately does nothing (accidental-allow hazard removed). Input robustness beyond parity: ink names only a LONE `'\r'`/`'\t'` chunk as return/tab, so coalesced chunks (fast typing, paste) silently swallowed Enter — embedded newlines now flatten to spaces and submit, an embedded tab completes the slash prefix formed by everything typed so far (`/mo`+Tab+Enter arriving in one chunk → `/model`), and a tab with no match stays literal text; `process.stdout.columns` 0 (piped stdout, unset winsize) falls back to 80, matching ink's own `getWindowSize` semantics so the separator stays aligned. Verified: 331/331 unit tests across 25 files (1 new `contextUsage` test), typecheck clean, expect/pty smoke vs a mock provider end-to-end: welcome → submit → spinner → 3000-char stream → meter 0%→19% → hints → Tab completion → `/model` listing → exit.

- **Visible caret — DONE (2026-12-17):** the input draws a real caret at the insertion point, the way every terminal does, so the user always knows where the next keystroke lands. `caretPosition(value, cols, hintCount)` computes the column/row from the wrapped last line (`wrapAnsi` hard-wrap at `cols − 2 − PROMPT_WIDTH`, `stringWidth` for the visual width) plus the prompt width and any stacked slash hints; the TUI writes it with ink's `useCursor` `setCursorPosition` at render time (same commit, not `useEffect`) and hides it while busy or awaiting approval. Verified: 341/341 unit tests across 26 files (10 new `caretPosition` geometry tests — empty, short, exact-width, wrap boundary, multi-word, trailing space, wide emoji/CJK, hints offset, narrow terminal), typecheck clean, expect/pty smoke proves the idle caret appears at the insertion point and the session exits cleanly.

- **Skills system — DONE (2026-12-17):** skills become a first-class, self-loading capability instead of a manual-only feature. Discovery from four sources with precedence dedup (workspace > claude-project > claude-user > builtin, one skill per name, sorted): six embedded defaults (`src/chat/builtin-skills.ts` — review/test/refactor/debug/document/plan, always present, bundled via `files: ["src"]`), Claude Code compatibility (`<home>/.claude/skills/<name>/SKILL.md` and `<cwd>/.claude/skills/<name>/SKILL.md` — the directory format parsed as-is: `name`/`description` frontmatter, quoted descriptions with `\"` escapes unescaped; missing SKILL.md/empty body/non-directory entries skipped, never fatal), and the existing `.shepherd/skills/*.md`. Progressive disclosure — the answer to "don't load all skills": `buildSkillCatalog` appends a `# Skills` section to the system prompt (third section after persona + project context) carrying only name + description truncated to 90 chars, and `createUseSkillTool` gives the agent a strict-schema `use_skill` tool (added only when skills exist and the name is free; default-allow in the permission policy) that returns full content on demand — unknown names come back as `is_error` pointing at the catalog, never a crash. `ChatSession` takes `skills` (catalog + tool wiring); the TUI hoists `loadSkills(cwd)` once, shared by the session, `/skills` listing (count + source tags), slash hints, and `/<name> args` manual invocation — so 100+ installed Claude Code skills cost metadata lines, not skill bodies in every context. Verified: 349/349 unit tests across 26 files (skills.test.ts 6→14 tests — builtin presence, CC user/project dir format with skip cases, precedence dedup at every level, catalog truncation, use_skill schema/errors, session catalog+tool wiring, end-to-end mocked use_skill flow), typecheck clean, real-home discovery smoke: 129 skills from the machine's actual `~/.claude/skills` (124 claude-user + 5 builtin — the user's own `review` skill overriding the builtin is the precedence working as designed), catalog ≈11.7k chars of metadata for all 129.

- **Permissions interface + auto modes — DONE (2026-12-17):** Claude Code-style approval and mode system. The approval prompt becomes three options: `1`/`y` allow once, `2`/`a` always allow, `3`/`n`/`Esc` deny — Enter still never allows. "Always allow" persists via `ruleForApproval` (run_command → the full command as resource, so prefix-family semantics extend it to "commands starting with X"; file tools → the exact path; resourceless tools → tool-wide) appended to `.shepherd/permissions.json` — a machine-local gitignored store validated through the SAME rails as config rules: `parsePermissionRules` is extracted from config validation and shared with the store (no blanket shell grants, no banned-wrapper resources, strict key/effect checks), and a corrupt or policy-violating file fails loudly with a ConfigError naming the path (fix or delete), never silently. The rule also pushes into the live session's rule set — sessions share one array by reference, so always-allow applies immediately and propagates to sessions resumed from the same array; a failed append degrades to allow-once plus a loud error item, and the rule is NOT added live. New `PermissionMode` (`default | edits | bypass`) cycles with Shift+Tab (idle-only, checked before Tab completion so `key.tab && key.shift` never triggers completion): `edits` auto-approves `write_file`/`edit_file` asks, `bypass` auto-approves every ask including the unknown-command fallback — implemented as a single downgrade chokepoint in `evaluatePermission` gated on `interactive === true`, applied ONLY to `ask` decisions, keeping the rule's scope for traceability (`modeAllowRule`). Hard rails never bend: the banned-wrapper check runs first regardless of mode, deny rules are never downgraded, and unattended runs ignore modes entirely (ask still degrades to deny). `ChatSession` gains a `permissionMode` option, `mode` getter, `setMode`, and `addPermissionRule` (validated); the mode threads through `AgentTurnOptions` → `execCtx` → the policy ctx; the TUI bridge keeps the cycled mode so resumed sessions inherit it, the rail shows `auto-edits ·` / `bypass ·` tokens when not default, and `/permissions` re-reads the store listing effective rules tagged `[config]`/`[local]`. CLI merges config + persisted rules into both chat paths (`cmdChat`, `cmdChatPrint`) with loud ConfigError handling; the gate paths stay config-only. Verified: 370/370 unit tests across 27 files (6 new policy mode tests — modeAutoApproves/cyclePermissionMode units, edits/bypass downgrade shapes, hard rails in every mode, unattended ignores modes; 9 new store tests — path, missing-file default, append+dedupe, rail rejection on writes, corrupt/violating files fail loudly, prefix-family round-trip, ruleForApproval mappings; 6 new session tests — bypass executes without the callback, edits approves file asks but still prompts commands, setMode live switch, addPermissionRule skips the next prompt + rejects violations, shared-array propagation), typecheck clean.

Later work (docs-driven development and the feature bundles after it) is recorded per feature in `.shepherd/specs/`.

## 12. Open decisions (defaults proposed)

1. License: **MIT** (decided).
2. Config format: **`.shepherd.yaml`** (default; GitHub-native familiarity) vs TOML.
3. Review provider: **Anthropic Messages first**, BYOK multi later (default).
4. Enforcement: **required status check** `shepherd-gate` via branch protection (default) vs separate Gate-App check.
5. Fix-run location: **decided in M2 — same runner as gates** (fix loop shares the gate runner; isolation via the sandbox mode + permission rails).