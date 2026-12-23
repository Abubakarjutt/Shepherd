/**
 * C8 cost tracking — a process-local per-model token usage ledger plus honest
 * cost estimation (spec .shepherd/specs/cost-tracking.md).
 *
 * The harness refuses to ship a built-in price table: prices change, and
 * invented numbers are lies. Dollar figures come ONLY from the user's
 * `pricing:` config (USD per million tokens); every dollar is labeled "est.".
 * Cache tokens with no configured cache price are reported but EXCLUDED from
 * the estimate, and the exclusion is stated instead of silently
 * under-reporting. A model with no pricing entry shows tokens only
 * ("not priced").
 *
 * Billing is fact (R6): the ledger is process-local and never persisted;
 * reset() (/clear) and rewind PRESERVE it (discarded turns were still
 * billed), while a resumed session starts fresh accounting (no log markers —
 * persistence.ts is untouched). The /cost rendering is a PURE formatter
 * (costReportLines) so the TUI surface is unit-testable without a pty.
 */

import type { ModelPricing } from "../types";

/** Token totals for ONE model (R1) — accumulated per provider step. */
export interface ModelTokens {
  /** Provider steps noted under this model. */
  steps: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * One /cost row (R4): a model's tokens paired with the estimate computed
 * from the user's pricing table (R2). `estimate === null` = the model has no
 * pricing entry ("not priced"); `cacheExcluded` = cache tokens exist but no
 * cache price is configured — reported, excluded from the dollar total,
 * flagged in the report instead of silently under-reporting.
 */
export interface CostRow {
  model: string;
  tokens: ModelTokens;
  /** USD estimate over the priced components; null when the model is unpriced. */
  estimate: number | null;
  /** True when cache tokens are excluded from the estimate for lack of a cache price. */
  cacheExcluded: boolean;
}

/**
 * The usage shape the ledger consumes — Anthropic BetaUsage, with the fields
 * it reads optional so a partial or foreign-provider report never throws.
 */
export interface UsageReport {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

/** Clamp a provider-reported count: missing / non-finite / negative → 0 (never throws). */
function safeCount(v: number | null | undefined): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
}

/**
 * Process-local per-model usage ledger (R1). Keyed by the provider's CURRENT
 * model string at note time — a /model hot-swap starts a separate entry.
 * Never throws, never persists, never resets (billing is fact — R6).
 */
export class UsageLedger {
  private models = new Map<string, ModelTokens>();

