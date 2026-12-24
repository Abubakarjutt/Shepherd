/**
 * LSP client + registry + tool tests (D2) — deterministic fixture language
 * servers (written to a temp dir and spawned with process.execPath, the bun
 * binary under `bun test`) speak framed JSON-RPC over stdio: the initialize
 * handshake, didOpen/didChange document sync, and pushed publishDiagnostics
 * collection. Coverage: 0-based→1-based conversion, severity names, source
 * omission, honest failures (silent-server timeout, server death, malformed
 * frame), didChange version bumps, extension routing (first-match config
 * order, case-insensitive), lazy start + cached start failure, the strict
 * tool schema, the 20-path / 100-diagnostic truncation notes, workspace
 * confinement, and dispose (children actually die; idempotent).
 *
 * Every client/registry is stopped or disposed in a finally block so no
 * fixture child lingers. Zero live language servers, zero live API calls.
 */

import { test, expect, afterAll } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { LspClient, LspError } from "../src/lsp/client";
import type { LspServerSpec } from "../src/lsp/client";
import { LspRegistry } from "../src/lsp/registry";
import {
  lspDiagnosticsTool,
  validateToolInput,
  MAX_LSP_PATHS_PER_CALL,
  MAX_LSP_DIAGNOSTISTICS_PER_FILE,
} from "../src/tools";
import type { LspServerConfig } from "../src/types";

