/**
 * Workspace tool tests — path confinement (lexical + symlink), strict input
 * validation (client owns it per eager_input_streaming), and tool behavior
 * against a real temp workspace with the local sandbox.
 */

import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, existsSync, realpathSync } from "node:fs";
import { writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_COMMAND_CHARS,
  MAX_WRITE_CHARS,
  resolveWorkspacePath,
  validateToolInput,
  workspaceTools,
} from "../src/tools";
import type { ToolExecutor } from "../src/tools";

const root = mkdtempSync(join(tmpdir(), "shepherd-tools-"));
const outside = mkdtempSync(join(tmpdir(), "shepherd-outside-"));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

const tools = workspaceTools({ root, sandbox: { mode: "local", network: "none" } });
const byName = new Map(tools.map((t) => [t.name, t]));
const get = (name: string): ToolExecutor => {
  const t = byName.get(name);
  if (t === undefined) throw new Error(`tool ${name} missing`);
  return t;
};

// ── Path confinement ────────────────────────────────────────────────────

test("resolveWorkspacePath rejects escapes, absolute paths, and junk", () => {
  expect(() => resolveWorkspacePath(root, "../outside.txt")).toThrow(/escapes the workspace/);
  expect(() => resolveWorkspacePath(root, "a/../../outside.txt")).toThrow(/escapes the workspace/);
  expect(() => resolveWorkspacePath(root, "/etc/passwd")).toThrow(/absolute paths/);
  expect(() => resolveWorkspacePath(root, "")).toThrow(/non-empty string/);
  expect(() => resolveWorkspacePath(root, 123)).toThrow(/non-empty string/);
  expect(resolveWorkspacePath(root, "src/a.ts")).toBe(join(realpathSync(root), "src/a.ts"));
});

test("resolveWorkspacePath catches symlink escapes", () => {
  symlinkSync(outside, join(root, "escape"));
  expect(() => resolveWorkspacePath(root, "escape/secret.txt")).toThrow(/through a symlink/);
  rmSync(join(root, "escape"), { force: true });
});

// ── Strict input validation ─────────────────────────────────────────────

const readSchema = get("read_file").definition.input_schema;

test("validateToolInput enforces the strict read_file schema", () => {
  // nullable union fields accept null
  expect(validateToolInput(readSchema, { path: "a.ts", offset: null, limit: null })).toBeNull();
  // non-object inputs → INVALID_JSON prefix (caller feeds JSON.stringify({INVALID_JSON: input}))
  expect(validateToolInput(readSchema, "not json")).toContain("INVALID_JSON");
  expect(validateToolInput(readSchema, null)).toContain("INVALID_JSON");
  expect(validateToolInput(readSchema, ["a"])).toContain("INVALID_JSON");
  // required fields
  expect(validateToolInput(readSchema, { path: "a.ts", offset: null })).toBe('missing required field "limit"');
  // strict: extra keys rejected
  expect(validateToolInput(readSchema, { path: "a.ts", offset: null, limit: null, extra: 1 })).toContain('unknown field "extra"');
  // types
  expect(validateToolInput(readSchema, { path: 123, offset: null, limit: null })).toContain('field "path" expected type string');
  expect(validateToolInput(readSchema, { path: "a.ts", offset: "5", limit: null })).toContain('field "offset" expected type integer');
  expect(validateToolInput(readSchema, { path: null, offset: null, limit: null })).toContain('field "path" must not be null');
});

// ── read_file ───────────────────────────────────────────────────────────

test("read_file line-numbers, pages, and reports beyond-EOF", async () => {
  await writeFile(join(root, "greek.txt"), "alpha\nbeta\ngamma");
  const full = await get("read_file").execute({ path: "greek.txt", offset: null, limit: null });
  expect(full.content).toBe("1|alpha\n2|beta\n3|gamma");
  expect(full.isError).toBeUndefined();

  const page = await get("read_file").execute({ path: "greek.txt", offset: 2, limit: 1 });
  expect(page.content).toBe("2|beta");

  const beyond = await get("read_file").execute({ path: "greek.txt", offset: 99, limit: null });
  expect(beyond.isError).toBe(true);
  expect(beyond.content).toBe("offset 99 is beyond the end of the file (3 lines)");

  // offset at exactly EOF errors rather than returning an empty page
  const eof = await get("read_file").execute({ path: "greek.txt", offset: 4, limit: null });
  expect(eof.isError).toBe(true);
});

test("read_file on an empty file reports (empty file)", async () => {
  await writeFile(join(root, "empty.txt"), "");
  const res = await get("read_file").execute({ path: "empty.txt", offset: null, limit: null });
  expect(res.content).toBe("(empty file)");
  expect(res.isError).toBeUndefined();
});

