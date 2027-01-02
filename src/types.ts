/**
 * Shepherd core domain types — plain tagged unions (no Effect-TS; concepts
 * from OpenCode/Codex/Crush transfer without their libraries).
 *
 * Architecture: docs/design.md. Reverse-engineering sources: research/analysis/*.md
 */

import type { RevertProbeStatus } from "./gates/proveTest";

// ── Gates ────────────────────────────────────────────────────────────────

export type GateStageId =
  | "ingest"
  | "hooks"
  | "tests"
  | "lint"
  | "typecheck"
  | "build"
  | "security"
  | "coverage"
  | "test-integrity"
  | "test-proof"
  | "spec-conformance"
  | "ai-review"
  | "property-generation"
  | "advanced-tests"
  | "runtime"
  | "docs-conformance"
  | "checkout-freeze";

export type GateStatus = "pass" | "fail" | "error" | "skip";

/** Evidence for one gate run. Output excerpts are truncated and never contain secrets. */
export interface Evidence {
  stage: GateStageId;
  status: GateStatus;
  exitCode?: number;
  durationMs: number;
  outputExcerpt?: string;
  /** e.g. coverage percent, finding counts, skipped-reason */
  details?: Record<string, unknown>;
}

// ── Verdict ──────────────────────────────────────────────────────────────

/** pass = merge allowed; fail = merge blocked; needs-human = routed to a reviewer. */
export type Verdict = "pass" | "fail" | "needs-human";

export interface OverrideRecord {
  approver: string;
  reason: string;
  headSha: string;
  createdAt: string; // ISO 8601
}

/** The authoritative terminal event for a gate run (Crush's RunComplete, inverted). */
export interface GateVerdict {
  verdict: Verdict;
  runId: string;
  headSha: string;
  prNumber?: number;
  evidence: Evidence[];
  fixIterations: number;
  reason?: string; // for fail / needs-human
  override?: OverrideRecord;
  createdAt: string; // ISO 8601
}

// ── Permissions (policy-as-config; unattended ask→deny, interactive ask→user) ──

export type PermissionEffect = "allow" | "deny" | "ask";

/** Ordered ruleset, last-match-wins (OpenCode permission.ts semantics). */
export interface PermissionRule {
  action: string; // tool name: "read_file" | "write_file" | "edit_file" | "run_command" | "*"
  resource?: string; // prefix: command prefix ("bun test") or path prefix ("src/", "tests/")
  effect: PermissionEffect;
  /**
   * approval-categories: marker meaning "machine-local grant explicitly chosen
   * by the user in an interactive session; only such rules may grant all shell
   * commands". Valid only on a resourceless run_command allow rule inside the
   * machine-local store (.shepherd/permissions.json) — config rules can never
   * carry it (config parsing rejects the field), and the runtime rail honors
   * it only for run_command. Banned wrapper invocations stay hard-denied under
   * it regardless.
   */
  local?: boolean;
}

export type PermissionDecision =
  | { effect: "allow"; rule: PermissionRule }
  | { effect: "deny"; rule: PermissionRule; feedback: string } // CorrectedError-style
  /**
   * "ask" — unattended runs (CI gates) degrade this to deny: no interactive
   * approver exists. Interactive runs (M5 chat) keep `effect: "ask"` and route
   * it to the user through the approval seam in src/loop/step.ts.
   */
  | {
      effect: "ask";
      /** The rule that produced the ask (undefined = safe-command-list fallback). */
      rule?: PermissionRule;
      /** Present only when the decision degraded for an unattended run. */
      degradedTo?: "deny";
      reason?: "unattended";
    };

/**
 * Interactive permission mode (Claude Code parity), cycled in the TUI with Shift+Tab:
 * - "default": asks route to the user through the approval seam.
 * - "edits": file-edit asks (write_file / edit_file) auto-approve; commands still ask.
 * - "plan": read-only exploration — the turn's toolset is restricted to read-only tools
 *   plus exit_plan_mode (plan-mode.md); the mode never relaxes approval, so asks still route to the user.
 * - "auto": a classifier judges what would prompt (permissions/autoMode.ts).
 * - "bypass": every ask auto-approve.
 * Hard rails never bend: banned interpreter/shell wrappers stay denied, deny rules stay
 * denied, and unattended runs ignore modes entirely (ask still degrades to deny).
 */
