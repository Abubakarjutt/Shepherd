/**
 * Language Server Protocol (LSP) stdio client (D2) — collects the diagnostics
 * a configured language server PUSHES for workspace files, so the agent can
 * ask "what does the compiler/linter say about this file?" without running a
 * full build. One client = one child; start() performs the initialize
 * handshake; requestDiagnostics() syncs one document and waits for the
 * server's publishDiagnostics push; stop() tears the child down (idempotent,
 * never throws).
 *
 * Wire protocol: LSP over stdio is JSON-RPC 2.0 with NDJSON framing — every
 * message is a single JSON object followed by "\n". Handshake: initialize
 * request → response, then an `initialized` notification (no id, no reply).
 * Document sync is push-based from the client's side: `textDocument/didOpen`
 * on first sight of a uri (version 1, full text), `textDocument/didChange`
 * (full text, version++) on later requests; the server answers each sync with
 * a `textDocument/publishDiagnostics` notification carrying that uri's current
 * diagnostics.
 *
 * Failure semantics mirror the MCP client, split by caller:
 *  - start() THROWS LspError on spawn / handshake failure — server stderr is
 *    appended to the message when the child produced any, since that is
 *    usually the only diagnostic.
 *  - requestDiagnostics() NEVER throws: every failure (timeout, server death,
 *    malformed publishDiagnostics frame, unavailable stdin) becomes an honest
 *    { ok: false, reason } — a server that stays silent yields a timeout
 *    reason, never a fabricated "clean" result.
 *
 * Robustness notes (same as src/mcp/client.ts):
 *  - NDJSON messages can split across stdout chunks, so reads accumulate in a
 *    buffer and only complete lines (up to each "\n") are parsed; unparseable
 *    lines are ignored (they are not ours to interpret).
 *  - Diagnostics waiters are registered BEFORE the sync notification is sent,
 *    so a fast server's push can never arrive before its waiter exists. The
 *    FIRST push for a uri wins; later pushes find no waiter and are ignored.
 *  - Every waiter timer is always cleared on settle, so no orphan timeout can
 *    resolve an already-settled promise.
 *  - If the server dies (or stop() runs), ALL outstanding waiters settle at
 *    once with the exit reason — requestDiagnostics() returns honestly rather
 *    than hanging the caller.
 */

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { pathToFileURL } from "node:url";

/** Default per-request timeout — language servers are local children, but a
 *  hung server must not wedge the agent turn forever. */
const DEFAULT_TIMEOUT_MS = 60_000;

/** Last ~4KB of stderr is kept for failure diagnostics. */
const MAX_STDERR_CHARS = 4_096;

/** One validated `lspServers` entry, spawn-ready (config already validated). */
export interface LspServerSpec {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /** Dot-prefixed extensions this server handles (routing happens in the registry). */
  extensions: string[];
  languageId?: string;
  timeoutMs?: number;
}

/** One normalized diagnostic: LSP 0-based position, raw severity, optional source. */
export interface LspDiagnostic {
  /** 0-based (LSP range.start.line). */
  line: number;
  /** 0-based (LSP range.start.character). */
  character: number;
  /** Raw LSP severity (1=error 2=warning 3=information 4=hint); absent when the server omitted it. */
  severity?: number;
  source?: string;
  message: string;
}

/** The never-throws contract of requestDiagnostics(): honest success or honest reason. */
export type RequestDiagnosticsResult =
  | { ok: true; diagnostics: LspDiagnostic[] }
  | { ok: false; reason: string };

/** One LSP base-protocol frame. */
function frame(message: Record<string, unknown>): string {
  const body = JSON.stringify(message);
  return `Content-Length: ${String(Buffer.byteLength(body))}\r\n\r\n${body}`;
}

export class LspError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LspError";
  }
}

/** One in-flight JSON-RPC request (the handshake): settle callbacks + timeout timer. */
interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: LspError) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
}

