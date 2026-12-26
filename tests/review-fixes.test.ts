import { test, expect, afterAll, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { ChatSession } from "../src/chat/session";
import { LoopGuards } from "../src/loop/guards";
import { runAgentTurn } from "../src/loop/step";
import { AnthropicProvider } from "../src/providers/anthropic";
import { OpenAICompatProvider } from "../src/providers/openai";
import { ResponsesProvider } from "../src/providers/responses";
import { ProviderError } from "../src/providers/types";
import { workspaceTools, type ToolExecutor } from "../src/tools";
import { boundOutput, SPILL_DIR } from "../src/tools/output";
import { replaceLoosely } from "../src/tools/tracker";
import { MockProvider, MockStreamClient, mockMessage, toolUseBlock } from "./mockProvider";

const dirs: string[] = [];
const fixture = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-review-"));
  dirs.push(dir);
  return dir;
};
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const call = (id: string, name: string, input: Record<string, unknown>) =>
  mockMessage({ stop_reason: "tool_use", content: [toolUseBlock(id, name, input)] });
const saved = (out: string): string => /full output: (\S+)/.exec(out)?.[1] ?? "";
const fake = (name: string, content: string): ToolExecutor => ({
  name,
  definition: { name, description: name, input_schema: { type: "object", properties: {} } },
  execute: async () => ({ content }),
});

test("a symlinked spill directory is never written, read or expired", () => {
  for (const link of [".shepherd", SPILL_DIR]) {
    const root = fixture();
    const outside = fixture();
    const target = link === SPILL_DIR ? outside : join(outside, "tool-output");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "notes.txt"), "mine");
    writeFileSync(join(target, ".gitignore"), "node_modules\n");
    utimesSync(join(target, "notes.txt"), new Date(0), new Date(0));
    if (link === SPILL_DIR) mkdirSync(join(root, ".shepherd"));
    symlinkSync(outside, join(root, link));
    expect(boundOutput("z".repeat(100), 10, root)).not.toContain("full output");
    expect(readFileSync(join(target, "notes.txt"), "utf8")).toBe("mine");
    expect(readFileSync(join(target, ".gitignore"), "utf8")).toBe("node_modules\n");
    expect(readdirSync(target)).toHaveLength(2);
  }
});

test("a linked .gitignore is not written through, and the same output keeps the same name", () => {
  const root = fixture();
  const victim = join(fixture(), "victim");
  writeFileSync(victim, "keep");
  mkdirSync(join(root, SPILL_DIR), { recursive: true });
  symlinkSync(victim, join(root, SPILL_DIR, ".gitignore"));
  const first = boundOutput("z".repeat(100), 10, root);
  utimesSync(join(root, saved(first)), new Date(0), new Date(0));
  expect(boundOutput("z".repeat(100), 10, root)).toBe(first);
  expect(existsSync(join(root, saved(first)))).toBe(true);
  expect(readFileSync(victim, "utf8")).toBe("keep");
  rmSync(join(root, saved(first)));
  symlinkSync(victim, join(root, saved(first)));
  expect(boundOutput("z".repeat(100), 10, root)).not.toContain("full output");
});

test("a line too long to read at once is wrapped in the saved file", () => {
  const root = fixture();
  const read = (text: string) => readFileSync(join(root, saved(boundOutput(text, 1_000, root))), "utf8");
  const wrapped = read("j".repeat(90_000));
  expect(wrapped.split("\n")).toHaveLength(45);
  expect(wrapped.replaceAll("\n", "")).toHaveLength(90_000);
  expect(read("k".repeat(30_000))).toBe("k".repeat(30_000));
});

test("plan mode still saves a long output", async () => {
  const root = fixture();
  const provider = new MockProvider();
  const session = new ChatSession({ provider, cwd: root, permissionMode: "plan", extraTools: [fake("web_fetch", "b".repeat(70_000))], approval: async () => true });
  provider.enqueue(call("a", "web_fetch", {}));
  provider.enqueue(mockMessage());
  await session.send("go");
  expect(JSON.stringify(session.messages)).toContain("full output");
});

test("an in-stream server error or dropped stream is sent again", async () => {
  const classify = async (error: unknown) => {
    const client = new MockStreamClient();
    client.enqueueError(error);
    return new AnthropicProvider({ client })
      .step({ system: "s", messages: [{ role: "user", content: "hi" }], tools: [] })
      .then(() => undefined, (e: unknown) => e as ProviderError);
  };
  const inStream = Object.assign(new Anthropic.APIError(undefined as unknown as number, {}, "x", new Headers()), {
    message: '{"type":"error","error":{"type":"api_error","message":"Internal server error"}}',
  });
  expect(await classify(inStream)).toMatchObject({ retryable: true, retried: false });
  expect(await classify(new Anthropic.AnthropicError("terminated"))).toMatchObject({ kind: "connection", retried: false });
  expect(await classify(new Error("boom"))).toMatchObject({ kind: "unknown" });
});

test("a reply restarted after partial text says so", async () => {
  for (const error of [new ProviderError("connection", "dropped"), new ProviderError("api", "busy", { retryable: true })]) {
    class Dropping extends MockProvider {
      override step(options: Parameters<MockProvider["step"]>[0]): ReturnType<MockProvider["step"]> {
        if (this.stepCalls.length === 0) options.onDelta?.("half a rep");
        return super.step(options);
      }
    }
    const provider = new Dropping();
    let screen = "";
    provider.enqueueError(error);
    provider.enqueue(mockMessage());
    await runAgentTurn({
      provider,
      system: "s",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      permissions: [],
      guards: new LoopGuards({ maxIterations: 5, loopWindow: 10, loopMaxRepeats: 5 }),
      runId: "r",
      sessionId: "s",
      onDelta: (t) => (screen += t),
    });
    expect(screen).toContain("half a rep\n[the connection failed — the reply starts again]");
  }
});

