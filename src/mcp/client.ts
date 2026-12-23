/**
 * Model Context Protocol (MCP) stdio client — exposes an MCP server's tools as
 * Shepherd ToolExecutors so the fix agent can use third-party tool servers.
 *
 * C9 extends the client to the protocol's other two primitive surfaces:
 * resources (readable content items addressed by URI) and prompts (server-
 * defined message templates). Both are OPTIONAL server capabilities, probed
 * per MCP capability negotiation: after tools/list the client fetches
 * resources/list / prompts/list ONLY for the surfaces the server advertised
 * in its initialize capabilities, and any failure (JSON-RPC error, timeout,
 * malformed result) degrades to an empty list — never fatal, because the
 * server's core contract is tools: a healthy connection must not die over a
 * missing optional surface, and a server that never claimed one is not even
 * asked (its silence can't wedge startup).
 *
 * Wire protocol: MCP over stdio is JSON-RPC 2.0 with NDJSON framing — every
 * message is a single JSON object followed by "\n" (there is NO Content-Length
 * header framing). Handshake: initialize request → response, then an
 * notifications/initialized notification (no id, no reply), then tools/list.
 * Tool calls are tools/call requests whose result carries content blocks.
 *
 * Failure semantics split by caller, mirroring the repo's tool contract:
 *  - start() THROWS McpError on spawn / handshake / tools-list failure — the
 *    caller decides how to present it (config error vs. runtime degradation).
 *  - execute() NEVER throws: every failure (timeout, JSON-RPC error, server
 *    exit, malformed response) becomes an is_error ToolResult, because failed
 *    tools are fed back to the model as tool results so it can self-correct —
 *    a throw here would crash the agent turn instead (see src/loop/step.ts).
 *
 * Robustness notes:
 *  - NDJSON messages can split across stdout chunks, so reads accumulate in a
 *    buffer and only complete lines (up to each "\n") are parsed.
 *  - A per-request timer races every request; timers are always cleared so a
 *    settled request never leaves a live timeout behind.
 *  - If the server dies, ALL pending requests are rejected at once — execute()
 *    turns that into an is_error result rather than hanging the loop.
 */

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import type Anthropic from "@anthropic-ai/sdk";
import type { ToolExecutor, ToolResult } from "../tools";

/** Default per-request timeout — MCP servers are local children, but a hung
 *  server must not wedge the agent turn forever. */
const DEFAULT_TIMEOUT_MS = 60_000;

/** Anthropic tool names are capped at 64 chars; executor names must fit. */
const MAX_EXECUTOR_NAME_CHARS = 64;

/** Keep the last ~4KB of server stderr for diagnostics (bounded: servers may
 *  log endlessly, and error messages should stay readable). */
const MAX_STDERR_CHARS = 4_096;

export interface McpServerSpec {
  /** Executable to spawn (required). */
  command: string;
  /** argv after the command. */
  args?: string[];
  /** Merged OVER process.env — the server keeps normal environment access. */
  env?: Record<string, string>;
  /** Per-request timeout in ms (handshake included); default 60_000. */
  timeoutMs?: number;
}

/** C9: one resource a server exposes via resources/list — a readable content
 *  item addressed by URI (text or blob; blobs render as honest placeholders). */
export interface McpResourceInfo {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

/** C9: one declared argument of a server prompt (prompts/get input). */
export interface McpPromptArgument {
  name: string;
  description?: string;
  required?: boolean;
}

/** C9: one prompt a server exposes via prompts/list — a message template the
 *  TUI renders into a user turn via /mcp_<server>_<prompt>. */
export interface McpPromptInfo {
  name: string;
  description?: string;
  arguments?: McpPromptArgument[];
}

/** C9: resources/read outcome — text contents joined, or the server's error. */
export type ReadResourceResult = { ok: true; text: string } | { ok: false; error: string };

/** C9: prompts/get outcome — rendered messages, or the server's error. */
export type GetPromptResult = { ok: true; messages: { role: string; text: string }[] } | { ok: false; error: string };

/** Typed MCP failure — thrown by start()/stop()-adjacent lifecycle paths and
 *  converted to is_error results inside execute(). */
export class McpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpError";
  }
}

