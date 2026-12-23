/**
 * C7 checkpoints tests — preview determinism, store bounds (deep-copy
 * isolation, cap/prune at MAX_CHECKPOINTS, newest-first listing, rehydrate),
 * session capture timing (the checkpoint precedes the user message; an
 * AttachmentError send captures nothing), rewind restores + reversibility,
 * unknown-id fail-closed (both the session method and the log replay), reset
 * clears, persist=false in-memory only, the log round-trip reconstructs
 * checkpoints + rewind via loadSession, resume rehydration respects the cap,
 * and sessions without the enablement never capture (the print/task-runner
 * shape). ALL mocks; no live API calls.
 */
import { test, expect, afterAll } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { ChatSession } from "../src/chat/session";
import type { ChatSessionOptions } from "../src/chat/session";
import { CheckpointStore, MAX_CHECKPOINTS, previewOf, type CheckpointEntry } from "../src/chat/checkpoints";
import { appendSessionEvent, loadSession, sessionsDir } from "../src/chat/persistence";
import { MockProvider, mockMessage } from "./mockProvider";

const root = mkdtempSync(join(tmpdir(), "shepherd-checkpoints-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function makeSession(provider: MockProvider, overrides: Partial<ChatSessionOptions> = {}): ChatSession {
  return new ChatSession({ provider, cwd: root, ...overrides });
}

/** An isolated workspace dir for the persist=true scenarios (logs never mix). */
function freshDir(name: string): string {
  return mkdtempSync(join(root, name));
}

const userMsg = (text: string): Anthropic.Beta.BetaMessageParam => ({ role: "user", content: text });
const asstMsg = (text: string): Anthropic.Beta.BetaMessageParam => ({
  role: "assistant",
  content: [{ type: "text", text, citations: null }],
});

// ── previewOf ────────────────────────────────────────────────────────────

test("previewOf: empty → (empty conversation); string content; backward scan finds the last text", () => {
  expect(previewOf([])).toBe("(empty conversation)");
  expect(previewOf([userMsg("hello   world")])).toBe("hello world");
  // a tool_result-only trailing message carries no text — the scan skips it and
  // the last message WITH text wins
  const toolResult: Anthropic.Beta.BetaMessageParam = {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "t1", content: "output" }],
  };
  expect(previewOf([userMsg("first"), asstMsg("second"), toolResult])).toBe("second");
});

test("previewOf: long previews truncate at 80 chars with an ellipsis", () => {
  const preview = previewOf([userMsg("a".repeat(120))]);
  expect(preview.length).toBe(81); // 80 chars + …
  expect(preview.endsWith("…")).toBe(true);
  expect(preview.slice(0, 80)).toBe("a".repeat(80));
});

test("previewOf: image-only trailing state → (attachment); no text at all → (non-text state)", () => {
  const imageOnly: Anthropic.Beta.BetaMessageParam = {
    role: "user",
    content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAA" } }],
  };
  expect(previewOf([imageOnly])).toBe("(attachment)");
  expect(previewOf([asstMsg("kept"), imageOnly])).toBe("kept"); // the scan still finds text ahead
  const toolResult: Anthropic.Beta.BetaMessageParam = {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "t1", content: "output" }],
  };
  expect(previewOf([toolResult])).toBe("(non-text state)");
});

// ── CheckpointStore ──────────────────────────────────────────────────────

test("CheckpointStore: capture deep-copies — mutating live history never touches snapshots", () => {
  const store = new CheckpointStore();
  const live: Anthropic.Beta.BetaMessageParam[] = [userMsg("first")];
  const entry = store.capture(live);
  live.push(userMsg("second"));
  expect(entry.messages).toEqual([userMsg("first")]);
  expect(store.get(entry.checkpointId)?.messages).toEqual([userMsg("first")]);
  expect(entry.preview).toBe("first");
  expect(typeof entry.checkpointId).toBe("string");
  expect(entry.checkpointId.length).toBeGreaterThan(0);
});

test("CheckpointStore: cap/prune at MAX_CHECKPOINTS, newest-first listing, get/clear", () => {
  const store = new CheckpointStore();
  const ids: string[] = [];
  for (let i = 0; i < MAX_CHECKPOINTS + 5; i++) {
    ids.push(store.capture([userMsg(`m${i}`)]).checkpointId);
  }
  const list = store.list();
  expect(list.length).toBe(MAX_CHECKPOINTS);
  // newest-first: the newest capture leads; the 5 oldest were pruned
  expect(list[0]?.checkpointId).toBe(ids[MAX_CHECKPOINTS + 4]);
  expect(list[MAX_CHECKPOINTS - 1]?.checkpointId).toBe(ids[5]);
  const oldest = ids[0];
  const newest = ids[MAX_CHECKPOINTS + 4];
  if (oldest === undefined || newest === undefined) throw new Error("ids missing");
  expect(store.get(oldest)).toBeUndefined(); // pruned — unknown id
  expect(store.get(newest)?.preview).toBe(`m${MAX_CHECKPOINTS + 4}`);
  store.clear();
  expect(store.list()).toEqual([]);
  expect(store.get(newest)).toBeUndefined();
});

