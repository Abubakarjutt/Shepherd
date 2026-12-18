/**
 * Code index tests — deterministic AST extraction (parser), incremental
 * persistence + freshness (store), ranked retrieval / skeletons / call tracing /
 * repo map (query), and the four index tools wired into workspaceTools. No live
 * API calls: everything runs off throwaway temp workspaces on disk.
 */

import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseFile, languageForPath, SUPPORTED_LANGUAGES } from "../src/index/parser";
import { CodeIndex } from "../src/index/store";
import { findCode, fileApi, traceCalls, repoMap, estimateTokens } from "../src/index/query";
import { indexTools } from "../src/index/tools";
import { workspaceTools, validateToolInput } from "../src/tools";
import type { IndexDoc } from "../src/index/types";

// ── Fixture workspace ───────────────────────────────────────────────────

const FIXTURES: Record<string, string> = {
  "src/util.ts": `/** Add two numbers. */
export function add(a: number, b: number): number {
  return a + b;
}

export function main(): number {
  return add(1, 2);
}
`,
  "src/app.py": `# Compute the total.
def total(xs):
    return sum(xs)
`,
  "src/verbose.ts": `export function verbose(): number {
  let total = 0;
  for (let i = 0; i < 1000; i++) {
    total += i * i;
    total += Math.sqrt(i);
    total -= i % 7;
    total = total % 1000000;
    total += i % 3;
  }
  return total;
}
`,
};

const cleanups: string[] = [];
function makeWorkspace(files: Record<string, string> = FIXTURES): string {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-index-"));
  cleanups.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}
afterAll(() => {
  for (const d of cleanups) rmSync(d, { recursive: true, force: true });
});

async function builtDoc(files: Record<string, string> = FIXTURES): Promise<IndexDoc> {
  const ws = makeWorkspace(files);
  const index = new CodeIndex(ws);
  await index.build();
  const doc = index.getDoc();
  if (doc === null) throw new Error("index build produced no doc");
  return doc;
}

// ── parser ──────────────────────────────────────────────────────────────

test("languageForPath maps extensions to bundled grammars", () => {
  expect(languageForPath("src/a.ts")).toBe("typescript");
  expect(languageForPath("src/a.tsx")).toBe("tsx");
  expect(languageForPath("src/a.js")).toBe("javascript");
  expect(languageForPath("app.py")).toBe("python");
  expect(languageForPath("main.go")).toBe("go");
  expect(languageForPath("lib.rs")).toBe("rust");
  expect(languageForPath("A.java")).toBe("java");
  expect(languageForPath("run.sh")).toBe("bash");
  expect(languageForPath("notes.txt")).toBeNull();
  expect(languageForPath("Makefile")).toBeNull();
});

test("SUPPORTED_LANGUAGES lists the bundled grammars", () => {
  for (const lang of ["typescript", "tsx", "javascript", "python", "go", "rust", "java", "bash"]) {
    expect(SUPPORTED_LANGUAGES).toContain(lang);
  }
});

test("parseFile extracts TS symbols, parents, doc comments, and call edges", async () => {
  const code = `/** Add two numbers. */
export function add(a: number, b: number): number {
  return a + b;
}

class Calculator {
  /** Multiply via add. */
  multiply(x: number, y: number): number {
    return add(x, y);
  }
}
`;
  const result = await parseFile("src/calc.ts", code);
  expect(result).not.toBeNull();
  expect(result?.language).toBe("typescript");
  const byName = new Map((result?.symbols ?? []).map((s) => [s.name, s]));
  const add = byName.get("add");
  expect(add?.kind).toBe("function");
  expect(add?.doc).toContain("Add two numbers");
  expect(byName.get("Calculator")?.kind).toBe("class");
  const multiply = byName.get("multiply");
  expect(multiply?.kind).toBe("method");
  expect(multiply?.parent).toBe("Calculator");
  const edge = (result?.edges ?? []).find((e) => e.kind === "call" && e.toName === "add");
  expect(edge?.fromSymbol).toBe("multiply");
});

test("parseFile extracts Python functions, docs, and call edges", async () => {
  const code = `# Compute the total.
def total(xs):
    return sum(xs)
`;
  const result = await parseFile("app.py", code);
  expect(result?.language).toBe("python");
  const total = (result?.symbols ?? []).find((s) => s.name === "total");
  expect(total?.kind).toBe("function");
  expect(total?.doc).toContain("Compute the total");
  const edge = (result?.edges ?? []).find((e) => e.kind === "call" && e.toName === "sum");
  expect(edge?.fromSymbol).toBe("total");
});

