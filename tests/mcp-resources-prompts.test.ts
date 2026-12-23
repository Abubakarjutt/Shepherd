/**
 * C9 tests — MCP resources + prompt slash commands. Three deterministic
 * fixture MCP servers (bun child processes, NDJSON over stdio — zero live API
 * calls):
 *  - c9-full: advertises tools + resources + prompts — discovery parsing
 *    (invalid entries skipped, defensive copies), readResource text join + blob
 *    placeholder + malformed/unknown errors, getPrompt block rendering + role
 *    defaults + argument echo, the mcp_resource tool (list rows, unique/
 *    ambiguous/not-found reads, execute never throws), prompt command naming
 *    (sanitization + collision suffixes, bound invoke), and the pure
 *    argument-parser/renderer helpers.
 *  - c9-degraded: ADVERTISES resources + prompts but resources/list answers a
 *    JSON-RPC error and prompts/list answers a malformed result — advertised-
 *    but-broken capabilities degrade to empty lists, tools stay intact, and
 *    the resource tool is absent (fail-closed by absence).
 *  - c9-toolsonly: advertises ONLY tools and is silent on resources/list +
 *    prompts/list — capability negotiation must mean unadvertised surfaces are
 *    never probed (start() stays fast; an ungated probe would hang to timeout).
 *
 * Every client is stopped in a finally block so no fixture child lingers.
 */

import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServerClient } from "../src/mcp/client";
import type { McpServerSpec, McpPromptArgument } from "../src/mcp/client";
import { createMcpResourceTool, MCP_RESOURCE_TOOL_NAME } from "../src/mcp/resourceTool";
import { buildPromptCommands, parsePromptArgs, renderPromptText } from "../src/mcp/prompts";

