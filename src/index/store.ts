/**
 * CodeIndex store — persistence + incremental refresh for the built-in index.
 *
 * The index lives at `<root>/.shepherd/index/index.json` (gitignored). Refresh
 * is incremental the graphify way: a cheap size+mtime gate skips untouched
 * files, a content hash confirms the rest, and only genuinely changed files are
 * re-parsed. `ensureFresh()` mutates + saves; `check()` only reports (the CI
 * gate); `build()` forces a full re-parse.
 *
 * Candidate enumeration is git-aware: in a git repo the index covers exactly
 * the files git shows (tracked + untracked-but-not-ignored), so vendored
 * clones, build output, and other gitignored material never pollute retrieval.
 * Non-git workspaces fall back to a bounded filesystem walk.
 */

import { existsSync } from "node:fs";
import { readdir, readFile, stat, lstat, mkdir, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { createHash } from "node:crypto";
import { parseFile, languageForPath } from "./parser";
import type { FileIndex, FreshnessReport, IndexDoc } from "./types";

/** Bumped when the on-disk shape changes, so old indexes are rebuilt. */
export const INDEX_VERSION = 1;

/** Directories never walked (matches the tools' SCAN_SKIP_DIRS + common build dirs). */
const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "coverage", ".shepherd",
  ".next", "out", "target", "vendor", ".cache", ".venv", "venv",
]);

/** Cap on indexed files / per-file bytes (matches the tools' scan limits). */
const MAX_SCAN_FILES = 5_000;
const MAX_SCAN_FILE_BYTES = 1_000_000;

interface Candidate {
  relPath: string;
  absPath: string;
  sizeBytes: number;
  mtimeMs: number;
}

function hashContent(content: string): string {
  return createHash("sha1").update(content, "utf8").digest("hex");
}

/**
 * Files git would show for this workspace: tracked (cached) + untracked but not
 * ignored, NUL-separated for exact paths. Returns null when the workspace is
 * not a git repo (no .git at the root) or git fails — the caller then falls
 * back to the filesystem walk.
 */
async function gitListedFiles(root: string): Promise<string[] | null> {
  if (!existsSync(join(root, ".git"))) return null;
  try {
    const proc = Bun.spawn({
      cmd: ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = await new Response(proc.stdout).text();
    const code = await proc.exited;
    if (code !== 0) return null;
    return out.split("\0").filter((p) => p.length > 0);
  } catch {
    return null;
  }
}

/**
 * Index candidates: git-visible files when the workspace is a git repo
 * (respecting .gitignore), otherwise the bounded walk. Both paths apply the
 * same grammar/size/skip-dir filters, so the indexed set is consistent.
 */
async function* candidates(root: string): AsyncGenerator<Candidate> {
  const listed = await gitListedFiles(root);
  if (listed === null) {
    yield* walkCandidates(root);
    return;
  }
  let seen = 0;
  for (const relPath of listed) {
    if (seen >= MAX_SCAN_FILES) return;
    if (languageForPath(relPath) === null) continue; // no grammar
    if (relPath.split("/").some((seg) => SKIP_DIRS.has(seg))) continue; // same noise dirs as the walk
    const abs = join(root, relPath);
    let s;
    try {
      s = await lstat(abs); // lstat: symlinks are never indexed (walk parity)
    } catch {
      continue; // listed but missing on disk
    }
    if (!s.isFile()) continue;
    if (s.size > MAX_SCAN_FILE_BYTES) continue; // too large to index
    seen++;
    yield { relPath, absPath: abs, sizeBytes: s.size, mtimeMs: s.mtimeMs };
  }
}

/** Walk the workspace, yielding metadata for grammar-supported, reasonably-sized files. */
async function* walkCandidates(root: string): AsyncGenerator<Candidate> {
  const stack: string[] = [root];
  let seen = 0;
  while (stack.length > 0 && seen < MAX_SCAN_FILES) {
    const dir = stack.pop();
    if (dir === undefined) break;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (seen >= MAX_SCAN_FILES) return;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(abs);
      } else if (entry.isFile()) {
        if (languageForPath(relative(root, abs)) === null) continue; // no grammar
        let s;
        try {
          s = await stat(abs);
        } catch {
          continue;
        }
        if (s.size > MAX_SCAN_FILE_BYTES) continue; // too large to index
        seen++;
        yield { relPath: relative(root, abs), absPath: abs, sizeBytes: s.size, mtimeMs: s.mtimeMs };
      }
    }
  }
}

/**
 * The in-memory + on-disk code index for one workspace. Construct with the
 * absolute workspace root; call `ensureFresh()` (or `build()`) before querying.
 */
export class CodeIndex {
  readonly root: string;
  private readonly indexPath: string;
  private doc: IndexDoc | null = null;
  private loaded = false;

