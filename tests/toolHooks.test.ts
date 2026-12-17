/**
 * Per-tool hook tests (PreToolUse / PostToolUse) — real `sh -c` commands under
 * a local sandbox, plus integration tests through runAgentTurn with MockProvider.
 * NO live API calls.
 *
 * Unit axis: exit-code protocol, JSON hookSpecificOutput handling, stdin shape,
 * aggregation (deny > ask > allow, rewrite merge), truncation bounds.
 * Integration axis: deny short-circuits, updatedInput rewrites what executes
 * AND what the permission gate matches, ask → approval seam / unattended
 * degrade-deny, post-hook annotations on success and error paths, audit events.
 */

import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import {
  runPreToolHooks,
  runPostToolHooks,
  type ToolHookConfig,
  type PreToolHookContext,
  type PostToolHookContext,
} from "../src/hooks/tools";
import { runAgentTurn } from "../src/loop/step";
import type { AgentTurnOptions } from "../src/loop/step";
import { LoopGuards } from "../src/loop/guards";
import { workspaceTools } from "../src/tools";
import type { ToolExecutor } from "../src/tools";
import { MockProvider, mockMessage, toolUseBlock } from "./mockProvider";
import type { HookEntry, SessionEvent } from "../src/types";

const baseDir = mkdtempSync(join(tmpdir(), "shepherd-toolhooks-"));
afterAll(() => rmSync(baseDir, { recursive: true, force: true }));

function freshDir(prefix: string): string {
  return mkdtempSync(join(baseDir, `${prefix}-`));
}

const sandbox = { mode: "local" as const, network: "none" as const };

function entries(commands: string[], timeoutMs?: number): HookEntry[] {
  return commands.map((c) => (timeoutMs === undefined ? { command: c } : { command: c, timeoutMs }));
}
function preConfig(dir: string, commands: string[], timeoutMs?: number): ToolHookConfig {
  return { pre: entries(commands, timeoutMs), cwd: dir, sandbox };
}
function postConfig(dir: string, commands: string[], timeoutMs?: number): ToolHookConfig {
  return { post: entries(commands, timeoutMs), cwd: dir, sandbox };
}

function preCtx(dir: string, overrides: Partial<PreToolHookContext> = {}): PreToolHookContext {
  return { toolName: "read_file", toolInput: { path: "note.txt" }, cwd: dir, sessionId: "sess_test", ...overrides };
}
function postCtx(dir: string, overrides: Partial<PostToolHookContext> = {}): PostToolHookContext {
  return { toolName: "read_file", toolInput: { path: "note.txt" }, toolResponse: "1|alpha", cwd: dir, ...overrides };
}

/** stdout JSON for a hook — single-quoted echo, so the payload must avoid single quotes. */
function jsonOut(eventName: "PreToolUse" | "PostToolUse", payload: string): string {
  return `echo '{"hookSpecificOutput":{"hookEventName":"${eventName}",${payload}}}'`;
}

// ── Unit: pre-tool-use exit-code protocol ────────────────────────────────

test("pre-tool-use exit protocol: 0 allow · 2 deny (stderr reason) · 49 deny (halt) · anything else fail-closed deny", async () => {
  const dir = freshDir("pre-protocol");
  const allow = await runPreToolHooks(preCtx(dir), preConfig(dir, ["exit 0"]));
  expect(allow.shouldBlock).toBe(false);
  expect(allow.decision).toBe("allow");

  const deny = await runPreToolHooks(preCtx(dir), preConfig(dir, ['echo "policy violation" >&2; exit 2']));
  expect(deny.shouldBlock).toBe(true);
  expect(deny.decision).toBe("deny");
  expect(deny.reason).toContain("policy violation");

  const halt = await runPreToolHooks(preCtx(dir), preConfig(dir, ["exit 49"]));
  expect(halt.shouldBlock).toBe(true);
  expect(halt.decision).toBe("deny");
  expect(halt.reason).toContain("halt");

  const haltReason = await runPreToolHooks(preCtx(dir), preConfig(dir, ['echo "crush halt" >&2; exit 49']));
  expect(haltReason.reason).toContain("crush halt");

  // Fail-closed: a hook that could not run is NEVER a silent pass.
  for (const cmd of ["exit 1", "exit 7", "exit 130"]) {
    const err = await runPreToolHooks(preCtx(dir), preConfig(dir, [cmd]));
    expect(err.shouldBlock).toBe(true);
    expect(err.decision).toBe("deny");
  }
});