test("CheckpointStore.rehydrate respects the cap (newest MAX survive) and deep-copies", () => {
  const entries: CheckpointEntry[] = [];
  for (let i = 0; i < MAX_CHECKPOINTS + 4; i++) {
    entries.push({
      checkpointId: `c${i}`,
      at: "2026-12-23T00:00:00.000Z",
      preview: `m${i}`,
      messages: [userMsg(`m${i}`)],
    });
  }
  const store = new CheckpointStore();
  store.rehydrate(entries); // insertion order, oldest-first
  const list = store.list();
  expect(list.length).toBe(MAX_CHECKPOINTS);
  expect(list[0]?.checkpointId).toBe(`c${MAX_CHECKPOINTS + 3}`); // newest leads
  expect(list[MAX_CHECKPOINTS - 1]?.checkpointId).toBe("c4"); // the 4 oldest pruned
  // deep copy: tampering with a SOURCE entry never touches the store's copies
  const mid = entries[MAX_CHECKPOINTS]; // a survivor (the pruned are c0..c3)
  mid?.messages.push(userMsg("tamper"));
  expect(store.get(`c${MAX_CHECKPOINTS}`)?.messages).toEqual([userMsg(`m${MAX_CHECKPOINTS}`)]);
  expect(list[0]?.messages).toEqual([userMsg(`m${MAX_CHECKPOINTS + 3}`)]);
});

// ── session capture timing ───────────────────────────────────────────────

test("session: a checkpoint precedes every turn — first preview is (empty conversation)", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = makeSession(provider, { checkpoints: true });
  await session.send("hello");
  const list = session.checkpoints();
  expect(list.length).toBe(1);
  expect(list[0]?.preview).toBe("(empty conversation)");
  expect(list[0]?.messages).toEqual([]); // captured BEFORE the user message landed
  // second turn: the snapshot carries the FIRST turn's history — newest-first
  provider.enqueue(mockMessage());
  await session.send("second");
  const list2 = session.checkpoints();
  expect(list2.length).toBe(2);
  expect(list2[0]?.preview).toBe("done"); // the first turn's assistant reply
  expect(list2[0]?.messages).toEqual([userMsg("hello"), asstMsg("done")]);
  expect(list2[1]?.preview).toBe("(empty conversation)");
});

test("session: a malformed attachment send captures nothing (fail-closed before mutation)", async () => {
  const provider = new MockProvider();
  const session = makeSession(provider, { checkpoints: true });
  const bad = [{ type: "image" }] as unknown as Anthropic.Beta.BetaImageBlockParam[];
  await expect(session.send("hi", undefined, undefined, bad)).rejects.toThrow(/attachments/);
  expect(session.checkpoints()).toEqual([]);
  expect(session.messages).toEqual([]);
});

// ── rewind ───────────────────────────────────────────────────────────────

test("session: rewind restores the captured state, is reversible, and fails closed on unknown ids", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = makeSession(provider, { checkpoints: true });
  await session.send("hello");
  const first = session.checkpoints()[0];
  provider.enqueue(mockMessage());
  await session.send("second");
  expect(session.messages.length).toBe(4);
  const list = session.checkpoints();
  const second = list[0]; // newest-first
  expect(list.length).toBe(2);
  expect(second).toBeDefined();
  if (first === undefined || second === undefined) throw new Error("checkpoints missing");

  // rewind to the first checkpoint — back to the empty state
  session.rewindToCheckpoint(first.checkpointId);
  expect(session.messages).toEqual([]);
  // reversible: the checkpoint stayed in the store — rewind again to the same id
  session.rewindToCheckpoint(first.checkpointId);
  expect(session.messages).toEqual([]);
  // and forward again: the second checkpoint still restores the first turn
  session.rewindToCheckpoint(second.checkpointId);
  expect(session.messages).toEqual([userMsg("hello"), asstMsg("done")]);
  // unknown id fails closed — the history is untouched
  expect(() => session.rewindToCheckpoint("nope")).toThrow(/unknown checkpoint 'nope'/);
  expect(session.messages.length).toBe(2);
  // a session without the enablement refuses (R8)
  const plain = makeSession(new MockProvider());
  expect(() => plain.rewindToCheckpoint("x")).toThrow(/not enabled/);
  expect(plain.checkpoints()).toEqual([]);
});

test("session: reset clears the checkpoint store (R7)", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = makeSession(provider, { checkpoints: true });
  await session.send("hello");
  expect(session.checkpoints().length).toBe(1);
  session.reset();
  expect(session.checkpoints()).toEqual([]);
  expect(session.messages).toEqual([]);
});

// ── persistence ──────────────────────────────────────────────────────────

test("session: persist=false keeps checkpoints in memory — no log events written", async () => {
  const dir = freshDir("no-persist-");
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = new ChatSession({ provider, cwd: dir, checkpoints: true }); // persist unset
  await session.send("hello");
  expect(session.checkpoints().length).toBe(1);
  expect(existsSync(join(dir, ".shepherd", "sessions"))).toBe(false);
});

