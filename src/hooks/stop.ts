/**
 * Stop-hook engine (C5) — Claude Code-compatible substrate, sibling of the
 * per-tool hooks in tools.ts and the run-level gate hooks in engine.ts.
 *
 * A stop hook is a shell command configured in `.shepherd.yaml` (hooks.stop).
 * It fires when an agent turn settles "completed" (end_turn / stop_sequence,
 * or the accepted max_tokens text-only truncation) and receives the turn
 * context as JSON on stdin:
 *
 *   { hook_event_name: "Stop", session_id?, stop_hook_active, cwd }
 *
 * `stop_hook_active` is true when this run is a continuation after a previous
 * block — the Claude Code signal a hook uses to avoid infinite loops.
 *
 * Exit protocol (Claude Code parity, with the Shepherd halt extension):
 *   exit 0 = allow (stdout JSON may carry top-level {decision: "block", reason}
 *            — the Claude Code Stop shape, NOT nested under hookSpecificOutput;
 *            malformed / non-object JSON degrades to allow)
 *   exit 2 = block — stderr carries the reason fed back to the model
 *   exit 49 = block (Crush-style halt blocks the completion)
 *   anything else / timeout / spawn failure = NON-BLOCKING error, recorded only
 *
 * Deliberately unlike the fail-closed pre-tool-use hook: a broken stop hook
 * must never stall a turn (Claude Code parity + the post-tool-use advisory
 * precedent). Aggregation across hooks: any block → blocked, first block
 * reason wins; errors never block.
 */

import { runCommand } from "../gates/runner";
import type { RunResult } from "../gates/runner";
import type { HookEntry, SandboxConfig } from "../types";
import { DEFAULT_HOOK_TIMEOUT_MS } from "./engine";
import { boundedContext, parseHookJson } from "./tools";

/** Everything a stop-hook run needs: entries plus the caller's execution context. */
export interface StopHookConfig {
  entries: HookEntry[];
  /** Workspace root — hooks run here, under the caller's sandbox. */
  cwd: string;
  sandbox: SandboxConfig;
  /** Progress narration (defaults to silent; audit travels via SessionEvents). */
  log?: (msg: string) => void;
}

/** One hook command's outcome — decision ⊂ SessionEvent hook decision union ("block" is C5). */
export interface StopHookResult {
  command: string;
  decision: "allow" | "block" | "error";
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  outputExcerpt?: string;
  error?: string;
}

export interface StopHookRun {
  /** True when at least one hook blocked the completion. */
  blocked: boolean;
  /** First block reason (bounded) — fed back to the model when blocked. */
  blockReason?: string;
  /** Per-command outcomes (for hook SessionEvents), in configured order. */
  results: StopHookResult[];
}

export interface StopHookContext {
  sessionId?: string;
  /** True when this run is a continuation after a previous block. */
  stopHookActive: boolean;
}

interface StopHookEffect {
  decision: "allow" | "block" | "error";
  reason?: string;
}

/** Map one hook's RunResult to its effect — exit-code protocol first, JSON on exit 0. */
function classifyStopHook(run: RunResult): StopHookEffect {
  if (run.error !== undefined) return { decision: "error", reason: run.error };
  if (run.timedOut) return { decision: "error", reason: "hook timed out" };
  if (run.exitCode === 0) {
    // Claude Code Stop JSON: top-level {decision: "block", reason}. Anything
    // else (absent, malformed, non-object, decision !== "block") allows.
    const json = parseHookJson(run.stdout);
    if (json === null) return { decision: "allow" };
    if (json["decision"] !== "block") return { decision: "allow" };
    const rawReason = typeof json["reason"] === "string" ? json["reason"].trim() : "";
    return { decision: "block", ...(rawReason !== "" ? { reason: boundedContext(rawReason) } : {}) };
  }
  if (run.exitCode === 2) {
    const reason = run.stderr.trim();
    return { decision: "block", ...(reason !== "" ? { reason: boundedContext(reason) } : {}) };
  }
  if (run.exitCode === 49) {
    // Crush-style halt: in stop context a halt blocks the completion.
    const reason = run.stderr.trim();
    return { decision: "block", reason: reason !== "" ? boundedContext(reason) : "hook signalled halt (exit 49)" };
  }
  return { decision: "error", reason: boundedContext(`hook exited unexpectedly (exit ${String(run.exitCode)})`) };
}

/**
 * Run every configured stop hook once the turn is about to settle
 * "completed". Non-blocking errors: errored / timed-out / unexpected-exit
 * hooks are recorded but never block — the aggregate only blocks on an
 * explicit block decision.
 */
export async function runStopHooks(context: StopHookContext, config: StopHookConfig): Promise<StopHookRun> {
  const log = config.log ?? (() => {});
  const stdinData = JSON.stringify({
    hook_event_name: "Stop",
    ...(context.sessionId !== undefined ? { session_id: context.sessionId } : {}),
    stop_hook_active: context.stopHookActive,
    cwd: config.cwd,
  });

  const results: StopHookResult[] = [];
  let blocked = false;
  let blockReason = "";

  for (const entry of config.entries) {
    log(`▶ hook stop: ${entry.command}`);
    const run = await runCommand(entry.command, {
      sandbox: config.sandbox,
      timeoutMs: entry.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS,
      cwd: config.cwd,
      stdinData,
    });
    const effect = classifyStopHook(run);
    results.push({
      command: entry.command,
      decision: effect.decision,
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      durationMs: run.durationMs,
      ...(run.output !== "" ? { outputExcerpt: run.output } : {}),
      ...(run.error !== undefined ? { error: run.error } : {}),
    });
    const code = run.exitCode !== null ? ` (exit ${run.exitCode})` : "";
    log(`  hook stop: ${effect.decision}${code} · ${run.durationMs}ms`);

    if (effect.decision === "block") {
      blocked = true;
      if (blockReason === "") blockReason = effect.reason ?? "Stop hook blocked completion";
    }
    // "error" is recorded only — a broken stop hook never blocks a turn (C5).
  }

  return {
    blocked,
    ...(blocked ? { blockReason } : {}),
    results,
  };
}