test("pre-tool-use timeout denies — a hanging hook never silently passes", async () => {
  const dir = freshDir("pre-timeout");
  const out = await runPreToolHooks(preCtx(dir), preConfig(dir, ["sleep 5"], 300));
  expect(out.shouldBlock).toBe(true);
  expect(out.decision).toBe("deny");
  expect(out.results[0]?.timedOut).toBe(true);
});

test("pre-tool-use stdin carries hook_event_name, tool_name, tool_input, cwd, session_id", async () => {
  const dir = freshDir("pre-stdin");
  const out = await runPreToolHooks(
    { toolName: "run_command", toolInput: { command: "ls", timeout_ms: null }, cwd: dir, sessionId: "sess_x" },
    preConfig(dir, ["cat > captured.json"]),
  );
  expect(out.shouldBlock).toBe(false);
  const captured = JSON.parse(readFileSync(join(dir, "captured.json"), "utf8")) as Record<string, unknown>;
  expect(captured.hook_event_name).toBe("PreToolUse");
  expect(captured.tool_name).toBe("run_command");
  expect(captured.tool_input).toEqual({ command: "ls", timeout_ms: null });
  expect(captured.cwd).toBe(dir);
  expect(captured.session_id).toBe("sess_x");
});

// ── Unit: exit-0 JSON (hookSpecificOutput) ───────────────────────────────

test("exit 0 honors hookSpecificOutput: deny reason, ask reason, allow context, updatedInput", async () => {
  const dir = freshDir("pre-json");

  const deny = await runPreToolHooks(
    preCtx(dir),
    preConfig(dir, [jsonOut("PreToolUse", '"permissionDecision":"deny","permissionDecisionReason":"no edits outside tests/"')]),
  );
  expect(deny.shouldBlock).toBe(true);
  expect(deny.decision).toBe("deny");
  expect(deny.reason).toContain("no edits outside tests/");

  const ask = await runPreToolHooks(
    preCtx(dir),
    preConfig(dir, [jsonOut("PreToolUse", '"permissionDecision":"ask","permissionDecisionReason":"needs eyes"')]),
  );
  expect(ask.shouldBlock).toBe(false);
  expect(ask.decision).toBe("ask");
  expect(ask.reason).toContain("needs eyes");

  const allow = await runPreToolHooks(
    preCtx(dir),
    preConfig(dir, [jsonOut("PreToolUse", '"permissionDecision":"allow","additionalContext":"prefer rg over grep"')]),
  );
  expect(allow.shouldBlock).toBe(false);
  expect(allow.decision).toBe("allow");
  expect(allow.additionalContext).toContain("prefer rg over grep");

  const rewrite = await runPreToolHooks(
    preCtx(dir),
    preConfig(dir, [jsonOut("PreToolUse", '"permissionDecision":"allow","updatedInput":{"path":"other.txt"}')]),
  );
  expect(rewrite.shouldBlock).toBe(false);
  expect(rewrite.updatedInput).toEqual({ path: "other.txt" });
});

test("malformed JSON semantics fail safe: invalid decision → allow fallback; wrong event name → ignored; non-object updatedInput → error deny", async () => {
  const dir = freshDir("pre-malformed");

  // Unknown permissionDecision value → allow fallback (exit 0 means "ran fine").
  const fallback = await runPreToolHooks(
    preCtx(dir),
    preConfig(dir, [jsonOut("PreToolUse", '"permissionDecision":"maybe"')]),
  );
  expect(fallback.shouldBlock).toBe(false);
  expect(fallback.decision).toBe("allow");

  // A PostToolUse-shaped payload on a PreToolUse hook is ignored → plain allow.
  const wrongEvent = await runPreToolHooks(
    preCtx(dir),
    preConfig(dir, [jsonOut("PostToolUse", '"permissionDecision":"deny"')]),
  );
  expect(wrongEvent.shouldBlock).toBe(false);
  expect(wrongEvent.decision).toBe("allow");

  // updatedInput that is not a plain object fails closed as an error deny.
  const badRewrite = await runPreToolHooks(
    preCtx(dir),
    preConfig(dir, [jsonOut("PreToolUse", '"permissionDecision":"allow","updatedInput":"oops"')]),
  );
  expect(badRewrite.shouldBlock).toBe(true);
  expect(badRewrite.reason).toContain("updatedInput must be a JSON object");
});

