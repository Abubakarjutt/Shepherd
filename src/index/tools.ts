/**
 * Index tools — the agent's cheap eyes. find_code / file_api / trace_calls /
 * repo_map answer "where is this defined?", "what's in this file?", "who calls
 * this?", "how is the repo shaped?" from the deterministic index instead of
 * reading whole files, and report `[index] tokens saved ≈ N` per call.
 *
 * These tools query the in-memory IndexDoc (keyed by workspace-relative path),
 * so there is no filesystem path to confine — a bad path is simply a miss. The
 * shared CodeIndex is refreshed lazily on the first index-tool call of a
 * session, so constructing the toolset never does I/O.
 */

import type Anthropic from "@anthropic-ai/sdk";
import type { ToolExecutor, ToolResult } from "../tools/index";
import { CodeIndex } from "./store";
import { findCode, fileApi, traceCalls, repoMap, estimateTokens } from "./query";
import type { FindCodeResult, FileApiResult, TraceResult, RepoMapResult } from "./query";
import type { IndexDoc, SymbolKind } from "./types";

/** Cap on any single index-tool output (keeps the context budget bounded). */
const MAX_INDEX_OUTPUT_CHARS = 16_000;

const VALID_KINDS: SymbolKind[] = [
  "function", "method", "class", "interface", "type",
  "enum", "struct", "trait", "variable", "constant",
];

type Ensure = () => Promise<string | null>;
type GetDoc = () => IndexDoc | null;

/** Run the lazy refresh; return an error string when the index is unusable. */
async function gate(ensure: Ensure, doc: GetDoc): Promise<{ doc: IndexDoc } | { error: string }> {
  const err = await ensure();
  if (err !== null) return { error: `code index unavailable: ${err}` };
  const d = doc();
  if (d === null) return { error: "code index is empty — run `shepherd index build` or wait for the first refresh" };
  return { doc: d };
}

function intOrNullOrAll(rec: Record<string, unknown>, key: string): { value: number | "all" } | { error: string } {
  const v = rec[key];
  if (v === null || v === undefined) return { value: "all" };
  if (typeof v === "number" && Number.isInteger(v) && v >= 1) return { value: v };
  return { error: `${key} must be an integer >= 1 or null (null = all levels)` };
}

function clamp(text: string): string {
  if (text.length <= MAX_INDEX_OUTPUT_CHARS) return text;
  return `${text.slice(0, MAX_INDEX_OUTPUT_CHARS)}\n[truncated at ${MAX_INDEX_OUTPUT_CHARS} chars]`;
}

/** Append the graft-style token-savings note when the answer beat reading files. */
function withTokenSaving(text: string, sourceTokens: number): string {
  const saved = Math.max(0, sourceTokens - estimateTokens(text.length));
  return saved > 0 ? `${text}\n[index] tokens saved ≈ ${saved}` : text;
}

// ── find_code ───────────────────────────────────────────────────────────

