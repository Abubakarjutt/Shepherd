/**
 * C5 Stop-hook tests — the runner protocol (real `sh -c` under a local
 * sandbox), loop integration through runAgentTurn with MockProvider, and the
 * wiring (config → session → turn; task runner forwards; the task tool does
 * NOT — SubagentStop is out of scope). NO live API calls.
 *
 * Axes: exit-code protocol (0 allow / 0 JSON block / 2 block / 49 block /
 * anything else non-blocking error), timeout non-blocking, stdin shape
 * (hook_event_name / session_id / stop_hook_active / cwd), aggregation
 * (any block → blocked, first reason wins, errors never block), firing only
 * at completed settles (block → feedback + bounded continuation), the
 * continuation cap, audit events, and the wiring scope.
 */

import { test, expect, afterAll } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { runStopHooks, type StopHookConfig } from "../src/hooks/stop";
import { runAgentTurn } from "../src/loop/step";
import type { AgentTurnOptions } from "../src/loop/step";
import { LoopGuards } from "../src/loop/guards";
import { workspaceTools } from "../src/tools";
import { createTaskTool } from "../src/loop/task";
import { ChatSession } from "../src/chat/session";
import { runAutonomousTask } from "../src/chat/taskRunner";
import { defaultConfig } from "../src/config";
import { MockProvider, mockMessage, toolUseBlock } from "./mockProvider";
import type { HookEntry, SessionEvent } from "../src/types";

