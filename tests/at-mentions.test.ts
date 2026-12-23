/**
 * C10 @-mentions — strict token syntax, workspace-confined never-throws
 * resolution, byte-identical expansion without mentions, fail-closed
 * MentionError at the session seam (history/checkpoints/provider untouched),
 * git-aware hint enumeration with a bounded walk fallback, JSONL verbatim
 * round-trip, and the task-runner mention-error needs-human route.
 * ALL mocks; no live API calls.
 */
import { test, expect, afterAll } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatSession } from "../src/chat/session";
import type { ChatSessionOptions } from "../src/chat/session";
import { loadSession } from "../src/chat/persistence";
import {
  MentionError,
  MENTION_MAX_BYTES,
  parseMentions,
  lastAtToken,
  replaceTrailingToken,
  resolveMention,
  expandMentions,
  listMentionCandidates,
} from "../src/chat/mentions";
import { MockProvider, mockMessage } from "./mockProvider";
import { defaultConfig } from "../src/config";
import { runAutonomousTask } from "../src/chat/taskRunner";

const base = mkdtempSync(join(tmpdir(), "shepherd-mentions-"));
const ws = join(base, "ws");
const gitDir = mkdtempSync(join(tmpdir(), "shepherd-mentions-git-"));
const plainDir = mkdtempSync(join(tmpdir(), "shepherd-mentions-plain-"));
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
  rmSync(gitDir, { recursive: true, force: true });
  rmSync(plainDir, { recursive: true, force: true });
});

const NOTES = "first line\nsecond line";
const DEEP = "deep content";

mkdirSync(ws, { recursive: true });
writeFileSync(join(ws, "notes.txt"), NOTES);
mkdirSync(join(ws, "sub"));
writeFileSync(join(ws, "sub", "deep.txt"), DEEP);
writeFileSync(join(base, "outside.txt"), "outside the workspace");
symlinkSync(base, join(ws, "link"));
writeFileSync(join(ws, "binary.bin"), Buffer.from([0x61, 0x00, 0x62]));
writeFileSync(join(ws, "big.txt"), "a".repeat(MENTION_MAX_BYTES + 1));

function makeSession(provider: MockProvider, overrides: Partial<ChatSessionOptions> = {}): ChatSession {
  return new ChatSession({ provider, cwd: ws, ...overrides });
}

// ── Strict token syntax (R1) ────────────────────────────────────────────

test("parseMentions: bare @ and mid-token @ are NOT mentions; tokens are literal", () => {
  expect(parseMentions("ping @ host")).toEqual([]);
  expect(parseMentions("email alex@host.com today")).toEqual([]);
  expect(parseMentions("see @notes.txt now")).toEqual(["@notes.txt"]);
  expect(parseMentions("@a @b @a")).toEqual(["@a", "@b", "@a"]); // duplicates kept, order preserved
  expect(parseMentions("@notes.txt,")).toEqual(["@notes.txt,"]); // punctuation is part of the token
  expect(parseMentions("no mentions here")).toEqual([]);
  expect(parseMentions("")).toEqual([]);
});

test("lastAtToken: only a trailing @token counts", () => {
  expect(lastAtToken("check @notes.txt")).toBe("@notes.txt");
  expect(lastAtToken("check @")).toBeNull(); // bare @ — nothing after it
  expect(lastAtToken("check notes.txt")).toBeNull();
  expect(lastAtToken("@notes.txt done")).toBeNull(); // trailing token is plain text
  expect(lastAtToken("")).toBeNull();
  expect(lastAtToken("@a @b")).toBe("@b");
});

test("replaceTrailingToken: replaces ONLY the trailing token, keeps the @, adds a space", () => {
  expect(replaceTrailingToken("check @notes", "@notes.txt")).toBe("check @notes.txt ");
  expect(replaceTrailingToken("@a @b", "@b.txt")).toBe("@a @b.txt "); // earlier tokens untouched
  expect(replaceTrailingToken("check notes", "@notes.txt")).toBeNull(); // no trailing @token
  expect(replaceTrailingToken("", "x")).toBeNull();
});

// ── Resolution (R2) ──────────────────────────────────────────────────────

