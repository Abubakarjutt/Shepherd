/**
 * Subagent delegation tests — the `task` tool. ALL mocks; no live API calls.
 *
 * Covers: the status header + report extraction, the structural recursion
 * guard (the child's toolset has no task tool), isolated child conversation
 * (own system prompt, prompt-only history), non-completed statuses coming
 * back as is_error results, the report truncation cap, the subagent guard
 * budget, execute-level input guards, provider hot-swap through the getter,
 * the back-pressure fan-out cap, verify-mode verdict ENFORCEMENT (fail-closed
 * parseVerifyVerdict + harness-stated verdict lines), and the integration
 * path through runAgentTurn: delegation end-to-end, permission rules matching
 * task by description, the ask → approval seam, and bypass-mode auto-approval.
 */

import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import {
  createTaskTool,
  parseVerifyVerdict,
  TASK_SYSTEM_PROMPT,
  VERIFY_SYSTEM_PROMPT,
  MAX_TASK_RESULT_CHARS,
  MAX_FANOUT_PER_TURN,
} from "../src/loop/task";
import type { TaskToolOptions } from "../src/loop/task";
import { runAgentTurn } from "../src/loop/step";
import type { AgentTurnOptions } from "../src/loop/step";
import { LoopGuards } from "../src/loop/guards";
import { workspaceTools } from "../src/tools";
import type { ApprovalRequest, PermissionRule, SessionEvent } from "../src/types";
import { MockProvider, mockMessage, mockUsage, toolUseBlock } from "./mockProvider";

const root = mkdtempSync(join(tmpdir(), "shepherd-task-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const sandbox = { mode: "local" as const, network: "none" as const };

function makeTaskTool(provider: MockProvider, overrides: Partial<TaskToolOptions> = {}) {
  return createTaskTool({
    getProvider: () => provider,
    getMode: () => "default",
    cwd: root,
    sandbox,
    permissions: [],
    runId: "run_test",
    sessionId: "sess_test",
    ...overrides,
  });
}

function makeParentOptions(
  provider: MockProvider,
  messages: Anthropic.Beta.BetaMessageParam[],
  overrides: Partial<AgentTurnOptions> = {},
  taskOnEvent?: (event: SessionEvent) => void,
): AgentTurnOptions {
  // The task tool forwards its child's events through the same seam the chat
  // session uses — wire it here so child steps attribute to the parent run.
  const task = makeTaskTool(provider, taskOnEvent !== undefined ? { onEvent: taskOnEvent } : {});
  return {
    provider,
    system: "You are Shepherd.",
    messages,
    tools: [...workspaceTools({ root, sandbox }), task],
    permissions: [],
    guards: new LoopGuards({ enabled: true, maxIterations: 1, loopWindow: 10, loopMaxRepeats: 5 }),
    runId: "run_test",
    sessionId: "sess_test",
    ...overrides,
  };
}

const userMsg = (): Anthropic.Beta.BetaMessageParam[] => [{ role: "user", content: "go" }];

// ── Unit: direct execute() ─────────────────────────────────────────────

test("completed delegate returns the report under a status header", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "the answer is 42", citations: null }] }));
  const tool = makeTaskTool(provider);
  const res = await tool.execute({ description: "compute", prompt: "what is the answer?" });
  expect(res.isError).toBeUndefined();
  expect(res.content).toContain("[subagent status: completed");
  expect(res.content).toContain("1 steps");
  expect(res.content).toContain("0 tool calls");
  expect(res.content).toContain("the answer is 42");
  expect(provider.stepCalls.length).toBe(1);
});

