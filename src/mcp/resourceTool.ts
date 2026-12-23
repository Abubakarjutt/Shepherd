/**
 * C9: the `mcp_resource` tool — one honest surface for every connected MCP
 * server's resources (content items addressed by URI).
 *
 * Fail-closed by absence: when no connected server exposes resources,
 * createMcpResourceTool returns undefined and the tool is NOT registered —
 * the model never sees a tool that can only fail (same precedent as the C4
 * jobs/run_in_background surfaces). When at least one server does, the tool
 * offers two actions:
 *  - list  → every resource across clients, as `server · uri · name — desc` rows
 *  - read  → one resource by uri (optional server disambiguator); text
 *            contents render as-is, blob contents as honest placeholders
 *            (the client never decodes binary — see client.readResource).
 *
 * execute() NEVER throws (the tool contract): every failure is an is_error
 * ToolResult fed back to the model so it can self-correct.
 */

import type Anthropic from "@anthropic-ai/sdk";
import type { ToolExecutor, ToolResult } from "../tools";
import type { McpServerClient } from "./client";

export const MCP_RESOURCE_TOOL_NAME = "mcp_resource";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Build the mcp_resource tool over the connected clients, or undefined when
 * no client exposes resources (absent = fail-closed).
 */
export function createMcpResourceTool(clients: McpServerClient[]): ToolExecutor | undefined {
  const withResources = clients.filter((c) => c.mcpResources().length > 0);
  if (withResources.length === 0) return undefined;
  return {
    name: MCP_RESOURCE_TOOL_NAME,
    definition: {
      name: MCP_RESOURCE_TOOL_NAME,
      description:
        "List or read MCP server resources (content items addressed by URI). action 'list' enumerates every resource; action 'read' fetches one by uri — pass server to disambiguate when the same uri exists on multiple servers. Binary resources come back as honest placeholders (mime + byte count), never decoded text.",
      strict: true,
      input_schema: {
        type: "object",
        properties: {
          action: { type: "string", description: "'list' to enumerate resources, 'read' to fetch one by uri" },
          server: { type: ["string", "null"], description: "Server name — disambiguates duplicate uris, or null" },
          uri: { type: ["string", "null"], description: "Resource uri (required for action 'read'), or null" },
        },
        required: ["action", "server", "uri"],
        additionalProperties: false,
      },
    },
    async execute(input: unknown): Promise<ToolResult> {
      try {
        const args = isPlainObject(input) ? input : {};
        const action = args["action"];
        if (action !== "list" && action !== "read") {
          return { content: `mcp_resource: unknown action '${String(action)}' — expected 'list' or 'read'`, isError: true };
        }
        if (action === "list") return listResources(withResources);
        return readOne(withResources, args["server"], args["uri"]);
      } catch (err) {
        // The tool contract: execute never throws — a defensive net only.
        return { content: `mcp_resource failed: ${err instanceof Error ? err.message : String(err)}`, isError: true };
      }
    },
  };
}

/** Every resource across clients as `server · uri · name — description` rows. */
function listResources(clients: McpServerClient[]): ToolResult {
  const rows: string[] = [];
  for (const client of clients) {
    for (const r of client.mcpResources()) {
      const tail = r.description !== undefined ? ` — ${r.description}` : "";
      rows.push(`${client.serverName} · ${r.uri} · ${r.name}${tail}`);
    }
  }
  if (rows.length === 0) return { content: "no MCP server exposes resources" };
  return { content: rows.join("\n") };
}

/** Read one resource: unique match renders, ambiguity/not-found are honest errors. */
async function readOne(clients: McpServerClient[], server: unknown, uri: unknown): Promise<ToolResult> {
  if (typeof uri !== "string" || uri === "") {
    return { content: "mcp_resource: uri is required for action 'read' — use action 'list' to see resources", isError: true };
  }
  if (typeof server === "string" && server !== "") {
    const client = clients.find((c) => c.serverName === server && c.mcpResources().some((r) => r.uri === uri));
    if (client === undefined) {
      return { content: `mcp_resource: no resource '${uri}' on server '${server}' — use action 'list' to see resources`, isError: true };
    }
    const result = await client.readResource(uri);
    if (!result.ok) return { content: result.error, isError: true };
    return { content: result.text };
  }
  // No disambiguator: the uri must be unique across clients, or we refuse to guess.
  const matches = clients.filter((c) => c.mcpResources().some((r) => r.uri === uri));
  if (matches.length === 0) {
    return { content: `mcp_resource: no resource '${uri}' — use action 'list' to see resources`, isError: true };
  }
  if (matches.length > 1) {
    const names = matches.map((c) => c.serverName).join(", ");
    return { content: `mcp_resource: uri '${uri}' exists on multiple servers (${names}) — pass server to disambiguate`, isError: true };
  }
  const client = matches[0];
  if (client === undefined) {
    return { content: `mcp_resource: no resource '${uri}' — use action 'list' to see resources`, isError: true };
  }
  const result = await client.readResource(uri);
  if (!result.ok) return { content: result.error, isError: true };
  return { content: result.text };
}