test("session log round-trip: checkpoints + rewind reconstruct via loadSession (R5)", async () => {
  const dir = freshDir("roundtrip-");
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = new ChatSession({ provider, cwd: dir, persist: true, checkpoints: true });
  await session.send("hello");
  const cp1 = session.checkpoints()[0];
  provider.enqueue(mockMessage());
  await session.send("second");
  const cp2 = session.checkpoints()[0];
  if (cp1 === undefined || cp2 === undefined) throw new Error("checkpoints missing");
  session.rewindToCheckpoint(cp1.checkpointId);

  const loaded = loadSession(dir, session.sessionId);
  expect(loaded).not.toBeNull();
  expect(loaded?.messages).toEqual([]); // rewound to the empty pre-turn state
  // insertion order (oldest-first), the same cap the store enforces
  expect(loaded?.checkpoints.length).toBe(2);
  expect(loaded?.checkpoints[0]?.checkpointId).toBe(cp1.checkpointId);
  expect(loaded?.checkpoints[0]?.preview).toBe("(empty conversation)");
  expect(loaded?.checkpoints[1]?.checkpointId).toBe(cp2.checkpointId);
  expect(loaded?.checkpoints[1]?.messages).toEqual([userMsg("hello"), asstMsg("done")]);
  // the rewound checkpoint stays rewritable — a resumed session can rewind again
  const resumed = makeSession(new MockProvider(), {
    checkpoints: true,
    resumeFrom: { sessionId: session.sessionId, messages: loaded?.messages ?? [], checkpoints: loaded?.checkpoints ?? [] },
  });
  resumed.rewindToCheckpoint(cp1.checkpointId);
  expect(resumed.messages).toEqual([]);
});

test("log replay fails closed on a rewind marker naming an unknown checkpoint", () => {
  const dir = freshDir("bad-rewind-");
  const at = "2026-12-23T00:00:00.000Z";
  appendSessionEvent(dir, "s1", { type: "message", message: userMsg("hi"), at });
  appendSessionEvent(dir, "s1", { type: "session.rewind", checkpointId: "ghost", at });
  expect(() => loadSession(dir, "s1")).toThrow(/unknown checkpoint 'ghost'/);
});

test("log replay: a checkpoint snapshot survives a later compaction — rewind restores the pre-compaction state", () => {
  const dir = freshDir("compact-interaction-");
  const at = "2026-12-23T00:00:00.000Z";
  appendSessionEvent(dir, "s1", { type: "message", message: userMsg("long task"), at });
  appendSessionEvent(dir, "s1", { type: "session.checkpoint", checkpointId: "cp-1", preview: "long task", at });
  appendSessionEvent(dir, "s1", {
    type: "session.compact",
    messages: [userMsg("[compacted]")],
    at,
  });
  appendSessionEvent(dir, "s1", { type: "session.rewind", checkpointId: "cp-1", at });
  const loaded = loadSession(dir, "s1");
  expect(loaded?.messages).toEqual([userMsg("long task")]);
  expect(loaded?.checkpoints[0]?.messages).toEqual([userMsg("long task")]);
});

// ── resume rehydration + non-enabled sessions ────────────────────────────

test("resume rehydration: checkpoints ride into the resumed session, newest-first, capped (R6)", () => {
  const provider = new MockProvider();
  const source = new CheckpointStore();
  const ids: string[] = [];
  for (let i = 0; i < MAX_CHECKPOINTS + 3; i++) {
    ids.push(source.capture([userMsg(`m${i}`)]).checkpointId);
  }
  // insertion order (oldest-first) — what loadSession reconstructs
  const insertionOrder = source.list().reverse();
  const session = makeSession(provider, {
    checkpoints: true,
    resumeFrom: { sessionId: "resumed", messages: [userMsg("old")], checkpoints: insertionOrder },
  });
  const list = session.checkpoints();
  expect(list.length).toBe(MAX_CHECKPOINTS);
  expect(list[0]?.checkpointId).toBe(ids[MAX_CHECKPOINTS + 2]); // newest leads
  expect(list[MAX_CHECKPOINTS - 1]?.checkpointId).toBe(ids[3]); // the 3 oldest pruned
  // deep-copy isolation: tampering with the loaded entries never touches the store
  insertionOrder[0]?.messages.push(userMsg("tamper"));
  expect(list[MAX_CHECKPOINTS - 1]?.messages).toEqual([userMsg("m3")]);
});

test("a session without the enablement never captures — logs stay free of checkpoint events (R8/A6)", async () => {
  const dir = freshDir("no-enable-");
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  // the print/task-runner shape: persist on, checkpoints unset
  const session = new ChatSession({ provider, cwd: dir, persist: true });
  await session.send("hello");
  expect(session.checkpoints()).toEqual([]);
  expect(() => session.rewindToCheckpoint("x")).toThrow(/not enabled/);
  const raw = readFileSync(join(sessionsDir(dir), `${session.sessionId}.jsonl`), "utf8");
  expect(raw).not.toContain("session.checkpoint");
  expect(raw).not.toContain("session.rewind");
  expect(raw).toContain("session.start");
  expect(raw).toContain('"message"');
});