export type PermissionMode = "default" | "edits" | "plan" | "auto" | "bypass";

/** The `autoMode` section, honoured only from the user's own config or --config. */
export interface AutoModeConfig {
  /** Classifier provider and model; unset = the session's. */
  provider?: string;
  model?: string;
  /** Prose added to the classifier's rules. */
  environment?: string[];
  allow?: string[];
  softDeny?: string[];
  hardDeny?: string[];
}

/** M5 interactive approval request — presented to the user; allow → execute, deny → feedback to the model. */
export interface ApprovalRequest {
  tool: string; // tool name requesting approval
  resource: string; // command string or file path
  reason: string; // why approval is required (configured ask rule vs. safe-command-list fallback)
}

/** Interactive question (the question tool) — presented to the user; the host seam returns the answer. */
export interface QuestionRequest {
  question: string; // the question, stated plainly
  options?: string[]; // 2-5 concise answer choices, or undefined for a free-form question
}

// ── Hooks (Claude Code-compatible substrate) ─────────────────────────────

export type HookDecision = "allow" | "deny" | "ask";

export interface PreToolUseOutcome {
  shouldBlock: boolean;
  decision?: HookDecision;
  /** hooks may rewrite tool input (shallow-merge JSON patch) */
  updatedInput?: unknown;
  reason?: string;
  /** Claude Code `additionalContext` — injected into the tool result the model sees. */
  additionalContext?: string;
}

export interface PostToolUseOutcome {
  shouldBlock: boolean;
  /** injected into model context */
  additionalContexts?: string[];
  /** fed back to the model — the self-correction channel */
  feedbackMessage?: string;
}

// ── Run-level hooks (M4 — Claude Code-compatible gate substrate) ─────────

/** Hook events around a gate run: pre-gate can block, post-gate annotates. */
export type HookEventId = "pre-gate" | "post-gate";

/**
 * Tool-level hook events (Claude Code-compatible): PreToolUse runs before a
 * tool call and can allow / deny / ask / rewrite the input; PostToolUse runs
 * after execution and annotates (feedback + additional context). Fail-closed:
 * a pre-tool-use hook that errored, timed out, or exited unexpectedly denies
 * the call — a policy check that could not run is never a silent pass.
 */
export type ToolHookEventId = "pre-tool-use" | "post-tool-use";

/**
 * Stop event (C5 — Claude Code-compatible): fires when an agent turn settles
 * "completed". Exit 2 / exit 49 / stdout JSON `{decision: "block", reason}`
 * block the completion — the reason is fed back to the model and the turn
 * continues within a bounded number of continuations. Any other exit /
 * timeout is a NON-blocking error, recorded only: a broken stop hook never
 * stalls a turn (unlike the fail-closed pre-tool-use hook).
 */
export type StopHookEventId = "stop";

/**
 * Per-command hook decision — Claude Code exit-code protocol:
 * exit 0 = allow · exit 2 = deny/block · exit 49 = halt (Crush) ·
 * any other exit / timeout / spawn failure = error.
 */
export type HookDecisionResult = "allow" | "deny" | "halt" | "error";

/** One configured hook command. */
export interface HookEntry {
  command: string;
  timeoutMs?: number;
  /**
   * C5 (Claude Code-compatible): scopes a per-tool hook entry to matching
   * tool calls — undefined/empty or `*` matches all; otherwise `|`-separated
   * alternatives exact-matched against the tool name (no regex). Only valid
   * on hooks.preToolUse / hooks.postToolUse entries; config validation rejects
   * it on run-level (preGate/postGate) and stop entries.
   */
  matcher?: string;
}

// ── Durable session/event store ──────────────────────────────────────────

