/**
 * tree-sitter symbol + wiring extraction — the deterministic AST layer of the
 * built-in index (the graphify "Part A" idea: free, no LLM, no API key).
 *
 * web-tree-sitter runs the grammars as WASM (bundled in ./wasm). For each file
 * we pull two things out of the parse tree:
 *  · symbols — definitions (functions, methods, classes, types…) with exact
 *    file:line spans, used by find_code / file_api;
 *  · edges — name-based call/import references, the wiring graph that powers
 *    trace_calls (callers/callees) and repo_map coupling.
 *
 * Wiring is name-based on purpose: AST extraction cannot resolve cross-file
 * symbol identity without a type system, so an edge says "something here calls
 * `name`". That is honest about what we know — graft does the same.
 */

import { Parser, Language } from "web-tree-sitter";
import type { Node } from "web-tree-sitter";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RefEdge, Symbol, SymbolKind } from "./types";

/** Bundled grammar WASMs live next to this module (shipped via files:["src"]). */
const WASM_DIR = join(dirname(fileURLToPath(import.meta.url)), "wasm");

/**
 * File-extension → language key. The key names the bundled WASM
 * (tree-sitter-<key>.wasm). Languages without a bundled grammar return null and
 * are skipped during indexing (grep/read_file still cover them).
 */
const EXTENSION_TO_LANGUAGE: Record<string, string> = {
  ".ts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".go": "go",
  ".rs": "rust",
  ".java": "java",
  ".sh": "bash",
  ".bash": "bash",
  ".zsh": "bash",
};

/** Language key for a path, or null when no bundled grammar exists. */
export function languageForPath(relPath: string): string | null {
  const dot = relPath.lastIndexOf(".");
  if (dot < 0) return null;
  return EXTENSION_TO_LANGUAGE[relPath.slice(dot)] ?? null;
}

/** Distinct languages with a bundled grammar (for the CLI + docs). */
export const SUPPORTED_LANGUAGES: string[] = Array.from(
  new Set(Object.values(EXTENSION_TO_LANGUAGE)),
);

// ── Language loading (lazy, cached; Parser.init once) ───────────────────

let initPromise: Promise<unknown> | null = null;
const languageCache = new Map<string, Language>();
let sharedParser: Parser | null = null;

async function getLanguage(key: string): Promise<Language> {
  if (initPromise === null) initPromise = Parser.init();
  await initPromise;
  let lang = languageCache.get(key);
  if (lang === undefined) {
    lang = await Language.load(join(WASM_DIR, `tree-sitter-${key}.wasm`));
    languageCache.set(key, lang);
  }
  return lang;
}

// ── Shared extraction helpers ───────────────────────────────────────────

function firstLine(text: string): string {
  const line = text.split("\n")[0];
  return (line ?? "").trim();
}

/**
 * Best-effort doc-comment hint: the contiguous comment (and decorator) lines
 * directly above a symbol's first line. Works on whole lines so a leading
 * `export`/`public` modifier on the symbol's own line doesn't block the scan.
 */
function leadingDocComment(content: string, startLine: number): string | null {
  const lines = content.split("\n");
  const collected: string[] = [];
  let i = startLine - 2; // 0-based index of the line above the symbol's first line
  while (i >= 0) {
    const raw = lines[i];
    if (raw === undefined) break;
    const t = raw.trim();
    if (t.startsWith("@")) { i--; continue; } // decorator — skip past it
    if (t === "") break;
    if (isCommentLine(t)) { collected.unshift(t); i--; }
    else break;
  }
  if (collected.length === 0) return null;
  const joined = collected.join(" ");
  return joined.length > 200 ? `${joined.slice(0, 200)}…` : joined;
}

function isCommentLine(t: string): boolean {
  return (
    t.startsWith("//") ||
    t.startsWith("#") ||
    t.startsWith("/*") ||
    t.startsWith("*") ||
    t.startsWith("*/") ||
    t.startsWith('"""') ||
    t.startsWith("'''") ||
    t.startsWith("--")
  );
}

function makeSymbol(node: Node, name: string, kind: SymbolKind, parent: string | null, file: string, content: string): Symbol {
  const startLine = node.startPosition.row + 1;
  const endLine = node.endPosition.row + 1;
  return {
    id: `${file}:${startLine}:${name}`,
    name,
    kind,
    file,
    startLine,
    endLine,
    startChar: node.startIndex,
    endChar: node.endIndex,
    signature: firstLine(node.text),
    parent,
    doc: leadingDocComment(content, startLine),
  };
}

