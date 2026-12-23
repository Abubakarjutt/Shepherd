# cost-tracking: token usage ledger + /cost estimate (C8)

The C feature-parity bucket of the 2026-12-18 gap report names cost/token tracking as not surfaced against Claude Code's `/cost`. The harness already receives provider-reported usage per step (`onUsage` → `recordUsage` anchors the measured context meter), but nothing accumulates it or surfaces it to the user. Prior art grounds the pricing surface: OpenCode carries config-driven cost overrides (USD per million tokens), and Crush keeps per-model pricing metadata feeding cost tracking. This bundle lands the honest version: a per-model token ledger owned by the session, dollar estimates computed ONLY from user-configured pricing, and a `/cost` command. The harness refuses to ship a built-in price table — prices change, and invented numbers are lies.

## Goal

Give `shepherd chat` cost tracking: every provider step's usage is recorded into a process-local per-model ledger, `/cost` renders the token breakdown and — only when pricing is configured in `.shepherd.yaml` — dollar estimates over the priced components, and unpriced models show tokens only. The ledger never guesses, never throws, and never persists; billing is a process-local fact.

## Requirements

- R1: **Per-step usage ledger.** The session owns a `UsageLedger` (new module `src/chat/cost.ts`): each provider step's usage report is noted per model — input, output, cache-read, and cache-write token counts plus a step count — keyed by the provider's CURRENT model string, so a `/model` hot-swap starts a separate entry. Noting happens inside the existing `recordUsage` seam (no new provider surface). Every session that runs turns accumulates — print mode and the task runner build sessions too, so their ledgers grow (harmless numbers); subagent delegates run without a session ledger. The ledger never throws.
- R2: **Honest cost estimation — never invented prices.** Dollar estimates are computed only from the user-configured pricing table: per-model `inputPerMTok` / `outputPerMTok` plus optional `cacheReadPerMTok` / `cacheWritePerMTok`. Only priced components contribute to the estimate; cache tokens with no configured cache price are reported but EXCLUDED from the dollar total, and `/cost` states the exclusion explicitly instead of silently under-reporting. A model with no pricing entry shows tokens only ("not priced"). No built-in price table ships — the config is the only source of dollars, and every dollar figure is labeled "est.".
- R3: **Config `pricing` — closed set, fail-closed.** A new top-level config key `pricing` maps model ids to a closed pricing record (`PRICING_KEYS`); an unknown field, or a non-number / negative / non-finite value → `ConfigError` (the same fail-closed strictness as every other config section). The generated config template carries a commented example.
- R4: **`/cost` command.** Interactive TUI only, dispatching while idle (the `/checkpoints` busy/pending gating): per-model rows (steps, token breakdown, estimate or "not priced"), a totals row, and a pricing-status note when nothing is priced; an empty ledger says so plainly. Registered in the slash-command hints and `/help`. The rendering is a PURE formatter (`costReportLines`) in `src/chat/cost.ts` — unit-tested like the other TUI helpers, no pty needed.
- R5: **Wiring.** `cmdChat` passes `config.pricing` → `launchChat` → every `ChatSession` the TUI builds (fresh AND resumed). `cmdChatPrint` and the task runner build sessions WITHOUT pricing: their ledgers accumulate tokens but never render cost — the display is interactive-only by absence, the C7 precedent.
- R6: **Semantics pins — billing is fact.** `reset()` (/clear) does NOT clear the ledger: discarded turns were still billed, and `/cost` after /clear still shows the process's real spend. Rewind preserves the ledger for the same reason. Resume does NOT restore cost — accounting is process-local, with no log markers (persistence.ts is untouched).
- R7: **Deterministic formatting.** Token counts (999 / 1.2k / 3.4M) and dollar amounts (≥$1 → 2 decimals, <$1 → up to 4) are pure helpers in `src/chat/cost.ts` — never throw, stable output for tests.
- R8: **No persistence, no rail changes.** No new SessionEvent variants; headless logs stay free of cost events. The bottom rail is untouched (its width/caret math stays as-is) — `/cost` + `/help` are the surfaces.

## Out of scope

- Built-in price table — the harness refuses to ship prices it does not know; the `pricing:` config is the only source of dollars.
- Rail/status-line token indicator — the rail's width/caret math stays untouched; `/cost` is the surface.
- Cost persistence or resume restoration — process-local ledger; a resumed session starts fresh accounting (stated, R6).
- Per-turn cost history — the ledger is cumulative only; a per-turn breakdown would need turn-boundary tracking.
- Budget enforcement — LoopGuards' `tokenBudget` already bounds spend; this bundle is display, not enforcement.
- Subagent/delegate cost rolled into the parent ledger — delegates run without a session ledger (R1).
- A `/cost` reset, export, or budget command.

## Expected places

- `src/chat/cost.ts`
- `src/chat/session.ts`
- `src/chat/tui.tsx`
- `src/index.ts`
- `src/config/index.ts`
- `src/types.ts`
- `tests/cost.test.ts`
- `README.md`
- `.shepherd/docs/DESIGN.md`
- `.shepherd/docs/PLAN.md`

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is fully green including the new tests/cost.test.ts — ledger accumulation (multiple steps, per-model keying across a hot-swap), estimate math (priced components exact, cache tokens excluded + explicitly flagged when cache pricing is missing, unpriced model tokens-only), formatting helpers (edge cases), `costReportLines` (empty ledger / priced / unpriced / exclusion note), config pricing validation (fail-closed ConfigError, valid parse, template comment), session wiring (MockProvider usage grows the ledger, `costUsage()` structure, reset PRESERVES the ledger, pricing option reaches the session), and a print-mode session without pricing reporting tokens only.
- A3: `bun run src/index.ts docs check` passes.
- A4: README documents /cost under the chat commands and the `pricing:` config key; .shepherd/docs/DESIGN.md and PLAN.md carry the C8 block (every docs heading keeps at least one non-empty content line).
- A5: Zero live API calls in the new tests — MockProvider only; loadSkills-touching tests pass an isolated homeDir.
- A6: Pricing is wired only through cmdChat → launchChat → session construction; cmdChatPrint, taskRunner, and subagents pass no pricing, and headless logs stay free of cost events.

## Risks

- Pricing staleness: the `pricing:` table is user-maintained; estimates are labeled "est." and the table's provenance is the user's config — the harness never claims a price it does not know.
- Estimate divergence: tokens and dollars diverge when cache pricing is missing — `/cost` states the exclusion explicitly rather than silently under-reporting the bill.
- Ledger-vs-conversation scope: /clear and /rewind PRESERVE the ledger (billing is fact) while conversation-scoped state resets — a stated asymmetry, not an oversight.
- Process-local honesty: a resumed session starts a fresh ledger — prior spend is not re-tracked (no log markers, by design; R6 pins it).