/** Compaction stage (M6 pipeline): cleared stale tool outputs, summarized history, or truncated oldest history. */
export type CompactionMode = "clear" | "summarize" | "truncate";

export type SessionEvent =
  | { type: "gate.started"; runId: string; prNumber?: number; headSha: string; at: string }
  | { type: "gate.stage"; runId: string; stage: GateStageId; at: string }
  | { type: "gate.evidence"; runId: string; evidence: Evidence; at: string }
  | { type: "model.step"; runId: string; sessionId: string; at: string }
  | { type: "tool.call"; runId: string; tool: string; inputSummary?: string; check?: boolean; at: string }
  /** `exit` says how a command that ran failed; `ok` only says the tool itself worked. */
  | { type: "tool.result"; runId: string; tool: string; ok: boolean; exit?: string; at: string }
  /** Auto mode did not allow a call: blocked outright, or handed to the person. */
  | { type: "auto.held"; runId: string; tool: string; verdict: "block" | "ask"; reason: string; at: string }
  /** Interactive-harness context compaction (M6): history was compressed in place (see CompactionMode). */
  | {
      type: "session.compact";
      runId: string;
      sessionId: string;
      estimatedBefore: number;
      estimatedAfter: number;
      /** Which stage compressed the history — optional for backward compatibility with older logs. */
      mode?: CompactionMode;
      at: string;
    }
  | { type: "fix.iteration"; runId: string; n: number; at: string }
  /** Mutation probe outcome (prove-the-test full form, thesis P5) — only fires
   *  when fixLoop.mutationProbe is on and a pass was attributed to a changed workspace. */
  | { type: "fix.probe"; runId: string; status: RevertProbeStatus; detail: string; at: string }
  /** Anti-gaming: the fix agent modified verification-sensitive files (gate config,
   *  CI workflows, or test files) — the re-run pass is not credited. The prompt's
   *  no-gaming rule is enforced mechanically (gates/proveTest.ts tampering check). */
  | { type: "fix.gaming"; runId: string; files: string[]; at: string }
  /** One hook command's outcome (design §1 — Claude Code-compatible protocol).
   *  Tool-level hooks additionally record an "ask" decision (JSON permissionDecision);
   *  stop hooks (C5) additionally record a "block" decision. */
  | {
      type: "hook";
      runId: string;
      event: HookEventId | ToolHookEventId | StopHookEventId;
      command: string;
      decision: HookDecisionResult | "ask" | "block";
      exitCode: number | null;
      durationMs: number;
      outputExcerpt?: string;
      at: string;
    }
  /** A recorded override downgraded a fail verdict (design §9 — PRGate pattern). */
  | { type: "override.applied"; runId: string; override: OverrideRecord; at: string }
  /** Terminal event — carries the full GateVerdict document for replayable audit. */
  | { type: "verdict"; runId: string; verdict: Verdict; at: string; document: GateVerdict };

// ── Fix-loop guards (Crush StopWhen-style) ───────────────────────────────

export interface FixLoopConfig {
  enabled?: boolean; // default true — bounded auto-fix loop on fail verdicts (M2)
  maxIterations: number; // default 3
  loopWindow: number; // repeated-tool-call window, default 10
  loopMaxRepeats: number; // default 5
  tokenBudget?: number;
  wallClockTimeoutMs?: number;
  /** Opt-in mutation probe (thesis P5 full form): after a pass attributed to a
   *  changed workspace, revert the fix and re-run the gates — expect fail.
   *  Default OFF: stash/revert in an unattended CI workspace risks corrupting
   *  the tree on conflicts (rationale in gates/proveTest.ts). Requires a clean
   *  workspace at loop start; probe failure routes the verdict to needs-human —
   *  an undemonstrated pass is never credited. */
  mutationProbe?: boolean;
}

// ── Autonomous task runner (shepherd task) ─────────────────────────────