test("resolveMention: ok — workspace-relative relPath + verbatim content", () => {
  const res = resolveMention("@notes.txt", ws);
  if (!res.ok) throw new Error(`expected ok: ${res.error}`);
  expect(res.relPath).toBe("notes.txt");
  expect(res.content).toBe(NOTES);
  // resolveWorkspacePath canonicalizes through the realpath'd root (macOS /var → /private/var).
  expect(res.absPath).toBe(realpathSync(join(ws, "notes.txt")));
  const sub = resolveMention("@sub/deep.txt", ws);
  if (!sub.ok) throw new Error(`expected ok: ${sub.error}`);
  expect(sub.relPath).toBe("sub/deep.txt");
  expect(sub.content).toBe(DEEP);
});

test("resolveMention: missing file, directory, absolute path, escape, symlink escape all fail honestly", () => {
  const missing = resolveMention("@nope.txt", ws);
  expect(missing.ok).toBe(false);
  if (missing.ok) throw new Error("expected failure");
  expect(missing.error).toContain("does not exist");
  expect(missing.error).toContain("@nope.txt");

  const dir = resolveMention("@sub", ws);
  expect(dir.ok).toBe(false);
  if (dir.ok) throw new Error("expected failure");
  expect(dir.error).toContain("not a regular file");

  const abs = resolveMention(`@${join(ws, "notes.txt")}`, ws);
  expect(abs.ok).toBe(false);
  if (abs.ok) throw new Error("expected failure");
  expect(abs.error).toContain("absolute paths are not allowed");

  const escape = resolveMention("@../outside.txt", ws);
  expect(escape.ok).toBe(false);
  if (escape.ok) throw new Error("expected failure");
  expect(escape.error).toContain("escapes the workspace");

  const symlink = resolveMention("@link/outside.txt", ws);
  expect(symlink.ok).toBe(false);
  if (symlink.ok) throw new Error("expected failure");
  expect(symlink.error).toContain("symlink");
});

test("resolveMention: oversized file and binary content are rejected", () => {
  const big = resolveMention("@big.txt", ws);
  expect(big.ok).toBe(false);
  if (big.ok) throw new Error("expected failure");
  expect(big.error).toContain("too large");

  const bin = resolveMention("@binary.bin", ws);
  expect(bin.ok).toBe(false);
  if (bin.ok) throw new Error("expected failure");
  expect(bin.error).toContain("binary");
});

// ── Expansion (R3) ───────────────────────────────────────────────────────

test("expandMentions: no mentions → byte-identical text", () => {
  expect(expandMentions("ping @ host and alex@x.com", ws)).toBe("ping @ host and alex@x.com");
  expect(expandMentions("plain text", ws)).toBe("plain text");
});

test("expandMentions: typed text first, then framed [file:] sections", () => {
  const out = expandMentions("check @notes.txt", ws);
  expect(out).toBe(`check @notes.txt\n\n[file: notes.txt]\n${NOTES}`);
});

test("expandMentions: dedup by resolved path — same file twice attaches once", () => {
  const out = expandMentions("compare @notes.txt ./notes.txt", ws);
  expect(out).toBe(`compare @notes.txt ./notes.txt\n\n[file: notes.txt]\n${NOTES}`);
});

test("expandMentions: sections follow first-occurrence order", () => {
  const out = expandMentions("read @sub/deep.txt then @notes.txt", ws);
  expect(out).toBe(
    `read @sub/deep.txt then @notes.txt\n\n[file: sub/deep.txt]\n${DEEP}\n\n[file: notes.txt]\n${NOTES}`,
  );
});

test("expandMentions: the first unresolvable token throws MentionError", () => {
  let caught: unknown = null;
  try {
    expandMentions("ok @notes.txt bad @nope.txt", ws);
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(MentionError);
  expect((caught as Error).name).toBe("MentionError");
  expect((caught as Error).message).toContain("@nope.txt");
});

// ── Hint enumeration (R6) ────────────────────────────────────────────────

test("listMentionCandidates: git workspace — tracked + untracked listed, ignored excluded", async () => {
  execFileSync("git", ["init", "-q"], { cwd: gitDir });
  writeFileSync(join(gitDir, "tracked.txt"), "t");
  writeFileSync(join(gitDir, ".gitignore"), "ignored.txt\n");
  writeFileSync(join(gitDir, "ignored.txt"), "i");
  execFileSync("git", ["add", "-A"], { cwd: gitDir });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x"], { cwd: gitDir });
  writeFileSync(join(gitDir, "untracked.txt"), "u");
  const listed = await listMentionCandidates(gitDir);
  // .gitignore is itself tracked — git ls-files lists it; ignored.txt never appears.
  expect([...listed].sort()).toEqual([".gitignore", "tracked.txt", "untracked.txt"]);
});

test("listMentionCandidates: from a subdirectory — cwd-relative paths under cwd only", async () => {
  const sub = join(gitDir, "deep", "dir");
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(sub, "here.txt"), "h");
  const listed = await listMentionCandidates(sub);
  expect(listed).toEqual(["here.txt"]); // no repo-root files leak in, paths are cwd-relative
});

