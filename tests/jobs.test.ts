/**
 * Background job registry tests (C4) — the process-lifetime job state behind
 * run_command(run_in_background: true) and the jobs tool. Registry-level: no
 * provider and no permission gate — these spawn short-lived local `sh -c`
 * processes only (echo/true/sleep/trap loops), all killed by the dispose sweep.
 */
import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BackgroundJobRegistry,
  KILL_GRACE_MS,
  MAX_CONCURRENT_JOBS,
  MAX_JOB_OUTPUT_CHARS,
  MAX_RETAINED_JOBS,
} from "../src/chat/jobs";
import type { SandboxConfig } from "../src/types";

const SANDBOX: SandboxConfig = { mode: "local", network: "none" };

const registries: BackgroundJobRegistry[] = [];
// Dispose FIRST (kills every spawned process), then remove the workspace.
afterAll(async () => {
  for (const registry of registries) await registry.dispose();
});

const root = mkdtempSync(join(tmpdir(), "shepherd-jobs-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function freshReg(): BackgroundJobRegistry {
  const registry = new BackgroundJobRegistry({ cwd: root, sandbox: SANDBOX });
  registries.push(registry);
  return registry;
}

/** Poll until pred holds or the deadline passes — bounded, never hangs the suite. */
async function waitFor(pred: () => boolean, deadlineMs: number): Promise<boolean> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await Bun.sleep(20);
  }
  return pred();
}

test("start returns incrementing ids and a running snapshot", () => {
  const reg = freshReg();
  const a = reg.start("sleep 30");
  const b = reg.start("sleep 30");
  const started = reg.start("exit 0");
  expect(a.ok).toBe(true);
  expect(b.ok).toBe(true);
  expect(started.ok).toBe(true);
  if (!a.ok || !b.ok || !started.ok) return;
  expect(a.job.id).toBe(1);
  expect(b.job.id).toBe(2);
  expect(started.job.id).toBe(3);
  expect(a.job.status).toBe("running");
  expect(a.job.status).toBe("running");
  expect(started.job.status).toBe("running");
  expect(a.job.exitCode).toBeNull();
  expect(a.job.finishedAt).toBeNull();
  expect(a.job.command).toBe("sleep 30");
  expect(a.job.output).toBe("");
  expect(a.job.truncated).toBe(false);
  expect(a.job.startedAt).toBeGreaterThan(0);
  expect(a.job.elapsedMs).toBeGreaterThanOrEqual(0);
  expect(reg.list().map((j) => j.id)).toEqual([1, 2, 3]);
});

test("a completed job records exit code 0 and merged stdout+stderr", async () => {
  const reg = freshReg();
  const started = reg.start("echo out; echo err >&2");
  expect(started.ok).toBe(true);
  if (!started.ok) return;
  const done = await waitFor(() => reg.output(1)?.status === "completed", 5_000);
  expect(done).toBe(true);
  const job = reg.output(1);
  expect(job?.exitCode).toBe(0);
  expect(job?.finishedAt).not.toBeNull();
  expect(job?.output).toContain("out");
  expect(job?.output).toContain("err");
  expect(job?.truncated).toBe(false);
});

test("a non-zero exit comes back as data, not an error", async () => {
  const reg = freshReg();
  const started = reg.start("exit 3");
  expect(started.ok).toBe(true);
  if (!started.ok) return;
  const done = await waitFor(() => reg.output(1)?.status === "completed", 5_000);
  expect(done).toBe(true);
  expect(reg.output(1)?.exitCode).toBe(3);
});

test("output overflow keeps the tail-keeping buffer and flags truncated", async () => {
  const reg = freshReg();
  const started = reg.start("seq 1 5000");
  expect(started.ok).toBe(true);
  if (!started.ok) return;
  const done = await waitFor(() => reg.output(1)?.status === "completed", 10_000);
  expect(done).toBe(true);
  const job = reg.output(1);
  expect(job?.truncated).toBe(true);
  expect((job?.output ?? "").length).toBeLessThanOrEqual(MAX_JOB_OUTPUT_CHARS);
  expect(job?.output).toContain("5000");
});

test("kill stops a running job and stamps finishedAt", async () => {
  const reg = freshReg();
  const started = reg.start("sleep 30");
  expect(started.ok).toBe(true);
  if (!started.ok) return;
  const killed = reg.kill(1);
  expect(killed.ok).toBe(true);
  expect(reg.output(1)?.status).toBe("killed");
  expect(reg.output(1)?.exitCode).toBeNull();
  const settled = await waitFor(() => reg.output(1)?.finishedAt !== null, 5_000);
  expect(settled).toBe(true);
});