const dir = mkdtempSync(join(tmpdir(), "shepherd-lsp-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/**
 * Fixture LSP server (Content-Length framing over stdio). Deterministic and minimal — the
 * behavior is selected by argv[2] (the mode) so one fixture covers every
 * scenario:
 *  - error     → push 2 diagnostics (severity 1 with source at line 2 char 4;
 *                severity 2 without source at line 0 char 0)
 *  - sev       → push one diagnostic per severity (1-4) plus one WITHOUT
 *                severity (renders "unknown")
 *  - clean     → push an EMPTY diagnostics list ("no diagnostics")
 *  - silent    → push nothing (the client must time out honestly)
 *  - malformed → push publishDiagnostics with diagnostics: "not-an-array"
 *  - death     → exit(1) as soon as a document sync arrives
 *  - many      → push 150 diagnostics (truncation-note test)
 *  - initerror → answer initialize with a JSON-RPC error (handshake failure)
 * Every event (spawn, initialize, initialized, didOpen, didChange, shutdown,
 * exit) is appended to the JSONL log named by SHEPHERD_LSP_LOG.
 */
const FIXTURE_SOURCE = `
import * as fs from "node:fs";

const mode = process.argv[2] || "error";
const logPath = process.env.SHEPHERD_LSP_LOG || "";

function logEvent(obj) {
  if (logPath !== "") {
    try { fs.appendFileSync(logPath, JSON.stringify(obj) + "\\n"); } catch {}
  }
}

function send(obj) {
  const body = JSON.stringify(obj);
  process.stdout.write("Content-Length: " + Buffer.byteLength(body) + "\\r\\n\\r\\n" + body);
}

function pushDiagnostics(uri, diagnostics) {
  send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: uri, diagnostics: diagnostics } });
}

function diag(line, character, severity, message, source) {
  const d = {
    range: { start: { line: line, character: character }, end: { line: line, character: character + 1 } },
    message: message,
  };
  if (severity !== undefined) d.severity = severity;
  if (source !== undefined) d.source = source;
  return d;
}

function diagnosticsFor(uri) {
  if (mode === "error") {
    pushDiagnostics(uri, [
      diag(2, 4, 1, "undefined symbol at line 3", "fixture"),
      diag(0, 0, 2, "unused variable at line 1"),
    ]);
  } else if (mode === "sev") {
    pushDiagnostics(uri, [
      diag(0, 0, 1, "error diag"),
      diag(1, 0, 2, "warning diag"),
      diag(2, 0, 3, "information diag"),
      diag(3, 0, 4, "hint diag"),
      diag(4, 0, undefined, "severity-less diag"),
    ]);
  } else if (mode === "clean") {
    pushDiagnostics(uri, []);
  } else if (mode === "malformed") {
    send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: uri, diagnostics: "not-an-array" } });
  } else if (mode === "many") {
    const diags = [];
    for (let i = 0; i < 150; i++) diags.push(diag(i, 0, 2, "diag " + String(i)));
    pushDiagnostics(uri, diags);
  } else if (mode === "silent") {
    // push nothing — the client must time out honestly, never fabricate clean
  }
}

logEvent({ event: "spawn", pid: process.pid, mode: mode, cwd: process.cwd() });

let inbox = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  inbox = Buffer.concat([inbox, chunk]);
  for (;;) {
    const at = inbox.indexOf("\\r\\n\\r\\n");
    if (at === -1) return;
    const end = at + 4 + Number(/Content-Length: (\\d+)/.exec(inbox.subarray(0, at).toString())[1]);
    if (inbox.length < end) return;
    const body = inbox.subarray(at + 4, end).toString("utf8");
    inbox = inbox.subarray(end);
    handle(body);
  }
});
function handle(line) {
  const trimmed = line.trim();
  if (trimmed === "") return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  const method = msg.method;
  if (method === "initialize") {
    logEvent({ event: "initialize", params: msg.params });
    if (mode === "initerror") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "fixture refuses to initialize" } });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { capabilities: { diagnosticProvider: {} }, serverInfo: { name: "fixture-lsp", version: "0.1.0" } },
    });
  } else if (method === "initialized") {
    logEvent({ event: "initialized" });
  } else if (method === "textDocument/didOpen" || method === "textDocument/didChange") {
    const params = msg.params || {};
    logEvent({ event: method === "textDocument/didOpen" ? "didOpen" : "didChange", params: params });
    if (mode === "death") {
      process.exit(1);
      return;
    }
    const uri = params.textDocument ? params.textDocument.uri : "";
    diagnosticsFor(uri);
  } else if (method === "shutdown") {
    logEvent({ event: "shutdown" });
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (method === "exit") {
    logEvent({ event: "exit" });
    process.exit(0);
  }
}
`;

const fixturePath = join(dir, "fixture-lsp.mjs");
writeFileSync(fixturePath, FIXTURE_SOURCE);

/** Shared workspace root — servers spawn IN it (cwd = root) and read files fresh. */
const ws = join(dir, "ws");
mkdirSync(ws, { recursive: true });
writeFileSync(join(ws, "app.ts"), "const x = 1;\n");
writeFileSync(join(ws, "Notes.TS"), "const n = 2;\n");
/** getcwd() inside the child returns the RESOLVED path — assertions compare against it. */
const realWs = realpathSync(ws);

let logSeq = 0;
/** A fresh event log per server — append-only JSONL, one file per fixture. */
function makeLog(): string {
  logSeq += 1;
  return join(dir, `lsp-log-${String(logSeq)}.jsonl`);
}

function readLog(logPath: string): Array<Record<string, unknown>> {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

/** Pull one event's params out of a log as a record (undefined when absent). */
function paramsOf(events: Array<Record<string, unknown>>, eventName: string): Record<string, unknown> | undefined {
  const event = events.find((e) => e["event"] === eventName);
  return event?.["params"] as Record<string, unknown> | undefined;
}

/** Pull the textDocument out of a sync event's params. */
function docOf(events: Array<Record<string, unknown>>, eventName: string): Record<string, unknown> | undefined {
  const params = paramsOf(events, eventName);
  return params?.["textDocument"] as Record<string, unknown> | undefined;
}

function spec(mode: string, logPath: string, overrides: Partial<LspServerSpec> = {}): LspServerSpec {
  return {
    command: process.execPath,
    args: [fixturePath, mode],
    env: { SHEPHERD_LSP_LOG: logPath },
    extensions: [".ts"],
    ...overrides,
  };
}

function serverConfig(mode: string, logPath: string, overrides: Partial<LspServerConfig> = {}): LspServerConfig {
  return {
    command: process.execPath,
    args: [fixturePath, mode],
    env: { SHEPHERD_LSP_LOG: logPath },
    extensions: [".ts"],
    ...overrides,
  };
}

// ── client: handshake + spawn ──────────────────────────────────────────

test("start() performs the initialize handshake and spawns with cwd = workspace root", async () => {
  const log = makeLog();
  const client = new LspClient("fixture", spec("error", log), ws);
  await client.start();
  try {
    const events = readLog(log);
    const spawn = events.find((e) => e["event"] === "spawn");
    expect(spawn).toBeDefined();
    expect(spawn?.["cwd"]).toBe(realWs);
    expect(typeof spawn?.["pid"]).toBe("number");
    const init = paramsOf(events, "initialize");
    expect(init?.["clientInfo"]).toEqual({ name: "shepherd" });
    expect(init?.["rootUri"]).toBe(pathToFileURL(ws).href);
    expect(typeof init?.["processId"]).toBe("number");
    expect(init?.["capabilities"]).toEqual({});
    expect(init?.["initializationOptions"]).toEqual({});
    // The initialized notification follows the response — no reply expected.
    // start() resolves on the initialize RESPONSE, so the fixture's async
    // readline handler may not have logged the notification yet: poll.
    let sawInitialized = false;
    for (let i = 0; i < 50 && !sawInitialized; i++) {
      sawInitialized = readLog(log).some((e) => e["event"] === "initialized");
      if (!sawInitialized) await Bun.sleep(40);
    }
    expect(sawInitialized).toBe(true);
  } finally {
    await client.stop();
  }
});

test("start() throws LspError naming the command when the server cannot spawn", async () => {
  const client = new LspClient("ghost", {
    command: "definitely-not-a-real-lsp-command-xyz",
    extensions: [".ts"],
  }, ws);
  let thrown: unknown = null;
  try {
    await client.start();
  } catch (err) {
    thrown = err;
  }
  expect(thrown).toBeInstanceOf(LspError);
  const message = (thrown as Error).message;
  expect(message).toContain("definitely-not-a-real-lsp-command-xyz");
  expect(message).toContain("failed to start");
  // The child never started; stop() is still safe and never throws.
  await client.stop();
});

test("start() throws LspError when the handshake itself fails", async () => {
  const log = makeLog();
  const client = new LspClient("fixture", spec("initerror", log), ws);
  let thrown: unknown = null;
  try {
    await client.start();
  } catch (err) {
    thrown = err;
  }
  expect(thrown).toBeInstanceOf(LspError);
  expect((thrown as Error).message).toContain("initialize failed");
  await client.stop(); // safe after a failed handshake
});

// ── client: diagnostics collection ─────────────────────────────────────

test("requestDiagnostics collects the pushed diagnostics (didOpen version 1)", async () => {
  const log = makeLog();
  const client = new LspClient("fixture", spec("error", log), ws);
  await client.start();
  try {
    const uri = pathToFileURL(join(ws, "app.ts")).href;
    const res = await client.requestDiagnostics(uri, "ts", "const x = 1;\n");
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.diagnostics.length).toBe(2);
      // 0-based LSP positions survive normalization verbatim — the TOOL does
      // the 1-based conversion.
      expect(res.diagnostics[0]).toEqual({
        line: 2,
        character: 4,
        severity: 1,
        source: "fixture",
        message: "undefined symbol at line 3",
      });
      expect(res.diagnostics[1]).toEqual({
        line: 0,
        character: 0,
        severity: 2,
        message: "unused variable at line 1",
      });
      expect(res.diagnostics[1]?.source).toBeUndefined();
    }
    const doc = docOf(readLog(log), "didOpen");
    expect(doc?.["uri"]).toBe(uri);
    expect(doc?.["languageId"]).toBe("ts");
    expect(doc?.["version"]).toBe(1);
    expect(doc?.["text"]).toBe("const x = 1;\n");
  } finally {
    await client.stop();
  }
});

test("a second request for the same uri sends didChange with a bumped version and fresh text", async () => {
  const log = makeLog();
  const client = new LspClient("fixture", spec("error", log), ws);
  await client.start();
  try {
    const uri = pathToFileURL(join(ws, "app.ts")).href;
    const first = await client.requestDiagnostics(uri, "ts", "original");
    expect(first.ok).toBe(true);
    const second = await client.requestDiagnostics(uri, "ts", "updated");
    expect(second.ok).toBe(true);
    const events = readLog(log);
    const open = docOf(events, "didOpen");
    expect(open?.["version"]).toBe(1);
    expect(open?.["text"]).toBe("original");
    const change = docOf(events, "didChange");
    expect(change?.["version"]).toBe(2);
    const changes = paramsOf(events, "didChange")?.["contentChanges"];
    expect(Array.isArray(changes)).toBe(true);
    const firstChange = Array.isArray(changes) ? changes[0] : undefined;
    expect((firstChange as Record<string, unknown> | undefined)?.["text"]).toBe("updated");
  } finally {
    await client.stop();
  }
});

test("concurrent same-uri requests supersede the stale waiter (first push wins)", async () => {
  const log = makeLog();
  const client = new LspClient("fixture", spec("error", log), ws);
  await client.start();
  try {
    const uri = pathToFileURL(join(ws, "app.ts")).href;
    // Both calls register synchronously before any server I/O can arrive:
    // the second supersedes the first's waiter, and the single push settles
    // the SECOND request — the first gets an honest "superseded" result.
    const first = client.requestDiagnostics(uri, "ts", "one");
    const second = client.requestDiagnostics(uri, "ts", "two");
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.reason).toContain("superseded");
    expect(r2.ok).toBe(true);
    if (r2.ok) expect(r2.diagnostics.length).toBe(2);
  } finally {
    await client.stop();
  }
});

