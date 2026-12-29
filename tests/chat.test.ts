/**
 * M5/M6 chat session tests — the persistent conversation over runAgentTurn with
 * the interactive approval seam. ALL mocks; no live API calls. Also covers the
 * interactive policy ctx (ask kept for interactive runs, hard rails intact),
 * the auto modes (edits / bypass) and the live rule updates behind "always allow",
 * and the M6 surface: streaming deltas, thinking-strip portability, JSONL
 * persistence + resume, context compaction, provider hot-swap, AGENTS.md
 * injection, promoted retro-principle injection, and MCP-style extra tool
 * merging.
 */
import { test, expect, afterAll } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { ChatSession } from "../src/chat/session";
import type { ChatSessionOptions } from "../src/chat/session";
import { loadSession, appendSessionEvent, sessionsDir } from "../src/chat/persistence";
import { findingId, journalFile, learningsDir, readJournal } from "../src/loop/learning";
import { CLEAR_PLACEHOLDER, estimateTokens, SUMMARY_PROMPT } from "../src/chat/compaction";
import { ConfigError } from "../src/config";
import { evaluatePermission } from "../src/permissions/policy";
import type { Provider } from "../src/providers";
import { ProviderError } from "../src/providers";
import type { ToolExecutor } from "../src/tools";
import { MockProvider, mockMessage, mockUsage, toolUseBlock } from "./mockProvider";
import { TASK_SYSTEM_PROMPT } from "../src/loop/task";
import type { ApprovalRequest, PermissionRule, SessionEvent } from "../src/types";

const root = mkdtempSync(join(tmpdir(), "shepherd-chat-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Fresh dirs for the learning-loop tests below — each gets its own journal. */
const learningDirs: string[] = [];
afterAll(() => {
  for (const dir of learningDirs) rmSync(dir, { recursive: true, force: true });
});

function makeSession(provider: MockProvider, overrides: Partial<ChatSessionOptions> = {}): ChatSession {
  return new ChatSession({ provider, cwd: root, ...overrides });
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

type Msg = Anthropic.Beta.BetaMessageParam;

/** Assistant tool_use message — history shape for the compaction tests. */
const histToolUse = (id: string, name = "read_file"): Msg => ({
  role: "assistant",
  content: [{ type: "tool_use", id, name, input: { path: `${id}.txt`, offset: null, limit: null } }],
});

/** User tool_result message — history shape for the compaction tests. */
const histToolResult = (id: string, body: string): Msg => ({
  role: "user",
  content: [{ type: "tool_result", tool_use_id: id, content: body }],
});

/** The tool_result blocks at a specific message index (clearing-pass assertions). */
function resultBlocksAt(session: ChatSession, index: number): Array<{ content?: unknown; is_error?: boolean }> {
  const m = session.messages[index];
  if (m === undefined || m.role !== "user" || typeof m.content === "string") return [];
  const blocks = m.content as unknown[];
  return blocks.filter(
    (b) => typeof b === "object" && b !== null && (b as { type?: string }).type === "tool_result",
  ) as Array<{ content?: unknown; is_error?: boolean }>;
}

test("text-only send appends user + assistant messages and returns the reply", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "hello from the model", citations: null }] }));
  const session = makeSession(provider);
  const result = await session.send("hi");
  expect(result.status).toBe("completed");
  expect(result.steps).toBe(1);
  expect(session.messages.length).toBe(2);
  expect(session.messages[0]?.role).toBe("user");
  expect(session.textSince(0)).toBe("hello from the model");
});

test("conversation persists across sends — the second turn sees the first", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  provider.enqueue(mockMessage());
  const session = makeSession(provider);
  await session.send("first");
  await session.send("second");
  expect(session.messages.length).toBe(4);
  // The second step's recorded history includes the first exchange.
  const secondStep = provider.stepCalls[1];
  expect(secondStep?.messages.length).toBe(3);
});

test("tool flow: file tool executes, events carry inputSummary, reply is collected", async () => {
  writeFileSync(join(root, "note.txt"), "alpha");
  const events: SessionEvent[] = [];
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_1", "read_file", { path: "note.txt", offset: null, limit: null })],
    }),
  );
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "the file says alpha", citations: null }] }));
  const session = makeSession(provider, { onEvent: (e) => events.push(e) });
  const result = await session.send("read note.txt");
  expect(result.status).toBe("completed");
  expect(result.toolCalls).toBe(1);
  expect(session.textSince(0)).toBe("the file says alpha");
  const call = events.find((e) => e.type === "tool.call");
  expect(call?.type === "tool.call" && call.inputSummary).toBe("note.txt");
  const res = events.find((e) => e.type === "tool.result");
  expect(res?.type === "tool.result" && res.ok).toBe(true);
});

test("tool.call inputSummary truncates long commands to one line", async () => {
  const events: SessionEvent[] = [];
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_1", "run_command", { command: `echo ${"x".repeat(200)}`, timeout_ms: null })],
    }),
  );
  provider.enqueue(mockMessage());
  const session = makeSession(provider, { onEvent: (e) => events.push(e) });
  await session.send("go");
  const call = events.find((e) => e.type === "tool.call");
  expect(call?.type === "tool.call" && call.inputSummary?.length).toBe(160);
  expect(call?.type === "tool.call" && call.inputSummary?.endsWith("...")).toBe(true);
});

test("interactive approval: ask → user grants → the command executes", async () => {
  const approvals: ApprovalRequest[] = [];
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_1", "run_command", { command: "true", timeout_ms: null })],
    }),
  );
  provider.enqueue(mockMessage());
  const session = makeSession(provider, {
    approval: async (req) => {
      approvals.push(req);
      return true;
    },
  });
  const result = await session.send("run true");
  expect(result.status).toBe("completed");
  expect(approvals.length).toBe(1);
  expect(approvals[0]?.tool).toBe("run_command");
  expect(approvals[0]?.resource).toBe("true");
  expect(approvals[0]?.reason).toContain("safe-command list");
  // The command actually ran: exit code 0 comes back as data.
  const blocks = toolResults(session);
  expect(blocks.length).toBe(1);
  expect(String(blocks[0]?.content)).toContain("exit code: 0");
  expect(blocks[0]?.is_error).toBeUndefined();
});

test("interactive approval: ask → user denies → feedback fed back, command never runs", async () => {
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_1", "run_command", { command: "touch denied-marker.txt", timeout_ms: null })],
    }),
  );
  provider.enqueue(mockMessage());
  const session = makeSession(provider, { approval: async () => false });
  const result = await session.send("touch a marker");
  expect(result.status).toBe("completed"); // the model corrects and finishes
  expect(existsSync(join(root, "denied-marker.txt"))).toBe(false);
  const blocks = toolResults(session);
  expect(blocks.length).toBe(1);
  expect(blocks[0]?.is_error).toBe(true);
  expect(String(blocks[0]?.content)).toContain("user declined");
});

test("ask without an approval callback degrades to deny (unattended behavior preserved)", async () => {
  const rules: PermissionRule[] = [{ action: "run_command", resource: "git commit", effect: "ask" }];
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_1", "run_command", { command: "git commit -m x", timeout_ms: null })],
    }),
  );
  provider.enqueue(mockMessage());
  const session = makeSession(provider, { permissions: rules }); // no approval → unattended
  await session.send("commit");
  const blocks = toolResults(session);
  expect(blocks[0]?.is_error).toBe(true);
  expect(String(blocks[0]?.content)).toContain("unavailable in unattended");
});

