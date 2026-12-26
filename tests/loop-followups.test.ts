import { test, expect, afterAll } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { ChatSession } from "../src/chat/session";
import { runAgentTurn } from "../src/loop/step";
import { LoopGuards } from "../src/loop/guards";
import { AnthropicProvider } from "../src/providers/anthropic";
import { ProviderError, type ProviderStepOptions, type ProviderStepResult } from "../src/providers/types";
import { boundOutput, SPILL_DIR } from "../src/tools/output";
import { MockProvider, MockStreamClient, mockMessage, toolUseBlock } from "./mockProvider";

const dirs: string[] = [];
const fixture = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-followups-"));
  dirs.push(dir);
  return dir;
};
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const call = (id: string, name: string, input: Record<string, unknown>) =>
  mockMessage({ stop_reason: "tool_use", content: [toolUseBlock(id, name, input)] });
const delegate = call("d", "task", { description: "work", prompt: "do it", mode: "work" });

/** Hangs until the request's signal aborts, once the queue says to. */
class Hanging extends MockProvider {
  hung = 0;
  constructor(private readonly after: number) {
    super();
  }
  override step(options: ProviderStepOptions): Promise<ProviderStepResult> {
    if (this.stepCalls.length < this.after) return super.step(options);
    this.hung++;
    return new Promise((_resolve, reject) => {
      if (options.signal?.aborted === true) reject(new Error("aborted"));
      options.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
  }
}

test("an interrupt stops a subagent's command and its remaining steps", async () => {
  const root = fixture();
  const provider = new MockProvider();
  const session = new ChatSession({ provider, cwd: root, approval: async () => true });
  provider.enqueue(delegate);
  provider.enqueue(call("c", "run_command", { command: "sleep 20; touch finished", timeout_ms: null }));
  provider.enqueue(call("n", "run_command", { command: "touch next", timeout_ms: null }));
  const sent = session.send("delegate");
  await Bun.sleep(400);
  const at = Date.now();
  session.requestInterrupt();
  expect((await sent).status).toBe("interrupted");
  expect(Date.now() - at).toBeLessThan(5_000);
  expect(provider.stepCalls).toHaveLength(2);
  expect(existsSync(join(root, "finished"))).toBe(false);
  expect(existsSync(join(root, "next"))).toBe(false);
});

test("a subagent with a full window clears old results and sends the step again", async () => {
  const root = fixture();
  writeFileSync(join(root, "a.txt"), "x".repeat(4000));
  const provider = new MockProvider();
  const session = new ChatSession({ provider, cwd: root });
  provider.enqueue(delegate);
  for (let i = 0; i < 6; i++) provider.enqueue(call(`r${i}`, "read_file", { path: "a.txt", offset: i + 1, limit: null }));
  const thought = { type: "thinking" as const, thinking: "hmm", signature: "sig" };
  provider.enqueue(
    mockMessage({ stop_reason: "tool_use", content: [thought, toolUseBlock("t", "read_file", { path: "a.txt", offset: null, limit: null })] }),
  );
  provider.enqueueError(new ProviderError("bad-request", "too long", { overflow: true }));
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "child done", citations: null }] }));
  provider.enqueue(mockMessage());
  await session.send("delegate");
  const sent = (i: number) => JSON.stringify(provider.stepCalls[i]?.messages);
  // 1 parent, 7 child, the refused one, its retry, then the parent again.
  expect(provider.stepCalls).toHaveLength(11);
  expect(sent(9).length).toBeLessThan(sent(8).length);
  expect(sent(8)).toContain("hmm");
  expect(sent(9)).not.toContain("hmm");
  expect(sent(9)).toContain("do it");
  expect(sent(10)).toContain("subagent status: completed");
});

test("an interrupt while recovering from a full window is reported as an interrupt", async () => {
  const provider = new Hanging(2);
  const session = new ChatSession({ provider, cwd: fixture() });
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "earlier reply", citations: null }] }));
  await session.send("first");
  provider.enqueueError(new ProviderError("bad-request", "too long", { overflow: true }));
  const sent = session.send("second");
  await Bun.sleep(50);
  session.requestInterrupt();
  expect((await sent).status).toBe("interrupted");
  expect(JSON.stringify(session.messages)).toContain("earlier reply");
});

