/**
 * C11 notifications tests — config validation (closed record, fail-closed),
 * notifier units (bell through the write seam, hooks-shaped stdin JSON,
 * inactive-by-absence, never-throws), session seams (approval-needed before
 * the prompt, turn-complete at settle, interrupted suppressed, throwing
 * notifier contained), job completion callbacks (completed + killed, exactly
 * once), and the task-runner smoke under a notifications config. ALL mocks;
 * zero live API calls — MockProvider + tmpdir fixtures + short-lived local
 * `sh -c` spawns only.
 */
import { test, expect, afterAll } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatSession } from "../src/chat/session";
import type { ChatSessionOptions } from "../src/chat/session";
import { BackgroundJobRegistry } from "../src/chat/jobs";
import { createNotifier } from "../src/chat/notify";
import type { NotifyEvent } from "../src/chat/notify";
import { validateConfig, defaultConfig, ConfigError } from "../src/config";
import { runAutonomousTask } from "../src/chat/taskRunner";
import type { Provider } from "../src/providers";
import type { ShepherdConfig, SandboxConfig } from "../src/types";
import { MockProvider, mockMessage, toolUseBlock } from "./mockProvider";

const root = mkdtempSync(join(tmpdir(), "shepherd-notify-"));
const registries: BackgroundJobRegistry[] = [];
// Dispose FIRST (kills every spawned process), then remove the workspace.
afterAll(async () => {
  for (const registry of registries) await registry.dispose();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const SANDBOX: SandboxConfig = { mode: "local", network: "none" };

function makeSession(provider: Provider, overrides: Partial<ChatSessionOptions> = {}): ChatSession {
  return new ChatSession({ provider, cwd: root, ...overrides });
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

/**
 * Poll until the file exists AND parses as JSON — the shell redirect (`cat >
 * file`) creates/truncates the file at spawn, before the notifier's stdin JSON
 * lands, so an existence-only check can catch the empty window and parse ""
 * instantly (a real race on loaded runners). Keeps polling through empty and
 * partial writes; throws a clear error on deadline.
 */
async function waitForJson(file: string, deadlineMs: number): Promise<Record<string, unknown>> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      try {
        return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      } catch {
        // empty or partial — the spawn is still landing the payload; keep polling
      }
    }
    await Bun.sleep(20);
  }
  throw new Error(`waitForJson: ${file} never landed parseable JSON within ${deadlineMs}ms`);
}

/** The tool_result blocks of the last user message carrying tool results. */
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

/** A provider wrapper that fires `hook` inside each step — lets tests flip
 *  session control state exactly while a turn is running (C1 precedent). */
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

// ── R1: config validation — closed keys, fail-closed ─────────────────────

test("notifications section validates bell + command; closed record rejects unknown keys", () => {
  const c = validateConfig({ notifications: { bell: true, command: "notify-send shepherd" } });
  expect(c.notifications).toEqual({ bell: true, command: "notify-send shepherd" });
  expect(() => validateConfig({ notifications: { sound: true } })).toThrow(ConfigError);
  expect(() => validateConfig({ notifications: { bell: "yes" } })).toThrow(ConfigError);
  expect(() => validateConfig({ notifications: { command: 5 } })).toThrow(ConfigError);
});

test("notifications command must be a string non-empty after trim; whitespace-only rejected", () => {
  expect(() => validateConfig({ notifications: { command: "" } })).toThrow(ConfigError);
  expect(() => validateConfig({ notifications: { command: "   " } })).toThrow(ConfigError);
  // The value is preserved verbatim once valid — trim is validation, not mutation.
  expect(validateConfig({ notifications: { command: " x " } }).notifications?.command).toBe(" x ");
});

test("notifications absent → undefined; an empty section is valid but inactive", () => {
  expect(validateConfig({}).notifications).toBeUndefined();
  expect(validateConfig({ notifications: {} }).notifications).toEqual({});
});

// ── R2: notifier units — inform-only, never throws ───────────────────────

test("createNotifier: absent or empty section → undefined (inactive by absence)", () => {
  const host = { cwd: root, log: () => {} };
  expect(createNotifier(undefined, host)).toBeUndefined();
  expect(createNotifier({}, host)).toBeUndefined();
  // bell:false + no command carries neither effect — also inactive.
  expect(createNotifier({ bell: false }, host)).toBeUndefined();
});