test("parseFile extracts Go, Rust, Java, and Bash symbols", async () => {
  const go = await parseFile("main.go", "package main\n\n// Run does the thing.\nfunc Run() {\n\tHelper()\n}\n");
  expect(go?.symbols.some((s) => s.name === "Run" && s.kind === "function")).toBe(true);

  const rust = await parseFile("lib.rs", "struct Point {\n    x: i32,\n}\n\nimpl Point {\n    fn new() -> Point {\n        Point { x: 0 }\n    }\n}\n");
  expect(rust?.symbols.some((s) => s.name === "Point" && s.kind === "struct")).toBe(true);
  expect(rust?.symbols.some((s) => s.name === "new" && s.kind === "method")).toBe(true);

  const java = await parseFile("A.java", "public class A {\n    public void run() {\n        helper();\n    }\n}\n");
  expect(java?.symbols.some((s) => s.name === "A" && s.kind === "class")).toBe(true);
  expect(java?.symbols.some((s) => s.name === "run" && s.kind === "method")).toBe(true);

  const bash = await parseFile("run.sh", "#!/usr/bin/env bash\n# greets\ngreet() {\n  echo hi\n}\n");
  expect(bash?.symbols.some((s) => s.name === "greet" && s.kind === "function")).toBe(true);
});

test("parseFile returns null for unsupported extensions", async () => {
  expect(await parseFile("notes.txt", "hello")).toBeNull();
});

// ── store ───────────────────────────────────────────────────────────────

test("CodeIndex.build indexes the workspace and getDoc reflects it", async () => {
  const ws = makeWorkspace();
  const index = new CodeIndex(ws);
  const report = await index.build();
  expect(report.ok).toBe(true);
  expect(report.indexedFiles).toBe(3);
  const doc = index.getDoc();
  expect(doc?.files["src/util.ts"]).toBeDefined();
  expect(doc?.files["src/util.ts"]?.symbols.map((s) => s.name)).toContain("add");
  expect(doc?.files["src/app.py"]).toBeDefined();
});

test("CodeIndex.ensureFresh re-parses only changed files", async () => {
  const ws = makeWorkspace();
  const index = new CodeIndex(ws);
  await index.build();
  writeFileSync(join(ws, "src/util.ts"), "export function extra(): number {\n  return 1;\n}\n");
  const report = await index.ensureFresh();
  expect(report.stale).toContain("src/util.ts");
  const doc = index.getDoc();
  expect(doc?.files["src/util.ts"]?.symbols.map((s) => s.name)).toContain("extra");
  // unchanged files stay fresh (not re-parsed)
  expect(report.stale).not.toContain("src/app.py");
});

test("CodeIndex.check flags stale and removed files without mutating", async () => {
  const ws = makeWorkspace();
  const index = new CodeIndex(ws);
  await index.build();
  let check = await index.check();
  expect(check.ok).toBe(true);

  writeFileSync(join(ws, "src/util.ts"), "export function changed(): number {\n  return 1;\n}\n");
  check = await index.check();
  expect(check.ok).toBe(false);
  expect(check.stale).toContain("src/util.ts");

  unlinkSync(join(ws, "src/app.py"));
  check = await index.check();
  expect(check.ok).toBe(false);
  expect(check.removed).toContain("src/app.py");
});

test("CodeIndex.check reports not-built when no index exists", async () => {
  const ws = makeWorkspace();
  const index = new CodeIndex(ws);
  const check = await index.check();
  expect(check.ok).toBe(false);
  expect(check.indexedFiles).toBe(0);
});

test("CodeIndex indexes git-visible files and skips gitignored dirs", async () => {
  const ws = makeWorkspace();
  // Simulate the research/repos/ pollution case: a cloned reference repo dir,
  // gitignored, that the raw walk would happily index.
  writeFileSync(join(ws, ".gitignore"), "research/\n");
  mkdirSync(join(ws, "research/repos"), { recursive: true });
  writeFileSync(join(ws, "research/repos/cloned.ts"), "export function cloned(): void {}\n");
  const init = Bun.spawn({ cmd: ["git", "init", "-q"], cwd: ws, stdout: "pipe", stderr: "pipe" });
  await init.exited;

  const index = new CodeIndex(ws);
  await index.build();
  const doc = index.getDoc();
  // Untracked-but-not-ignored files are indexed (--others --exclude-standard).
  expect(doc?.files["src/util.ts"]).toBeDefined();
  expect(doc?.files["src/app.py"]).toBeDefined();
  // Ignored material never enters the index — and check() agrees it is fresh.
  expect(doc?.files["research/repos/cloned.ts"]).toBeUndefined();
  expect(Object.keys(doc?.files ?? {}).every((p) => !p.startsWith("research/"))).toBe(true);
  expect((await index.check()).ok).toBe(true);
});

