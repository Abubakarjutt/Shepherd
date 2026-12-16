/**
 * M6 project-context discovery tests — AGENTS.md / CLAUDE.md walk-up,
 * root-first ordering, the char cap, and robustness (missing dir, directory
 * named like a context file). All filesystem work in a temp tree.
 */
import { test, expect, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProjectContext, MAX_CONTEXT_CHARS } from "../src/context/agents";

const root = mkdtempSync(join(tmpdir(), "shepherd-context-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("no context files → empty result", () => {
  const dir = join(root, "empty");
  mkdirSync(dir, { recursive: true });
  const ctx = loadProjectContext(dir);
  expect(ctx.files).toEqual([]);
  expect(ctx.text).toBe("");
});

test("walks up from cwd collecting AGENTS.md and CLAUDE.md, root-first", () => {
  const a = join(root, "walk");
  const b = join(a, "b");
  const c = join(b, "c");
  mkdirSync(c, { recursive: true });
  writeFileSync(join(a, "AGENTS.md"), "root-level rules");
  writeFileSync(join(b, "CLAUDE.md"), "mid-level rules");
  writeFileSync(join(c, "AGENTS.md"), "leaf rules");

  const ctx = loadProjectContext(c);
  // Root-first ordering: the walk-up chain is reversed before collection.
  expect(ctx.files.map((f) => f.relativePath)).toEqual(["../../AGENTS.md", "../CLAUDE.md", "AGENTS.md"]);
  expect(ctx.text).toContain("root-level rules");
  expect(ctx.text).toContain("mid-level rules");
  expect(ctx.text).toContain("leaf rules");
  // Root-first means root content appears before leaf content.
  expect(ctx.text.indexOf("root-level rules")).toBeLessThan(ctx.text.indexOf("leaf rules"));
});

test("both filenames in one directory are both injected (AGENTS.md first)", () => {
  const dir = join(root, "both");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "AGENTS.md"), "agents content");
  writeFileSync(join(dir, "CLAUDE.md"), "claude content");
  const ctx = loadProjectContext(dir);
  expect(ctx.files.length).toBe(2);
  expect(ctx.text.indexOf("agents content")).toBeLessThan(ctx.text.indexOf("claude content"));
});

test("combined text is capped at MAX_CONTEXT_CHARS with a truncation marker", () => {
  const dir = join(root, "big");
  mkdirSync(dir, { recursive: true });
  // Two oversized files: the first is truncated, the second never makes it in.
  writeFileSync(join(dir, "AGENTS.md"), "x".repeat(MAX_CONTEXT_CHARS + 5_000));
  writeFileSync(join(dir, "CLAUDE.md"), "y".repeat(1_000));
  const ctx = loadProjectContext(dir);
  expect(ctx.text.length).toBeLessThanOrEqual(MAX_CONTEXT_CHARS);
  expect(ctx.text).toContain("[truncated");
  expect(ctx.text).not.toContain("y".repeat(1_000));
});

test("a directory named AGENTS.md is skipped, not fatal", () => {
  const dir = join(root, "dirfile");
  mkdirSync(join(dir, "AGENTS.md"), { recursive: true }); // readFileSync → EISDIR
  const ctx = loadProjectContext(dir);
  expect(ctx.files).toEqual([]);
  expect(ctx.text).toBe("");
});

test("relativePath is relative to the cwd (../ for parents)", () => {
  const a = join(root, "rel");
  const nested = join(a, "sub");
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(a, "AGENTS.md"), "parent rules");
  const ctx = loadProjectContext(nested);
  expect(ctx.files[0]?.relativePath).toBe("../AGENTS.md");
  expect(ctx.files[0]?.path).toBe(join(a, "AGENTS.md"));
});