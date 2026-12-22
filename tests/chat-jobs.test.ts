/**
 * Background-job integration tests (C4) — the registry wired through
 * ChatSession, workspaceTools, and the mock-provider tool loop. ALL mocks; the
 * launch commands are safe-command forms ("echo ...") so the permission gate
 * auto-approves without an approval seam, and every spawned process is killed
 * by the afterAll dispose sweep.
 */
import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatSession } from "../src/chat/session";
import type { ChatSessionOptions } from "../src/chat/session";
import { BackgroundJobRegistry } from "../src/chat/jobs";
import { validateToolInput, workspaceTools } from "../src/tools";
import { MockProvider, mockMessage, toolUseBlock } from "./mockProvider";
import type { Provider } from "../src/providers";
import type { SandboxConfig } from "../src/types";

const SANDBOX: SandboxConfig = { mode: "local", network: "none" };

const registries: BackgroundJobRegistry[] = [];
// Dispose FIRST (kills every spawned process), then remove the workspace.
afterAll(async () => {
  for (const registry of registries) await registry.dispose();
});

const root = mkdtempSync(join(tmpdir(), "shepherd-chat-jobs-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function makeSession(provider: MockProvider, overrides: Partial<ChatSessionOptions> = {}): ChatSession {
  return new ChatSession({ provider, cwd: root, ...overrides });
}

function freshReg(): BackgroundJobRegistry {
  const registry = new BackgroundJobRegistry({ cwd: root, sandbox: SANDBOX });
  registries.push(registry);
  return registry;
}

/** The tool_result blocks of the last user message carrying tool results (scanning back over the final assistant turn). */
function toolResults(session: ChatSession): Array<{ is_error?: boolean; content: unknown }> {
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const m = session.messages[i];
    if (m === undefined || m.role !== "user" || typeof m.content === "string") continue;
    const blocks = m.content as unknown[];
    return blocks.filter(
      (b) => typeof b === "object" && b !== null && (b as { type?: string }).type === "tool_result",
    ) as Array<{ is_error?: boolean; content: unknown }>;
  }
  return [];
}

/** Poll until pred holds or the deadline passes — bounded, never hangs the suite. */
async function waitFor(pred: () => boolean, deadlineMs: number): Promise<boolean> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await Bun.sleep(20);
  }
  return pred();
}

/** A provider wrapper that fires `hook` inside each step — mid-turn control (the C1 test pattern). */
function hookedProvider(inner: MockProvider, hook: () => void): Provider {
  return {
    name: "hooked-mock",
    model: "claude-opus-5-5",
    async step(options) {
      hook();
      return inner.step(options);
    },
  };
}

/** Tool definitions as seen by the provider on the first step call. */
function stepTools(provider: MockProvider): Array<{ name: string; input_schema?: unknown }> {
  return (provider.stepCalls[0]?.tools ?? []) as Array<{ name: string; input_schema?: unknown }>;
}

function propertiesOf(schema: unknown): Record<string, unknown> {
  const rec = schema as { properties?: Record<string, unknown> } | undefined;
  return rec?.properties ?? {};
}

test("a wired registry offers the jobs tool and the run_in_background property", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = makeSession(provider, { jobs: freshReg() });
  const result = await session.send("hello");
  expect(result.status).toBe("completed");
  const tools = stepTools(provider);
  expect(tools.map((t) => t.name)).toContain("jobs");
  const runCommand = tools.find((t) => t.name === "run_command");
  expect(runCommand).toBeDefined();
  expect(Object.keys(propertiesOf(runCommand?.input_schema))).toContain("run_in_background");
});