test("child conversation is isolated: own system prompt, prompt-only history, NO task tool", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const tool = makeTaskTool(provider);
  await tool.execute({ description: "d", prompt: "do the thing" });
  const childCall = provider.stepCalls[0];
  expect(childCall?.system).toBe(TASK_SYSTEM_PROMPT);
  // The prompt is the child's ONLY context — the parent's history never leaks in.
  expect(childCall?.messages).toEqual([{ role: "user", content: "do the thing" }]);
  const names = (childCall?.tools ?? []).map((t) => t.name);
  // Structural recursion guard: a subagent cannot spawn subagents.
  expect(names).not.toContain("task");
  expect(names).toContain("read_file");
  expect(names).toContain("run_command");
  expect(names).toContain("find_code");
  expect(names.length).toBe(10); // 10 workspace tools (incl. 4 index), no task/todo/web_fetch
});

test("non-completed statuses come back as is_error results", async () => {
  // refused: tools never run, no report text
  const p1 = new MockProvider();
  p1.enqueue(mockMessage({ stop_reason: "refusal" }));
  const r1 = await makeTaskTool(p1).execute({ description: "d", prompt: "p" });
  expect(r1.isError).toBe(true);
  expect(r1.content).toContain("[subagent status: refused");
  expect(r1.content).toContain("(the subagent produced no report text)");
  // provider-error
  const p2 = new MockProvider();
  p2.enqueueError(new Error("auth exploded"));
  const r2 = await makeTaskTool(p2).execute({ description: "d", prompt: "p" });
  expect(r2.isError).toBe(true);
  expect(r2.content).toContain("[subagent status: provider-error");
  expect(r2.content).toContain("auth exploded");
});

test("report is capped at MAX_TASK_RESULT_CHARS (tail kept — the final answer is at the end)", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "x".repeat(40_000), citations: null }] }));
  const res = await makeTaskTool(provider).execute({ description: "d", prompt: "p" });
  expect(res.isError).toBeUndefined();
  expect(res.content).toContain(`[report truncated at ${MAX_TASK_RESULT_CHARS} chars]`);
  expect(res.content.length).toBeLessThanOrEqual(MAX_TASK_RESULT_CHARS + 200);
  expect(res.content.length).toBeGreaterThanOrEqual(MAX_TASK_RESULT_CHARS);
});

test("empty child report gets an explicit placeholder", async () => {
  const provider = new MockProvider();
  // Three empty closings exhaust the self-heal cap → completed with empty report text.
  for (let i = 0; i < 3; i++) {
    provider.enqueue(mockMessage({ content: [] }));
  }
  const res = await makeTaskTool(provider).execute({ description: "d", prompt: "p" });
  expect(res.isError).toBeUndefined();
  expect(res.content).toContain("(the subagent produced no report text)");
});

test("the subagent guard budget fires on the child turn", async () => {
  // SUBAGENT_GUARD_CONFIG tokenBudget is 150_000 — a 200k-token step blows it.
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ usage: mockUsage({ input_tokens: 200_000 }) }));
  const res = await makeTaskTool(provider).execute({ description: "d", prompt: "p" });
  expect(res.isError).toBe(true);
  expect(res.content).toContain("[subagent status: guard-stop");
  expect(res.content).toContain("token budget exceeded");
});

test("execute rejects empty description/prompt before touching the provider", async () => {
  const provider = new MockProvider();
  const tool = makeTaskTool(provider);
  const r1 = await tool.execute({ description: "", prompt: "p" });
  expect(r1.isError).toBe(true);
  expect(r1.content).toContain("description must be a non-empty string");
  const r2 = await tool.execute({ description: "d", prompt: "   " });
  expect(r2.isError).toBe(true);
  expect(r2.content).toContain("prompt must be a non-empty string");
  // Neither attempt reached the provider.
  expect(provider.stepCalls.length).toBe(0);
});

test("getProvider is read per call — /model hot-swaps reach running delegates", async () => {
  const p1 = new MockProvider();
  const p2 = new MockProvider();
  p2.enqueue(mockMessage());
  let current: MockProvider = p1;
  const tool = createTaskTool({
    getProvider: () => current,
    getMode: () => "default",
    cwd: root,
    sandbox,
    permissions: [],
    runId: "run_test",
    sessionId: "sess_test",
  });
  current = p2; // simulate setProvider() between construction and the call
  const res = await tool.execute({ description: "d", prompt: "p" });
  expect(p1.stepCalls.length).toBe(0);
  expect(p2.stepCalls.length).toBe(1);
  expect(res.content).toContain("[subagent status: completed");
});