/** One in-flight JSON-RPC request: its settle callbacks and its timeout timer. */
interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: McpError) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Spawn-and-talk client for one MCP server process. One client = one child;
 * start() performs the handshake, toolExecutors() maps the server's tools,
 * stop() tears the child down (idempotent, never throws).
 */
export class McpServerClient {
  readonly serverName: string;
  private readonly spec: McpServerSpec;
  private child: ChildProcess | null = null;
  /** id → settle callbacks + timer for requests awaiting a response. */
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  /** Partial NDJSON line(s) not yet terminated by "\n" — split across chunks. */
  private stdoutBuffer = "";
  private stderrData = "";
  private executors: ToolExecutor[] = [];
  /** C9: optional-capability discovery — empty when the server lacks the
   *  capability or its list call fails (degradation, never fatal). */
  private resources: McpResourceInfo[] = [];
  private prompts: McpPromptInfo[] = [];
  private exited = false;
  private exitReason: string | null = null;

  constructor(name: string, spec: McpServerSpec) {
    this.serverName = name;
    this.spec = spec;
  }

  private get timeoutMs(): number {
    return this.spec.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────

  /**
   * Spawn the server, run the initialize handshake, and fetch tools/list.
   * Throws McpError on any failure (spawn error, handshake timeout, JSON-RPC
   * error, malformed result); server stderr is appended to the message when
   * the child produced any, since that is usually the only diagnostic.
   */
  async start(): Promise<void> {
    if (this.child !== null) {
      throw new McpError(`mcp server '${this.serverName}': already started`);
    }
    this.spawnChild();
    try {
      // Handshake per the MCP spec: initialize → notifications/initialized.
      const initResult = await this.sendRequest("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        clientInfo: { name: "shepherd", version: "0.1.0" },
      });
      this.write({ jsonrpc: "2.0", method: "notifications/initialized" });
      this.buildExecutors(await this.sendRequest("tools/list", {}));
      // C9: optional capabilities — MCP capability negotiation. A surface is
      // probed ONLY when the server advertised it in its initialize
      // capabilities: a server that never claimed resources/prompts is not
      // probed at all (its silence on optional calls can never wedge start()),
      // and an advertised-but-failing call degrades to an empty list (the
      // discover* methods catch internally). tools/list stays the fatal core.
      const caps = advertisedCapabilities(initResult);
      this.resources = caps.resources ? await this.discoverResources() : [];
      this.prompts = caps.prompts ? await this.discoverPrompts() : [];
    } catch (err) {
      const base = err instanceof Error ? err.message : String(err);
      const stderr = this.stderrTail();
      await this.stop();
      throw new McpError(
        stderr === "" ? base : `${base}\n--- server stderr ---\n${stderr}`,
      );
    }
  }

  /** Mapped ToolExecutors — empty until start() succeeds. */
  toolExecutors(): ToolExecutor[] {
    return [...this.executors];
  }

  /** C9: resources this server exposed at startup — defensive copy. Empty
   *  when the server lacks the capability or discovery failed (degradation). */
  mcpResources(): McpResourceInfo[] {
    return [...this.resources];
  }

  /** C9: prompts this server exposed at startup — defensive copy. */
  mcpPrompts(): McpPromptInfo[] {
    return [...this.prompts];
  }

  /**
   * Kill the child and settle everything outstanding. Idempotent and never
   * throws: an already-dead child (or a second stop) is a no-op, and kill()
   * failures are swallowed so shutdown can never wedge the caller.
   */
  async stop(): Promise<void> {
    const child = this.child;
    this.child = null;
    this.exited = true;
    this.exitReason ??= `mcp server '${this.serverName}': stopped`;
    this.rejectAllPending(this.exitReason);
    if (child === null) return;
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

  /** Last ~4KB of server stderr — diagnostics for start()/execute failures. */
  stderrTail(): string {
    return this.stderrData;
  }

  // ── Process plumbing ──────────────────────────────────────────────────

  private spawnChild(): void {
    const child = spawn(this.spec.command, this.spec.args ?? [], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...(this.spec.env ?? {}) },
    });
    this.child = child;
    this.exited = false;
    this.exitReason = null;

