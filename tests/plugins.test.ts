/**
 * Plugin loader tests (D4) — config-declared in-process plugin modules
 * contributing agent tools. Fixtures are .ts descriptor modules written to a
 * FRESH temp dir per writing test (dynamic import caches by URL, so each test's
 * fixture gets its own dir to avoid a stale cached module). loadPlugins is
 * fail-soft: a missing/broken/invalid plugin becomes an honest note and is
 * skipped — never fatal. Coverage: a valid plugin loads + wraps + runs, a
 * disabled plugin is noted and never imported, a missing module fails soft, an
 * invalid descriptor fails soft (unknown key / non-array tools), an invalid tool
 * name fails the WHOLE plugin soft, eager input validation short-circuits
 * execute, a thrown execute is attributed to tool + plugin, async execute is
 * awaited, inputSchema defaults to { type: "object" }, multiple plugins load in
 * config order with per-plugin notes, and no plugins configured = absent by
 * construction. Zero live API calls.
 */

import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPlugins } from "../src/plugins";
import { defaultConfig } from "../src/config";
import type { ShepherdConfig } from "../src/types";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A fresh temp dir per writing test — dynamic import caches by URL, so each
 * test's fixture gets its own dir to avoid a stale cached module. */
function freshDir(): string {
  const d = mkdtempSync(join(tmpdir(), "shepherd-plugins-"));
  dirs.push(d);
  return d;
}

function configWith(plugins: Record<string, { path: string; enabled?: boolean }>): ShepherdConfig {
  return { ...defaultConfig(), plugins };
}

test("loads a valid plugin and wraps its tool as a ToolExecutor", async () => {
  const dir = freshDir();
  writeFileSync(
    join(dir, "greet.ts"),
    `export default {
  tools: [
    { name: "greet", description: "Greet someone by name", execute: (input) => ({ content: "hi " + input.name }) },
  ],
};`,
  );
  const result = await loadPlugins(configWith({ greet: { path: "greet.ts" } }), dir);
  expect(result.extraTools.length).toBe(1);
  const tool = result.extraTools.find((t) => t.name === "greet");
  if (tool === undefined) throw new Error("greet not loaded");
  expect(tool.definition.name).toBe("greet");
  expect(tool.definition.description).toBe("Greet someone by name");
  expect(result.notes).toContain("plugin: 'greet' loaded (1 tools)");
  const out = await tool.execute({ name: "ada" });
  expect(out.content).toBe("hi ada");
  expect(out.isError).toBeUndefined();
});

test("a disabled plugin is noted and skipped — never imported", async () => {
  const dir = freshDir();
  // no fixture written — a disabled plugin must not resolve/import its path
  const result = await loadPlugins(configWith({ greet: { path: "does-not-exist.ts", enabled: false } }), dir);
  expect(result.extraTools.length).toBe(0);
  expect(result.notes).toContain("plugin: 'greet' is disabled in config");
});

test("a missing module fails soft — honest note, no tools, never throws", async () => {
  const dir = freshDir();
  const result = await loadPlugins(configWith({ missing: { path: "nope.ts" } }), dir);
  expect(result.extraTools.length).toBe(0);
  expect(result.notes.length).toBe(1);
  expect(result.notes[0]?.includes("failed to load")).toBe(true);
  expect(result.notes[0]?.includes("continuing without it")).toBe(true);
});

test("an invalid descriptor fails soft (unknown key / non-array tools)", async () => {
  const dir = freshDir();
  writeFileSync(join(dir, "bad.ts"), `export default { notools: [] };`);
  const result = await loadPlugins(configWith({ bad: { path: "bad.ts" } }), dir);
  expect(result.extraTools.length).toBe(0);
  expect(result.notes[0]?.includes("failed to load")).toBe(true);

  // a separate dir + fixture for the non-array-tools case
  const dir2 = freshDir();
  writeFileSync(join(dir2, "bad2.ts"), `export default { tools: "nope" };`);
  const result2 = await loadPlugins(configWith({ bad2: { path: "bad2.ts" } }), dir2);
  expect(result2.extraTools.length).toBe(0);
  expect(result2.notes[0]?.includes("failed to load")).toBe(true);
});

test("an invalid tool name fails the WHOLE plugin soft", async () => {
  const dir = freshDir();
  writeFileSync(
    join(dir, "badname.ts"),
    `export default {
  tools: [
    { name: "bad name!", description: "x", execute: () => ({ content: "y" }) },
  ],
};`,
  );
  const result = await loadPlugins(configWith({ badname: { path: "badname.ts" } }), dir);
  expect(result.extraTools.length).toBe(0);
  expect(result.notes[0]?.includes("failed to load")).toBe(true);
});