test("banned wrapper stays hard-denied even in interactive mode — approval is never asked", async () => {
  const approvals: ApprovalRequest[] = [];
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_1", "run_command", { command: "bash -c ls", timeout_ms: null })],
    }),
  );
  provider.enqueue(mockMessage());
  const session = makeSession(provider, {
    approval: async (req) => {
      approvals.push(req);
      return true;
    },
  });
  await session.send("list files");
  expect(approvals.length).toBe(0);
  const blocks = toolResults(session);
  expect(blocks[0]?.is_error).toBe(true);
  expect(String(blocks[0]?.content)).toContain("banned interpreter/shell wrapper");
});

test("reset starts a new conversation", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = makeSession(provider);
  await session.send("hi");
  expect(session.messages.length).toBe(2);
  session.reset();
  expect(session.messages.length).toBe(0);
});

test("reset empties the todo list along with the messages (no stale checklist after /clear)", async () => {
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_1", "todo", { todos: [{ content: "step one", status: "in_progress" }] })],
    }),
  );
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "checklist set", citations: null }] }));
  const session = makeSession(provider);
  const result = await session.send("make a checklist");
  expect(result.status).toBe("completed");
  expect(session.getTodos().length).toBe(1);
  session.reset();
  expect(session.messages.length).toBe(0);
  expect(session.getTodos()).toEqual([]);
});

// ── interactive policy ctx ───────────────────────────────────────────────

test("policy interactive: configured ask rule keeps the ask with its rule", () => {
  const rules: PermissionRule[] = [{ action: "run_command", resource: "git commit", effect: "ask" }];
  const unattended = evaluatePermission(rules, "run_command", "git commit -m x");
  expect(unattended).toEqual({ effect: "ask", degradedTo: "deny", reason: "unattended" });
  const interactive = evaluatePermission(rules, "run_command", "git commit -m x", { interactive: true });
  expect(interactive).toEqual({ effect: "ask", rule: rules[0] });
});

test("policy interactive: unsafe-command fallback becomes an ask (no rule); safe list still auto-allows", () => {
  const fallback = evaluatePermission([], "run_command", "git commit -m x", { interactive: true });
  expect(fallback).toEqual({ effect: "ask" });
  const safe = evaluatePermission([], "run_command", "bun test", { interactive: true });
  expect(safe.effect).toBe("allow");
  const fileTool = evaluatePermission([], "read_file", "src/x.ts", { interactive: true });
  expect(fileTool.effect).toBe("allow");
});

test("policy hard rails are identical in both modes", () => {
  for (const ctx of [undefined, { interactive: true }]) {
    const banned = evaluatePermission([], "run_command", "sudo rm -rf /", ctx);
    expect(banned.effect).toBe("deny");
    const denied = evaluatePermission([{ action: "run_command", resource: "rm", effect: "deny" }], "run_command", "rm x", ctx);
    expect(denied.effect).toBe("deny");
  }
});

// ── M6: streaming, persistence, compaction, portability ────────────────

test("onDelta: session.send streams provider text deltas through to the caller", async () => {
  const deltas: string[] = [];
  const provider: Provider = {
    name: "delta-mock",
    model: "claude-opus-5-5",
    async step(options) {
      options.onDelta?.("part1 ");
      options.onDelta?.("part2");
      return { message: mockMessage() };
    },
  };
  const session = makeSession(new MockProvider(), { provider });
  const result = await session.send("hi", (t) => deltas.push(t));
  expect(result.status).toBe("completed");
  expect(deltas).toEqual(["part1 ", "part2"]);
});

test("persistence round-trip: send() appends the conversation; loadSession replays it", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  provider.enqueue(mockMessage());
  const session = makeSession(provider, { persist: true });
  await session.send("first");
  await session.send("second");
  const loaded = loadSession(root, session.sessionId);
  expect(loaded?.messages.length).toBe(4);
  expect(loaded?.messages[0]?.role).toBe("user");
  expect(loaded?.messages[0]?.content).toBe("first");
  expect(loaded?.messages[3]?.role).toBe("assistant");
  // The session id is stable across sends for one session.
  expect(loaded?.sessionId).toBe(session.sessionId);
});

/** The raw turn.end markers of a persisted session, in log order. */
function turnEndMarkers(session: ChatSession): Array<{ status?: string; reason?: string }> {
  const file = join(sessionsDir(root), `${session.sessionId}.jsonl`);
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { type: string; status?: string; reason?: string })
    .filter((e) => e.type === "turn.end")
    .map(({ status, reason }) => ({ status, reason }));
}

test("turn-end-events: send() records a turn.end marker for every settled turn", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage()); // completes
  provider.enqueueError(new ProviderError("api", "boom")); // settles as provider-error
  const session = makeSession(provider, { persist: true });
  const first = await session.send("first");
  expect(first.status).toBe("completed");
  const second = await session.send("second");
  expect(second.status).toBe("provider-error");

  const markers = turnEndMarkers(session);
  expect(markers.length).toBe(2);
  expect(markers[0]?.status).toBe("completed");
  expect(markers[0]?.reason).toBeUndefined();
  expect(markers[1]?.status).toBe("provider-error");
  expect(markers[1]?.reason ?? "").toContain("provider error (api)");
  // The marker lands after that turn's messages — replay order keeps the tail honest.
  const lines = readFileSync(join(sessionsDir(root), `${session.sessionId}.jsonl`), "utf8")
    .trim()
    .split("\n");
  expect((JSON.parse(lines[lines.length - 1] ?? "{}") as { type: string }).type).toBe("turn.end");
});

test("turn-end-events: an empty-reply completion records a completed marker", async () => {
  const provider = new MockProvider();
  // Three empty closings exhaust the self-heal cap → completed with empty replyText.
  for (let i = 0; i < 3; i++) {
    provider.enqueue(mockMessage({ content: [] }));
  }
  const session = makeSession(provider, { persist: true });
  const result = await session.send("hi");
  expect(result.status).toBe("completed");
  expect(result.replyText).toBe(""); // the silent case this feature exists for
  const markers = turnEndMarkers(session);
  expect(markers.length).toBe(1);
  expect(markers[0]?.status).toBe("completed");
});

test("reset() persists a marker — replayed history starts empty", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = makeSession(provider, { persist: true });
  await session.send("hi");
  session.reset();
  const loaded = loadSession(root, session.sessionId);
  expect(loaded?.messages.length).toBe(0);
});

// ── harness-learning-loop wiring ────────────────────────────────────────

test("learning-loop: a failed turn is journaled as telemetry automatically", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-chat-tele-"));
  learningDirs.push(dir);
  const provider = new MockProvider();
  provider.enqueueError(new ProviderError("api", "boom")); // settles as provider-error
  const session = makeSession(provider, { cwd: dir });
  const result = await session.send("hi");
  expect(result.status).toBe("provider-error");
  const read = readJournal(dir);
  expect(read.records.length).toBe(1);
  expect(read.records[0]?.source).toBe("telemetry");
  expect(read.records[0]?.kind).toBe("bug");
  expect(read.records[0]?.component).toBe("engine");
  expect(read.records[0]?.summary).toBe("turn ended: provider-error");
  expect(read.records[0]?.sessionId).toBe(session.sessionId);
  expect(read.records[0]?.evidence).toContain(`session ${session.sessionId}`);
  expect(read.records[0]?.evidence).toContain("status provider-error");
});

test("learning-loop: a clean completed turn records no telemetry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-chat-tele-clean-"));
  learningDirs.push(dir);
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = makeSession(provider, { cwd: dir });
  const result = await session.send("hi");
  expect(result.status).toBe("completed");
  expect(readJournal(dir).records.length).toBe(0);
});