function findCodeTool(ensure: Ensure, doc: GetDoc): ToolExecutor {
  return {
    name: "find_code",
    definition: {
      name: "find_code",
      description:
        "Search the codebase index for symbol definitions (functions, methods, classes, types…) by name or keyword. Returns ranked matches with exact file:line spans and signature lines — use this instead of grep+read_file to LOCATE definitions cheaply. kind filters to one symbol kind; path_prefix limits to a directory.",
      strict: true,
      input_schema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Symbol name or keyword to search for" },
          kind: {
            type: ["string", "null"],
            description: `Filter to one kind: ${VALID_KINDS.join("|")}, or null for any`,
          },
          path_prefix: {
            type: ["string", "null"],
            description: "Only search files under this workspace-relative directory prefix, or null for the whole repo",
          },
          limit: { type: ["integer", "null"], description: "Maximum matches to return (default 20), or null for the default" },
        },
        required: ["query", "kind", "path_prefix", "limit"],
        additionalProperties: false,
      },
    },
    async execute(input: unknown): Promise<ToolResult> {
      const rec = input as Record<string, unknown>;
      const query = rec["query"];
      if (typeof query !== "string" || query.trim() === "") {
        return { content: "query must be a non-empty string", isError: true };
      }
      const kind = rec["kind"];
      if (kind !== null && typeof kind !== "string") {
        return { content: "kind must be a string or null", isError: true };
      }
      if (typeof kind === "string" && !VALID_KINDS.includes(kind as SymbolKind)) {
        return { content: `unknown kind "${kind}" — valid kinds: ${VALID_KINDS.join(", ")}`, isError: true };
      }
      const pathPrefix = rec["path_prefix"];
      if (pathPrefix !== null && typeof pathPrefix !== "string") {
        return { content: "path_prefix must be a string or null", isError: true };
      }
      const limit = rec["limit"];
      if (limit !== null && limit !== undefined && !(typeof limit === "number" && Number.isInteger(limit) && limit >= 1)) {
        return { content: "limit must be an integer >= 1 or null", isError: true };
      }
      const gated = await gate(ensure, doc);
      if ("error" in gated) return { content: gated.error, isError: true };

      const result: FindCodeResult = findCode(gated.doc, query, {
        kind: (kind as SymbolKind) ?? null,
        pathPrefix: (pathPrefix as string) ?? null,
        limit: (typeof limit === "number" ? limit : undefined),
      });
      if (result.matches.length === 0) {
        return { content: `no indexed symbols match "${query}" — try a different term, or use grep for raw text` };
      }
      const lines: string[] = [`matches for "${query}":`];
      for (const m of result.matches) {
        const parent = m.parent !== null ? ` (${m.parent})` : "";
        lines.push(`[${m.kind}] ${m.name}${parent} — ${m.file}:${m.startLine}-${m.endLine}`);
        lines.push(`  ${m.signature}`);
        if (m.doc !== null) lines.push(`  · ${m.doc}`);
      }
      return { content: clamp(withTokenSaving(lines.join("\n"), result.sourceTokens)) };
    },
  };
}

// ── file_api ────────────────────────────────────────────────────────────