// ── Integration: through runAgentTurn (the parent loop) ────────────────

test("integration: parent delegates, child runs isolated, the report returns in the tool result", async () => {
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_1", "task", { description: "research X", prompt: "find X" })],
    }),
  );
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "child report: X is at line 12", citations: null }] }));
  provider.enqueue(mockMessage()); // parent end_turn
  const events: SessionEvent[] = [];
  const onEvent = (e: SessionEvent) => events.push(e);
  const messages = userMsg();
  const result = await runAgentTurn(makeParentOptions(provider, messages, { onEvent }, onEvent));
  expect(result.status).toBe("completed");
  expect(result.steps).toBe(2);
  expect(result.toolCalls).toBe(1);
  // user, assistant(tool_use), user(tool_result), assistant(end_turn)
  expect(messages.length).toBe(4);
  const blocks = messages[2]?.content as Anthropic.Beta.BetaToolResultBlockParam[];
  expect(Array.isArray(blocks)).toBe(true);
  expect(String(blocks[0]?.content)).toContain("[subagent status: completed");
  expect(String(blocks[0]?.content)).toContain("child report: X is at line 12");
  // Events attribute to the parent run: 2 parent steps + 1 child step.
  expect(events.filter((e) => e.type === "model.step").length).toBe(3);
  const call = events.find((e) => e.type === "tool.call" && e.tool === "task");
  expect(call?.type === "tool.call" && call.inputSummary).toBe("research X");
  expect(events.some((e) => e.type === "tool.result" && e.tool === "task" && e.ok === true)).toBe(true);
  // The child's recorded step: task system prompt, prompt-only history, no task tool.
  const childCall = provider.stepCalls[1];
  expect(childCall?.system).toBe(TASK_SYSTEM_PROMPT);
  expect(childCall?.messages).toEqual([{ role: "user", content: "find X" }]);
  expect((childCall?.tools ?? []).map((t) => t.name)).not.toContain("task");
});

test("integration: permission rules match task by description (toolResource task→description)", async () => {
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_1", "task", { description: "secret", prompt: "p" })],
    }),
  );
  provider.enqueue(mockMessage()); // parent end_turn after the denial
  const messages = userMsg();
  const rules: PermissionRule[] = [{ action: "task", resource: "secret", effect: "deny" }];
  const result = await runAgentTurn(makeParentOptions(provider, messages, { permissions: rules }));
  expect(result.status).toBe("completed");
  const blocks = messages[2]?.content as Anthropic.Beta.BetaToolResultBlockParam[];
  expect(blocks[0]?.is_error).toBe(true);
  expect(String(blocks[0]?.content)).toContain("denied by permission rule (action 'task', resource 'secret')");
  // The child never ran — only the parent's two steps.
  expect(provider.stepCalls.length).toBe(2);
});

test("integration: a task ask decision routes through the approval seam (same user, same run)", async () => {
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_1", "task", { description: "research", prompt: "p" })],
    }),
  );
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "child done", citations: null }] }));
  provider.enqueue(mockMessage()); // parent end_turn
  const approvals: ApprovalRequest[] = [];
  const messages = userMsg();
  const result = await runAgentTurn(
    makeParentOptions(provider, messages, {
      permissions: [{ action: "task", effect: "ask" }],
      interactive: true,
      approval: async (req) => {
        approvals.push(req);
        return true;
      },
    }),
  );
  expect(result.status).toBe("completed");
  expect(approvals.length).toBe(1);
  expect(approvals[0]?.tool).toBe("task");
  expect(approvals[0]?.resource).toBe("research");
  const blocks = messages[2]?.content as Anthropic.Beta.BetaToolResultBlockParam[];
  expect(String(blocks[0]?.content)).toContain("child done");
});