test("bell writes \\x07 through the write seam", () => {
  const written: string[] = [];
  const notify = createNotifier({ bell: true }, { cwd: root, log: () => {}, write: (d) => written.push(d) });
  notify?.({ event: "turn-complete", status: "completed" });
  notify?.({ event: "approval-needed", tool: "run_command", resource: "true" });
  expect(written).toEqual(["\x07", "\x07"]);
});

test("command spawn lands hooks-shaped JSON on stdin — the event key at top level", async () => {
  const file = join(root, "notify-approval.json");
  const notify = createNotifier({ command: `cat > ${file}` }, { cwd: root, log: () => {} });
  notify?.({ event: "approval-needed", tool: "run_command", resource: "true" });
  const parsed = await waitForJson(file, 5_000);
  expect(parsed["event"]).toBe("approval-needed");
  expect(parsed["tool"]).toBe("run_command");
  expect(parsed["resource"]).toBe("true");
  expect(parsed["cwd"]).toBe(root);
});

test("the job-complete payload rides the same stdin contract", async () => {
  const file = join(root, "notify-job.json");
  const notify = createNotifier({ command: `cat > ${file}` }, { cwd: root, log: () => {} });
  notify?.({ event: "job-complete", id: 7, command: "sleep 1", status: "completed", exitCode: 0 });
  const parsed = await waitForJson(file, 5_000);
  expect(parsed["event"]).toBe("job-complete");
  expect(parsed["id"]).toBe(7);
  expect(parsed["command"]).toBe("sleep 1");
  expect(parsed["status"]).toBe("completed");
  expect(parsed["exitCode"]).toBe(0);
  expect(parsed["cwd"]).toBe(root);
});

test("bell + command combined: both effects fire on one notify", async () => {
  const written: string[] = [];
  const file = join(root, "notify-combined.json");
  const notify = createNotifier(
    { bell: true, command: `cat > ${file}` },
    { cwd: root, log: () => {}, write: (d) => written.push(d) },
  );
  notify?.({ event: "turn-complete", status: "completed" });
  expect(written).toEqual(["\x07"]);
  const parsed = await waitForJson(file, 5_000);
  expect(parsed["event"]).toBe("turn-complete");
  expect(parsed["status"]).toBe("completed");
});

test("notifier never throws — throwing write/log seams are contained", () => {
  const logs: string[] = [];
  const notify = createNotifier({ bell: true }, {
    cwd: root,
    log: (m) => { logs.push(m); throw new Error("log boom"); },
    write: () => { throw new Error("write boom"); },
  });
  expect(() => notify?.({ event: "turn-complete", status: "completed" })).not.toThrow();
  expect(logs.length).toBe(1);
  expect(logs[0]).toContain("notification failed");
});

// ── R3: session seams — approval-needed before the prompt, turn-complete ─

test("approval-needed fires with tool + resource BEFORE the approval prompt resolves", async () => {
  const events: NotifyEvent[] = [];
  const seenAtApproval: NotifyEvent[] = [];
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_n", "run_command", { command: "true", timeout_ms: null })],
    }),
  );
  provider.enqueue(mockMessage());
  const session = makeSession(provider, {
    notify: (e) => events.push(e),
    approval: async () => {
      // Snapshot the events AT approval time — the notification must already
      // have fired (before the prompt was presented), not merely by settle.
      seenAtApproval.push(...events);
      return true;
    },
  });
  const result = await session.send("run true");
  expect(result.status).toBe("completed");
  expect(
    seenAtApproval.some((e) => e.event === "approval-needed" && e.tool === "run_command" && e.resource === "true"),
  ).toBe(true);
  expect(events.filter((e) => e.event === "approval-needed").length).toBe(1);
  expect(events.at(-1)).toEqual({ event: "turn-complete", status: "completed" });
});

test("turn-complete fires on a completed text-only turn", async () => {
  const events: NotifyEvent[] = [];
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "hello", citations: null }] }));
  const session = makeSession(provider, { notify: (e) => events.push(e) });
  const result = await session.send("hi");
  expect(result.status).toBe("completed");
  expect(events).toEqual([{ event: "turn-complete", status: "completed" }]);
});

test("interrupted turns do NOT notify turn-complete", async () => {
  writeFileSync(join(root, "notify-interrupt-note.txt"), "alpha");
  const events: NotifyEvent[] = [];
  const inner = new MockProvider();
  inner.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_i", "read_file", { path: "notify-interrupt-note.txt", offset: null, limit: null })],
    }),
  );
  const session = makeSession(hookedProvider(inner, () => session.requestInterrupt()), {
    notify: (e) => events.push(e),
  });
  const result = await session.send("go");
  expect(result.status).toBe("interrupted");
  // A user-steered interrupt means the user is right there — no notification.
  expect(events).toEqual([]);
  rmSync(join(root, "notify-interrupt-note.txt"), { force: true });
});