/**
 * Task-level bounds for the autonomous runner (`shepherd task "<goal>"`).
 * The per-turn chat guards (CHAT_GUARD_CONFIG) still apply inside each turn;
 * these bounds govern the whole task across turns. Every breach routes the
 * task to needs-human — fail-closed, never a silent pass.
 */
export interface TaskConfig {
  /** Hard cap on continuation turns (default 12). */
  maxTurns: number;
  /** Cumulative new-work token budget across all turns (default 2_000_000). */
  tokenBudget: number;
  /** Wall-clock cap for the whole task (default 3_600_000 = 1 hour). */
  wallClockTimeoutMs: number;
  /** Consecutive turns with an unchanged incomplete checklist before the task
   *  routes to needs-human as stalled (default 3). */
  stallLimit: number;
  /** Run the configured gates once at completion — completion is verified,
   *  not narrated (default true). `task.verify: false` or `--no-verify` skips
   *  it, stated plainly in the output. */
  verify: boolean;
}

// ── Sandbox ──────────────────────────────────────────────────────────────

export type SandboxMode = "docker" | "local" | "seatbelt";
export type SandboxNetwork = "none" | "allow";

/**
 * Gate execution isolation. `docker` mounts the workspace at /workspace,
 * runs `sh -c <command>` in a throwaway container, and (by default) cuts
 * the network. `local` runs directly on the (ephemeral) CI runner — for
 * development and trusted repos only. `seatbelt` confines via macOS
 * `sandbox-exec`: full network cut when network=none (including loopback
 * and AF_UNIX sockets), file writes confined to the workspace root +
 * temp dirs + /dev/null//dev/tty. Reads and exec stay allowed (a
 * documented limitation — docker remains the strong isolation). macOS only.
 */
export interface SandboxConfig {
  mode: SandboxMode;
  /** Docker image providing the toolchain; REQUIRED when mode = docker. */
  image?: string;
  /** Default "none" — untrusted PR code gets no network. */
  network?: SandboxNetwork;
  /** Default 600_000 (10 min); per-gate overrides win. */
  timeoutMs?: number;
}

export type EnforcementMode = "report-only" | "enforce";

/** One `providers` entry: BYOK Anthropic (default kind) or an OpenAI-compatible
 *  server. `model` overrides `defaultModel` for this entry; `contextWindow` tunes
 *  the interactive harness's compaction threshold (tokens). */
export const PROVIDER_KINDS = [
  "anthropic",
  "openai",
  "openai-responses",
  "chatgpt",
  "google",
  "ollama-cloud",
  "openrouter",
] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

export interface ProviderEntryConfig {
  apiKeyEnv?: string;
  baseUrl?: string;
  /** anthropic (default) · openai (any compatible chat server) · openai-responses · chatgpt (sign-in) · a preset. */
  kind?: ProviderKind;
  model?: string;
  contextWindow?: number;
  /** How hard a reasoning model thinks (openai kind); unset = the server's default. */
  reasoningEffort?: ReasoningEffort;
}

/** One `localModels:` entry — how to start a model on a one-model server. */
export interface LocalModelConfig {
  provider: string;
  command: string;
}

export const REASONING_EFFORTS = ["low", "medium", "high", "xhigh"] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

/**
 * C8: one `pricing` entry — USD per million tokens for ONE model id, the ONLY
 * source of the dollar figures `/cost` shows (the harness refuses to ship a
 * built-in price table: prices change, and invented numbers are lies). All
 * values are ≥ 0 finite numbers (0 = free, e.g. local models); `inputPerMTok`
 * and `outputPerMTok` are required, the cache fields optional — cache tokens
 * with no cache price are reported but EXCLUDED from the estimate, and the
 * exclusion is stated instead of silently under-reporting.
 */
export interface ModelPricing {
  /** USD per million input tokens. */
  inputPerMTok: number;
  /** USD per million output tokens. */
  outputPerMTok: number;
  /** USD per million cache-read tokens (optional — see above). */
  cacheReadPerMTok?: number;
  /** USD per million cache-write (creation) tokens (optional — see above). */
  cacheWritePerMTok?: number;
}