test("read_file truncates oversized output with a paging hint", async () => {
  const big = Array.from({ length: 600 }, (_, i) => `line ${i} ${"x".repeat(80)}`).join("\n");
  await writeFile(join(root, "big.txt"), big);
  const res = await get("read_file").execute({ path: "big.txt", offset: null, limit: null });
  expect(res.content).toContain("[truncated at 50000 chars");
  expect(res.content.length).toBeLessThan(50_100);
});

// ── write_file / edit_file ──────────────────────────────────────────────

test("write_file creates parents and reports chars written", async () => {
  const res = await get("write_file").execute({ path: "nested/deep/file.txt", content: "hello" });
  expect(res.content).toBe("wrote 5 chars to nested/deep/file.txt");
  expect(res.isError).toBeUndefined();
  expect(await readFile(join(root, "nested/deep/file.txt"), "utf8")).toBe("hello");

  const big = await get("write_file").execute({ path: "big2.txt", content: "x".repeat(MAX_WRITE_CHARS + 1) });
  expect(big.isError).toBe(true);
  expect(big.content).toContain("content exceeds");

  const escape = await get("write_file").execute({ path: "../nope.txt", content: "x" });
  expect(escape.isError).toBe(true);
  expect(escape.content).toContain("escapes the workspace");

  const nonString = await get("write_file").execute({ path: "a.txt", content: 42 });
  expect(nonString.isError).toBe(true);
  expect(nonString.content).toBe("content must be a string");
});

test("edit_file requires uniqueness, supports replace_all, rejects no-ops", async () => {
  await writeFile(join(root, "code.txt"), "const x = 1;\nconst x = 2;\n");
  const dup = await get("edit_file").execute({ path: "code.txt", old_string: "const x = ", new_string: "let x = ", replace_all: false });
  expect(dup.isError).toBe(true);
  expect(dup.content).toContain("occurs 2 times");

  const all = await get("edit_file").execute({ path: "code.txt", old_string: "const x = ", new_string: "let x = ", replace_all: true });
  expect(all.content).toBe("edited code.txt (2 occurrence(s) replaced)");
  expect(await readFile(join(root, "code.txt"), "utf8")).toBe("let x = 1;\nlet x = 2;\n");

  await writeFile(join(root, "uniq.txt"), "aaa bbb ccc");
  const uniq = await get("edit_file").execute({ path: "uniq.txt", old_string: "bbb", new_string: "B", replace_all: null });
  expect(uniq.content).toBe("edited uniq.txt (1 occurrence(s) replaced)");

  const missing = await get("edit_file").execute({ path: "uniq.txt", old_string: "zzz", new_string: "z", replace_all: false });
  expect(missing.isError).toBe(true);
  expect(missing.content).toContain("old_string not found");

  const noop = await get("edit_file").execute({ path: "uniq.txt", old_string: "B", new_string: "B", replace_all: false });
  expect(noop.isError).toBe(true);
  expect(noop.content).toContain("no-op");
});

// ── run_command (local sandbox) ─────────────────────────────────────────

test("run_command returns exit codes as data, enforces timeouts and caps", async () => {
  const ok = await get("run_command").execute({ command: "echo hello", timeout_ms: null });
  expect(ok.isError).toBeUndefined();
  expect(ok.content).toContain("exit code: 0");
  expect(ok.content).toContain("hello");

  // Non-zero exit is DATA (the fix agent reads test failures), not a tool error.
  const fail = await get("run_command").execute({ command: "exit 3", timeout_ms: null });
  expect(fail.isError).toBeUndefined();
  expect(fail.content).toContain("exit code: 3");

  const timedOut = await get("run_command").execute({ command: "sleep 5", timeout_ms: 200 });
  expect(timedOut.isError).toBe(true);
  expect(timedOut.content).toBe("command timed out after 200ms");

  const empty = await get("run_command").execute({ command: "   ", timeout_ms: null });
  expect(empty.isError).toBe(true);
  expect(empty.content).toBe("command must be a non-empty string");

  const tooLong = await get("run_command").execute({ command: `echo ${"x".repeat(MAX_COMMAND_CHARS)}`, timeout_ms: null });
  expect(tooLong.isError).toBe(true);
  expect(tooLong.content).toBe(`command exceeds ${MAX_COMMAND_CHARS} chars`);
});

// ── Definitions ─────────────────────────────────────────────────────────

test("all tool definitions are strict schemas", () => {
  for (const tool of tools) {
    expect(tool.definition.strict).toBe(true);
    const schema = tool.definition.input_schema as Record<string, unknown>;
    expect(schema["additionalProperties"]).toBe(false);
    const props = schema["properties"] as Record<string, unknown>;
    const required = schema["required"] as string[];
    expect(required.length).toBe(Object.keys(props).length);
  }
  expect(existsSync(join(root, "greek.txt"))).toBe(true);
});