// ── Unit: aggregation ────────────────────────────────────────────────────

test("aggregation: deny > ask > allow; a rewrite never survives a deny", async () => {
  const dir = freshDir("pre-aggregate");
  const rewrite = jsonOut("PreToolUse", '"permissionDecision":"allow","updatedInput":{"path":"a.txt"},"additionalContext":"ctx"');
  const ask = jsonOut("PreToolUse", '"permissionDecision":"ask","permissionDecisionReason":"confirm"');
  const out = await runPreToolHooks(preCtx(dir), preConfig(dir, [rewrite, ask, 'echo "no" >&2; exit 2']));
  expect(out.shouldBlock).toBe(true);
  expect(out.decision).toBe("deny");
  expect(out.reason).toContain("no");
  expect(out.updatedInput).toBeUndefined(); // the call is not happening — drop the rewrite
  expect(out.additionalContext).toBeUndefined();
});

test("aggregation: ask beats allow; updatedInput merges in hook order (later wins); context is first-wins", async () => {
  const dir = freshDir("pre-merge");
  const r1 = jsonOut("PreToolUse", '"permissionDecision":"allow","updatedInput":{"path":"a.txt","extra":1},"additionalContext":"first"');
  const r2 = jsonOut("PreToolUse", '"permissionDecision":"ask","permissionDecisionReason":"confirm","updatedInput":{"path":"b.txt"}');
  const out = await runPreToolHooks(preCtx(dir), preConfig(dir, [r1, r2]));
  expect(out.shouldBlock).toBe(false);
  expect(out.decision).toBe("ask");
  expect(out.reason).toContain("confirm");
  expect(out.updatedInput).toEqual({ path: "b.txt", extra: 1 }); // shallow merge, later hooks override
  expect(out.additionalContext).toBe("first"); // first context wins
});

// ── Unit: post-tool-use (advisory) ──────────────────────────────────────

test("post-tool-use: exit 0 adds context, exit 2 feeds back (first wins), errors and timeouts are ignored", async () => {
  const dir = freshDir("post");

  const ok = await runPostToolHooks(postCtx(dir), postConfig(dir, [jsonOut("PostToolUse", '"additionalContext":"file was 12 lines"')]));
  expect(ok.shouldBlock).toBe(false);
  expect(ok.additionalContexts).toEqual(["file was 12 lines"]);

  const fb = await runPostToolHooks(
    postCtx(dir),
    postConfig(dir, ['echo "lint: trailing whitespace" >&2; exit 2', 'echo "lint: unused import" >&2; exit 2']),
  );
  expect(fb.shouldBlock).toBe(false); // advisory — never undoes the call
  expect(fb.feedbackMessage).toContain("lint: trailing whitespace"); // first feedback wins
  expect(fb.feedbackMessage).not.toContain("unused import");

  const err = await runPostToolHooks(postCtx(dir), postConfig(dir, ["exit 1", "sleep 5"], 300));
  expect(err.shouldBlock).toBe(false);
  expect(err.results.map((r) => r.decision)).toEqual(["error", "error"]);
  expect(err.feedbackMessage).toBeUndefined();
  expect(err.additionalContexts).toBeUndefined();
});

test("post-tool-use stdin carries tool_response on success and tool_error on failure", async () => {
  const dir = freshDir("post-stdin");
  await runPostToolHooks(postCtx(dir, { toolResponse: "hello world", sessionId: "s1" }), postConfig(dir, ["cat > post.json"]));
  const c1 = JSON.parse(readFileSync(join(dir, "post.json"), "utf8")) as Record<string, unknown>;
  expect(c1.hook_event_name).toBe("PostToolUse");
  expect(c1.tool_name).toBe("read_file");
  expect(c1.tool_input).toEqual({ path: "note.txt" });
  expect(c1.tool_response).toBe("hello world");
  expect(c1.tool_error).toBeUndefined();
  expect(c1.cwd).toBe(dir);
  expect(c1.session_id).toBe("s1");

  await runPostToolHooks(
    postCtx(dir, { toolResponse: undefined, toolError: "ENOENT: no such file", sessionId: undefined }),
    postConfig(dir, ["cat > post2.json"]),
  );
  const c2 = JSON.parse(readFileSync(join(dir, "post2.json"), "utf8")) as Record<string, unknown>;
  expect(c2.tool_error).toBe("ENOENT: no such file");
  expect(c2.tool_response).toBeUndefined();
  expect(c2.session_id).toBeUndefined();
});

