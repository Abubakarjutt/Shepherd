/**
 * Query layer — pure functions over an IndexDoc. No I/O, no mutation: given the
 * index, answer find_code / file_api / trace_calls / repo_map and estimate how
 * many tokens each answer saves versus reading the underlying files whole.
 *
 * Token estimates use the ~4 chars/token rule (same heuristic the session uses
 * for context accounting), so `[index] tokens saved ≈ N` is consistent with the
 * rest of Shepherd's budget reporting.
 */

import { dirname } from "node:path";
import type { IndexDoc, Symbol, SymbolKind } from "./types";

/** ~4 chars per token (matches session.ts's context heuristic). */
export function estimateTokens(chars: number): number {
  return Math.ceil(chars / 4);
}

export function estimateFileTokens(sizeBytes: number): number {
  return Math.ceil(sizeBytes / 4);
}

function fileTokens(doc: IndexDoc, relPath: string): number {
  const f = doc.files[relPath];
  return f === undefined ? 0 : estimateFileTokens(f.sizeBytes);
}

// ── find_code: ranked symbol retrieval ──────────────────────────────────

export interface SymbolMatch {
  file: string;
  startLine: number;
  endLine: number;
  name: string;
  kind: SymbolKind;
  signature: string;
  parent: string | null;
  doc: string | null;
  score: number;
}

export interface FindCodeOptions {
  /** Restrict to one symbol kind. */
  kind?: SymbolKind | null;
  /** Restrict to files under this workspace-relative prefix. */
  pathPrefix?: string | null;
  /** Max results (default 20). */
  limit?: number;
}

export interface FindCodeResult {
  matches: SymbolMatch[];
  /** Tokens the agent would spend reading every matched file whole. */
  sourceTokens: number;
}

function scoreSymbol(s: Symbol, q: string, coupling: number): number {
  const name = s.name.toLowerCase();
  let score = 0;
  if (name === q) score = 100;
  else if (name.startsWith(q)) score = 80;
  else if (name.includes(q)) score = 60;
  else if (s.signature.toLowerCase().includes(q)) score = 40;
  else if (s.doc !== null && s.doc.toLowerCase().includes(q)) score = 30;
  else if (s.parent !== null && s.parent.toLowerCase().includes(q)) score = 20;
  if (score === 0) return 0;
  // Heavily-called symbols rank a bit higher (capped so name match still wins).
  return score + Math.min(20, coupling);
}

export function findCode(doc: IndexDoc, query: string, opts: FindCodeOptions = {}): FindCodeResult {
  const q = query.trim().toLowerCase();
  if (q === "") return { matches: [], sourceTokens: 0 };
  const limit = opts.limit ?? 20;

  // Coupling: incoming call count per symbol name (ranking signal).
  const incoming = new Map<string, number>();
  for (const fi of Object.values(doc.files)) {
    for (const e of fi.edges) {
      if (e.kind === "call") incoming.set(e.toName, (incoming.get(e.toName) ?? 0) + 1);
    }
  }

  const matches: SymbolMatch[] = [];
  const matchedFiles = new Set<string>();
  for (const fi of Object.values(doc.files)) {
    if (opts.pathPrefix != null && opts.pathPrefix !== "" && !fi.path.startsWith(opts.pathPrefix)) continue;
    for (const s of fi.symbols) {
      if (opts.kind != null && s.kind !== opts.kind) continue;
      const score = scoreSymbol(s, q, incoming.get(s.name) ?? 0);
      if (score === 0) continue;
      matchedFiles.add(s.file);
      matches.push({
        file: s.file, startLine: s.startLine, endLine: s.endLine,
        name: s.name, kind: s.kind, signature: s.signature,
        parent: s.parent, doc: s.doc, score,
      });
    }
  }
  matches.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file) || a.startLine - b.startLine);
  const top = matches.slice(0, limit);

  let sourceTokens = 0;
  for (const f of matchedFiles) sourceTokens += fileTokens(doc, f);
  return { matches: top, sourceTokens };
}

