/**
 * runAgentTurn tests — the inner tool-use loop. ALL mocks; no live API calls.
 *
 * Covers: stop_reason dispatch before tool execution (refusal / max_tokens /
 * pause_turn / tool_use / end_turn / unexpected), single-user-message tool
 * results, client-owned input validation (INVALID_JSON + schema errors),
 * permission denials as feedback, retry caps, loop guards, unknown tools,
 * and throwing tools coming back as is_error results (never dropped).
 */

import { test, expect, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { runAgentTurn } from "../src/loop/step";
import type { AgentTurnOptions } from "../src/loop/step";
import { LoopGuards } from "../src/loop/guards";
import { workspaceTools } from "../src/tools";
import type { ToolExecutor } from "../src/tools";
import { createDocsGate } from "../src/docs/enforce";
import { webFetchTool } from "../src/tools/webFetch";
import { ProviderError } from "../src/providers";
import type { Provider, ProviderStepOptions } from "../src/providers";
import { MockProvider, mockMessage, mockUsage, toolUseBlock } from "./mockProvider";
import type { DocsConfig, SessionEvent } from "../src/types";

const root = mkdtempSync(join(tmpdir(), "shepherd-step-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const tools = workspaceTools({ root, sandbox: { mode: "local", network: "none" } });

/** A tool whose execute() throws — unexpected failures must come back as is_error results. */
const boomTool: ToolExecutor = {
  name: "boom",
  definition: {
    name: "boom",
    description: "always throws",
    input_schema: { type: "object", properties: {}, required: [] },
  },
  execute: async () => {
    throw new Error("boom failed");
  },
};

function makeOptions(
  provider: MockProvider,
  messages: Anthropic.Beta.BetaMessageParam[],
  overrides: Partial<AgentTurnOptions> = {},
): AgentTurnOptions {
  return {
    provider,
    system: "You are Shepherd's fix agent.",
    messages,
    tools,
    permissions: [],
    guards: new LoopGuards({ enabled: true, maxIterations: 1, loopWindow: 10, loopMaxRepeats: 5 }),
    runId: "run_test",
    sessionId: "sess_test",
    ...overrides,
  };
}

const userMsg = (): Anthropic.Beta.BetaMessageParam[] => [{ role: "user", content: "go" }];

test("end_turn completes with the assistant turn appended", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const messages = userMsg();
  const result = await runAgentTurn(makeOptions(provider, messages));
  expect(result.status).toBe("completed");
  expect(result.steps).toBe(1);
  expect(result.toolCalls).toBe(0);
  expect(messages.length).toBe(2);
  expect(messages[1]?.role).toBe("assistant");
});

test("tool_use executes and returns results in a SINGLE user message", async () => {
  await writeFile(join(root, "note.txt"), "alpha\nbeta\ngamma");
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_1", "read_file", { path: "note.txt", offset: null, limit: null })],
    }),
  );
  provider.enqueue(mockMessage());
  const messages = userMsg();
  const events: SessionEvent[] = [];
  const result = await runAgentTurn(makeOptions(provider, messages, { onEvent: (e) => events.push(e) }));
  expect(result.status).toBe("completed");
  expect(result.steps).toBe(2);
  expect(result.toolCalls).toBe(1);
  // user, assistant(tool_use), user(tool_results), assistant(end_turn)
  expect(messages.length).toBe(4);
  expect(messages[2]?.role).toBe("user");
  const blocks = messages[2]?.content as Anthropic.Beta.BetaToolResultBlockParam[];
  expect(Array.isArray(blocks)).toBe(true);
  expect(blocks.length).toBe(1);
  expect(blocks[0]?.tool_use_id).toBe("tu_1");
  expect(blocks[0]?.type).toBe("tool_result");
  expect(String(blocks[0]?.content)).toContain("1|alpha");
  expect(events.filter((e) => e.type === "model.step").length).toBe(2);
  expect(events.some((e) => e.type === "tool.call" && e.tool === "read_file")).toBe(true);
  expect(events.some((e) => e.type === "tool.result" && e.ok === true)).toBe(true);
});