test("without a registry the jobs tool and run_in_background fail closed", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = makeSession(provider);
  const result = await session.send("hello");
  expect(result.status).toBe("completed");
  const tools = stepTools(provider);
  expect(tools.map((t) => t.name)).not.toContain("jobs");
  const runCommand = tools.find((t) => t.name === "run_command");
  expect(Object.keys(propertiesOf(runCommand?.input_schema))).not.toContain("run_in_background");
  // The workspace-toolset level (the subagent / fix-loop / print-mode paths) matches.
  const ws = workspaceTools({ root, sandbox: SANDBOX });
  expect(ws.map((t) => t.name)).not.toContain("jobs");
  const wsRun = ws.find((t) => t.name === "run_command");
  expect(wsRun).toBeDefined();
  expect(Object.keys(propertiesOf(wsRun?.definition.input_schema))).not.toContain("run_in_background");
  const err = validateToolInput(wsRun?.definition.input_schema, {
    command: "echo hi",
    timeout_ms: null,
    run_in_background: true,
  });
  expect(err).toContain('unknown field "run_in_background"');
});

test("a run_in_background attempt without a registry is rejected as a tool error", async () => {
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [
        toolUseBlock("tu_fb", "run_command", { command: "echo hi", timeout_ms: null, run_in_background: true }),
      ],
    }),
  );
  provider.enqueue(mockMessage());
  const session = makeSession(provider); // no registry — the print-mode / fix-loop shape
  const result = await session.send("launch it");
  expect(result.status).toBe("completed");
  const blocks = toolResults(session);
  expect(blocks.length).toBe(1);
  expect(blocks[0]?.is_error).toBe(true);
  expect(String(blocks[0]?.content)).toContain('unknown field "run_in_background"');
});

test("run_command(run_in_background: true) launches a job and returns the id immediately", async () => {
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [
        toolUseBlock("tu_l", "run_command", { command: "echo launched", timeout_ms: null, run_in_background: true }),
      ],
    }),
  );
  provider.enqueue(mockMessage());
  const jobs = freshReg();
  const session = makeSession(provider, { jobs });
  const result = await session.send("launch it");
  expect(result.status).toBe("completed");
  const blocks = toolResults(session);
  expect(blocks.length).toBe(1);
  expect(blocks[0]?.is_error).toBeUndefined();
  expect(String(blocks[0]?.content)).toContain("background job 1 started");
  expect(jobs.output(1)?.command).toBe("echo launched");
});

test("timeout_ms does not apply to background launches", async () => {
  const jobs = freshReg();
  const tools = workspaceTools({ root, sandbox: SANDBOX, jobs });
  const runCommand = tools.find((t) => t.name === "run_command");
  if (runCommand === undefined) throw new Error("run_command missing");
  const res = await runCommand.execute({ command: "sleep 30", timeout_ms: 1, run_in_background: true });
  expect(String(res.content)).toContain("background job 1 started");
  await Bun.sleep(100);
  // The 1ms timeout did not kill or bound the job — background jobs run until
  // they finish or are killed.
  expect(jobs.output(1)?.status).toBe("running");
});

test("run_in_background fails closed when no registry is wired (direct execute)", async () => {
  const tools = workspaceTools({ root, sandbox: SANDBOX });
  const runCommand = tools.find((t) => t.name === "run_command");
  if (runCommand === undefined) throw new Error("run_command missing");
  const res = await runCommand.execute({ command: "echo hi", timeout_ms: null, run_in_background: true });
  expect(res.isError).toBe(true);
  expect(String(res.content)).toContain("not available in this context");
});

test("the jobs tool validates action, task id, and unknown jobs", async () => {
  const jobs = freshReg();
  const tools = workspaceTools({ root, sandbox: SANDBOX, jobs });
  const jobsTool = tools.find((t) => t.name === "jobs");
  if (jobsTool === undefined) throw new Error("jobs tool missing");
  const empty = await jobsTool.execute({ action: "list", task_id: null });
  expect(String(empty.content)).toContain("no background jobs");
  const nullAction = await jobsTool.execute({ action: null, task_id: null });
  expect(String(nullAction.content)).toContain("no background jobs"); // null action means list
  const bad = await jobsTool.execute({ action: "launch", task_id: null });
  expect(bad.isError).toBe(true);
  expect(String(bad.content)).toContain('unknown action "launch"');
  const missingId = await jobsTool.execute({ action: "output", task_id: null });
  expect(missingId.isError).toBe(true);
  expect(String(missingId.content)).toContain("needs task_id");
  const unknown = await jobsTool.execute({ action: "output", task_id: 99 });
  expect(unknown.isError).toBe(true);
  expect(String(unknown.content)).toContain("no background job with id 99");
});