/** One `mcpServers` entry (M6): a stdio MCP server whose tools join the
 *  interactive harness's tool list. Configured servers are user-trusted —
 *  their tools are not shell commands, so the permission policy's default
 *  allow applies (see permissions/policy.ts). */
export interface McpServerConfig {
  /** Executable to spawn (argv[0]). */
  command: string;
  /** Arguments passed after the command. */
  args?: string[];
  /** Merged OVER the process environment for the spawned server. */
  env?: Record<string, string>;
  /** Per-request timeout in ms; default 60_000. */
  timeoutMs?: number;
  /** Default true — false keeps the entry configured but disabled. */
  enabled?: boolean;
}

/** One `lspServers` entry (D2): a stdio language server whose pushed
 *  diagnostics the `lsp_diagnostics` tool reports for workspace files.
 *  Configured servers are user-trusted — the same model as mcpServers: the
 *  user installs and configures them, Shepherd only spawns what is named. */
export interface LspServerConfig {
  /** Executable to spawn (argv[0]). */
  command: string;
  /** Arguments passed after the command. */
  args?: string[];
  /** Merged OVER the process environment for the spawned server. */
  env?: Record<string, string>;
  /** Dot-prefixed file extensions this server handles (".ts", ".py") —
   *  REQUIRED and non-empty; routing is first-match in config order,
   *  case-insensitive. */
  extensions: string[];
  /** LSP languageId override (".ts" → "ts" by default; real servers often
   *  want "typescript"). */
  languageId?: string;
  /** Per-request timeout in ms; default 60_000. */
  timeoutMs?: number;
  /** Default true — false keeps the entry configured but disabled. */
  enabled?: boolean;
}

/** One `plugins` entry (D4): an in-process plugin module whose default export
 *  contributes agent tools. Configured plugins are user-trusted — the same model
 *  as mcpServers/lspServers: the user installs and configures them, Shepherd
 *  only loads what is named — and they run in-process with the harness's full
 *  privileges (no in-process sandbox; docker remains the isolation for truly
 *  untrusted code). */
export interface PluginSpec {
  /** Plugin module file — workspace-relative or absolute. */
  path: string;
  /** Default true — false keeps the entry configured but disabled. */
  enabled?: boolean;
}

// ── Config (.shepherd.yaml) ──────────────────────────────────────────────

/** Readiness probe — how the runtime gate knows the launched app is up.
 *  http: poll a URL until the expected status; log: wait for a marker in output. */
export type RuntimeReadyProbe =
  | { type: "http"; url: string; expectStatus?: number; timeoutMs?: number }
  | { type: "log"; pattern: string; timeoutMs?: number };

/** Behavioral probe — drives the running app and asserts observable behavior.
 *  Probes run in order; the first failure fails the gate (fail-fast). */
export type RuntimeProbe =
  | {
      name?: string;
      type: "http";
      url: string;
      expectStatus?: number;
      expectBodyContains?: string;
    }
  | {
      name?: string;
      type: "command";
      command: string;
      expectExitCode?: number;
      expectOutputContains?: string;
    };

/** Runtime verification gate — launch/drive/observe the real app (thesis
 *  implication 1: "passing tests are evidence, not proof"). Deterministic:
 *  no LLM in the verification itself. */
export interface RuntimeGateConfig {
  enabled: boolean;
  /** Command that launches the app — a background process in its own process group. REQUIRED when enabled. */
  launch?: string;
  /** Readiness probe — REQUIRED when enabled. */
  ready?: RuntimeReadyProbe;
  /** Behavioral probes; optional (readiness alone verifies the app launches and stays up). */
  probes?: RuntimeProbe[];
  /** Regex patterns that must NOT appear in the app's captured output during verification. */
  forbiddenLogPatterns?: string[];
  /** Overall timeout (launch + readiness + probes), ms. Default: sandbox timeout. */
  timeoutMs?: number;
  /** Readiness deadline, ms. Default 30_000. */
  readyTimeoutMs?: number;
}