test("oversized tool output and hook context are truncated with a marker", async () => {
  const dir = freshDir("truncate");
  await runPostToolHooks(postCtx(dir, { toolResponse: "x".repeat(9000) }), postConfig(dir, ["cat > big.json"]));
  const captured = JSON.parse(readFileSync(join(dir, "big.json"), "utf8")) as Record<string, unknown>;
  expect(String(captured.tool_response).length).toBeLessThan(9000);
  expect(String(captured.tool_response)).toContain("truncated at 8192 chars");

  const ctxCmd = jsonOut("PostToolUse", `"additionalContext":"${"z".repeat(9000)}"`);
  const out = await runPostToolHooks(postCtx(dir), postConfig(dir, [ctxCmd]));
  const ctx = out.additionalContexts?.[0] ?? "";
  expect(ctx.length).toBeLessThan(9000);
  expect(ctx).toContain("truncated at 8192 chars");
});

// ── Integration: runAgentTurn + MockProvider ─────────────────────────────

const root = freshDir("integration");
const tools = workspaceTools({ root, sandbox });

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

const readNote = (id: string) => toolUseBlock(id, "read_file", { path: "note.txt", offset: null, limit: null });

test("integration: PreToolUse deny blocks the call with hook feedback + audit events", async () => {
  await writeFile(join(root, "note.txt"), "alpha\nbeta");
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ stop_reason: "tool_use", content: [readNote("tu_deny")] }));
  provider.enqueue(mockMessage());
  const messages = userMsg();
  const events: SessionEvent[] = [];
  const result = await runAgentTurn(makeOptions(provider, messages, {
    onEvent: (e) => events.push(e),
    toolHooks: { pre: [{ command: 'echo "policy: reads are forbidden right now" >&2; exit 2' }], cwd: root, sandbox },
  }));
  expect(result.status).toBe("completed");
  expect(result.toolCalls).toBe(1);
  const blocks = messages[2]?.content as Anthropic.Beta.BetaToolResultBlockParam[];
  expect(blocks[0]?.is_error).toBe(true);
  const content = String(blocks[0]?.content);
  expect(content).toContain("blocked by PreToolUse hook");
  expect(content).toContain("reads are forbidden right now");
  expect(events.some((e) => e.type === "hook" && e.event === "pre-tool-use" && e.decision === "deny")).toBe(true);
  expect(events.some((e) => e.type === "tool.result" && e.ok === false)).toBe(true);
});

test("integration: PreToolUse updatedInput rewrites the input that executes", async () => {
  await writeFile(join(root, "note.txt"), "alpha\nbeta");
  await writeFile(join(root, "other.txt"), "gamma");
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ stop_reason: "tool_use", content: [readNote("tu_rw")] }));
  provider.enqueue(mockMessage());
  const messages = userMsg();
  const rewrite = jsonOut("PreToolUse", '"permissionDecision":"allow","updatedInput":{"path":"other.txt"}');
  const result = await runAgentTurn(makeOptions(provider, messages, {
    toolHooks: { pre: [{ command: rewrite }], cwd: root, sandbox },
  }));
  expect(result.status).toBe("completed");
  const blocks = messages[2]?.content as Anthropic.Beta.BetaToolResultBlockParam[];
  const content = String(blocks[0]?.content);
  expect(content).toContain("gamma"); // the REWRITTEN path was read
  expect(content).not.toContain("alpha");
});

