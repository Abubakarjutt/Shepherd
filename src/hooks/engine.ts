/**
 * Run-level hook engine (design §1, M4) — Claude Code-compatible substrate.
 *
 * A hook is a shell command configured in `.shepherd.yaml`. It receives the
 * run context as JSON on stdin and decides by exit code, exactly like Claude
 * Code hooks:
 *
 *   exit 0  = allow          exit 2  = deny/block   (stderr carries the reason)
 *   exit 49 = halt  (Crush)  anything else / timeout / spawn failure = error
 *
 * Aggregation across multiple hooks: halt > deny > error > allow.
 * `pre-gate` hooks run before the gates — deny fails the run, halt/error
 * route to a human (a policy check that could not run is never a silent
 * pass). `post-gate` hooks run after the verdict — annotation only, they
 * never change the terminal event.
 */

import { runCommand } from "../gates/runner";
import type { HookDecisionResult, HookEntry, HookEventId, SandboxConfig } from "../types";

/** Hooks are quick policy checks — a hanging hook must not stall the gate for 10 min. */
export const DEFAULT_HOOK_TIMEOUT_MS = 60_000;

/** JSON context handed to every hook on stdin (bounded — never the full diff/evidence). */
export interface HookContext {
  event: HookEventId;
  runId: string;
  cwd: string;
  headSha: string;
  prNumber?: number;
  /** post-gate only: the verdict the hooks annotate. */
  verdict?: string;
  evidenceCount?: number;
}

export interface HookResult {
  command: string;
  decision: HookDecisionResult;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  outputExcerpt?: string;
  error?: string;
}

export interface HookRunOutcome {
  /** Aggregated decision across all hooks: halt > deny > error > allow. */
  decision: HookDecisionResult;
  results: HookResult[];
  totalDurationMs: number;
}

function decisionForExit(exitCode: number | null, timedOut: boolean): HookDecisionResult {
  if (timedOut) return "error";
  if (exitCode === 0) return "allow";
  if (exitCode === 2) return "deny";
  if (exitCode === 49) return "halt";
  return "error";
}

export function aggregateHookDecisions(decisions: HookDecisionResult[]): HookDecisionResult {
  if (decisions.includes("halt")) return "halt";
  if (decisions.includes("deny")) return "deny";
  if (decisions.includes("error")) return "error";
  return "allow";
}

/** Run every hook for one event, in order, under the configured sandbox. */
export async function runHooks(
  event: HookEventId,
  entries: HookEntry[],
  context: Omit<HookContext, "event">,
  sandbox: SandboxConfig,
  log: (msg: string) => void,
): Promise<HookRunOutcome> {
  const stdinData = JSON.stringify({ ...context, event });
  const results: HookResult[] = [];
  let totalDurationMs = 0;

  for (const entry of entries) {
    log(`▶ hook ${event}: ${entry.command}`);
    const run = await runCommand(entry.command, {
      sandbox,
      timeoutMs: entry.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS,
      cwd: context.cwd,
      stdinData,
    });
    totalDurationMs += run.durationMs;
    const decision: HookDecisionResult =
      run.error !== undefined ? "error" : decisionForExit(run.exitCode, run.timedOut);
    const result: HookResult = {
      command: entry.command,
      decision,
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      durationMs: run.durationMs,
      ...(run.output !== "" ? { outputExcerpt: run.output } : {}),
      ...(run.error !== undefined ? { error: run.error } : {}),
    };
    results.push(result);
    const code = run.exitCode !== null ? ` (exit ${run.exitCode})` : "";
    log(`  hook ${event}: ${decision}${code} · ${run.durationMs}ms`);
  }

  return { decision: aggregateHookDecisions(results.map((r) => r.decision)), results, totalDurationMs };
}