// ── file_api: signatures-only skeleton of one file ──────────────────────

export interface FileApiEntry {
  name: string;
  kind: SymbolKind;
  signature: string;
  startLine: number;
  endLine: number;
  parent: string | null;
}

export interface FileApiResult {
  path: string;
  language: string;
  entries: FileApiEntry[];
  sourceTokens: number;
}

export function fileApi(doc: IndexDoc, relPath: string): FileApiResult | null {
  const fi = doc.files[relPath];
  if (fi === undefined) return null;
  const entries: FileApiEntry[] = fi.symbols.map((s) => ({
    name: s.name, kind: s.kind, signature: s.signature,
    startLine: s.startLine, endLine: s.endLine, parent: s.parent,
  }));
  return { path: fi.path, language: fi.language, entries, sourceTokens: estimateFileTokens(fi.sizeBytes) };
}

// ── trace_calls: transitive caller / callee walk ────────────────────────

export interface TraceNode {
  name: string;
  file: string | null;
  line: number | null;
  depth: number;
}

export interface TraceResult {
  symbol: string;
  direction: "callers" | "callees";
  nodes: TraceNode[];
  sourceTokens: number;
  truncated: boolean;
}

export function traceCalls(
  doc: IndexDoc,
  symbolName: string,
  direction: "callers" | "callees",
  depth: number | "all",
  maxNodes = 100,
): TraceResult {
  // Pre-build adjacency so each BFS level is a map lookup, not a full scan.
  // One uniform entry shape keeps the BFS loop monomorphic for TS.
  const adj = new Map<string, Array<{ neighbor: string | null; file: string; line: number }>>();
  for (const fi of Object.values(doc.files)) {
    for (const e of fi.edges) {
      if (e.kind !== "call") continue;
      if (direction === "callers") {
        const arr = adj.get(e.toName) ?? [];
        arr.push({ neighbor: e.fromSymbol, file: e.file, line: e.line });
        adj.set(e.toName, arr);
      } else if (e.fromSymbol !== null) {
        const arr = adj.get(e.fromSymbol) ?? [];
        arr.push({ neighbor: e.toName, file: e.file, line: e.line });
        adj.set(e.fromSymbol, arr);
      }
    }
  }

  const nodes: TraceNode[] = [];
  const visitedKeys = new Set<string>();
  const visitedNames = new Set<string>([symbolName]);
  const fileSet = new Set<string>();
  let truncated = false;
  let frontier: string[] = [symbolName];
  let d = 0;

  while (frontier.length > 0 && nodes.length < maxNodes) {
    if (depth !== "all" && d >= depth) break;
    const next: string[] = [];
    for (const name of frontier) {
      const edges = adj.get(name) ?? [];
      for (const e of edges) {
        const neighbor = e.neighbor;
        if (neighbor === null) continue;
        const key = `${neighbor}|${e.file}|${e.line}`;
        if (visitedKeys.has(key)) continue;
        visitedKeys.add(key);
        nodes.push({ name: neighbor, file: e.file, line: e.line, depth: d + 1 });
        fileSet.add(e.file);
        if (!visitedNames.has(neighbor)) {
          visitedNames.add(neighbor);
          next.push(neighbor);
        }
        if (nodes.length >= maxNodes) {
          truncated = true;
          break;
        }
      }
      if (truncated) break;
    }
    frontier = next;
    d++;
  }

  let sourceTokens = 0;
  for (const f of fileSet) sourceTokens += fileTokens(doc, f);
  return { symbol: symbolName, direction, nodes, sourceTokens, truncated };
}

// ── repo_map: orientation (directory clusters + coupling hubs) ──────────

export interface DirEntry {
  dir: string;
  files: number;
  symbols: number;
  languages: string[];
}

export interface Hub {
  name: string;
  kind: SymbolKind;
  file: string;
  incoming: number;
}

export interface RepoMapResult {
  dirs: DirEntry[];
  hubs: Hub[];
  totalFiles: number;
  totalSymbols: number;
  sourceTokens: number;
}

