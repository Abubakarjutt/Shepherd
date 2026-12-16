/**
 * MCP stdio client tests — a deterministic fixture server (written to a temp
 * dir and spawned with process.execPath, which is the bun binary under
 * `bun test`) covers the full handshake, NDJSON framing — including one
 * response deliberately split across TWO stdout writes to prove buffer
 * reassembly — tool mapping (prefix + sanitization, collision suffixes,
 * schema-less tools skipped), and the execute() failure contract: isError
 * passthrough, timeout-as-result (never a throw), and server death.
 *
 * Every client is stopped in a finally block so no fixture child lingers.
 */

import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpError, McpServerClient } from "../src/mcp/client";
import type { McpServerSpec } from "../src/mcp/client";
import type { ToolExecutor } from "../src/tools";

const dir = mkdtempSync(join(tmpdir(), "shepherd-mcp-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/**
 * Fixture MCP server (NDJSON over stdio). Deterministic and minimal:
 *  - greet        → one text block
 *  - fetch page!  → name needs sanitizing ("fetch page!" → "fetch_page_")
 *  - get.data / get_data → two distinct server tools that sanitize to the
 *    SAME executor name, forcing the _2 collision suffix
 *  - no_schema    → no inputSchema; the client must SKIP it (not fail start)
 *  - multi        → two text blocks, and its response is written in TWO
 *    stdout.write calls to prove NDJSON reassembly across chunks
 *  - error_tool   → isError:true with text
 *  - slow         → sleeps 5s (for the timeout test)
 */
const FIXTURE_SOURCE = `
import * as readline from "node:readline";

const tools = [
  {
    name: "greet",
    description: "Greet someone by name",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  },
  {
    name: "fetch page!",
    description: "Fetch a page — the name contains characters that need sanitizing",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get.data",
    description: "Read data — sanitizes to mcp_fixture_get_data",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_data",
    description: "Read data again — collides with get.data after sanitization",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "no_schema",
    description: "Has no inputSchema — the client must skip this tool",
  },
  {
    name: "multi",
    description: "Returns two text blocks; the response is written in two chunks",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "error_tool",
    description: "Always fails with isError",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "slow",
    description: "Sleeps for five seconds",
    inputSchema: { type: "object", properties: {} },
  },
];

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

process.stderr.write("fixture-mcp ready\\n");

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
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
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "fixture-mcp", version: "0.1.0" },
      },
    });
  } else if (method === "notifications/initialized") {
    // notification — no response
  } else if (method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: tools } });
  } else if (method === "tools/call") {
    handleCall(msg.id, msg.params || {});
  }
});

function handleCall(id, params) {
  const name = params.name;
  if (name === "greet") {
    const who = (params.arguments && params.arguments.name) || "world";
    send({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: "hello " + who }] } });
  } else if (name === "fetch page!") {
    send({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: "page contents" }] } });
  } else if (name === "get.data" || name === "get_data") {
    send({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: "data from " + name }] } });
  } else if (name === "multi") {
    // NDJSON proof: write ONE response across TWO stdout writes — the first
    // half contains no newline, so the client must reassemble from its buffer.
    const full =
      JSON.stringify({
        jsonrpc: "2.0",
        id: id,
        result: { content: [{ type: "text", text: "first part" }, { type: "text", text: "second part" }] },
      }) + "\\n";
    const cut = Math.floor(full.length / 2);
    process.stdout.write(full.slice(0, cut));
    setTimeout(() => process.stdout.write(full.slice(cut)), 20);
  } else if (name === "error_tool") {
    send({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: "tool failed deliberately" }], isError: true } });
  } else if (name === "slow") {
    setTimeout(() => send({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: "slow finished" }] } }), 5000);
  } else {
    send({ jsonrpc: "2.0", id: id, error: { code: -32602, message: "unknown tool: " + String(name) } });
  }
}
`;

const fixturePath = join(dir, "fixture-server.mjs");
writeFileSync(fixturePath, FIXTURE_SOURCE);

function spec(overrides: Partial<McpServerSpec> = {}): McpServerSpec {
  return { command: process.execPath, args: [fixturePath], ...overrides };
}

function executor(client: McpServerClient, name: string): ToolExecutor {
  const tool = client.toolExecutors().find((t) => t.name === name);
  if (tool === undefined) throw new Error(`executor ${name} missing`);
  return tool;
}

// ── start() + tool mapping ──────────────────────────────────────────────

test("start() maps server tools to sanitized, prefixed executor names", async () => {
  const client = new McpServerClient("fixture", spec());
  expect(client.serverName).toBe("fixture");
  expect(client.toolExecutors()).toEqual([]); // empty until start() succeeds
  await client.start();
  try {
    const names = client.toolExecutors().map((t) => t.name);
    expect(names).toContain("mcp_fixture_greet");
    // "fetch page!" → every char outside [a-zA-Z0-9_-] becomes "_"
    expect(names).toContain("mcp_fixture_fetch_page_");
    // "get.data" and "get_data" both sanitize to mcp_fixture_get_data —
    // the second one gets the _2 collision suffix
    expect(names).toContain("mcp_fixture_get_data");
    expect(names).toContain("mcp_fixture_get_data_2");
    // the tool without inputSchema is skipped, and start() still succeeds
    expect(names).not.toContain("mcp_fixture_no_schema");
    expect(names.length).toBe(7); // 8 server tools - 1 schema-less skip

    // input_schema + description pass through from the server verbatim
    const greet = executor(client, "mcp_fixture_greet");
    expect(greet.definition.name).toBe("mcp_fixture_greet");
    expect(greet.definition.description).toBe("Greet someone by name");
    const schema = greet.definition.input_schema as Record<string, unknown>;
    expect(schema["type"]).toBe("object");
    expect(schema["properties"]).toEqual({ name: { type: "string" } });
    // the collision pair stays distinct (different descriptions, same base name)
    expect(executor(client, "mcp_fixture_get_data_2").definition.description).toBe(
      "Read data again — collides with get.data after sanitization",
    );
  } finally {
    await client.stop();
  }
});

// ── execute() happy path (incl. chunk-split reassembly) ────────────────

test("execute() joins text blocks; chunk-split NDJSON responses reassemble", async () => {
  const client = new McpServerClient("fixture", spec());
  await client.start();
  try {
    const greet = await executor(client, "mcp_fixture_greet").execute({ name: "world" });
    expect(greet.content).toBe("hello world");
    expect(greet.isError).toBeUndefined();

    // The sanitized tool still calls the ORIGINAL server tool name.
    const fetched = await executor(client, "mcp_fixture_fetch_page_").execute({});
    expect(fetched.content).toBe("page contents");

    // The collision pair routes to two DIFFERENT server tools.
    const first = await executor(client, "mcp_fixture_get_data").execute({});
    expect(first.content).toBe("data from get.data");
    const second = await executor(client, "mcp_fixture_get_data_2").execute({});
    expect(second.content).toBe("data from get_data");

    // The fixture writes this response across TWO stdout writes (the first
    // half has no newline) — the client must reassemble it from its buffer,
    // and both text blocks join with "\n".
    const multi = await executor(client, "mcp_fixture_multi").execute({});
    expect(multi.content).toBe("first part\nsecond part");
    expect(multi.isError).toBeUndefined();
  } finally {
    await client.stop();
  }
});

// ── execute() isError passthrough ───────────────────────────────────────

test("execute() passes through isError results with their content", async () => {
  const client = new McpServerClient("fixture", spec());
  await client.start();
  try {
    const res = await executor(client, "mcp_fixture_error_tool").execute({});
    expect(res.isError).toBe(true);
    expect(res.content).toBe("tool failed deliberately");
  } finally {
    await client.stop();
  }
});

// ── execute() timeout (result, never a throw) ───────────────────────────

test("execute() returns an is_error result on timeout instead of throwing", async () => {
  // 300ms is far above the fixture's ~30ms handshake but far below its 5s sleep.
  const client = new McpServerClient("fixture", spec({ timeoutMs: 300 }));
  await client.start();
  try {
    const res = await executor(client, "mcp_fixture_slow").execute({});
    expect(res.isError).toBe(true);
    expect(res.content).toContain("failed");
    expect(res.content).toContain("timed out after 300ms");
  } finally {
    await client.stop();
  }
});

// ── start() failure ─────────────────────────────────────────────────────

test("start() throws McpError naming the command when the server cannot spawn", async () => {
  const client = new McpServerClient("ghost", { command: "definitely-not-a-real-command-xyz" });
  let thrown: unknown = null;
  try {
    await client.start();
  } catch (err) {
    thrown = err;
  }
  expect(thrown).toBeInstanceOf(McpError);
  const message = (thrown as Error).message;
  expect(message).toContain("definitely-not-a-real-command-xyz");
  expect(message).toContain("failed to start");
  // The child never started; stop() is still safe and never throws.
  await client.stop();
});

// ── stop() ──────────────────────────────────────────────────────────────

test("stop() terminates the child, is idempotent, and later calls fail as results", async () => {
  const client = new McpServerClient("fixture", spec());
  await client.start();
  await client.stop();
  await client.stop(); // idempotent — a second stop never throws
  // The child is gone: further tool calls fail as is_error results, not hangs.
  const res = await executor(client, "mcp_fixture_greet").execute({ name: "x" });
  expect(res.isError).toBe(true);
  expect(res.content).toContain("failed");
  // Server stderr was buffered for diagnostics.
  expect(client.stderrTail()).toContain("fixture-mcp ready");
});