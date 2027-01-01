import { expect, test } from "bun:test";
import { tddMandate } from "../src/chat/prompt";

test("tddMandate returns null when tdd is undefined", () => {
  expect(tddMandate(undefined)).toBeNull();
});

test("tddMandate returns null when tdd is disabled", () => {
  expect(tddMandate({ enabled: false })).toBeNull();
});

test("tddMandate returns mandate text when tdd is enabled", () => {
  const mandate = tddMandate({ enabled: true });
  expect(mandate).not.toBeNull();
  expect(mandate).toContain("TDD");
  expect(mandate).toContain("Tests-first");
});

test("tddMandate contains the three TDD workflow rules", () => {
  const mandate = tddMandate({ enabled: true });
  expect(mandate).toContain("Tests-first");
  expect(mandate).toContain("Code to pass");
  expect(mandate).toContain("Fix code, not tests");
});