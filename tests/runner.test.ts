import { test, expect, afterAll } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXCERPT_LIMIT, runCommand } from "../src/gates/runner";
import { commandStage } from "../src/gates/stages/command";
import type { SandboxConfig } from "../src/types";

const dir = await mkdtemp(join(tmpdir(), "shepherd-runner-test-"));
afterAll(() => rm(dir, { recursive: true, force: true }));

const local: SandboxConfig = { mode: "local" };

test("local: successful command captures output", async () => {
  const res = await runCommand("echo hello", { sandbox: local, timeoutMs: 5000, cwd: dir });
  expect(res.ok).toBe(true);
  expect(res.exitCode).toBe(0);
  expect(res.timedOut).toBe(false);
  expect(res.output).toContain("hello");
});

test("local: nonzero exit code propagates", async () => {
  const res = await runCommand("exit 3", { sandbox: local, timeoutMs: 5000, cwd: dir });
  expect(res.ok).toBe(true);
  expect(res.exitCode).toBe(3);
});

test("local: stderr is captured", async () => {
  const res = await runCommand("echo oops >&2", { sandbox: local, timeoutMs: 5000, cwd: dir });
  expect(res.output).toContain("oops");
});

test("local: timeout kills the command", async () => {
  const res = await runCommand("sleep 30", { sandbox: local, timeoutMs: 300, cwd: dir });
  expect(res.ok).toBe(true);
  expect(res.timedOut).toBe(true);
});

test("local: cwd is honored", async () => {
  const res = await runCommand("pwd", { sandbox: local, timeoutMs: 5000, cwd: dir });
  expect(res.output).toContain("shepherd-runner-test");
});

test("output is truncated to the excerpt limit", async () => {
  const res = await runCommand("seq 1 5000", { sandbox: local, timeoutMs: 10000, cwd: dir });
  expect(res.output.length).toBeLessThanOrEqual(EXCERPT_LIMIT);
  expect(res.output.length).toBeGreaterThan(1000);
});

test("docker mode without image → runner error, never throws", async () => {
  const res = await runCommand("echo hi", { sandbox: { mode: "docker" }, timeoutMs: 5000, cwd: dir });
  expect(res.ok).toBe(false);
  expect(res.error).toContain("image");
});

test("commandStage maps exit codes: 0 → pass, nonzero → fail", async () => {
  const pass = await commandStage({ stage: "tests", command: "true", sandbox: local, timeoutMs: 5000, cwd: dir });
  expect(pass.status).toBe("pass");
  expect(pass.exitCode).toBe(0);

  const fail = await commandStage({ stage: "tests", command: "false", sandbox: local, timeoutMs: 5000, cwd: dir });
  expect(fail.status).toBe("fail");
  expect(fail.exitCode).toBe(1);
});

test("commandStage maps timeout and runner errors → error status", async () => {
  const timeout = await commandStage({
    stage: "tests",
    command: "sleep 30",
    sandbox: local,
    timeoutMs: 300,
    cwd: dir,
  });
  expect(timeout.status).toBe("error");

  const noImage = await commandStage({
    stage: "tests",
    command: "true",
    sandbox: { mode: "docker" },
    timeoutMs: 5000,
    cwd: dir,
  });
  expect(noImage.status).toBe("error");
});