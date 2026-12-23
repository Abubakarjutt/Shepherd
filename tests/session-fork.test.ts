/**
 * D5 session-fork tests — the fork marker's self-contained replay, the TUI
 * handler's construction path (fresh id + structuredClone + resumeFrom +
 * session.fork marker), parent independence, the fork's checkpoint store
 * starting at the fork point, and the post-fork log round-trip. ALL mocks;
 * no live API calls.
 */
import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { ChatSession } from "../src/chat/session";
import { appendSessionEvent, loadSession, sessionsDir } from "../src/chat/persistence";
import { MockProvider, mockMessage } from "./mockProvider";

const root = mkdtempSync(join(tmpdir(), "shepherd-fork-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** An isolated workspace dir per scenario (logs never mix). */
function freshDir(name: string): string {
  return mkdtempSync(join(root, name));
}

const userMsg = (text: string): Anthropic.Beta.BetaMessageParam => ({ role: "user", content: text });
const asstMsg = (text: string): Anthropic.Beta.BetaMessageParam => ({
  role: "assistant",
  content: [{ type: "text", text, citations: null }],
});

/**
 * Build the fork exactly the way the TUI /fork handler does: a fresh id +
 * deep-copied history through resumeFrom (the makeSession factory's shape),
 * then the session.fork marker — the fork's log is self-contained and the
 * parent's stays untouched.
 */
function forkFrom(parent: ChatSession, dir: string, provider: MockProvider): { fork: ChatSession; forkId: string } {
  const forkId = crypto.randomUUID();
  const messages = structuredClone(parent.messages);
  const fork = new ChatSession({
    provider,
    cwd: dir,
    persist: true,
    checkpoints: true,
    resumeFrom: { sessionId: forkId, messages },
  });
  appendSessionEvent(dir, forkId, {
    type: "session.fork",
    parentId: parent.sessionId,
    messages,
    at: new Date().toISOString(),
  });
  return { fork, forkId };
}

test("fork: loadSession returns the fork-time history and the fork's own start meta", async () => {
  const dir = freshDir("basic-");
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const parent = new ChatSession({ provider, cwd: dir, persist: true, checkpoints: true });
  await parent.send("hello");

  const { fork, forkId } = forkFrom(parent, dir, provider);
  expect(fork.sessionId).toBe(forkId);
  expect(fork.messages).toEqual([userMsg("hello"), asstMsg("done")]);

  const loaded = loadSession(dir, forkId);
  expect(loaded).not.toBeNull();
  expect(loaded?.sessionId).toBe(forkId);
  expect(loaded?.provider).toBe("mock");
  expect(loaded?.model).toBe("claude-opus-5-5");
  expect(loaded?.messages).toEqual([userMsg("hello"), asstMsg("done")]); // the fork-time history
});

test("fork: the parent's log is unchanged — same messages, no fork marker", async () => {
  const dir = freshDir("parent-untouched-");
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const parent = new ChatSession({ provider, cwd: dir, persist: true, checkpoints: true });
  await parent.send("hello");
  const parentLog = readFileSync(join(sessionsDir(dir), `${parent.sessionId}.jsonl`), "utf8");

  forkFrom(parent, dir, provider);

  const after = readFileSync(join(sessionsDir(dir), `${parent.sessionId}.jsonl`), "utf8");
  expect(after).toBe(parentLog); // byte-identical — the fork never touches the parent's log
  expect(after).not.toContain("session.fork");
  const loaded = loadSession(dir, parent.sessionId);
  expect(loaded?.messages).toEqual([userMsg("hello"), asstMsg("done")]);
});

test("fork: send() continues independently — the parent's messages never change", async () => {
  const dir = freshDir("independence-");
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const parent = new ChatSession({ provider, cwd: dir, persist: true, checkpoints: true });
  await parent.send("hello");
  const parentHistory = structuredClone(parent.messages);

  const { fork } = forkFrom(parent, dir, provider);
  provider.enqueue(mockMessage());
  await fork.send("fork turn");

  expect(fork.messages).toEqual([userMsg("hello"), asstMsg("done"), userMsg("fork turn"), asstMsg("done")]);
  expect(parent.messages).toEqual(parentHistory); // the parent is untouched
  expect(parent.messages.length).toBe(2);
});

test("fork: checkpoint store starts empty — the first capture IS the fork point", async () => {
  const dir = freshDir("checkpoints-");
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const parent = new ChatSession({ provider, cwd: dir, persist: true, checkpoints: true });
  await parent.send("hello");
  expect(parent.checkpoints().length).toBe(1); // the parent keeps its own points

  const { fork } = forkFrom(parent, dir, provider);
  expect(fork.checkpoints()).toEqual([]); // starts empty — the parent's rewind points stay with the parent

  const forkHistory = structuredClone(fork.messages);
  provider.enqueue(mockMessage());
  await fork.send("fork turn");
  const list = fork.checkpoints();
  expect(list.length).toBe(1);
  const first = list[0];
  if (first === undefined) throw new Error("checkpoint missing");
  expect(first.messages).toEqual(forkHistory); // the first capture IS the fork point
  fork.rewindToCheckpoint(first.checkpointId);
  expect(fork.messages).toEqual(forkHistory); // rewind restores the fork-time history
});

test("fork: the log round-trips after post-fork turns — resume reconstructs history + checkpoints", async () => {
  const dir = freshDir("roundtrip-");
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const parent = new ChatSession({ provider, cwd: dir, persist: true, checkpoints: true });
  await parent.send("hello");

  const { fork, forkId } = forkFrom(parent, dir, provider);
  provider.enqueue(mockMessage());
  await fork.send("fork turn");

  const loaded = loadSession(dir, forkId);
  expect(loaded).not.toBeNull();
  expect(loaded?.messages).toEqual(fork.messages); // the full post-fork history
  expect(loaded?.checkpoints.length).toBe(1);
  const cp = loaded?.checkpoints[0];
  if (cp === undefined) throw new Error("checkpoint missing");
  expect(cp.messages).toEqual([userMsg("hello"), asstMsg("done")]); // the fork-point snapshot

  // resume reconstructs + can rewind again (no persist — the resumed session is in memory)
  const resumed = new ChatSession({
    provider,
    cwd: dir,
    checkpoints: true,
    resumeFrom: { sessionId: forkId, messages: loaded?.messages ?? [], checkpoints: loaded?.checkpoints ?? [] },
  });
  expect(resumed.messages).toEqual(fork.messages);
  resumed.rewindToCheckpoint(cp.checkpointId);
  expect(resumed.messages).toEqual([userMsg("hello"), asstMsg("done")]);
});

test("fork: with saving off the fork is in-memory only — no log is written", async () => {
  const dir = freshDir("no-persist-");
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const parent = new ChatSession({ provider, cwd: dir, persist: true, checkpoints: true });
  await parent.send("hello");

  // the TUI handler writes the session.fork marker only when saving is on —
  // with it off, the fork exists in memory only (nothing on disk carries it)
  const forkId = crypto.randomUUID();
  const messages = structuredClone(parent.messages);
  const fork = new ChatSession({ provider, cwd: dir, checkpoints: true, resumeFrom: { sessionId: forkId, messages } });
  expect(loadSession(dir, forkId)).toBeNull();
  provider.enqueue(mockMessage());
  await fork.send("fork turn");
  expect(fork.messages.length).toBe(4);
});