test("listMentionCandidates: non-git workspace — bounded sorted walk skips noise dirs", async () => {
  writeFileSync(join(plainDir, "a.txt"), "a");
  mkdirSync(join(plainDir, "sub"));
  writeFileSync(join(plainDir, "sub", "c.txt"), "c");
  mkdirSync(join(plainDir, "node_modules"));
  writeFileSync(join(plainDir, "node_modules", "dep.js"), "d");
  mkdirSync(join(plainDir, "dist"));
  writeFileSync(join(plainDir, "dist", "bundle.js"), "b");
  const listed = await listMentionCandidates(plainDir);
  expect(listed).toEqual(["a.txt", "sub/c.txt"]);
});

// ── Session seam (R4/R5) ─────────────────────────────────────────────────

test("send: the mention-expanded text rides in history AND reaches the provider", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = makeSession(provider);
  await session.send("check @notes.txt");
  const expected = `check @notes.txt\n\n[file: notes.txt]\n${NOTES}`;
  expect(session.messages[0]?.content).toBe(expected);
  const step = provider.stepCalls[0];
  expect(step?.messages[0]?.content).toBe(expected);
});

test("send without mentions: content stays byte-identical (every existing call site unchanged)", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = makeSession(provider);
  await session.send("ping @ host");
  expect(session.messages[0]?.content).toBe("ping @ host");
});

test("send fails closed on an unresolvable mention — history untouched, no checkpoint, provider never called", async () => {
  const provider = new MockProvider();
  const session = makeSession(provider, { persist: true, checkpoints: true });
  let caught: unknown = null;
  try {
    await session.send("check @nope.txt");
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(MentionError);
  expect(session.messages).toHaveLength(0); // no user message pushed
  expect(provider.stepCalls).toHaveLength(0); // provider never called
  const loaded = loadSession(ws, session.sessionId);
  expect(loaded?.checkpoints ?? []).toHaveLength(0); // no checkpoint captured
});

test("send with a mention captures exactly one checkpoint before the turn (seam sits before capture)", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = makeSession(provider, { persist: true, checkpoints: true });
  await session.send("check @notes.txt");
  const loaded = loadSession(ws, session.sessionId);
  expect(loaded?.checkpoints ?? []).toHaveLength(1);
});

test("expanded text round-trips through JSONL persistence verbatim", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = makeSession(provider, { persist: true });
  await session.send("check @notes.txt");
  const loaded = loadSession(ws, session.sessionId);
  const expected = `check @notes.txt\n\n[file: notes.txt]\n${NOTES}`;
  expect(loaded?.messages[0]?.content).toBe(expected);
  expect(loaded?.messages).toHaveLength(2); // user + assistant
});

// ── Task runner route (R5) ───────────────────────────────────────────────

test("task runner: an unresolvable @token in the goal routes mention-error needs-human, provider never called", async () => {
  const provider = new MockProvider();
  const result = await runAutonomousTask({
    config: defaultConfig(),
    provider,
    cwd: ws,
    goal: "read @nope-missing.txt and report",
    headSha: "abc123",
    log: () => {},
    verifyGates: async () => ({ evidence: [], configuredGates: 0 }),
  });
  expect(result.status).toBe("mention-error");
  expect(result.outcome).toBe("needs-human");
  expect(result.reason ?? "").toContain("@nope-missing.txt");
  expect(result.turns).toBe(1); // the attempted turn counts; no continuation happened
  expect(provider.stepCalls).toHaveLength(0); // the provider was never called
});