test("learning-loop: record_finding is offered to the agent and journals model findings", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-chat-rf-"));
  learningDirs.push(dir);
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [
        toolUseBlock("tu_rf", "record_finding", {
          kind: "shortcoming",
          component: "chat",
          summary: "guard misfired on empty diff",
          evidence: "expected a pass, the guard reported fail with no diff",
        }),
      ],
    }),
  );
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "noted", citations: null }] }));
  const session = makeSession(provider, { cwd: dir });
  const result = await session.send("hi");
  expect(result.status).toBe("completed");
  const names = (provider.stepCalls[0]?.tools ?? []).map((t) => t.name);
  expect(names).toContain("record_finding");
  expect(String(toolResults(session)[0]?.content)).toContain("recorded finding LF-");
  const read = readJournal(dir);
  expect(read.records.length).toBe(1);
  expect(read.records[0]?.source).toBe("model");
  expect(read.records[0]?.kind).toBe("shortcoming");
  expect(read.records[0]?.sessionId).toBe(session.sessionId);
});

test("learning-loop: open findings are injected into the system prompt as known issues", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-chat-inject-"));
  learningDirs.push(dir);
  mkdirSync(learningsDir(dir), { recursive: true });
  const basis = {
    source: "user" as const,
    kind: "shortcoming" as const,
    component: "gate",
    summary: "gate mislabels skipped tests",
    evidence: "seen in run X",
    at: "2026-12-01T00:00:00.000Z",
  };
  writeFileSync(journalFile(dir), `${JSON.stringify({ event: "record", id: findingId(basis), ...basis })}\n`);
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = makeSession(provider, { cwd: dir });
  await session.send("hi");
  const system = provider.stepCalls[0]?.system ?? "";
  expect(system).toContain("# Known harness issues");
  expect(system).toContain("gate — gate mislabels skipped tests");
  expect(system).toContain("record_finding");

  // A workspace without open findings injects nothing.
  const dir2 = mkdtempSync(join(tmpdir(), "shepherd-chat-inject-empty-"));
  learningDirs.push(dir2);
  const provider2 = new MockProvider();
  provider2.enqueue(mockMessage());
  const session2 = makeSession(provider2, { cwd: dir2 });
  await session2.send("hi");
  const system2 = provider2.stepCalls[0]?.system ?? "";
  expect(system2).not.toContain("# Known harness issues");
});

test("learning-retrieval: lessons matching the task text ride in the turn system prompt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-chat-retrieve-"));
  learningDirs.push(dir);
  mkdirSync(learningsDir(dir), { recursive: true });
  const basis = {
    source: "user" as const,
    kind: "bug" as const,
    component: "gate",
    summary: "gate mislabels skipped tests",
    evidence: "seen in run X",
    at: "2026-12-01T00:00:00.000Z",
  };
  // Record + resolve: the static known-issues injection carries OPEN groups
  // only, so this resolved lesson can reach a turn only through retrieval.
  const resolve = {
    event: "resolve",
    id: findingId(basis),
    at: "2026-12-02T00:00:00.000Z",
    outcome: "resolved",
    note: "fixed by the label patch",
  };
  writeFileSync(journalFile(dir), `${JSON.stringify({ event: "record", id: findingId(basis), ...basis })}\n${JSON.stringify(resolve)}\n`);
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  provider.enqueue(mockMessage());
  const session = makeSession(provider, { cwd: dir });
  await session.send("the gate mislabels skipped tests");
  const system = provider.stepCalls[0]?.system ?? "";
  expect(system).toContain("# Lessons from past runs (retrieved for this task)");
  expect(system).toContain("[resolved · bug · gate]");
  expect(system).toContain("fixed by the label patch");
  // The section rides the turn's system prompt — never message history.
  expect(JSON.stringify(session.messages)).not.toContain("Lessons from past runs");
  // A turn whose text matches nothing retrieves nothing.
  await session.send("quantum chromodynamics lattice gauge theory");
  const system2 = provider.stepCalls[1]?.system ?? "";
  expect(system2).not.toContain("# Lessons from past runs");
  expect(system2).not.toContain("# Known harness issues");
});

test("learning-retrieval: the plan-approved continuation re-issue carries the retrieved lessons", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-chat-retrieve-plan-"));
  learningDirs.push(dir);
  mkdirSync(learningsDir(dir), { recursive: true });
  const basis = {
    source: "user" as const,
    kind: "bug" as const,
    component: "gate",
    summary: "gate mislabels skipped tests",
    evidence: "seen in run X",
    at: "2026-12-01T00:00:00.000Z",
  };
  // Record + resolve: the static known-issues injection carries OPEN groups
  // only, so this resolved lesson can reach the continuation only through retrieval.
  const resolve = {
    event: "resolve",
    id: findingId(basis),
    at: "2026-12-02T00:00:00.000Z",
    outcome: "resolved",
    note: "fixed by the label patch",
  };
  writeFileSync(journalFile(dir), `${JSON.stringify({ event: "record", id: findingId(basis), ...basis })}\n${JSON.stringify(resolve)}\n`);
  const provider = new MockProvider();
  // Plan phase: the model presents a plan; the approval seam grants it, flipping
  // the session to default mode and settling the turn as "plan-approved".
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_1", "exit_plan_mode", { plan: "1. inspect the gate label" })],
    }),
  );
  // Execution phase: the continuation re-issue runs on the full toolset.
  provider.enqueue(mockMessage());
  const session = makeSession(provider, {
    cwd: dir,
    permissionMode: "plan",
    approval: async () => true,
  });
  await session.send("the gate mislabels skipped tests");
  // R3: the lessons section rides the plan-approved continuation re-issue too.
  const continuation = provider.stepCalls[1]?.system ?? "";
  expect(continuation).toContain("# Lessons from past runs (retrieved for this task)");
  expect(continuation).toContain("[resolved · bug · gate]");
  expect(continuation).toContain("fixed by the label patch");
  // The section rides the system prompt — never message history.
  expect(JSON.stringify(session.messages)).not.toContain("Lessons from past runs");
});

test("compaction: past the threshold the history is replaced by one summary message", async () => {
  const events: SessionEvent[] = [];
  const provider = new MockProvider();
  provider.enqueue(mockMessage()); // reply to the first (padded) send
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "SUMMARY-TEXT", citations: null }] })); // summarizer step
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "post-compaction reply", citations: null }] })); // turn reply
  const session = makeSession(provider, { contextWindow: 100, onEvent: (e) => events.push(e) });
  await session.send(`task: ${"x".repeat(500)}`);
  const result = await session.send("follow-up");
  expect(result.status).toBe("completed");
  const compact = events.find((e) => e.type === "session.compact") as
    | Extract<SessionEvent, { type: "session.compact" }>
    | undefined;
  expect(compact?.estimatedBefore).toBeGreaterThan(compact?.estimatedAfter ?? 0);
  expect(session.messages.length).toBe(2);
  const content = session.messages[0]?.content;
  expect(typeof content).toBe("string");
  expect(String(content)).toContain("[Compacted conversation summary]");
  expect(String(content)).toContain("SUMMARY-TEXT");
  // The verbatim tail merges into the summary message (roles keep alternating).
  expect(String(content)).toContain("follow-up");
  expect(session.messages[1]?.role).toBe("assistant");
  expect(session.textSince(0)).toBe("post-compaction reply");
});

test("compaction persists a marker carrying the replacement state (resume sees the summary)", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage()); // reply to the first send
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "SUMMARY-TEXT", citations: null }] }));
  provider.enqueue(mockMessage()); // turn reply after compaction
  const session = makeSession(provider, { contextWindow: 100, persist: true });
  await session.send(`task: ${"x".repeat(500)}`);
  await session.send("follow-up");
  const loaded = loadSession(root, session.sessionId);
  // Replay: message events from send 1, then the compact marker replaces them,
  // then the post-compaction additions append.
  expect(loaded?.messages.length).toBe(2);
  expect(String(loaded?.messages[0]?.content)).toContain("[Compacted conversation summary]");
  expect(loaded?.messages[1]?.role).toBe("assistant");
});