test("wrapped execute validates input eagerly and attributes a thrown execute", async () => {
  const dir = freshDir();
  writeFileSync(
    join(dir, "wrap.ts"),
    `export default {
  tools: [
    {
      name: "guarded",
      description: "Strict schema — execute must never run on bad input",
      inputSchema: { type: "object", properties: { msg: { type: "string" } }, required: ["msg"], additionalProperties: false },
      execute: () => { throw new Error("SHOULD-NOT-BE-CALLED"); },
    },
    {
      name: "echo",
      description: "Echo the msg field",
      inputSchema: { type: "object", properties: { msg: { type: "string" } }, required: ["msg"], additionalProperties: false },
      execute: (input) => ({ content: "echo:" + input.msg }),
    },
    {
      name: "boom",
      description: "Always throws",
      execute: () => { throw new Error("kaboom"); },
    },
    {
      name: "asyncEcho",
      description: "Async execute is awaited",
      execute: async (input) => ({ content: "async:" + input.msg }),
    },
  ],
};`,
  );
  const result = await loadPlugins(configWith({ wrap: { path: "wrap.ts" } }), dir);
  expect(result.extraTools.length).toBe(4);
  expect(result.notes).toContain("plugin: 'wrap' loaded (4 tools)");

  const guarded = result.extraTools.find((t) => t.name === "guarded");
  if (guarded === undefined) throw new Error("guarded not loaded");
  const bad = await guarded.execute({});
  expect(bad.isError).toBe(true);
  expect(bad.content).toContain("missing required field");
  expect(bad.content).not.toContain("SHOULD-NOT-BE-CALLED");

  const echo = result.extraTools.find((t) => t.name === "echo");
  if (echo === undefined) throw new Error("echo not loaded");
  const ok = await echo.execute({ msg: "hi" });
  expect(ok.content).toBe("echo:hi");
  expect(ok.isError).toBeUndefined();

  const boom = result.extraTools.find((t) => t.name === "boom");
  if (boom === undefined) throw new Error("boom not loaded");
  const threw = await boom.execute({});
  expect(threw.isError).toBe(true);
  expect(threw.content).toContain("boom");
  expect(threw.content).toContain("wrap");
  expect(threw.content).toContain("kaboom");

  const asyncEcho = result.extraTools.find((t) => t.name === "asyncEcho");
  if (asyncEcho === undefined) throw new Error("asyncEcho not loaded");
  const a = await asyncEcho.execute({ msg: "z" });
  expect(a.content).toBe("async:z");
});

test("inputSchema defaults to { type: object } when omitted", async () => {
  const dir = freshDir();
  writeFileSync(
    join(dir, "noschema.ts"),
    `export default { tools: [{ name: "t", description: "d", execute: () => ({ content: "x" }) }] };`,
  );
  const result = await loadPlugins(configWith({ noschema: { path: "noschema.ts" } }), dir);
  const t = result.extraTools.find((x) => x.name === "t");
  if (t === undefined) throw new Error("t not loaded");
  expect(t.definition.input_schema).toEqual({ type: "object" });
});

test("multiple plugins load in config order with per-plugin notes", async () => {
  const dir = freshDir();
  writeFileSync(join(dir, "a.ts"), `export default { tools: [{ name: "ta", description: "a", execute: () => ({ content: "a" }) }] };`);
  writeFileSync(join(dir, "b.ts"), `export default { tools: [{ name: "tb", description: "b", execute: () => ({ content: "b" }) }] };`);
  const result = await loadPlugins(configWith({ alpha: { path: "a.ts" }, beta: { path: "b.ts" } }), dir);
  expect(result.extraTools.length).toBe(2);
  expect(result.extraTools[0]?.name).toBe("ta");
  expect(result.extraTools[1]?.name).toBe("tb");
  expect(result.notes).toContain("plugin: 'alpha' loaded (1 tools)");
  expect(result.notes).toContain("plugin: 'beta' loaded (1 tools)");
});

test("no plugins configured → no tools, no notes (absent by construction)", async () => {
  const dir = freshDir();
  const result = await loadPlugins(defaultConfig(), dir);
  expect(result.extraTools).toEqual([]);
  expect(result.notes).toEqual([]);
});