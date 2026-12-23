/**
 * C8 cost-tracking tests — ledger accumulation (multiple steps, per-model
 * keying across a /model hot-swap, malformed-usage clamping, copy isolation),
 * estimate math (priced components exact, cache tokens excluded + flagged when
 * cache pricing is missing, included when priced, zero-cache never flags),
 * formatting helpers (999 / 1.2k / 3.4M token counts; ≥$1 2-decimals vs <$1
 * up-to-4-decimals dollar amounts; never-throws edge cases), costReportLines
 * (empty ledger / priced / unpriced / exclusion note / mixed totals), config
 * pricing validation (fail-closed ConfigError, valid parse, template comment,
 * YAML round-trip), and session wiring (MockProvider usage grows the ledger,
 * costUsage() structure, reset PRESERVES the ledger, pricing option reaches
 * the session, print-mode shape reports tokens only). MockProvider only —
 * zero live API calls.
 */
import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatSession } from "../src/chat/session";
import { UsageLedger, estimateModelCost, formatTokenCount, formatCost, costReportLines, type CostRow, type ModelTokens } from "../src/chat/cost";
import { CONFIG_TEMPLATE, ConfigError, loadConfig, validateConfig } from "../src/config";
import type { Provider, ProviderStepResult } from "../src/providers/types";
import { MockProvider, mockMessage, mockUsage } from "./mockProvider";

