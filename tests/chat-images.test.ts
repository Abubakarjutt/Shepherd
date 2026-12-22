/**
 * C3 multimodal — the session.send() attachment seam (spec R1): images ride
 * AHEAD of the text in the user message, malformed blocks fail closed BEFORE
 * any mutation (history, guards, and compaction untouched — the provider is
 * never called), and attachment blocks round-trip verbatim through JSONL
 * persistence. ALL mocks; no live API calls.
 */
import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { ChatSession } from "../src/chat/session";
import type { ChatSessionOptions } from "../src/chat/session";
import { loadSession } from "../src/chat/persistence";
import { AttachmentError } from "../src/chat/images";
import { MockProvider, mockMessage } from "./mockProvider";

const root = mkdtempSync(join(tmpdir(), "shepherd-chat-images-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function makeSession(provider: MockProvider, overrides: Partial<ChatSessionOptions> = {}): ChatSession {
  return new ChatSession({ provider, cwd: root, ...overrides });
}

type ImageBlock = Anthropic.Beta.BetaImageBlockParam;
type MediaType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

/** A well-formed base64 image block for the seam tests. */
const img = (mediaType: MediaType, data: string): ImageBlock => ({
  type: "image",
  source: { type: "base64", media_type: mediaType, data },
});

const png = (data: string): ImageBlock => img("image/png", data);
const jpeg = (data: string): ImageBlock => img("image/jpeg", data);

test("send with attachments: images ride ahead of the text, queue order preserved", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = makeSession(provider);
  const blocks = [png("AAAA"), jpeg("BBBB")];
  const result = await session.send("look at this", undefined, undefined, blocks);
  expect(result.status).toBe("completed");
  const user = session.messages[0];
  expect(user?.role).toBe("user");
  const content = user?.content;
  if (!Array.isArray(content)) throw new Error("expected block-array content");
  expect(content).toHaveLength(3);
  // Anthropic's documented order: images first, text last.
  expect(content[0]).toEqual(png("AAAA"));
  expect(content[1]).toEqual(jpeg("BBBB"));
  expect(content[2]).toEqual({ type: "text", text: "look at this" });
});

test("send with attachments: the provider receives the blocks intact", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = makeSession(provider);
  const blocks = [png("AAAA"), png("CCCC")];
  await session.send("compare", undefined, undefined, blocks);
  const step = provider.stepCalls[0];
  const sentContent = step?.messages[0]?.content;
  if (!Array.isArray(sentContent)) throw new Error("expected block-array content");
  expect(sentContent).toHaveLength(3);
  expect(sentContent[0]).toEqual(blocks[0]);
  expect(sentContent[1]).toEqual(blocks[1]);
  expect(sentContent[2]).toEqual({ type: "text", text: "compare" });
});

test("send without attachments: content stays the plain string (every existing call site unchanged)", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = makeSession(provider);
  await session.send("hi");
  expect(session.messages[0]?.content).toBe("hi");
});

test("send with an EMPTY attachment array: content stays the plain string", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = makeSession(provider);
  await session.send("hi", undefined, undefined, []);
  expect(session.messages[0]?.content).toBe("hi");
});

test("send fails closed on malformed attachments — history untouched, provider never called", async () => {
  const provider = new MockProvider();
  const session = makeSession(provider);
  const before = session.messages.length;
  let caught: unknown = null;
  try {
    await session.send("hi", undefined, undefined, [{ type: "text", text: "not an image" } as unknown as ImageBlock]);
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(AttachmentError);
  expect((caught as Error).name).toBe("AttachmentError");
  expect((caught as Error).message).toContain("attachments[0]");
  // Fail-closed: no user message pushed, no provider call.
  expect(session.messages.length).toBe(before);
  expect(provider.stepCalls.length).toBe(0);
});

test("send fails closed mid-queue: the FIRST violation is reported, nothing is pushed", async () => {
  const provider = new MockProvider();
  const session = makeSession(provider);
  const blocks = [png("AAAA"), { type: "image", source: { type: "base64", media_type: "image/bmp", data: "x" } } as unknown as ImageBlock];
  let caught: unknown = null;
  try {
    await session.send("hi", undefined, undefined, blocks);
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(AttachmentError);
  expect((caught as Error).message).toContain("attachments[1]");
  expect(session.messages.length).toBe(0);
  expect(provider.stepCalls.length).toBe(0);
});

test("attachments round-trip through JSONL persistence verbatim", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = makeSession(provider, { persist: true });
  const blocks = [png("AAAA"), jpeg("BBBB")];
  await session.send("look", undefined, undefined, blocks);
  const loaded = loadSession(root, session.sessionId);
  expect(loaded?.messages.length).toBe(2);
  const user = loaded?.messages[0];
  expect(user?.role).toBe("user");
  const content = user?.content;
  if (!Array.isArray(content)) throw new Error("expected block-array content");
  expect(content).toHaveLength(3);
  expect(content[0]).toEqual(blocks[0]);
  expect(content[1]).toEqual(blocks[1]);
  expect(content[2]).toEqual({ type: "text", text: "look" });
  // A second send sees the image history: [user(imgs), assistant, user("again")].
  provider.enqueue(mockMessage());
  await session.send("again");
  const step = provider.stepCalls[1];
  expect(step?.messages.length).toBe(3);
  const persistedUser = step?.messages[0]?.content;
  if (!Array.isArray(persistedUser)) throw new Error("expected block-array content");
  expect(persistedUser[0]).toEqual(blocks[0]);
  expect(persistedUser[2]).toEqual({ type: "text", text: "look" });
});