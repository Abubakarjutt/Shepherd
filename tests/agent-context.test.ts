/** What the model is given between steps (spec .shepherd/specs/agent-context.md). */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measure } from "../bench/run";
import { clearStaleToolResults, keepResultTokens } from "../src/chat/compaction";
import { environmentNote } from "../src/chat/prompt";
import { ChatSession } from "../src/chat/session";
import { LoopGuards } from "../src/loop/guards";
import { OpenAICompatProvider } from "../src/providers/openai";
import type { ToolExecutor } from "../src/tools";

const root = mkdtempSync(join(tmpdir(), "shepherd-context-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("the model is told its folder, system, date and git state", () => {
  const plain = environmentNote(root, new Date(2026, 0, 5));
  expect(plain).toContain(`Working directory: ${root}`);
  expect(plain).toContain("Today's date: 2026-01-05");
  expect(plain).toContain("not a repository");
  Bun.spawnSync(["git", "init", "-q", "-b", "trunk", root]);
  writeFileSync(join(root, "a"), "a");
  expect(environmentNote(root)).toContain("branch trunk, 1 uncommitted paths");
});

test("reasoning goes back within a turn, under the server's field, and not after it", async () => {
  const bodies: { messages: Record<string, unknown>[] }[] = [];
  const replies = [
    [{ reasoning_content: "look first" }, { tool_calls: [{ index: 0, id: "c1", function: { name: "peek", arguments: "{}" } }] }],
    [{ tool_calls: [{ index: 0, id: "c2", function: { name: "peek", arguments: "{}" } }] }],
    [{ content: "done" }],
    [{ content: "again" }],
  ];
  const fetchImpl = (async (_url: string, init: { body: string }) => {
    bodies.push(JSON.parse(init.body) as (typeof bodies)[number]);
    const chunks = (replies[bodies.length - 1] ?? []).map((delta) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
    return new Response(`${chunks.join("")}data: [DONE]\n\n`);
  }) as unknown as typeof fetch;
  const peek: ToolExecutor = {
    name: "peek",
    definition: { name: "peek", description: "d", input_schema: { type: "object", properties: {} } },
    execute: async () => ({ content: "seen" }),
  };
  const session = new ChatSession({
    provider: new OpenAICompatProvider({ model: "m", baseUrl: "http://x/v1", fetchImpl }),
    cwd: root,
    extraTools: [peek],
    permissions: [{ action: "peek", effect: "allow" }],
  });
  await session.send("one", () => {});
  await session.send("two", () => {});
  const assistant = (i: number) => (bodies[i]?.messages ?? []).filter((m) => m["role"] === "assistant");
  expect(assistant(1)[0]?.["reasoning_content"]).toBe("look first");
  expect(JSON.stringify(bodies[2])).toContain("[same result as before]");
  expect(JSON.stringify(bodies[3])).not.toContain("look first");
});

test("a repeated call with the same result is marked until something is edited", () => {
  const guards = new LoopGuards({ enabled: true, maxIterations: 1, loopWindow: 10, loopMaxRepeats: 5 });
  const run = () => guards.noteResult("run_command", "run_command:{t}", { content: "same" }).content;
  expect(run()).toBe("same");
  expect(run()).toContain("returned this 2 times");
  guards.noteResult("edit_file", "edit_file:{}", { content: "ok" });
  expect(run()).toBe("same");
  expect(guards.noteResult("jobs", "j", { content: "running" }).content).toBe("running");
  expect(guards.noteResult("jobs", "j", { content: "running" }).content).toBe("running");
});

test("recent results are kept by size, never fewer than three", () => {
  const messages = Array.from({ length: 10 }, (_, i) => [
    { role: "assistant" as const, content: [{ type: "tool_use" as const, id: `t${String(i)}`, name: "read_file", input: {} }] },
    { role: "user" as const, content: [{ type: "tool_result" as const, tool_use_id: `t${String(i)}`, content: "x".repeat(4000) }] },
  ]).flat();
  expect(clearStaleToolResults(structuredClone(messages), { keepTokens: 6000 })).toBe(4);
  expect(clearStaleToolResults(structuredClone(messages), { keepTokens: 10 })).toBe(7);
  expect(keepResultTokens(128_000)).toBe(19_200);
  expect(keepResultTokens(1_000_000)).toBe(20_000);
});

test("the benchmark still counts a rerun whose result carries the note", () => {
  const line = (content: object) => JSON.stringify({ type: "message", message: { content: [content] } });
  const run = (id: string, output: string) => [
    line({ type: "tool_use", id, name: "run_command", input: { command: "t" } }),
    line({ type: "tool_result", tool_use_id: id, content: output }),
  ];
  const marked = "ok\n[same result as before] This exact call has now returned this 2 times.";
  expect(measure([...run("1", "ok"), ...run("2", marked), ...run("3", marked)].join("\n")).reruns).toBe(2);
});
