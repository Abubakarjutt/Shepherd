/**
 * The chat turn limit and batched clearing (spec .shepherd/specs/turn-limit.md).
 * Mocks only; no live model calls.
 */
import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { CLEAR_PLACEHOLDER, estimateTokens, reclaimableTokens } from "../src/chat/compaction";
import { ChatSession, type ChatSessionOptions } from "../src/chat/session";
import { validateConfig } from "../src/config";
import { LoopGuards } from "../src/loop/guards";
import type { ToolExecutor } from "../src/tools";
import type { SessionEvent } from "../src/types";
import { MockProvider, mockMessage, mockUsage, toolUseBlock } from "./mockProvider";

const root = mkdtempSync(join(tmpdir(), "shepherd-turn-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

type Msg = Anthropic.Beta.BetaMessageParam;

/** A history of read results of the given sizes (characters), oldest first. */
function history(sizes: number[]): Msg[] {
  const out: Msg[] = [{ role: "user", content: "start" }];
  sizes.forEach((size, i) => {
    const id = `t${String(i)}`;
    out.push({ role: "assistant", content: [{ type: "tool_use", id, name: "read_file", input: { path: id } }] });
    out.push({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "x".repeat(size) }] });
  });
  return out;
}

async function sendOnce(messages: Msg[], contextWindow: number): Promise<{ session: ChatSession; clears: number }> {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  let clears = 0;
  const session = new ChatSession({
    provider,
    cwd: root,
    contextWindow,
    resumeFrom: { sessionId: "s", messages },
    onEvent: (e: SessionEvent) => {
      if (e.type === "session.compact" && e.mode === "clear") clears++;
    },
  });
  await session.send("go on");
  return { session, clears };
}

test("reclaimable tokens are measured without touching the history", () => {
  const messages = history([4000, 4000, 4000, 4000]);
  const before = JSON.stringify(messages);
  expect(reclaimableTokens(messages)).toBeGreaterThan(800);
  expect(JSON.stringify(messages)).toBe(before);
  expect(reclaimableTokens(history([4000, 4000]))).toBe(0);
});

test("over the start line, a pass that would free little waits", async () => {
  // Three large recent results are kept; only the small first one could go.
  const messages = history([400, 4000, 4000, 4000]);
  const window = Math.round(estimateTokens(messages) / 0.7);
  const { session, clears } = await sendOnce(messages, window);
  expect(clears).toBe(0);
  expect(JSON.stringify(session.messages)).not.toContain(CLEAR_PLACEHOLDER);
});

test("a pass that frees a real share runs", async () => {
  const messages = history([4000, 4000, 4000, 4000, 4000, 4000]);
  const window = Math.round(estimateTokens(messages) / 0.7);
  const { session, clears } = await sendOnce(messages, window);
  expect(clears).toBe(1);
  expect(JSON.stringify(session.messages)).toContain(CLEAR_PLACEHOLDER);
});

test("with no room left even a small pass runs", async () => {
  const messages = history([400, 4000, 4000, 4000]);
  const { clears } = await sendOnce(messages, Math.round(estimateTokens(messages) / 0.9));
  expect(clears).toBe(1);
});

test("a long turn clears in batches, not on every step", async () => {
  // Reports the prompt's real size, as a server does.
  class Metered extends MockProvider {
    override async step(options: Parameters<MockProvider["step"]>[0]) {
      const { message } = await super.step(options);
      return { message: { ...message, usage: mockUsage({ input_tokens: estimateTokens(options.messages) }) } };
    }
  }
  const provider = new Metered();
  const steps = 24;
  for (let i = 0; i < steps; i++) {
    provider.enqueue(
      mockMessage({ content: [toolUseBlock(`c${String(i)}`, "big", { n: i })], stop_reason: "tool_use" }),
    );
  }
  provider.enqueue(mockMessage());
  const big: ToolExecutor = {
    name: "big",
    definition: { name: "big", description: "d", input_schema: { type: "object", properties: {} } },
    execute: async () => ({ content: "x".repeat(2000) }),
  };
  let clears = 0;
  const session = new ChatSession({
    provider,
    cwd: root,
    contextWindow: 20_000,
    extraTools: [big],
    onEvent: (e) => {
      if (e.type === "session.compact" && e.mode === "clear") clears++;
    },
  });
  // Two thirds of the window is the request itself, which no clearing can drop,
  // so the history stays over the start line after every pass.
  await session.send("y".repeat(52_000));
  expect(clears).toBeGreaterThan(0);
  expect(clears).toBeLessThan(6);
});

