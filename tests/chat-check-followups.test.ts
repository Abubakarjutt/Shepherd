import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatSession } from "../src/chat/session";
import { CheckWatch, runFailure } from "../src/chat/unchecked";
import { rowLine, toolMark } from "../src/chat/view";
import type { SessionEvent } from "../src/types";
import { MockProvider, mockMessage, toolUseBlock } from "./mockProvider";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "followups-"));
  Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
  mkdirSync(join(dir, ".shepherd"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const text = (t: string) => mockMessage({ content: [{ type: "text", text: t, citations: null }] });
const write = (path: string) =>
  mockMessage({ stop_reason: "tool_use", content: [toolUseBlock(path, "write_file", { path, content: "x" })] });

/** A check that notes each run and passes once fixed.ts exists. */
const COUNTED = "echo r >> .shepherd/runs; test -f fixed.ts";
const runs = () => (existsSync(join(dir, ".shepherd/runs")) ? readFileSync(join(dir, ".shepherd/runs"), "utf8").split("\n").length - 1 : 0);

async function turn(commands: string[], steps: ReturnType<typeof text>[], events: SessionEvent[] = []) {
  const provider = new MockProvider();
  for (const step of steps) provider.enqueue(step);
  const session = new ChatSession({ provider, cwd: dir, checkCommands: commands, verify: true, onEvent: (e) => events.push(e) });
  return { provider, result: await session.send("go") };
}

test("a failed check is not run again while nothing changes", async () => {
  const { result } = await turn([COUNTED], [write("a.ts"), text("done"), text("it stays failing"), text("unused")]);
  expect(runs()).toBe(1);
  expect(result.checksFailed).toBe(true);
});

test("it runs again after the model changes something", async () => {
  const { result } = await turn([COUNTED], [write("a.ts"), text("done"), write("fixed.ts"), text("fixed")]);
  expect(runs()).toBe(2);
  expect(result.checksFailed).toBeUndefined();
});

test("the failure message says who sent it and keeps the user's limits", async () => {
  const { provider } = await turn([COUNTED], [write("a.ts"), text("done"), text("still failing")]);
  const sent = JSON.stringify(provider.stepCalls.at(-1));
  expect(sent).toContain("This is Shepherd, the program running this session, not the user");
  expect(sent).toContain("What the user told you still applies");
});

test("a later check passing does not hide an earlier failure", async () => {
  const { result } = await turn(["test -f never.ts", "true"], [write("a.ts"), text("done"), text("still failing")]);
  expect(result.checksFailed).toBe(true);
  expect(result.unchecked).toContain("did not pass");
});

test("Shepherd's own runs are marked and carry how they failed", async () => {
  const events: SessionEvent[] = [];
  await turn(["exit 3"], [write("a.ts"), text("done"), text("still failing")], events);
  const call = events.find((e) => e.type === "tool.call" && e.tool === "run_command");
  const result = events.find((e) => e.type === "tool.result" && e.tool === "run_command");
  expect(call).toMatchObject({ check: true });
  expect(result).toMatchObject({ ok: true, exit: "exit code 3" });
  expect(events.find((e) => e.type === "tool.call" && e.tool === "write_file")).not.toHaveProperty("check");
});

test("runFailure names a non-zero exit or a timeout", () => {
  expect(runFailure("exit code: 0\n")).toBeUndefined();
  expect(runFailure("exit code: 1\nboom")).toBe("exit code 1");
  expect(runFailure("[output truncated] exit code: 2\n")).toBe("exit code 2");
  expect(runFailure("command timed out after 10ms")).toBe("timed out");
  expect(runFailure("background job j1 started")).toBeUndefined();
});

test("a failed command is never green, and Shepherd's runs say so", () => {
  expect(toolMark("run_command", "bun test", true, "exit code 1")).toBe("failed");
  expect(toolMark("run_command", "make ci", true, "exit code 1", true)).toBe("failed");
  expect(toolMark("run_command", "make ci", true, undefined, true)).toBe("verified");
  expect(toolMark("run_command", "grep x y", true, "exit code 1")).toBe("ran");
  expect(rowLine("run_command", "bun test", 60, true)).toBe("Shepherd check: Bash(bun test)");
  expect(rowLine("run_command", "bun test", 60)).toBe("Bash(bun test)");
  expect(rowLine("run_command", "bun test --long-flag", 30, true).length).toBeLessThanOrEqual(30);
});

test("a shell edit makes the earlier result stale", () => {
  const watch = new CheckWatch(["bun test"], dir);
  writeFileSync(join(dir, "a.ts"), "1");
  watch.saw("run_command", { command: "bun test" }, "exit code: 1\n", false);
  watch.saw("run_command", { command: "ls" }, "exit code: 0\n", false);
  expect(watch.pending()).toEqual([]);
  writeFileSync(join(dir, "a.ts"), "2");
  expect(watch.pending()).toEqual(["bun test"]);
  expect(watch.lastFailed).toBe(false);
});

test("a narrow failing run is cleared by a later pass", () => {
  const watch = new CheckWatch(["bun test"], dir);
  writeFileSync(join(dir, "a.ts"), "1");
  watch.saw("run_command", { command: "bun test missing" }, "exit code: 1\n", false);
  expect(watch.lastFailed).toBe(true);
  watch.saw("run_command", { command: "bun test" }, "exit code: 0\n", false);
  expect(watch.lastFailed).toBe(false);
  expect(watch.notice()).toBeUndefined();
});

test("a background check counts when its job finishes", () => {
  const watch = new CheckWatch(["bun test"], dir);
  writeFileSync(join(dir, "a.ts"), "1");
  watch.saw("run_command", { command: "bun test" }, "background job j1 started", false);
  watch.saw("jobs", {}, "job j1: completed (exit code 1, ran 1s)", false);
  expect(watch.lastFailed).toBe(true);
  expect(watch.pending()).toEqual([]);
});
