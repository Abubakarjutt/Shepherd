import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { ChatSession } from "../src/chat/session";
import { isSignedThinking, withoutThinking } from "../src/chat/compaction";
import { sessionsDir } from "../src/chat/persistence";
import { ProviderError, isOverflowMessage, retryAfterMs, type ProviderStepOptions } from "../src/providers/types";
import { OpenAICompatProvider } from "../src/providers/openai";
import { MockProvider, mockMessage, toolUseBlock } from "./mockProvider";

const dirs: string[] = [];
const fixture = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-recovery-"));
  dirs.push(dir);
  return dir;
};
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const text = (t: string) => mockMessage({ content: [{ type: "text", text: t, citations: null }] });
const overflow = () => new ProviderError("bad-request", "prompt is too long", { overflow: true });

test("overflow and retry-after are recognised", () => {
  expect(isOverflowMessage("This model's maximum context length is 8192 tokens")).toBe(true);
  expect(isOverflowMessage("context_length_exceeded")).toBe(true);
  expect(isOverflowMessage("invalid tool schema")).toBe(false);
  expect(retryAfterMs("2")).toBe(2000);
  expect(retryAfterMs("999")).toBe(60_000);
  expect(retryAfterMs(new Date(5_000).toUTCString(), 0)).toBe(5_000);
  expect(retryAfterMs(undefined)).toBeUndefined();
  expect(retryAfterMs("soon")).toBeUndefined();
});

test("a full window trims the history and sends the step again, once", async () => {
  const provider = new MockProvider();
  const session = new ChatSession({ provider, cwd: fixture() });
  provider.enqueue(text("first answer"));
  await session.send("first question");
  provider.enqueueError(overflow());
  provider.enqueue(text("a summary")); // the trim
  provider.enqueue(text("recovered"));
  const result = await session.send("second question");
  expect(result.status).toBe("completed");
  expect(result.replyText).toBe("recovered");

  provider.enqueueError(overflow());
  provider.enqueue(text("another summary"));
  provider.enqueueError(overflow());
  const again = await session.send("third question");
  expect(again.status).toBe("provider-error");
});

test("a server error is re-sent; other api errors are not", async () => {
  const provider = new MockProvider();
  const session = new ChatSession({ provider, cwd: fixture() });
  provider.enqueueError(new ProviderError("api", "overloaded", { retryable: true }));
  provider.enqueue(text("ok"));
  expect((await session.send("hi")).status).toBe("completed");
  provider.enqueueError(new ProviderError("api", "bad response"));
  expect((await session.send("hi")).status).toBe("provider-error");
});

test("each step is in the session log before the next one starts", async () => {
  const cwd = fixture();
  writeFileSync(join(cwd, "a.txt"), "alpha");
  const provider = new MockProvider();
  const session = new ChatSession({ provider, cwd, persist: true });
  let logAtSecondStep = "";
  const original = provider.step.bind(provider);
  let steps = 0;
  provider.step = async (options: ProviderStepOptions) => {
    if (++steps === 2) logAtSecondStep = readFileSync(join(sessionsDir(cwd), `${session.sessionId}.jsonl`), "utf8");
    return original(options);
  };
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("t1", "read_file", { path: "a.txt", offset: null, limit: null })],
    }),
  );
  provider.enqueue(text("done"));
  await session.send("read it");
  expect(logAtSecondStep).toContain("read it");
  expect(logAtSecondStep).toContain("1|alpha");
  const final = readFileSync(join(sessionsDir(cwd), `${session.sessionId}.jsonl`), "utf8");
  expect(final.split("1|alpha").length).toBe(2); // written once
});

test("signed thinking goes when history is rewritten; another server's reasoning stays", () => {
  const signed = { type: "thinking", thinking: "t", signature: "s" };
  const other = { type: "redacted_thinking", data: "openai-reasoning-text:{}" };
  const message = { role: "assistant", content: [signed, other, { type: "text", text: "x" }] } as Anthropic.Beta.BetaMessageParam;
  const kept = withoutThinking(message, isSignedThinking);
  expect(JSON.stringify(kept)).not.toContain("signature");
  expect(JSON.stringify(kept)).toContain("openai-reasoning-text");
  expect(withoutThinking({ role: "assistant", content: [signed] } as Anthropic.Beta.BetaMessageParam)).toBeNull();
});

test("a silent stream is a connection error, and a long busy one is not cut", async () => {
  const chunk = (s: string) => new TextEncoder().encode(s);
  const stream = (gapMs: number, chunks: number): typeof fetch =>
    (async (_url: unknown, init?: RequestInit) =>
      new Response(
        new ReadableStream({
          async start(controller) {
            init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
            for (let i = 0; i < chunks; i++) {
              await Bun.sleep(gapMs);
              if (init?.signal?.aborted) return;
              controller.enqueue(chunk(`data: {"choices":[{"delta":{"content":"a"}}]}\n`));
            }
            controller.close();
          },
        }),
      )) as typeof fetch;
  const step = (fetchImpl: typeof fetch) =>
    new OpenAICompatProvider({ model: "m", baseUrl: "http://x/v1", requestTimeoutMs: 120, fetchImpl }).step({
      system: "s",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      onDelta: () => {},
    });
  const long = await step(stream(40, 6));
  expect(JSON.stringify(long.message.content)).toContain("aaaaaa");
  await expect(step(stream(400, 1))).rejects.toMatchObject({ kind: "connection" });
});