test("list shows job state lines; kill confirms and double-kill errors", async () => {
  const jobs = freshReg();
  const started = jobs.start("sleep 30");
  expect(started.ok).toBe(true);
  if (!started.ok) return;
  const tools = workspaceTools({ root, sandbox: SANDBOX, jobs });
  const jobsTool = tools.find((t) => t.name === "jobs");
  if (jobsTool === undefined) throw new Error("jobs tool missing");
  const listed = await jobsTool.execute({ action: "list", task_id: null });
  const text = String(listed.content);
  expect(text).toContain("#1");
  expect(text).toContain("running");
  expect(text).toContain("sleep 30");
  const killed = await jobsTool.execute({ action: "kill", task_id: 1 });
  expect(String(killed.content)).toContain("killed background job 1");
  expect(jobs.output(1)?.status).toBe("killed");
  const again = await jobsTool.execute({ action: "kill", task_id: 1 });
  expect(again.isError).toBe(true);
  expect(String(again.content)).toContain("already killed");
});

test("two ChatSessions share one registry — session B sees session A's job", async () => {
  const jobs = freshReg();
  const providerA = new MockProvider();
  providerA.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [
        toolUseBlock("tu_a", "run_command", { command: "echo shared", timeout_ms: null, run_in_background: true }),
      ],
    }),
  );
  providerA.enqueue(mockMessage());
  const sessionA = makeSession(providerA, { jobs });
  const resA = await sessionA.send("launch");
  expect(resA.status).toBe("completed");
  expect(String(toolResults(sessionA)[0]?.content)).toContain("background job 1 started");
  const done = await waitFor(() => jobs.output(1)?.status === "completed", 5_000);
  expect(done).toBe(true);

  const providerB = new MockProvider();
  providerB.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_b", "jobs", { action: "output", task_id: 1 })],
    }),
  );
  providerB.enqueue(mockMessage());
  const sessionB = makeSession(providerB, { jobs });
  const resB = await sessionB.send("check the job");
  expect(resB.status).toBe("completed");
  const blocks = toolResults(sessionB);
  expect(blocks.length).toBe(1);
  const text = String(blocks[0]?.content);
  expect(text).toContain("job 1");
  expect(text).toContain("completed");
  expect(text).toContain("shared");
});

test("an interrupt mid-turn leaves background jobs running — they are process state", async () => {
  const jobs = freshReg();
  const started = jobs.start("sleep 30"); // pre-existing job, longer than the turn
  expect(started.ok).toBe(true);
  if (!started.ok) return;
  const inner = new MockProvider();
  inner.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_j", "jobs", { action: "list", task_id: null })],
    }),
  );
  const session = makeSession(new MockProvider(), {
    jobs,
    provider: hookedProvider(inner, () => session.requestInterrupt()),
  });
  const result = await session.send("check jobs");
  expect(result.status).toBe("interrupted");
  // The interrupt stopped the TURN at the boundary — the job itself is untouched.
  expect(jobs.output(1)?.status).toBe("running");
});

test("the jobs tool kills a running job through the tool loop", async () => {
  const jobs = freshReg();
  // Registry-level pre-start: sleep is not a safe command, so it would not pass
  // the loop's gate — but the jobs tool's own action is default-allow.
  const started = jobs.start("sleep 30");
  expect(started.ok).toBe(true);
  if (!started.ok) return;
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_k", "jobs", { action: "kill", task_id: 1 })],
    }),
  );
  provider.enqueue(mockMessage());
  const session = makeSession(provider, { jobs });
  const result = await session.send("kill it");
  expect(result.status).toBe("completed");
  const blocks = toolResults(session);
  expect(String(blocks[0]?.content)).toContain("killed background job 1");
  expect(jobs.output(1)?.status).toBe("killed");
});