  constructor(root: string) {
    this.root = root;
    this.indexPath = join(root, ".shepherd", "index", "index.json");
  }

  /** The current index document (null until loaded/built). */
  getDoc(): IndexDoc | null {
    return this.doc;
  }

  /** Read index.json from disk if present and matching this workspace. */
  private async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = await readFile(this.indexPath, "utf8");
      const parsed = JSON.parse(raw) as IndexDoc;
      if (parsed.version === INDEX_VERSION && parsed.root === this.root) {
        this.doc = parsed;
      }
    } catch {
      // Missing/corrupt index → start empty.
      this.doc = null;
    }
  }

  private async save(): Promise<void> {
    if (this.doc === null) return;
    const dir = join(this.root, ".shepherd", "index");
    await mkdir(dir, { recursive: true });
    await writeFile(this.indexPath, JSON.stringify(this.doc), "utf8");
  }

  /**
   * Bring the index up to date: parse new/changed files, drop removed ones, keep
   * untouched files. Saves the result. Returns what changed.
   */
  async ensureFresh(force = false): Promise<FreshnessReport> {
    await this.load();
    const files: Record<string, FileIndex> = {};
    const onDisk = new Set<string>();
    const stale: string[] = [];
    let fresh = 0;

    for await (const cand of candidates(this.root)) {
      onDisk.add(cand.relPath);
      const existing = this.doc?.files[cand.relPath];

      // Cheap gate: unchanged size + mtime → keep as-is (no read, no hash).
      if (!force && existing !== undefined && existing.sizeBytes === cand.sizeBytes && existing.mtimeMs === cand.mtimeMs) {
        fresh++;
        files[cand.relPath] = existing;
        continue;
      }

      // Otherwise read + hash to decide.
      let content: string;
      try {
        content = await readFile(cand.absPath, "utf8");
      } catch {
        continue;
      }
      const hash = hashContent(content);
      if (!force && existing !== undefined && existing.hash === hash) {
        // Same content, mtime drifted (touch/checkout) → refresh mtime only.
        fresh++;
        files[cand.relPath] = { ...existing, mtimeMs: cand.mtimeMs };
        continue;
      }

      const result = await parseFile(cand.relPath, content);
      if (result === null) continue; // no grammar (shouldn't happen; candidates filters)
      stale.push(cand.relPath);
      files[cand.relPath] = {
        path: cand.relPath,
        language: result.language,
        symbols: result.symbols,
        edges: result.edges,
        hash,
        sizeBytes: cand.sizeBytes,
        mtimeMs: cand.mtimeMs,
      };
    }

    const removed: string[] = [];
    if (this.doc !== null) {
      for (const path of Object.keys(this.doc.files)) {
        if (!onDisk.has(path)) removed.push(path);
      }
    }

    this.doc = {
      version: INDEX_VERSION,
      root: this.root,
      generatedAt: new Date().toISOString(),
      files,
    };
    await this.save();
    return { ok: true, stale, removed, fresh, indexedFiles: Object.keys(files).length };
  }

  /**
   * Report freshness WITHOUT parsing or saving — the CI gate. A file is stale
   * when it is new or its size/mtime/hash differs from the stored index.
   */
  async check(): Promise<FreshnessReport> {
    await this.load();
    if (this.doc === null) {
      // Nothing indexed yet — everything on disk would be stale.
      let onDisk = 0;
      for await (const _ of candidates(this.root)) onDisk++;
      return { ok: false, stale: [], removed: [], fresh: 0, indexedFiles: 0 };
    }
    const stale: string[] = [];
    const onDisk = new Set<string>();
    let fresh = 0;

    for await (const cand of candidates(this.root)) {
      onDisk.add(cand.relPath);
      const existing = this.doc.files[cand.relPath];
      if (existing === undefined) {
        stale.push(cand.relPath);
        continue;
      }
      if (existing.sizeBytes === cand.sizeBytes && existing.mtimeMs === cand.mtimeMs) {
        fresh++;
        continue;
      }
      // size/mtime differ → confirm with hash before calling it stale.
      let content: string;
      try {
        content = await readFile(cand.absPath, "utf8");
      } catch {
        stale.push(cand.relPath);
        continue;
      }
      if (hashContent(content) === existing.hash) {
        fresh++;
      } else {
        stale.push(cand.relPath);
      }
    }

    const removed: string[] = [];
    for (const path of Object.keys(this.doc.files)) {
      if (!onDisk.has(path)) removed.push(path);
    }

    return {
      ok: stale.length === 0 && removed.length === 0,
      stale,
      removed,
      fresh,
      indexedFiles: Object.keys(this.doc.files).length,
    };
  }

  /** Force a full re-parse of every candidate file. */
  async build(): Promise<FreshnessReport> {
    this.loaded = true;
    this.doc = null; // discard prior → everything is "stale"
    return this.ensureFresh(true);
  }
}