// ── query ───────────────────────────────────────────────────────────────

test("findCode ranks symbol matches and accounts source tokens", async () => {
  const doc = await builtDoc();
  const result = findCode(doc, "add");
  expect(result.matches.length).toBeGreaterThan(0);
  expect(result.matches[0]?.name).toBe("add");
  expect(result.matches[0]?.file).toBe("src/util.ts");
  expect(result.sourceTokens).toBeGreaterThan(0);
});

test("findCode filters by kind and path prefix", async () => {
  const doc = await builtDoc();
  const onlyFunctions = findCode(doc, "total", { kind: "function" });
  expect(onlyFunctions.matches.some((m) => m.name === "total")).toBe(true);
  const prefixed = findCode(doc, "verbose", { pathPrefix: "src/" });
  expect(prefixed.matches.some((m) => m.name === "verbose")).toBe(true);
  const none = findCode(doc, "verbose", { pathPrefix: "other/" });
  expect(none.matches.length).toBe(0);
});

test("fileApi returns the file skeleton, null for misses", async () => {
  const doc = await builtDoc();
  const api = fileApi(doc, "src/util.ts");
  expect(api).not.toBeNull();
  expect(api?.entries.map((e) => e.name)).toContain("add");
  expect(api?.entries.map((e) => e.name)).toContain("main");
  expect(api?.sourceTokens).toBeGreaterThan(0);
  expect(fileApi(doc, "nope.ts")).toBeNull();
});

test("traceCalls walks callers and callees by name", async () => {
  const doc = await builtDoc();
  const callers = traceCalls(doc, "add", "callers", 1);
  expect(callers.nodes.map((n) => n.name)).toContain("main");
  const callees = traceCalls(doc, "main", "callees", 1);
  expect(callees.nodes.map((n) => n.name)).toContain("add");
  const missing = traceCalls(doc, "nonexistent", "callers", "all");
  expect(missing.nodes.length).toBe(0);
});

test("repoMap reports directories and coupling hubs", async () => {
  const doc = await builtDoc();
  const map = repoMap(doc);
  expect(map.totalFiles).toBe(3);
  expect(map.dirs.some((d) => d.dir === "src")).toBe(true);
  // add is called by main → a hub with incoming > 0
  expect(map.hubs.some((h) => h.name === "add" && h.incoming > 0)).toBe(true);
  expect(map.sourceTokens).toBeGreaterThan(0);
});

test("estimateTokens is ~4 chars per token", () => {
  expect(estimateTokens(0)).toBe(0);
  expect(estimateTokens(4)).toBe(1);
  expect(estimateTokens(40)).toBe(10);
});

// ── tools ───────────────────────────────────────────────────────────────

test("indexTools exposes the four index tools", () => {
  const ws = makeWorkspace();
  const tools = indexTools(ws);
  const names = tools.map((t) => t.name);
  expect(names).toContain("find_code");
  expect(names).toContain("file_api");
  expect(names).toContain("trace_calls");
  expect(names).toContain("repo_map");
  expect(tools.length).toBe(4);
});

const toolNames = ["find_code", "file_api", "trace_calls", "repo_map"] as const;
type ToolName = (typeof toolNames)[number];
function getTool(tools: ReturnType<typeof indexTools>, name: ToolName) {
  const t = tools.find((x) => x.name === name);
  if (t === undefined) throw new Error(`tool ${name} missing`);
  return t;
}

test("find_code returns ranked matches from the built index", async () => {
  const tools = indexTools(makeWorkspace());
  const res = await getTool(tools, "find_code").execute({ query: "add", kind: null, path_prefix: null, limit: null });
  expect(res.isError).toBeUndefined();
  expect(res.content).toContain("add");
  expect(res.content).toContain("src/util.ts");
});

test("file_api returns a skeleton and reports token savings on a verbose file", async () => {
  const tools = indexTools(makeWorkspace());
  const res = await getTool(tools, "file_api").execute({ path: "src/verbose.ts" });
  expect(res.isError).toBeUndefined();
  expect(res.content).toContain("verbose");
  // the skeleton is far shorter than the file body → savings should be reported
  expect(res.content).toContain("[index] tokens saved");
});

test("trace_calls walks the call graph", async () => {
  const tools = indexTools(makeWorkspace());
  const res = await getTool(tools, "trace_calls").execute({ symbol: "add", direction: "callers", depth: null });
  expect(res.isError).toBeUndefined();
  expect(res.content).toContain("main");
});