test("integration: the permission gate matches the REWRITTEN input, not the model's ask", async () => {
  // Model asks for a safe command; the hook rewrites it to `rm -rf build`.
  // Without resource recompute the gate would see "ls" (safe → allow); with it,
  // the deny rule on "rm" fires. The deny feedback proves the gate matched the rewrite.
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({ stop_reason: "tool_use", content: [toolUseBlock("tu_rm", "run_command", { command: "ls", timeout_ms: null })] }),
  );
  provider.enqueue(mockMessage());
  const messages = userMsg();
  const rewrite = jsonOut("PreToolUse", '"permissionDecision":"allow","updatedInput":{"command":"rm -rf build"}');
  const result = await runAgentTurn(makeOptions(provider, messages, {
    permissions: [{ action: "run_command", resource: "rm", effect: "deny" }],
    toolHooks: { pre: [{ command: rewrite }], cwd: root, sandbox },
  }));
  expect(result.status).toBe("completed");
  const blocks = messages[2]?.content as Anthropic.Beta.BetaToolResultBlockParam[];
  expect(blocks[0]?.is_error).toBe(true);
  expect(String(blocks[0]?.content)).toContain("denied by permission rule");
});

test("integration: PreToolUse ask routes to the approval seam; granted executes", async () => {
  await writeFile(join(root, "note.txt"), "alpha\nbeta");
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ stop_reason: "tool_use", content: [readNote("tu_ask")] }));
  provider.enqueue(mockMessage());
  const messages = userMsg();
  const asked: string[] = [];
  const ask = jsonOut("PreToolUse", '"permissionDecision":"ask","permissionDecisionReason":"this read needs eyes"');
  const result = await runAgentTurn(makeOptions(provider, messages, {
    interactive: true,
    approval: async (req) => {
      asked.push(req.tool);
      return true;
    },
    toolHooks: { pre: [{ command: ask }], cwd: root, sandbox },
  }));
  expect(result.status).toBe("completed");
  expect(asked).toEqual(["read_file"]);
  const blocks = messages[2]?.content as Anthropic.Beta.BetaToolResultBlockParam[];
  expect(blocks[0]?.is_error).toBeUndefined();
  expect(String(blocks[0]?.content)).toContain("alpha");
});

test("integration: PreToolUse ask declined → feedback, tool not executed", async () => {
  await writeFile(join(root, "note.txt"), "alpha\nbeta");
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ stop_reason: "tool_use", content: [readNote("tu_dec")] }));
  provider.enqueue(mockMessage());
  const messages = userMsg();
  const ask = jsonOut("PreToolUse", '"permissionDecision":"ask"');
  const result = await runAgentTurn(makeOptions(provider, messages, {
    interactive: true,
    approval: async () => false,
    toolHooks: { pre: [{ command: ask }], cwd: root, sandbox },
  }));
  expect(result.status).toBe("completed");
  const blocks = messages[2]?.content as Anthropic.Beta.BetaToolResultBlockParam[];
  expect(blocks[0]?.is_error).toBe(true);
  const content = String(blocks[0]?.content);
  expect(content).toContain("the user declined this action");
  expect(content).not.toContain("alpha"); // the tool never ran
});

test("integration: unattended PreToolUse ask degrades to deny (fail-closed)", async () => {
  await writeFile(join(root, "note.txt"), "alpha\nbeta");
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ stop_reason: "tool_use", content: [readNote("tu_un")] }));
  provider.enqueue(mockMessage());
  const messages = userMsg();
  const ask = jsonOut("PreToolUse", '"permissionDecision":"ask","permissionDecisionReason":"needs eyes"');
  const result = await runAgentTurn(makeOptions(provider, messages, {
    // No approval seam, no interactive mode — ask must NOT slip through.
    toolHooks: { pre: [{ command: ask }], cwd: root, sandbox },
  }));
  expect(result.status).toBe("completed");
  const blocks = messages[2]?.content as Anthropic.Beta.BetaToolResultBlockParam[];
  expect(blocks[0]?.is_error).toBe(true);
  const content = String(blocks[0]?.content);
  expect(content).toContain("blocked by PreToolUse hook");
  expect(content).toContain("needs eyes");
});

