/**
 * Session retro tests — thesis implication 6 (the learning loop): persisted
 * sessions produce a structured cross-session artifact. ALL mocks; sessions
 * are seeded through appendSessionEvent and the model is a MockProvider —
 * no API is called.
 *
 * Covers: complete retros written with metadata header, fail-closed on
 * missing sections (incomplete retros are NOT written), no-session / unknown
 * session, digest capping + thinking-block exclusion, the facts-only system
 * prompt reaching the model, and provider-error mapping.
 */

import { test, expect, afterAll } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { RETRO_SECTIONS, buildDigest, retrosDir, runRetro } from "../src/loop/retro";
import { defaultConfig } from "../src/config";
import { appendSessionEvent } from "../src/chat/persistence";
import { ProviderError } from "../src/providers";
import { MockProvider, mockMessage } from "./mockProvider";
import type { ShepherdConfig } from "../src/types";

const config: ShepherdConfig = {
  ...defaultConfig(),
  sandbox: { mode: "local", network: "none" },
  fixLoop: { enabled: true, maxIterations: 2, loopWindow: 10, loopMaxRepeats: 5 },
  permissions: [],
};

const cwd = mkdtempSync(join(tmpdir(), "shepherd-retro-"));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

const at = "2026-12-20T00:00:00.000Z";
const userMsg = (text: string): Anthropic.Beta.BetaMessageParam => ({ role: "user", content: text });
const asstMsg = (text: string): Anthropic.Beta.BetaMessageParam => ({
  role: "assistant",
  content: [{ type: "text", text, citations: null }],
});

/** Seed a two-message session so loadSession/listSessions see it. */
function seedSession(sessionId: string): void {
  appendSessionEvent(cwd, sessionId, {
    type: "session.start",
    sessionId,
    runId: `run_${sessionId}`,
    provider: "mock",
    model: "claude-opus-5-5",
    cwd,
    at,
  });
  appendSessionEvent(cwd, sessionId, { type: "message", message: userMsg("fix the failing test"), at });
  appendSessionEvent(cwd, sessionId, { type: "message", message: asstMsg("Fixed the null check; tests pass."), at });
}

function retroMessage(text: string): ReturnType<typeof mockMessage> {
  return mockMessage({ content: [{ type: "text", text, citations: null }] });
}

const fullRetro = `## What happened
Goal: fix the failing test. Added a null guard in parseConfig; tests pass now.

## What failed
The tests stage failed with exit code 1 before the fix.

## Root causes
A missing null guard let parseConfig crash on empty input.

## Skill proposals
none

## Environment fixes
Add a typecheck gate stage so config errors surface before tests run.`;

test("complete retro is written with a metadata header", async () => {
  seedSession("sess_complete");
  const provider = new MockProvider();
  provider.enqueue(retroMessage(fullRetro));
  const result = await runRetro({ provider, cwd, config, sessionId: "sess_complete" });
  expect(result.status).toBe("complete");
  expect(result.sessionId).toBe("sess_complete");
  expect(result.messageCount).toBe(2);
  expect(result.filePath).toBeDefined();
  expect(result.filePath?.startsWith(retrosDir(cwd))).toBe(true);
  const written = readFileSync(result.filePath!, "utf8");
  expect(written).toContain("# Session retro — sess_complete");
  expect(written).toContain("provider: mock");
  expect(written).toContain("messages: 2");
  expect(written).toContain("## Skill proposals");
  expect(written).toContain("## Environment fixes");
  // The facts-only system prompt and the digest reach the model.
  const step = provider.stepCalls[0];
  expect(step?.system).toContain("Do not invent failures");
  expect(step?.system).toContain("five section headings");
  expect(JSON.stringify(step?.messages)).toContain("fix the failing test");
  expect(JSON.stringify(step?.messages)).toContain("Fixed the null check");
});

test("incomplete retro fails closed — not written, sections reported", async () => {
  seedSession("sess_partial");
  const partial = fullRetro
    .replace("## Skill proposals\nnone", "")
    .replace("## Environment fixes\nAdd a typecheck gate stage so config errors surface before tests run.", "");
  const provider = new MockProvider();
  provider.enqueue(retroMessage(partial));
  const result = await runRetro({ provider, cwd, config, sessionId: "sess_partial" });
  expect(result.status).toBe("incomplete");
  expect(result.missingSections).toEqual(["Skill proposals", "Environment fixes"]);
  expect(result.text).toBe(partial);
  // Fail closed: no artifact on disk for an incomplete retro (the dir may
  // exist from the complete-test above — check for this session's file only).
  const files = existsSync(retrosDir(cwd)) ? readdirSync(retrosDir(cwd)) : [];
  expect(files.some((f) => f.includes("sess_partial"))).toBe(false);
});

test("all five section headings are required", () => {
  expect(RETRO_SECTIONS).toEqual([
    "What happened",
    "What failed",
    "Root causes",
    "Skill proposals",
    "Environment fixes",
  ]);
});

test("empty workspace has no session to retro", async () => {
  const emptyCwd = mkdtempSync(join(tmpdir(), "shepherd-retro-empty-"));
  try {
    const provider = new MockProvider();
    const result = await runRetro({ provider, cwd: emptyCwd, config });
    expect(result.status).toBe("no-session");
    expect(provider.stepCalls.length).toBe(0); // no model call without a session
  } finally {
    rmSync(emptyCwd, { recursive: true, force: true });
  }
});

test("explicit unknown session id fails with a reason", async () => {
  const provider = new MockProvider();
  const result = await runRetro({ provider, cwd, config, sessionId: "missing_session" });
  expect(result.status).toBe("no-session");
  expect(result.reason).toContain("not found");
  expect(provider.stepCalls.length).toBe(0);
});

test("digest is capped and excludes thinking blocks", () => {
  const huge = buildDigest([userMsg("x".repeat(60_000))]);
  expect(huge).toContain("digest truncated");
  expect(huge.length).toBeLessThan(41_000);

  const withThinking = buildDigest([
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "internal reasoning that must not leak", signature: "sig" },
        { type: "text", text: "visible output", citations: null },
      ],
    },
  ]);
  expect(withThinking).not.toContain("internal reasoning");
  expect(withThinking).toContain("visible output");

  const toolDigest = buildDigest([
    {
      role: "assistant",
      content: [
        { type: "tool_use", id: "t1", name: "bash", input: { command: "bun run test" } },
        { type: "tool_result", tool_use_id: "t1", content: "all tests pass", is_error: false },
      ],
    },
  ]);
  expect(toolDigest).toContain("tool_use bash");
  expect(toolDigest).toContain("tool_result ok: all tests pass");
});

test("provider error maps to failed without writing an artifact", async () => {
  seedSession("sess_err");
  const provider = new MockProvider();
  provider.enqueueError(new ProviderError("authentication", "bad key"));
  const result = await runRetro({ provider, cwd, config, sessionId: "sess_err" });
  expect(result.status).toBe("failed");
  expect(result.reason).toContain("provider-error");
  // No artifact written for a failed turn.
  const files = existsSync(retrosDir(cwd)) ? readdirSync(retrosDir(cwd)) : [];
  expect(files.some((f) => f.includes("sess_err"))).toBe(false);
});