export function repoMap(doc: IndexDoc, topDirs = 20, topHubs = 15): RepoMapResult {
  const dirMap = new Map<string, { files: number; symbols: number; langs: Set<string> }>();
  const incoming = new Map<string, number>();
  const symByName = new Map<string, Symbol>();
  let totalFiles = 0;
  let totalSymbols = 0;
  let sourceTokens = 0;

  for (const fi of Object.values(doc.files)) {
    totalFiles++;
    sourceTokens += estimateFileTokens(fi.sizeBytes);
    const dir = dirname(fi.path);
    const d = dirMap.get(dir) ?? { files: 0, symbols: 0, langs: new Set<string>() };
    d.files++;
    d.symbols += fi.symbols.length;
    d.langs.add(fi.language);
    dirMap.set(dir, d);
    totalSymbols += fi.symbols.length;
    for (const s of fi.symbols) if (!symByName.has(s.name)) symByName.set(s.name, s);
    for (const e of fi.edges) {
      if (e.kind === "call") incoming.set(e.toName, (incoming.get(e.toName) ?? 0) + 1);
    }
  }

  const dirs: DirEntry[] = Array.from(dirMap.entries())
    .map(([dir, v]) => ({ dir, files: v.files, symbols: v.symbols, languages: Array.from(v.langs) }))
    .sort((a, b) => b.symbols - a.symbols || a.dir.localeCompare(b.dir))
    .slice(0, topDirs);

  const hubs: Hub[] = Array.from(incoming.entries())
    .map(([name, count]) => {
      const sym = symByName.get(name);
      return { name, kind: sym?.kind ?? "function", file: sym?.file ?? "", incoming: count };
    })
    .filter((h) => h.incoming > 0)
    .sort((a, b) => b.incoming - a.incoming || a.name.localeCompare(b.name))
    .slice(0, topHubs);

  return { dirs, hubs, totalFiles, totalSymbols, sourceTokens };
}

// ── grep group-by-symbol ────────────────────────────────────────────────

export interface GrepHit {
  file: string;
  line: number;
  text: string;
}

export interface GrepSymbolGroup {
  file: string;
  symbol: string | null;
  kind: SymbolKind | null;
  startLine: number | null;
  endLine: number | null;
  hits: GrepHit[];
}

/** The innermost symbol containing the given line — smallest span wins on nesting. */
function symbolAtLine(doc: IndexDoc | null, file: string, line: number): Symbol | null {
  const fi = doc === null ? undefined : doc.files[file];
  if (fi === undefined) return null;
  let best: Symbol | null = null;
  for (const s of fi.symbols) {
    if (line >= s.startLine && line <= s.endLine) {
      if (best === null || s.endLine - s.startLine < best.endLine - best.startLine) best = s;
    }
  }
  return best;
}

/**
 * Group grep content hits by their enclosing symbol. Hits arrive in scan order
 * (files sorted, lines ascending); groups keep first-appearance order, and hits
 * outside every symbol gather under symbol === null (one "(top-level)" group per
 * file). A null doc (index unavailable) degrades every hit to top-level.
 */
export function groupGrepHits(doc: IndexDoc | null, hits: GrepHit[]): GrepSymbolGroup[] {
  const groups: GrepSymbolGroup[] = [];
  const byKey = new Map<string, GrepSymbolGroup>();
  for (const h of hits) {
    const sym = symbolAtLine(doc, h.file, h.line);
    const key = `${h.file}\u0000${sym?.startLine ?? -1}\u0000${sym?.endLine ?? -1}`;
    let g = byKey.get(key);
    if (g === undefined) {
      g = {
        file: h.file,
        symbol: sym?.name ?? null,
        kind: sym?.kind ?? null,
        startLine: sym?.startLine ?? null,
        endLine: sym?.endLine ?? null,
        hits: [],
      };
      byKey.set(key, g);
      groups.push(g);
    }
    g.hits.push(h);
  }
  return groups;
}