/** What an advanced-tests command claims to run. REQUIRED at config validation
 *  (A7): an advanced-testing claim that doesn't declare its kinds is unverifiable. */
export type AdvancedTestKind = "fuzz" | "property" | "mutation";

// ── Docs-driven development ─────────────────────────────────────────────

/** Closed set of docset kinds (spec docs-driven-development R1). */
export type DocKind = "PRD" | "DESIGN" | "PLAN";

/** `docs` config section: whether docs-driven enforcement is on, where the
 *  docset lives, and which kinds it must contain. Validated strictly (R5):
 *  `enabled` boolean, `dir` a safe relative path, `require` a non-empty
 *  duplicate-free subset of DocKind. Defaults (defaultConfig): enabled,
 *  ".shepherd/docs", all three kinds. */
export interface DocsConfig {
  enabled: boolean;
  /** Repo-relative docset directory (validated: relative, no ".." segments). */
  dir: string;
  /** Required docset kinds — validated subset of DocKind, non-empty, no duplicates. */
  require: DocKind[];
}

/** `tdd` config section: whether TDD workflow enforcement is on. When enabled,
 *  the agent is instructed to write tests BEFORE code, then write code to pass
 *  those tests, and on test failure fix the code (never modify the tests). */
export interface TddConfig {
  enabled: boolean;
}

/**
 * Deterministic tool policy judged inside runAgentTurn AFTER PreToolUse hooks
 * (so a hook rewrite is judged on its final merged input/resource) and BEFORE
 * the permission gate. `null` = allow; a string = block reason fed back to
 * the model. Only write_file/edit_file paths are judged; writes under the
 * docset directory are never blocked (no deadlock — the agent must be able to
 * fix the docset); non-write tools are never judged (the docs-conformance gate
 * catches source changes made via run_command at verification time).
 */
export interface ToolPolicy {
  judge(tool: string, resource: string): string | null;
}