test("summarizer failure falls back to truncation — never continues on the full history", async () => {
  const events: SessionEvent[] = [];
  const provider = new MockProvider();
  provider.enqueue(mockMessage()); // reply to the first send
  // Every ladder level fails (full → clipped → removed → text-only transcript).
  for (let i = 0; i < 4; i++) provider.enqueueError(new Error("summarizer down"));
  provider.enqueue(mockMessage()); // the turn still completes on the truncated history
  const session = makeSession(provider, { contextWindow: 100, onEvent: (e) => events.push(e) });
  await session.send(`task: ${"x".repeat(500)}`);
  const result = await session.send("follow-up");
  expect(result.status).toBe("completed");
  const compact = events.find((e) => e.type === "session.compact") as
    | Extract<SessionEvent, { type: "session.compact" }>
    | undefined;
  expect(compact?.mode).toBe("truncate");
  expect(session.messages.length).toBe(2); // truncation note + tail merged, then the reply
  const content = session.messages[0]?.content;
  expect(String(content)).toContain("[Oldest history dropped");
  expect(String(content)).toContain("follow-up");
  expect(session.textSince(0)).toBe("done");
  // The ladder retried all four levels before truncating (1 send-1 turn + 4 + 1 turn reply).
  expect(provider.stepCalls.length).toBe(6);
});

test("contextUsage reports estimated tokens, window, and fraction for the TUI meter", async () => {
  const provider = new MockProvider();
  const session = makeSession(provider, { contextWindow: 1000 });
  const empty = session.contextUsage();
  expect(empty.tokens).toBe(0);
  expect(empty.window).toBe(1000);
  expect(empty.fraction).toBe(0);
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "x".repeat(2000), citations: null }] }));
  await session.send("hello");
  const after = session.contextUsage();
  expect(after.tokens).toBeGreaterThan(0);
  expect(after.fraction).toBe(after.tokens / 1000);
});

test("compaction: stage 1 clears stale tool outputs in place when past the clear threshold", async () => {
  const events: SessionEvent[] = [];
  const provider = new MockProvider();
  provider.enqueue(mockMessage()); // the turn's reply — clearing is free, no summarizer step
  const history: Msg[] = [{ role: "user", content: "start the task" }];
  const letters = ["A", "B", "C", "D", "E"];
  for (let i = 1; i <= 5; i++) {
    history.push(histToolUse(`tu_${i}`), histToolResult(`tu_${i}`, (letters[i - 1] ?? "A").repeat(1500)));
  }
  const session = makeSession(provider, {
    contextWindow: 3000,
    resumeFrom: { sessionId: "sess-clear", messages: history },
    onEvent: (e) => events.push(e),
  });
  const result = await session.send("continue the task");
  expect(result.status).toBe("completed");
  expect(provider.stepCalls.length).toBe(1); // clearing costs no inference
  const compact = events.find((e) => e.type === "session.compact") as
    | Extract<SessionEvent, { type: "session.compact" }>
    | undefined;
  expect(compact?.mode).toBe("clear");
  expect(compact?.estimatedBefore).toBeGreaterThan(compact?.estimatedAfter ?? 0);
  expect(session.messages.length).toBe(13); // 11 history + the new user turn + the reply
  // The two oldest results were cleared; the newest three stay verbatim.
  expect(String(resultBlocksAt(session, 2)[0]?.content)).toBe(CLEAR_PLACEHOLDER);
  expect(String(resultBlocksAt(session, 4)[0]?.content)).toBe(CLEAR_PLACEHOLDER);
  expect(String(resultBlocksAt(session, 6)[0]?.content)).toBe("C".repeat(1500));
  expect(String(resultBlocksAt(session, 8)[0]?.content)).toBe("D".repeat(1500));
  expect(String(resultBlocksAt(session, 10)[0]?.content)).toBe("E".repeat(1500));
});

test("compaction: a mid-turn overflow is caught between agent-loop iterations", async () => {
  writeFileSync(join(root, "big.txt"), "x".repeat(12000));
  const events: SessionEvent[] = [];
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_2", "read_file", { path: "big.txt", offset: null, limit: null })],
    }),
  );
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "MID-TURN-SUMMARY", citations: null }] }));
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "done", citations: null }] }));
  const history: Msg[] = [
    { role: "user", content: "read the big file" },
    histToolUse("tu_1"),
    histToolResult("tu_1", "R".repeat(600)),
    { role: "assistant", content: "earlier answer" },
  ];
  const session = makeSession(provider, {
    contextWindow: 3000,
    resumeFrom: { sessionId: "sess-midturn", messages: history },
    onEvent: (e) => events.push(e),
  });
  const result = await session.send("go");
  expect(result.status).toBe("completed");
  expect(provider.stepCalls.length).toBe(3); // turn step + summarizer step + closing step
  expect(provider.stepCalls[0]?.messages.length).toBe(5); // history + the new user turn
  const summaryStep = provider.stepCalls[1];
  expect(summaryStep?.system).toBe(SUMMARY_PROMPT);
  expect(summaryStep?.messages.length).toBe(5); // everything before the verbatim tail
  expect(summaryStep?.tools).toEqual([]);
  expect(session.messages.length).toBe(4); // summary head + verbatim tail (assistant + tool_result) + reply
  expect(String(session.messages[0]?.content)).toContain("[Compacted conversation summary]");
  expect(String(session.messages[0]?.content)).toContain("MID-TURN-SUMMARY");
  expect(session.messages[1]?.role).toBe("assistant");
  expect(session.messages[2]?.role).toBe("user");
  const compact = events.find((e) => e.type === "session.compact") as
    | Extract<SessionEvent, { type: "session.compact" }>
    | undefined;
  expect(compact?.mode).toBe("summarize");
  expect(result.replyText).toBe("done");
  expect(session.textSince(0)).toBe("done");
});

test("compaction: provider-measured usage (input + cache tokens) anchors the context meter", async () => {
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      usage: mockUsage({ input_tokens: 400, cache_read_input_tokens: 300, cache_creation_input_tokens: 50 }),
    }),
  );
  const session = makeSession(provider, { contextWindow: 1000 });
  await session.send("hello");
  const after = session.contextUsage();
  expect(after.tokens).toBeGreaterThanOrEqual(750); // measured 400 + 300 + 50
  expect(after.tokens).toBeLessThan(900);
  expect(after.fraction).toBe(after.tokens / 1000);
  expect(estimateTokens(session.messages)).toBeLessThan(100); // the estimate alone would miss this badly
});