/** One waiting publishDiagnostics push: resolved on the FIRST push for its uri. */
interface DiagnosticsWaiter {
  resolve: (result: RequestDiagnosticsResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalize raw publishDiagnostics entries: keep only well-formed ones (a
 * string message and numeric 0-based start position). Entries missing either
 * are skipped — the same schemaless honesty the tool layer applies to servers
 * that omit optional fields.
 */
function normalizeDiagnostics(raw: unknown[]): LspDiagnostic[] {
  const out: LspDiagnostic[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) continue;
    const message = entry["message"];
    if (typeof message !== "string") continue;
    const range = entry["range"];
    if (!isPlainObject(range)) continue;
    const start = range["start"];
    if (!isPlainObject(start)) continue;
    const line = start["line"];
    const character = start["character"];
    if (typeof line !== "number" || typeof character !== "number") continue;
    const diagnostic: LspDiagnostic = { line, character, message };
    const severity = entry["severity"];
    if (typeof severity === "number") diagnostic.severity = severity;
    const source = entry["source"];
    if (typeof source === "string" && source !== "") diagnostic.source = source;
    out.push(diagnostic);
  }
  return out;
}

/**
 * Spawn-and-talk client for one language server process. The child runs with
 * its cwd set to the workspace root — language servers resolve imports,
 * tsconfig, and project files relative to their cwd — and rootUri in the
 * initialize params points at the same root.
 */
export class LspClient {
  readonly serverName: string;
  private readonly spec: LspServerSpec;
  private readonly root: string;
  private child: ChildProcess | null = null;
  /** id → settle callbacks + timer for handshake requests awaiting a response. */
  private readonly pending = new Map<number, PendingRequest>();
  /** uri → waiter for the publishDiagnostics push (registered before sync). */
  private readonly waiters = new Map<string, DiagnosticsWaiter>();
  /** uri → last document version sent (didOpen is v1; later requests bump). */
  private readonly versions = new Map<string, number>();
  private nextId = 1;
  /** Partial NDJSON line(s) not yet terminated by "\n" — split across chunks. */
  private stdoutBuffer: Buffer = Buffer.alloc(0);
  private stderrData = "";
  private exited = false;
  private exitReason: string | null = null;

  constructor(name: string, spec: LspServerSpec, root: string) {
    this.serverName = name;
    this.spec = spec;
    this.root = root;
  }

  private get timeoutMs(): number {
    return this.spec.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────

  /**
   * Spawn the server and run the initialize handshake. Throws LspError on any
   * failure (spawn error, handshake timeout, JSON-RPC error); server stderr is
   * appended to the message when the child produced any, since that is usually
   * the only diagnostic.
   */
  async start(): Promise<void> {
    if (this.child !== null) {
      throw new LspError(`lsp server '${this.serverName}': already started`);
    }
    this.spawnChild();
    try {
      // Handshake per the LSP spec: initialize → initialized notification.
      await this.sendRequest("initialize", {
        processId: process.pid,
        clientInfo: { name: "shepherd" },
        rootUri: pathToFileURL(this.root).href,
        capabilities: {},
        initializationOptions: {},
      });
      this.write({ jsonrpc: "2.0", method: "initialized" });
    } catch (err) {
      const base = err instanceof Error ? err.message : String(err);
      const stderr = this.stderrTail();
      await this.stop();
      throw new LspError(stderr === "" ? base : `${base}\n--- server stderr ---\n${stderr}`);
    }
  }

  /**
   * Request diagnostics for one document: sync the file (didOpen on first
   * sight, full-text didChange afterwards) and wait for the server's
   * publishDiagnostics push for that uri. NEVER throws — timeout, server
   * death, an unavailable stdin, or a malformed frame all become an honest
   * { ok: false, reason }; a server that stays silent yields a timeout
   * reason, never a fabricated "clean" result.
   */
  async requestDiagnostics(uri: string, languageId: string, text: string): Promise<RequestDiagnosticsResult> {
    if (this.child === null || this.exited) {
      return {
        ok: false,
        reason: this.exitReason ?? `lsp server '${this.serverName}': server is not running`,
      };
    }
    // The waiter is registered BEFORE the sync notification — a fast server's
    // push must never arrive before its waiter exists.
    const promise = this.registerWaiter(uri);
    const version = (this.versions.get(uri) ?? 0) + 1;
    this.versions.set(uri, version);
    try {
      if (version === 1) {
        this.write({
          jsonrpc: "2.0",
          method: "textDocument/didOpen",
          params: { textDocument: { uri, languageId, version, text } },
        });
      } else {
        this.write({
          jsonrpc: "2.0",
          method: "textDocument/didChange",
          params: { textDocument: { uri, version }, contentChanges: [{ text }] },
        });
      }
    } catch (err) {
      const reason = `lsp server '${this.serverName}': failed to send document sync: ${errMessage(err)}`;
      this.settleWaiter(uri, { ok: false, reason });
      return { ok: false, reason };
    }
    return promise;
  }

  /**
   * Tear the child down: best-effort graceful shutdown (a `shutdown` request +
   * `exit` notification, neither awaited — a hung server must not wedge
   * teardown), then kill whatever is actually alive. Idempotent and never
   * throws; every outstanding diagnostics waiter settles honestly.
   */
  async stop(): Promise<void> {
    const child = this.child;
    this.child = null;
    this.exited = true;
    this.exitReason ??= `lsp server '${this.serverName}': stopped`;
    this.rejectAllPending(this.exitReason);
    this.settleAllWaiters(this.exitReason);
    if (child === null) return;
    const stdin = child.stdin;
    if (stdin !== null && stdin !== undefined && !stdin.destroyed) {
      try {
        stdin.write(frame({ jsonrpc: "2.0", id: this.nextId++, method: "shutdown" }));
        stdin.write(frame({ jsonrpc: "2.0", method: "exit" }));
      } catch {
        // best-effort — the kill below still runs.
      }
    }
    this.detachListeners(child);
    // Only kill a child that is actually alive — pid undefined means the
    // spawn itself failed and there is nothing to kill (never hang here).
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null && !child.killed) {
      try {
        child.kill();
      } catch {
        // stop() never throws — a failed kill leaves the OS to reap it.
      }
    }
  }