export interface ShepherdConfig {
  gates: {
    tests?: { command: string; timeoutMs?: number };
    lint?: { command: string; timeoutMs?: number };
    typecheck?: { command: string; timeoutMs?: number };
    build?: { command: string; timeoutMs?: number };
    /** Advanced testing (fuzz/property/mutation) — "where the stack supports it" (design §4).
     *  `kinds` is required at validation; optional here so hand-built configs can be
     *  rejected by the pipeline's runtime guard instead of crashing at the type level. */
    advanced?: { command: string; timeoutMs?: number; kinds?: AdvancedTestKind[] };
    security?: { enabled: boolean; sast?: string; audit?: string; allowlist?: string[] };
    coverage?: {
      enabled: boolean;
      /** Coverage command (REQUIRED when enabled): produces coverage-summary.json / lcov.info / percentage text. */
      command?: string;
      timeoutMs?: number;
      /** Overall line-coverage threshold, 0–100. */
      minOverall?: number;
      /** Diff (changed-lines) coverage threshold, 0–100; requires lcov.info + a base ref. */
      minDiff?: number;
    };
    aiReview?: { enabled: boolean; criteria?: string[]; provider?: string };
    /** Opt-in: draft property-based tests for the change; never runs them. */
    propertyGeneration?: { enabled: boolean; maxProperties?: number };
    /** On unless `enabled: false`: holds changes that could weaken the tests. */
    testIntegrity?: { enabled: boolean };
    /** Opt-in: break changed lines and require the tests to notice. */
    testProof?: { enabled: boolean; maxMutants?: number };
    /** Runtime verification — launch the real app, drive probes, observe output (thesis implication 1). */
    runtime?: RuntimeGateConfig;
  };
  /** Run-level hooks (M4): pre-gate can block the run, post-gate annotates.
   *  Tool-level hooks (Claude Code-compatible): preToolUse gates every agent
   *  tool call (fail-closed, optional `matcher` scoping), postToolUse feeds
   *  back after execution. Stop hooks (C5): fire when an agent turn completes
   *  — a block feeds the reason back and continues the turn (bounded). */
  hooks?: {
    preGate?: HookEntry[];
    postGate?: HookEntry[];
    preToolUse?: HookEntry[];
    postToolUse?: HookEntry[];
    stop?: HookEntry[];
  };
  sandbox?: SandboxConfig;
  enforcement?: EnforcementMode;
  /** Docs-driven development enforcement (spec docs-driven-development):
   *  docset validation, source/test write blocking while the docset is
   *  incomplete, the mandated docs-conformance gate stage, docs-first prompts.
   *  Hand-built configs may omit it (treated as not enabled); loadConfig
   *  always fills the defaults via defaultConfig(). */
  docs?: DocsConfig;
  /** TDD workflow enforcement (spec tdd-mode): when enabled, the agent is
   *  instructed to write tests BEFORE code, then write code to pass those
   *  tests, and on test failure fix the code (never modify the tests). */
  tdd?: TddConfig;
  permissions: PermissionRule[];
  autoMode?: AutoModeConfig;
  /** Interactive chat settings. */
  chat?: { turnTimeoutMs?: number; verify?: boolean };
  fixLoop: FixLoopConfig;
  /** Autonomous runner bounds (`shepherd task "<goal>"`) — always present, defaults filled by defaultConfig(). */
  task: TaskConfig;
  /**
   * Back-pressure sizing (thesis implication 10): "The constraint on a factory
   * is not how many agents can run, it is how many decisions can be pending
   * your judgment at once." perTurn caps sub-agent fan-out per user turn
   * (default 3 when unset).
   */
  fanOut?: { perTurn?: number };
  approvers: string[]; // override approvers (PRGate pattern)
  /** Globs; a change to a matching file sends an otherwise passing run to a person. */
  sensitivePaths?: string[];
  providers: Record<string, ProviderEntryConfig>;
  /** Honoured only from ~/.shepherd.yaml (see providers/localModels.ts). */
  localModels?: Record<string, LocalModelConfig>; // BYOK / OpenAI-compatible servers
  defaultProvider?: string;
  defaultModel?: string;
  /**
   * D7: TUI color theme — display-only, affects the interactive chat surface
   * alone. "default" is today's palette (cyan/green/red/yellow/magenta);
   * "colorblind" swaps the CVD-confused green/red pair (success -> blue,
   * error -> redBright). `/theme` in the TUI switches for the session only;
   * set this key to persist. NO_COLOR in the environment overrides both and
   * forces monochrome. Omitted = "default".
   */
  theme?: "default" | "colorblind";
  /**
   * C8: per-model pricing (USD per million tokens) — the ONLY source of the
   * dollar estimates `/cost` renders. Keyed by model id; unpriced models show
   * tokens only. No built-in table ships — the user maintains this.
   */
  pricing?: Record<string, ModelPricing>;
  /** MCP servers (M6) exposed to the interactive chat surface as tools. */
  mcpServers?: Record<string, McpServerConfig>;
  /**
   * D2: stdio language servers powering the `lsp_diagnostics` tool — routed
   * by extension, started lazily on the first file sent to them. Unconfigured
   * (or all-disabled) = the tool is absent by construction (fail-closed).
   */
  lspServers?: Record<string, LspServerConfig>;
  /**
   * D4: config-declared in-process plugin modules contributing agent tools —
   * their tools ride the same extraTools channel as MCP/LSP (precedence
   * workspace > MCP > LSP > plugins). Unconfigured (or all-disabled) = the tools
   * are absent by construction (fail-closed). User-trusted: plugins run
   * in-process with the harness's full privileges (no in-process sandbox).
   */
  plugins?: Record<string, PluginSpec>;
  /**
   * C11: notifications — optional terminal bell (`\x07`) and/or an external
   * command invoked with hooks-shaped JSON on stdin when approval is needed, a
   * turn completes, or a background job finishes. Interactive chat only;
   * unconfigured = inactive by absence. Inform-only: exit codes never decide.
   */
  notifications?: { bell?: boolean; command?: string };
}