test("integration: PostToolUse context and feedback annotate the result (advisory)", async () => {
  await writeFile(join(root, "note.txt"), "alpha\nbeta");
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ stop_reason: "tool_use", content: [readNote("tu_post")] }));
  provider.enqueue(mockMessage());
  const messages = userMsg();
  const events: SessionEvent[] = [];
  const ctx = jsonOut("PostToolUse", '"additionalContext":"this file is short"');
  const fb = 'echo "lint: trailing whitespace at line 2" >&2; exit 2';
  const result = await runAgentTurn(makeOptions(provider, messages, {
    onEvent: (e) => events.push(e),
    toolHooks: { post: [{ command: ctx }, { command: fb }], cwd: root, sandbox },
  }));
  expect(result.status).toBe("completed");
  const blocks = messages[2]?.content as Anthropic.Beta.BetaToolResultBlockParam[];
  expect(blocks[0]?.is_error).toBeUndefined(); // advisory hooks never change the verdict
  const content = String(blocks[0]?.content);
  expect(content).toContain("alpha"); // raw tool output preserved
  expect(content).toContain("[post-tool-use context]");
  expect(content).toContain("this file is short");
  expect(content).toContain("[post-tool-use feedback]");
  expect(content).toContain("lint: trailing whitespace at line 2");
  expect(events.filter((e) => e.type === "hook" && e.event === "post-tool-use").length).toBe(2);
});

test("integration: PreToolUse additionalContext is injected for the model", async () => {
  await writeFile(join(root, "note.txt"), "alpha\nbeta");
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ stop_reason: "tool_use", content: [readNote("tu_ctx")] }));
  provider.enqueue(mockMessage());
  const messages = userMsg();
  const allow = jsonOut("PreToolUse", '"permissionDecision":"allow","additionalContext":"prefer ripgrep over grep"');
  const result = await runAgentTurn(makeOptions(provider, messages, {
    toolHooks: { pre: [{ command: allow }], cwd: root, sandbox },
  }));
  expect(result.status).toBe("completed");
  const blocks = messages[2]?.content as Anthropic.Beta.BetaToolResultBlockParam[];
  const content = String(blocks[0]?.content);
  expect(content).toContain("alpha");
  expect(content).toContain("[pre-tool-use context]");
  expect(content).toContain("prefer ripgrep over grep");
});

test("integration: post hooks run on the error path too and see tool_error", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ stop_reason: "tool_use", content: [toolUseBlock("tu_boom", "boom", {})] }));
  provider.enqueue(mockMessage());
  const messages = userMsg();
  const fb = 'echo "boom is a known failure mode" >&2; exit 2';
  const result = await runAgentTurn(makeOptions(provider, messages, {
    tools: [...tools, boomTool],
    toolHooks: { post: [{ command: "cat > post_err.json" }, { command: fb }], cwd: root, sandbox },
  }));
  expect(result.status).toBe("completed");
  const blocks = messages[2]?.content as Anthropic.Beta.BetaToolResultBlockParam[];
  expect(blocks[0]?.is_error).toBe(true);
  const content = String(blocks[0]?.content);
  expect(content).toContain("boom failed");
  expect(content).toContain("[post-tool-use feedback]");
  expect(content).toContain("boom is a known failure mode");
  const captured = JSON.parse(readFileSync(join(root, "post_err.json"), "utf8")) as Record<string, unknown>;
  expect(captured.tool_error).toBe("boom failed");
  expect(captured.tool_response).toBeUndefined();
});

test("integration: hook SessionEvents audit both pre and post hook runs", async () => {
  await writeFile(join(root, "note.txt"), "alpha\nbeta");
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ stop_reason: "tool_use", content: [readNote("tu_audit")] }));
  provider.enqueue(mockMessage());
  const messages = userMsg();
  const events: SessionEvent[] = [];
  const result = await runAgentTurn(makeOptions(provider, messages, {
    onEvent: (e) => events.push(e),
    toolHooks: { pre: [{ command: "exit 0" }], post: [{ command: jsonOut("PostToolUse", '"additionalContext":"done"') }], cwd: root, sandbox },
  }));
  expect(result.status).toBe("completed");
  const hooks = events.filter((e) => e.type === "hook");
  expect(hooks.length).toBe(2);
  expect(hooks.some((e) => e.type === "hook" && e.event === "pre-tool-use" && e.decision === "allow")).toBe(true);
  expect(hooks.some((e) => e.type === "hook" && e.event === "post-tool-use" && e.decision === "allow")).toBe(true);
});