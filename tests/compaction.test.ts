/**
 * Auto-compaction engine tests — pure functions, no provider, no session.
 * Covers: token estimation, atomic group boundaries, verbatim tail selection
 * (safe cuts never orphan tool pairs), the clearing pass (keepRecent, protected
 * tools, error previews, idempotency), the summarizer ladder transcript levels
 * (clip / remove / text-only), replacement building, and the truncation note.
 * ALL mocks; no live API calls.
 */

import { test, expect } from "bun:test";
import type Anthropic from "@anthropic-ai/sdk";
import {
  buildReplacement,
  buildTruncationNote,
  clearStaleToolResults,
  clipToolOutputs,
  CLEAR_PLACEHOLDER,
  CLEAR_START_FRACTION,
  contentText,
  estimateTokens,
  groupStarts,
  isImageBlock,
  isThinkingBlock,
  mergeTranscript,
  REMOVED_PLACEHOLDER,
  removeToolOutputs,
  selectTail,
  stripThinkingBlocks,
  SUMMARY_PROMPT,
  textOnlyTranscript,
} from "../src/chat/compaction";
import { IMAGE_TOKEN_ESTIMATE } from "../src/chat/images";

type Message = Anthropic.Beta.BetaMessageParam;

const uText = (t: string): Message => ({ role: "user", content: t });
const aText = (t: string): Message => ({ role: "assistant", content: t });
const aToolUse = (id: string, name = "read_file"): Message => ({
  role: "assistant",
  content: [{ type: "tool_use", id, name, input: { path: `${id}.txt`, offset: null, limit: null } }],
});
const uToolResult = (id: string, body: string, isError = false): Message => ({
  role: "user",
  content: [{ type: "tool_result", tool_use_id: id, content: body, ...(isError ? { is_error: true } : {}) }],
});

/** The tool_result blocks of a message (for assertions; indexed access may be undefined). */
const resultsOf = (m: Message | undefined): Array<{ tool_use_id?: string; content?: unknown; is_error?: boolean }> => {
  const blocks = (m !== undefined && Array.isArray(m.content) ? m.content : []) as unknown[];
  return blocks.filter(
    (b) => typeof b === "object" && b !== null && (b as { type?: string }).type === "tool_result",
  ) as Array<{ tool_use_id?: string; content?: unknown; is_error?: boolean }>;
};

// ── Estimation + block helpers ─────────────────────────────────────────

test("estimateTokens: empty history is zero; longer histories estimate higher", () => {
  expect(estimateTokens([])).toBe(0);
  const small = [uText("hello")];
  const large = [uText("hello"), aText("hi".repeat(100))];
  expect(estimateTokens(small)).toBe(Math.ceil(JSON.stringify(small[0]).length / 4));
  expect(estimateTokens(large)).toBeGreaterThan(estimateTokens(small));
});

test("isThinkingBlock: thinking and redacted_thinking only", () => {
  expect(isThinkingBlock({ type: "thinking" })).toBe(true);
  expect(isThinkingBlock({ type: "redacted_thinking" })).toBe(true);
  expect(isThinkingBlock({ type: "text", text: "x" })).toBe(false);
  expect(isThinkingBlock({})).toBe(false);
  expect(isThinkingBlock("string")).toBe(false);
  expect(isThinkingBlock(null)).toBe(false);
});

test("contentText: strings pass through; text blocks join; non-text arrays fall back to JSON", () => {
  expect(contentText("plain")).toBe("plain");
  expect(contentText([{ type: "text", text: "one" }, { type: "text", text: "two" }])).toBe("one\ntwo");
  expect(contentText(null)).toBe("");
  expect(contentText(42)).toBe("");
  // The JSON fallback is for OTHER callers (error previews, clipping); an empty
  // array serializes to "[]" — textOnlyTranscript no longer relies on it.
  expect(contentText([])).toBe("[]");
  const toolOnly = [{ type: "tool_result", tool_use_id: "tu_1", content: "out" }];
  expect(contentText(toolOnly)).toBe(JSON.stringify(toolOnly));
});