const dir = mkdtempSync(join(tmpdir(), "shepherd-c9-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/**
 * Full-capability fixture: one tool, three valid resources (+ three invalid
 * entries the client must skip), six valid prompts (+ one invalid), and
 * deterministic handlers for resources/read (text join, blob, malformed,
 * unknown) and prompts/get (argument echo, role default, mixed block types,
 * unknown).
 */
const FULL_SOURCE = `
import * as readline from "node:readline";

const tools = [
  {
    name: "greet",
    description: "Greet someone",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  },
];

const resources = [
  { uri: "file:README.md", name: "readme", title: "Readme", description: "Project readme", mimeType: "text/markdown" },
  { uri: "blob:chart.png", name: "chart", description: "Chart image", mimeType: "image/png" },
  { uri: "file:weird", name: "weird" },
  { name: "noname" },
  { uri: "", name: "empty-uri" },
  { uri: "file:bad-name", name: 42 },
];

const prompts = [
  { name: "summarize", description: "Summarize a topic", arguments: [{ name: "topic", description: "What to summarize", required: true }] },
  { name: "review", arguments: [{ name: "path", required: false }] },
  { name: "mixed" },
  { name: "code.review" },
  { name: "a.b" },
  { name: "a_b" },
  { description: "no name here" },
];

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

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
        capabilities: { tools: {}, resources: {}, prompts: {} },
        serverInfo: { name: "c9-full", version: "0.1.0" },
      },
    });
  } else if (method === "notifications/initialized") {
    // notification — no response
  } else if (method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: tools } });
  } else if (method === "resources/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { resources: resources } });
  } else if (method === "prompts/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { prompts: prompts } });
  } else if (method === "resources/read") {
    handleResourceRead(msg.id, msg.params || {});
  } else if (method === "prompts/get") {
    handlePromptGet(msg.id, msg.params || {});
  } else if (method === "tools/call") {
    handleCall(msg.id, msg.params || {});
  }
});

function handleResourceRead(id, params) {
  const uri = params.uri;
  if (uri === "file:README.md") {
    send({ jsonrpc: "2.0", id: id, result: { contents: [{ type: "text", text: "README line 1" }, { type: "text", text: "README line 2" }] } });
  } else if (uri === "blob:chart.png") {
    send({ jsonrpc: "2.0", id: id, result: { contents: [{ type: "blob", mimeType: "image/png", blob: "UE5HRURBVEE=" }] } });
  } else if (uri === "file:weird") {
    // Malformed result — the client must return ok:false, never throw.
    send({ jsonrpc: "2.0", id: id, result: { contents: "not an array" } });
  } else {
    send({ jsonrpc: "2.0", id: id, error: { code: -32602, message: "unknown resource: " + String(uri) } });
  }
}

function handlePromptGet(id, params) {
  const name = params.name;
  const args = params.arguments || {};
  if (name === "summarize") {
    const topic = args.topic || "";
    send({ jsonrpc: "2.0", id: id, result: { messages: [{ role: "user", content: [{ type: "text", text: "Summarize the topic: " + topic }] }] } });
  } else if (name === "review") {
    const path = args.path || ".";
    send({ jsonrpc: "2.0", id: id, result: { messages: [
      { role: "user", content: [{ type: "text", text: "Review path: " + path }] },
      { content: [{ type: "text", text: "Context: be thorough" }] },
    ] } });
  } else if (name === "mixed") {
    send({ jsonrpc: "2.0", id: id, result: { messages: [{ role: "user", content: [
      { type: "text", text: "first" },
      { type: "image", mimeType: "image/png" },
      { type: "resource", resource: { uri: "file:README.md", text: "embedded readme" } },
      { type: "blob", data: "x" },
    ] }] } });
  } else {
    send({ jsonrpc: "2.0", id: id, error: { code: -32602, message: "unknown prompt: " + String(name) } });
  }
}

function handleCall(id, params) {
  if (params.name === "greet") {
    const who = (params.arguments && params.arguments.name) || "world";
    send({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: "hello " + who }] } });
  } else {
    send({ jsonrpc: "2.0", id: id, error: { code: -32602, message: "unknown tool" } });
  }
}
`;

/**
 * Degraded fixture: ADVERTISES resources + prompts capabilities, but
 * resources/list answers a JSON-RPC error and prompts/list answers a
 * malformed result — both advertised-but-broken capabilities must degrade to
 * empty lists without killing start().
 */
const DEGRADED_SOURCE = `
import * as readline from "node:readline";

const tools = [
  {
    name: "greet",
    description: "Greet someone",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  },
];

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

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
        capabilities: { tools: {}, resources: {}, prompts: {} },
        serverInfo: { name: "c9-degraded", version: "0.1.0" },
      },
    });
  } else if (method === "notifications/initialized") {
    // notification — no response
  } else if (method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: tools } });
  } else if (method === "resources/list") {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found: resources/list" } });
  } else if (method === "prompts/list") {
    // Malformed result — same degradation as an error response.
    send({ jsonrpc: "2.0", id: msg.id, result: { prompts: "not an array" } });
  } else if (method === "tools/call") {
    const params = msg.params || {};
    const who = (params.arguments && params.arguments.name) || "world";
    send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "hello " + who }] } });
  }
});
`;

/**
 * Tools-only fixture: advertises ONLY the tools capability and stays silent on
 * resources/list and prompts/list (no branches — exactly how the legacy
 * tests/mcp.test.ts fixture behaves). Capability negotiation must mean the
 * client never probes unadvertised surfaces, so start() completes fast; if
 * gating ever regresses, discovery would hang on this server's silence and
 * this test would fail by timeout.
 */
const TOOLSONLY_SOURCE = `
import * as readline from "node:readline";

const tools = [
  {
    name: "greet",
    description: "Greet someone",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  },
];

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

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
        serverInfo: { name: "c9-toolsonly", version: "0.1.0" },
      },
    });
  } else if (method === "notifications/initialized") {
    // notification — no response
  } else if (method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: tools } });
  } else if (method === "tools/call") {
    const params = msg.params || {};
    const who = (params.arguments && params.arguments.name) || "world";
    send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "hello " + who }] } });
  }
  // resources/list + prompts/list intentionally unanswered — the client must
  // not probe unadvertised capabilities, so this silence never blocks start().
});
`;

const fullPath = join(dir, "c9-full.mjs");
const degradedPath = join(dir, "c9-degraded.mjs");
const toolsonlyPath = join(dir, "c9-toolsonly.mjs");
writeFileSync(fullPath, FULL_SOURCE);
writeFileSync(degradedPath, DEGRADED_SOURCE);
writeFileSync(toolsonlyPath, TOOLSONLY_SOURCE);

function fullSpec(overrides: Partial<McpServerSpec> = {}): McpServerSpec {
  return { command: process.execPath, args: [fullPath], ...overrides };
}

function degradedSpec(): McpServerSpec {
  return { command: process.execPath, args: [degradedPath] };
}

function toolsonlySpec(): McpServerSpec {
  return { command: process.execPath, args: [toolsonlyPath] };
}

// ── R1: optional-capability discovery ───────────────────────────────────

test("start() discovers resources and prompts; invalid entries skipped; accessors are defensive copies", async () => {
  const c = new McpServerClient("fixture", fullSpec());
  await c.start();
  try {
    const rs = c.mcpResources();
    expect(rs.map((r) => r.uri)).toEqual(["file:README.md", "blob:chart.png", "file:weird"]);
    expect(rs.length).toBe(3); // the uri-less, empty-uri, and non-string-name entries are skipped
    const readme = rs.find((r) => r.uri === "file:README.md");
    expect(readme?.title).toBe("Readme");
    expect(readme?.description).toBe("Project readme");
    expect(readme?.mimeType).toBe("text/markdown");
    const chart = rs.find((r) => r.uri === "blob:chart.png");
    expect(chart?.description).toBe("Chart image");
    expect(chart?.title).toBeUndefined();
    const weird = rs.find((r) => r.uri === "file:weird");
    expect(weird?.description).toBeUndefined();
    // Defensive copy — mutating the returned array never affects the client.
    rs.push({ uri: "file:fake", name: "fake" });
    expect(c.mcpResources().length).toBe(3);

    const ps = c.mcpPrompts();
    expect(ps.map((p) => p.name)).toEqual(["summarize", "review", "mixed", "code.review", "a.b", "a_b"]);
    expect(ps.length).toBe(6); // the name-less entry is skipped
    const summarize = ps.find((p) => p.name === "summarize");
    expect(summarize?.description).toBe("Summarize a topic");
    expect(summarize?.arguments).toEqual([{ name: "topic", description: "What to summarize", required: true }]);
    const review = ps.find((p) => p.name === "review");
    expect(review?.arguments).toEqual([{ name: "path", required: false }]);
    const mixed = ps.find((p) => p.name === "mixed");
    expect(mixed?.arguments).toBeUndefined();
    ps.push({ name: "fake" });
    expect(c.mcpPrompts().length).toBe(6);

    // The tool surface is unaffected by the optional capabilities.
    const greet = c.toolExecutors().find((t) => t.name === "mcp_fixture_greet");
    expect(greet).toBeDefined();
  } finally {
    await c.stop();
  }
});

test("degraded server: discovery failures degrade to empty lists; tools unaffected", async () => {
  const c = new McpServerClient("degraded", degradedSpec());
  await c.start(); // must NOT throw despite resources/list erroring + prompts/list malformed
  try {
    expect(c.mcpResources()).toEqual([]);
    expect(c.mcpPrompts()).toEqual([]);
    const greet = c.toolExecutors().find((t) => t.name === "mcp_degraded_greet");
    expect(greet).toBeDefined();
    const res = await greet?.execute({ name: "world" });
    expect(res?.content).toBe("hello world");
  } finally {
    await c.stop();
  }
});

test("tools-only server (no advertised capabilities): never probed, start() fast, lists empty", async () => {
  const c = new McpServerClient("toolsonly", toolsonlySpec());
  // Capability negotiation: the client must NOT send resources/list or
  // prompts/list to a server that never advertised them — this fixture is
  // silent on both, so an ungated probe would hang start() until timeout.
  await c.start();
  try {
    expect(c.mcpResources()).toEqual([]);
    expect(c.mcpPrompts()).toEqual([]);
    const greet = c.toolExecutors().find((t) => t.name === "mcp_toolsonly_greet");
    expect(greet).toBeDefined();
    const res = await greet?.execute({ name: "world" });
    expect(res?.content).toBe("hello world");
  } finally {
    await c.stop();
  }
});

// ── R2: readResource / getPrompt never throw ────────────────────────────

test("readResource joins text contents; blob renders as an honest placeholder", async () => {
  const c = new McpServerClient("fixture", fullSpec());
  await c.start();
  try {
    const text = await c.readResource("file:README.md");
    expect(text.ok).toBe(true);
    if (text.ok) expect(text.text).toBe("README line 1\nREADME line 2");

    const blob = await c.readResource("blob:chart.png");
    expect(blob.ok).toBe(true);
    const decodedBytes = Buffer.from("UE5HRURBVEE=", "base64").length;
    if (blob.ok) expect(blob.text).toBe(`[blob: image/png, ${String(decodedBytes)} bytes decoded]`);
  } finally {
    await c.stop();
  }
});

test("readResource surfaces unknown uri and malformed results as ok:false (never throws)", async () => {
  const c = new McpServerClient("fixture", fullSpec());
  await c.start();
  try {
    const unknown = await c.readResource("file:nope");
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error).toContain("unknown resource");

    const malformed = await c.readResource("file:weird");
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) expect(malformed.error).toContain("malformed resources/read result");
  } finally {
    await c.stop();
  }
});