// ── client: honest failures ────────────────────────────────────────────

test("a silent server times out honestly — never a fabricated clean result", async () => {
  const log = makeLog();
  const client = new LspClient("fixture", spec("silent", log, { timeoutMs: 300 }), ws);
  await client.start();
  try {
    const uri = pathToFileURL(join(ws, "app.ts")).href;
    const res = await client.requestDiagnostics(uri, "ts", "text");
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toContain("timed out after 300ms");
      expect(res.reason).toContain("textDocument/publishDiagnostics");
    }
  } finally {
    await client.stop();
  }
});

test("server death settles outstanding waiters with the exit reason", async () => {
  const log = makeLog();
  const client = new LspClient("fixture", spec("death", log), ws);
  await client.start();
  const uri = pathToFileURL(join(ws, "app.ts")).href;
  const res = await client.requestDiagnostics(uri, "ts", "text");
  expect(res.ok).toBe(false);
  if (!res.ok) expect(res.reason).toContain("exited (code=1");
  // The client is dead now: further requests fail as results, not hangs.
  const after = await client.requestDiagnostics(uri, "ts", "text");
  expect(after.ok).toBe(false);
  if (!after.ok) expect(after.reason).toContain("exited");
  await client.stop(); // safe after death — never throws
  await client.stop(); // idempotent
});