  /** Last ~4KB of server stderr — diagnostics for start()/request failures. */
  stderrTail(): string {
    return this.stderrData;
  }

  // ── Process plumbing ──────────────────────────────────────────────────

  private spawnChild(): void {
    const child = spawn(this.spec.command, this.spec.args ?? [], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...(this.spec.env ?? {}) },
      // The server runs IN the workspace — language servers resolve imports,
      // tsconfig, and project files relative to their cwd.
      cwd: this.root,
    });
    this.child = child;
    this.exited = false;
    this.exitReason = null;

    // Stream-level errors must not crash the host: the child-level 'error'
    // and 'exit' events below carry the real failure signal. The stdin no-op
    // stays attached for the client's whole life — stop() writes the graceful
    // shutdown after detaching stdout/stderr, and a late EPIPE on a dying
    // server must not crash the host either.
    child.stdin?.on("error", () => {});
    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});

    child.stdout?.on("data", (chunk: Buffer) => this.onStdout(chunk));
    child.stderr?.on("data", (chunk: Buffer) => this.onStderr(chunk));

    // Spawn failure (e.g. ENOENT): the process never ran, so settle whatever
    // is outstanding with a message naming the command.
    child.on("error", (err: Error) => {
      const reason = `lsp server '${this.serverName}': command '${this.spec.command}' failed to start: ${err.message}`;
      this.exited = true;
      this.exitReason ??= reason;
      this.rejectAllPending(reason);
      this.settleAllWaiters(reason);
    });

    // Server death: every in-flight request and diagnostics waiter settles at
    // once with the exit reason — requestDiagnostics() returns honestly
    // instead of hanging the caller.
    child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      this.exited = true;
      const reason = `lsp server '${this.serverName}' exited (code=${String(code)}, signal=${String(signal)})`;
      this.exitReason ??= reason;
      this.rejectAllPending(reason);
      this.settleAllWaiters(reason);
    });
  }

  private detachListeners(child: ChildProcess): void {
    child.stdout?.removeAllListeners("data");
    child.stderr?.removeAllListeners("data");
    child.stdout?.removeAllListeners("error");
    child.stderr?.removeAllListeners("error");
    // stdin's no-op 'error' listener is deliberately NOT removed (see
    // spawnChild): the shutdown writes in stop() can still surface a late
    // EPIPE. It dies with the child object.
    child.removeAllListeners("error");
    child.removeAllListeners("exit");
  }

  /**
   * LSP base protocol: `Content-Length` headers, a blank line, then that many
   * BYTES of JSON. Chunks split anywhere, so incomplete frames stay buffered.
   */
  private onStdout(chunk: Buffer): void {
    this.stdoutBuffer = Buffer.concat([this.stdoutBuffer, chunk]);
    for (;;) {
      const headerEnd = this.stdoutBuffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;
      const header = this.stdoutBuffer.subarray(0, headerEnd).toString("ascii");
      const length = /content-length:\s*(\d+)/i.exec(header)?.[1];
      const start = headerEnd + 4;
      if (length === undefined) {
        this.stdoutBuffer = this.stdoutBuffer.subarray(start); // not a frame — resync
        continue;
      }
      const end = start + Number(length);
      if (this.stdoutBuffer.length < end) return;
      const body = this.stdoutBuffer.subarray(start, end).toString("utf8");
      this.stdoutBuffer = this.stdoutBuffer.subarray(end);
      this.onMessage(body);
    }
  }

  private onStderr(chunk: Buffer): void {
    this.stderrData += chunk.toString("utf8");
    if (this.stderrData.length > MAX_STDERR_CHARS) {
      this.stderrData = this.stderrData.slice(-MAX_STDERR_CHARS);
    }
  }

  /**
   * Handle one message body. Unparseable bodies are ignored (they are
   * not ours to interpret); server-initiated notifications settle only
   * publishDiagnostics waiters; ids we never issued are ignored.
   */
  private onMessage(line: string): void {
    const trimmed = line.trim();
    if (trimmed === "") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return; // unparseable line — ignore
    }
    if (!isPlainObject(parsed)) return;
    const method = parsed["method"];
    if (typeof method === "string") {
      if (method === "textDocument/publishDiagnostics") this.onPublishDiagnostics(parsed["params"]);
      return; // other notifications — nothing to settle
    }
    const id = parsed["id"];
    if (typeof id !== "number") return; // not a response — ignore
    const req = this.pending.get(id);
    if (req === undefined) return; // response to something we didn't ask — ignore
    this.pending.delete(id);
    clearTimeout(req.timer);
    const error = parsed["error"];
    if (isPlainObject(error)) {
      const message = typeof error["message"] === "string" ? error["message"] : JSON.stringify(error);
      req.reject(new LspError(`lsp server '${this.serverName}': ${req.method} failed: ${message}`));
      return;
    }
    req.resolve(parsed["result"]);
  }

  /** One publishDiagnostics notification: settles the uri's waiter, if any. */
  private onPublishDiagnostics(params: unknown): void {
    if (!isPlainObject(params)) return; // malformed — no uri to attribute to
    const uri = params["uri"];
    if (typeof uri !== "string") return;
    const waiter = this.waiters.get(uri);
    if (waiter === undefined) return; // no outstanding request — first push wins, later ones are ignored
    const raw = params["diagnostics"];
    if (!Array.isArray(raw)) {
      this.settleWaiter(uri, {
        ok: false,
        reason: `lsp server '${this.serverName}': malformed publishDiagnostics payload (expected {uri, diagnostics: [...]})`,
      });
      return;
    }
    this.settleWaiter(uri, { ok: true, diagnostics: normalizeDiagnostics(raw) });
  }

  /** Write one framed message (request or notification) to the server's stdin. */
  private write(message: Record<string, unknown>): void {
    const stdin = this.child?.stdin;
    if (stdin === null || stdin === undefined) {
      throw new LspError(`lsp server '${this.serverName}': server stdin is unavailable`);
    }
    stdin.write(frame(message));
  }

  /**
   * Send a JSON-RPC request and await its response. The timeout races the
   * whole exchange; whichever settles first wins and the timer is always
   * cleared, so no orphan timeout can reject an already-settled promise.
   */
  private sendRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (this.child === null || this.exited) {
      return Promise.reject(
        new LspError(this.exitReason ?? `lsp server '${this.serverName}': server is not running`),
      );
    }
    const timeoutMs = this.timeoutMs;
    return new Promise<unknown>((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new LspError(
            `lsp server '${this.serverName}': request '${method}' timed out after ${String(timeoutMs)}ms`,
          ),
        );
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.write({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new LspError(`lsp server '${this.serverName}': failed to send '${method}': ${errMessage(err)}`));
      }
    });
  }

  /**
   * Register (or supersede) the diagnostics waiter for one uri and return its
   * promise. A second concurrent request for the same uri settles the stale
   * waiter honestly ("superseded") — first push wins, and a stale wait would
   * otherwise double-settle the same promise.
   */
  private registerWaiter(uri: string): Promise<RequestDiagnosticsResult> {
    const stale = this.waiters.get(uri);
    if (stale !== undefined) {
      clearTimeout(stale.timer);
      stale.resolve({
        ok: false,
        reason: `lsp server '${this.serverName}': request superseded by a newer one for the same file`,
      });
    }
    let settle: (result: RequestDiagnosticsResult) => void = () => {};
    const promise = new Promise<RequestDiagnosticsResult>((resolve) => {
      settle = resolve;
    });
    const timer = setTimeout(() => {
      this.waiters.delete(uri);
      settle({
        ok: false,
        reason: `lsp server '${this.serverName}': timed out after ${String(this.timeoutMs)}ms waiting for textDocument/publishDiagnostics`,
      });
    }, this.timeoutMs);
    this.waiters.set(uri, { resolve: settle, timer });
    return promise;
  }

  /** Settle one uri's waiter (first push wins; later settles find no waiter). */
  private settleWaiter(uri: string, result: RequestDiagnosticsResult): void {
    const waiter = this.waiters.get(uri);
    if (waiter === undefined) return;
    this.waiters.delete(uri);
    clearTimeout(waiter.timer);
    waiter.resolve(result);
  }

  /** Settle every outstanding waiter at once (server death / stop). */
  private settleAllWaiters(reason: string): void {
    const outstanding = [...this.waiters.values()];
    this.waiters.clear();
    for (const waiter of outstanding) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: false, reason });
    }
  }

  /** Fail every outstanding handshake request at once (server death / stop). */
  private rejectAllPending(reason: string): void {
    const outstanding = [...this.pending.values()];
    this.pending.clear();
    for (const req of outstanding) {
      clearTimeout(req.timer);
      req.reject(new LspError(reason));
    }
  }
}