test("the loop does not re-send what the Anthropic client already retried", async () => {
  const classify = async (error: unknown) => {
    const client = new MockStreamClient();
    client.enqueueError(error);
    return new AnthropicProvider({ client })
      .step({ system: "s", messages: [{ role: "user", content: "hi" }], tools: [] })
      .then(() => undefined, (e: unknown) => e as ProviderError);
  };
  const headers = new Headers();
  const api = (status: number | undefined, message: string) =>
    Object.assign(new Anthropic.APIError(status as number, {}, message, headers), { message });
  expect(await classify(api(529, "busy"))).toMatchObject({ retried: true });
  expect(await classify(new Anthropic.RateLimitError(429, {}, "rate", headers))).toMatchObject({ retried: true });
  expect(await classify(new Anthropic.APIConnectionError({ message: "down" }))).toMatchObject({ retried: true });
  expect(await classify(api(undefined, "overloaded_error"))).toMatchObject({ retryable: true, retried: false });

  for (const error of [
    new ProviderError("rate-limit", "r", { retried: true }),
    new ProviderError("connection", "c", { retried: true }),
    new ProviderError("api", "a", { retryable: true, retried: true }),
  ]) {
    const provider = new MockProvider();
    provider.enqueueError(error);
    const result = await runAgentTurn({
      provider,
      system: "s",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      permissions: [],
      guards: new LoopGuards({ maxIterations: 5, loopWindow: 10, loopMaxRepeats: 5 }),
      runId: "r",
      sessionId: "s",
    });
    expect(result.status).toBe("provider-error");
    expect(provider.stepCalls).toHaveLength(1);
  }
});

test("an interrupt during the history summary leaves the history alone", async () => {
  const provider = new Hanging(1);
  const session = new ChatSession({ provider, cwd: fixture(), contextWindow: 2_000 });
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "y".repeat(12_000), citations: null }] }));
  await session.send("first");
  const sent = session.send("second");
  await Bun.sleep(30);
  session.requestInterrupt();
  expect((await sent).status).toBe("interrupted");
  expect(provider.hung).toBe(1);
  expect(JSON.stringify(session.messages)).toContain("y".repeat(12_000));
});

test("an interrupt during the safety check neither runs the tool nor asks", async () => {
  const root = fixture();
  const judge = new Hanging(0);
  const agent = new MockProvider();
  let asked = 0;
  const session = new ChatSession({
    provider: agent,
    cwd: root,
    autoMode: { classifier: () => judge },
    permissionMode: "auto",
    approval: async () => (asked++, true),
  });
  agent.enqueue(call("c", "run_command", { command: "touch made.txt", timeout_ms: null }));
  const sent = session.send("make it");
  await Bun.sleep(100);
  session.requestInterrupt();
  expect((await sent).status).toBe("interrupted");
  expect(judge.hung).toBe(1);
  expect(asked).toBe(0);
  expect(existsSync(join(root, "made.txt"))).toBe(false);
});

test("saving an output expires old ones and keeps the new one private", () => {
  const root = fixture();
  const dir = join(root, SPILL_DIR);
  mkdirSync(dir, { recursive: true });
  const aged = (name: string, days: number) => {
    writeFileSync(join(dir, name), "o");
    const at = new Date(Date.now() - days * 86_400_000);
    utimesSync(join(dir, name), at, at);
  };
  aged("old.txt", 8);
  aged("recent.txt", 6);
  aged("keep.log", 8);
  const path = /full output: (\S+)/.exec(boundOutput("z".repeat(100), 10, root))?.[1] ?? "";
  expect(statSync(join(root, path)).mode & 0o777).toBe(0o600);
  expect(existsSync(join(dir, "old.txt"))).toBe(false);
  expect(existsSync(join(dir, "recent.txt"))).toBe(true);
  expect(existsSync(join(dir, "keep.log"))).toBe(true);
});
