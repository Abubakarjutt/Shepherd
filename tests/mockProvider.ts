/**
 * Mock provider/client seams for tests — the suite NEVER makes live API calls
 * (every model-spending run requires explicit user approval).
 *
 * MockProvider records a structuredClone of each step's options: runAgentTurn
 * mutates the live messages array in place, so recording a live reference
 * would retroactively rewrite earlier snapshots.
 */

import type Anthropic from "@anthropic-ai/sdk";
import type {
  FinalMessageStream,
  Provider,
  ProviderStepOptions,
  ProviderStepResult,
  StreamMessagesClient,
} from "../src/providers/types";

type QueuedStep = { message: Anthropic.Beta.BetaMessage; events?: unknown[] } | { error: unknown };

/** Fill every required BetaUsage field (SDK 1.21.0 — all 12 are required). */
export function mockUsage(overrides: Partial<Anthropic.Beta.BetaUsage> = {}): Anthropic.Beta.BetaUsage {
  return {
    cache_creation: null,
    cache_creation_input_tokens: null,
    cache_read_input_tokens: null,
    fallback_credit: null,
    inference_geo: null,
    input_tokens: 100,
    iterations: null,
    output_tokens: 50,
    output_tokens_details: null,
    server_tool_use: null,
    service_tier: null,
    speed: null,
    ...overrides,
  };
}

let messageCounter = 0;

/** Fill every required BetaMessage field. Note BetaTextBlock requires `citations`. */
export function mockMessage(overrides: Partial<Anthropic.Beta.BetaMessage> = {}): Anthropic.Beta.BetaMessage {
  messageCounter++;
  return {
    id: `msg_mock_${messageCounter}`,
    container: null,
    content: [{ type: "text", text: "done", citations: null }],
    context_management: null,
    diagnostics: null,
    model: "claude-opus-5-5",
    role: "assistant",
    stop_details: null,
    stop_reason: "end_turn",
    stop_sequence: null,
    type: "message",
    usage: mockUsage(),
    ...overrides,
  };
}

/** A tool_use content block (BetaToolUseBlock.input is `unknown`, so any payload is legal). */
export function toolUseBlock(id: string, name: string, input: unknown): Anthropic.Beta.BetaToolUseBlock {
  return { id, name, input, type: "tool_use" };
}

/** Structural mock of the SDK beta stream client — records request params, replays queued results/errors. */
export class MockStreamClient implements StreamMessagesClient {
  readonly calls: Anthropic.Beta.MessageCreateParamsStreaming[] = [];
  private readonly queue: QueuedStep[] = [];

  /** Queue one step's final message; optional `events` are replayed through
   *  the returned stream's async iterator (M6 delta-display tests). */
  enqueue(message: Anthropic.Beta.BetaMessage, events?: unknown[]): void {
    this.queue.push(events !== undefined ? { message, events } : { message });
  }

  enqueueError(error: unknown): void {
    this.queue.push({ error });
  }

  readonly beta = {
    messages: {
      stream: (params: Anthropic.Beta.MessageCreateParamsStreaming): FinalMessageStream => {
        this.calls.push(params);
        const next = this.queue.shift();
        let events: unknown[] = [];
        if (next !== undefined && "message" in next && next.events !== undefined) events = next.events;
        return {
          // Structural match of the SDK's MessageStream: async-iterable events
          // AND finalMessage() — AnthropicProvider iterates when onDelta is set.
          finalMessage: async () => {
            if (next === undefined) {
              throw new Error("MockStreamClient: queue exhausted — enqueue a message before the next step");
            }
            if ("error" in next) throw next.error;
            return next.message;
          },
          [Symbol.asyncIterator]: async function* () {
            for (const event of events) yield event;
          },
        } as FinalMessageStream;
      },
    },
  };
}

/** Mock Provider for runAgentTurn / runFixLoop — records cloned step options, replays queued messages/errors. */
export class MockProvider implements Provider {
  readonly name = "mock";
  readonly model = "claude-opus-5-5";
  /** structuredClone snapshots — the messages array is mutated in place by the loop. */
  readonly stepCalls: ProviderStepOptions[] = [];
  /** C1: the onThinking callback (or undefined) seen on each step — proves the seam forwards. */
  readonly thinkingCallbacks: Array<((text: string) => void) | undefined> = [];
  private readonly queue: QueuedStep[] = [];

  enqueue(message: Anthropic.Beta.BetaMessage): void {
    this.queue.push({ message });
  }

  enqueueError(error: unknown): void {
    this.queue.push({ error });
  }

  async step(options: ProviderStepOptions): Promise<ProviderStepResult> {
    // onDelta/onThinking are functions — structuredClone can't clone them; record the rest.
    const { onDelta: _onDelta, onThinking: _onThinking, ...clonable } = options;
    this.stepCalls.push(structuredClone(clonable));
    this.thinkingCallbacks.push(options.onThinking);
    const next = this.queue.shift();
    if (next === undefined) {
      throw new Error("MockProvider: queue exhausted — enqueue a message before the next step");
    }
    if ("error" in next) throw next.error;
    return { message: next.message };
  }
}