test("time spent waiting does not count against a guard", () => {
  let waited = 5_000; // waits before this guard began are not its own
  const config = { maxIterations: 1, loopWindow: 10, loopMaxRepeats: 5, wallClockTimeoutMs: 1_000 };
  const guards = new LoopGuards(config, Date.now() - 3_000, { waited: () => waited, reason: (ms) => `over ${String(ms)}` });
  expect(guards.checkWallClock()).toEqual({ ok: false, reason: "over 1000" });
  waited += 2_500;
  expect(guards.checkWallClock().ok).toBe(true);
});

/** A turn that calls `tool` once and then answers. */
function turn(tool: string, input: unknown, options: Partial<ChatSessionOptions>): ChatSession {
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ content: [toolUseBlock("1", tool, input)], stop_reason: "tool_use" }));
  provider.enqueue(mockMessage());
  return new ChatSession({ provider, cwd: root, turnTimeoutMs: 150, ...options });
}

const slow = <T>(value: T): Promise<T> => new Promise((resolve) => setTimeout(() => resolve(value), 400));

test("work past the limit stops the turn and says how to go on", async () => {
  const session = turn("nap", {}, {
    extraTools: [
      {
        name: "nap",
        definition: { name: "nap", description: "d", input_schema: { type: "object", properties: {} } },
        execute: () => slow({ content: "rested" }),
      },
    ],
  });
  const result = await session.send("go");
  expect(result.status).toBe("guard-stop");
  expect(result.reason).toContain("turn time limit");
  expect(result.reason).toContain("chat.turnTimeoutMs");
});

test("waiting for an approval or an answer is not work", async () => {
  const approved = turn("run_command", { command: "touch a.txt", timeout_ms: null }, { approval: () => slow(true) });
  expect((await approved.send("go")).status).toBe("completed");
  const asked = turn("question", { question: "which?", options: null }, { question: () => slow("that one") });
  expect((await asked.send("go")).status).toBe("completed");
});

test("chat.turnTimeoutMs is validated", () => {
  expect(validateConfig({ chat: { turnTimeoutMs: 3_600_000 } }).chat).toEqual({ turnTimeoutMs: 3_600_000 });
  expect(validateConfig({ chat: {} }).chat).toEqual({});
  expect(() => validateConfig({ chat: { turnTimeoutMs: 0 } })).toThrow();
  expect(() => validateConfig({ chat: { other: 1 } })).toThrow();
});

test("a subagent's clock skips the wait too", async () => {
  const realNow = Date.now.bind(Date);
  let skipped = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => realNow() + skipped);
  try {
    const provider = new MockProvider();
    const call = (id: string, name: string, input: unknown) =>
      mockMessage({ content: [toolUseBlock(id, name, input)], stop_reason: "tool_use" });
    provider.enqueue(call("1", "task", { description: "d", prompt: "p" }));
    provider.enqueue(call("2", "run_command", { command: "touch b.txt", timeout_ms: null }));
    provider.enqueue(mockMessage({ content: [{ type: "text", text: "child finished", citations: null }] }));
    provider.enqueue(mockMessage());
    const session = new ChatSession({
      provider,
      cwd: root,
      // The person takes eleven minutes, past a subagent's ten.
      approval: async () => {
        skipped += 11 * 60_000;
        return true;
      },
    });
    expect((await session.send("go")).status).toBe("completed");
    expect(JSON.stringify(session.messages)).toContain("subagent status: completed");
  } finally {
    clock.mockRestore();
  }
});