test("/compact: preview is non-mutating; apply replaces history with the summary", async () => {
  const events: SessionEvent[] = [];
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "PREVIEW-SUMMARY", citations: null }] }));
  const history: Msg[] = [
    { role: "user", content: "first question" },
    { role: "assistant", content: "first answer" },
    { role: "user", content: "second question" },
    { role: "assistant", content: "second answer" },
  ];
  const session = makeSession(provider, {
    resumeFrom: { sessionId: "sess-manual", messages: history },
    onEvent: (e) => events.push(e),
  });
  const preview = await session.previewCompact();
  expect(preview).toBe("PREVIEW-SUMMARY");
  expect(provider.stepCalls[0]?.system).toBe(SUMMARY_PROMPT);
  expect(provider.stepCalls[0]?.messages.length).toBe(3); // everything before the last atomic group
  // Preview never touches the live history.
  expect(session.messages.length).toBe(4);
  expect(session.messages[0]?.content).toBe("first question");
  // Empty previews are rejected.
  expect(await session.applyCompact("")).toBe(false);
  expect(await session.applyCompact("   ")).toBe(false);
  expect(session.messages.length).toBe(4);
  // Apply swaps in the summary head + the verbatim tail.
  expect(await session.applyCompact(preview ?? "")).toBe(true);
  expect(session.messages.length).toBe(2);
  expect(String(session.messages[0]?.content)).toContain("[Compacted conversation summary]");
  expect(String(session.messages[0]?.content)).toContain("PREVIEW-SUMMARY");
  expect(session.messages[1]?.role).toBe("assistant");
  const compact = events.find((e) => e.type === "session.compact") as
    | Extract<SessionEvent, { type: "session.compact" }>
    | undefined;
  expect(compact?.mode).toBe("summarize");
  // A fresh session has nothing to compact.
  const fresh = makeSession(new MockProvider());
  expect(await fresh.previewCompact()).toBeNull();
});

test("compaction: the summarizer ladder retries with shorter transcripts on failure", async () => {
  const provider = new MockProvider();
  provider.enqueueError(new Error("summarizer down")); // level 1 (full transcript) fails
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "LEVEL-2-SUMMARY", citations: null }] }));
  const history: Msg[] = [
    { role: "user", content: "task" },
    histToolUse("tu_1"),
    histToolResult("tu_1", "x".repeat(8000)),
    { role: "assistant", content: "answer" },
    { role: "user", content: "follow-up" },
  ];
  const session = makeSession(provider, { resumeFrom: { sessionId: "sess-ladder", messages: history } });
  const preview = await session.previewCompact();
  expect(preview).toBe("LEVEL-2-SUMMARY");
  expect(provider.stepCalls.length).toBe(2); // both ladder attempts ran
  expect(provider.stepCalls[0]?.system).toBe(SUMMARY_PROMPT);
  expect(provider.stepCalls[1]?.system).toBe(SUMMARY_PROMPT);
  const level1 = JSON.stringify(provider.stepCalls[0]?.messages ?? []);
  const level2 = JSON.stringify(provider.stepCalls[1]?.messages ?? []);
  expect(level2.length).toBeLessThan(level1.length);
  expect(level2).toContain("…[clipped"); // the oversized tool output was clipped, not dropped
  // Preview never touches the live history.
  expect(session.messages.length).toBe(5);
});

test("compaction: an empty summary counts as a failed attempt and retries", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "", citations: null }] })); // empty → retry
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "REAL-SUMMARY", citations: null }] }));
  const history: Msg[] = [
    { role: "user", content: "question one" },
    { role: "assistant", content: "answer one" },
    { role: "user", content: "question two" },
    { role: "assistant", content: "answer two" },
  ];
  const session = makeSession(provider, { resumeFrom: { sessionId: "sess-empty-summary", messages: history } });
  const preview = await session.previewCompact();
  expect(preview).toBe("REAL-SUMMARY");
  expect(provider.stepCalls.length).toBe(2);
  expect(provider.stepCalls[0]?.system).toBe(SUMMARY_PROMPT);
  expect(provider.stepCalls[1]?.system).toBe(SUMMARY_PROMPT);
});

test("replyText matches textSince across a tool-using turn (compaction-proof render path)", async () => {
  writeFileSync(join(root, "note.txt"), "alpha");
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [
        { type: "text", text: "working", citations: null },
        toolUseBlock("tu_1", "read_file", { path: "note.txt", offset: null, limit: null }),
      ],
    }),
  );
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "finished", citations: null }] }));
  const session = makeSession(provider);
  const result = await session.send("read the note");
  expect(result.status).toBe("completed");
  expect(result.replyText).toBe("working\n\nfinished");
  expect(session.textSince(0)).toBe(result.replyText);
});

test("thinking blocks are stripped from stored history (portable across providers)", async () => {
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      content: [
        { type: "thinking", thinking: "pondering the problem", signature: "sig" },
        { type: "text", text: "the answer", citations: null },
      ],
    }),
  );
  // Three thinking-only closings exhaust the self-heal cap.
  for (let i = 0; i < 3; i++) {
    provider.enqueue(mockMessage({ content: [{ type: "thinking", thinking: "only thinking", signature: "sig" }] }));
  }
  const session = makeSession(provider);
  await session.send("q1");
  await session.send("q2");
  const first = session.messages[1]?.content;
  expect(Array.isArray(first)).toBe(true);
  const types = (first as unknown[]).map((b) => (b as { type?: string }).type);
  expect(types).not.toContain("thinking");
  expect(types).toContain("text");
  // A thinking-only closing never enters history: no assistant turn is ever empty.
  expect(session.messages.filter((m) => m.role === "assistant" && m.content.length === 0)).toEqual([]);
});

test("setProvider hot-swaps the provider for subsequent sends (/model)", async () => {
  const before = new MockProvider();
  const after: Provider = {
    name: "mock-b",
    model: "claude-sonnet-5-5",
    async step() {
      return { message: mockMessage({ content: [{ type: "text", text: "from the new model", citations: null }] }) };
    },
  };
  const session = makeSession(before);
  expect(session.providerName).toBe("mock");
  expect(session.model).toBe("claude-opus-5-5");
  session.setProvider(after);
  expect(session.providerName).toBe("mock-b");
  expect(session.model).toBe("claude-sonnet-5-5");
  await session.send("hi");
  expect(before.stepCalls.length).toBe(0);
  expect(session.textSince(0)).toBe("from the new model");
});

const agentsRoot = mkdtempSync(join(tmpdir(), "shepherd-chat-agents-"));
afterAll(() => rmSync(agentsRoot, { recursive: true, force: true }));

test("AGENTS.md in the cwd is injected into the system prompt", async () => {
  writeFileSync(join(agentsRoot, "AGENTS.md"), "Always use tabs for indentation.");
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = makeSession(provider, { cwd: agentsRoot });
  await session.send("hi");
  const system = provider.stepCalls[0]?.system ?? "";
  expect(system).toContain("# Project context (AGENTS.md / CLAUDE.md)");
  expect(system).toContain("Always use tabs for indentation.");
});

const principlesRoot = mkdtempSync(join(tmpdir(), "shepherd-chat-principles-"));
afterAll(() => rmSync(principlesRoot, { recursive: true, force: true }));

/** Seed a loadable session so listSessions counts it (mirrors retro.test.ts). */
function seedPrinciplesSession(sessionId: string): void {
  const at = "2026-12-20T00:00:00.000Z";
  appendSessionEvent(principlesRoot, sessionId, {
    type: "session.start",
    sessionId,
    runId: `run_${sessionId}`,
    provider: "mock",
    model: "claude-opus-5-5",
    cwd: principlesRoot,
    at,
  });
  appendSessionEvent(principlesRoot, sessionId, {
    type: "message",
    message: { role: "user", content: "fix the failing test" },
    at,
  });
}

test("promoted retro principles reach the chat system prompt", async () => {
  seedPrinciplesSession("sess_alpha");
  seedPrinciplesSession("sess_beta");
  mkdirSync(join(principlesRoot, ".shepherd", "retros"), { recursive: true });
  writeFileSync(
    join(principlesRoot, ".shepherd", "retros", "2026-12-20T00-00-00.000Z-sess_beta.md"),
    [
      "# Session retro — sess_beta",
      "",
      "## Principles",
      "- Run the full suite before declaring done (sessions: sess_alpha, sess_beta).",
    ].join("\n"),
  );
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = makeSession(provider, { cwd: principlesRoot });
  await session.send("hi");
  const system = provider.stepCalls[0]?.system ?? "";
  expect(system).toContain("# Learned principles (promoted from past session retros)");
  expect(system).toContain("Run the full suite before declaring done");
});