/** A symbol collector that de-dupes by id (so overlapping passes don't double-add). */
function makePusher(file: string, content: string): {
  symbols: Symbol[];
  push: (node: Node, name: string, kind: SymbolKind, parent: string | null) => void;
} {
  const symbols: Symbol[] = [];
  const seen = new Set<string>();
  const push = (node: Node, name: string, kind: SymbolKind, parent: string | null): void => {
    if (name === "") return;
    const sym = makeSymbol(node, name, kind, parent, file, content);
    if (!seen.has(sym.id)) {
      seen.add(sym.id);
      symbols.push(sym);
    }
  };
  return { symbols, push };
}

/** Walk up to the nearest ancestor whose type is in `types`; return its name field (or null). */
function enclosingName(node: Node, types: Set<string>): string | null {
  let cur: Node | null = node.parent;
  while (cur !== null) {
    if (types.has(cur.type)) {
      const name = cur.childForFieldName("name");
      if (name !== null && name.text !== "") return name.text;
    }
    cur = cur.parent;
  }
  return null;
}

/** Nearest ancestor of a given node type, or null. */
function findAncestor(node: Node, type: string): Node | null {
  let cur: Node | null = node.parent;
  while (cur !== null) {
    if (cur.type === type) return cur;
    cur = cur.parent;
  }
  return null;
}

/**
 * Innermost enclosing definition name for a reference site — the symbol whose
 * body contains the call. Walks up to the nearest ancestor that is a
 * definition-like node carrying a name.
 */
function enclosingSymbolName(node: Node, types: Set<string>): string | null {
  let cur: Node | null = node.parent;
  while (cur !== null) {
    if (types.has(cur.type)) {
      const name = cur.childForFieldName("name");
      if (name !== null && name.text !== "") return name.text;
      // Definition without a name field (e.g. an arrow_function) — keep walking
      // up; its variable_declarator carrier usually carries the name.
    }
    cur = cur.parent;
  }
  return null;
}

