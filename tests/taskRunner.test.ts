/**
 * Autonomous task runner tests — `runAutonomousTask` over ChatSession with
 * MockProvider. ALL mocks; no live API calls. Covers: multi-turn continuation
 * driven by the todo checklist, single-step completion, guard-stop continuation,
 * cross-turn stall detection, the no-checklist fail-closed route, provider-error
 * passthrough, verification mapping (pass / fail / error / disabled /
 * zero-gates / missing seam), the task-level bounds (maxTurns, token budget,
 * wall clock) with bounds-first ordering, and the unsettled-completion branch.
 */
import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config";
import { runAutonomousTask } from "../src/chat/taskRunner";
import type { ShepherdConfig, Evidence } from "../src/types";
import { MockProvider, mockMessage, mockUsage, toolUseBlock } from "./mockProvider";

const root = mkdtempSync(join(tmpdir(), "shepherd-task-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function makeConfig(taskOverrides: Partial<ShepherdConfig["task"]> = {}): ShepherdConfig {
  return { ...defaultConfig(), task: { ...defaultConfig().task, ...taskOverrides } };
}

/** Evidence helper — same shape as verdict.test.ts. */
function ev(stage: Evidence["stage"], status: Evidence["status"]): Evidence {
  return { stage, status, durationMs: 1 };
}

/** Verify seam stub: records call count, replays fixed evidence. */
function verifyStub(evidence: Evidence[], configuredGates: number) {
  const state = { calls: 0 };
  const fn = async () => {
    state.calls += 1;
    return { evidence, configuredGates };
  };
  return { fn, state };
}

/** Collected stderr lines from the runner's log hook. */
function makeLog() {
  const lines: string[] = [];
  return { lines, log: (line: string) => lines.push(line) };
}

type TodoSeed = { content: string; status: "pending" | "in_progress" | "completed" };

/** One turn: optional todo tool_use step, then the final end_turn text step. */
function enqueueTurn(
  provider: MockProvider,
  todos: TodoSeed[] | null,
  text = "done",
  idPrefix = "todo",
): void {
  if (todos !== null) {
    provider.enqueue(
      mockMessage({
        content: [toolUseBlock(`${idPrefix}_1`, "todo", { todos })],
        stop_reason: "tool_use",
      }),
    );
  }
  provider.enqueue(mockMessage({ content: [{ type: "text", text, citations: null }], stop_reason: "end_turn" }));
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

test("multi-turn continuation completes when the checklist completes; verification runs once", async () => {
  const provider = new MockProvider();
  enqueueTurn(provider, [
    { content: "write module", status: "in_progress" },
    { content: "write tests", status: "pending" },
  ]);
  enqueueTurn(
    provider,
    [
      { content: "write module", status: "completed" },
      { content: "write tests", status: "completed" },
    ],
    "all done",
  );
  const verify = verifyStub([ev("tests", "pass")], 1);
  const { log, lines } = makeLog();
  const result = await runAutonomousTask({
    config: makeConfig(),
    provider,
    cwd: root,
    goal: "build the thing",
    headSha: "abc123",
    log,
    verifyGates: verify.fn,
  });
  expect(result.outcome).toBe("completed");
  expect(result.status).toBe("completed");
  expect(result.turns).toBe(2);
  // 2 turns × 2 steps × (100 input + 50 output) = 600 new-work tokens.
  expect(result.tokensUsed).toBe(600);
  expect(result.todos.every((t) => t.status === "completed")).toBe(true);
  expect(verify.state.calls).toBe(1);
  expect(result.verification?.verdict).toBe("pass");
  // The verdict's runId is the task's runId — one identity across result + verdict.
  expect(result.runId).toMatch(UUID_RE);
  expect(result.verification?.runId).toBe(result.runId);
  expect(result.sessionId).toMatch(UUID_RE);
  expect(lines.some((l) => l.includes("verifying completion"))).toBe(true);
});

test("single-step task (no checklist) completes on the first turn", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage()); // end_turn "done", no todo call
  const verify = verifyStub([ev("tests", "pass")], 1);
  const result = await runAutonomousTask({
    config: makeConfig(),
    provider,
    cwd: root,
    goal: "rename the variable",
    headSha: "abc123",
    log: () => {},
    verifyGates: verify.fn,
  });
  expect(result.outcome).toBe("completed");
  expect(result.turns).toBe(1);
  expect(result.todos).toEqual([]);
  expect(result.tokensUsed).toBe(150);
  // The goal prompt carries the goal + the unattended work rules.
  const firstUser = JSON.stringify(provider.stepCalls[0]?.messages ?? []);
  expect(firstUser).toContain("GOAL: rename the variable");
  expect(firstUser).toContain("Decompose first");
  expect(firstUser).toContain("unattended");
});