test("parallel tool_use blocks return together, in order, in one user message", async () => {
  await writeFile(join(root, "a.txt"), "AAA");
  await writeFile(join(root, "b.txt"), "BBB");
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [
        toolUseBlock("tu_a", "read_file", { path: "a.txt", offset: null, limit: null }),
        toolUseBlock("tu_b", "read_file", { path: "b.txt", offset: null, limit: null }),
      ],
    }),
  );
  provider.enqueue(mockMessage());
  const messages = userMsg();
  const result = await runAgentTurn(makeOptions(provider, messages));
  expect(result.status).toBe("completed");
  expect(result.toolCalls).toBe(2);
  // user, assistant(tool_use ×2), user(tool_results ×2), assistant(end_turn)
  expect(messages.length).toBe(4);
  const blocks = messages[2]?.content as Anthropic.Beta.BetaToolResultBlockParam[];
  expect(blocks.length).toBe(2);
  expect(blocks[0]?.tool_use_id).toBe("tu_a");
  expect(blocks[1]?.tool_use_id).toBe("tu_b");
});

test("unparseable tool input becomes an INVALID_JSON tool_result — never executed", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ stop_reason: "tool_use", content: [toolUseBlock("tu_bad", "read_file", "not json")] }));
  provider.enqueue(mockMessage());
  const messages = userMsg();
  const events: SessionEvent[] = [];
  const result = await runAgentTurn(makeOptions(provider, messages, { onEvent: (e) => events.push(e) }));
  expect(result.status).toBe("completed");
  const blocks = messages[2]?.content as Anthropic.Beta.BetaToolResultBlockParam[];
  expect(blocks[0]?.is_error).toBe(true);
  expect(JSON.parse(String(blocks[0]?.content)).INVALID_JSON).toBe("not json");
  // Validation failed before execution: no tool.call event, only a failed tool.result.
  expect(events.some((e) => e.type === "tool.call")).toBe(false);
  expect(events.some((e) => e.type === "tool.result" && e.ok === false)).toBe(true);
});

test("schema-invalid tool input is fed back as an error result", async () => {
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({ stop_reason: "tool_use", content: [toolUseBlock("tu_t", "read_file", { path: 123, offset: null, limit: null })] }),
  );
  provider.enqueue(mockMessage());
  const messages = userMsg();
  const result = await runAgentTurn(makeOptions(provider, messages));
  expect(result.status).toBe("completed");
  const blocks = messages[2]?.content as Anthropic.Beta.BetaToolResultBlockParam[];
  expect(blocks[0]?.is_error).toBe(true);
  expect(String(blocks[0]?.content)).toContain("expected type string");
});

test("permission denial blocks execution and feeds feedback", async () => {
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({ stop_reason: "tool_use", content: [toolUseBlock("tu_w", "write_file", { path: "secret.txt", content: "x" })] }),
  );
  provider.enqueue(mockMessage());
  const messages = userMsg();
  const events: SessionEvent[] = [];
  const result = await runAgentTurn(
    makeOptions(provider, messages, {
      permissions: [{ action: "write_file", resource: "secret.txt", effect: "deny" }],
      onEvent: (e) => events.push(e),
    }),
  );
  expect(result.status).toBe("completed");
  const blocks = messages[2]?.content as Anthropic.Beta.BetaToolResultBlockParam[];
  expect(blocks[0]?.is_error).toBe(true);
  expect(String(blocks[0]?.content)).toContain("denied by permission rule");
  expect(existsSync(join(root, "secret.txt"))).toBe(false);
  // The denial is still reported as a call + failed result (the model sees the attempt).
  expect(events.some((e) => e.type === "tool.call")).toBe(true);
  expect(events.some((e) => e.type === "tool.result" && e.ok === false)).toBe(true);
});

test("permission denial matches web_fetch by URL resource (prefix match)", async () => {
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_f", "web_fetch", { url: "https://blocked.example/page" })],
    }),
  );
  provider.enqueue(mockMessage());
  const messages = userMsg();
  const result = await runAgentTurn(
    makeOptions(provider, messages, {
      tools: [...tools, webFetchTool()],
      permissions: [{ action: "web_fetch", resource: "https://blocked.example", effect: "deny" }],
    }),
  );
  expect(result.status).toBe("completed");
  const blocks = messages[2]?.content as Anthropic.Beta.BetaToolResultBlockParam[];
  expect(blocks[0]?.is_error).toBe(true);
  expect(String(blocks[0]?.content)).toContain("denied by permission rule (action 'web_fetch', resource 'https://blocked.example')");
  // Denial happens before execute — the tool never reaches the network.
});