/** Normalize a callee expression to its base identifier: obj.method → method; new Foo → Foo. */
function lastIdentifier(text: string): string {
  const t = text.trim().replace(/^new\s+/, "");
  const parts = t.split(".").map((p) => p.trim()).filter((p) => p !== "");
  let last = parts[parts.length - 1] ?? "";
  last = last.replace(/<[^<>]*>$/, ""); // trailing generics
  last = last.replace(/\(.*$/, ""); // any trailing call parens
  last = last.replace(/[!?]$/, ""); // rust macro ! / optional ?
  return last.trim();
}

/** Module source string of an import-like node (quotes stripped), or null. */
function moduleSource(node: Node): string | null {
  const field =
    node.childForFieldName("source") ??
    node.childForFieldName("module_name") ??
    node.childForFieldName("path");
  if (field !== null) {
    const txt = field.text.replace(/^['"`]|['"`]$/g, "");
    if (txt !== "") return txt;
  }
  const str = node.descendantsOfType("string")[0];
  if (str !== undefined) {
    const txt = str.text.replace(/^['"`]|['"`]$/g, "");
    if (txt !== "") return txt;
  }
  return null;
}

// ── Per-language extractors ─────────────────────────────────────────────

function extractTs(root: Node, content: string, file: string): { symbols: Symbol[]; edges: RefEdge[] } {
  const { symbols, push } = makePusher(file, content);
  const table: Array<[string, SymbolKind]> = [
    ["function_declaration", "function"],
    ["generator_function", "function"],
    ["class_declaration", "class"],
    ["abstract_class_declaration", "class"],
    ["interface_declaration", "interface"],
    ["type_alias_declaration", "type"],
    ["enum_declaration", "enum"],
  ];
  for (const [type, kind] of table) {
    for (const node of root.descendantsOfType(type)) {
      push(node, node.childForFieldName("name")?.text ?? "", kind, null);
    }
  }
  const classTypes = new Set(["class_declaration", "abstract_class_declaration"]);
  for (const node of root.descendantsOfType("method_definition")) {
    push(node, node.childForFieldName("name")?.text ?? "", "method", enclosingName(node, classTypes));
  }
  // Function-valued variables: const foo = () => {} / = function(){}.
  for (const node of root.descendantsOfType("variable_declarator")) {
    const value = node.childForFieldName("value");
    if (value === null) continue;
    if (value.type !== "arrow_function" && value.type !== "function_expression" && value.type !== "function") continue;
    push(node, node.childForFieldName("name")?.text ?? "", "function", null);
  }

  const containers = new Set([
    "function_declaration", "generator_function", "method_definition",
    "class_declaration", "abstract_class_declaration",
    "arrow_function", "function_expression", "function", "variable_declarator",
  ]);
  const edges: RefEdge[] = [];
  for (const node of root.descendantsOfType("call_expression")) {
    const fn = node.childForFieldName("function");
    if (fn === null) continue;
    const toName = lastIdentifier(fn.text);
    if (toName === "") continue;
    edges.push({ file, fromSymbol: enclosingSymbolName(node, containers), toName, kind: "call", line: node.startPosition.row + 1 });
  }
  for (const node of root.descendantsOfType("import_statement")) {
    const src = moduleSource(node);
    if (src !== null) edges.push({ file, fromSymbol: null, toName: src, kind: "import", line: node.startPosition.row + 1 });
  }
  return { symbols, edges };
}

function extractPython(root: Node, content: string, file: string): { symbols: Symbol[]; edges: RefEdge[] } {
  const { symbols, push } = makePusher(file, content);
  for (const node of root.descendantsOfType("class_definition")) {
    push(node, node.childForFieldName("name")?.text ?? "", "class", null);
  }
  const classTypes = new Set(["class_definition"]);
  for (const node of root.descendantsOfType("function_definition")) {
    const name = node.childForFieldName("name")?.text ?? "";
    const parent = enclosingName(node, classTypes);
    push(node, name, parent !== null ? "method" : "function", parent);
  }

  const containers = new Set(["function_definition", "class_definition", "lambda"]);
  const edges: RefEdge[] = [];
  for (const node of root.descendantsOfType("call")) {
    const fn = node.childForFieldName("function");
    if (fn === null) continue;
    const toName = lastIdentifier(fn.text);
    if (toName === "") continue;
    edges.push({ file, fromSymbol: enclosingSymbolName(node, containers), toName, kind: "call", line: node.startPosition.row + 1 });
  }
  for (const node of root.descendantsOfType("import_from_statement")) {
    const mod = node.childForFieldName("module_name");
    if (mod !== null && mod.text !== "") edges.push({ file, fromSymbol: null, toName: mod.text, kind: "import", line: node.startPosition.row + 1 });
  }
  for (const node of root.descendantsOfType("import_statement")) {
    const dn = node.descendantsOfType("dotted_name")[0];
    if (dn !== undefined && dn.text !== "") edges.push({ file, fromSymbol: null, toName: dn.text, kind: "import", line: node.startPosition.row + 1 });
  }
  return { symbols, edges };
}

function extractGo(root: Node, content: string, file: string): { symbols: Symbol[]; edges: RefEdge[] } {
  const { symbols, push } = makePusher(file, content);
  for (const node of root.descendantsOfType("function_declaration")) {
    push(node, node.childForFieldName("name")?.text ?? "", "function", null);
  }
  for (const node of root.descendantsOfType("method_declaration")) {
    const name = node.childForFieldName("name")?.text ?? "";
    const recv = node.childForFieldName("receiver");
    let parent: string | null = null;
    if (recv !== null) {
      const m = /\*?([A-Za-z_][A-Za-z0-9_]*)\s*\)?$/.exec(recv.text);
      if (m !== null && m[1] !== undefined) parent = m[1];
    }
    push(node, name, "method", parent);
  }
  for (const node of root.descendantsOfType("type_spec")) {
    const name = node.childForFieldName("name")?.text ?? "";
    const typeChild = node.childForFieldName("type");
    let kind: SymbolKind = "type";
    if (typeChild !== null) {
      if (typeChild.type === "struct_type") kind = "struct";
      else if (typeChild.type === "interface_type") kind = "interface";
    }
    push(node, name, kind, null);
  }

  const containers = new Set(["function_declaration", "method_declaration", "func_literal"]);
  const edges: RefEdge[] = [];
  for (const node of root.descendantsOfType("call_expression")) {
    const fn = node.childForFieldName("function");
    if (fn === null) continue;
    const toName = lastIdentifier(fn.text);
    if (toName === "") continue;
    edges.push({ file, fromSymbol: enclosingSymbolName(node, containers), toName, kind: "call", line: node.startPosition.row + 1 });
  }
  for (const node of root.descendantsOfType("import_spec")) {
    const src = moduleSource(node);
    if (src !== null) edges.push({ file, fromSymbol: null, toName: src, kind: "import", line: node.startPosition.row + 1 });
  }
  return { symbols, edges };
}

function extractRust(root: Node, content: string, file: string): { symbols: Symbol[]; edges: RefEdge[] } {
  const { symbols, push } = makePusher(file, content);
  const table: Array<[string, SymbolKind]> = [
    ["struct_item", "struct"],
    ["enum_item", "enum"],
    ["trait_item", "trait"],
  ];
  for (const [type, kind] of table) {
    for (const node of root.descendantsOfType(type)) {
      push(node, node.childForFieldName("name")?.text ?? "", kind, null);
    }
  }
  // function_item is both free functions and impl methods; disambiguate by ancestor.
  for (const node of root.descendantsOfType("function_item")) {
    const name = node.childForFieldName("name")?.text ?? "";
    const impl = findAncestor(node, "impl_item");
    if (impl !== null) {
      const t = impl.childForFieldName("type");
      push(node, name, "method", t !== null ? t.text : null);
    } else {
      push(node, name, "function", null);
    }
  }

  const containers = new Set(["function_item", "closure_expression"]);
  const edges: RefEdge[] = [];
  for (const node of root.descendantsOfType("call_expression")) {
    const fn = node.childForFieldName("function");
    if (fn === null) continue;
    const toName = lastIdentifier(fn.text);
    if (toName === "") continue;
    edges.push({ file, fromSymbol: enclosingSymbolName(node, containers), toName, kind: "call", line: node.startPosition.row + 1 });
  }
  for (const node of root.descendantsOfType("use_declaration")) {
    const t = node.text.replace(/^use\s+/, "").replace(/;\s*$/, "").trim();
    if (t !== "") edges.push({ file, fromSymbol: null, toName: t, kind: "import", line: node.startPosition.row + 1 });
  }
  return { symbols, edges };
}

function extractJava(root: Node, content: string, file: string): { symbols: Symbol[]; edges: RefEdge[] } {
  const { symbols, push } = makePusher(file, content);
  const table: Array<[string, SymbolKind]> = [
    ["class_declaration", "class"],
    ["interface_declaration", "interface"],
    ["enum_declaration", "enum"],
  ];
  for (const [type, kind] of table) {
    for (const node of root.descendantsOfType(type)) {
      push(node, node.childForFieldName("name")?.text ?? "", kind, null);
    }
  }
  const classTypes = new Set(["class_declaration", "interface_declaration", "enum_declaration"]);
  for (const node of root.descendantsOfType("method_declaration")) {
    push(node, node.childForFieldName("name")?.text ?? "", "method", enclosingName(node, classTypes));
  }
  for (const node of root.descendantsOfType("constructor_declaration")) {
    push(node, node.childForFieldName("name")?.text ?? "", "method", enclosingName(node, classTypes));
  }

  const containers = new Set(["method_declaration", "constructor_declaration"]);
  const edges: RefEdge[] = [];
  for (const node of root.descendantsOfType("method_invocation")) {
    const nm = node.childForFieldName("name");
    if (nm === null) continue;
    const toName = lastIdentifier(nm.text);
    if (toName === "") continue;
    edges.push({ file, fromSymbol: enclosingSymbolName(node, containers), toName, kind: "call", line: node.startPosition.row + 1 });
  }
  for (const node of root.descendantsOfType("import_declaration")) {
    const t = node.text.replace(/^import\s+/, "").replace(/;\s*$/, "").trim();
    if (t !== "") edges.push({ file, fromSymbol: null, toName: t, kind: "import", line: node.startPosition.row + 1 });
  }
  return { symbols, edges };
}

function extractBash(root: Node, content: string, file: string): { symbols: Symbol[]; edges: RefEdge[] } {
  const { symbols, push } = makePusher(file, content);
  // tree-sitter-bash calls shell functions "function_definition" (with a name field).
  for (const node of root.descendantsOfType("function_definition")) {
    push(node, node.childForFieldName("name")?.text ?? "", "function", null);
  }
  return { symbols, edges: [] };
}

// ── Dispatch + public API ───────────────────────────────────────────────

function extract(root: Node, content: string, file: string, language: string): { symbols: Symbol[]; edges: RefEdge[] } {
  switch (language) {
    case "typescript":
    case "javascript":
    case "tsx":
      return extractTs(root, content, file);
    case "python":
      return extractPython(root, content, file);
    case "go":
      return extractGo(root, content, file);
    case "rust":
      return extractRust(root, content, file);
    case "java":
      return extractJava(root, content, file);
    case "bash":
      return extractBash(root, content, file);
    default:
      return { symbols: [], edges: [] };
  }
}

export interface ParseResult {
  language: string;
  symbols: Symbol[];
  edges: RefEdge[];
}

/**
 * Parse one file and extract symbols + wiring edges. Returns null when the file
 * has no bundled grammar. `relPath` is workspace-relative and stamped onto every
 * symbol/edge so the store can key by path.
 */
export async function parseFile(relPath: string, content: string): Promise<ParseResult | null> {
  const key = languageForPath(relPath);
  if (key === null) return null;
  const lang = await getLanguage(key);
  if (sharedParser === null) {
    // Parser construction requires Parser.init() to have resolved; getLanguage
    // awaited it, so this is safe.
    sharedParser = new Parser();
  }
  sharedParser.setLanguage(lang);
  const tree = sharedParser.parse(content);
  if (tree === null) return null;
  const root = tree.rootNode;
  const { symbols, edges } = extract(root, content, relPath, key);
  tree.delete();
  return { language: key, symbols, edges };
}