test("integration: bypass mode auto-approves task asks without consulting the seam", async () => {
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_1", "task", { description: "research", prompt: "p" })],
    }),
  );
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "child done", citations: null }] }));
  provider.enqueue(mockMessage()); // parent end_turn
  let approvalCalled = false;
  const messages = userMsg();
  const result = await runAgentTurn(
    makeParentOptions(provider, messages, {
      permissions: [{ action: "task", effect: "ask" }],
      interactive: true,
      permissionMode: "bypass",
      approval: async () => {
        approvalCalled = true;
        return true;
      },
    }),
  );
  expect(result.status).toBe("completed");
  expect(approvalCalled).toBe(false); // the mode auto-approved — the seam was never consulted
  const blocks = messages[2]?.content as Anthropic.Beta.BetaToolResultBlockParam[];
  expect(String(blocks[0]?.content)).toContain("child done");
});
// ── Back-pressure fan-out cap + verify mode (P9/P14) ───────────────────

test("fan-out cap: delegations past the cap are refused with a STOP message", async () => {
  const provider = new MockProvider();
  for (let i = 0; i < 3; i++) {
    provider.enqueue(mockMessage({ content: [{ type: "text", text: `report ${i}`, citations: null }] }));
  }
  const tool = makeTaskTool(provider, { fanOutCap: 3 });
  for (let i = 0; i < 3; i++) {
    const res = await tool.execute({ description: `t${i}`, prompt: "do it" });
    expect(res.isError).toBeUndefined();
  }
  const blocked = await tool.execute({ description: "t4", prompt: "do it" });
  expect(blocked.isError).toBe(true);
  expect(String(blocked.content)).toContain("Fan-out cap reached");
  expect(String(blocked.content)).toContain("STOP delegating");
  // The blocked call never reached the provider — back-pressure is structural.
  expect(provider.stepCalls.length).toBe(3);
});

test("default fan-out cap is MAX_FANOUT_PER_TURN", async () => {
  const provider = new MockProvider();
  for (let i = 0; i <= MAX_FANOUT_PER_TURN; i++) {
    provider.enqueue(mockMessage({ content: [{ type: "text", text: "ok", citations: null }] }));
  }
  const tool = makeTaskTool(provider);
  for (let i = 0; i < MAX_FANOUT_PER_TURN; i++) {
    expect((await tool.execute({ description: `t${i}`, prompt: "x" })).isError).toBeUndefined();
  }
  expect((await tool.execute({ description: "over", prompt: "x" })).isError).toBe(true);
});

test("beginTurn resets the fan-out counter — back-pressure is per turn, not per session", async () => {
  const provider = new MockProvider();
  for (let i = 0; i < 2; i++) {
    provider.enqueue(mockMessage({ content: [{ type: "text", text: "ok", citations: null }] }));
  }
  const tool = makeTaskTool(provider, { fanOutCap: 1 });
  expect((await tool.execute({ description: "a", prompt: "x" })).isError).toBeUndefined();
  expect((await tool.execute({ description: "b", prompt: "x" })).isError).toBe(true);
  tool.beginTurn();
  expect((await tool.execute({ description: "c", prompt: "x" })).isError).toBeUndefined();
});

test("verify mode: the child runs under VERIFY_SYSTEM_PROMPT and the header tags verify", async () => {
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({ content: [{ type: "text", text: "VERDICT: PASS — ran bun test, all green", citations: null }] }),
  );
  const tool = makeTaskTool(provider);
  const res = await tool.execute({ description: "verify", prompt: "check the fix", mode: "verify" });
  expect(res.isError).toBeUndefined();
  expect(String(res.content)).toContain("[subagent status: completed · verify");
  expect(String(res.content)).toContain("VERDICT: PASS");
  expect(provider.stepCalls[0]?.system).toBe(VERIFY_SYSTEM_PROMPT);
  // The verifier's history is prompt-only — it never sees the parent narrative.
  expect(provider.stepCalls[0]?.messages).toEqual([{ role: "user", content: "check the fix" }]);
});