test("repo_map orients the repository", async () => {
  const tools = indexTools(makeWorkspace());
  const res = await getTool(tools, "repo_map").execute({});
  expect(res.isError).toBeUndefined();
  expect(res.content).toContain("Repository map");
  expect(res.content).toContain("src");
});

test("index tools reject invalid input", async () => {
  const tools = indexTools(makeWorkspace());
  const find = getTool(tools, "find_code");
  const file = getTool(tools, "file_api");
  const trace = getTool(tools, "trace_calls");

  expect((await find.execute({ query: "", kind: null, path_prefix: null, limit: null })).isError).toBe(true);
  expect((await find.execute({ query: "add", kind: "bogus", path_prefix: null, limit: null })).isError).toBe(true);
  expect((await file.execute({ path: "/etc/passwd" })).isError).toBe(true);
  expect((await file.execute({ path: "" })).isError).toBe(true);
  expect((await trace.execute({ symbol: "add", direction: "sideways", depth: null })).isError).toBe(true);
  expect((await trace.execute({ symbol: "add", direction: "callers", depth: 0 })).isError).toBe(true);
});

test("index tool schemas are strict (client-owned validation)", () => {
  const tools = indexTools(makeWorkspace());
  const schema = getTool(tools, "find_code").definition.input_schema;
  expect(validateToolInput(schema, { query: "add", kind: null, path_prefix: null, limit: null })).toBeNull();
  expect(validateToolInput(schema, { query: "add", kind: null, path_prefix: null, limit: null, extra: 1 })).toContain("unknown field");
  expect(validateToolInput(schema, { query: "add", kind: null })).toContain("missing required field");
  expect(validateToolInput(schema, { query: 1, kind: null, path_prefix: null, limit: null })).toContain("expected type string");
});

// ── wiring ──────────────────────────────────────────────────────────────

test("workspaceTools includes the four index tools alongside file tools", () => {
  const ws = makeWorkspace();
  const tools = workspaceTools({ root: ws, sandbox: { mode: "local", network: "none" } });
  const names = tools.map((t) => t.name);
  for (const n of ["read_file", "write_file", "edit_file", "glob", "grep", "run_command", ...toolNames]) {
    expect(names).toContain(n);
  }
});

// ── grep group-by-symbol ────────────────────────────────────────────────

const grepBase = { path: null, glob: null, ignore_case: null, output_mode: null, max_results: null };

function getGrep(ws: string) {
  const tools = workspaceTools({ root: ws, sandbox: { mode: "local", network: "none" } });
  const grep = tools.find((t) => t.name === "grep");
  if (grep === undefined) throw new Error("grep tool missing");
  return grep;
}

test("grep group_by_symbol groups matches under their enclosing symbols", async () => {
  const ws = makeWorkspace();
  const res = await getGrep(ws).execute({ pattern: "add", ...grepBase, group_by_symbol: true });
  expect(res.isError).toBeUndefined();
  expect(res.content).toContain("src/util.ts:");
  expect(res.content).toContain("[function] add (L2-4)");
  expect(res.content).toContain("2: export function add(a: number, b: number): number {");
  expect(res.content).toContain("[function] main (L6-8)");
  expect(res.content).toContain("7:   return add(1, 2);");
});

test("grep default output stays flat when group_by_symbol is null", async () => {
  const ws = makeWorkspace();
  const res = await getGrep(ws).execute({ pattern: "add", ...grepBase, group_by_symbol: null });
  expect(res.isError).toBeUndefined();
  expect(res.content).toBe(
    "src/util.ts:2:export function add(a: number, b: number): number {\nsrc/util.ts:7:  return add(1, 2);",
  );
});

test("grep group_by_symbol rejects non-content output modes", async () => {
  const ws = makeWorkspace();
  const res = await getGrep(ws).execute({ pattern: "add", ...grepBase, output_mode: "count", group_by_symbol: true });
  expect(res.isError).toBe(true);
  expect(res.content).toBe("group_by_symbol applies only to content mode");
});

test("grep group_by_symbol gathers unmatched lines under (top-level)", async () => {
  const ws = makeWorkspace({
    "src/script.ts": `console.log("hello");\nexport function named(): void {\n  console.log("inside");\n}\n`,
  });
  const res = await getGrep(ws).execute({ pattern: "console.log", ...grepBase, group_by_symbol: true });
  expect(res.isError).toBeUndefined();
  expect(res.content).toContain("(top-level)");
  expect(res.content).toContain("1: console.log(\"hello\");");
  expect(res.content).toContain("[function] named (L2-4)");
  expect(res.content).toContain("3:   console.log(\"inside\");");
});