test("refusal stops the turn without executing tools", async () => {
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "refusal",
      content: [toolUseBlock("tu_r", "read_file", { path: "note.txt", offset: null, limit: null })],
    }),
  );
  const messages = userMsg();
  const result = await runAgentTurn(makeOptions(provider, messages));
  expect(result.status).toBe("refused");
  expect(result.reason).toBe("model refused this turn (stop_reason: refusal) — tools were not executed");
  expect(result.toolCalls).toBe(0);
  expect(result.steps).toBe(1);
  expect(messages.length).toBe(1); // nothing appended
});

test("truncated tool turn is re-issued with feedback (not executed)", async () => {
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({ stop_reason: "max_tokens", content: [toolUseBlock("tu_t", "read_file", { path: "note.txt", offset: null, limit: null })] }),
  );
  provider.enqueue(mockMessage());
  const messages = userMsg();
  const result = await runAgentTurn(makeOptions(provider, messages));
  expect(result.status).toBe("completed");
  expect(result.steps).toBe(2);
  expect(result.toolCalls).toBe(0);
  expect(messages.length).toBe(4);
  expect(messages[1]?.role).toBe("assistant");
  expect(messages[2]?.role).toBe("user");
  // The unrun tool_use gets a matching result, or the API rejects the next request.
  expect(messages[2]?.content).toMatchObject([{ type: "tool_result", tool_use_id: "tu_t", is_error: true }]);
  expect(JSON.stringify(messages[2]?.content)).toContain("truncated by the max_tokens limit");
  expect(messages[3]?.role).toBe("assistant");
});

test("consecutive truncated tool turns hit the retry cap", async () => {
  const provider = new MockProvider();
  for (let i = 0; i < 3; i++) {
    provider.enqueue(
      mockMessage({ stop_reason: "max_tokens", content: [toolUseBlock(`tu_${i}`, "read_file", { path: "note.txt", offset: null, limit: null })] }),
    );
  }
  const messages = userMsg();
  const result = await runAgentTurn(makeOptions(provider, messages));
  expect(result.status).toBe("retries-exhausted");
  expect(result.reason).toBe("turn truncated by max_tokens 3 times in a row");
  expect(result.steps).toBe(3);
  expect(result.toolCalls).toBe(0);
});

test("text-only truncation completes the turn", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ stop_reason: "max_tokens", content: [{ type: "text", text: "partial answer", citations: null }] }));
  const messages = userMsg();
  const result = await runAgentTurn(makeOptions(provider, messages));
  expect(result.status).toBe("completed");
  expect(result.reason).toBe("final response truncated by max_tokens (no tools executed)");
  expect(result.steps).toBe(1);
  expect(messages.length).toBe(2);
});

test("pause_turn re-issues the turn", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ stop_reason: "pause_turn", content: [{ type: "text", text: "thinking...", citations: null }] }));
  provider.enqueue(mockMessage());
  const messages = userMsg();
  const result = await runAgentTurn(makeOptions(provider, messages));
  expect(result.status).toBe("completed");
  expect(result.steps).toBe(2);
});

test("pause_turn re-issues hit the cap", async () => {
  const provider = new MockProvider();
  for (let i = 0; i < 3; i++) {
    provider.enqueue(mockMessage({ stop_reason: "pause_turn", content: [{ type: "text", text: "thinking...", citations: null }] }));
  }
  const messages = userMsg();
  const result = await runAgentTurn(makeOptions(provider, messages));
  expect(result.status).toBe("retries-exhausted");
  expect(result.reason).toBe("pause_turn re-issues hit the cap (2)");
  expect(result.steps).toBe(3);
});

test("connection drops are re-issued up to the cap, then surface", async () => {
  // Two drops + a successful turn → completed after 3 steps.
  const ok = new MockProvider();
  ok.enqueueError(new ProviderError("connection", "socket dropped"));
  ok.enqueueError(new ProviderError("connection", "socket dropped"));
  ok.enqueue(mockMessage());
  const r1 = await runAgentTurn(makeOptions(ok, userMsg()));
  expect(r1.status).toBe("completed");
  expect(r1.steps).toBe(3);

  // Three drops → provider-error on the third (cap = 2 consecutive retries).
  const bad = new MockProvider();
  for (let i = 0; i < 3; i++) bad.enqueueError(new ProviderError("connection", "socket dropped"));
  const r2 = await runAgentTurn(makeOptions(bad, userMsg()));
  expect(r2.status).toBe("provider-error");
  expect(r2.reason).toBe("provider error (connection): socket dropped");
  expect(r2.steps).toBe(3);
});