test("SUMMARY_PROMPT carries the structured handoff sections and verbatim rules", () => {
  for (const section of ["## Objective", "## Work State", "## Files & Changes", "## Technical Context", "## Next Steps", "## Important Context"]) {
    expect(SUMMARY_PROMPT).toContain(section);
  }
  expect(SUMMARY_PROMPT).toContain("CONTEXT CHECKPOINT COMPACTION");
  expect(SUMMARY_PROMPT).toContain("VERBATIM");
  expect(SUMMARY_PROMPT).toContain("Do not mention the summary process itself.");
});

// ── Atomic groups + verbatim tail ──────────────────────────────────────

test("groupStarts: plain user and assistant messages are boundaries", () => {
  expect(groupStarts([uText("q"), aText("a"), uText("q2")])).toEqual([0, 1, 2]);
});

test("groupStarts: a tool_result user is bound to its assistant turn — no boundary there", () => {
  const messages = [uText("q"), aToolUse("tu_1"), uToolResult("tu_1", "out"), aText("done")];
  expect(groupStarts(messages)).toEqual([0, 1, 3]);
});

test("groupStarts: a tool_result user without a preceding assistant is still a boundary", () => {
  expect(groupStarts([uToolResult("tu_1", "out")])).toEqual([0]);
  expect(groupStarts([uText("q"), uToolResult("tu_1", "out")])).toEqual([0, 1]);
});

test("selectTail: an empty history yields an empty tail", () => {
  expect(selectTail([])).toEqual({ cutIndex: 0, tail: [], tailTokens: 0 });
});

test("selectTail: a budget covering the whole transcript keeps everything", () => {
  const messages = [uText("q1"), aText("a1"), uText("q2")];
  const sel = selectTail(messages);
  expect(sel.cutIndex).toBe(0);
  expect(sel.tail).toEqual(messages);
  expect(sel.tailTokens).toBeGreaterThan(0);
});

test("selectTail: cuts land on group boundaries and never orphan tool pairs", () => {
  // Three tool rounds with big enough results to force a mid-history cut.
  const messages: Message[] = [];
  for (let i = 1; i <= 3; i++) {
    messages.push(uText(`q${i}`), aToolUse(`tu_${i}`), uToolResult(`tu_${i}`, "A".repeat(400)), aText(`answer${i}`));
  }
  const sel = selectTail(messages, 200, 1);
  expect(sel.cutIndex).toBe(7);
  expect(groupStarts(messages)).toContain(sel.cutIndex);
  expect(sel.tail).toEqual(messages.slice(7));
  expect(sel.tail.length).toBe(5);
  expect(sel.tailTokens).toBeGreaterThan(0);
  // The tail starts with an assistant message and every tool_result inside it
  // has its assistant partner inside the tail — a cut can't orphan a pair.
  expect(sel.tail[0]?.role).toBe("assistant");
  for (let i = 0; i < sel.tail.length; i++) {
    const m = sel.tail[i];
    if (m === undefined || m.role !== "user" || resultsOf(m).length === 0) continue;
    expect(i).toBeGreaterThan(0);
    expect(sel.tail[i - 1]?.role).toBe("assistant");
  }
});

// ── Clearing pass ──────────────────────────────────────────────────────

test("clearStaleToolResults: keeps the newest results, clears older ones, leaves tool_use intact", () => {
  const messages: Message[] = [uText("start")];
  const letters = ["A", "B", "C", "D", "E"];
  for (let i = 1; i <= 5; i++) {
    messages.push(aToolUse(`tu_${i}`), uToolResult(`tu_${i}`, (letters[i - 1] ?? "A").repeat(300)));
  }
  const before = structuredClone(messages);
  const cleared = clearStaleToolResults(messages);
  expect(cleared).toBe(2); // five results, newest three kept
  expect(String(resultsOf(messages[2])[0]?.content)).toBe(CLEAR_PLACEHOLDER);
  expect(String(resultsOf(messages[4])[0]?.content)).toBe(CLEAR_PLACEHOLDER);
  expect(String(resultsOf(messages[6])[0]?.content)).toBe("C".repeat(300));
  expect(String(resultsOf(messages[8])[0]?.content)).toBe("D".repeat(300));
  expect(String(resultsOf(messages[10])[0]?.content)).toBe("E".repeat(300));
  // Every assistant tool_use message is untouched — the model still sees calls.
  for (const idx of [1, 3, 5, 7, 9]) {
    expect(messages[idx]?.content).toEqual(before[idx]?.content);
  }
});