const dir = mkdtempSync(join(tmpdir(), "shepherd-stophooks-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function freshDir(prefix: string): string {
  return mkdtempSync(join(dir, `${prefix}-`));
}

const sandbox = { mode: "local" as const, network: "none" as const };

function stopConfig(d: string, commands: string[]): StopHookConfig {
  const entries: HookEntry[] = commands.map((c) => ({ command: c }));
  return { entries, cwd: d, sandbox };
}

const ctx = { stopHookActive: false };

// ── Unit: stdin shape ────────────────────────────────────────────────────

test("stdin: hook_event_name Stop + session_id + stop_hook_active + cwd", async () => {
  const d = freshDir("stdin");
  // `cat` echoes the stdin JSON to stdout; exit 0 with no decision → allow.
  const run = await runStopHooks({ sessionId: "sess_test", stopHookActive: false }, stopConfig(d, ["cat"]));
  expect(run.blocked).toBe(false);
  const parsed = JSON.parse(run.results[0]?.outputExcerpt ?? "{}") as Record<string, unknown>;
  expect(parsed["hook_event_name"]).toBe("Stop");
  expect(parsed["session_id"]).toBe("sess_test");
  expect(parsed["stop_hook_active"]).toBe(false);
  expect(parsed["cwd"]).toBe(d);
});

test("stdin: session_id omitted when no session id; stop_hook_active true on continuations", async () => {
  const d = freshDir("stdin2");
  const run = await runStopHooks({ stopHookActive: true }, stopConfig(d, ["cat"]));
  const parsed = JSON.parse(run.results[0]?.outputExcerpt ?? "{}") as Record<string, unknown>;
  expect("session_id" in parsed).toBe(false);
  expect(parsed["stop_hook_active"]).toBe(true);
});

// ── Unit: exit-code protocol ─────────────────────────────────────────────

test("exit protocol: 0 allow · 0 JSON block · 2 block (stderr) · 49 block · anything else non-blocking error", async () => {
  const d = freshDir("protocol");

  const allow = await runStopHooks(ctx, stopConfig(d, ["exit 0"]));
  expect(allow.blocked).toBe(false);
  expect(allow.results[0]?.decision).toBe("allow");

  // Claude Code Stop JSON: top-level {decision, reason} — NOT hookSpecificOutput.
  const jsonBlock = await runStopHooks(
    ctx,
    stopConfig(d, [`echo '{"decision":"block","reason":"tests are failing"}'`]),
  );
  expect(jsonBlock.blocked).toBe(true);
  expect(jsonBlock.blockReason).toContain("tests are failing");
  expect(jsonBlock.results[0]?.decision).toBe("block");

  // Malformed / non-decision JSON on exit 0 degrades to allow.
  const malformed = await runStopHooks(ctx, stopConfig(d, ["echo 'not json'"]));
  expect(malformed.blocked).toBe(false);
  const allowed = await runStopHooks(ctx, stopConfig(d, [`echo '{"decision":"allow"}'`]));
  expect(allowed.blocked).toBe(false);

  const exit2 = await runStopHooks(ctx, stopConfig(d, ['echo "finish the tests" >&2; exit 2']));
  expect(exit2.blocked).toBe(true);
  expect(exit2.blockReason).toContain("finish the tests");

  const halt = await runStopHooks(ctx, stopConfig(d, ["exit 49"]));
  expect(halt.blocked).toBe(true);
  expect(halt.blockReason).toContain("exit 49"); // default reason when stderr is empty

  const weird = await runStopHooks(ctx, stopConfig(d, ["exit 1"]));
  expect(weird.blocked).toBe(false); // errors never block
  expect(weird.results[0]?.decision).toBe("error");
});

test("block with no reason carries the default; result shape carries command/exitCode/durationMs", async () => {
  const d = freshDir("shape");
  const run = await runStopHooks(ctx, stopConfig(d, ["exit 2"]));
  expect(run.blocked).toBe(true);
  expect(run.blockReason).toBe("Stop hook blocked completion");
  const r = run.results[0];
  expect(r?.command).toBe("exit 2");
  expect(r?.exitCode).toBe(2);
  expect(r?.timedOut).toBe(false);
  expect(typeof r?.durationMs).toBe("number");
});

test("timeout: recorded as a non-blocking error", async () => {
  const d = freshDir("timeout");
  const run = await runStopHooks(ctx, {
    entries: [{ command: "sleep 5", timeoutMs: 200 }],
    cwd: d,
    sandbox,
  });
  expect(run.blocked).toBe(false);
  expect(run.results[0]?.decision).toBe("error");
  expect(run.results[0]?.timedOut).toBe(true);
});

test("aggregation: any block → blocked, first block reason wins; errors never block", async () => {
  const d = freshDir("aggregation");
  const entries: HookEntry[] = [
    { command: "exit 1" }, // error — recorded, never blocks
    { command: 'echo "first problem" >&2; exit 2' },
    { command: 'echo "second problem" >&2; exit 2' },
  ];
  const run = await runStopHooks(ctx, { entries, cwd: d, sandbox });
  expect(run.blocked).toBe(true);
  expect(run.blockReason).toContain("first problem");
  expect(run.results.map((r) => r.decision)).toEqual(["error", "block", "block"]);
});

// ── Integration: through runAgentTurn ────────────────────────────────────

const root = freshDir("integration");
writeFileSync(join(root, "note.txt"), "alpha\nbeta");
const tools = workspaceTools({ root, sandbox });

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

test("loop: stop hook fires at completion — a block feeds feedback back and continues the turn", async () => {
  const d = freshDir("loop-block");
  // First invocation blocks (records itself); second invocation echoes stdin and allows.
  const cmd = `[ -f ${d}/blocked ] && { cat; exit 0; } || { touch ${d}/blocked; echo "finish the tests" >&2; exit 2; }`;
  const provider = new MockProvider();
  provider.enqueue(mockMessage()); // end_turn → block → continue
  provider.enqueue(mockMessage()); // end_turn → allow → completed
  const messages = userMsg();
  const events: SessionEvent[] = [];
  const result = await runAgentTurn(makeOptions(provider, messages, {
    onEvent: (e) => events.push(e),
    stopHooks: { entries: [{ command: cmd }], cwd: d, sandbox },
  }));
  expect(result.status).toBe("completed");
  expect(provider.stepCalls.length).toBe(2);
  // The block reason reached the model as feedback.
  const history = JSON.stringify(messages);
  expect(history).toContain("A Stop hook blocked this response from completing");
  expect(history).toContain("finish the tests");
  // Audit events: block, then allow.
  const stopEvents = events.filter(
    (e): e is Extract<SessionEvent, { type: "hook" }> => e.type === "hook" && e.event === "stop",
  );
  expect(stopEvents.length).toBe(2);
  expect(stopEvents[0]?.decision).toBe("block");
  expect(stopEvents[1]?.decision).toBe("allow");
  // The continuation ran with stop_hook_active=true (the second run dumped stdin).
  const stdin = JSON.parse(stopEvents[1]?.outputExcerpt ?? "{}") as Record<string, unknown>;
  expect(stdin["stop_hook_active"]).toBe(true);
  expect(stdin["session_id"]).toBe("sess_test");
});

test("loop: a permanently blocking hook is capped — settles completed with an honest reason", async () => {
  const d = freshDir("loop-cap");
  const counter = join(d, "count.txt");
  const cmd = `echo x >> ${counter}; echo "keep going" >&2; exit 2`;
  const provider = new MockProvider();
  // 1 initial attempt + 3 continuations; the capped settle runs no hook and no provider step beyond these 4.
  for (let i = 0; i < 4; i++) provider.enqueue(mockMessage());
  const messages = userMsg();
  const result = await runAgentTurn(makeOptions(provider, messages, {
    stopHooks: { entries: [{ command: cmd }], cwd: d, sandbox },
  }));
  expect(result.status).toBe("completed");
  expect(result.reason).toContain("continuation cap reached");
  expect(result.reason).toContain("3");
  // The hook ran exactly MAX_STOP_CONTINUATIONS (3) times — the capped settle skips it.
  expect(readFileSync(counter, "utf8").trim().split("\n").length).toBe(3);
  expect(provider.stepCalls.length).toBe(4);
});

test("loop: stop hooks never fire on non-completed statuses (refused / interrupted / provider-error)", async () => {
  // refused
  const d1 = freshDir("noncompleted-refused");
  const marker1 = join(d1, "ran.txt");
  const p1 = new MockProvider();
  p1.enqueue(mockMessage({ stop_reason: "refusal" }));
  const r1 = await runAgentTurn(makeOptions(p1, userMsg(), {
    stopHooks: { entries: [{ command: `touch ${marker1}; exit 0` }], cwd: d1, sandbox },
  }));
  expect(r1.status).toBe("refused");
  expect(existsSync(marker1)).toBe(false);

  // interrupted — checked at the top of the first iteration, before the provider call
  const d2 = freshDir("noncompleted-interrupted");
  const marker2 = join(d2, "ran.txt");
  const p2 = new MockProvider();
  const r2 = await runAgentTurn(makeOptions(p2, userMsg(), {
    interrupted: () => true,
    stopHooks: { entries: [{ command: `touch ${marker2}; exit 0` }], cwd: d2, sandbox },
  }));
  expect(r2.status).toBe("interrupted");
  expect(existsSync(marker2)).toBe(false);

  // provider-error
  const d3 = freshDir("noncompleted-error");
  const marker3 = join(d3, "ran.txt");
  const p3 = new MockProvider();
  p3.enqueueError(new Error("auth failed"));
  const r3 = await runAgentTurn(makeOptions(p3, userMsg(), {
    stopHooks: { entries: [{ command: `touch ${marker3}; exit 0` }], cwd: d3, sandbox },
  }));
  expect(r3.status).toBe("provider-error");
  expect(existsSync(marker3)).toBe(false);
});

test("loop: the accepted max_tokens text-only truncation fires the stop hook too", async () => {
  const d = freshDir("loop-trunc");
  const marker = join(d, "ran.txt");
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({ stop_reason: "max_tokens", content: [{ type: "text", text: "partial", citations: null }] }),
  );
  const messages = userMsg();
  const events: SessionEvent[] = [];
  const result = await runAgentTurn(makeOptions(provider, messages, {
    onEvent: (e) => events.push(e),
    stopHooks: { entries: [{ command: `touch ${marker}; exit 0` }], cwd: d, sandbox },
  }));
  expect(result.status).toBe("completed");
  expect(result.reason).toContain("max_tokens");
  expect(existsSync(marker)).toBe(true);
  expect(events.some((e) => e.type === "hook" && e.event === "stop" && e.decision === "allow")).toBe(true);
});