test("self-heal: an empty end_turn response is nudged once, then heals", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ content: [] }));
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "the actual answer", citations: null }] }));
  const messages = userMsg();
  const result = await runAgentTurn(makeOptions(provider, messages));
  expect(result.status).toBe("completed");
  expect(result.steps).toBe(2);
  expect(result.replyText).toBe("the actual answer");
  // The empty assistant message never enters history — only the nudge feedback.
  expect(messages.length).toBe(3);
  expect(messages[1]?.role).toBe("user");
  expect(String(messages[1]?.content)).toContain("previous response was empty");
  expect(messages[2]?.role).toBe("assistant");
});

test("self-heal: empty responses exhaust the cap and settle honestly", async () => {
  const provider = new MockProvider();
  for (let i = 0; i < 3; i++) {
    provider.enqueue(mockMessage({ content: [] }));
  }
  const messages = userMsg();
  const result = await runAgentTurn(makeOptions(provider, messages));
  expect(result.status).toBe("completed");
  expect(result.reason).toBe("model returned an empty response 3 times in a row");
  expect(result.replyText).toBe("");
  expect(result.steps).toBe(3);
});

test("self-heal: a rate-limit error is re-issued with backoff, then heals", async () => {
  const provider = new MockProvider();
  provider.enqueueError(new ProviderError("rate-limit", "slow down"));
  provider.enqueue(mockMessage());
  const messages = userMsg();
  const result = await runAgentTurn(makeOptions(provider, messages));
  expect(result.status).toBe("completed");
  expect(result.steps).toBe(2);
  expect(result.replyText).toBe("done");
});

test("self-heal: rate-limit errors exhaust the cap, then surface as provider-error", async () => {
  const provider = new MockProvider();
  for (let i = 0; i < 3; i++) {
    provider.enqueueError(new ProviderError("rate-limit", "slow down"));
  }
  const result = await runAgentTurn(makeOptions(provider, userMsg()));
  expect(result.status).toBe("provider-error");
  expect(result.reason).toBe("provider error (rate-limit): slow down");
  expect(result.steps).toBe(3);
});

test("authentication provider errors are not retried", async () => {
  const provider = new MockProvider();
  provider.enqueueError(new ProviderError("authentication", "invalid api key"));
  const result = await runAgentTurn(makeOptions(provider, userMsg()));
  expect(result.status).toBe("provider-error");
  expect(result.reason).toBe("provider error (authentication): invalid api key");
  expect(result.steps).toBe(1);
});

test("unexpected stop_reason surfaces as provider-error", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ stop_reason: null }));
  const result = await runAgentTurn(makeOptions(provider, userMsg()));
  expect(result.status).toBe("provider-error");
  expect(result.reason).toBe("model stopped unexpectedly (stop_reason: null)");
  expect(result.steps).toBe(1);
});

test("repeated tool calls trip the stuck guard mid-turn; every tool_use keeps a result", async () => {
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [
        toolUseBlock("tu_1", "read_file", { path: "note.txt", offset: null, limit: null }),
        toolUseBlock("tu_2", "read_file", { path: "note.txt", offset: null, limit: null }),
      ],
    }),
  );
  const guards = new LoopGuards({ enabled: true, maxIterations: 1, loopWindow: 10, loopMaxRepeats: 2 });
  const messages = userMsg();
  const result = await runAgentTurn(makeOptions(provider, messages, { guards }));
  expect(result.status).toBe("guard-stop");
  expect(result.reason).toContain("repeated 2 times");
  expect(result.toolCalls).toBe(1);
  expect(messages.length).toBe(3);
  expect(messages[2]?.content).toMatchObject([{ tool_use_id: "tu_1" }, { tool_use_id: "tu_2", is_error: true }]);
});

test("token budget guard stops the turn before tools run", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage()); // default usage: 100 input + 50 output = 150 > 100
  const guards = new LoopGuards({ enabled: true, maxIterations: 1, loopWindow: 10, loopMaxRepeats: 5, tokenBudget: 100 });
  const result = await runAgentTurn(makeOptions(provider, userMsg(), { guards }));
  expect(result.status).toBe("guard-stop");
  expect(result.reason).toBe("token budget exceeded (150 > 100) — stopping fix loop");
  expect(result.steps).toBe(1);
  expect(result.toolCalls).toBe(0);
});