test("clearStaleToolResults: fewer results than keepRecent clears nothing", () => {
  const messages = [uText("s"), aToolUse("tu_1"), uToolResult("tu_1", "x".repeat(500))];
  expect(clearStaleToolResults(messages)).toBe(0);
  expect(String(resultsOf(messages[2])[0]?.content)).toContain("xxx");
});

test("clearStaleToolResults: protected tools (question / task) are never cleared", () => {
  const messages: Message[] = [
    uText("start"),
    { role: "assistant", content: [{ type: "tool_use", id: "q_1", name: "question", input: { question: "which?" } }] },
    uToolResult("q_1", "the user's own answer"),
    aToolUse("tu_1"), uToolResult("tu_1", "A".repeat(300)),
    aToolUse("tu_2"), uToolResult("tu_2", "B".repeat(300)),
    aToolUse("tu_3"), uToolResult("tu_3", "C".repeat(300)),
    aToolUse("tu_4"), uToolResult("tu_4", "D".repeat(300)),
  ];
  const cleared = clearStaleToolResults(messages);
  // Five results, newest three kept → the two oldest candidates are q_1
  // (protected) and tu_1. Only tu_1 is cleared.
  expect(cleared).toBe(1);
  expect(String(resultsOf(messages[2])[0]?.content)).toBe("the user's own answer");
  expect(String(resultsOf(messages[4])[0]?.content)).toBe(CLEAR_PLACEHOLDER);
});

test("clearStaleToolResults: errored outputs keep a 200-char preview instead of vanishing", () => {
  const longError = "E".repeat(500);
  const messages: Message[] = [
    uText("start"),
    aToolUse("tu_e", "run_command"), uToolResult("tu_e", longError, true),
    aToolUse("tu_1"), uToolResult("tu_1", "A".repeat(300)),
    aToolUse("tu_2"), uToolResult("tu_2", "B".repeat(300)),
    aToolUse("tu_3"), uToolResult("tu_3", "C".repeat(300)),
  ];
  const cleared = clearStaleToolResults(messages);
  expect(cleared).toBe(1); // four results, newest three kept → only the error is a candidate
  const previewed = String(resultsOf(messages[2])[0]?.content);
  expect(previewed.startsWith("[tool output pruned — error preview: ")).toBe(true);
  expect(previewed).toContain("E".repeat(200));
  expect(previewed.endsWith("…]")).toBe(true);
  expect(previewed.length).toBeLessThan(longError.length);
  expect(resultsOf(messages[2])[0]?.is_error).toBe(true); // error status stays visible
});

test("clearStaleToolResults: a short error gets the full preview without an ellipsis", () => {
  const messages: Message[] = [
    uText("start"),
    aToolUse("tu_e", "run_command"), uToolResult("tu_e", "command not found", true),
    aToolUse("tu_1"), uToolResult("tu_1", "A".repeat(250)),
    aToolUse("tu_2"), uToolResult("tu_2", "B".repeat(250)),
    aToolUse("tu_3"), uToolResult("tu_3", "C".repeat(250)),
  ];
  expect(clearStaleToolResults(messages)).toBe(1);
  expect(String(resultsOf(messages[2])[0]?.content)).toBe("[tool output pruned — error preview: command not found]");
});

test("clearStaleToolResults: placeholders are never re-cleared (idempotent)", () => {
  const messages: Message[] = [
    uText("start"),
    aToolUse("tu_1"), uToolResult("tu_1", CLEAR_PLACEHOLDER),
    aToolUse("tu_2"), uToolResult("tu_2", "[tool output pruned — error preview: old]"),
    aToolUse("tu_3"), uToolResult("tu_3", "kept1"),
    aToolUse("tu_4"), uToolResult("tu_4", "kept2"),
    aToolUse("tu_5"), uToolResult("tu_5", "kept3"),
  ];
  const before = structuredClone(messages);
  expect(clearStaleToolResults(messages)).toBe(0);
  expect(messages).toEqual(before);
});

