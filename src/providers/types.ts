/**
 * Provider abstraction — one `step()` = one model call.
 *
 * The agent loop (src/loop/step.ts) owns tool execution, guards, and history;
 * providers own the wire protocol. Types come from the official SDK's beta
 * namespace (we call `client.beta.messages.stream()` because server-side
 * fallback and the Opus 5.5 request shapes live there).
 */

import type Anthropic from "@anthropic-ai/sdk";

/**
 * Minimal structural seam over the SDK's beta Messages stream.
 *
 * The real `Anthropic` client satisfies this interface; tests inject a mock
 * implementing only `finalMessage()`, so the suite never makes live API calls
 * (every model-spending run requires explicit user approval).
 */
export interface FinalMessageStream {
  finalMessage(): Promise<Anthropic.Beta.BetaMessage>;
}

export interface StreamMessagesClient {
  beta: {
    messages: {
      stream(params: Anthropic.Beta.MessageCreateParamsStreaming, options?: { signal?: AbortSignal }): FinalMessageStream;
    };
  };
}

/** One model call: system prompt + full conversation history + tool definitions. */
export interface ProviderStepOptions {
  system: string;
  messages: Anthropic.Beta.BetaMessageParam[];
  tools: Anthropic.Beta.BetaTool[];
  /**
   * M6 live display: providers emit assistant TEXT deltas as they stream
   * (Anthropic `contentBlockDelta.text_delta`; OpenAI SSE `delta.content`).
   * JSON-input deltas are not surfaced — the TUI status line covers tool
   * progress. Optional: providers must behave identically without it.
   */
  onDelta?: (text: string) => void;
  /**
   * C1 live thinking display: providers emit THINKING deltas as they stream
   * (Anthropic `contentBlockDelta.thinking_delta`). Display-only — the TUI
   * renders them dim in the busy area; thinking is never persisted (the
   * session strips thinking blocks from history). The OpenAI adapter calls it
   * for `reasoning_content` / `reasoning` deltas. Optional: providers
   * must behave identically without it.
   */
  onThinking?: (text: string) => void;
  /** Aborts the request: the user stopped the turn. */
  signal?: AbortSignal;
}

export interface ProviderStepResult {
  message: Anthropic.Beta.BetaMessage;
}

export type ProviderErrorKind =
  | "bad-request"
  | "authentication"
  | "rate-limit"
  | "connection"
  | "api"
  | "unknown";

/** Typed provider failure — the fix loop maps kinds to verdicts (see loop/fixLoop.ts). */
export class ProviderError extends Error {
  readonly kind: ProviderErrorKind;

  /** A server-side failure worth sending again (rate limits and dropped connections always are). */
  readonly retryable: boolean;
  /** How long the server asked us to wait. */
  readonly retryAfterMs: number | undefined;
  /** The request did not fit the model's context window. */
  readonly overflow: boolean;
  /** The provider's own client already sent it again; the loop does not. */
  readonly retried: boolean;

  constructor(
    kind: ProviderErrorKind,
    message: string,
    options?: { cause?: unknown; retryable?: boolean; retryAfterMs?: number | undefined; overflow?: boolean; retried?: boolean },
  ) {
    super(message, options);
    this.name = "ProviderError";
    this.kind = kind;
    this.retryable = options?.retryable === true;
    this.retryAfterMs = options?.retryAfterMs;
    this.overflow = options?.overflow === true;
    this.retried = options?.retried === true;
  }
}

/** Longest wait a server can ask for before we stop honouring it. */
export const MAX_RETRY_AFTER_MS = 60_000;

/** A `retry-after` header (seconds or a date) as milliseconds, capped. */
export function retryAfterMs(header: string | null | undefined, now: number = Date.now()): number | undefined {
  if (header === null || header === undefined || header.trim() === "") return undefined;
  const seconds = Number(header);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - now;
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, MAX_RETRY_AFTER_MS) : undefined;
}

const OVERFLOW = /context_length_exceeded|context_window_exceeded|prompt is too long|maximum context length|exceeds the (available |model\'s )?context|context (length|size|window) (exceeded|is too small)/i;

/** Servers have no common code for a full window, so their wording is matched too. */
export const isOverflowMessage = (text: string): boolean => OVERFLOW.test(text);

/** A model provider the agent loop can call. */
export interface Provider {
  readonly name: string;
  readonly model: string;
  step(options: ProviderStepOptions): Promise<ProviderStepResult>;
}