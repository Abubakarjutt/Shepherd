/** The approval prompt's keys. */

import { describe, expect, test } from "bun:test";
import { approvalKey, approvalOptions, commandFamily, POINTER_START } from "../src/chat/approval";

const press = (input: string, key = {}, pointer = POINTER_START, tool = "run_command", resource = "rm -rf build") =>
  approvalKey(tool, resource, pointer, input, key);

describe("approvalKey", () => {
  test("Enter does nothing until the pointer has moved", () => {
    expect(press("", { return: true })).toBeNull();
  });

  test("the arrows move and wrap, and Enter then confirms", () => {
    expect(press("", { upArrow: true })).toEqual({ pointer: { index: 2, moved: true } });
    expect(press("", { downArrow: true })).toEqual({ pointer: { index: 1, moved: true } });
    expect(press("", { return: true }, { index: 1, moved: true })).toEqual({ choice: "always" });
    expect(press("", { return: true }, { index: 0, moved: true })).toEqual({ choice: "allow" });
  });

  test("numbers and letters decide at once", () => {
    const expected = { "1": "allow", y: "allow", "2": "always", a: "always", "3": "deny", n: "deny", f: "always-family", b: "always-all" };
    for (const [input, choice] of Object.entries(expected)) expect(press(input)).toEqual({ choice } as never);
    expect(press("", { escape: true })).toEqual({ choice: "deny" });
    expect(press("x")).toBeNull();
  });

  test("command grants are for commands only", () => {
    expect(press("f", {}, POINTER_START, "write_file", "a.ts")).toBeNull();
    expect(press("b", {}, POINTER_START, "write_file", "a.ts")).toBeNull();
    expect(press("f", {}, POINTER_START, "run_command", "  ")).toBeNull();
    expect(commandFamily("run_command", " git status ")).toBe("git");
  });

  test("a plan can never be allowed for good", () => {
    expect(approvalOptions("exit_plan_mode").map((o) => o.choice)).toEqual(["allow", "deny"]);
    for (const input of ["a", "f", "b"]) expect(press(input, {}, POINTER_START, "exit_plan_mode", "plan")).toBeNull();
    for (const input of ["2", "3", "n"]) expect(press(input, {}, POINTER_START, "exit_plan_mode", "plan")).toEqual({ choice: "deny" });
  });
});
