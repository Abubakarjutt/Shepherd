/**
 * Anthropic Messages provider (M2: the only implementation; BYOK = apiKeyEnv /
 * baseUrl overrides in config).
 *
 * Request shape per claude-api guidance for Claude Opus 5.5:
 *  - default model `claude-opus-5-5` (non-negotiable unless the user names another)
 *  - adaptive thinking — on Opus 5.5 thinking cannot be disabled; adaptive is
 *    the default for anything complicated
 *  - `output_config.effort: "high"` — the Opus 5.5 default is medium; agentic
 *    coding warrants high, set explicitly
 *  - streaming with `max_tokens` ~64k and `eager_input_streaming` on every
 *    client tool (the client owns input validation — see loop/step.ts)
 *  - server-side fallback opt-in: `fallbacks: "default"` under the
 *    `server-side-fallback-2026-07-01` beta header — recommended for every
 *    caller, shipped from day one
 *  - no forced `tool_choice` (returns 400 on Opus 5.5 — default auto; steer
 *    with prompts instead); tools carry `strict: true` schemas
 *  - prompt caching: stable content first — one breakpoint on the system prompt
 *    (tools + system), and the automatic one that follows the growing history
 */

import Anthropic from "@anthropic-ai/sdk";
import type { Provider, ProviderStepOptions, ProviderStepResult, StreamMessagesClient } from "./types";
import { ProviderError, isOverflowMessage, retryAfterMs } from "./types";

/** Default model: Claude Opus 5.5 (claude-api guidance). */
export const DEFAULT_MODEL = "claude-opus-5-5";

/** Server-side fallback opt-in beta header. */
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

/** Streaming default max_tokens (~64k) per claude-api guidance. */
const MAX_TOKENS = 64_000;

export interface AnthropicProviderOptions {
  model?: string;
  /** Injected client seam; defaults to a real SDK client. */
  client?: StreamMessagesClient;
  /** Explicit API key. When omitted the SDK resolves ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN / sign-in profile. */
  apiKey?: string;
  baseUrl?: string;
}

/** A history begun on another provider may carry its fields; the API rejects unknown ones. */
function withoutForeignFields(messages: Anthropic.Beta.BetaMessageParam[]): Anthropic.Beta.BetaMessageParam[] {
  return messages.map((m) => {
    if (!Array.isArray(m.content) || !m.content.some((b) => "extra_content" in b)) return m;
    return {
      ...m,
      content: m.content.map((b) => {
        const { extra_content: _, ...own } = b as typeof b & { extra_content?: unknown };
        return own as typeof b;
      }),
    } as Anthropic.Beta.BetaMessageParam;
  });
}

export class AnthropicProvider implements Provider {
  readonly name = "anthropic";
  readonly model: string;
  private readonly client: StreamMessagesClient;

  constructor(options: AnthropicProviderOptions = {}) {
    this.model = options.model ?? DEFAULT_MODEL;
    this.client =
      options.client ??
      new Anthropic({
        ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
        ...(options.baseUrl !== undefined ? { baseURL: options.baseUrl } : {}),
      });
  }

  async step(options: ProviderStepOptions): Promise<ProviderStepResult> {
    const params: Anthropic.Beta.MessageCreateParamsStreaming = {
      stream: true,
      model: this.model,
      max_tokens: MAX_TOKENS,
      // Caches the conversation so far: the next step reads it back instead of paying for it again.
      cache_control: { type: "ephemeral" },
      // Stable content first for prefix caching; the system prompt carries its own breakpoint.
      system: [{ type: "text", text: options.system, cache_control: { type: "ephemeral" } }],
      // Opus 5.5: thinking cannot be disabled; adaptive is correct for complex work.
      thinking: { type: "adaptive" },
      // Opus 5.5 defaults to medium effort — set high explicitly for agentic coding.
      output_config: { effort: "high" },
      // eager_input_streaming: tool inputs stream as generated; the client owns
      // validation (tolerant parsers can return silently-truncated input).
      // Omitted entirely when the caller passes no tools (e.g. the AI-review
      // gate, which is a single structured-output call).
      ...(options.tools.length > 0
        ? { tools: options.tools.map((tool) => ({ ...tool, eager_input_streaming: true })) }
        : {}),
      // Server-side fallback: scalar "default" form under the beta header.
      fallbacks: "default",
      betas: [FALLBACK_BETA],
      messages: withoutForeignFields(options.messages),
    };
    try {
      const stream = this.client.beta.messages.stream(params, options.signal !== undefined ? { signal: options.signal } : undefined);
      // M6/C1 live display: when the caller wants deltas, drain the event
      // stream first (text deltas → onDelta, thinking deltas → onThinking;
      // JSON-input deltas stay internal); the SDK stream supports iteration
      // AND finalMessage(), and after the iteration completes finalMessage()
      // resolves with the accumulated message. Mock clients without an
      // iterator skip this branch.
      if (
        (options.onDelta !== undefined || options.onThinking !== undefined) &&
        Symbol.asyncIterator in (stream as object)
      ) {
        for await (const event of stream as unknown as AsyncIterable<Record<string, unknown>>) {
          if (event["type"] !== "contentBlockDelta") continue;
          const delta = event["delta"];
          if (typeof delta !== "object" || delta === null) continue;
          const d = delta as Record<string, unknown>;
          if (d["type"] === "text_delta" && typeof d["text"] === "string") options.onDelta?.(d["text"] as string);
          // C1: live thinking display — display-only, never persisted.
          if (d["type"] === "thinking_delta" && typeof d["thinking"] === "string") options.onThinking?.(d["thinking"] as string);
        }
      }
      const message = await stream.finalMessage();
      return { message };
    } catch (err) {
      throw classifyAnthropicError(err);
    }
  }
}

/**
 * Typed catch chain, most-specific-first. The SDK retries rate limits,
 * connection failures and 5xx itself (maxRetries, default 2); those are marked
 * `retried` so the loop does not stack its own attempts on top.
 */
function classifyAnthropicError(err: unknown): ProviderError {
  if (err instanceof Anthropic.BadRequestError) {
    return new ProviderError("bad-request", err.message, { cause: err, overflow: isOverflowMessage(err.message) });
  }
  if (err instanceof Anthropic.AuthenticationError) {
    return new ProviderError("authentication", err.message, { cause: err });
  }
  if (err instanceof Anthropic.RateLimitError) {
    return new ProviderError("rate-limit", err.message, { cause: err, retryAfterMs: retryAfterMs(err.headers?.get("retry-after")), retried: true });
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return new ProviderError("connection", err.message, { cause: err, retried: true });
  }
  if (err instanceof Anthropic.APIError) {
    // A server error reported inside the stream has no status.
    const retryable = (err.status ?? 0) >= 500 || (err.status === undefined && /overloaded|api_error|internal server error/i.test(err.message));
    return new ProviderError("api", err.message, {
      cause: err,
      retryable,
      retried: (err.status ?? 0) >= 500,
      retryAfterMs: retryAfterMs(err.headers?.get("retry-after")),
      overflow: err.status === 413 || isOverflowMessage(err.message),
    });
  }
  const message = err instanceof Error ? err.message : String(err);
  // A connection that drops mid-stream surfaces as a plain error.
  const dropped = /terminated|socket|ECONNRESET|premature close|network|fetch failed/i.test(message);
  return new ProviderError(dropped ? "connection" : "unknown", message, { cause: err });
}