test("getPrompt renders blocks honestly, defaults missing roles, and echoes arguments", async () => {
  const c = new McpServerClient("fixture", fullSpec());
  await c.start();
  try {
    const summarized = await c.getPrompt("summarize", { topic: "compaction" });
    expect(summarized.ok).toBe(true);
    if (summarized.ok) {
      expect(summarized.messages).toEqual([{ role: "user", text: "Summarize the topic: compaction" }]);
    }

    const review = await c.getPrompt("review", { path: "src/chat/tui.tsx" });
    expect(review.ok).toBe(true);
    if (review.ok) {
      expect(review.messages.length).toBe(2);
      expect(review.messages[0]?.role).toBe("user");
      expect(review.messages[0]?.text).toBe("Review path: src/chat/tui.tsx");
      // A message with no role field defaults to "user".
      expect(review.messages[1]?.role).toBe("user");
      expect(review.messages[1]?.text).toBe("Context: be thorough");
    }

    // Mixed block types render through the SAME honest renderer as tool
    // results — image named, resource text kept, unknown type named.
    const mixed = await c.getPrompt("mixed");
    expect(mixed.ok).toBe(true);
    if (mixed.ok) {
      expect(mixed.messages[0]?.text).toBe("first\n[image: image/png]\nembedded readme\n[unsupported content: blob]");
    }
  } finally {
    await c.stop();
  }
});

