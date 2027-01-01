import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatSession } from "../src/chat/session";
import { MockProvider, mockMessage } from "./mockProvider";
import { tddMandate } from "../src/chat/prompt";

const root = mkdtempSync(join(tmpdir(), "shepherd-tdd-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("tddMandate returns null when tdd is undefined", () => {
  expect(tddMandate(undefined)).toBeNull();
});

test("tddMandate returns null when tdd is disabled", () => {
  expect(tddMandate({ enabled: false })).toBeNull();
});

test("tddMandate returns mandate text when tdd is enabled", () => {
  const mandate = tddMandate({ enabled: true });
  expect(mandate).not.toBeNull();
  expect(mandate).toContain("TDD");
  expect(mandate).toContain("Tests-first");
});

test("tddMandate contains the three TDD workflow rules", () => {
  const mandate = tddMandate({ enabled: true });
  expect(mandate).toContain("Tests-first");
  expect(mandate).toContain("Code to pass");
  expect(mandate).toContain("Fix code, not tests");
});

// ── session assembly (spec tdd-mode) — the mandate rides the turn system ──

test("the TDD mandate rides the chat system prompt when tdd is enabled", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = new ChatSession({ provider, cwd: root, tdd: { enabled: true } });
  await session.send("hi");
  const system = provider.stepCalls[0]?.system ?? "";
  expect(system).toContain("# TDD workflow (enforced in this workspace)");
  expect(system).toContain("Tests-first");
  expect(system).toContain("Fix code, not tests");
});

test("a TDD-off workspace keeps the plain prompt — no TDD language", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const session = new ChatSession({ provider, cwd: root });
  await session.send("hi");
  const system = provider.stepCalls[0]?.system ?? "";
  expect(system).not.toContain("# TDD workflow");
  expect(system).not.toContain("Tests-first");
});