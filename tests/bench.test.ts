/** The five-task benchmark grades honestly (spec .shepherd/specs/task-bench.md). No model is called. */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, measure, prepare, taskIds } from "../bench/run";

test("there are five tasks", () => expect(taskIds()).toHaveLength(5));

// The gate's container has Bun and no Python; CI's test job and dev machines have both.
const python = Bun.which("python3") !== null;

for (const id of taskIds()) {
  test.skipIf(!python)(`${id}: the start fails its check and the reference answer passes`, () => {
    for (const solution of [false, true]) {
      const work = mkdtempSync(join(tmpdir(), "bench-test-"));
      try {
        prepare(id, work, solution);
        const graded = check(id, work);
        expect(graded.passed, graded.output).toBe(solution);
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    }
  }, 60_000);
}

test("a session log is counted once per call, and reruns reset after an edit", () => {
  const use = (id: string, name: string, input: object) => ({ type: "message", message: { content: [{ type: "tool_use", id, name, input }] } });
  const result = (id: string, content: string) => ({ type: "message", message: { content: [{ type: "tool_result", tool_use_id: id, content }] } });
  const run = (id: string) => [use(id, "run_command", { command: "t" }), result(id, "same")];
  const log = [...run("1"), ...run("2"), ...run("2"), use("e", "edit_file", {}), result("e", "ok"), ...run("3"), { type: "turn.end", status: "completed" }];
  expect(measure(log.map((e) => JSON.stringify(e)).join("\n"))).toEqual({ calls: 4, reruns: 1, status: "completed", reason: "" });
});