test("wall-clock guard stops before the first step", async () => {
  const provider = new MockProvider();
  const guards = new LoopGuards(
    { enabled: true, maxIterations: 1, loopWindow: 10, loopMaxRepeats: 5, wallClockTimeoutMs: 1000 },
    Date.now() - 5000,
  );
  const result = await runAgentTurn(makeOptions(provider, userMsg(), { guards }));
  expect(result.status).toBe("guard-stop");
  expect(result.steps).toBe(0);
  expect(result.toolCalls).toBe(0);
});

test("unknown tool name is fed back, never dropped", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ stop_reason: "tool_use", content: [toolUseBlock("tu_u", "frobnicate", {})] }));
  provider.enqueue(mockMessage());
  const messages = userMsg();
  const events: SessionEvent[] = [];
  const result = await runAgentTurn(makeOptions(provider, messages, { onEvent: (e) => events.push(e) }));
  expect(result.status).toBe("completed");
  expect(result.steps).toBe(2);
  const blocks = messages[2]?.content as Anthropic.Beta.BetaToolResultBlockParam[];
  expect(blocks[0]?.is_error).toBe(true);
  expect(String(blocks[0]?.content)).toBe(
    "unknown tool 'frobnicate' — available tools: read_file, write_file, edit_file, glob, grep, find_code, file_api, trace_calls, repo_map, run_command",
  );
  expect(events.some((e) => e.type === "tool.call")).toBe(false);
  expect(events.some((e) => e.type === "tool.result" && e.ok === false)).toBe(true);
});

test("a tool that throws comes back as an is_error result", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ stop_reason: "tool_use", content: [toolUseBlock("tu_b", "boom", {})] }));
  provider.enqueue(mockMessage());
  const messages = userMsg();
  const events: SessionEvent[] = [];
  const result = await runAgentTurn(
    makeOptions(provider, messages, { tools: [...tools, boomTool], onEvent: (e) => events.push(e) }),
  );
  expect(result.status).toBe("completed");
  const blocks = messages[2]?.content as Anthropic.Beta.BetaToolResultBlockParam[];
  expect(blocks[0]?.is_error).toBe(true);
  expect(String(blocks[0]?.content)).toBe("boom failed");
  expect(events.some((e) => e.type === "tool.call" && e.tool === "boom")).toBe(true);
  expect(events.some((e) => e.type === "tool.result" && e.ok === false)).toBe(true);
});

test("onDelta: runAgentTurn passes the callback through to provider.step", async () => {
  const deltas: string[] = [];
  let receivedOnDelta: ((text: string) => void) | undefined;
  const provider: Provider = {
    name: "delta-mock",
    model: "claude-opus-5-5",
    async step(options: ProviderStepOptions) {
      receivedOnDelta = options.onDelta;
      options.onDelta?.("part1 ");
      options.onDelta?.("part2");
      return { message: mockMessage() };
    },
  };
  // overrides replace the default provider, so no cast is needed.
  const result = await runAgentTurn(
    makeOptions(new MockProvider(), userMsg(), {
      provider,
      onDelta: (t) => deltas.push(t),
    }),
  );
  expect(result.status).toBe("completed");
  expect(typeof receivedOnDelta).toBe("function");
  expect(deltas).toEqual(["part1 ", "part2"]);
});

test("runAgentTurn is unchanged when onDelta is not provided", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const result = await runAgentTurn(makeOptions(provider, userMsg()));
  expect(result.status).toBe("completed");
  expect(result.steps).toBe(1);
});

test("onUsage reports provider-measured usage after every step", async () => {
  await writeFile(join(root, "usage-note.txt"), "alpha");
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_1", "read_file", { path: "usage-note.txt", offset: null, limit: null })],
      usage: mockUsage({ input_tokens: 400 }),
    }),
  );
  provider.enqueue(mockMessage({ usage: mockUsage({ input_tokens: 700, cache_read_input_tokens: 200 }) }));
  const usages: Anthropic.Beta.BetaUsage[] = [];
  const result = await runAgentTurn(makeOptions(provider, userMsg(), { onUsage: (u) => usages.push(u) }));
  expect(result.status).toBe("completed");
  expect(usages.length).toBe(2); // one per provider step, before the assistant turn is appended
  expect(usages[0]?.input_tokens).toBe(400);
  expect(usages[1]?.input_tokens).toBe(700);
  expect(usages[1]?.cache_read_input_tokens).toBe(200);
});