test("getPrompt surfaces an unknown prompt as ok:false", async () => {
  const c = new McpServerClient("fixture", fullSpec());
  await c.start();
  try {
    const missing = await c.getPrompt("nope");
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toContain("unknown prompt");
  } finally {
    await c.stop();
  }
});

test("dead server: readResource/getPrompt return ok:false instead of throwing or hanging", async () => {
  const c = new McpServerClient("fixture", fullSpec());
  await c.start();
  await c.stop();
  const r = await c.readResource("file:README.md");
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.error).toContain("stopped");
  const p = await c.getPrompt("summarize");
  expect(p.ok).toBe(false);
  if (!p.ok) expect(p.error).toContain("stopped");
});

// ── R3: mcp_resource tool ───────────────────────────────────────────────

test("createMcpResourceTool is undefined when no server exposes resources (fail-closed by absence)", async () => {
  const degraded = new McpServerClient("degraded", degradedSpec());
  await degraded.start();
  try {
    expect(createMcpResourceTool([])).toBeUndefined();
    expect(createMcpResourceTool([degraded])).toBeUndefined();
  } finally {
    await degraded.stop();
  }
});

test("mcp_resource tool carries the strict fail-closed schema shape", async () => {
  const full = new McpServerClient("fixture", fullSpec());
  await full.start();
  try {
    const tool = createMcpResourceTool([full]);
    expect(tool).toBeDefined();
    expect(tool?.name).toBe(MCP_RESOURCE_TOOL_NAME);
    expect(tool?.definition.strict).toBe(true);
    const schema = tool?.definition.input_schema as Record<string, unknown>;
    expect(schema["type"]).toBe("object");
    expect(schema["additionalProperties"]).toBe(false);
    expect(schema["required"]).toEqual(["action", "server", "uri"]);
    const props = schema["properties"] as Record<string, Record<string, unknown>>;
    expect(props["server"]?.["type"]).toEqual(["string", "null"]);
    expect(props["uri"]?.["type"]).toEqual(["string", "null"]);
  } finally {
    await full.stop();
  }
});