test("a malformed publishDiagnostics payload yields an honest error", async () => {
  const log = makeLog();
  const client = new LspClient("fixture", spec("malformed", log), ws);
  await client.start();
  try {
    const uri = pathToFileURL(join(ws, "app.ts")).href;
    const res = await client.requestDiagnostics(uri, "ts", "text");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("malformed publishDiagnostics payload");
  } finally {
    await client.stop();
  }
});

test("stop() settles outstanding waiters and is idempotent", async () => {
  const log = makeLog();
  // A long timeout so the test fails loudly if stop() ever fails to settle.
  const client = new LspClient("fixture", spec("silent", log, { timeoutMs: 5_000 }), ws);
  await client.start();
  const uri = pathToFileURL(join(ws, "app.ts")).href;
  const inflight = client.requestDiagnostics(uri, "ts", "text");
  await client.stop();
  const res = await inflight;
  expect(res.ok).toBe(false);
  if (!res.ok) expect(res.reason).toContain("stopped");
  await client.stop(); // second stop — a no-op that never throws
});

// ── registry: routing ──────────────────────────────────────────────────

test("registry routes by extension: first match wins, case-insensitive", async () => {
  const logA = makeLog();
  const logB = makeLog();
  const reg = new LspRegistry(
    {
      alpha: serverConfig("error", logA),
      beta: serverConfig("clean", logB),
    },
    ws,
  );
  try {
    const res = await reg.diagnostics([{ relPath: "app.ts", absPath: join(ws, "app.ts") }]);
    const first = res[0];
    expect(first?.ok).toBe(true);
    if (first?.ok) expect(first.diagnostics.length).toBe(2); // alpha's error-mode push
    // beta never started — first-match-wins on config order
    expect(existsSync(logB)).toBe(false);
    // case-insensitive extension: "Notes.TS" still routes to alpha
    const res2 = await reg.diagnostics([{ relPath: "Notes.TS", absPath: join(ws, "Notes.TS") }]);
    const second = res2[0];
    expect(second?.ok).toBe(true);
    if (second?.ok) expect(second.diagnostics.length).toBe(2);
    // languageId defaults to the extension minus the dot
    const doc = docOf(readLog(logA), "didOpen");
    expect(doc?.["languageId"]).toBe("ts");
  } finally {
    await reg.dispose();
  }
});