const root = mkdtempSync(join(tmpdir(), "shepherd-cost-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A provider mock reporting a DIFFERENT model string — the ledger keys by
 *  the provider's CURRENT model, so a hot-swap starts a separate entry (R1). */
function altMock(model: string): Provider {
  return {
    name: "alt",
    model,
    async step(): Promise<ProviderStepResult> {
      return { message: mockMessage({ model, usage: mockUsage({ input_tokens: 7 }) }) };
    },
  };
}

const tokens = (over: Partial<ModelTokens> = {}): ModelTokens => ({
  steps: 1,
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  ...over,
});

// ── UsageLedger ─────────────────────────────────────────────────────────

test("ledger: accumulates steps + tokens per model, first-seen order", () => {
  const ledger = new UsageLedger();
  expect(ledger.isEmpty()).toBe(true);
  ledger.note("claude-opus-5-5", mockUsage({ input_tokens: 100, output_tokens: 50 }));
  ledger.note(
    "claude-opus-5-5",
    mockUsage({ input_tokens: 200, output_tokens: 80, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 }),
  );
  ledger.note("claude-haiku-5-5", mockUsage({ input_tokens: 30, output_tokens: 10 }));
  expect(ledger.isEmpty()).toBe(false);
  const entries = ledger.entries();
  expect(entries.map((e) => e.model)).toEqual(["claude-opus-5-5", "claude-haiku-5-5"]);
  expect(entries[0]?.tokens).toEqual({ steps: 2, input: 300, output: 130, cacheRead: 10, cacheWrite: 5 });
  expect(entries[1]?.tokens).toEqual({ steps: 1, input: 30, output: 10, cacheRead: 0, cacheWrite: 0 });
});

test("ledger: malformed usage clamps to 0 — never throws", () => {
  const ledger = new UsageLedger();
  ledger.note("m", {}); // every field missing
  ledger.note("m", {
    input_tokens: -5,
    output_tokens: Number.NaN,
    cache_read_input_tokens: -1,
    cache_creation_input_tokens: Number.POSITIVE_INFINITY,
  });
  expect(ledger.entries()[0]?.tokens).toEqual({ steps: 2, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
});

test("ledger: entries() returns copies — mutating them never touches the ledger", () => {
  const ledger = new UsageLedger();
  ledger.note("m", mockUsage({ input_tokens: 10 }));
  const entries = ledger.entries();
  if (entries[0] !== undefined) entries[0].tokens.input = 999;
  expect(ledger.entries()[0]?.tokens.input).toBe(10);
});

// ── estimateModelCost ───────────────────────────────────────────────────

test("estimate: priced components exact; no pricing entry → null ('not priced')", () => {
  const t = tokens({ input: 1_000_000, output: 500_000 });
  const priced = estimateModelCost(t, { inputPerMTok: 15, outputPerMTok: 75 });
  expect(priced.estimate).toBe(52.5); // 15 + 37.5
  expect(priced.cacheExcluded).toBe(false);
  expect(estimateModelCost(t, undefined)).toEqual({ estimate: null, cacheExcluded: false });
});

test("estimate: cache tokens without a cache price are EXCLUDED + flagged; with a price they count", () => {
  const t = tokens({ input: 100, output: 50, cacheRead: 200, cacheWrite: 100 });
  const excluded = estimateModelCost(t, { inputPerMTok: 15, outputPerMTok: 75 });
  expect(excluded.cacheExcluded).toBe(true);
  expect(excluded.estimate).toBeCloseTo((100 * 15 + 50 * 75) / 1_000_000, 12); // cache contributes nothing
  const included = estimateModelCost(t, {
    inputPerMTok: 15,
    outputPerMTok: 75,
    cacheReadPerMTok: 1.5,
    cacheWritePerMTok: 18.75,
  });
  expect(included.cacheExcluded).toBe(false);
  expect(included.estimate).toBeCloseTo((100 * 15 + 50 * 75 + 200 * 1.5 + 100 * 18.75) / 1_000_000, 12);
});

test("estimate: zero cache tokens never flag the exclusion; zero pricing is legal (free/local)", () => {
  const t = tokens({ input: 10, output: 5 });
  const noCache = estimateModelCost(t, { inputPerMTok: 15, outputPerMTok: 75 });
  expect(noCache.cacheExcluded).toBe(false);
  expect(noCache.estimate).toBeCloseTo((10 * 15 + 5 * 75) / 1_000_000, 12);
  const free = estimateModelCost(tokens({ input: 500 }), { inputPerMTok: 0, outputPerMTok: 0 });
  expect(free.estimate).toBe(0);
  expect(free.cacheExcluded).toBe(false);
});

// ── formatting helpers ──────────────────────────────────────────────────

test("formatTokenCount: 999 / 1.2k / 3.4M; invalid → '0'", () => {
  expect(formatTokenCount(0)).toBe("0");
  expect(formatTokenCount(999)).toBe("999");
  expect(formatTokenCount(1000)).toBe("1k");
  expect(formatTokenCount(1200)).toBe("1.2k");
  expect(formatTokenCount(1500)).toBe("1.5k");
  expect(formatTokenCount(999_999)).toBe("1000k"); // rounds up at the k/M boundary
  expect(formatTokenCount(1_000_000)).toBe("1M");
  expect(formatTokenCount(3_400_000)).toBe("3.4M");
  expect(formatTokenCount(-5)).toBe("0");
  expect(formatTokenCount(Number.NaN)).toBe("0");
  expect(formatTokenCount(Number.POSITIVE_INFINITY)).toBe("0");
});

test("formatCost: ≥$1 → 2 decimals; <$1 → up to 4 with trailing zeros stripped; invalid → $0.00", () => {
  expect(formatCost(0)).toBe("$0.00");
  expect(formatCost(0.5)).toBe("$0.5");
  expect(formatCost(0.0043)).toBe("$0.0043");
  expect(formatCost(0.125)).toBe("$0.125");
  expect(formatCost(0.00001)).toBe("$0.00"); // rounds to zero within 4 decimals
  expect(formatCost(1)).toBe("$1.00");
  expect(formatCost(12.5)).toBe("$12.50");
  expect(formatCost(-1)).toBe("$0.00");
  expect(formatCost(Number.NaN)).toBe("$0.00");
});

// ── costReportLines ─────────────────────────────────────────────────────

test("report: empty ledger says so plainly", () => {
  expect(costReportLines([])).toEqual(["No provider usage recorded yet — run a turn, then /cost again."]);
});

test("report: priced row + totals row carry 'est.'", () => {
  const rows: CostRow[] = [
    { model: "claude-opus-5-5", tokens: tokens({ steps: 2, input: 1500, output: 300 }), estimate: 0.045, cacheExcluded: false },
  ];
  expect(costReportLines(rows)).toEqual([
    "  claude-opus-5-5: 2 steps · in 1.5k · out 300 · cache-read 0 · cache-write 0 · est. $0.045",
    "  total: 2 steps · in 1.5k · out 300 · cache-read 0 · cache-write 0 · est. $0.045",
  ]);
});

test("report: unpriced model shows tokens only + the pricing-status note", () => {
  const rows: CostRow[] = [
    { model: "local-model", tokens: tokens({ input: 10, output: 5 }), estimate: null, cacheExcluded: false },
  ];
  const lines = costReportLines(rows);
  expect(lines[0]).toBe("  local-model: 1 step · in 10 · out 5 · cache-read 0 · cache-write 0 · not priced");
  expect(lines[1]).toBe("  total: 1 step · in 10 · out 5 · cache-read 0 · cache-write 0 · not priced");
  expect(lines[2]).toBe("  no pricing configured — add a pricing: section to .shepherd.yaml for dollar estimates");
});

test("report: cache-excluded row states the exclusion explicitly", () => {
  const rows: CostRow[] = [
    {
      model: "m",
      tokens: tokens({ input: 1000, output: 500, cacheRead: 200 }),
      estimate: 0.125, // (1000*100 + 500*50)/1e6 — cache excluded
      cacheExcluded: true,
    },
  ];
  const lines = costReportLines(rows);
  expect(lines[0]).toBe("  m: 1 step · in 1k · out 500 · cache-read 200 · cache-write 0 · est. $0.125");
  expect(lines[1]).toBe("    (cache tokens excluded from the estimate — no cache pricing configured)");
  expect(lines[2]).toBe("  total: 1 step · in 1k · out 500 · cache-read 200 · cache-write 0 · est. $0.125");
});

test("report: mixed priced + unpriced rows — totals sum the priced estimates only, no status note", () => {
  const rows: CostRow[] = [
    { model: "priced-model", tokens: tokens({ input: 100, output: 50 }), estimate: 1.5, cacheExcluded: false },
    { model: "unpriced-model", tokens: tokens({ input: 999, output: 10 }), estimate: null, cacheExcluded: false },
  ];
  const lines = costReportLines(rows);
  expect(lines[0]).toContain("est. $1.50");
  expect(lines[1]).toContain("not priced");
  // totals: steps 1+1, input 100+999=1099 → 1.1k, estimate sums priced rows only
  expect(lines[2]).toBe("  total: 2 steps · in 1.1k · out 60 · cache-read 0 · cache-write 0 · est. $1.50");
  expect(lines.length).toBe(3); // anyPriced → no pricing-status note
});

// ── config pricing validation ───────────────────────────────────────────

test("config: pricing valid parse — required fields, optional cache fields, zero = free", () => {
  const c = validateConfig({
    pricing: {
      "claude-opus-5-5": { inputPerMTok: 15, outputPerMTok: 75, cacheReadPerMTok: 1.5, cacheWritePerMTok: 18.75 },
      "local-model": { inputPerMTok: 0, outputPerMTok: 0 },
    },
  });
  expect(c.pricing?.["claude-opus-5-5"]).toEqual({
    inputPerMTok: 15,
    outputPerMTok: 75,
    cacheReadPerMTok: 1.5,
    cacheWritePerMTok: 18.75,
  });
  expect(c.pricing?.["local-model"]).toEqual({ inputPerMTok: 0, outputPerMTok: 0 });
});

test("config: pricing fail-closed — unknown field, non-number, negative, non-finite, missing required → ConfigError", () => {
  expect(() => validateConfig({ pricing: { m: { inputPerMTok: 1, outputPerMTok: 2, bogus: 3 } } })).toThrow(ConfigError);
  expect(() => validateConfig({ pricing: { m: { inputPerMTok: "1", outputPerMTok: 2 } } })).toThrow(/finite number/);
  expect(() => validateConfig({ pricing: { m: { inputPerMTok: -1, outputPerMTok: 2 } } })).toThrow(ConfigError);
  expect(() => validateConfig({ pricing: { m: { inputPerMTok: Number.NaN, outputPerMTok: 2 } } })).toThrow(ConfigError);
  expect(() => validateConfig({ pricing: { m: { inputPerMTok: Number.POSITIVE_INFINITY, outputPerMTok: 2 } } })).toThrow(ConfigError);
  expect(() => validateConfig({ pricing: { m: { outputPerMTok: 2 } } })).toThrow(/inputPerMTok: required/);
  expect(() => validateConfig({ pricing: { m: { inputPerMTok: 1 } } })).toThrow(/outputPerMTok: required/);
  expect(() => validateConfig({ pricing: "nope" })).toThrow(ConfigError); // section not a mapping
  expect(() => validateConfig({ pricing: { m: 5 } })).toThrow(ConfigError); // entry not a mapping
});

test("config: the init template carries the commented pricing example", () => {
  expect(CONFIG_TEMPLATE).toContain("pricing:");
  expect(CONFIG_TEMPLATE).toContain("inputPerMTok");
  expect(CONFIG_TEMPLATE).toContain("outputPerMTok");
});

test("config: pricing YAML round-trip through loadConfig", async () => {
  const p = join(root, "pricing.yaml");
  await writeFile(
    p,
    `gates:
  tests:
    command: "bun test"
pricing:
  claude-opus-5-5:
    inputPerMTok: 15
    outputPerMTok: 75
`,
  );
  const c = loadConfig(p);
  expect(c.pricing?.["claude-opus-5-5"]).toEqual({ inputPerMTok: 15, outputPerMTok: 75 });
});

// ── session wiring ──────────────────────────────────────────────────────

test("session: MockProvider usage grows the ledger; costUsage() pairs tokens with estimates", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage()); // default usage: input 100, output 50
  provider.enqueue(mockMessage({ usage: mockUsage({ input_tokens: 200, cache_read_input_tokens: 20, cache_creation_input_tokens: 5 }) }));
  const session = new ChatSession({
    provider,
    cwd: root,
    pricing: { "claude-opus-5-5": { inputPerMTok: 15, outputPerMTok: 75 } },
  });
  await session.send("hello");
  await session.send("second");
  const rows = session.costUsage();
  expect(rows.length).toBe(1);
  const row = rows[0];
  expect(row?.model).toBe("claude-opus-5-5");
  expect(row?.tokens.steps).toBe(2);
  expect(row?.tokens.input).toBe(300);
  expect(row?.tokens.output).toBe(100);
  expect(row?.tokens.cacheRead).toBe(20);
  expect(row?.tokens.cacheWrite).toBe(5);
  // estimate over the priced components only — cache tokens excluded (no cache pricing)
  expect(row?.estimate).toBeCloseTo((300 * 15 + 100 * 75) / 1_000_000, 12);
  expect(row?.cacheExcluded).toBe(true);
});

test("session: /model hot-swap keys the ledger by the provider's CURRENT model (R1)", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = new ChatSession({ provider, cwd: root });
  await session.send("hello");
  session.setProvider(altMock("claude-haiku-5-5"));
  await session.send("second");
  const rows = session.costUsage();
  expect(rows.map((r) => r.model)).toEqual(["claude-opus-5-5", "claude-haiku-5-5"]);
  expect(rows[0]?.tokens.steps).toBe(1);
  expect(rows[1]?.tokens.steps).toBe(1);
  expect(rows[1]?.tokens.input).toBe(7);
  // no pricing wired → tokens only, estimates null
  expect(rows.every((r) => r.estimate === null)).toBe(true);
});

test("session: reset() (/clear) PRESERVES the ledger — billing is fact (R6)", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = new ChatSession({ provider, cwd: root });
  await session.send("hello");
  expect(session.costUsage().length).toBe(1);
  session.reset();
  expect(session.messages).toEqual([]);
  // the discarded turn was still billed — /cost after /clear shows it
  expect(session.costUsage()[0]?.tokens.steps).toBe(1);
  expect(session.costUsage()[0]?.tokens.input).toBe(100);
});

test("session: print-mode shape — no pricing wired → tokens only, estimate null (R5)", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  // pricing unset — the cmdChatPrint / task-runner session shape
  const session = new ChatSession({ provider, cwd: root });
  await session.send("hello");
  const rows = session.costUsage();
  expect(rows[0]?.model).toBe("claude-opus-5-5");
  expect(rows[0]?.tokens).toEqual({ steps: 1, input: 100, output: 50, cacheRead: 0, cacheWrite: 0 });
  expect(rows[0]?.estimate).toBe(null);
  expect(rows[0]?.cacheExcluded).toBe(false);
});