function fileApiTool(ensure: Ensure, doc: GetDoc): ToolExecutor {
  return {
    name: "file_api",
    definition: {
      name: "file_api",
      description:
        "Get the signature skeleton of one file — every symbol definition with its line span, WITHOUT reading the whole file. Use this to understand a file's structure cheaply, then read_file only the parts you need.",
      strict: true,
      input_schema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Workspace-relative file path" },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
    async execute(input: unknown): Promise<ToolResult> {
      const rec = input as Record<string, unknown>;
      const path = rec["path"];
      if (typeof path !== "string" || path.trim() === "") {
        return { content: "path must be a non-empty string", isError: true };
      }
      if (path.startsWith("/")) {
        return { content: "path must be workspace-relative (no leading /)", isError: true };
      }
      const gated = await gate(ensure, doc);
      if ("error" in gated) return { content: gated.error, isError: true };

      const result: FileApiResult | null = fileApi(gated.doc, path);
      if (result === null || result.entries.length === 0) {
        return { content: `no indexed symbols in "${path}" — it may be unindexed (unsupported language) or empty; use find_code or glob to locate it`, isError: result === null };
      }
      const lines: string[] = [`API of ${result.path} (${result.language}, ${result.entries.length} symbols):`];
      for (const e of result.entries) {
        const parent = e.parent !== null ? ` (${e.parent})` : "";
        lines.push(`[${e.kind}] ${e.name}${parent} — L${e.startLine}-${e.endLine}`);
        lines.push(`  ${e.signature}`);
      }
      return { content: clamp(withTokenSaving(lines.join("\n"), result.sourceTokens)) };
    },
  };
}

// ── trace_calls ─────────────────────────────────────────────────────────

function traceCallsTool(ensure: Ensure, doc: GetDoc): ToolExecutor {
  return {
    name: "trace_calls",
    definition: {
      name: "trace_calls",
      description:
        "Walk the call graph around a symbol by name. direction \"callers\" lists who calls it (upstream), \"callees\" lists what it calls (downstream). depth is how many levels to follow (1 = direct only) or null for all. Wiring is name-based, so same-named symbols in different files are treated as one node.",
      strict: true,
      input_schema: {
        type: "object",
        properties: {
          symbol: { type: "string", description: "Symbol name to trace around" },
          direction: { type: "string", description: "\"callers\" (who calls it) or \"callees\" (what it calls)" },
          depth: { type: ["integer", "null"], description: "Levels to follow (1 = direct), or null for all levels" },
        },
        required: ["symbol", "direction", "depth"],
        additionalProperties: false,
      },
    },
    async execute(input: unknown): Promise<ToolResult> {
      const rec = input as Record<string, unknown>;
      const symbol = rec["symbol"];
      if (typeof symbol !== "string" || symbol.trim() === "") {
        return { content: "symbol must be a non-empty string", isError: true };
      }
      const direction = rec["direction"];
      if (direction !== "callers" && direction !== "callees") {
        return { content: `direction must be "callers" or "callees"`, isError: true };
      }
      const depth = intOrNullOrAll(rec, "depth");
      if ("error" in depth) return { content: depth.error, isError: true };
      const gated = await gate(ensure, doc);
      if ("error" in gated) return { content: gated.error, isError: true };

      const result: TraceResult = traceCalls(gated.doc, symbol, direction, depth.value);
      if (result.nodes.length === 0) {
        return { content: `no ${direction} found for "${symbol}" in the index — it may be defined but uncalled, or the name may not match` };
      }
      const lines: string[] = [`${direction} of "${symbol}" (${result.nodes.length} found${result.truncated ? ", truncated" : ""}):`];
      let currentDepth = -1;
      for (const n of result.nodes) {
        if (n.depth !== currentDepth) {
          currentDepth = n.depth;
          lines.push(`depth ${n.depth}:`);
        }
        const where = n.file !== null && n.line !== null ? ` — ${n.file}:${n.line}` : "";
        lines.push(`  ${n.name}${where}`);
      }
      return { content: clamp(withTokenSaving(lines.join("\n"), result.sourceTokens)) };
    },
  };
}

// ── repo_map ────────────────────────────────────────────────────────────

function repoMapTool(ensure: Ensure, doc: GetDoc): ToolExecutor {
  return {
    name: "repo_map",
    definition: {
      name: "repo_map",
      description:
        "Get a cheap orientation of the repository: directory clusters (file/symbol counts by language) and the top coupling hubs (most-called symbols). Use this first when entering an unfamiliar codebase, before reading files.",
      strict: true,
      input_schema: {
        type: "object",
        properties: {},
        required: [],
        additionalProperties: false,
      },
    },
    async execute(_input: unknown): Promise<ToolResult> {
      const gated = await gate(ensure, doc);
      if ("error" in gated) return { content: gated.error, isError: true };

      const result: RepoMapResult = repoMap(gated.doc);
      if (result.totalFiles === 0) {
        return { content: "the index is empty — no source files indexed yet" };
      }
      const lines: string[] = [`Repository map (${result.totalFiles} files, ${result.totalSymbols} symbols):`];
      lines.push("", "Directories (by symbol count):");
      for (const d of result.dirs) {
        lines.push(`  ${d.dir} — ${d.files} files, ${d.symbols} symbols [${d.languages.join(", ")}]`);
      }
      if (result.hubs.length > 0) {
        lines.push("", "Top hubs (most-called symbols):");
        for (const h of result.hubs) {
          lines.push(`  ${h.name} [${h.kind}] — called ${h.incoming}×${h.file !== "" ? ` — ${h.file}` : ""}`);
        }
      }
      return { content: clamp(withTokenSaving(lines.join("\n"), result.sourceTokens)) };
    },
  };
}

/**
 * The four index tools sharing one lazily-refreshed CodeIndex. Refresh happens
 * on the first tool call, never at construction — so building the toolset is free.
 */
export function indexTools(root: string, shared?: CodeIndex): ToolExecutor[] {
  // One CodeIndex per workspace: workspaceTools shares it with grep's
  // group_by_symbol so a single lazy refresh serves every index-backed tool.
  const index = shared ?? new CodeIndex(root);
  let refreshed = false;
  let errorMsg: string | null = null;
  const ensure: Ensure = async () => {
    if (!refreshed) {
      refreshed = true;
      try {
        await index.ensureFresh();
      } catch (err) {
        errorMsg = err instanceof Error ? err.message : String(err);
      }
    }
    return errorMsg;
  };
  const doc: GetDoc = () => index.getDoc();
  return [findCodeTool(ensure, doc), fileApiTool(ensure, doc), traceCallsTool(ensure, doc), repoMapTool(ensure, doc)];
}

// Re-export the BetaTool type usage so TS knows the definition shape matches.
export type { Anthropic };