test("loop: absent stopHooks leaves the loop unchanged", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const messages = userMsg();
  const events: SessionEvent[] = [];
  const result = await runAgentTurn(makeOptions(provider, messages, {
    onEvent: (e) => events.push(e),
  }));
  expect(result.status).toBe("completed");
  expect(events.some((e) => e.type === "hook")).toBe(false);
});

// ── Wiring ───────────────────────────────────────────────────────────────

test("wiring: config → session → turn — the session fires stop hooks at completion", async () => {
  const d = freshDir("wire-session");
  const marker = join(d, "ran.txt");
  const provider = new MockProvider();
  provider.enqueue(mockMessage()); // end_turn → completed → stop hook fires
  const events: SessionEvent[] = [];
  const session = new ChatSession({
    provider,
    cwd: d,
    stopHooks: [{ command: `touch ${marker}; exit 0` }],
    onEvent: (e) => events.push(e),
  });
  const result = await session.send("go");
  expect(result.status).toBe("completed");
  expect(existsSync(marker)).toBe(true);
  expect(events.some((e) => e.type === "hook" && e.event === "stop")).toBe(true);
});

test("wiring: an empty stopHooks array means unset — no stop pass", async () => {
  const d = freshDir("wire-empty");
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const events: SessionEvent[] = [];
  const session = new ChatSession({
    provider,
    cwd: d,
    stopHooks: [],
    onEvent: (e) => events.push(e),
  });
  const result = await session.send("go");
  expect(result.status).toBe("completed");
  expect(events.some((e) => e.type === "hook")).toBe(false);
});