  /** Note one provider step's usage under `model`. Never throws. */
  note(model: string, usage: UsageReport): void {
    const entry = this.models.get(model) ?? { steps: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    entry.steps += 1;
    entry.input += safeCount(usage.input_tokens);
    entry.output += safeCount(usage.output_tokens);
    entry.cacheRead += safeCount(usage.cache_read_input_tokens);
    entry.cacheWrite += safeCount(usage.cache_creation_input_tokens);
    this.models.set(model, entry);
  }

  /** Per-model rows in first-seen order (deterministic for the report). The
   *  token counts are copies — the report can never mutate the ledger. */
  entries(): Array<{ model: string; tokens: ModelTokens }> {
    return [...this.models.entries()].map(([model, tokens]) => ({ model, tokens: { ...tokens } }));
  }

  isEmpty(): boolean {
    return this.models.size === 0;
  }
}

/**
 * Honest estimate (R2): dollars ONLY from the user's pricing table, over the
 * priced components. No pricing entry → estimate null ("not priced"). Cache
 * tokens with no cache price are EXCLUDED and flagged via `cacheExcluded`.
 * Never throws.
 */
export function estimateModelCost(
  tokens: ModelTokens,
  pricing: ModelPricing | undefined,
): { estimate: number | null; cacheExcluded: boolean } {
  if (pricing === undefined) return { estimate: null, cacheExcluded: false };
  let estimate = 0;
  estimate += (tokens.input * pricing.inputPerMTok) / 1_000_000;
  estimate += (tokens.output * pricing.outputPerMTok) / 1_000_000;
  let cacheExcluded = false;
  if (pricing.cacheReadPerMTok !== undefined) {
    estimate += (tokens.cacheRead * pricing.cacheReadPerMTok) / 1_000_000;
  } else if (tokens.cacheRead > 0) {
    cacheExcluded = true; // reported but excluded — the report states this
  }
  if (pricing.cacheWritePerMTok !== undefined) {
    estimate += (tokens.cacheWrite * pricing.cacheWritePerMTok) / 1_000_000;
  } else if (tokens.cacheWrite > 0) {
    cacheExcluded = true;
  }
  return { estimate, cacheExcluded };
}

/**
 * Token count → compact string (R7): 999 / 1.2k / 3.4M — one decimal for
 * k/M, trailing ".0" stripped. Never throws; non-finite or negative → "0".
 */
export function formatTokenCount(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "0";
  if (n < 1000) return String(Math.floor(n));
  if (n < 1_000_000) return `${trimDecimal(n / 1000)}k`;
  return `${trimDecimal(n / 1_000_000)}M`;
}

/** 1.2 → "1.2"; 1.0 → "1" (strip a trailing ".0"). */
function trimDecimal(v: number): string {
  const s = v.toFixed(1);
  return s.endsWith(".0") ? s.slice(0, -2) : s;
}

/**
 * Dollar amount → string (R7): ≥ $1 → 2 decimals ($12.34); < $1 → up to 4
 * decimals with trailing zeros stripped ($0.5, $0.0043); zero — or an amount
 * that rounds to zero within 4 decimals — → "$0.00". Never throws; non-finite
 * or negative → "$0.00".
 */
export function formatCost(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "$0.00";
  if (n >= 1) return `$${n.toFixed(2)}`;
  if (n === 0) return "$0.00";
  let s = n.toFixed(4);
  if (s === "0.0000") return "$0.00"; // rounds to zero — nothing to show
  s = s.replace(/0+$/, "");
  if (s.endsWith(".")) s += "0";
  return `$${s}`;
}

/** The token-breakdown segment shared by model rows and the totals row. */
function tokenSegment(t: ModelTokens): string {
  const steps = `${t.steps} step${t.steps === 1 ? "" : "s"}`;
  return `${steps} · in ${formatTokenCount(t.input)} · out ${formatTokenCount(t.output)} · cache-read ${formatTokenCount(t.cacheRead)} · cache-write ${formatTokenCount(t.cacheWrite)}`;
}

/**
 * /cost rendering (R4) — a PURE formatter, deterministic and never throwing,
 * so the interactive surface is unit-testable without a pty (the same pattern
 * as the todo-panel helpers). Shapes: empty ledger says so plainly; priced
 * models carry "est. $X"; unpriced models say "not priced"; a row whose cache
 * tokens are excluded states the exclusion; when NOTHING is priced, a
 * pricing-status note points at the `pricing:` config section.
 */
export function costReportLines(rows: readonly CostRow[]): string[] {
  if (rows.length === 0) {
    return ["No provider usage recorded yet — run a turn, then /cost again."];
  }
  const lines: string[] = [];
  for (const row of rows) {
    const cost = row.estimate === null ? "not priced" : `est. ${formatCost(row.estimate)}`;
    lines.push(`  ${row.model}: ${tokenSegment(row.tokens)} · ${cost}`);
    if (row.cacheExcluded) {
      lines.push("    (cache tokens excluded from the estimate — no cache pricing configured)");
    }
  }
  const totalSteps = rows.reduce((sum, r) => sum + r.tokens.steps, 0);
  const totals: ModelTokens = {
    steps: totalSteps,
    input: rows.reduce((sum, r) => sum + r.tokens.input, 0),
    output: rows.reduce((sum, r) => sum + r.tokens.output, 0),
    cacheRead: rows.reduce((sum, r) => sum + r.tokens.cacheRead, 0),
    cacheWrite: rows.reduce((sum, r) => sum + r.tokens.cacheWrite, 0),
  };
  const anyPriced = rows.some((r) => r.estimate !== null);
  const totalCost = rows.reduce((sum, r) => sum + (r.estimate ?? 0), 0);
  const total = anyPriced ? `est. ${formatCost(totalCost)}` : "not priced";
  lines.push(`  total: ${tokenSegment(totals)} · ${total}`);
  if (!anyPriced) {
    lines.push("  no pricing configured — add a pricing: section to .shepherd.yaml for dollar estimates");
  }
  return lines;
}