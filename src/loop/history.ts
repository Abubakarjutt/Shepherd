/**
 * Conversation history helpers. The assistant turn is appended verbatim
 * (preserved-thinking requires the thinking blocks to round-trip), and ALL
 * tool results for one turn go into a SINGLE user message (parallel
 * tool-use semantics — never split results across messages).
 */

import type Anthropic from "@anthropic-ai/sdk";

/** Start the conversation with one user message (task + failed-gate evidence). */
export function buildInitialMessages(prompt: string): Anthropic.Beta.BetaMessageParam[] {
  return [{ role: "user", content: prompt }];
}

export function appendAssistantTurn(
  messages: Anthropic.Beta.BetaMessageParam[],
  message: Anthropic.Beta.BetaMessage,
): void {
  messages.push({ role: "assistant", content: message.content });
}

export function appendToolResults(
  messages: Anthropic.Beta.BetaMessageParam[],
  results: Anthropic.Beta.BetaToolResultBlockParam[],
): void {
  messages.push({ role: "user", content: results });
}

/** Feedback injection: gate-failure evidence or corrected-error feedback between iterations. */
export function appendFeedback(messages: Anthropic.Beta.BetaMessageParam[], feedback: string): void {
  messages.push({ role: "user", content: feedback });
}

/**
 * C1 steering injection: texts the user typed mid-turn, drained at the next
 * loop iteration boundary. All queued texts go into ONE user message (joined
 * with a blank line) — same shape as tool results, so history stays valid
 * for the next model call. Consecutive user messages are accepted by the
 * Anthropic API (they merge), so appending after tool results is safe.
 */
export function appendSteering(messages: Anthropic.Beta.BetaMessageParam[], steering: readonly string[]): void {
  messages.push({ role: "user", content: steering.join("\n\n") });
}