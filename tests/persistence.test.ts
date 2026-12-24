/**
 * M6 session-persistence tests — append-only JSONL logs, replay after
 * reset/compact/fork markers, loud corruption failures, newest-first listing.
 * All filesystem work in a temp tree.
 */
import { test, expect, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import {
  appendSessionEvent,
  listSessions,
  loadSession,
  sessionsDir,
} from "../src/chat/persistence";

const root = mkdtempSync(join(tmpdir(), "shepherd-persist-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const at = "2026-12-16T00:00:00.000Z";
const userMsg = (text: string): Anthropic.Beta.BetaMessageParam => ({ role: "user", content: text });
const asstMsg = (text: string): Anthropic.Beta.BetaMessageParam => ({
  role: "assistant",
  content: [{ type: "text", text, citations: null }],
});

test("append + load round-trips start meta and messages", () => {
  const cwd = join(root, "roundtrip");
  mkdirSync(cwd, { recursive: true });
  appendSessionEvent(cwd, "s1", {
    type: "session.start", sessionId: "s1", runId: "r1", provider: "anthropic", model: "claude-opus-5-5", cwd, at,
  });
  appendSessionEvent(cwd, "s1", { type: "message", message: userMsg("hi"), at });
  appendSessionEvent(cwd, "s1", { type: "message", message: asstMsg("hello"), at });

  const loaded = loadSession(cwd, "s1");
  expect(loaded?.sessionId).toBe("s1");
  expect(loaded?.provider).toBe("anthropic");
  expect(loaded?.model).toBe("claude-opus-5-5");
  expect(loaded?.messages.length).toBe(2);
  expect(loaded?.messages[0]).toEqual(userMsg("hi"));
});

test("loadSession returns null for a missing log", () => {
  const cwd = join(root, "missing");
  mkdirSync(cwd, { recursive: true });
  expect(loadSession(cwd, "nope")).toBeNull();
});

test("replay resumes after the LAST session.reset marker", () => {
  const cwd = join(root, "reset");
  mkdirSync(cwd, { recursive: true });
  appendSessionEvent(cwd, "s2", { type: "session.start", sessionId: "s2", runId: "r", provider: "p", model: "m", cwd, at });
  appendSessionEvent(cwd, "s2", { type: "message", message: userMsg("old"), at });
  appendSessionEvent(cwd, "s2", { type: "session.reset", at });
  appendSessionEvent(cwd, "s2", { type: "message", message: userMsg("new"), at });

  const loaded = loadSession(cwd, "s2");
  expect(loaded?.messages).toEqual([userMsg("new")]);
});

test("turn.end markers are ignored by replay — even malformed ones never fail it", () => {
  const cwd = join(root, "turn-end");
  mkdirSync(cwd, { recursive: true });
  appendSessionEvent(cwd, "s-te", { type: "session.start", sessionId: "s-te", runId: "r", provider: "p", model: "m", cwd, at });
  appendSessionEvent(cwd, "s-te", { type: "message", message: userMsg("q"), at });
  appendSessionEvent(cwd, "s-te", { type: "turn.end", status: "completed", at });
  appendSessionEvent(cwd, "s-te", { type: "message", message: asstMsg("a"), at });
  appendSessionEvent(cwd, "s-te", { type: "turn.end", status: "provider-error", reason: "provider error (api): boom", at });

  const loaded = loadSession(cwd, "s-te");
  expect(loaded?.messages).toEqual([userMsg("q"), asstMsg("a")]);

  // Malformed markers (missing status, garbage fields) are ignored too —
  // turn.end carries no replay state, so it never feeds the fail-closed
  // validation the state-carrying markers require.
  const rawCwd = join(root, "turn-end-raw");
  mkdirSync(sessionsDir(rawCwd), { recursive: true });
  writeFileSync(
    join(sessionsDir(rawCwd), "x.jsonl"),
    [
      `{"type":"session.start","sessionId":"x","runId":"r","provider":"p","model":"m","cwd":"${rawCwd}","at":"${at}"}`,
      `{"type":"turn.end","at":"${at}"}`, // no status at all
      `{"type":"message","message":{"role":"user","content":"q"},"at":"${at}"}`,
      `{"type":"turn.end","status":"nonsense","reason":123,"at":"${at}"}`, // garbage fields
    ].join("\n") + "\n",
  );
  expect(loadSession(rawCwd, "x")?.messages).toEqual([userMsg("q")]);
});

test("session.compact marker replaces the replayed history", () => {
  const cwd = join(root, "compact");
  mkdirSync(cwd, { recursive: true });
  appendSessionEvent(cwd, "s3", { type: "session.start", sessionId: "s3", runId: "r", provider: "p", model: "m", cwd, at });
  appendSessionEvent(cwd, "s3", { type: "message", message: userMsg("lots"), at });
  appendSessionEvent(cwd, "s3", { type: "message", message: asstMsg("of history"), at });
  const replacement = [userMsg("[Compacted conversation summary] …")];
  appendSessionEvent(cwd, "s3", { type: "session.compact", messages: replacement, at });
  appendSessionEvent(cwd, "s3", { type: "message", message: asstMsg("post-compaction reply"), at });

  const loaded = loadSession(cwd, "s3");
  expect(loaded?.messages).toEqual([...replacement, asstMsg("post-compaction reply")]);
});

test("session.fork marker replaces the replayed history (self-contained fork log)", () => {
  const cwd = join(root, "fork");
  mkdirSync(cwd, { recursive: true });
  appendSessionEvent(cwd, "fork-1", { type: "session.start", sessionId: "fork-1", runId: "r", provider: "p", model: "m", cwd, at });
  const carried = [userMsg("parent turn"), asstMsg("parent reply")];
  appendSessionEvent(cwd, "fork-1", { type: "session.fork", parentId: "parent-1", messages: carried, at });
  appendSessionEvent(cwd, "fork-1", { type: "message", message: asstMsg("fork reply"), at });

  const loaded = loadSession(cwd, "fork-1");
  expect(loaded?.messages).toEqual([...carried, asstMsg("fork reply")]);
});

test("post-fork checkpoint marker snapshots the post-fork history", () => {
  const cwd = join(root, "fork-cp");
  mkdirSync(cwd, { recursive: true });
  appendSessionEvent(cwd, "fork-2", { type: "session.start", sessionId: "fork-2", runId: "r", provider: "p", model: "m", cwd, at });
  appendSessionEvent(cwd, "fork-2", { type: "session.fork", parentId: "parent-2", messages: [userMsg("carried")], at });
  appendSessionEvent(cwd, "fork-2", { type: "message", message: asstMsg("post-fork"), at });
  appendSessionEvent(cwd, "fork-2", { type: "session.checkpoint", checkpointId: "cp-fork", preview: "post-fork", at });

  const loaded = loadSession(cwd, "fork-2");
  expect(loaded?.checkpoints.length).toBe(1);
  expect(loaded?.checkpoints[0]?.messages).toEqual([userMsg("carried"), asstMsg("post-fork")]);
});

test("corrupt session.fork markers fail loudly", () => {
  const cases: Array<[string, string, RegExp]> = [
    ["fork-no-parent", `{"type":"session.fork","messages":[],"at":"${at}"}\n`, /session\.fork missing parentId/],
    ["fork-empty-parent", `{"type":"session.fork","parentId":"","messages":[],"at":"${at}"}\n`, /session\.fork missing parentId/],
    ["fork-no-messages", `{"type":"session.fork","parentId":"p1","at":"${at}"}\n`, /session\.fork messages must be an array/],
    ["fork-bad-messages", `{"type":"session.fork","parentId":"p1","messages":"nope","at":"${at}"}\n`, /session\.fork messages must be an array/],
  ];
  for (const [name, content, pattern] of cases) {
    const cwd = join(root, name);
    mkdirSync(sessionsDir(cwd), { recursive: true });
    writeFileSync(join(sessionsDir(cwd), "x.jsonl"), content);
    expect(() => loadSession(cwd, "x")).toThrow(pattern);
  }
});

test("corrupted lines fail loudly", () => {
  const cwd = join(root, "corrupt");
  mkdirSync(sessionsDir(cwd), { recursive: true });
  writeFileSync(join(sessionsDir(cwd), "bad.jsonl"), `{"type":"session.start"}\nnot json\n`);
  expect(() => loadSession(cwd, "bad")).toThrow(/corrupt/);

  const noType = join(root, "notype");
  mkdirSync(sessionsDir(noType), { recursive: true });
  writeFileSync(join(sessionsDir(noType), "x.jsonl"), `{"foo":1}\n`);
  expect(() => loadSession(noType, "x")).toThrow(/missing event type/);

  const unknownType = join(root, "unknown");
  mkdirSync(sessionsDir(unknownType), { recursive: true });
  writeFileSync(join(sessionsDir(unknownType), "y.jsonl"), `{"type":"mystery"}\n`);
  expect(() => loadSession(unknownType, "y")).toThrow(/unknown event type/);
});

test("session ids are filesystem-safe — traversal ids are rejected", () => {
  const cwd = join(root, "ids");
  mkdirSync(cwd, { recursive: true });
  expect(() => loadSession(cwd, "../evil")).toThrow(/invalid session id/);
  expect(() => appendSessionEvent(cwd, "a/b", { type: "session.reset", at })).toThrow(/invalid session id/);
});

test("listSessions: newest-first, counts messages after reset, skips corrupt logs", () => {
  const cwd = join(root, "listing");
  mkdirSync(cwd, { recursive: true });
  const dir = sessionsDir(cwd);
  mkdirSync(dir, { recursive: true });

  const write = (id: string, events: object[], mtime: Date): void => {
    const file = join(dir, `${id}.jsonl`);
    writeFileSync(file, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
    utimesSync(file, mtime, mtime); // deterministic ordering (same-ms writes tie)
  };
  const minuteAgo = new Date(Date.now() - 60_000);
  write("old", [
    { type: "session.start", sessionId: "old", runId: "r", provider: "anthropic", model: "claude-opus-5-5", cwd, at },
    { type: "message", message: userMsg("q"), at },
  ], minuteAgo);
  write("new", [
    { type: "session.start", sessionId: "new", runId: "r", provider: "openai", model: "gpt-x", cwd, at },
    { type: "message", message: userMsg("a"), at },
    { type: "message", message: asstMsg("b"), at },
    { type: "session.reset", at },
    { type: "message", message: userMsg("c"), at },
  ], new Date());
  writeFileSync(join(dir, "broken.jsonl"), "{corrupt}\n");
  writeFileSync(join(dir, "notes.txt"), "ignored");

  const list = listSessions(cwd);
  expect(list.map((s) => s.sessionId)).toEqual(["new", "old"]); // broken skipped, .txt ignored
  expect(list[0]?.messageCount).toBe(1); // after the reset marker
  expect(list[0]?.provider).toBe("openai");
  expect(list[0]?.model).toBe("gpt-x");
  expect(list[1]?.messageCount).toBe(1);
  expect(list[1]?.provider).toBe("anthropic");

  // mtime ordering is real: touch "old" newer and re-list.
  const future = new Date(Date.now() + 5_000);
  utimesSync(join(dir, "old.jsonl"), future, future);
  const reordered = listSessions(cwd);
  expect(reordered.map((s) => s.sessionId)).toEqual(["old", "new"]);
});

test("listSessions on a missing dir → []", () => {
  expect(listSessions(join(root, "no-sessions-dir"))).toEqual([]);
});