// ── Verify-mode verdict ENFORCEMENT (P9 — the harness states the verdict) ──

test("parseVerifyVerdict: fail-closed — exactly one clean PASS line means PASS, everything else FAIL", () => {
  expect(parseVerifyVerdict("all green\nVERDICT: PASS")).toBe("PASS");
  // Inline evidence after the token is the documented report shape.
  expect(parseVerifyVerdict("VERDICT: PASS — ran bun test, 587 green")).toBe("PASS");
  expect(parseVerifyVerdict("verdict: pass")).toBe("PASS"); // case-tolerant
  expect(parseVerifyVerdict("   VERDICT:PASS   ")).toBe("PASS"); // indented, no space
  expect(parseVerifyVerdict("VERDICT: FAIL — tests red")).toBe("FAIL");
  expect(parseVerifyVerdict("looks fine to me")).toBe("FAIL"); // missing verdict
  expect(parseVerifyVerdict("VERDICT: PASS\nwait — VERDICT: FAIL")).toBe("FAIL"); // ambiguous
  expect(parseVerifyVerdict("VERDICT: maybe")).toBe("FAIL"); // malformed
  expect(parseVerifyVerdict("VERDICT: PASSED")).toBe("FAIL"); // not the clean token
});

test("verify mode: a report without a verdict line is enforced FAIL (is_error)", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "looks fine to me", citations: null }] }));
  const res = await makeTaskTool(provider).execute({ description: "verify", prompt: "check the fix", mode: "verify" });
  expect(res.isError).toBe(true);
  expect(String(res.content)).toContain("[Harness: verifier verdict FAIL");
  expect(String(res.content)).toContain("looks fine to me");
});

test("verify mode: VERDICT: FAIL comes back as is_error with the harness note", async () => {
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({ content: [{ type: "text", text: "tests red\nVERDICT: FAIL — bun test failed", citations: null }] }),
  );
  const res = await makeTaskTool(provider).execute({ description: "verify", prompt: "check", mode: "verify" });
  expect(res.isError).toBe(true);
  expect(String(res.content)).toContain("[Harness: verifier verdict FAIL");
});

test("verify mode: a clean PASS returns without is_error and carries the enforced note", async () => {
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({ content: [{ type: "text", text: "ran bun test\nVERDICT: PASS — 587 green", citations: null }] }),
  );
  const res = await makeTaskTool(provider).execute({ description: "verify", prompt: "check", mode: "verify" });
  expect(res.isError).toBeUndefined();
  expect(String(res.content)).toContain("[Harness: verifier verdict PASS");
});

test("verify mode: an ambiguous verdict (two VERDICT lines) is enforced FAIL", async () => {
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({ content: [{ type: "text", text: "VERDICT: PASS\nwait — VERDICT: FAIL", citations: null }] }),
  );
  const res = await makeTaskTool(provider).execute({ description: "verify", prompt: "check", mode: "verify" });
  expect(res.isError).toBe(true);
  expect(String(res.content)).toContain("[Harness: verifier verdict FAIL");
});

test("verify mode: a non-completed verification turn is enforced FAIL", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ stop_reason: "refusal" }));
  const res = await makeTaskTool(provider).execute({ description: "verify", prompt: "check", mode: "verify" });
  expect(res.isError).toBe(true);
  expect(String(res.content)).toContain("[Harness: verifier verdict FAIL");
  expect(String(res.content)).toContain("did not complete");
});

test("work mode is the default — no mode field behaves as before", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "done", citations: null }] }));
  const tool = makeTaskTool(provider);
  const res = await tool.execute({ description: "work", prompt: "do it" });
  expect(res.isError).toBeUndefined();
  expect(String(res.content)).not.toContain("· verify");
  expect(provider.stepCalls[0]?.system).toBe(TASK_SYSTEM_PROMPT);
});
