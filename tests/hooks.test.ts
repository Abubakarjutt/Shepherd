/**
 * Hook engine tests — real `sh -c` commands under the local sandbox: the
 * Claude Code-compatible exit-code protocol (0 allow · 2 deny · 49 halt ·
 * anything else = error), JSON context delivered on stdin, timeout → error,
 * and aggregation precedence (halt > deny > error > allow). No API calls.
 */

import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_HOOK_TIMEOUT_MS, aggregateHookDecisions, runHooks } from "../src/hooks/engine";
import type { HookDecisionResult, HookEntry } from "../src/types";

const baseDir = mkdtempSync(join(tmpdir(), "shepherd-hooks-"));
afterAll(() => rmSync(baseDir, { recursive: true, force: true }));

function freshDir(prefix: string): string {
  return mkdtempSync(join(baseDir, `${prefix}-`));
}

const sandbox = { mode: "local" as const, network: "none" as const };
const RUN_ID = "33333333-3333-4333-8333-333333333333";
const HEAD_SHA = "d".repeat(40);

function context(cwd: string) {
  return { runId: RUN_ID, cwd, headSha: HEAD_SHA };
}

async function runHooksFor(
  event: "pre-gate" | "post-gate",
  commands: string[],
  dir: string,
  timeoutMs?: number,
) {
  const entries: HookEntry[] = commands.map((command) =>
    timeoutMs === undefined ? { command } : { command, timeoutMs },
  );
  const logs: string[] = [];
  const outcome = await runHooks(
    event,
    entries,
    event === "post-gate" ? { ...context(dir), verdict: "pass", evidenceCount: 3 } : context(dir),
    sandbox,
    (m) => logs.push(m),
  );
  return { outcome, logs };
}

test("exit-code protocol: 0 allow · 2 deny · 49 halt · anything else error", async () => {
  expect(DEFAULT_HOOK_TIMEOUT_MS).toBe(60_000);
  const dir = freshDir("protocol");
  const cases: Array<[string, HookDecisionResult]> = [
    ["exit 0", "allow"],
    ["exit 2", "deny"],
    ["exit 49", "halt"],
    ["exit 1", "error"],
    ["exit 7", "error"],
    ["exit 130", "error"], // signal-style exit is still an error, never a pass
  ];
  for (const [command, expected] of cases) {
    const { outcome } = await runHooksFor("pre-gate", [command], dir);
    expect(outcome.results).toHaveLength(1);
    expect(outcome.results[0]?.decision).toBe(expected);
    expect(outcome.decision).toBe(expected); // single hook: aggregate = its decision
  }
});

test("JSON context arrives on stdin", async () => {
  const dir = freshDir("stdin");
  const { outcome } = await runHooksFor("pre-gate", ["cat > captured.json"], dir);
  expect(outcome.decision).toBe("allow");
  const captured = JSON.parse(readFileSync(join(dir, "captured.json"), "utf8")) as Record<string, unknown>;
  expect(captured.event).toBe("pre-gate");
  expect(captured.runId).toBe(RUN_ID);
  expect(captured.cwd).toBe(dir);
  expect(captured.headSha).toBe(HEAD_SHA);

  // post-gate context carries the verdict annotation fields.
  const { outcome: post } = await runHooksFor("post-gate", ["cat > post.json"], dir);
  expect(post.decision).toBe("allow");
  const postCaptured = JSON.parse(readFileSync(join(dir, "post.json"), "utf8")) as Record<string, unknown>;
  expect(postCaptured.event).toBe("post-gate");
  expect(postCaptured.verdict).toBe("pass");
  expect(postCaptured.evidenceCount).toBe(3);
});

test("timeout routes to error — a hanging hook never stalls the gate", async () => {
  const dir = freshDir("timeout");
  const { outcome } = await runHooksFor("pre-gate", ["sleep 5"], dir, 300);
  expect(outcome.decision).toBe("error");
  const result = outcome.results[0];
  expect(result?.timedOut).toBe(true);
  expect(result?.exitCode).toBeNull();
});

test("aggregation precedence: halt > deny > error > allow", () => {
  expect(aggregateHookDecisions(["allow", "deny", "error", "halt"])).toBe("halt");
  expect(aggregateHookDecisions(["deny", "error"])).toBe("deny");
  expect(aggregateHookDecisions(["error", "allow"])).toBe("error");
  expect(aggregateHookDecisions(["allow", "allow"])).toBe("allow");
  expect(aggregateHookDecisions(["halt"])).toBe("halt");
});

test("multiple hooks aggregate order-independently", async () => {
  const dir = freshDir("multi");
  // deny + allow → deny regardless of order.
  const a = await runHooksFor("pre-gate", ["exit 2", "exit 0"], dir);
  expect(a.outcome.decision).toBe("deny");
  expect(a.outcome.results).toHaveLength(2);
  const b = await runHooksFor("pre-gate", ["exit 0", "exit 2"], dir);
  expect(b.outcome.decision).toBe("deny");
  // halt beats everything.
  const c = await runHooksFor("pre-gate", ["exit 2", "exit 49", "exit 0"], dir);
  expect(c.outcome.decision).toBe("halt");
  // The log narrates each hook.
  expect(a.logs.some((l) => l.startsWith("▶ hook pre-gate:"))).toBe(true);
  expect(a.logs.some((l) => l.includes("hook pre-gate: deny"))).toBe(true);
});

test("hook stderr reason reaches the evidence excerpt; empty output omits it", async () => {
  const dir = freshDir("excerpt");
  const denied = await runHooksFor("pre-gate", ['echo "policy: change-spec missing" >&2; exit 2'], dir);
  expect(denied.outcome.decision).toBe("deny");
  expect(denied.outcome.results[0]?.outputExcerpt).toContain("policy: change-spec missing");

  const quiet = await runHooksFor("pre-gate", ["exit 0"], dir);
  expect(quiet.outcome.results[0]?.outputExcerpt).toBeUndefined();
});