// ── Summarizer ladder transcript levels ────────────────────────────────

test("stripThinkingBlocks: thinking blocks leave the summarizer transcript; empty results collapse", () => {
  const withThinking: Message = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "pondering", signature: "sig" },
      { type: "text", text: "the answer", citations: null },
    ],
  };
  const thinkingOnly: Message = { role: "assistant", content: [{ type: "thinking", thinking: "only", signature: "sig" }] };
  const userMsg = uText("q");
  const stripped = stripThinkingBlocks([withThinking, thinkingOnly, userMsg]);
  expect(stripped.length).toBe(3);
  const types = ((stripped[0]?.content as unknown[]) ?? []).map((b) => (b as { type?: string }).type);
  expect(types).not.toContain("thinking");
  expect(types).toContain("text");
  expect(stripped[1]?.content).toBe(""); // thinking-only → empty-string content
  expect(stripped[2]).toBe(userMsg); // messages without thinking pass through by reference
});

test("mergeTranscript: consecutive same-role messages collapse into one", () => {
  expect(mergeTranscript([uText("a"), aText("b"), uText("c")])).toEqual([uText("a"), aText("b"), uText("c")]);
  const merged = mergeTranscript([uText("one"), uText("two"), aText("mid"), uText("three"), uText("four")]);
  expect(merged.length).toBe(3);
  expect(merged[0]?.content).toBe("one\n\ntwo");
  expect(merged[1]?.role).toBe("assistant");
  expect(merged[2]?.content).toBe("three\n\nfour");
});

test("clipToolOutputs: oversized results become head+marker+tail; short ones pass through", () => {
  const long = "L".repeat(5000);
  const messages = [aText("plan"), uToolResult("tu_1", long), uText("short note")];
  const clipped = clipToolOutputs(messages);
  const content = String(resultsOf(clipped[1])[0]?.content);
  expect(content.startsWith("LLLL")).toBe(true);
  expect(content.endsWith("LLLL")).toBe(true);
  expect(content).toContain("…[clipped 1000 chars]…");
  expect(content.length).toBeLessThan(long.length);
  // Untouched messages pass through by reference.
  expect(clipped[0]).toBe(messages[0]);
  expect(clipped[2]).toBe(messages[2]);
  // The input is not mutated.
  expect(String(resultsOf(messages[1])[0]?.content)).toBe(long);
});

test("clipToolOutputs: error flags survive clipping", () => {
  const messages = [aText("plan"), uToolResult("tu_1", "E".repeat(3000), true)];
  const clipped = clipToolOutputs(messages);
  expect(resultsOf(clipped[1])[0]?.is_error).toBe(true);
});

test("removeToolOutputs: outputs are replaced by the removal placeholder, calls stay visible", () => {
  const messages = [aToolUse("tu_1"), uToolResult("tu_1", "A".repeat(500)), uText("plain")];
  const removed = removeToolOutputs(messages);
  expect(String(resultsOf(removed[1])[0]?.content)).toBe(REMOVED_PLACEHOLDER);
  expect(resultsOf(removed[1])[0]?.tool_use_id).toBe("tu_1");
  expect(removed[0]).toBe(messages[0]); // assistant tool_use untouched
  expect(removed[2]).toBe(messages[2]);
  // The input is not mutated.
  expect(String(resultsOf(messages[1])[0]?.content)).toContain("AAA");
});

test("textOnlyTranscript: tool blocks drop from both sides; the text dialogue survives", () => {
  const messages: Message[] = [
    uText("question"),
    aToolUse("tu_1"),
    uToolResult("tu_1", "output"),
    { role: "assistant", content: [{ type: "text", text: "answer", citations: null }] },
  ];
  const textOnly = textOnlyTranscript(messages);
  expect(textOnly.length).toBe(2);
  expect(textOnly[0]?.content).toBe("question");
  expect(textOnly[1]?.content).toBe("answer");
});

test("textOnlyTranscript: messages without any text are dropped (never rendered as JSON)", () => {
  // The old contentText JSON fallback leaked literal "[]" content into the
  // final ladder level — tool-only messages must leave the transcript instead.
  expect(textOnlyTranscript([aToolUse("tu_1"), uToolResult("tu_1", "out")])).toEqual([]);
  expect(textOnlyTranscript([uText("")])).toEqual([]);
});

