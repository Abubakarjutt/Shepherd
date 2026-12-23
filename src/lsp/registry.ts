/**
 * LSP registry (D2) — routes workspace files to the configured language
 * servers by extension and collects their pushed diagnostics for the
 * `lsp_diagnostics` tool. Built from validated config entries: enabled servers
 * only, config order preserved; routing is FIRST-MATCH-WINS on the dot-prefixed
 * extension (case-insensitive), so two servers claiming ".ts" resolve
 * deterministically by config order.
 *
 * Servers start LAZILY: the first file routed to one spawns it (single-flight —
 * concurrent files await the same start promise, never a spawn storm), and a
 * failed start is cached so later files get the same honest reason without
 * re-spawning. Nothing connects at launch — the registry is inert until the
 * tool is actually called.
 *
 * diagnostics() never throws: every outcome is honest — a file no server
 * claims, a file that cannot be read, a server that fails to start, a server
 * that times out, or the server's own diagnostics. A silent server yields a
 * timeout reason, never a fabricated "clean" result.
 */

import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { pathToFileURL } from "node:url";
import { LspClient, type LspDiagnostic, type LspServerSpec } from "./client";
import type { LspServerConfig } from "../types";

/** One file the tool asks about: workspace-relative label + absolute path. */
export interface LspFileRequest {
  relPath: string;
  absPath: string;
}

/** Per-file outcome: honest diagnostics, or an honest reason (never fabricated clean). */
export type FileDiagnostics =
  | { relPath: string; ok: true; diagnostics: LspDiagnostic[] }
  | { relPath: string; ok: false; reason: string };

/** One enabled server: its spawn spec plus lowercased extensions for routing. */
interface RegistryEntry {
  name: string;
  spec: LspServerSpec;
  extensions: string[];
}

/** Per-server lazy-start state: the client and its in-flight start promise. */
interface StartEntry {
  client: LspClient;
  started: Promise<void>;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class LspRegistry {
  private readonly rootPath: string;
  /** Enabled servers in config order — routing is first-match-wins. */
  private readonly entries: RegistryEntry[] = [];
  /** Server index → lazily started client (single-flight start promise). */
  private readonly state = new Map<number, StartEntry>();
  /** Server index → cached honest start failure (no spawn storm on retry). */
  private readonly failures = new Map<number, string>();
  private disposed = false;

  constructor(servers: Record<string, LspServerConfig>, root: string) {
    this.rootPath = root;
    for (const [name, cfg] of Object.entries(servers)) {
      if (cfg.enabled === false) continue; // disabled entries never route
      this.entries.push({
        name,
        spec: {
          command: cfg.command,
          ...(cfg.args !== undefined ? { args: cfg.args } : {}),
          ...(cfg.env !== undefined ? { env: cfg.env } : {}),
          extensions: cfg.extensions,
          ...(cfg.languageId !== undefined ? { languageId: cfg.languageId } : {}),
          ...(cfg.timeoutMs !== undefined ? { timeoutMs: cfg.timeoutMs } : {}),
        },
        extensions: cfg.extensions.map((ext) => ext.toLowerCase()),
      });
    }
  }

  /** The workspace root — the tool confines model-supplied paths against it. */
  get root(): string {
    return this.rootPath;
  }

  /**
   * Diagnose files in parallel (Promise.all bounds the wall clock at ONE
   * server timeout, not N). Each file is read FRESH at call time — content
   * that changed since the last request reaches the server as didChange with
   * a bumped version. Never throws.
   */
  async diagnostics(files: LspFileRequest[]): Promise<FileDiagnostics[]> {
    return Promise.all(files.map((file) => this.diagnosticsOne(file)));
  }

  private async diagnosticsOne(file: LspFileRequest): Promise<FileDiagnostics> {
    if (this.disposed) {
      return { relPath: file.relPath, ok: false, reason: "lsp registry is disposed — no diagnostics" };
    }
    const route = this.routeFor(file.absPath);
    if (route === null) {
      return { relPath: file.relPath, ok: false, reason: "no language server configured for this file type" };
    }
    let text: string;
    try {
      text = readFileSync(file.absPath, "utf8");
    } catch (err) {
      return { relPath: file.relPath, ok: false, reason: `cannot read file: ${errMessage(err)}` };
    }
    const started = await this.ensureStarted(route.index);
    if (!started.ok) {
      return { relPath: file.relPath, ok: false, reason: started.reason };
    }
    const uri = pathToFileURL(file.absPath).href;
    const result = await started.client.requestDiagnostics(uri, route.languageId, text);
    if (!result.ok) {
      return { relPath: file.relPath, ok: false, reason: result.reason };
    }
    return { relPath: file.relPath, ok: true, diagnostics: result.diagnostics };
  }

  /**
   * Route one file: the FIRST enabled entry whose extensions claim the file's
   * extension (case-insensitive) wins — config order is the tie-breaker,
   * exactly as documented. The languageId is the entry's override, else the
   * extension minus the dot.
   */
  private routeFor(absPath: string): { index: number; entry: RegistryEntry; languageId: string } | null {
    const ext = extname(absPath).toLowerCase();
    if (ext === "") return null;
    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i];
      if (entry === undefined) continue;
      if (entry.extensions.includes(ext)) {
        return { index: i, entry, languageId: entry.spec.languageId ?? ext.slice(1) };
      }
    }
    return null;
  }

  /**
   * Lazy single-flight start: the first file routed to a server spawns it;
   * concurrent files await the SAME start promise. A failed start is cached —
   * later files get the same honest reason without re-spawning.
   */
  private async ensureStarted(
    index: number,
  ): Promise<{ ok: true; client: LspClient } | { ok: false; reason: string }> {
    const failure = this.failures.get(index);
    if (failure !== undefined) return { ok: false, reason: failure };
    let entry = this.state.get(index);
    if (entry === undefined) {
      const server = this.entries[index];
      if (server === undefined) {
        return { ok: false, reason: "lsp registry: internal error — no server entry" };
      }
      const client = new LspClient(server.name, server.spec, this.rootPath);
      entry = { client, started: client.start() };
      this.state.set(index, entry);
    }
    try {
      await entry.started;
      return { ok: true, client: entry.client };
    } catch (err) {
      const server = this.entries[index];
      const name = server?.name ?? `#${String(index)}`;
      const reason = `lsp server '${name}' failed to start (${errMessage(err)})`;
      this.failures.set(index, reason);
      this.state.delete(index);
      await entry.client.stop(); // best-effort — stop() never throws
      return { ok: false, reason };
    }
  }

  /**
   * Stop every started client. Bounded (client.stop() never awaits server
   * behavior) and idempotent (a second dispose finds nothing to stop); never
   * throws — Promise.allSettled keeps one bad child from wedging teardown.
   * After disposal, diagnostics() reports an honest reason instead of
   * re-spawning anything.
   */
  async dispose(): Promise<void> {
    this.disposed = true;
    const stops: Promise<void>[] = [];
    for (const entry of this.state.values()) {
      stops.push(entry.client.stop());
    }
    this.state.clear();
    await Promise.allSettled(stops);
  }
}