test("onContextPressure runs between iterations after tool results are appended", async () => {
  await writeFile(join(root, "pressure-note.txt"), "alpha");
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_1", "read_file", { path: "pressure-note.txt", offset: null, limit: null })],
    }),
  );
  provider.enqueue(mockMessage());
  const messages = userMsg();
  let pressureCalls = 0;
  let lengthAtPressure = -1;
  const result = await runAgentTurn(
    makeOptions(provider, messages, {
      onContextPressure: async () => {
        pressureCalls++;
        lengthAtPressure = messages.length;
      },
    }),
  );
  expect(result.status).toBe("completed");
  expect(pressureCalls).toBe(1); // only the tool-using iteration — the closing end_turn does not fire it
  expect(lengthAtPressure).toBe(3); // user, assistant(tool_use), user(tool_results)
});

test("replyText accumulates assistant text across iterations, joined with blank lines", async () => {
  await writeFile(join(root, "reply-note.txt"), "alpha");
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [
        { type: "text", text: "working", citations: null },
        toolUseBlock("tu_1", "read_file", { path: "reply-note.txt", offset: null, limit: null }),
      ],
    }),
  );
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "finished", citations: null }] }));
  const result = await runAgentTurn(makeOptions(provider, userMsg()));
  expect(result.status).toBe("completed");
  expect(result.replyText).toBe("working\n\nfinished");
});

// ── Docs-driven enforcement (R3): toolPolicy seam over the real runAgentTurn ──
//
// The docset state lives in a per-test workspace subdir (ws) while tool
// execution stays relative to the shared `root` — createDocsGate(ws, …) reads
// the docset from ws; blocked/executed writes land under root.

const DOCS_ON: DocsConfig = { enabled: true, dir: ".shepherd/docs", require: ["PRD", "DESIGN", "PLAN"] };

const DOC_HEADINGS: Record<string, string[]> = {
  PRD: ["Problem", "Goals", "Non-Goals", "Success Criteria"],
  DESIGN: ["Context", "Architecture", "Decisions", "Risks"],
  PLAN: ["Phases", "Test Plan", "Completion Criteria"],
};

function docsWorkspace(): string {
  return mkdtempSync(join(root, "docs-policy-"));
}

async function writeValidDocset(ws: string): Promise<void> {
  mkdirSync(join(ws, ".shepherd", "docs"), { recursive: true });
  for (const [kind, headings] of Object.entries(DOC_HEADINGS)) {
    const body = headings.map((h) => `## ${h}\n\ncontent for ${h}.\n`).join("\n");
    await writeFile(join(ws, ".shepherd", "docs", `${kind}.md`), `# ${kind}\n\n${body}`);
  }
}

test("docs policy: source write blocked while the docset is incomplete — feedback fed back, file never created", async () => {
  const ws = docsWorkspace();
  const policy = createDocsGate(ws, DOCS_ON);
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({ stop_reason: "tool_use", content: [toolUseBlock("tu_dp", "write_file", { path: "src/app.ts", content: "x" })] }),
  );
  provider.enqueue(mockMessage());
  const messages = userMsg();
  const events: SessionEvent[] = [];
  const result = await runAgentTurn(makeOptions(provider, messages, { toolPolicy: policy, onEvent: (e) => events.push(e) }));
  expect(result.status).toBe("completed");
  const blocks = messages[2]?.content as Anthropic.Beta.BetaToolResultBlockParam[];
  expect(blocks[0]?.is_error).toBe(true);
  const feedback = String(blocks[0]?.content);
  expect(feedback).toContain("Blocked by the docs-driven development policy");
  expect(feedback).toContain("does not exist"); // the problem list names each missing doc
  expect(existsSync(join(root, "src", "app.ts"))).toBe(false); // blocked before execute
  // The attempt is still reported as a call + failed result (same shape as a permission denial).
  expect(events.some((e) => e.type === "tool.call")).toBe(true);
  expect(events.some((e) => e.type === "tool.result" && e.ok === false)).toBe(true);
});

