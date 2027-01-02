/** Restarting a one-model local server from /model. */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelChoices } from "../src/chat/models";
import { loadLocalModels, switchServer, systemControl, type LocalModel, type ServerControl } from "../src/providers/localModels";

const a: LocalModel = { model: "a", provider: "s", command: "run-a" };
const b: LocalModel = { model: "b", provider: "s", command: "run-b" };
const url = "http://localhost:8001/v1";

/** A fake machine: at most one server, serving whatever was last started. */
function machine(initial: string | undefined, broken: string[] = [], engine: "gone" | "lingering" | "stuck" = "gone") {
  let serving = initial;
  let engineGone = engine === "gone";
  let sleeps = 0;
  const calls: string[] = [];
  const control: ServerControl = {
    list: async () => {
      if (serving === undefined) throw new Error("down");
      return [{ id: serving }];
    },
    listener: () => (serving === undefined ? undefined : 7),
    children: (pid) => (pid === 7 && !engineGone ? [8] : []),
    alive: (pid) => pid === 8 && !engineGone,
    stop: (pid) => {
      calls.push(`stop ${String(pid)}`);
      serving = undefined;
    },
    start: (command) => {
      calls.push(command);
      const model = command.slice(4);
      if (!broken.includes(model)) serving = model;
      return { failed: () => broken.includes(model) };
    },
    sleep: async () => {
      sleeps += 1;
      if (engine === "lingering" && sleeps >= 2) {
        engineGone = true;
        calls.push("engine-released");
      }
    },
  };
  return { control, calls };
}

describe("switchServer", () => {
  test("stops the declared model, then starts the chosen one", async () => {
    const m = machine("a");
    expect((await switchServer(url, b, [a, b], m.control)).id).toBe("b");
    expect(m.calls).toEqual(["stop 7", "run-b"]);
  });

  test("does nothing when it is already loaded, and just starts when nothing runs", async () => {
    const loaded = machine("b");
    await switchServer(url, b, [a, b], loaded.control);
    expect(loaded.calls).toEqual([]);
    const idle = machine(undefined);
    await switchServer(url, b, [a, b], idle.control);
    expect(idle.calls).toEqual(["run-b"]);
  });

  test("never stops a server it has no command for, or one on another machine", async () => {
    const other = machine("someone-elses");
    await expect(switchServer(url, b, [a, b], other.control)).rejects.toThrow("no launch command");
    await expect(switchServer("http://example.com:8001/v1", b, [b], other.control)).rejects.toThrow("not on this machine");
    expect(other.calls).toEqual([]);
  });

  test("brings the previous model back when the new one fails", async () => {
    const m = machine("a", ["b"]);
    await expect(switchServer(url, b, [a, b], m.control)).rejects.toThrow("a is running again");
    expect(m.calls).toEqual(["stop 7", "run-b", "run-a"]);
  });

  test("waits for the engine to exit before launching the new model", async () => {
    const m = machine("a", [], "lingering");
    expect((await switchServer(url, b, [a, b], m.control)).id).toBe("b");
    expect(m.calls).toEqual(["stop 7", "engine-released", "run-b"]);
  });

  test("launches anyway when the engine never exits", async () => {
    const m = machine("a", [], "stuck");
    expect((await switchServer(url, b, [a, b], m.control)).id).toBe("b");
    expect(m.calls).toEqual(["stop 7", "run-b"]);
  });
});

// A pid beyond any platform's pid_max is dead everywhere, so the probes'
// negative path holds even where pgrep or ps is absent (the gate container).
test("the real process probes report no children and no life for a pid that does not exist", () => {
  expect(systemControl.children(99999999)).toEqual([]);
  expect(systemControl.alive(99999999)).toBe(false);
});

test("launch commands come from the home config only", () => {
  const home = mkdtempSync(join(tmpdir(), "lm-"));
  expect(loadLocalModels(home)).toEqual([]);
  writeFileSync(join(home, ".shepherd.yaml"), "localModels:\n  a:\n    provider: s\n    command: run-a\n");
  expect(loadLocalModels(home)).toEqual([a]);
  writeFileSync(join(home, ".shepherd.yaml"), "localModels:\n  a:\n    provider: s\n");
  expect(() => loadLocalModels(home)).toThrow("required");
});

test("an unloaded model is offered and marked as needing a restart", () => {
  const groups = [{ provider: "s", served: [{ id: "a" }], startable: ["a", "b"] }];
  expect(modelChoices(groups)).toEqual([{ provider: "s", model: "a" }, { provider: "s", model: "b", restart: true }]);
  const down = [{ provider: "s", configured: "a", problem: "not reachable", startable: ["a", "b"] }];
  expect(modelChoices(down).map((c) => c.restart)).toEqual([true, true]);
});