// ── Replacement building + truncation note ─────────────────────────────

test("buildReplacement: a user-leading tail merges into the head; roles keep alternating", () => {
  const out = buildReplacement("HEAD", [uText("follow-up"), aText("answer")]);
  expect(out.length).toBe(2);
  expect(out[0]?.content).toBe("HEAD\n\nfollow-up");
  expect(out[1]?.role).toBe("assistant");
});

test("buildReplacement: an assistant-leading tail needs no merge", () => {
  const out = buildReplacement("HEAD", [aText("answer"), uText("next")]);
  expect(out.length).toBe(3);
  expect(out[0]?.content).toBe("HEAD");
  expect(out[1]?.role).toBe("assistant");
  expect(out[2]?.role).toBe("user");
});

test("buildReplacement: block-content tails concatenate into the head message", () => {
  const out = buildReplacement("HEAD", [uToolResult("tu_1", "output")]);
  expect(out.length).toBe(1);
  const blocks = (out[0]?.content as unknown[]) ?? [];
  expect(Array.isArray(blocks)).toBe(true);
  expect((blocks[0] as { type?: string }).type).toBe("text");
  expect((blocks[0] as { text?: string }).text).toBe("HEAD");
  expect((blocks[1] as { type?: string }).type).toBe("tool_result");
  expect((blocks[1] as { tool_use_id?: string }).tool_use_id).toBe("tu_1");
});

test("buildReplacement: an empty tail yields just the head", () => {
  expect(buildReplacement("HEAD", [])).toEqual([{ role: "user", content: "HEAD" }]);
});

test("buildTruncationNote: counts dropped messages; the pointer clause appears only with a path", () => {
  expect(buildTruncationNote(5, undefined)).toBe(
    "[Oldest history dropped: 5 messages removed to fit the context window. Continue the task from the turns below.]",
  );
  const withPointer = buildTruncationNote(5, "/w/.shepherd/sessions/s.jsonl");
  expect(withPointer).toContain("— the full transcript remains in /w/.shepherd/sessions/s.jsonl");
  expect(withPointer).toContain("5 messages removed");
  expect(buildTruncationNote(0, undefined)).toContain("0 messages removed");
});

// ── C3 multimodal: image accounting + survival ─────────────────────────

/** A user message carrying one base64 image block plus text — the send() shape. */
const uImageText = (data: string, text: string): Message => ({
  role: "user",
  content: [
    { type: "image", source: { type: "base64", media_type: "image/png", data } },
    { type: "text", text },
  ],
});

test("isImageBlock: only type === \"image\" objects qualify", () => {
  expect(isImageBlock({ type: "image", source: {} })).toBe(true);
  expect(isImageBlock({ type: "text", text: "x" })).toBe(false);
  expect(isImageBlock(null)).toBe(false);
  expect(isImageBlock("image")).toBe(false);
});

test("estimateTokens: image blocks charge the fixed constant — payload size is irrelevant", () => {
  const small = uImageText("AAAA", "what is this?");
  const big = uImageText("A".repeat(200_000), "what is this?");
  expect(estimateTokens([small])).toBe(estimateTokens([big]));
});

test("estimateTokens: each image adds exactly IMAGE_TOKEN_ESTIMATE tokens", () => {
  const text: Anthropic.Beta.BetaTextBlockParam = { type: "text", text: "compare these" };
  const img = (data: string): Anthropic.Beta.BetaImageBlockParam => ({
    type: "image",
    source: { type: "base64", media_type: "image/png", data },
  });
  const one: Message = { role: "user", content: [img("AAAA"), text] };
  const two: Message = { role: "user", content: [img("AAAA"), img("BBBB"), text] };
  const three: Message = { role: "user", content: [img("AAAA"), img("BBBB"), img("CCCC"), text] };
  // 1600 × 4 chars per image is divisible by 4 → the ceil lands on an exact delta.
  expect(estimateTokens([two]) - estimateTokens([one])).toBe(IMAGE_TOKEN_ESTIMATE);
  expect(estimateTokens([three]) - estimateTokens([two])).toBe(IMAGE_TOKEN_ESTIMATE);
});

