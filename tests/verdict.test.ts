import { test, expect } from "bun:test";
import { assembleVerdict, EXIT_CODES } from "../src/gates/verdict";
import type { Evidence } from "../src/types";

function ev(stage: Evidence["stage"], status: Evidence["status"]): Evidence {
  return { stage, status, durationMs: 1 };
}

const meta = { runId: "test-run", headSha: "abc123" };

test("all evidence passes → verdict pass", () => {
  const v = assembleVerdict([ev("tests", "pass"), ev("security", "pass")], meta);
  expect(v.verdict).toBe("pass");
  expect(v.reason).toBeUndefined();
});

test("any fail → verdict fail even when another stage errored", () => {
  const v = assembleVerdict([ev("tests", "fail"), ev("lint", "error")], meta);
  expect(v.verdict).toBe("fail");
  expect(v.reason).toBe("tests: fail; lint: error");
});

test("error without fail → needs-human (a gate that could not run is never a pass)", () => {
  const v = assembleVerdict([ev("tests", "pass"), ev("build", "error")], meta);
  expect(v.verdict).toBe("needs-human");
  expect(v.reason).toBe("build: error");
});

test("skip does not affect the verdict", () => {
  const v = assembleVerdict([ev("tests", "pass"), ev("coverage", "skip")], meta);
  expect(v.verdict).toBe("pass");
});

test("exit codes mapping", () => {
  expect(EXIT_CODES.pass).toBe(0);
  expect(EXIT_CODES.fail).toBe(1);
  expect(EXIT_CODES["needs-human"]).toBe(2);
});

test("meta fields carried through", () => {
  const v = assembleVerdict([ev("tests", "pass")], { ...meta, prNumber: 42, fixIterations: 2 });
  expect(v.prNumber).toBe(42);
  expect(v.fixIterations).toBe(2);
  expect(v.runId).toBe("test-run");
  expect(v.headSha).toBe("abc123");
  expect(v.createdAt).toBeTruthy();
  expect(v.evidence).toHaveLength(1);
});