test("list action enumerates resources as server · uri · name — description rows", async () => {
  const full = new McpServerClient("fixture", fullSpec());
  await full.start();
  try {
    const tool = createMcpResourceTool([full]);
    const res = await tool?.execute({ action: "list", server: null, uri: null });
    expect(res?.isError).toBeUndefined();
    expect(res?.content).toBe(
      [
        "fixture · file:README.md · readme — Project readme",
        "fixture · blob:chart.png · chart — Chart image",
        "fixture · file:weird · weird",
      ].join("\n"),
    );
  } finally {
    await full.stop();
  }
});

test("read action: unique uri renders; blob placeholder; missing uri / not-found / bad action are is_error", async () => {
  const full = new McpServerClient("fixture", fullSpec());
  await full.start();
  try {
    const tool = createMcpResourceTool([full]);
    expect(tool).toBeDefined();

    const read = await tool?.execute({ action: "read", server: null, uri: "file:README.md" });
    expect(read?.content).toBe("README line 1\nREADME line 2");
    expect(read?.isError).toBeUndefined();

    const blob = await tool?.execute({ action: "read", server: null, uri: "blob:chart.png" });
    expect(blob?.content).toContain("[blob: image/png,");
    expect(blob?.isError).toBeUndefined();

    const missingUri = await tool?.execute({ action: "read", server: null, uri: null });
    expect(missingUri?.isError).toBe(true);
    expect(missingUri?.content).toContain("uri is required");

    const notFound = await tool?.execute({ action: "read", server: null, uri: "file:nope" });
    expect(notFound?.isError).toBe(true);
    expect(notFound?.content).toContain("no resource 'file:nope'");

    const badAction = await tool?.execute({ action: "delete", server: null, uri: null });
    expect(badAction?.isError).toBe(true);
    expect(badAction?.content).toContain("unknown action");

    // execute NEVER throws — garbage input is an is_error result, not a crash.
    const garbage = await tool?.execute(null);
    expect(garbage?.isError).toBe(true);
  } finally {
    await full.stop();
  }
});

test("ambiguous uri across servers is refused without disambiguation; server routes", async () => {
  const alpha = new McpServerClient("alpha", fullSpec());
  const beta = new McpServerClient("beta", fullSpec());
  await alpha.start();
  await beta.start();
  try {
    const tool = createMcpResourceTool([alpha, beta]);
    expect(tool).toBeDefined();

    const ambiguous = await tool?.execute({ action: "read", server: null, uri: "file:README.md" });
    expect(ambiguous?.isError).toBe(true);
    expect(ambiguous?.content).toContain("exists on multiple servers (alpha, beta)");

    const routed = await tool?.execute({ action: "read", server: "beta", uri: "file:README.md" });
    expect(routed?.content).toBe("README line 1\nREADME line 2");
    expect(routed?.isError).toBeUndefined();

    const wrongServer = await tool?.execute({ action: "read", server: "gamma", uri: "file:README.md" });
    expect(wrongServer?.isError).toBe(true);
    expect(wrongServer?.content).toContain("no resource 'file:README.md' on server 'gamma'");

    const serverMissingUri = await tool?.execute({ action: "read", server: "alpha", uri: "file:nope" });
    expect(serverMissingUri?.isError).toBe(true);
    expect(serverMissingUri?.content).toContain("on server 'alpha'");
  } finally {
    await alpha.stop();
    await beta.stop();
  }
});

// ── R4/R7: prompt commands + pure helpers ───────────────────────────────

