/**
 * Writable workspace memory (B4): the /remember store — dated appends,
 * normalized dedupe, per-fact and store caps, and the never-throws loader
 * that feeds the chat system prompt.
 */
import { afterAll, test, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  loadMemory,
  rememberFact,
  memoryFilePath,
  FACT_MAX_CHARS,
  MEMORY_MAX_CHARS,
} from "../src/chat/memory";

const made: string[] = [];
/** Each test gets its own fresh workspace — no shared-directory reuse. */
function ws(): string {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-memory-"));
  made.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const at = new Date("2026-12-21T12:30:00.000Z");

test("rememberFact creates the store with a dated bullet", () => {
  const dir = ws();
  const result = rememberFact(dir, "the deploy script lives in scripts/deploy.sh", at);
  expect(result.status).toBe("remembered");
  expect(result.detail).toBe(memoryFilePath(dir));
  expect(result.factCount).toBe(1);
  expect(readFileSync(memoryFilePath(dir), "utf8")).toBe(
    "- 2026-12-21: the deploy script lives in scripts/deploy.sh\n",
  );
});

test("a second fact appends below the first — order preserved", () => {
  const dir = ws();
  rememberFact(dir, "first fact", at);
  const second = rememberFact(dir, "second fact", at);
  expect(second.status).toBe("remembered");
  expect(second.factCount).toBe(2);
  const lines = readFileSync(memoryFilePath(dir), "utf8").trim().split("\n");
  expect(lines[0]).toBe("- 2026-12-21: first fact");
  expect(lines[1]).toBe("- 2026-12-21: second fact");
});

test("the same fact twice is refused as duplicate — case and whitespace variants included", () => {
  const dir = ws();
  rememberFact(dir, "always use bun run test, never bare bun test", at);
  const again = rememberFact(dir, "always use bun run test, never bare bun test", at);
  expect(again.status).toBe("duplicate");
  expect(again.detail).toContain("already recorded");
  const variant = rememberFact(dir, "Always Use  Bun Run Test, never bare bun test", at);
  expect(variant.status).toBe("duplicate");
  expect(readFileSync(memoryFilePath(dir), "utf8").trim().split("\n").length).toBe(1);
});

test("empty and oversized facts are refused before touching the file", () => {
  const dir = ws();
  expect(rememberFact(dir, "   ", at).status).toBe("empty");
  const long = rememberFact(dir, "x".repeat(FACT_MAX_CHARS + 1), at);
  expect(long.status).toBe("too-long");
  expect(long.detail).toContain(String(FACT_MAX_CHARS));
  expect(existsSync(memoryFilePath(dir))).toBe(false);
});

test("a full store refuses the append — fail-closed, file untouched", () => {
  const dir = ws();
  mkdirSync(join(dir, ".shepherd"), { recursive: true });
  const filler = "- 2026-12-20: ".padEnd(MEMORY_MAX_CHARS - 10, "x");
  writeFileSync(memoryFilePath(dir), `${filler}\n`, "utf8");
  const result = rememberFact(dir, "one more fact", at);
  expect(result.status).toBe("full");
  expect(result.detail).toContain("prune");
  expect(readFileSync(memoryFilePath(dir), "utf8")).toBe(`${filler}\n`);
});

test("rememberFact without an explicit clock stamps today's date", () => {
  const dir = ws();
  const result = rememberFact(dir, "fact stamped with the real clock");
  expect(result.status).toBe("remembered");
  expect(readFileSync(memoryFilePath(dir), "utf8")).toMatch(
    /^- \d{4}-\d{2}-\d{2}: fact stamped with the real clock\n$/,
  );
});

test("loadMemory: missing store reads as empty", () => {
  expect(loadMemory(ws())).toBe("");
});

test("loadMemory: an unreadable store (directory at the path) reads as empty — never throws", () => {
  const dir = ws();
  mkdirSync(join(dir, ".shepherd"), { recursive: true });
  mkdirSync(memoryFilePath(dir)); // a directory named memory.md → readFileSync throws EISDIR
  expect(loadMemory(dir)).toBe("");
});

test("loadMemory trims surrounding whitespace", () => {
  const dir = ws();
  mkdirSync(join(dir, ".shepherd"), { recursive: true });
  writeFileSync(memoryFilePath(dir), "\n\n- 2026-12-21: fact\n\n", "utf8");
  expect(loadMemory(dir)).toBe("- 2026-12-21: fact");
});