test("a subagent with a single large result still recovers", async () => {
  const root = fixture();
  writeFileSync(join(root, "a.txt"), "x".repeat(40_000));
  const provider = new MockProvider();
  const session = new ChatSession({ provider, cwd: root });
  provider.enqueue(call("d", "task", { description: "work", prompt: "do it", mode: "work" }));
  provider.enqueue(call("r", "read_file", { path: "a.txt", offset: null, limit: null }));
  provider.enqueueError(new ProviderError("bad-request", "too long", { overflow: true }));
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "child done", citations: null }] }));
  provider.enqueue(mockMessage());
  await session.send("delegate");
  const sent = (i: number) => JSON.stringify(provider.stepCalls[i]?.messages);
  expect(sent(2)).toContain("xxxx");
  expect(sent(3)).not.toContain("xxxx");
  expect(sent(4)).toContain("subagent status: completed");
});

test("overwriting needs the whole file read, and reading it again after the history is gone", async () => {
  const root = fixture();
  writeFileSync(join(root, "a.txt"), "1\n2\n3\n4");
  const tools = workspaceTools({ root, sandbox: { mode: "local", network: "none" } });
  const run = (name: string, input: Record<string, unknown>) => (tools.find((t) => t.name === name) as ToolExecutor).execute(input);
  const read = (offset: number | null, limit: number | null) => run("read_file", { path: "a.txt", offset, limit });
  const write = () => run("write_file", { path: "a.txt", content: "1\n2\n3\n4" });
  await read(null, 0);
  await read(3, null);
  expect((await write()).content).toContain("not been read in full");
  await run("edit_file", { path: "a.txt", old_string: "4", new_string: "4", replace_all: null });
  expect((await write()).isError).toBe(true);
  await read(1, 2);
  expect((await write()).isError).toBeUndefined();
  tools.forEach((t) => t.forget?.());
  expect((await write()).isError).toBe(true);
  // A read cut at the size cap has not shown the rest.
  writeFileSync(join(root, "a.txt"), Array.from({ length: 100 }, () => "y".repeat(1_000)).join("\n"));
  await read(null, null);
  expect((await write()).isError).toBe(true);
  await read(49, null);
  await read(98, null);
  expect((await write()).isError).toBeUndefined();
});

test("/clear, rewind and compaction forget what was read", async () => {
  const root = fixture();
  writeFileSync(join(root, "a.txt"), "old");
  const provider = new MockProvider();
  const session = new ChatSession({ provider, cwd: root, approval: async () => true });
  const step = async (name: string, input: Record<string, unknown>) => {
    provider.enqueue(call("c", name, input));
    provider.enqueue(mockMessage());
    await session.send("go");
  };
  await step("read_file", { path: "a.txt", offset: null, limit: null });
  session.reset();
  await step("write_file", { path: "a.txt", content: "new" });
  expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("old");
});

test("deleting whole lines by a loose match leaves no blank line", () => {
  expect(replaceLoosely("a\nfoo  \nb\n", "foo\n", "")).toBe("a\nb\n");
  expect(replaceLoosely("a\nfoo  \nb\n", "foo\n", "\n")).toBe("a\n\nb\n");
  expect(replaceLoosely("a\nfoo  \nb\n", "foo", "")).toBe("a\n\nb\n");
});

test("a failed request leaves no idle timer running", async () => {
  let signal: AbortSignal | undefined;
  const failing = (status: number) =>
    (async (_u: unknown, init?: RequestInit) => {
      signal ??= init?.signal ?? undefined;
      return new Response("{}", { status });
    }) as unknown as typeof fetch;
  const request = { system: "s", messages: [{ role: "user" as const, content: "hi" }], tools: [], onDelta: () => {} };
  for (const status of [500, 400]) {
    signal = undefined;
    const provider = new OpenAICompatProvider({ model: "m", baseUrl: "http://x/v1", requestTimeoutMs: 40, fetchImpl: failing(status) });
    await provider.step(request).catch(() => {});
    await Bun.sleep(80);
    expect((signal as AbortSignal | undefined)?.aborted).toBe(false);
  }
  const cleared = spyOn(globalThis, "clearTimeout");
  const set = spyOn(globalThis, "setTimeout");
  await new ResponsesProvider({ model: "m", baseUrl: "http://x/v1", fetchImpl: failing(500) }).step(request).catch(() => {});
  const idle = set.mock.results[set.mock.calls.findIndex((c) => c[1] === 600_000)]?.value as unknown;
  expect(cleared.mock.calls.some((c) => c[0] === idle)).toBe(true);
  set.mockRestore();
  cleared.mockRestore();
});

test("a subagent's edit reports the errors it left", async () => {
  const root = fixture();
  const provider = new MockProvider();
  const session = new ChatSession({ provider, cwd: root, extraTools: [fake("lsp_diagnostics", "b.ts:1:1 [error] ts: broken")], approval: async () => true });
  provider.enqueue(call("d", "task", { description: "work", prompt: "do it", mode: "work" }));
  provider.enqueue(call("w", "write_file", { path: "b.ts", content: "x" }));
  provider.enqueue(mockMessage());
  provider.enqueue(mockMessage());
  await session.send("delegate");
  expect(JSON.stringify(provider.stepCalls[2]?.messages)).toContain("errors now in this file");
});