test("docs policy: docset-dir write allowed while incomplete — no deadlock, the agent can fix the docset", async () => {
  const ws = docsWorkspace();
  const policy = createDocsGate(ws, DOCS_ON);
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({ stop_reason: "tool_use", content: [toolUseBlock("tu_dd", "write_file", { path: ".shepherd/docs/PRD.md", content: "# PRD\n" })] }),
  );
  provider.enqueue(mockMessage());
  const messages = userMsg();
  const result = await runAgentTurn(makeOptions(provider, messages, { toolPolicy: policy }));
  expect(result.status).toBe("completed");
  const blocks = messages[2]?.content as Anthropic.Beta.BetaToolResultBlockParam[];
  expect(String(blocks[0]?.content)).not.toContain("Blocked by the docs-driven development policy");
  expect(existsSync(join(root, ".shepherd", "docs", "PRD.md"))).toBe(true); // executed
  rmSync(join(root, ".shepherd"), { recursive: true, force: true }); // keep root tidy for later tests
});

test("docs policy: non-write tools are never judged — read_file executes with an incomplete docset", async () => {
  await writeFile(join(root, "policy-note.txt"), "hello policy");
  const ws = docsWorkspace();
  const policy = createDocsGate(ws, DOCS_ON);
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({ stop_reason: "tool_use", content: [toolUseBlock("tu_dr", "read_file", { path: "policy-note.txt", offset: null, limit: null })] }),
  );
  provider.enqueue(mockMessage());
  const messages = userMsg();
  const result = await runAgentTurn(makeOptions(provider, messages, { toolPolicy: policy }));
  expect(result.status).toBe("completed");
  const blocks = messages[2]?.content as Anthropic.Beta.BetaToolResultBlockParam[];
  expect(String(blocks[0]?.content)).toContain("hello policy");
  rmSync(join(root, "policy-note.txt"), { force: true });
});

test("docs policy: the block lifts once the docset validates — stateless, no stale cache", async () => {
  const ws = docsWorkspace();
  await writeValidDocset(ws);
  const policy = createDocsGate(ws, DOCS_ON);
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({ stop_reason: "tool_use", content: [toolUseBlock("tu_du", "write_file", { path: "src/lib.ts", content: "export {}" })] }),
  );
  provider.enqueue(mockMessage());
  const messages = userMsg();
  const result = await runAgentTurn(makeOptions(provider, messages, { toolPolicy: policy }));
  expect(result.status).toBe("completed");
  expect(existsSync(join(root, "src", "lib.ts"))).toBe(true); // executed — unblocked
  rmSync(join(root, "src"), { recursive: true, force: true });
});
// ── C1 mid-turn control: interrupt + steering + thinking seams ─────────

test("interrupt at the iteration top settles immediately — the provider is never called", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage()); // queued but must never be consumed
  const messages = userMsg();
  const result = await runAgentTurn(makeOptions(provider, messages, { interrupted: () => true }));
  expect(result.status).toBe("interrupted");
  expect(provider.stepCalls.length).toBe(0);
  // History untouched — the boundary settle is always valid.
  expect(messages.length).toBe(1);
  expect(messages[0]?.role).toBe("user");
});

test("interrupt wins over steering — Esc at the top skips the drain entirely", async () => {
  const provider = new MockProvider();
  let drainCalls = 0;
  const result = await runAgentTurn(
    makeOptions(provider, userMsg(), {
      interrupted: () => true,
      takeSteering: () => {
        drainCalls++;
        return ["steer me"];
      },
    }),
  );
  expect(result.status).toBe("interrupted");
  // The interrupt check runs BEFORE the steering drain — the queue survives
  // the interrupt instead of being consumed by a turn that never starts.
  expect(drainCalls).toBe(0);
  expect(provider.stepCalls.length).toBe(0);
});

test("steering drained at the boundary becomes ONE user message on the next step", async () => {
  await writeFile(join(root, "steer-note.txt"), "alpha");
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_s", "read_file", { path: "steer-note.txt", offset: null, limit: null })],
    }),
  );
  provider.enqueue(mockMessage());
  let boundary = 0;
  const result = await runAgentTurn(
    makeOptions(provider, userMsg(), {
      // Nothing queued for the first boundary; both texts land on the second.
      takeSteering: () => {
        boundary++;
        return boundary === 1 ? [] : ["focus on tests", "and edge cases"];
      },
    }),
  );
  expect(result.status).toBe("completed");
  expect(result.toolCalls).toBe(1);
  const step2Messages = provider.stepCalls[1]?.messages;
  // The queued texts join into ONE user message after the tool results —
  // same single-message shape as tool results, never two user turns.
  expect(step2Messages?.at(-1)).toEqual({ role: "user", content: "focus on tests\n\nand edge cases" });
  rmSync(join(root, "steer-note.txt"), { force: true });
});