    // Stream-level errors must not crash the host: the child-level 'error'
    // and 'exit' events below carry the real failure signal.
    child.stdin?.on("error", () => {});
    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});

    child.stdout?.on("data", (chunk: Buffer) => this.onStdout(chunk));
    child.stderr?.on("data", (chunk: Buffer) => this.onStderr(chunk));

    // Spawn failure (e.g. ENOENT): the process never ran, so reject whatever
    // is awaiting a response with a message naming the command.
    child.on("error", (err: Error) => {
      const reason = `mcp server '${this.serverName}': command '${this.spec.command}' failed to start: ${err.message}`;
      this.exited = true;
      this.exitReason ??= reason;
      this.rejectAllPending(reason);
    });

    // Server death: every in-flight request fails together (execute() turns
    // this into an is_error result; start() surfaces it as McpError).
    child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      this.exited = true;
      const reason = `mcp server '${this.serverName}' exited (code=${String(code)}, signal=${String(signal)})`;
      this.exitReason ??= reason;
      this.rejectAllPending(reason);
    });
  }

  private detachListeners(child: ChildProcess): void {
    child.stdout?.removeAllListeners("data");
    child.stderr?.removeAllListeners("data");
    child.stdout?.removeAllListeners("error");
    child.stderr?.removeAllListeners("error");
    child.stdin?.removeAllListeners("error");
    child.removeAllListeners("error");
    child.removeAllListeners("exit");
  }

  /**
   * NDJSON reader: accumulate chunks, then consume every COMPLETE line (text
   * up to the next "\n"). Responses can split across chunks arbitrarily, so
   * anything after the last newline stays buffered until its terminator.
   */
  private onStdout(chunk: Buffer): void {
    this.stdoutBuffer += chunk.toString("utf8");
    let newline = this.stdoutBuffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.stdoutBuffer.slice(0, newline);
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      this.onMessage(line);
      newline = this.stdoutBuffer.indexOf("\n");
    }
  }

  private onStderr(chunk: Buffer): void {
    this.stderrData += chunk.toString("utf8");
    if (this.stderrData.length > MAX_STDERR_CHARS) {
      this.stderrData = this.stderrData.slice(-MAX_STDERR_CHARS);
    }
  }

  /**
   * Handle one complete NDJSON line. Unparseable lines are ignored (they are
   * not ours to interpret); messages without an id are server notifications
   * (nothing to settle); ids we never issued are ignored too.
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
    const id = parsed["id"];
    if (typeof id !== "number") return; // notification / non-request — ignore
    const req = this.pending.get(id);
    if (req === undefined) return; // response to something we didn't ask — ignore
    this.pending.delete(id);
    clearTimeout(req.timer);
    const error = parsed["error"];
    if (isPlainObject(error)) {
      const message = typeof error["message"] === "string" ? error["message"] : JSON.stringify(error);
      req.reject(new McpError(`mcp server '${this.serverName}': ${req.method} failed: ${message}`));
      return;
    }
    req.resolve(parsed["result"]);
  }

  /** Write one NDJSON message (request or notification) to the server's stdin. */
  private write(message: Record<string, unknown>): void {
    const stdin = this.child?.stdin;
    if (stdin === null || stdin === undefined) {
      throw new McpError(`mcp server '${this.serverName}': server stdin is unavailable`);
    }
    stdin.write(`${JSON.stringify(message)}\n`);
  }

  /**
   * Send a JSON-RPC request and await its response. The timeout races the
   * whole exchange; whichever settles first wins and the timer is always
   * cleared, so no orphan timeout can reject an already-settled promise.
   */
  private sendRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (this.child === null || this.exited) {
      return Promise.reject(
        new McpError(this.exitReason ?? `mcp server '${this.serverName}': server is not running`),
      );
    }
    const timeoutMs = this.timeoutMs;
    return new Promise<unknown>((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new McpError(
            `mcp server '${this.serverName}': request '${method}' timed out after ${String(timeoutMs)}ms`,
          ),
        );
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.write({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new McpError(`mcp server '${this.serverName}': failed to send '${method}': ${errMessage(err)}`));
      }
    });
  }

  /** Fail every outstanding request at once (server death / stop). */
  private rejectAllPending(reason: string): void {
    const outstanding = [...this.pending.values()];
    this.pending.clear();
    for (const req of outstanding) {
      clearTimeout(req.timer);
      req.reject(new McpError(reason));
    }
  }

  // ── Tool mapping ──────────────────────────────────────────────────────

  /**
   * Map tools/list results to ToolExecutors. A tool whose inputSchema is
   * missing or not a plain object is SKIPPED (not fatal) — the rest of the
   * server's tools are still usable, and start() must not fail on one bad
   * entry. Tools that sanitize to the same executor name get _2/_3 suffixes.
   */
  private buildExecutors(toolsResult: unknown): void {
    if (!isPlainObject(toolsResult) || !Array.isArray(toolsResult["tools"])) {
      throw new McpError(`mcp server '${this.serverName}': malformed tools/list result (expected {tools: [...]})`);
    }
    const used = new Set<string>();
    const executors: ToolExecutor[] = [];
    for (const entry of toolsResult["tools"]) {
      if (!isPlainObject(entry)) continue;
      const serverToolName = entry["name"];
      if (typeof serverToolName !== "string" || serverToolName === "") continue;
      const inputSchema = entry["inputSchema"];
      if (!isPlainObject(inputSchema)) continue; // skip — no usable schema
      const description = typeof entry["description"] === "string" ? entry["description"] : undefined;
      const executorName = this.executorNameFor(serverToolName, used);
      used.add(executorName);
      executors.push(this.makeExecutor(serverToolName, executorName, description, inputSchema));
    }
    this.executors = executors;
  }

  /**
   * Executor name = `mcp_<server>_<tool>` via the shared sanitizeMcpName.
   */
  private executorNameFor(serverToolName: string, used: Set<string>): string {
    return sanitizeMcpName(`mcp_${this.serverName}_${serverToolName}`, used);
  }

  private makeExecutor(
    serverToolName: string,
    executorName: string,
    description: string | undefined,
    inputSchema: Record<string, unknown>,
  ): ToolExecutor {
    const definition: Anthropic.Beta.BetaTool = {
      name: executorName,
      input_schema: inputSchema as Anthropic.Beta.BetaTool["input_schema"],
    };
    if (description !== undefined) definition.description = description;
    return {
      name: executorName,
      definition,
      execute: async (input: unknown): Promise<ToolResult> => this.callTool(serverToolName, executorName, input),
    };
  }

  /**
   * tools/call for one server tool. NEVER throws — any failure becomes an
   * is_error ToolResult whose content names the tool and the reason, so the
   * model gets actionable feedback instead of a crashed turn.
   */
  private async callTool(serverToolName: string, executorName: string, input: unknown): Promise<ToolResult> {
    const args = isPlainObject(input) ? input : {};
    let result: unknown;
    try {
      result = await this.sendRequest("tools/call", { name: serverToolName, arguments: args });
    } catch (err) {
      return { content: `mcp tool '${serverToolName}' failed: ${errMessage(err)}`, isError: true };
    }
    if (!isPlainObject(result) || !Array.isArray(result["content"])) {
      return { content: `mcp tool '${serverToolName}' failed: malformed response (expected {content: [...]})`, isError: true };
    }
    const joined = joinContentBlocks(result["content"]);
    if (result["isError"] === true) return { content: joined, isError: true };
    return { content: joined };
  }

  // ── C9: optional capabilities (resources + prompts) ───────────────────

  /**
   * resources/list — only called when the server ADVERTISED the resources
   * capability (see advertisedCapabilities). Best-effort: ANY failure (JSON-RPC
   * error, timeout, dead server, malformed result) degrades to an empty list:
   * resources are an optional capability and must never kill a healthy tool
   * connection. Entries missing `uri`/`name` strings are skipped (same honesty
   * as schema-less tools).
   */
  private async discoverResources(): Promise<McpResourceInfo[]> {
    let result: unknown;
    try {
      result = await this.sendRequest("resources/list", {});
    } catch {
      return []; // optional capability — degrade, never fatal
    }
    if (!isPlainObject(result) || !Array.isArray(result["resources"])) return [];
    const out: McpResourceInfo[] = [];
    for (const entry of result["resources"]) {
      if (!isPlainObject(entry)) continue;
      const uri = entry["uri"];
      const name = entry["name"];
      if (typeof uri !== "string" || uri === "" || typeof name !== "string" || name === "") continue;
      const info: McpResourceInfo = { uri, name };
      if (typeof entry["title"] === "string") info.title = entry["title"];
      if (typeof entry["description"] === "string") info.description = entry["description"];
      if (typeof entry["mimeType"] === "string") info.mimeType = entry["mimeType"];
      out.push(info);
    }
    return out;
  }

  /**
   * prompts/list — only called when the server ADVERTISED the prompts
   * capability. Best-effort, same degradation as resources. Entries need a
   * `name` string; `arguments` is an optional array of {name, description?,
   * required?} (invalid argument entries are skipped).
   */
  private async discoverPrompts(): Promise<McpPromptInfo[]> {
    let result: unknown;
    try {
      result = await this.sendRequest("prompts/list", {});
    } catch {
      return []; // optional capability — degrade, never fatal
    }
    if (!isPlainObject(result) || !Array.isArray(result["prompts"])) return [];
    const out: McpPromptInfo[] = [];
    for (const entry of result["prompts"]) {
      if (!isPlainObject(entry)) continue;
      const name = entry["name"];
      if (typeof name !== "string" || name === "") continue;
      const info: McpPromptInfo = { name };
      if (typeof entry["description"] === "string") info.description = entry["description"];
      if (Array.isArray(entry["arguments"])) {
        const args: McpPromptArgument[] = [];
        for (const arg of entry["arguments"]) {
          if (!isPlainObject(arg)) continue;
          const argName = arg["name"];
          if (typeof argName !== "string" || argName === "") continue;
          const a: McpPromptArgument = { name: argName };
          if (typeof arg["description"] === "string") a.description = arg["description"];
          if (typeof arg["required"] === "boolean") a.required = arg["required"];
          args.push(a);
        }
        if (args.length > 0) info.arguments = args;
      }
      out.push(info);
    }
    return out;
  }

  /**
   * C9: resources/read for one URI. NEVER throws — any failure (server error,
   * timeout, dead server, malformed result) becomes {ok:false, error}. Text
   * contents join with "\n"; blob contents become an honest placeholder
   * naming the mime type and decoded byte count — binary is never rendered
   * as text, because a guessed decoding would be a lie to the model.
   */
  async readResource(uri: string): Promise<ReadResourceResult> {
    let result: unknown;
    try {
      result = await this.sendRequest("resources/read", { uri });
    } catch (err) {
      return { ok: false, error: errMessage(err) };
    }
    if (!isPlainObject(result) || !Array.isArray(result["contents"])) {
      return {
        ok: false,
        error: `mcp server '${this.serverName}': malformed resources/read result (expected {contents: [...]})`,
      };
    }
    const parts: string[] = [];
    for (const content of result["contents"]) {
      if (!isPlainObject(content)) continue;
      const text = content["text"];
      if (typeof text === "string") {
        parts.push(text);
        continue;
      }
      // Blob content — placeholder only, never decoded as text.
      const mimeType = typeof content["mimeType"] === "string" ? content["mimeType"] : "unknown";
      const blob = content["blob"];
      let bytes = 0;
      if (typeof blob === "string") {
        try {
          bytes = Buffer.from(blob, "base64").length;
        } catch {
          bytes = 0; // undecodable base64 — the placeholder stays honest (0 bytes decoded)
        }
      }
      parts.push(`[blob: ${mimeType}, ${String(bytes)} bytes decoded]`);
    }
    return { ok: true, text: parts.join("\n") };
  }

  /**
   * C9: prompts/get for one server prompt. NEVER throws — any failure becomes
   * {ok:false, error}. Message content blocks render through the SAME honest
   * block renderer as tool results (joinContentBlocks), so an image block in
   * a template is named, not dropped or guessed.
   */
  async getPrompt(name: string, args?: Record<string, string>): Promise<GetPromptResult> {
    const params: Record<string, unknown> = { name };
    if (args !== undefined) params["arguments"] = args;
    let result: unknown;
    try {
      result = await this.sendRequest("prompts/get", params);
    } catch (err) {
      return { ok: false, error: errMessage(err) };
    }
    if (!isPlainObject(result) || !Array.isArray(result["messages"])) {
      return {
        ok: false,
        error: `mcp server '${this.serverName}': malformed prompts/get result (expected {messages: [...]})`,
      };
    }
    const messages: { role: string; text: string }[] = [];
    for (const msg of result["messages"]) {
      if (!isPlainObject(msg)) continue;
      const role = typeof msg["role"] === "string" ? msg["role"] : "user";
      const content = Array.isArray(msg["content"]) ? msg["content"] : [];
      messages.push({ role, text: joinContentBlocks(content) });
    }
    return { ok: true, messages };
  }
}