test("a throwing notify never kills a turn — the approval seam and the settle both survive", async () => {
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      stop_reason: "tool_use",
      content: [toolUseBlock("tu_x", "run_command", { command: "true", timeout_ms: null })],
    }),
  );
  provider.enqueue(mockMessage());
  const session = makeSession(provider, {
    notify: () => { throw new Error("notifier boom"); },
    approval: async () => true,
  });
  const result = await session.send("run true");
  expect(result.status).toBe("completed");
  // The command actually ran despite the throwing notifier: exit 0 came back.
  const blocks = toolResults(session);
  expect(blocks.length).toBe(1);
  expect(String(blocks[0]?.content)).toContain("exit code: 0");
});

// ── R4: job completion — onJobFinished fires once, completed AND killed ──

type FinishedJob = { id: number; command: string; status: string; exitCode: number | null };

test("onJobFinished fires once on natural completion with the exit code", async () => {
  const finished: FinishedJob[] = [];
  const reg = new BackgroundJobRegistry({ cwd: root, sandbox: SANDBOX, onJobFinished: (j) => finished.push(j) });
  registries.push(reg);
  const started = reg.start("exit 3");
  expect(started.ok).toBe(true);
  expect(await waitFor(() => finished.length === 1, 5_000)).toBe(true);
  expect(finished[0]?.id).toBe(1);
  expect(finished[0]?.command).toBe("exit 3");
  expect(finished[0]?.status).toBe("completed");
  expect(finished[0]?.exitCode).toBe(3);
  // Exactly once — the exit watcher resolves a single time.
  await Bun.sleep(150);
  expect(finished.length).toBe(1);
});

test("onJobFinished fires on kill with status killed and null exitCode", async () => {
  const finished: FinishedJob[] = [];
  const reg = new BackgroundJobRegistry({ cwd: root, sandbox: SANDBOX, onJobFinished: (j) => finished.push(j) });
  registries.push(reg);
  const started = reg.start("sleep 30");
  expect(started.ok).toBe(true);
  if (!started.ok) return;
  const killed = reg.kill(started.job.id);
  expect(killed.ok).toBe(true);
  expect(await waitFor(() => finished.length === 1, 5_000)).toBe(true);
  expect(finished[0]?.status).toBe("killed");
  expect(finished[0]?.exitCode).toBeNull();
});

test("a throwing onJobFinished never escapes the watcher — the job still converges", async () => {
  const reg = new BackgroundJobRegistry({
    cwd: root,
    sandbox: SANDBOX,
    onJobFinished: () => { throw new Error("cb boom"); },
  });
  registries.push(reg);
  const started = reg.start("exit 0");
  expect(started.ok).toBe(true);
  if (!started.ok) return;
  // The status transition + finishedAt stamp happen BEFORE the callback, so a
  // throw cannot skip them: the snapshot still converges to completed.
  expect(await waitFor(() => reg.output(started.job.id)?.status === "completed", 5_000)).toBe(true);
  expect(reg.output(started.job.id)?.finishedAt).not.toBeNull();
});

// ── R5: task-runner smoke — a notifications config never affects routing ──

test("task runner under a notifications config: needs-human routing unaffected", async () => {
  const config: ShepherdConfig = {
    ...defaultConfig(),
    notifications: { bell: true, command: "cat > /dev/null" },
    task: { ...defaultConfig().task, maxTurns: 3 },
  };
  const provider = new MockProvider();
  // Each turn re-plans with DIFFERENT content, so the stall detector never fires
  // and only the turn cap can stop the run (taskRunner.test.ts precedent).
  for (let i = 0; i < 3; i++) {
    provider.enqueue(
      mockMessage({
        content: [toolUseBlock(`todo${i}_1`, "todo", { todos: [{ content: `plan variant ${i}`, status: "in_progress" }] })],
        stop_reason: "tool_use",
      }),
    );
    provider.enqueue(mockMessage({ content: [{ type: "text", text: `turn ${i}`, citations: null }], stop_reason: "end_turn" }));
  }
  const result = await runAutonomousTask({
    config,
    provider,
    cwd: root,
    goal: "never-ending job",
    headSha: "abc123",
    log: () => {},
  });
  expect(result.outcome).toBe("needs-human");
  expect(result.status).toBe("turn-cap-reached");
  expect(result.turns).toBe(3);
});