test("languageId override reaches the server verbatim", async () => {
  const log = makeLog();
  const reg = new LspRegistry({ ts: serverConfig("error", log, { languageId: "typescript" }) }, ws);
  try {
    const res = await reg.diagnostics([{ relPath: "app.ts", absPath: join(ws, "app.ts") }]);
    expect(res[0]?.ok).toBe(true);
    expect(docOf(readLog(log), "didOpen")?.["languageId"]).toBe("typescript");
  } finally {
    await reg.dispose();
  }
});

test("unknown extensions and extension-less files get an honest no-server reason", async () => {
  const reg = new LspRegistry({ ts: serverConfig("error", makeLog()) }, ws);
  try {
    // Routing fails BEFORE any read or start — the files need not exist.
    const res = await reg.diagnostics([
      { relPath: "readme.md", absPath: join(ws, "readme.md") },
      { relPath: "Makefile", absPath: join(ws, "Makefile") },
    ]);
    for (const r of res) {
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toBe("no language server configured for this file type");
    }
  } finally {
    await reg.dispose();
  }
});

test("enabled:false entries never route or spawn", async () => {
  const log = makeLog();
  const reg = new LspRegistry({ ts: serverConfig("error", log, { enabled: false }) }, ws);
  try {
    const res = await reg.diagnostics([{ relPath: "app.ts", absPath: join(ws, "app.ts") }]);
    expect(res[0]?.ok).toBe(false);
    if (res[0]?.ok === false) expect(res[0].reason).toContain("no language server configured");
    expect(existsSync(log)).toBe(false); // the disabled server never spawned
  } finally {
    await reg.dispose();
  }
});

test("a missing file returns an honest read error", async () => {
  const reg = new LspRegistry({ ts: serverConfig("error", makeLog()) }, ws);
  try {
    const res = await reg.diagnostics([{ relPath: "missing.ts", absPath: join(ws, "missing.ts") }]);
    expect(res[0]?.ok).toBe(false);
    if (res[0]?.ok === false) expect(res[0].reason).toContain("cannot read file");
  } finally {
    await reg.dispose();
  }
});

// ── registry: lazy start + failure cache ───────────────────────────────

test("registry starts servers lazily — nothing spawns until a file is routed", async () => {
  const log = makeLog();
  const reg = new LspRegistry({ ts: serverConfig("error", log) }, ws);
  try {
    expect(existsSync(log)).toBe(false); // constructed — inert, no child yet
    const res = await reg.diagnostics([{ relPath: "app.ts", absPath: join(ws, "app.ts") }]);
    expect(res[0]?.ok).toBe(true);
    expect(existsSync(log)).toBe(true); // the first routed file spawned it
  } finally {
    await reg.dispose();
  }
});

test("a start failure is cached — honest reason, no spawn storm", async () => {
  const reg = new LspRegistry(
    { ghost: { command: join(dir, "no-such-lsp-binary"), args: [], extensions: [".ts"] } },
    ws,
  );
  try {
    // Two files route to the same dead server concurrently — single-flight
    // start, one cached honest reason for both.
    const res = await reg.diagnostics([
      { relPath: "app.ts", absPath: join(ws, "app.ts") },
      { relPath: "Notes.TS", absPath: join(ws, "Notes.TS") },
    ]);
    const r0 = res[0];
    const r1 = res[1];
    expect(r0?.ok).toBe(false);
    expect(r1?.ok).toBe(false);
    if (r0?.ok === false && r1?.ok === false) {
      expect(r0.reason).toContain("failed to start");
      expect(r1.reason).toBe(r0.reason); // identical cached reason
    }
  } finally {
    await reg.dispose();
  }
});

