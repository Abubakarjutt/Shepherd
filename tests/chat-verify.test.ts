import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatSession } from "../src/chat/session";
import { CHAT_SYSTEM_PROMPT } from "../src/chat/prompt";
import { CheckWatch, isCheckCommand } from "../src/chat/unchecked";
import { MockProvider, mockMessage, toolUseBlock } from "./mockProvider";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "verify-"));
  Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("a command that can hide a failure is not a check", () => {
  for (const c of ["bun test || true", "bun test | tail", "bun test; echo ok", "bun test &", "pytest --collect-only", "tsc --version"]) {
    expect(isCheckCommand(c)).toBe(false);
  }
  for (const c of ["bun test 2>&1", "cd app && bun test", "bun run typecheck && bun test"]) {
    expect(isCheckCommand(c)).toBe(true);
  }
});

test("the project's own command counts exactly as configured, and never as a substring", () => {
  const own = "bun test --path-ignore-patterns 'research/**'";
  expect(isCheckCommand(own, [own])).toBe(true);
  expect(isCheckCommand(`echo ${own}`, [own])).toBe(false);
});

test("gate runs count as checks", () => {
  for (const c of ["shepherd gate", "bun run gate", "npm run gate", "pnpm gate", "yarn gate"]) {
    expect(isCheckCommand(c)).toBe(true);
  }
  for (const c of ["shepherd gate --help", "bun run gatekeeper", "echo shepherd gate"]) {
    expect(isCheckCommand(c)).toBe(false);
  }
});

test("a change made through the shell is noticed", () => {
  writeFileSync(join(dir, "old.ts"), "dirty before the turn");
  const watch = new CheckWatch([], dir);
  expect(watch.notice()).toBeUndefined();
  writeFileSync(join(dir, "new.ts"), "x");
  writeFileSync(join(dir, "notes.md"), "prose");
  expect(watch.notice()).toBe("unchecked: no test, typecheck or build ran after editing new.ts");
  watch.saw("run_command", { command: "bun test" }, "exit code: 0\n", false);
  expect(watch.notice()).toBeUndefined();
});

const text = (t: string) => mockMessage({ content: [{ type: "text", text: t, citations: null }] });
const write = (path: string) =>
  mockMessage({ stop_reason: "tool_use", content: [toolUseBlock(path, "write_file", { path, content: "x" })] });

function session(provider: MockProvider, verify: boolean): ChatSession {
  return new ChatSession({
    provider,
    cwd: dir,
    checkCommands: ["test -f fixed.ts"],
    verify,
    permissions: [{ action: "run_command", resource: "test -f fixed.ts", effect: "allow" }],
  });
}

test("a failing check goes back to the model, and the turn ends once it passes", async () => {
  const provider = new MockProvider();
  provider.enqueue(write("a.ts"));
  provider.enqueue(text("done"));
  provider.enqueue(write("fixed.ts"));
  provider.enqueue(text("now done"));
  const result = await session(provider, true).send("go");
  expect(result.replyText).toContain("now done");
  expect(result.unchecked).toBeUndefined();
  expect(result.checksFailed).toBeUndefined();
});

test("a check that keeps failing is reported as failed", async () => {
  const provider = new MockProvider();
  provider.enqueue(write("a.ts"));
  for (let i = 0; i < 4; i++) provider.enqueue(text("done"));
  const result = await session(provider, true).send("go");
  expect(result.status).toBe("completed");
  expect(result.checksFailed).toBe(true);
  expect(result.unchecked).toContain("did not pass");
});

test("with chat.verify off nothing is run for you", async () => {
  const provider = new MockProvider();
  provider.enqueue(write("a.ts"));
  provider.enqueue(text("done"));
  const result = await session(provider, false).send("go");
  expect(result.unchecked).toContain("no test, typecheck or build ran");
});

test("a configured check needs no allow rule, and a denied one still fails the turn", async () => {
  const run = async (permissions: { action: string; resource: string; effect: "deny" }[]) => {
    const provider = new MockProvider();
    provider.enqueue(write("fixed.ts"));
    provider.enqueue(text("done"));
    const chat = new ChatSession({ provider, cwd: dir, checkCommands: ["test -f fixed.ts"], verify: true, permissions });
    return chat.send("go");
  };
  expect((await run([])).checksFailed).toBeUndefined();
  rmSync(join(dir, "fixed.ts"));
  expect((await run([{ action: "run_command", resource: "test -f fixed.ts", effect: "deny" }])).checksFailed).toBe(true);
});

test("the system prompt mentions gate verification", () => {
  expect(CHAT_SYSTEM_PROMPT).toContain("run the project's tests, typecheck or gate");
  expect(CHAT_SYSTEM_PROMPT).toContain("available, and report what you ran and the actual result");
});
