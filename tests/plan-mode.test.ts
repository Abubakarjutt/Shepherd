/**
 * C6 plan-mode tests — read-only toolset filtering, the exit_plan_mode approval
 * flow (approve → "plan-approved" settle → full-toolset execution turn with the
 * plan fed back; reject → revise feedback, mode stays plan), the plan-mode
 * system note, fail-closed absence without an approval seam, and the loop-level
 * seam ordering (an interrupt beats plan approval; approval settles before the
 * next provider call). ALL mocks; no live API calls.
 */
import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { ChatSession } from "../src/chat/session";
import type { ChatSessionOptions } from "../src/chat/session";
import { PLAN_MODE_NOTE } from "../src/chat/prompt";
import { PLAN_MODE_READ_ONLY_TOOLS, filterPlanModeTools } from "../src/chat/planMode";
import { LoopGuards } from "../src/loop/guards";
import { runAgentTurn } from "../src/loop/step";
import type { ToolExecutor } from "../src/tools";
import type { ApprovalRequest } from "../src/types";
import { MockProvider, mockMessage, toolUseBlock } from "./mockProvider";

const root = mkdtempSync(join(tmpdir(), "shepherd-plan-mode-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function makeSession(provider: MockProvider, overrides: Partial<ChatSessionOptions> = {}): ChatSession {
  return new ChatSession({ provider, cwd: root, ...overrides });
}

/** Minimal fake tool executor — the definition shape the loop sends to the provider. */
function fakeTool(name: string): ToolExecutor {
  return {
    name,
    definition: {
      name,
      description: `fake ${name}`,
      input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
    },
    execute: async () => ({ content: "ok" }),
  };
}

/** Tool names recorded on a provider step call (MockProvider snapshots each step's options). */
function stepToolNames(provider: MockProvider, index: number): string[] {
  const call = provider.stepCalls[index];
  return (call?.tools ?? []).map((t) => t.name);
}

/** Every tool_result block across the whole history. */
function allToolResults(session: ChatSession): Array<{ tool_use_id?: string; is_error?: boolean; content?: unknown }> {
  const out: Array<{ tool_use_id?: string; is_error?: boolean; content?: unknown }> = [];
  for (const m of session.messages) {
    if (m.role !== "user" || typeof m.content === "string") continue;
    for (const b of m.content as unknown[]) {
      if (typeof b === "object" && b !== null && (b as { type?: string }).type === "tool_result") {
        out.push(b as { tool_use_id?: string; is_error?: boolean; content?: unknown });
      }
    }
  }
  return out;
}

test("filterPlanModeTools keeps the read-only allowlist and drops write/execute/MCP tools", () => {
  const allowlist = [...PLAN_MODE_READ_ONLY_TOOLS];
  const excluded = ["write_file", "edit_file", "run_command", "jobs", "task", "mcp_deploy", "exit_plan_mode"];
  const tools = [...allowlist, ...excluded].map(fakeTool);
  const filtered = filterPlanModeTools(tools);
  expect(filtered.map((t) => t.name).sort()).toEqual(allowlist.sort());
});

test("plan mode: approve → plan-approved settle → full-toolset execution turn with the plan fed back", async () => {
  const approvals: ApprovalRequest[] = [];
  const provider = new MockProvider();
  // Phase 1 (plan): the model presents a plan; the seam approves. The loop then
  // settles "plan-approved" at the next boundary — no second plan-phase step.
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_1", "exit_plan_mode", { plan: "1. edit src/x.ts\n2. run bun test" })],
    }),
  );
  // Phase 2 (execution): the full toolset lets write_file through; turn completes.
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_2", "write_file", { path: "src/x.ts", content: "changed" })],
    }),
  );
  provider.enqueue(mockMessage());
  const session = makeSession(provider, {
    permissionMode: "plan",
    approval: async (req) => {
      approvals.push(req);
      return true;
    },
  });
  const result = await session.send("plan the change");
  expect(result.status).toBe("completed");
  expect(session.mode).toBe("default"); // the approval exited plan mode
  // The seam saw exactly one plan approval, framed for the user.
  expect(approvals.length).toBe(1);
  expect(approvals[0]?.tool).toBe("exit_plan_mode");
  expect(approvals[0]?.resource).toContain("edit src/x.ts");
  expect(approvals[0]?.reason).toContain("plan mode");
  // Phase 1 sampled the read-only toolset + note; phase 2 sampled the full toolset without the note.
  const planTools = stepToolNames(provider, 0);
  expect(planTools).toContain("exit_plan_mode");
  expect(planTools).toContain("read_file");
  expect(planTools).not.toContain("write_file");
  expect(planTools).not.toContain("run_command");
  expect(planTools).not.toContain("task"); // no subagents during plan mode
  expect(provider.stepCalls[0]?.system).toContain(PLAN_MODE_NOTE);
  const execTools = stepToolNames(provider, 1);
  expect(execTools).toContain("write_file");
  expect(execTools).not.toContain("exit_plan_mode"); // at-most-once continuation
  expect(provider.stepCalls[1]?.system).not.toContain(PLAN_MODE_NOTE);
  // The approved plan rides back as a user message (appendFeedback — survives compaction).
  const feedback = session.messages.find(
    (m) => m.role === "user" && typeof m.content === "string" && m.content.includes("The user approved your plan"),
  );
  expect(feedback !== undefined).toBe(true);
  expect(String(typeof feedback?.content === "string" ? feedback.content : "")).toContain("edit src/x.ts");
  // The plan approval itself returned success data; write_file actually executed.
  const results = allToolResults(session);
  const planResult = results.find((r) => r.tool_use_id === "tu_1");
  expect(planResult?.is_error).toBeUndefined();
  expect(String(planResult?.content)).toContain("Plan approved");
  const writeResult = results.find((r) => r.tool_use_id === "tu_2");
  expect(writeResult?.is_error).toBeUndefined();
  expect(String(writeResult?.content)).toContain("wrote");
});

