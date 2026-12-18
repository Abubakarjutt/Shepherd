/**
 * Data model for the built-in code index — Shepherd's graft-style repo graph.
 *
 * The index is a deterministic AST extraction (tree-sitter, no LLM): symbols
 * (definitions with exact file:line spans) plus a name-based wiring graph
 * (who calls / imports what). It powers the find_code / file_api / trace_calls
 * / repo_map tools so the agent reads signatures instead of whole files — the
 * token-savings come from never pulling full file bodies into context.
 *
 * Wiring is NAME-BASED (the graft model): an edge records "symbol X in file A
 * calls name Y". Cross-file/cross-language symbol identity is not resolved to a
 * single id — callers/callees match on name, which is honest about what AST
 * extraction can know without a type system.
 */

/** Definition kinds the extractor recognises across the supported grammars. */
export type SymbolKind =
  | "function"
  | "method"
  | "class"
  | "interface"
  | "type"
  | "enum"
  | "struct"
  | "trait"
  | "variable"
  | "constant";

/** One extracted definition. Spans are 1-based, inclusive line numbers. */
export interface Symbol {
  /** Stable per-index id: file + start line + name. */
  id: string;
  name: string;
  kind: SymbolKind;
  /** Workspace-relative file path. */
  file: string;
  /** 1-based inclusive line span of the definition. */
  startLine: number;
  endLine: number;
  /** Byte-offset span (tree-sitter startIndex/endIndex). */
  startChar: number;
  endChar: number;
  /** The definition's first line, trimmed — the skeleton line shown to the agent. */
  signature: string;
  /** Enclosing class/interface/trait name for methods (null otherwise). */
  parent: string | null;
  /** Leading doc-comment line, if one was captured (null otherwise). */
  doc: string | null;
}

/** A name-based wiring edge: a call or import originating somewhere in the repo. */
export interface RefEdge {
  /** Workspace-relative file where the reference occurs. */
  file: string;
  /** Enclosing symbol name at the reference site (null if top-level/anonymous). */
  fromSymbol: string | null;
  /** The referenced name (callee identifier, or imported module/source). */
  toName: string;
  kind: "call" | "import";
  /** 1-based line of the reference. */
  line: number;
}

/** Everything extracted from one file. */
export interface FileIndex {
  /** Workspace-relative path. */
  path: string;
  /** Language key used for extraction (see languages in parser.ts). */
  language: string;
  symbols: Symbol[];
  edges: RefEdge[];
  /** Incremental-refresh manifest: content hash + size + mtime. */
  hash: string;
  sizeBytes: number;
  mtimeMs: number;
}

/** The persisted index document (`.shepherd/index/index.json`). */
export interface IndexDoc {
  /** Schema version — bump when the shape changes so stale docs are rebuilt. */
  version: number;
  /** Workspace root the index was built against (absolute). */
  root: string;
  /** ISO timestamp of the last successful build/refresh. */
  generatedAt: string;
  /** Files keyed by workspace-relative path. */
  files: Record<string, FileIndex>;
}

/** Result of a freshness check (the `shepherd index check` CI gate). */
export interface FreshnessReport {
  ok: boolean;
  /** Files present on disk but missing/stale in the index. */
  stale: string[];
  /** Files in the index but gone from disk. */
  removed: string[];
  /** Files in the index that are unchanged (still valid). */
  fresh: number;
  indexedFiles: number;
}