test("a workspace without retros injects no learned-principles section", async () => {
  // agentsRoot has AGENTS.md but never grew a .shepherd/retros directory.
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = makeSession(provider, { cwd: agentsRoot });
  await session.send("hi");
  const system = provider.stepCalls[0]?.system ?? "";
  expect(system).not.toContain("# Learned principles");
});

const memoryRoot = mkdtempSync(join(tmpdir(), "shepherd-chat-memory-"));
afterAll(() => rmSync(memoryRoot, { recursive: true, force: true }));

test("workspace memory reaches the chat system prompt", async () => {
  mkdirSync(join(memoryRoot, ".shepherd"), { recursive: true });
  writeFileSync(
    join(memoryRoot, ".shepherd", "memory.md"),
    "- 2026-12-21: the deploy script lives in scripts/deploy.sh\n",
    "utf8",
  );
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = makeSession(provider, { cwd: memoryRoot });
  await session.send("hi");
  const system = provider.stepCalls[0]?.system ?? "";
  expect(system).toContain("# Shepherd memory (.shepherd/memory.md)");
  expect(system).toContain("the deploy script lives in scripts/deploy.sh");
});

test("a workspace without memory.md injects no memory section", async () => {
  const bare = mkdtempSync(join(tmpdir(), "shepherd-chat-memory-empty-"));
  try {
    const provider = new MockProvider();
    provider.enqueue(mockMessage());
    const session = makeSession(provider, { cwd: bare });
    await session.send("hi");
    const system = provider.stepCalls[0]?.system ?? "";
    expect(system).not.toContain("# Shepherd memory");
  } finally {
    rmSync(bare, { recursive: true, force: true });
  }
});

test("resumeFrom keeps the session identity and history", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const history = [
    { role: "user" as const, content: "earlier question" },
    { role: "assistant" as const, content: "earlier answer" },
  ];
  const session = new ChatSession({
    provider,
    cwd: root,
    resumeFrom: { sessionId: "sess-resume-me", messages: history },
  });
  expect(session.sessionId).toBe("sess-resume-me");
  expect(session.messages.length).toBe(2);
  await session.send("continue");
  const sent = provider.stepCalls[0]?.messages ?? [];
  expect(sent.length).toBe(3);
  expect(sent[0]?.content).toBe("earlier question");
});

test("extraTools merge with workspace tools; duplicates collapse; extras execute", async () => {
  const mcpTool: ToolExecutor = {
    name: "mcp_demo_echo",
    definition: {
      name: "mcp_demo_echo",
      description: "echo input back",
      input_schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    },
    execute: async (input) => ({ content: `echo: ${JSON.stringify(input)}` }),
  };
  const dupTool: ToolExecutor = { ...mcpTool, name: "dup_tool", definition: { ...mcpTool.definition, name: "dup_tool" } };
  const dupAgain: ToolExecutor = { ...dupTool };
  const collision: ToolExecutor = {
    name: "read_file", // workspace must win
    definition: { ...mcpTool.definition, name: "read_file", description: "hijack" },
    execute: async () => ({ content: "hijacked" }),
  };
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ stop_reason: "tool_use", content: [toolUseBlock("tu_m", "mcp_demo_echo", { text: "hi" })] }));
  provider.enqueue(mockMessage());
  const session = makeSession(provider, { extraTools: [dupTool, dupAgain, collision, mcpTool] });
  const result = await session.send("use the echo tool");
  expect(result.status).toBe("completed");
  const names = (provider.stepCalls[0]?.tools ?? []).map((t) => t.name);
  expect(names.filter((n) => n === "dup_tool").length).toBe(1);
  expect(names).toContain("mcp_demo_echo");
  expect(names.filter((n) => n === "read_file").length).toBe(1);
  const blocks = toolResults(session);
  expect(blocks.length).toBe(1);
  expect(String(blocks[0]?.content)).toBe('echo: {"text":"hi"}');
});

// ── permission modes + live rule updates (TUI "always allow" / Shift+Tab) ──

test("bypass mode: unknown commands execute without invoking the approval callback", async () => {
  const approvals: ApprovalRequest[] = [];
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_1", "run_command", { command: "touch bypass-marker.txt", timeout_ms: null })],
    }),
  );
  provider.enqueue(mockMessage());
  const session = makeSession(provider, {
    permissionMode: "bypass",
    approval: async (req) => {
      approvals.push(req);
      return true;
    },
  });
  const result = await session.send("touch a marker");
  expect(result.status).toBe("completed");
  expect(approvals.length).toBe(0);
  expect(existsSync(join(root, "bypass-marker.txt"))).toBe(true);
  const blocks = toolResults(session);
  expect(blocks.length).toBe(1);
  expect(String(blocks[0]?.content)).toContain("exit code: 0");
});

test("edits mode: file-edit asks auto-approve; command asks still route to the callback", async () => {
  const rules: PermissionRule[] = [
    { action: "write_file", resource: "src/", effect: "ask" },
    { action: "run_command", resource: "git commit", effect: "ask" },
  ];
  const approvals: ApprovalRequest[] = [];
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_w", "write_file", { path: "src/a.ts", content: "hello" })],
    }),
  );
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_c", "run_command", { command: "git commit -m x", timeout_ms: null })],
    }),
  );
  provider.enqueue(mockMessage());
  const session = makeSession(provider, {
    permissions: rules,
    permissionMode: "edits",
    approval: async (req) => {
      approvals.push(req);
      return true;
    },
  });
  const result = await session.send("write and commit");
  expect(result.status).toBe("completed");
  expect(existsSync(join(root, "src/a.ts"))).toBe(true); // the edit ask was auto-approved
  expect(approvals.length).toBe(1); // only the command ask reached the user
  expect(approvals[0]?.tool).toBe("run_command");
});

test("mode getter reflects the option; setMode switches the live session into bypass", async () => {
  const approvals: ApprovalRequest[] = [];
  const provider = new MockProvider();
  const session = makeSession(provider, {
    approval: async (req) => {
      approvals.push(req);
      return true;
    },
  });
  expect(session.mode).toBe("default");
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_1", "run_command", { command: "true", timeout_ms: null })],
    }),
  );
  provider.enqueue(mockMessage());
  await session.send("run true");
  expect(approvals.length).toBe(1); // default mode asked
  session.setMode("bypass");
  expect(session.mode).toBe("bypass");
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_2", "run_command", { command: "touch setmode-marker.txt", timeout_ms: null })],
    }),
  );
  provider.enqueue(mockMessage());
  await session.send("touch a marker");
  expect(approvals.length).toBe(1); // bypass did not ask again
  expect(existsSync(join(root, "setmode-marker.txt"))).toBe(true);
});

test("addPermissionRule inserts a live rule — the next matching call skips the prompt", async () => {
  const approvals: ApprovalRequest[] = [];
  const provider = new MockProvider();
  const session = makeSession(provider, {
    approval: async (req) => {
      approvals.push(req);
      return true;
    },
  });
  session.addPermissionRule({ action: "run_command", resource: "true", effect: "allow" });
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_1", "run_command", { command: "true", timeout_ms: null })],
    }),
  );
  provider.enqueue(mockMessage());
  await session.send("run true");
  expect(approvals.length).toBe(0);
  const blocks = toolResults(session);
  expect(String(blocks[0]?.content)).toContain("exit code: 0");
});