test("estimateTokens: array-content messages without images keep the exact JSON fast path", () => {
  const msg: Message = { role: "user", content: [{ type: "text", text: "hello" }] };
  expect(estimateTokens([msg])).toBe(Math.ceil(JSON.stringify(msg).length / 4));
});

test("estimateTokens: a max-size attachment never spikes toward compaction thresholds", () => {
  // A 5 MiB raw file → ~6.99M base64 chars. Char accounting would estimate
  // ~1.75M tokens — past every threshold. The fixed constant keeps the meter
  // honest: one image + small text, nowhere near the clearing start.
  const big = uImageText("A".repeat(6_990_508), "look");
  const est = estimateTokens([big]);
  expect(est).toBeLessThan(2 * IMAGE_TOKEN_ESTIMATE);
  expect(est).toBeLessThan(CLEAR_START_FRACTION * 200_000);
});

test("clearStaleToolResults: image blocks survive a clearing pass untouched", () => {
  const imgMsg = uImageText("AAAA", "look");
  const messages: Message[] = [
    uText("start"),
    aToolUse("tu_1"), uToolResult("tu_1", "A".repeat(300)),
    aToolUse("tu_2"), uToolResult("tu_2", "B".repeat(300)),
    aToolUse("tu_3"), uToolResult("tu_3", "C".repeat(300)),
    aToolUse("tu_4"), uToolResult("tu_4", "D".repeat(300)),
    imgMsg,
  ];
  const cleared = clearStaleToolResults(messages);
  expect(cleared).toBe(1); // four results, newest three kept → only tu_1 cleared
  expect(String(resultsOf(messages[2])[0]?.content)).toBe(CLEAR_PLACEHOLDER);
  expect(messages[9]).toEqual(imgMsg); // the image message is byte-identical
});

test("clipToolOutputs / removeToolOutputs: image blocks pass through untouched", () => {
  const imgMsg = uImageText("AAAA", "look");
  const messages: Message[] = [imgMsg, uToolResult("tu_1", "x".repeat(5000))];
  const clipped = clipToolOutputs(messages);
  expect(clipped[0]).toEqual(imgMsg);
  const removed = removeToolOutputs(clipped);
  expect(removed[0]).toEqual(imgMsg);
});

test("selectTail: an image message in the verbatim tail survives untouched", () => {
  const imgMsg = uImageText("AAAA", "look");
  // Oversized front forces a mid-history cut; the image rides in the tail.
  const messages: Message[] = [uText("x".repeat(20_000)), aText("y".repeat(20_000)), imgMsg, aText("recent")];
  const sel = selectTail(messages);
  expect(sel.cutIndex).toBe(2);
  expect(sel.tail).toEqual([imgMsg, aText("recent")]);
});

test("textOnlyTranscript: images leave the text-only level; their text survives", () => {
  const out = textOnlyTranscript([uImageText("AAAA", "look"), uText("plain")]);
  expect(out).toEqual([
    { role: "user", content: "look" },
    { role: "user", content: "plain" },
  ]);
  // An image-only message (no text block) leaves the dialogue entirely.
  const imgOnly: Message = {
    role: "user",
    content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }],
  };
  expect(textOnlyTranscript([imgOnly])).toEqual([]);
});

test("mergeTranscript: image+text messages contribute their text — summaries are text-only by design", () => {
  const merged = mergeTranscript([uImageText("AAAA", "look"), uText("follow-up")]);
  expect(merged.length).toBe(1);
  expect(merged[0]?.content).toBe("look\n\nfollow-up");
});

test("buildReplacement: an image+text tail merges into the head message with blocks intact", () => {
  const out = buildReplacement("HEAD", [uImageText("AAAA", "look")]);
  expect(out.length).toBe(1);
  const blocks = (out[0]?.content as unknown[]) ?? [];
  expect(blocks.length).toBe(3);
  expect(blocks[0]).toEqual({ type: "text", text: "HEAD" });
  expect(blocks[1]).toEqual({ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } });
  expect(blocks[2]).toEqual({ type: "text", text: "look" });
});