test("interrupt between tool blocks: the in-flight tool runs, the rest get synthetic results", async () => {
  await writeFile(join(root, "interrupt-note.txt"), "alpha");
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [
        toolUseBlock("tu_a", "read_file", { path: "interrupt-note.txt", offset: null, limit: null }),
        toolUseBlock("tu_b", "read_file", { path: "interrupt-note.txt", offset: null, limit: null }),
      ],
    }),
  );
  let checks = 0;
  const messages = userMsg();
  const result = await runAgentTurn(
    makeOptions(provider, messages, {
      // Top of iteration 1 + before tu_a: continue. Before tu_b: interrupt.
      interrupted: () => {
        checks++;
        return checks > 2;
      },
    }),
  );
  expect(result.status).toBe("interrupted");
  expect(result.toolCalls).toBe(1); // tu_a executed; tu_b never ran
  // Every tool_use has a matching tool_result — history stays valid.
  expect(messages.length).toBe(3);
  const blocks = messages[2]?.content as Anthropic.Beta.BetaToolResultBlockParam[];
  expect(blocks.length).toBe(2);
  expect(blocks[0]?.tool_use_id).toBe("tu_a");
  expect(String(blocks[0]?.content)).toContain("alpha");
  expect(blocks[1]?.tool_use_id).toBe("tu_b");
  expect(String(blocks[1]?.content)).toContain("Interrupted by the user before execution");
  rmSync(join(root, "interrupt-note.txt"), { force: true });
});

test("interrupt at the iteration top after tool results keeps history valid", async () => {
  await writeFile(join(root, "interrupt2-note.txt"), "alpha");
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_c", "read_file", { path: "interrupt2-note.txt", offset: null, limit: null })],
    }),
  );
  let checks = 0;
  const messages = userMsg();
  const result = await runAgentTurn(
    makeOptions(provider, messages, {
      // Top of iteration 1 (check 1) and before tu_c (check 2): continue.
      // Top of iteration 2 — after the tool results are appended (check 3): interrupt.
      interrupted: () => {
        checks++;
        return checks > 2;
      },
    }),
  );
  expect(result.status).toBe("interrupted");
  expect(result.toolCalls).toBe(1);
  expect(messages.length).toBe(3);
  expect(messages[1]?.role).toBe("assistant");
  // Tool results were appended at the end of iteration 1 — no dangling tool_use.
  const blocks = messages[2]?.content as Anthropic.Beta.BetaToolResultBlockParam[];
  expect(String(blocks[0]?.content)).toContain("alpha");
  rmSync(join(root, "interrupt2-note.txt"), { force: true });
});

test("onThinking is forwarded to every provider.step call", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const result = await runAgentTurn(makeOptions(provider, userMsg(), { onThinking: () => {} }));
  expect(result.status).toBe("completed");
  expect(provider.thinkingCallbacks.length).toBe(1);
  expect(typeof provider.thinkingCallbacks[0]).toBe("function");
});

test("without the seam, provider.step receives no onThinking key", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const result = await runAgentTurn(makeOptions(provider, userMsg()));
  expect(result.status).toBe("completed");
  expect(provider.thinkingCallbacks[0]).toBeUndefined();
  // The recorded (cloneable) options carry no thinking key at all.
  expect("onThinking" in (provider.stepCalls[0] ?? {})).toBe(false);
});

test("a guard stop leaves history the next request can replay", async () => {
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_a", "read_file", { path: "note.txt", offset: null, limit: null })],
    }),
  );
  const guards = new LoopGuards({ enabled: true, maxIterations: 1, loopWindow: 10, loopMaxRepeats: 1 });
  const messages = userMsg();
  const result = await runAgentTurn(makeOptions(provider, messages, { guards }));
  expect(result.status).toBe("guard-stop");
  expect(messages[2]?.content).toMatchObject([{ type: "tool_result", tool_use_id: "tu_a" }]);
});
