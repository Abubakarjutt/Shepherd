import { test, expect, afterAll } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatSession } from "../src/chat/session";
import { workspaceTools, type ToolExecutor } from "../src/tools";
import { replaceLoosely } from "../src/tools/tracker";
import type { ProviderStepOptions, ProviderStepResult, StreamMessagesClient } from "../src/providers/types";
import { OpenAICompatProvider } from "../src/providers/openai";
import { ResponsesProvider } from "../src/providers/responses";
import { AnthropicProvider } from "../src/providers/anthropic";
import { MockProvider, MockStreamClient, mockMessage, toolUseBlock } from "./mockProvider";

const dirs: string[] = [];
const fixture = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-discipline-"));
  dirs.push(dir);
  return dir;
};
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const toolsFor = (root: string) => {
  const all = workspaceTools({ root, sandbox: { mode: "local", network: "none" } });
  return (name: string, input: Record<string, unknown>, signal?: AbortSignal) =>
    (all.find((t) => t.name === name) as ToolExecutor).execute(input, signal);
};
const read = { path: "a.txt", offset: null, limit: null };
const edit = (old_string: string, new_string: string) => ({ path: "a.txt", old_string, new_string, replace_all: null });

test("an existing file is read before it is overwritten", async () => {
  const root = fixture();
  writeFileSync(join(root, "a.txt"), "mine");
  const run = toolsFor(root);
  const blind = await run("write_file", { path: "a.txt", content: "new" });
  expect(blind.isError).toBe(true);
  expect(blind.content).toContain("has not been read");
  expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("mine");
  await run("read_file", read);
  expect((await run("write_file", { path: "a.txt", content: "new" })).isError).toBeUndefined();
  expect((await run("write_file", { path: "a.txt", content: "newer" })).isError).toBeUndefined();
  expect((await run("write_file", { path: "b.txt", content: "fresh" })).isError).toBeUndefined();
});

test("a file changed since it was read is read again first", async () => {
  const root = fixture();
  writeFileSync(join(root, "a.txt"), "one");
  const run = toolsFor(root);
  await run("read_file", read);
  writeFileSync(join(root, "a.txt"), "one two");
  for (const out of [await run("edit_file", edit("one", "1")), await run("write_file", { path: "a.txt", content: "x" })]) {
    expect(out.isError).toBe(true);
    expect(out.content).toContain("changed on disk");
  }
  await run("read_file", read);
  expect((await run("edit_file", edit("one", "1"))).isError).toBeUndefined();
});

test("an edit that differs only in trailing space or line endings applies, once", async () => {
  expect(replaceLoosely("a  \nb\nc\n", "a\nb\n", "x\ny\n")).toBe("x\ny\nc\n");
  expect(replaceLoosely("a\r\nb\r\nc\r\n", "b", "x\ny")).toBe("a\r\nx\r\ny\r\nc\r\n");
  expect(replaceLoosely("k \nk\t\n", "k", "z")).toBeUndefined();
  expect(replaceLoosely("  a\n", "a", "z")).toBeUndefined();
  expect(replaceLoosely("a\n", "\n\n", "z")).toBeUndefined();
  const root = fixture();
  writeFileSync(join(root, "a.txt"), "let x = 1;   \nend\n");
  const run = toolsFor(root);
  const out = await run("edit_file", edit("let x = 1;\nend", "let x = 2;\nend"));
  expect(out.content).toContain("trailing space");
  expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("let x = 2;\nend\n");
  expect((await run("edit_file", edit("absent", "z"))).isError).toBe(true);
});

test("a replacement is written as given, dollar signs included", async () => {
  const root = fixture();
  writeFileSync(join(root, "a.txt"), "price");
  await toolsFor(root)("edit_file", edit("price", "$& $1"));
  expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("$& $1");
});

test("an edit's result reports the errors it left", async () => {
  const root = fixture();
  writeFileSync(join(root, "a.txt"), "ok");
  const lsp: ToolExecutor = {
    name: "lsp_diagnostics",
    definition: { name: "lsp_diagnostics", description: "d", input_schema: { type: "object", properties: {} } },
    execute: async (input) => ({
      content: `${(input as { paths: string[] }).paths[0]}:1:1 [error] ts: broken\na.txt:2:1 [warning] ts: meh`,
    }),
  };
  const provider = new MockProvider();
  const session = new ChatSession({ provider, cwd: root, extraTools: [lsp], approval: async () => true });
  provider.enqueue(mockMessage({ stop_reason: "tool_use", content: [toolUseBlock("t", "edit_file", edit("ok", "bad"))] }));
  provider.enqueue(mockMessage());
  await session.send("break it");
  const log = JSON.stringify(session.messages);
  expect(log).toContain("[errors now in this file]");
  expect(log).toContain("a.txt:1:1 [error] ts: broken");
  expect(log).not.toContain("meh");
});

test("an interrupt cancels the model call in flight", async () => {
  class Hanging extends MockProvider {
    override step(options: ProviderStepOptions): Promise<ProviderStepResult> {
      return new Promise((_resolve, reject) => {
        options.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }
  }
  const session = new ChatSession({ provider: new Hanging(), cwd: fixture() });
  const sent = session.send("hi");
  await Bun.sleep(20);
  session.requestInterrupt();
  expect((await sent).status).toBe("interrupted");
  expect(session.messages).toHaveLength(1);
});

test("an interrupt kills the running command and keeps the history whole", async () => {
  const root = fixture();
  const provider = new MockProvider();
  const session = new ChatSession({ provider, cwd: root, approval: async () => true });
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("t", "run_command", { command: "echo started; sleep 20; touch finished", timeout_ms: null })],
    }),
  );
  const sent = session.send("run");
  await Bun.sleep(400);
  const at = Date.now();
  session.requestInterrupt();
  const result = await sent;
  expect(Date.now() - at).toBeLessThan(5_000);
  expect(result.status).toBe("interrupted");
  expect(existsSync(join(root, "finished"))).toBe(false);
  expect(JSON.stringify(session.messages)).toContain("stopped by the user");
});

test("every provider hands the stop signal to its request", async () => {
  const seen: AbortSignal[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    if (init?.signal) seen.push(init.signal);
    return new Response("nope", { status: 400 });
  }) as unknown as typeof fetch;
  const stop = new AbortController();
  const request = { system: "s", messages: [{ role: "user" as const, content: "hi" }], tools: [], signal: stop.signal };
  await new OpenAICompatProvider({ model: "m", baseUrl: "http://x/v1", fetchImpl }).step(request).catch(() => {});
  await new ResponsesProvider({ model: "m", baseUrl: "http://x/v1", fetchImpl }).step(request).catch(() => {});
  stop.abort();
  expect(seen).toHaveLength(2);
  expect(seen.every((s) => s.aborted)).toBe(true);

  let passed: AbortSignal | undefined;
  const client = new MockStreamClient();
  client.enqueue(mockMessage());
  const stream = client.beta.messages.stream;
  const spy: StreamMessagesClient = {
    beta: { messages: { stream: (params, options) => ((passed = options?.signal), stream(params)) } },
  };
  await new AnthropicProvider({ client: spy }).step(request);
  expect(passed).toBe(stop.signal);
});