test("guard-stop turn with a checklist continues automatically; task completes", async () => {
  const provider = new MockProvider();
  // Turn 1: todo tool_use (normal usage) executes, then a huge-usage step trips
  // the per-turn token guard → the turn settles as guard-stop WITH todos set.
  provider.enqueue(
    mockMessage({
      content: [
        toolUseBlock("todo_1", "todo", {
          todos: [
            { content: "step a", status: "in_progress" },
            { content: "step b", status: "pending" },
          ],
        }),
      ],
      stop_reason: "tool_use",
    }),
  );
  provider.enqueue(
    mockMessage({
      content: [{ type: "text", text: "spinning", citations: null }],
      stop_reason: "end_turn",
      usage: mockUsage({ input_tokens: 500_000 }),
    }),
  );
  // Turn 2: complete everything, end cleanly.
  enqueueTurn(
    provider,
    [
      { content: "step a", status: "completed" },
      { content: "step b", status: "completed" },
    ],
    "finished",
  );
  const verify = verifyStub([ev("tests", "pass")], 1);
  const result = await runAutonomousTask({
    config: makeConfig(),
    provider,
    cwd: root,
    goal: "two-step job",
    headSha: "abc123",
    log: () => {},
    verifyGates: verify.fn,
  });
  expect(result.outcome).toBe("completed");
  expect(result.status).toBe("completed");
  expect(result.turns).toBe(2);
  // Turn 1: 150 + 500_050; turn 2: 2 × 150.
  expect(result.tokensUsed).toBe(500_500);
  // The continuation prompt seeded turn 2 with the remaining checklist.
  const turnTwoFirstStep = JSON.stringify(provider.stepCalls[2]?.messages ?? []);
  expect(turnTwoFirstStep).toContain("Continue the task");
  expect(turnTwoFirstStep).toContain("[pending] step b");
});

test("unchanged incomplete checklist for stallLimit turns routes to needs-human (stalled)", async () => {
  const provider = new MockProvider();
  const sameList: TodoSeed[] = [
    { content: "step a", status: "in_progress" },
    { content: "step b", status: "pending" },
  ];
  // Four turns that re-state the identical checklist — nothing progresses.
  for (let i = 0; i < 4; i++) enqueueTurn(provider, sameList, `turn ${i + 1}`, `todo${i}`);
  const result = await runAutonomousTask({
    config: makeConfig(),
    provider,
    cwd: root,
    goal: "impossible job",
    headSha: "abc123",
    log: () => {},
  });
  expect(result.outcome).toBe("needs-human");
  expect(result.status).toBe("stalled");
  expect(result.turns).toBe(4);
  expect(result.reason).toContain("unchanged for 3 consecutive turns");
  // Turn 1 establishes the baseline (stalls 0, no nudge); turn 3's continuation
  // is the first to carry the nudge (stalls 1). Each turn consumes 2 step calls.
  const turnThree = JSON.stringify(provider.stepCalls[4]?.messages ?? []);
  expect(turnThree).toContain("has not changed for 1 turn(s)");
});

test("guard-stop with no checklist routes to needs-human (no-checklist)", async () => {
  const provider = new MockProvider();
  // One huge-usage step, no todo tool ever called → guard-stop with empty todos.
  provider.enqueue(
    mockMessage({
      content: [{ type: "text", text: "spinning", citations: null }],
      stop_reason: "end_turn",
      usage: mockUsage({ input_tokens: 500_000 }),
    }),
  );
  const result = await runAutonomousTask({
    config: makeConfig(),
    provider,
    cwd: root,
    goal: "vague goal",
    headSha: "abc123",
    log: () => {},
  });
  expect(result.outcome).toBe("needs-human");
  expect(result.status).toBe("no-checklist");
  expect(result.turns).toBe(1);
  expect(result.reason).toContain("no todo checklist");
});

test("provider error passes through to needs-human", async () => {
  const provider = new MockProvider();
  provider.enqueueError(new Error("api exploded"));
  const result = await runAutonomousTask({
    config: makeConfig(),
    provider,
    cwd: root,
    goal: "any goal",
    headSha: "abc123",
    log: () => {},
  });
  expect(result.outcome).toBe("needs-human");
  expect(result.status).toBe("provider-error");
  expect(result.turns).toBe(1);
  expect(result.tokensUsed).toBe(0); // the failed step reported no usage
  expect(result.reason).toContain("provider error");
});