test("dispose kills children, is idempotent, and stops future diagnostics", async () => {
  const log = makeLog();
  const reg = new LspRegistry({ ts: serverConfig("error", log) }, ws);
  const res = await reg.diagnostics([{ relPath: "app.ts", absPath: join(ws, "app.ts") }]);
  expect(res[0]?.ok).toBe(true);
  const spawn = readLog(log).find((e) => e["event"] === "spawn");
  const pid = spawn?.["pid"];
  expect(typeof pid).toBe("number");
  await reg.dispose();
  // Bounded poll: the fixture child must actually die (graceful exit or kill).
  let dead = false;
  if (typeof pid === "number") {
    for (let i = 0; i < 50; i++) {
      try {
        process.kill(pid, 0);
      } catch {
        dead = true;
        break;
      }
      await Bun.sleep(40);
    }
  }
  expect(dead).toBe(true);
  await reg.dispose(); // idempotent — a second dispose never throws
  const after = await reg.diagnostics([{ relPath: "app.ts", absPath: join(ws, "app.ts") }]);
  expect(after[0]?.ok).toBe(false);
  if (after[0]?.ok === false) expect(after[0].reason).toContain("disposed");
});

// ── tool: formatting ───────────────────────────────────────────────────

test("tool renders 1-based positions, severity names, and omits a missing source", async () => {
  const log = makeLog();
  const reg = new LspRegistry({ ts: serverConfig("error", log) }, ws);
  try {
    const tool = lspDiagnosticsTool(reg);
    const res = await tool.execute({ paths: ["app.ts"] });
    expect(res.isError).toBeUndefined();
    // LSP 0-based (2,4) and (0,0) → 1-based 3:5 and 1:1; the second
    // diagnostic has no source, so the "source:" segment is omitted.
    expect(res.content).toBe(
      "app.ts:3:5 [error] fixture: undefined symbol at line 3\n" +
        "app.ts:1:1 [warning] unused variable at line 1",
    );
  } finally {
    await reg.dispose();
  }
});

test("tool maps every LSP severity to its name; a missing severity renders unknown", async () => {
  const log = makeLog();
  const reg = new LspRegistry({ ts: serverConfig("sev", log) }, ws);
  try {
    const tool = lspDiagnosticsTool(reg);
    const res = await tool.execute({ paths: ["app.ts"] });
    expect(res.isError).toBeUndefined();
    expect(res.content).toContain("app.ts:1:1 [error] error diag");
    expect(res.content).toContain("app.ts:2:1 [warning] warning diag");
    expect(res.content).toContain("app.ts:3:1 [information] information diag");
    expect(res.content).toContain("app.ts:4:1 [hint] hint diag");
    expect(res.content).toContain("app.ts:5:1 [unknown] severity-less diag");
  } finally {
    await reg.dispose();
  }
});

test("a file the server reported clean renders 'no diagnostics'", async () => {
  const log = makeLog();
  const reg = new LspRegistry({ ts: serverConfig("clean", log) }, ws);
  try {
    const tool = lspDiagnosticsTool(reg);
    const res = await tool.execute({ paths: ["app.ts"] });
    expect(res.isError).toBeUndefined();
    expect(res.content).toBe("app.ts: no diagnostics");
  } finally {
    await reg.dispose();
  }
});

test("a silent server renders an honest timeout line — never 'no diagnostics'", async () => {
  const log = makeLog();
  const reg = new LspRegistry({ ts: serverConfig("silent", log, { timeoutMs: 300 }) }, ws);
  try {
    const tool = lspDiagnosticsTool(reg);
    const res = await tool.execute({ paths: ["app.ts"] });
    expect(res.isError).toBeUndefined();
    expect(res.content).toContain("app.ts:");
    expect(res.content).toContain("timed out after 300ms");
    expect(res.content).not.toContain("no diagnostics");
  } finally {
    await reg.dispose();
  }
});