test("plan mode: reject → revise feedback, mode stays plan, turn completes without execution", async () => {
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({ stop_reason: "tool_use", content: [toolUseBlock("tu_1", "exit_plan_mode", { plan: "vague plan" })] }),
  );
  provider.enqueue(mockMessage()); // the model ends the turn after the rejection
  const session = makeSession(provider, { permissionMode: "plan", approval: async () => false });
  const result = await session.send("plan something");
  expect(result.status).toBe("completed");
  expect(session.mode).toBe("plan"); // never approved — stays read-only
  const results = allToolResults(session);
  expect(results.length).toBe(1);
  expect(results[0]?.is_error).toBe(true);
  expect(String(results[0]?.content)).toContain("rejected the plan");
  expect(String(results[0]?.content)).toContain("Revise");
});

test("plan mode: empty plan → is_error without touching the approval seam", async () => {
  let seamCalls = 0;
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({ stop_reason: "tool_use", content: [toolUseBlock("tu_1", "exit_plan_mode", { plan: "   " })] }),
  );
  provider.enqueue(mockMessage());
  const session = makeSession(provider, {
    permissionMode: "plan",
    approval: async () => {
      seamCalls++;
      return true;
    },
  });
  await session.send("plan");
  expect(seamCalls).toBe(0);
  const results = allToolResults(session);
  expect(results[0]?.is_error).toBe(true);
  expect(String(results[0]?.content)).toContain("non-empty");
  expect(session.mode).toBe("plan");
});

test("plan mode without an approval seam: exit_plan_mode is absent — exit and write calls fail closed as unknown tools", async () => {
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({ stop_reason: "tool_use", content: [toolUseBlock("tu_1", "exit_plan_mode", { plan: "x" })] }),
  );
  provider.enqueue(
    mockMessage({ stop_reason: "tool_use", content: [toolUseBlock("tu_2", "write_file", { path: "a.txt", content: "y" })] }),
  );
  provider.enqueue(mockMessage());
  const session = makeSession(provider, { permissionMode: "plan" }); // no approval seam
  const result = await session.send("plan");
  expect(result.status).toBe("completed");
  expect(session.mode).toBe("plan"); // never approved — stays read-only
  const results = allToolResults(session);
  expect(results.length).toBe(2);
  expect(results[0]?.is_error).toBe(true);
  expect(String(results[0]?.content)).toContain("unknown tool 'exit_plan_mode'");
  expect(results[1]?.is_error).toBe(true);
  expect(String(results[1]?.content)).toContain("unknown tool 'write_file'");
  expect(stepToolNames(provider, 0)).not.toContain("exit_plan_mode");
});

test("PLAN_MODE_NOTE rides only plan-mode turns — default mode never sees it", async () => {
  const planProvider = new MockProvider();
  planProvider.enqueue(mockMessage()); // immediate end_turn
  const planSession = makeSession(planProvider, { permissionMode: "plan" });
  await planSession.send("explore");
  expect(planProvider.stepCalls[0]?.system).toContain(PLAN_MODE_NOTE);
  const defaultProvider = new MockProvider();
  defaultProvider.enqueue(mockMessage());
  const defaultSession = makeSession(defaultProvider);
  await defaultSession.send("work");
  expect(defaultProvider.stepCalls[0]?.system).not.toContain(PLAN_MODE_NOTE);
});

test("toolset is sampled per send: exiting plan mode between turns restores the full toolset", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage()); // plan-mode turn 1: plain end_turn
  provider.enqueue(mockMessage()); // execution turn 2
  const session = makeSession(provider, { permissionMode: "plan" });
  await session.send("explore");
  expect(stepToolNames(provider, 0)).not.toContain("write_file");
  expect(session.mode).toBe("plan");
  session.setMode("default");
  await session.send("now do it");
  expect(stepToolNames(provider, 1)).toContain("write_file");
});

test("loop seam ordering: an interrupt beats plan approval; approval settles before the next provider call", async () => {
  const guards = () => new LoopGuards({ enabled: true, maxIterations: 5, loopWindow: 10, loopMaxRepeats: 5 });
  // Interrupt wins: planApproved true + interrupted true → "interrupted", provider never called.
  const interruptedProvider = new MockProvider();
  const messages: Anthropic.Beta.BetaMessageParam[] = [];
  const r1 = await runAgentTurn({
    provider: interruptedProvider,
    system: "s",
    messages,
    tools: [],
    permissions: [],
    guards: guards(),
    runId: "r1",
    sessionId: "s1",
    interrupted: () => true,
    planApproved: () => true,
  });
  expect(r1.status).toBe("interrupted");
  expect(interruptedProvider.stepCalls.length).toBe(0);
  // Approval alone settles "plan-approved" before any provider call.
  const approvedProvider = new MockProvider();
  const r2 = await runAgentTurn({
    provider: approvedProvider,
    system: "s",
    messages: [],
    tools: [],
    permissions: [],
    guards: guards(),
    runId: "r2",
    sessionId: "s2",
    planApproved: () => true,
  });
  expect(r2.status).toBe("plan-approved");
  expect(approvedProvider.stepCalls.length).toBe(0);
});