test("completed checklist + failing gates → outcome failed (verification-failed)", async () => {
  const provider = new MockProvider();
  enqueueTurn(provider, [{ content: "only step", status: "completed" }], "done");
  const verify = verifyStub([ev("tests", "fail")], 1);
  const result = await runAutonomousTask({
    config: makeConfig(),
    provider,
    cwd: root,
    goal: "one-step job",
    headSha: "abc123",
    log: () => {},
    verifyGates: verify.fn,
  });
  expect(result.outcome).toBe("failed");
  expect(result.status).toBe("verification-failed");
  expect(result.verification?.verdict).toBe("fail");
  expect(result.reason).toContain("tests: fail");
  expect(verify.state.calls).toBe(1);
});

test("completed checklist + errored gate → outcome needs-human (verification-error)", async () => {
  const provider = new MockProvider();
  enqueueTurn(provider, [{ content: "only step", status: "completed" }], "done");
  const verify = verifyStub([ev("runtime", "error")], 1);
  const result = await runAutonomousTask({
    config: makeConfig(),
    provider,
    cwd: root,
    goal: "one-step job",
    headSha: "abc123",
    log: () => {},
    verifyGates: verify.fn,
  });
  expect(result.outcome).toBe("needs-human");
  expect(result.status).toBe("verification-error");
  expect(result.verification?.verdict).toBe("needs-human");
});

test("task.verify: false skips verification — stated, gates never run", async () => {
  const provider = new MockProvider();
  enqueueTurn(provider, [{ content: "only step", status: "completed" }], "done");
  const verify = verifyStub([ev("tests", "fail")], 1);
  const { log, lines } = makeLog();
  const result = await runAutonomousTask({
    config: makeConfig({ verify: false }),
    provider,
    cwd: root,
    goal: "one-step job",
    headSha: "abc123",
    log,
    verifyGates: verify.fn,
  });
  expect(result.outcome).toBe("completed");
  expect(result.status).toBe("completed");
  expect(result.reason).toContain("verification skipped");
  expect(result.verification).toBeUndefined();
  expect(verify.state.calls).toBe(0);
  expect(lines.some((l) => l.includes("verification: skipped"))).toBe(true);
});

test("zero configured gates → completed with the skip stated, not hidden", async () => {
  const provider = new MockProvider();
  enqueueTurn(provider, [{ content: "only step", status: "completed" }], "done");
  const verify = verifyStub([], 0);
  const { log, lines } = makeLog();
  const result = await runAutonomousTask({
    config: makeConfig(),
    provider,
    cwd: root,
    goal: "one-step job",
    headSha: "abc123",
    log,
    verifyGates: verify.fn,
  });
  expect(result.outcome).toBe("completed");
  expect(result.status).toBe("completed");
  expect(result.reason).toContain("no gates configured");
  expect(result.verification).toBeUndefined();
  expect(lines.some((l) => l.includes("stated, not hidden"))).toBe(true);
});

test("verify on but no gate seam → verification-error (fail-closed)", async () => {
  const provider = new MockProvider();
  enqueueTurn(provider, [{ content: "only step", status: "completed" }], "done");
  const result = await runAutonomousTask({
    config: makeConfig(), // verify defaults to true
    provider,
    cwd: root,
    goal: "one-step job",
    headSha: "abc123",
    log: () => {},
    // no verifyGates seam
  });
  expect(result.outcome).toBe("needs-human");
  expect(result.status).toBe("verification-error");
  expect(result.reason).toContain("no gate seam");
});

test("maxTurns cap: checklist keeps changing → turn-cap-reached, never a silent pass", async () => {
  const provider = new MockProvider();
  // Each turn re-plans with DIFFERENT content, so the stall detector never fires
  // and only the turn cap can stop the run.
  for (let i = 0; i < 3; i++) {
    enqueueTurn(provider, [{ content: `plan variant ${i}`, status: "in_progress" }], `turn ${i}`, `todo${i}`);
  }
  const result = await runAutonomousTask({
    config: makeConfig({ maxTurns: 3 }),
    provider,
    cwd: root,
    goal: "never-ending job",
    headSha: "abc123",
    log: () => {},
  });
  expect(result.outcome).toBe("needs-human");
  expect(result.status).toBe("turn-cap-reached");
  expect(result.turns).toBe(3);
  expect(result.reason).toContain("turn cap reached (3)");
});