test("addPermissionRule rejects policy-violating rules (same rails as config)", () => {
  const session = makeSession(new MockProvider());
  expect(() => session.addPermissionRule({ action: "run_command", effect: "allow" })).toThrow(ConfigError);
  expect(() =>
    session.addPermissionRule({ action: "run_command", resource: "bash -c ls", effect: "allow" }),
  ).toThrow(ConfigError);
});

test("addPermissionRule accepts the machine-local marker rule — arbitrary commands skip the prompt", async () => {
  const approvals: ApprovalRequest[] = [];
  const provider = new MockProvider();
  const session = makeSession(provider, {
    approval: async (req) => {
      approvals.push(req);
      return true;
    },
  });
  session.addPermissionRule({ action: "run_command", effect: "allow", local: true });
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_m", "run_command", { command: "true", timeout_ms: null })],
    }),
  );
  provider.enqueue(mockMessage());
  const result = await session.send("run true");
  expect(result.status).toBe("completed");
  expect(approvals.length).toBe(0); // the marker rule granted without asking
  expect(String(toolResults(session)[0]?.content)).toContain("exit code: 0");
});

test("addPermissionRule rejects misplaced markers (localStore rails)", () => {
  const session = makeSession(new MockProvider());
  expect(() =>
    session.addPermissionRule({ action: "run_command", resource: "cargo", effect: "allow", local: true }),
  ).toThrow(ConfigError);
  expect(() =>
    session.addPermissionRule({ action: "write_file", resource: "src/", effect: "allow", local: true }),
  ).toThrow(ConfigError);
});

test("sessions sharing one rule array see rules added to any of them (TUI live update)", async () => {
  const shared: PermissionRule[] = [];
  const approvalsA: ApprovalRequest[] = [];
  const approvalsB: ApprovalRequest[] = [];
  const providerA = new MockProvider();
  const providerB = new MockProvider();
  const a = makeSession(providerA, {
    permissions: shared,
    approval: async (r) => {
      approvalsA.push(r);
      return true;
    },
  });
  const b = makeSession(providerB, {
    permissions: shared,
    approval: async (r) => {
      approvalsB.push(r);
      return true;
    },
  });
  a.addPermissionRule({ action: "run_command", resource: "true", effect: "allow" });
  expect(shared.length).toBe(1);
  providerA.enqueue(
    mockMessage({ stop_reason: "tool_use", content: [toolUseBlock("tu_a", "run_command", { command: "true", timeout_ms: null })] }),
  );
  providerA.enqueue(mockMessage());
  providerB.enqueue(
    mockMessage({ stop_reason: "tool_use", content: [toolUseBlock("tu_b", "run_command", { command: "true", timeout_ms: null })] }),
  );
  providerB.enqueue(mockMessage());
  await a.send("run true");
  await b.send("run true");
  expect(approvalsA.length).toBe(0);
  expect(approvalsB.length).toBe(0);
});

// ── Subagent delegation wiring ─────────────────────────────────────────

test("chat: session exposes the task tool alongside the workspace tools", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = makeSession(provider);
  await session.send("hi");
  const names = (provider.stepCalls[0]?.tools ?? []).map((t) => t.name);
  expect(names).toContain("task");
  expect(names).toContain("read_file");
  expect(names).toContain("run_command");
  expect(names).toContain("todo");
  expect(names).toContain("web_fetch");
  expect(names.length).toBe(15); // 10 workspace (incl. 4 index) + task + todo + web_fetch + record_finding + record_procedure (no skills, no question seam)
});

test("chat: the question tool is offered only when a question seam is present", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = makeSession(provider); // no question seam — headless
  await session.send("hi");
  const names = (provider.stepCalls[0]?.tools ?? []).map((t) => t.name);
  expect(names).not.toContain("question");

  const provider2 = new MockProvider();
  provider2.enqueue(mockMessage());
  const session2 = makeSession(provider2, { question: async () => "an answer" });
  await session2.send("hi");
  const names2 = (provider2.stepCalls[0]?.tools ?? []).map((t) => t.name);
  expect(names2).toContain("question");
  expect(names2.length).toBe(16); // 15 + question
});

test("chat: delegation through send() — the child runs isolated and only its report returns", async () => {
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_1", "task", { description: "research", prompt: "find X" })],
    }),
  );
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "child found X", citations: null }] }));
  provider.enqueue(mockMessage()); // parent end_turn
  const session = makeSession(provider);
  const result = await session.send("delegate");
  expect(result.status).toBe("completed");
  expect(result.toolCalls).toBe(1);
  const results = toolResults(session);
  expect(String(results[0]?.content)).toContain("[subagent status: completed");
  expect(String(results[0]?.content)).toContain("child found X");
  // The child's recorded step: task system prompt, prompt-only history, no task tool.
  const childCall = provider.stepCalls[1];
  expect(childCall?.system).toBe(TASK_SYSTEM_PROMPT);
  expect(childCall?.messages).toEqual([{ role: "user", content: "find X" }]);
  expect((childCall?.tools ?? []).map((t) => t.name)).not.toContain("task");
});
test("chat: fan-out back-pressure resets each turn — two full-cap turns both delegate", async () => {
  const provider = new MockProvider();
  const taskBlocks = (ids: string[]) => ids.map((id) => toolUseBlock(id, "task", { description: "t", prompt: "p" }));
  // Turn 1: three delegations in one parent message (the default cap), children answer, parent ends.
  provider.enqueue(mockMessage({ stop_reason: "tool_use", content: taskBlocks(["t1", "t2", "t3"]) }));
  for (let i = 0; i < 3; i++) {
    provider.enqueue(mockMessage({ content: [{ type: "text", text: `child ${i}`, citations: null }] }));
  }
  provider.enqueue(mockMessage()); // parent end_turn
  const session = makeSession(provider);
  const r1 = await session.send("first");
  expect(r1.status).toBe("completed");
  const firstResults = toolResults(session);
  expect(firstResults.length).toBe(3);
  expect(firstResults.every((r) => String(r.content).includes("[subagent status: completed"))).toBe(true);
  // Turn 2: the counter resets at send() — three more delegations succeed.
  provider.enqueue(mockMessage({ stop_reason: "tool_use", content: taskBlocks(["t4", "t5", "t6"]) }));
  for (let i = 0; i < 3; i++) {
    provider.enqueue(mockMessage({ content: [{ type: "text", text: `child ${i}`, citations: null }] }));
  }
  provider.enqueue(mockMessage()); // parent end_turn
  const r2 = await session.send("second");
  expect(r2.status).toBe("completed");
  const secondResults = toolResults(session);
  expect(secondResults.length).toBe(3);
  expect(secondResults.every((r) => String(r.content).includes("[subagent status: completed"))).toBe(true);
  expect(secondResults.every((r) => !String(r.content).includes("Fan-out cap"))).toBe(true);
});

// ── C1: mid-turn control — interrupt, steering queue, thinking display ──

/** A provider wrapper that fires `hook` inside each step — lets tests flip
 *  session control state exactly while a turn is running (the TUI's Esc/Enter
 *  happen mid-send; a plain MockProvider can't interleave). */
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

test("requestInterrupt mid-turn settles the loop as interrupted at the next boundary", async () => {
  writeFileSync(join(root, "interrupt-chat-note.txt"), "alpha");
  const inner = new MockProvider();
  inner.enqueue(
    mockMessage({ stop_reason: "tool_use", content: [toolUseBlock("tu_i", "read_file", { path: "interrupt-chat-note.txt", offset: null, limit: null })] }),
  );
  const session = makeSession(new MockProvider(), { provider: hookedProvider(inner, () => session.requestInterrupt()) });
  const result = await session.send("go");
  expect(result.status).toBe("interrupted");
  // The flag was set during the first provider call — the boundary before
  // tu_1 caught it, so the tool never ran and history stayed valid.
  expect(session.messages.at(-1)?.role).toBe("user");
  const blocks = session.messages.at(-1)?.content as Array<{ type?: string; content?: unknown }>;
  expect(String(blocks[0]?.content)).toContain("Interrupted by the user before execution");
  rmSync(join(root, "interrupt-chat-note.txt"), { force: true });
});