/**
 * C9: which optional surfaces the server ADVERTISED in its initialize result's
 * capabilities (MCP capability negotiation). Per the protocol, the resources
 * and prompts capabilities are objects (e.g. {} or {listChanged: true});
 * anything else — absent, null, or a non-object — means "not advertised", so
 * the surface is never probed. This is what keeps start() fast against
 * tools-only servers (and against servers that ignore optional requests
 * entirely): the client only asks about surfaces the server claimed.
 */
function advertisedCapabilities(initResult: unknown): { resources: boolean; prompts: boolean } {
  if (!isPlainObject(initResult)) return { resources: false, prompts: false };
  const caps = initResult["capabilities"];
  if (!isPlainObject(caps)) return { resources: false, prompts: false };
  return {
    resources: isPlainObject(caps["resources"]),
    prompts: isPlainObject(caps["prompts"]),
  };
}

/**
 * C9: sanitize one `mcp_<server>_<item>` name for use as an executor name or
 * a slash-command name — characters outside [a-zA-Z0-9_-] become `_`, the
 * result is truncated to 64 chars (Anthropic's tool-name cap), and collisions
 * with names already in `used` get _2/_3 suffixes (the base is re-truncated
 * so the suffixed name still fits). The caller adds the returned name to
 * `used`. Shared by executor naming (client.ts) and prompt-command naming
 * (prompts.ts) so both surfaces stay consistent.
 */
