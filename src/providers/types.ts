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
      stream(params: Anthropic.Beta.MessageCreateParamsStreaming): FinalMessageStream;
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
   * session strips thinking blocks from history). The OpenAI wire protocol
   * has no equivalent, so that adapter never calls this. Optional: providers
   * must behave identically without it.
   */
  onThinking?: (text: string) => void;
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

  constructor(kind: ProviderErrorKind, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ProviderError";
    this.kind = kind;
  }
}

/** A model provider the agent loop can call. */
export interface Provider {
  readonly name: string;
  readonly model: string;
  step(options: ProviderStepOptions): Promise<ProviderStepResult>;
}