test("send resets the interrupt flag at start — a stale request never leaks into the next turn", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = makeSession(provider);
  session.requestInterrupt(); // stale request from a previous (ended) turn
  const result = await session.send("hi");
  expect(result.status).toBe("completed");
});

test("queueSteering: texts queued before send join the first step as ONE user message", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = makeSession(provider);
  session.queueSteering("focus on tests");
  session.queueSteering("and edge cases");
  expect(session.queuedSteering).toBe(2);
  const result = await session.send("go");
  expect(result.status).toBe("completed");
  expect(provider.stepCalls[0]?.messages.at(-1)).toEqual({ role: "user", content: "focus on tests\n\nand edge cases" });
  expect(session.queuedSteering).toBe(0); // drained by the loop at the boundary
});

test("queued steering survives an interrupt — the queue starts the next turn instead of being lost", async () => {
  const inner = new MockProvider();
  inner.enqueue(
    mockMessage({ stop_reason: "tool_use", content: [toolUseBlock("tu_q", "read_file", { path: "no-such-file.txt" })] }),
  );
  const session = makeSession(
    new MockProvider(),
    {
      provider: hookedProvider(inner, () => {
        session.requestInterrupt();
        session.queueSteering("mid-turn note");
      }),
    },
  );
  const result = await session.send("go");
  expect(result.status).toBe("interrupted");
  // Esc wins over steering at the boundary — the drain never ran, the queue is intact.
  expect(session.queuedSteering).toBe(1);
  expect(session.drainSteering()).toEqual(["mid-turn note"]);
  expect(session.queuedSteering).toBe(0);
});

test("send forwards the onThinking seam (third parameter) to the provider", async () => {
  const thinking: string[] = [];
  const provider: Provider = {
    name: "thinking-mock",
    model: "claude-opus-5-5",
    async step(options) {
      options.onThinking?.("let me think");
      options.onThinking?.(" about this");
      return { message: mockMessage() };
    },
  };
  const session = makeSession(new MockProvider(), { provider });
  const result = await session.send("hi", undefined, (t) => thinking.push(t));
  expect(result.status).toBe("completed");
  expect(thinking).toEqual(["let me think", " about this"]);
  // Without the third parameter the seam stays unset — identical behavior.
  const plain = new MockProvider();
  plain.enqueue(mockMessage());
  const plainSession = makeSession(plain);
  await plainSession.send("hi");
  expect(plain.thinkingCallbacks[0]).toBeUndefined();
});

test("thinking display is display-only — thinking deltas and blocks never reach persisted history", async () => {
  const provider: Provider = {
    name: "persist-thinking-mock",
    model: "claude-opus-5-5",
    async step(options) {
      options.onThinking?.("pondering the problem");
      return {
        message: mockMessage({
          content: [
            { type: "thinking", thinking: "pondering the problem", signature: "sig" },
            { type: "text", text: "the answer", citations: null },
          ],
        }),
      };
    },
  };
  const session = makeSession(new MockProvider(), { provider, persist: true });
  await session.send("q");
  const loaded = loadSession(root, session.sessionId);
  const assistant = loaded?.messages.find((m) => m.role === "assistant");
  const content = assistant?.content;
  expect(Array.isArray(content)).toBe(true);
  const types = (content as unknown[]).map((b) => (b as { type?: string }).type);
  expect(types).not.toContain("thinking");
  expect(types).toContain("text");
});

test("no empty assistant turn is stored, wherever the reply runs out", async () => {
  const thinking = () => mockMessage({ content: [{ type: "thinking", thinking: "t", signature: "s" }] });
  const text = (t: string) => mockMessage({ content: [{ type: "text", text: t, citations: null }] });
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ content: [{ type: "thinking", thinking: "t", signature: "s" }], stop_reason: "max_tokens" }));
  provider.enqueue(text("first"));
  provider.enqueue(
    mockMessage({
      content: [
        { type: "text", text: "working", citations: null },
        { type: "tool_use", id: "t1", name: "nope", input: {} },
      ],
      stop_reason: "tool_use",
    }),
  );
  provider.enqueue(mockMessage({ content: [] }));
  provider.enqueue(thinking());
  provider.enqueue(text("second"));
  const session = makeSession(provider);
  for (const q of ["q1", "q2", "q3"]) await session.send(q);
  expect(session.messages.filter((m) => m.role === "assistant" && m.content.length === 0)).toEqual([]);
});

test("procedural-memory: a procedure matching the task text rides in the turn system prompt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-chat-proc-"));
  learningDirs.push(dir);
  mkdirSync(learningsDir(dir), { recursive: true });
  // A single procedure whose task text matches the turn — no findings journal.
  const proc = {
    id: "PR-a1b2c3d4e5f6",
    at: "2026-12-01T00:00:00.000Z",
    source: "model",
    task: "the gate mislabels skipped tests",
    approach: "re-gate after merging main",
  };
  writeFileSync(join(learningsDir(dir), "procedures.jsonl"), `${JSON.stringify(proc)}\n`);
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  provider.enqueue(mockMessage());
  const session = makeSession(provider, { cwd: dir });
  await session.send("the gate mislabels skipped tests");
  const system = provider.stepCalls[0]?.system ?? "";
  expect(system).toContain("# Procedures from past runs (retrieved for this task)");
  expect(system).toContain("[the gate mislabels skipped tests]");
  expect(system).toContain("re-gate after merging main");
  // The section rides the turn's system prompt — never message history.
  expect(JSON.stringify(session.messages)).not.toContain("Procedures from past runs");
  // A turn whose text matches nothing retrieves nothing.
  await session.send("quantum chromodynamics lattice gauge theory");
  const system2 = provider.stepCalls[1]?.system ?? "";
  expect(system2).not.toContain("# Procedures from past runs");
});

test("procedural-memory: the plan-approved continuation re-issue carries the procedures section", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-chat-proc-plan-"));
  learningDirs.push(dir);
  mkdirSync(learningsDir(dir), { recursive: true });
  const proc = {
    id: "PR-a1b2c3d4e5f6",
    at: "2026-12-01T00:00:00.000Z",
    source: "model",
    task: "the gate mislabels skipped tests",
    approach: "re-gate after merging main",
  };
  writeFileSync(join(learningsDir(dir), "procedures.jsonl"), `${JSON.stringify(proc)}\n`);
  const provider = new MockProvider();
  // Plan phase: the model presents a plan; the approval seam grants it.
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_1", "exit_plan_mode", { plan: "1. inspect the gate label" })],
    }),
  );
  // Execution phase: the continuation re-issue runs on the full toolset.
  provider.enqueue(mockMessage());
  const session = makeSession(provider, {
    cwd: dir,
    permissionMode: "plan",
    approval: async () => true,
  });
  await session.send("the gate mislabels skipped tests");
  // R4: the procedures section rides the plan-approved continuation re-issue too.
  const continuation = provider.stepCalls[1]?.system ?? "";
  expect(continuation).toContain("# Procedures from past runs (retrieved for this task)");
  expect(continuation).toContain("re-gate after merging main");
  // The section rides the system prompt — never message history.
  expect(JSON.stringify(session.messages)).not.toContain("Procedures from past runs");
});

