/**
 * C5 matcher tests — hook-entry scoping for the per-tool hooks
 * (PreToolUse/PostToolUse). Real `sh -c` commands under a local sandbox, plus
 * runAgentTurn integration through MockProvider. NO live API calls.
 *
 * Axes: config validation (matcher accepted on tool arrays only — run-level
 * and stop entries are a fail-closed ConfigError), matcherMatches semantics
 * (undefined/empty/"*" match all, `|` alternatives exact-match, no regex),
 * and integration: non-matching entries are skipped entirely — never executed,
 * never recorded, no SessionEvent.
 */

import { test, expect, afterAll } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { ConfigError, loadConfig } from "../src/config";
import {
  matcherMatches,
  runPreToolHooks,
  runPostToolHooks,
  type ToolHookConfig,
} from "../src/hooks/tools";
import { runAgentTurn } from "../src/loop/step";
import type { AgentTurnOptions } from "../src/loop/step";
import { LoopGuards } from "../src/loop/guards";
import { workspaceTools } from "../src/tools";
import { MockProvider, mockMessage, toolUseBlock } from "./mockProvider";
import type { SessionEvent } from "../src/types";

const dir = mkdtempSync(join(tmpdir(), "shepherd-matcher-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function writeConfig(name: string, content: string): Promise<string> {
  const p = join(dir, name);
  await writeFile(p, content);
  return p;
}

const minimal = `gates:\n  tests:\n    command: "bun test"\n`;

// ── Config validation ────────────────────────────────────────────────────

test("config: matcher accepted on preToolUse/postToolUse entries", async () => {
  const p = await writeConfig(
    "matcher-ok.yaml",
    `${minimal}hooks:
  preToolUse:
    - command: "exit 0"
      matcher: "read_file|edit_file"
  postToolUse:
    - command: "exit 0"
      timeoutMs: 5000
      matcher: "*"
  stop:
    - command: "exit 0"
`,
  );
  const c = loadConfig(p);
  expect(c.hooks?.preToolUse?.[0]?.matcher).toBe("read_file|edit_file");
  expect(c.hooks?.postToolUse?.[0]?.matcher).toBe("*");
  expect(c.hooks?.postToolUse?.[0]?.timeoutMs).toBe(5000);
  // Stop entries carry command/timeoutMs only — no matcher key.
  expect(c.hooks?.stop?.[0]?.command).toBe("exit 0");
  expect(c.hooks?.stop?.[0]?.matcher).toBeUndefined();
});

test("config: matcher on a run-level hook → ConfigError (no tool context to scope)", async () => {
  const p = await writeConfig(
    "matcher-gate.yaml",
    `${minimal}hooks:
  preGate:
    - command: "exit 0"
      matcher: "read_file"
`,
  );
  expect(() => loadConfig(p)).toThrow(ConfigError);
});

test("config: matcher on a stop hook → ConfigError", async () => {
  const p = await writeConfig(
    "matcher-stop.yaml",
    `${minimal}hooks:
  stop:
    - command: "exit 0"
      matcher: "read_file"
`,
  );
  expect(() => loadConfig(p)).toThrow(ConfigError);
});

test("config: non-string matcher → ConfigError", async () => {
  const p = await writeConfig(
    "matcher-type.yaml",
    `${minimal}hooks:
  preToolUse:
    - command: "exit 0"
      matcher: 5
`,
  );
  expect(() => loadConfig(p)).toThrow(ConfigError);
});

test("config: empty-string matcher treated as unset (matches all)", async () => {
  const p = await writeConfig(
    "matcher-empty.yaml",
    `${minimal}hooks:
  preToolUse:
    - command: "exit 0"
      matcher: ""
`,
  );
  const c = loadConfig(p);
  expect(c.hooks?.preToolUse?.[0]?.matcher).toBeUndefined();
});

// ── matcherMatches semantics ─────────────────────────────────────────────

test("matcherMatches: undefined/empty/* match every tool", () => {
  expect(matcherMatches(undefined, "read_file")).toBe(true);
  expect(matcherMatches("", "run_command")).toBe(true);
  expect(matcherMatches("*", "web_fetch")).toBe(true);
});

test("matcherMatches: `|` alternatives exact-match the tool name", () => {
  expect(matcherMatches("read_file|edit_file", "read_file")).toBe(true);
  expect(matcherMatches("read_file|edit_file", "edit_file")).toBe(true);
  expect(matcherMatches("read_file|edit_file", "run_command")).toBe(false);
  expect(matcherMatches("Bash", "bash")).toBe(false); // case-sensitive
});

test("matcherMatches: no regex — patterns are literal strings", () => {
  expect(matcherMatches("read.*", "read_file")).toBe(false);
  expect(matcherMatches("read_file|*", "run_command")).toBe(false);
});

// ── Integration: non-matching entries are skipped ────────────────────────

const sandbox = { mode: "local" as const, network: "none" as const };
const root = mkdtempSync(join(dir, "root-"));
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
const readNote = (id: string) => toolUseBlock(id, "read_file", { path: "note.txt", offset: null, limit: null });

test("pre-tool-use: non-matching entries are skipped — not executed, not recorded", async () => {
  const marker = join(root, "pre-ran.txt");
  const cfg: ToolHookConfig = {
    pre: [
      { command: `touch ${marker}` }, // no matcher → runs for any tool
      { command: `touch ${marker}-scoped`, matcher: "edit_file" }, // non-matching for read_file
    ],
    cwd: root,
    sandbox,
  };
  const run = await runPreToolHooks(
    { toolName: "read_file", toolInput: { path: "note.txt" }, cwd: root, sessionId: "sess_test" },
    cfg,
  );
  expect(existsSync(marker)).toBe(true);
  expect(existsSync(`${marker}-scoped`)).toBe(false);
  expect(run.results.length).toBe(1);
  expect(run.results[0]?.command).toBe(`touch ${marker}`);
});

test("post-tool-use: non-matching entries are skipped — not executed, not recorded", async () => {
  const marker = join(root, "post-ran.txt");
  const cfg: ToolHookConfig = {
    post: [
      { command: `touch ${marker}` },
      { command: `touch ${marker}-scoped`, matcher: "run_command" },
    ],
    cwd: root,
    sandbox,
  };
  const run = await runPostToolHooks(
    { toolName: "read_file", toolInput: { path: "note.txt" }, toolResponse: "alpha", cwd: root },
    cfg,
  );
  expect(existsSync(marker)).toBe(true);
  expect(existsSync(`${marker}-scoped`)).toBe(false);
  expect(run.results.length).toBe(1);
});

test("zero matches → the hook pass is a no-op (allow, no results)", async () => {
  const cfg: ToolHookConfig = {
    pre: [{ command: 'echo "policy violation" >&2; exit 2', matcher: "edit_file" }],
    cwd: root,
    sandbox,
  };
  const run = await runPreToolHooks(
    { toolName: "read_file", toolInput: { path: "note.txt" }, cwd: root },
    cfg,
  );
  expect(run.shouldBlock).toBe(false);
  expect(run.decision).toBe("allow");
  expect(run.results.length).toBe(0);
});

test("loop: a non-matching PreToolUse hook never runs — tool executes, no hook event", async () => {
  const marker = join(root, "loop-pre-ran.txt");
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ stop_reason: "tool_use", content: [readNote("tu_nm")] }));
  provider.enqueue(mockMessage());
  const messages = userMsg();
  const events: SessionEvent[] = [];
  // The hook WOULD deny (exit 2) if it ran — the matcher scopes it to edit_file.
  const result = await runAgentTurn(makeOptions(provider, messages, {
    onEvent: (e) => events.push(e),
    toolHooks: {
      pre: [{ command: `touch ${marker}; echo "no" >&2; exit 2`, matcher: "edit_file" }],
      cwd: root,
      sandbox,
    },
  }));
  expect(result.status).toBe("completed");
  expect(result.toolCalls).toBe(1);
  expect(existsSync(marker)).toBe(false);
  expect(events.some((e) => e.type === "hook")).toBe(false);
});

test("loop: a matching PreToolUse hook runs — deny blocks the call + audit event", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ stop_reason: "tool_use", content: [readNote("tu_mt")] }));
  provider.enqueue(mockMessage());
  const messages = userMsg();
  const events: SessionEvent[] = [];
  const result = await runAgentTurn(makeOptions(provider, messages, {
    onEvent: (e) => events.push(e),
    toolHooks: {
      pre: [{ command: 'echo "reads are scoped out" >&2; exit 2', matcher: "read_file|glob" }],
      cwd: root,
      sandbox,
    },
  }));
  expect(result.status).toBe("completed");
  expect(result.toolCalls).toBe(1);
  const blocks = messages[2]?.content as Anthropic.Beta.BetaToolResultBlockParam[];
  expect(blocks[0]?.is_error).toBe(true);
  expect(String(blocks[0]?.content)).toContain("blocked by PreToolUse hook");
  expect(String(blocks[0]?.content)).toContain("reads are scoped out");
  expect(
    events.some((e) => e.type === "hook" && e.event === "pre-tool-use" && e.decision === "deny"),
  ).toBe(true);
});