test("buildPromptCommands maps prompts to sanitized slash commands with a bound invoke", async () => {
  const full = new McpServerClient("fixture", fullSpec());
  await full.start();
  try {
    const cmds = buildPromptCommands([full]);
    expect(cmds.length).toBe(6);
    expect(new Set(cmds.map((c) => c.command)).size).toBe(6); // every command unique
    const byCommand = new Map(cmds.map((c) => [c.command, c]));

    const summarize = byCommand.get("/mcp_fixture_summarize");
    expect(summarize?.server).toBe("fixture");
    expect(summarize?.prompt).toBe("summarize");
    expect(summarize?.description).toBe("Summarize a topic");
    expect(summarize?.arguments).toEqual([{ name: "topic", description: "What to summarize", required: true }]);

    // Sanitization: "code.review" → code_review (dots are not command-safe).
    expect(byCommand.get("/mcp_fixture_code_review")?.prompt).toBe("code.review");

    // Collision suffix: "a.b" and "a_b" sanitize identically within one server.
    expect(byCommand.get("/mcp_fixture_a_b")?.prompt).toBe("a.b");
    expect(byCommand.get("/mcp_fixture_a_b_2")?.prompt).toBe("a_b");

    // invoke is bound to the client — renders through prompts/get.
    const rendered = await summarize?.invoke({ topic: "checkpoints" });
    expect(rendered?.ok).toBe(true);
    if (rendered?.ok) expect(rendered.messages[0]?.text).toBe("Summarize the topic: checkpoints");
  } finally {
    await full.stop();
  }
});

test("prompt command invoke on a dead server returns ok:false (never throws)", async () => {
  const c = new McpServerClient("fixture", fullSpec());
  await c.start();
  const cmds = buildPromptCommands([c]);
  await c.stop();
  const first = cmds[0];
  expect(first).toBeDefined();
  const rendered = await first?.invoke({});
  expect(rendered?.ok).toBe(false);
  if (rendered !== undefined && !rendered.ok) expect(rendered.error).toContain("stopped");
});

test("cross-server command collision gets the suffix", async () => {
  const a = new McpServerClient("a.b", fullSpec());
  const b = new McpServerClient("a_b", fullSpec());
  await a.start();
  await b.start();
  try {
    const cmds = buildPromptCommands([a, b]);
    const names = cmds.map((c) => c.command);
    expect(new Set(names).size).toBe(names.length); // all unique across both servers
    expect(names).toContain("/mcp_a_b_summarize");
    expect(names).toContain("/mcp_a_b_summarize_2");
  } finally {
    await a.stop();
    await b.stop();
  }
});

test("parsePromptArgs is pure and fail-closed", () => {
  const declared: McpPromptArgument[] = [
    { name: "topic", description: "What", required: true },
    { name: "path" },
  ];

  const ok = parsePromptArgs(["topic=compaction", "path=src/x.ts"], declared);
  expect(ok.ok).toBe(true);
  if (ok.ok) expect(ok.args).toEqual({ topic: "compaction", path: "src/x.ts" });

  // A value may contain "=" — only the FIRST separates name from value.
  const eq = parsePromptArgs(["topic=a=b"], declared);
  expect(eq.ok).toBe(true);
  if (eq.ok) expect(eq.args["topic"]).toBe("a=b");

  // Missing required argument.
  const missing = parsePromptArgs(["path=x"], declared);
  expect(missing.ok).toBe(false);
  if (!missing.ok) expect(missing.error).toContain("missing required argument 'topic'");

  // Unknown name lists the declared names.
  const unknown = parsePromptArgs(["topic=x", "other=y"], declared);
  expect(unknown.ok).toBe(false);
  if (!unknown.ok) expect(unknown.error).toBe("unknown argument 'other' — declared: topic, path");

  // Token without "=" (or with an empty name).
  const noEq = parsePromptArgs(["topic"], declared);
  expect(noEq.ok).toBe(false);
  if (!noEq.ok) expect(noEq.error).toContain("is not name=value");
  const emptyName = parsePromptArgs(["=v"], declared);
  expect(emptyName.ok).toBe(false);

  // A prompt declaring no arguments, given tokens.
  const noArgs = parsePromptArgs(["x=1"], []);
  expect(noArgs.ok).toBe(false);
  if (!noArgs.ok) expect(noArgs.error).toBe("prompt takes no arguments — got 'x=1'");

  // Optional argument may be omitted; empty tokens parse to {}.
  const empty = parsePromptArgs([], [{ name: "path" }]);
  expect(empty.ok).toBe(true);
  if (empty.ok) expect(empty.args).toEqual({});
});

test("renderPromptText joins message text with blank lines, roles unlabelled", () => {
  expect(renderPromptText([{ role: "user", text: "a" }, { role: "assistant", text: "b" }])).toBe("a\n\nb");
  expect(renderPromptText([{ role: "user", text: "only" }])).toBe("only");
  expect(renderPromptText([])).toBe("");
});