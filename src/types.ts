/**
 * Shepherd core domain types — plain tagged unions (no Effect-TS; concepts
 * from OpenCode/Codex/Crush transfer without their libraries).
 *
 * Architecture: docs/design.md. Reverse-engineering sources: research/analysis/*.md
 */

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
  | "ai-review"
  | "advanced-tests";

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

// ── Permissions (policy-as-config; unattended ask→deny) ──────────────────

export type PermissionEffect = "allow" | "deny" | "ask";

/** Ordered ruleset, last-match-wins (OpenCode permission.ts semantics). */
export interface PermissionRule {
  action: string; // tool name: "read_file" | "write_file" | "edit_file" | "run_command" | "*"
  resource?: string; // prefix: command prefix ("bun test") or path prefix ("src/", "tests/")
  effect: PermissionEffect;
}

export type PermissionDecision =
  | { effect: "allow"; rule: PermissionRule }
  | { effect: "deny"; rule: PermissionRule; feedback: string } // CorrectedError-style
  | { effect: "ask"; degradedTo: "deny"; reason: "unattended" };

// ── Hooks (Claude Code-compatible substrate) ─────────────────────────────

export type HookDecision = "allow" | "deny" | "ask";

export interface PreToolUseOutcome {
  shouldBlock: boolean;
  decision?: HookDecision;
  /** hooks may rewrite tool input (shallow-merge JSON patch) */
  updatedInput?: unknown;
  reason?: string;
}

export interface PostToolUseOutcome {
  shouldBlock: boolean;
  /** injected into model context */
  additionalContexts?: string[];
  /** fed back to the model — the self-correction channel */
  feedbackMessage?: string;
}

/** Stop-hook gating: block "done" until the gate passes (Codex stop.rs). */
export interface StopOutcome {
  shouldStop: boolean;
  shouldBlock: boolean;
  blockReason?: string;
  continuationFragments?: string[];
}

// ── Run-level hooks (M4 — Claude Code-compatible gate substrate) ─────────

/** Hook events around a gate run: pre-gate can block, post-gate annotates. */
export type HookEventId = "pre-gate" | "post-gate";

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
}

// ── Durable session/event store ──────────────────────────────────────────

export type SessionEvent =
  | { type: "gate.started"; runId: string; prNumber?: number; headSha: string; at: string }
  | { type: "gate.stage"; runId: string; stage: GateStageId; at: string }
  | { type: "gate.evidence"; runId: string; evidence: Evidence; at: string }
  | { type: "model.step"; runId: string; sessionId: string; at: string }
  | { type: "tool.call"; runId: string; tool: string; at: string }
  | { type: "tool.result"; runId: string; tool: string; ok: boolean; at: string }
  | { type: "fix.iteration"; runId: string; n: number; at: string }
  /** One hook command's outcome (design §1 — Claude Code-compatible protocol). */
  | {
      type: "hook";
      runId: string;
      event: HookEventId;
      command: string;
      decision: HookDecisionResult;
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
}

// ── Sandbox ──────────────────────────────────────────────────────────────

export type SandboxMode = "docker" | "local";
export type SandboxNetwork = "none" | "allow";

/**
 * Gate execution isolation. `docker` mounts the workspace at /workspace,
 * runs `sh -c <command>` in a throwaway container, and (by default) cuts
 * the network. `local` runs directly on the (ephemeral) CI runner — for
 * development and trusted repos only.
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

// ── Config (.shepherd.yaml) ──────────────────────────────────────────────

export interface ShepherdConfig {
  gates: {
    tests?: { command: string; timeoutMs?: number };
    lint?: { command: string; timeoutMs?: number };
    typecheck?: { command: string; timeoutMs?: number };
    build?: { command: string; timeoutMs?: number };
    /** Advanced testing (fuzz/property/mutation) — "where the stack supports it" (design §4). */
    advanced?: { command: string; timeoutMs?: number };
    security?: { enabled: boolean; sast?: string; allowlist?: string[] };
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
    aiReview?: { enabled: boolean; criteria?: string[] };
  };
  /** Run-level hooks (M4): pre-gate can block the run, post-gate annotates. */
  hooks?: { preGate?: HookEntry[]; postGate?: HookEntry[] };
  sandbox?: SandboxConfig;
  enforcement?: EnforcementMode;
  permissions: PermissionRule[];
  fixLoop: FixLoopConfig;
  approvers: string[]; // override approvers (PRGate pattern)
  providers: Record<string, { apiKeyEnv?: string; baseUrl?: string }>; // BYOK
  defaultProvider?: string;
  defaultModel?: string;
}