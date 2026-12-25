/**
 * Fix-loop guards (Crush StopWhen-style): repeated-tool-call windows, token
 * budget, wall-clock timeout. A stuck agent must stop the loop — not burn the
 * CI budget forever.
 */

import type { FixLoopConfig } from "../types";

export interface GuardCheck {
  ok: boolean;
  reason?: string;
}

/**
 * New-work tokens in one usage report: input + cache-creation + output.
 * cache_read tokens are discounted re-reads and are EXCLUDED, so budgets
 * reflect new work rather than prompt-cache churn. Shared by LoopGuards
 * (per-turn/loop budgets) and the task runner's cross-turn accounting.
 */
export function usageTokens(usage: {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number | null;
}): number {
  return usage.input_tokens + usage.output_tokens + (usage.cache_creation_input_tokens ?? 0);
}

export interface GuardClock {
  /** Running total of time spent waiting for a person; it does not count. */
  waited?: () => number;
  /** What to say when time runs out. */
  reason?: (limitMs: number) => string;
}

export class LoopGuards {
  private readonly config: Pick<FixLoopConfig, "loopWindow" | "loopMaxRepeats" | "tokenBudget" | "wallClockTimeoutMs">;
  private readonly startedAt: number;
  private readonly fingerprints: string[] = [];
  private tokensUsed = 0;
  private readonly clock: GuardClock;
  private readonly waitedBefore: number;

  constructor(config: FixLoopConfig, startedAt: number = Date.now(), clock: GuardClock = {}) {
    this.config = config;
    this.startedAt = startedAt;
    this.clock = clock;
    this.waitedBefore = clock.waited?.() ?? 0;
  }

  tokensSoFar(): number {
    return this.tokensUsed;
  }

  /**
   * Track a tool-call fingerprint (tool name + JSON of the input). Stop when
   * the same call repeats `loopMaxRepeats` times within the last `loopWindow`
   * calls — the agent is circling.
   */
  noteToolCall(fingerprint: string): GuardCheck {
    this.fingerprints.push(fingerprint);
    if (this.fingerprints.length > this.config.loopWindow) {
      this.fingerprints.splice(0, this.fingerprints.length - this.config.loopWindow);
    }
    let count = 0;
    for (const fp of this.fingerprints) {
      if (fp === fingerprint) count++;
    }
    if (count >= this.config.loopMaxRepeats) {
      return {
        ok: false,
        reason: `tool call repeated ${count} times within the last ${this.config.loopWindow} calls — stopping fix loop (agent is stuck)`,
      };
    }
    return { ok: true };
  }

  /**
   * Track usage. The budget counts input + cache-creation + output tokens;
   * cache_read tokens are discounted re-reads and are EXCLUDED, so the budget
   * reflects new work rather than prompt-cache churn.
   */
  noteUsage(usage: { input_tokens: number; output_tokens: number; cache_creation_input_tokens?: number | null }): GuardCheck {
    this.tokensUsed += usageTokens(usage);
    const budget = this.config.tokenBudget;
    if (budget !== undefined && this.tokensUsed > budget) {
      return { ok: false, reason: `token budget exceeded (${this.tokensUsed} > ${budget}) — stopping fix loop` };
    }
    return { ok: true };
  }

  /** Wall-clock timeout measured from loop construction. */
  checkWallClock(): GuardCheck {
    const limit = this.config.wallClockTimeoutMs;
    const waited = (this.clock.waited?.() ?? 0) - this.waitedBefore;
    if (limit !== undefined && Date.now() - this.startedAt - waited > limit) {
      return { ok: false, reason: this.clock.reason?.(limit) ?? `wall-clock timeout (${limit}ms) — stopping fix loop` };
    }
    return { ok: true };
  }
}

/** Stable fingerprint for repeated-call detection: tool name + JSON of the input. */
export function toolCallFingerprint(name: string, input: unknown): string {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(input);
  } catch {
    serialized = undefined;
  }
  return `${name}:${serialized ?? String(input)}`;
}