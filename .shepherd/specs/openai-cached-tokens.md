# openai-cached-tokens: OpenAI adapter maps cached prompt tokens — budgets count new work, not re-sent context

The Sniffer session f943d14b (2026-12-24) stalled mid-work through the token-budget guard — `token budget exceeded (415924 > 400000) — stopping fix loop` — on productive work (repo exploration, reads, greps, edits; no repeated tool calls). Root cause: `usageTokens` (src/loop/guards.ts) sums input + output + cache_creation and EXCLUDES cache_read — its documented intent is "budgets reflect new work rather than prompt-cache churn". The Anthropic provider reports Anthropic-native usage (input_tokens excludes cache reads), so its budgets measure new work. The OpenAI-compatible adapter (src/providers/openai.ts) maps `prompt_tokens` — the FULL prompt re-sent on every call — to `input_tokens` with no cache handling, so on OpenAI-compatible servers every model call counts the entire context as new work: a legitimate multi-call turn inflates the per-send budget several-fold and trips the guard mid-work. Splash (the user's local server) DOES report prompt caching — its server's usage object carries `prompt_tokens_details.cached_tokens` (KV-cache reuse across requests) — but the adapter ignores it.

## Goal

Map `prompt_tokens_details.cached_tokens` to Anthropic `cache_read_input_tokens` (subtracting it from `input_tokens`) in both the plain and streaming OpenAI adapter paths, so `usageTokens` counts new work on every provider: cached re-reads are excluded from budgets, the measured context baseline stays the full prompt, and the cost ledger prices cached tokens at the cache-read rate. No new config surface, no guard changes, no Anthropic-provider changes.

## Requirements

- R1: **Plain-path cache mapping** (src/providers/openai.ts, toBetaMessage). When `usage.prompt_tokens_details.cached_tokens` is a positive number, subtract it from input_tokens (`Math.max(0, prompt_tokens - cached)`) and report `cache_read_input_tokens: cached` alongside. When the field is absent or non-positive (servers without caching, malformed counts), behavior is unchanged: input_tokens = prompt_tokens, no cache_read field.
- R2: **Streaming-path cache mapping** (src/providers/openai.ts). The StreamAccumulator gains `usageCacheRead?: number`; ingestSseLine parses `prompt_tokens_details.cached_tokens` from the final usage chunk (positive numbers only); streamAccumulatorToBetaMessage applies the same mapping (clamped subtraction + cache_read field). The chars/4 estimate fallback (servers sending no usage) is unchanged — no cache information exists there.
- R3: **Mock-only tests** (tests/openai-provider.test.ts). Plain path: a response with `prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 60 }, completion_tokens: 5` → usage `{ input_tokens: 40, output_tokens: 5, cache_read_input_tokens: 60 }`. Streaming path: the same shape in the final usage chunk → the same mapping. Absent-field behavior is covered by the existing tests (prompt_tokens: 42 → input 42), unchanged. Zero live API calls.
- R4: **README** (README.md). One sentence in the OpenAI adapter paragraph: cached prompt tokens map to Anthropic cache-read tokens, so token budgets count new work rather than re-sent context.

## Out of scope

- Guard changes (tokenBudget, usageTokens formula) — the fix is the adapter mapping; the guards already exclude cache_read from budgets.
- Anthropic provider changes — it already reports native usage semantics.
- Delta-based counting for servers that report no caching — out of scope; such providers keep full-context counting (no regression).
- Configurable chat token budget — separate concern, not this bundle.
- Splash cache-hit behavior — the adapter now honors whatever the server reports; whether the server's cache hits is the server's behavior.

## Expected places

- src/providers/openai.ts
- tests/openai-provider.test.ts
- README.md

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is fully green — the cached mapping passes through mock servers; every existing test passes unchanged. Zero live API calls.
- A3: `bun run src/index.ts docs check` passes.
- A4: A synthesized message for a cached response carries `cache_read_input_tokens`, so the guards' budget counts only (prompt − cached) + output toward the limit (cache_read exclusion is already covered by tests/guards.test.ts).
- A5: The diff touches exactly the expected places.

## Risks

- A server reporting cached_tokens larger than prompt_tokens (malformed) clamps input_tokens to 0 — budgets under-count, never over-count; the guard still stops runaway loops via wall-clock and stuck detection.
- The cost ledger now prices (prompt − cached) at the input rate and cached at the cache-read rate — correct OpenAI pricing semantics; unpriced models (Splash) are unaffected (tokens only).
- Servers that don't report the field keep the pre-fix behavior exactly — no regression for non-caching providers.