test("kill escalates to SIGKILL when the job ignores SIGTERM", async () => {
  const reg = freshReg();
  // sh traps TERM away and loops spawning children — only the SIGKILL
  // escalation ends it, proving the grace beat actually fires.
  const started = reg.start("trap '' TERM; while :; do sleep 0.2; done");
  expect(started.ok).toBe(true);
  if (!started.ok) return;
  const killed = reg.kill(1);
  expect(killed.ok).toBe(true);
  const settled = await waitFor(() => reg.output(1)?.finishedAt !== null, KILL_GRACE_MS + 3_000);
  expect(settled).toBe(true);
  expect(reg.output(1)?.status).toBe("killed");
});

test("unknown ids are honest errors — the registry never throws", async () => {
  const reg = freshReg();
  expect(reg.output(99)).toBeNull();
  const killed = reg.kill(99);
  expect(killed.ok).toBe(false);
  if (killed.ok) return;
  expect(killed.error).toContain("no background job with id 99");
  const empty = reg.start("   ");
  expect(empty.ok).toBe(false);
  if (empty.ok) return;
  expect(empty.error).toContain("empty");
});

test("killing a finished job is an honest error", async () => {
  const reg = freshReg();
  const started = reg.start("true");
  expect(started.ok).toBe(true);
  if (!started.ok) return;
  const done = await waitFor(() => reg.output(1)?.status === "completed", 5_000);
  expect(done).toBe(true);
  const killed = reg.kill(1);
  expect(killed.ok).toBe(false);
  if (killed.ok) return;
  expect(killed.error).toContain("already completed");
});

test("the concurrent-job cap fails the excess start honestly", () => {
  const reg = freshReg();
  for (let i = 0; i < MAX_CONCURRENT_JOBS; i++) {
    const s = reg.start("sleep 30");
    expect(s.ok).toBe(true);
  }
  const excess = reg.start("sleep 30");
  expect(excess.ok).toBe(false);
  if (excess.ok) return;
  expect(excess.error).toContain("job cap reached");
});

test("dispose kills running jobs, waits bounded, and is idempotent", async () => {
  const reg = freshReg();
  const gentle = reg.start("sleep 30"); // dies to SIGTERM
  const stubborn = reg.start("trap '' TERM; while :; do sleep 0.2; done"); // needs the SIGKILL beat
  expect(gentle.ok).toBe(true);
  expect(stubborn.ok).toBe(true);
  const t0 = Date.now();
  await reg.dispose();
  const elapsed = Date.now() - t0;
  expect(elapsed).toBeLessThan(2 * KILL_GRACE_MS + 500);
  expect(reg.output(1)?.status).toBe("killed");
  expect(reg.output(1)?.finishedAt).not.toBeNull();
  expect(reg.output(2)?.status).toBe("killed");
  expect(reg.output(2)?.finishedAt).not.toBeNull();
  await reg.dispose(); // idempotent — a second call changes nothing
  const later = reg.start("sleep 30");
  expect(later.ok).toBe(false);
  if (later.ok) return;
  expect(later.error).toContain("shutting down");
});

test("finished jobs are pruned past the retention cap, oldest finished first", async () => {
  const reg = freshReg();
  for (let batch = 0; batch < 5; batch++) {
    for (let i = 0; i < MAX_CONCURRENT_JOBS; i++) {
      const s = reg.start("true");
      expect(s.ok).toBe(true);
      if (!s.ok) return;
    }
    const drained = await waitFor(() => reg.list().every((j) => j.status !== "running"), 5_000);
    expect(drained).toBe(true);
  }
  const kept = reg.list();
  expect(kept.length).toBe(MAX_RETAINED_JOBS);
  expect(kept.every((j) => j.status === "completed")).toBe(true);
  expect(reg.output(1)).toBeNull(); // the oldest finished job was pruned
  const newest = reg.output(40);
  expect(newest?.status).toBe("completed");
});

test("non-local sandboxes refuse background jobs", () => {
  const registry = new BackgroundJobRegistry({ cwd: root, sandbox: { mode: "docker", network: "none" } });
  registries.push(registry);
  const s = registry.start("echo hi");
  expect(s.ok).toBe(false);
  if (s.ok) return;
  expect(s.error).toContain("local sandbox");
  expect(s.error).toContain("docker");
});