import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { runAgentTurn } from "../src/loop/step";
import { LoopGuards } from "../src/loop/guards";
import { workspaceTools, type ToolExecutor } from "../src/tools";
import { boundOutput, MAX_TOOL_RESULT_CHARS, SPILL_DIR } from "../src/tools/output";
import { AnthropicProvider } from "../src/providers/anthropic";
import { MockProvider, MockStreamClient, mockMessage, toolUseBlock } from "./mockProvider";
import type { SessionEvent } from "../src/types";

const root = mkdtempSync(join(tmpdir(), "shepherd-efficiency-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const tools = workspaceTools({ root, sandbox: { mode: "local", network: "none" } });

const fake = (name: string, execute: ToolExecutor["execute"]): ToolExecutor => ({
  name,
  definition: { name, description: name, input_schema: { type: "object", properties: {}, required: [] } },
  execute,
});

async function turn(calls: Array<[string, string, unknown]>, available: ToolExecutor[], events: SessionEvent[] = []) {
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({ stop_reason: "tool_use", content: calls.map(([id, name, input]) => toolUseBlock(id, name, input)) }),
  );
  provider.enqueue(mockMessage());
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: "go" }];
  await runAgentTurn({
    provider,
    system: "s",
    messages,
    tools: available,
    permissions: [],
    guards: new LoopGuards({ enabled: true, maxIterations: 1, loopWindow: 10, loopMaxRepeats: 5 }),
    runId: "r",
    sessionId: "s",
    onEvent: (e) => events.push(e),
  });
  return messages[2]?.content as Anthropic.Beta.BetaToolResultBlockParam[];
}

const command = tools.find((t) => t.name === "run_command") as ToolExecutor;

test("Anthropic requests cache the conversation as well as the system prompt", async () => {
  const client = new MockStreamClient();
  client.enqueue(mockMessage());
  await new AnthropicProvider({ client }).step({ system: "s", messages: [{ role: "user", content: "hi" }], tools: [] });
  expect(client.calls[0]?.cache_control).toEqual({ type: "ephemeral" });
});

test("a long output keeps its head and tail and saves the rest", () => {
  const text = `HEAD${"x".repeat(5_000)}TAIL`;
  const out = boundOutput(text, 1_000, root);
  expect(out.startsWith("HEAD")).toBe(true);
  expect(out.endsWith("TAIL")).toBe(true);
  const path = /full output: (\S+)/.exec(out)?.[1] ?? "";
  expect(path.startsWith(SPILL_DIR)).toBe(true);
  expect(readFileSync(join(root, path), "utf8")).toBe(text);
  expect(readFileSync(join(root, SPILL_DIR, ".gitignore"), "utf8")).toBe("*\n");
  expect(boundOutput("short", 1_000, root)).toBe("short");
  expect(boundOutput(text, 1_000, undefined)).not.toContain("full output");
});

test("any tool's result is bounded where the loop records it", async () => {
  const huge = fake("mcp__big", async () => ({ content: "y".repeat(MAX_TOOL_RESULT_CHARS * 2) }));
  const results = await turn([["a", "mcp__big", {}]], [...tools, huge]);
  expect(String(results[0]?.content).length).toBeLessThan(MAX_TOOL_RESULT_CHARS + 500);
  expect(String(results[0]?.content)).toContain("chars cut");
});

test("run_command keeps the start of a long output", async () => {
  const out = await command.execute({ command: "echo FIRST; seq 1 20000; echo LAST", timeout_ms: null });
  expect(out.content).toContain("FIRST");
  expect(out.content).toContain("LAST");
  expect(out.content).toContain("full output:");
});

test("a command that times out returns what it printed", async () => {
  const out = await command.execute({ command: "echo partial; sleep 5", timeout_ms: 300 });
  expect(out.isError).toBe(true);
  expect(out.content).toContain("timed out after 300ms");
  expect(out.content).toContain("partial");
});

test("read-only calls run together and results and events keep call order", async () => {
  let release: () => void = () => {};
  const second = new Promise<void>((resolve) => { release = resolve; });
  // The first call can only finish if the second has started.
  const fetch = fake("web_fetch", async () => {
    await second;
    return { content: "one" };
  });
  const lsp = fake("lsp_diagnostics", async () => {
    release();
    return { content: "two" };
  });
  const events: SessionEvent[] = [];
  const allow = await turn([["a", "lsp_diagnostics", {}], ["b", "read_file", { path: "none", offset: null, limit: null }]], [lsp, ...tools], events);
  expect(allow.map((r) => r.tool_use_id)).toEqual(["a", "b"]);
  expect(events.filter((e) => e.type === "tool.call" || e.type === "tool.result").map((e) => e.type)).toEqual([
    "tool.call", "tool.result", "tool.call", "tool.result",
  ]);
  const both = await turn([["a", "read_file", {}], ["b", "lsp_diagnostics", {}]], [fake("read_file", fetch.execute), lsp]);
  expect(both.map((r) => r.content)).toEqual(["one", "two"]);
});