test("task token budget is checked before completion (bounds-first)", async () => {
  const provider = new MockProvider();
  // One step at 300 input + 50 output = 350 new-work tokens; task budget 200.
  // Per-turn guard (400k) does NOT trip — only the cross-turn task budget does.
  provider.enqueue(
    mockMessage({
      content: [{ type: "text", text: "done", citations: null }],
      stop_reason: "end_turn",
      usage: mockUsage({ input_tokens: 300 }),
    }),
  );
  const verify = verifyStub([ev("tests", "pass")], 1);
  const result = await runAutonomousTask({
    config: makeConfig({ tokenBudget: 200 }),
    provider,
    cwd: root,
    goal: "cheap goal",
    headSha: "abc123",
    log: () => {},
    verifyGates: verify.fn,
  });
  expect(result.outcome).toBe("needs-human");
  expect(result.status).toBe("budget-exceeded");
  expect(result.turns).toBe(1);
  expect(result.tokensUsed).toBe(350);
  expect(result.reason).toContain("350 > 200");
  expect(verify.state.calls).toBe(0); // a breached bound is never verified-passed
});

test("wall clock is checked before completion (bounds-first)", async () => {
  const provider = new MockProvider();
  // Checklist completes on turn 1 — but a negative wall clock fires first.
  enqueueTurn(provider, [{ content: "only step", status: "completed" }], "done");
  const verify = verifyStub([ev("tests", "pass")], 1);
  const result = await runAutonomousTask({
    config: makeConfig({ wallClockTimeoutMs: -1 }),
    provider,
    cwd: root,
    goal: "timed-out job",
    headSha: "abc123",
    log: () => {},
    verifyGates: verify.fn,
  });
  expect(result.outcome).toBe("needs-human");
  expect(result.status).toBe("wall-clock-exceeded");
  expect(result.turns).toBe(1);
  expect(verify.state.calls).toBe(0);
});

test("all-complete but unsettled turn (guard-stop) gets one confirmation turn", async () => {
  const provider = new MockProvider();
  // Turn 1: todo tool_use marks everything completed, then a huge-usage step
  // settles the turn as guard-stop — completion must not be trusted from it.
  provider.enqueue(
    mockMessage({
      content: [toolUseBlock("todo_1", "todo", { todos: [{ content: "only step", status: "completed" }] })],
      stop_reason: "tool_use",
    }),
  );
  provider.enqueue(
    mockMessage({
      content: [{ type: "text", text: "spinning", citations: null }],
      stop_reason: "end_turn",
      usage: mockUsage({ input_tokens: 500_000 }),
    }),
  );
  // Turn 2: confirms cleanly.
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "confirmed", citations: null }], stop_reason: "end_turn" }));
  const verify = verifyStub([ev("tests", "pass")], 1);
  const result = await runAutonomousTask({
    config: makeConfig(),
    provider,
    cwd: root,
    goal: "one-step job",
    headSha: "abc123",
    log: () => {},
    verifyGates: verify.fn,
  });
  expect(result.outcome).toBe("completed");
  expect(result.turns).toBe(2);
  // The confirmation prompt names the unsettled ending.
  const turnTwo = JSON.stringify(provider.stepCalls[2]?.messages ?? []);
  expect(turnTwo).toContain("ended unsettled (guard-stop)");
});

// ── Docs-driven development (R8): the goal prompt carries mandate + change spec ──

test("goal prompt carries the docs mandate and the goal-derived change-spec path (docs enabled)", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage()); // single-step completion, no tools
  const verify = verifyStub([ev("tests", "pass")], 1);
  const result = await runAutonomousTask({
    config: makeConfig(),
    provider,
    cwd: root,
    goal: "Add rate limiting to the API",
    headSha: "abc123",
    log: () => {},
    verifyGates: verify.fn,
  });
  expect(result.outcome).toBe("completed");
  const firstUser = JSON.stringify(provider.stepCalls[0]?.messages ?? []);
  expect(firstUser).toContain("GOAL: Add rate limiting to the API");
  expect(firstUser).toContain("Docs-driven development");
  expect(firstUser).toContain("Docs-first");
  expect(firstUser).toContain("Test-driven");
  // R8: the change-spec path is derived deterministically from the goal.
  expect(firstUser).toContain(".shepherd/specs/add-rate-limiting-to-the-api.md");
});

test("goal prompt omits the docs mandate when docs enforcement is off", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage());
  const verify = verifyStub([ev("tests", "pass")], 1);
  const config: ShepherdConfig = {
    ...makeConfig(),
    docs: { enabled: false, dir: ".shepherd/docs", require: ["PRD", "DESIGN", "PLAN"] },
  };
  const result = await runAutonomousTask({
    config,
    provider,
    cwd: root,
    goal: "Add rate limiting to the API",
    headSha: "abc123",
    log: () => {},
    verifyGates: verify.fn,
  });
  expect(result.outcome).toBe("completed");
  const firstUser = JSON.stringify(provider.stepCalls[0]?.messages ?? []);
  expect(firstUser).toContain("GOAL: Add rate limiting to the API");
  expect(firstUser).not.toContain("Docs-driven development");
  expect(firstUser).not.toContain(".shepherd/specs/");
});