// ── tool: schema strictness + defensive execute ────────────────────────

test("tool schema is strict; execute() never throws on bad input", async () => {
  const reg = new LspRegistry({}, ws);
  const tool = lspDiagnosticsTool(reg);
  const schema = tool.definition.input_schema;
  expect(validateToolInput(schema, { paths: ["a.ts"], extra: 1 })).toContain("unknown field");
  expect(validateToolInput(schema, {})).toContain("missing required field");
  expect(validateToolInput(schema, { paths: "not-an-array" })).toContain("expected type array");
  expect(validateToolInput(schema, { paths: ["a.ts"] })).toBeNull();

  // execute() stays honest when called directly (the loop validates first).
  const notObject = await tool.execute(42);
  expect(notObject.isError).toBe(true);
  expect(notObject.content).toContain("input must be an object");
  const badPaths = await tool.execute({ paths: "not-an-array" });
  expect(badPaths.isError).toBe(true);
  expect(badPaths.content).toContain("array of strings");
  const empty = await tool.execute({ paths: [] });
  expect(empty.isError).toBe(true);
  expect(empty.content).toContain("must not be empty");
});

// ── tool: truncation notes ─────────────────────────────────────────────

test("tool truncates at 20 paths with an honest note", async () => {
  // A dedicated workspace so this test's 21 files never touch other tests.
  const ws21 = join(dir, "ws21");
  mkdirSync(ws21, { recursive: true });
  const paths: string[] = [];
  for (let i = 0; i <= 20; i++) {
    const name = `f${String(i)}.ts`;
    writeFileSync(join(ws21, name), `const v${String(i)} = ${String(i)};\n`);
    paths.push(name);
  }
  const reg = new LspRegistry({ ts: serverConfig("error", makeLog()) }, ws21);
  try {
    const tool = lspDiagnosticsTool(reg);
    const res = await tool.execute({ paths });
    expect(res.isError).toBeUndefined();
    const content = res.content;
    expect(content).toContain(`[truncated at ${String(MAX_LSP_PATHS_PER_CALL)} paths]`);
    // The first 20 paths were processed (2 diagnostics each); the 21st never ran.
    expect(content).toContain("f0.ts:3:5 [error] fixture: undefined symbol at line 3");
    expect(content).toContain("f19.ts:1:1 [warning] unused variable at line 1");
    expect(content).not.toContain("f20.ts");
  } finally {
    await reg.dispose();
  }
});

test("tool truncates at 100 diagnostics per file with an honest note", async () => {
  const reg = new LspRegistry({ ts: serverConfig("many", makeLog()) }, ws);
  try {
    const tool = lspDiagnosticsTool(reg);
    const res = await tool.execute({ paths: ["app.ts"] });
    expect(res.isError).toBeUndefined();
    const content = res.content;
    expect(content).toContain(`[truncated at ${String(MAX_LSP_DIAGNOSTISTICS_PER_FILE)} diagnostics for app.ts]`);
    expect(content).toContain("app.ts:100:1 [warning] diag 99");
    expect(content).not.toContain("diag 100");
    // exactly 100 diagnostic lines + the single truncation note
    expect(content.split("\n").length).toBe(MAX_LSP_DIAGNOSTISTICS_PER_FILE + 1);
  } finally {
    await reg.dispose();
  }
});

// ── tool: workspace confinement ────────────────────────────────────────

test("tool confines paths to the workspace — escapes and absolute paths fail the whole call", async () => {
  const log = makeLog();
  const reg = new LspRegistry({ ts: serverConfig("error", log) }, ws);
  try {
    const tool = lspDiagnosticsTool(reg);
    const escape = await tool.execute({ paths: ["../outside.ts"] });
    expect(escape.isError).toBe(true);
    expect(escape.content).toContain("escapes the workspace");
    const absolute = await tool.execute({ paths: ["/etc/passwd"] });
    expect(absolute.isError).toBe(true);
    expect(absolute.content).toContain("absolute paths are not allowed");
    // Confinement fails BEFORE any routing — the server never started.
    expect(existsSync(log)).toBe(false);
  } finally {
    await reg.dispose();
  }
});