export function sanitizeMcpName(raw: string, used: Set<string>): string {
  const sanitized = raw.replace(/[^a-zA-Z0-9_-]/g, "_");
  let candidate = sanitized.slice(0, MAX_EXECUTOR_NAME_CHARS);
  let n = 2;
  while (used.has(candidate)) {
    const suffix = `_${String(n)}`;
    candidate = `${sanitized.slice(0, MAX_EXECUTOR_NAME_CHARS - suffix.length)}${suffix}`;
    n++;
  }
  return candidate;
}

/**
 * Render MCP result content blocks as one string (the ToolResult contract):
 * text blocks contribute their text; images contribute a placeholder naming
 * the mime type; resources contribute their text or a uri placeholder;
 * unknown block types are named rather than dropped, so the model can see
 * something was there. C9: exported so prompt messages (getPrompt) render
 * through the SAME honest renderer — one block renderer for both surfaces.
 */
export function joinContentBlocks(blocks: unknown[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (!isPlainObject(block)) continue;
    const type = typeof block["type"] === "string" ? block["type"] : "";
    switch (type) {
      case "text": {
        parts.push(typeof block["text"] === "string" ? block["text"] : "");
        break;
      }
      case "image": {
        const mimeType = typeof block["mimeType"] === "string" ? block["mimeType"] : "unknown";
        parts.push(`[image: ${mimeType}]`);
        break;
      }
      case "resource": {
        const resource = isPlainObject(block["resource"]) ? block["resource"] : null;
        const text = resource !== null && typeof resource["text"] === "string" ? resource["text"] : "";
        const uri = resource !== null && typeof resource["uri"] === "string" ? resource["uri"] : "";
        if (text !== "") parts.push(text);
        else if (uri !== "") parts.push(`[resource: ${uri}]`);
        else parts.push("[resource]");
        break;
      }
      default: {
        parts.push(`[unsupported content: ${type === "" ? "unknown" : type}]`);
      }
    }
  }
  return parts.join("\n");
}