test("wiring: task runner forwards stop hooks to the task session", async () => {
  const d = freshDir("wire-task");
  const marker = join(d, "ran.txt");
  const provider = new MockProvider();
  // Single-step completion: no checklist → end_turn → verification → pass.
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "done", citations: null }], stop_reason: "end_turn" }));
  const result = await runAutonomousTask({
    config: defaultConfig(),
    provider,
    cwd: d,
    goal: "do the thing",
    headSha: "abc123",
    log: () => {},
    stopHooks: [{ command: `touch ${marker}; exit 0` }],
    verifyGates: async () => ({
      evidence: [{ stage: "tests", status: "pass", durationMs: 1 }],
      configuredGates: 1,
    }),
  });
  expect(result.status).toBe("completed");
  expect(existsSync(marker)).toBe(true);
});

test("wiring: subagent delegates never fire the session's stop hooks (SubagentStop is out of scope)", async () => {
  const d = freshDir("wire-sub");
  const counter = join(d, "count.txt");
  const provider = new MockProvider();
  // Parent turn 1: delegate via the task tool.
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_task", "task", { description: "do sub-work", prompt: "sub" })],
    }),
  );
  // The delegate's turn: end_turn (same MockProvider — the task tool reads through getProvider).
  provider.enqueue(mockMessage());
  // Parent turn 2: end_turn → the stop hook fires exactly once, here.
  provider.enqueue(mockMessage());
  const task = createTaskTool({
    getProvider: () => provider,
    getMode: () => "default",
    cwd: d,
    sandbox,
    permissions: [],
    runId: "run_test",
    sessionId: "sess_test",
  });
  const messages = userMsg();
  const result = await runAgentTurn(makeOptions(provider, messages, {
    tools: [task],
    stopHooks: { entries: [{ command: `echo x >> ${counter}; exit 0` }], cwd: d, sandbox },
  }));
  expect(result.status).toBe("completed");
  expect(provider.stepCalls.length).toBe(3);
  // Exactly ONE stop-hook run — the parent's completion, not the delegate's.
  expect(readFileSync(counter, "utf8").trim().split("\n").length).toBe(1);
});