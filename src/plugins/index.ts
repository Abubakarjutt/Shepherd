/**
 * D4: config-declared in-process plugin modules contributing agent tools.
 *
 * A plugin is a local TypeScript/JavaScript module named in `.shepherd.yaml`
 * (`plugins:`) whose default export is a descriptor `{ tools: [...] }`. Each
 * tool is validated strictly (Anthropic tool-name pattern, eager input
 * validation, defensive execute wrapping) and wrapped as a ToolExecutor that
 * rides the same extraTools channel as MCP/LSP tools. Loading is fail-soft: a
 * missing, broken, or invalid plugin becomes an honest note and is skipped —
 * never fatal (the MCP startMcpServers precedent). Config-declared plugins are
 * user-trusted (the mcpServers/lspServers model) and run in-process with the
 * harness's full privileges — there is no in-process sandbox.
 */
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type Anthropic from "@anthropic-ai/sdk";
import { validateToolInput } from "../tools";
import type { ToolExecutor, ToolResult } from "../tools";
import type { ShepherdConfig } from "../types";

/** One tool a plugin contributes. */
export interface PluginTool {
  /** Tool name — must match [a-zA-Z0-9_-]{1,64} (the Anthropic constraint). */
  name: string;
  /** One-line description of what the tool does. */
  description: string;
  /** JSON Schema for the tool input; defaults to `{ type: "object" }`. */
  inputSchema?: unknown;
  /** Runs the tool. Sync or async; a throw becomes an is_error result. */
  execute: (input: unknown) => Promise<ToolResult> | ToolResult;
}

/** A plugin module's default export — closed keys (only `tools`). */
export interface PluginDescriptor {
  tools: PluginTool[];
}

/** Closed key sets — the strict-config philosophy applied to plugin code. */
const PLUGIN_DESCRIPTOR_KEYS = new Set(["tools"]);
const PLUGIN_TOOL_KEYS = new Set(["name", "description", "inputSchema", "execute"]);
/** Anthropic tool-name constraint: [a-zA-Z0-9_-], 1–64 chars (no /g — stateless). */
const TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
/** Session tools a plugin must not replace: plan mode trusts these by name. */
const RESERVED_NAMES = new Set(["web_fetch", "todo", "question", "exit_plan_mode", "task", "jobs", "use_skill"]);

/** The input_schema type BetaTool requires — the plugin schema is cast to it. */
type ToolInputSchema = Anthropic.Beta.BetaTool["input_schema"];

/**
 * Load every configured plugin (config order). Fail-soft: each plugin is
 * imported, validated, and wrapped independently; any failure (missing module,
 * import error, invalid descriptor/tool) becomes an honest note and the plugin
 * is skipped — loadPlugins never throws. Disabled entries are noted and skipped.
 */
export async function loadPlugins(
  config: ShepherdConfig,
  cwd: string,
): Promise<{ extraTools: ToolExecutor[]; notes: string[] }> {
  const extraTools: ToolExecutor[] = [];
  const notes: string[] = [];
  for (const [name, spec] of Object.entries(config.plugins ?? {})) {
    if (spec.enabled === false) {
      notes.push(`plugin: '${name}' is disabled in config`);
      continue;
    }
    try {
      const abs = path.resolve(cwd, spec.path);
      const mod: unknown = await import(pathToFileURL(abs).href);
      const tools = validateDescriptor(getDefaultExport(mod), name);
      const wrapped = tools.map((tool) => wrapPluginTool(name, tool));
      extraTools.push(...wrapped);
      notes.push(`plugin: '${name}' loaded (${wrapped.length} tools)`);
    } catch (err) {
      notes.push(
        `plugin: '${name}' failed to load — continuing without it (${errorMessage(err)})`,
      );
    }
  }
  return { extraTools, notes };
}

function getDefaultExport(mod: unknown): unknown {
  if (typeof mod === "object" && mod !== null && "default" in mod) {
    return (mod as { default: unknown }).default;
  }
  return undefined;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Validate the descriptor (closed keys) and every tool; throws on any failure. */
function validateDescriptor(descriptor: unknown, pluginName: string): PluginTool[] {
  if (typeof descriptor !== "object" || descriptor === null || Array.isArray(descriptor)) {
    throw new Error(`plugin '${pluginName}': default export must be a descriptor object { tools: [...] }`);
  }
  const rec = descriptor as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!PLUGIN_DESCRIPTOR_KEYS.has(key)) {
      throw new Error(`plugin '${pluginName}': unknown descriptor key "${key}"`);
    }
  }
  const rawTools = rec["tools"];
  if (!Array.isArray(rawTools)) {
    throw new Error(`plugin '${pluginName}': "tools" is required and must be an array`);
  }
  return rawTools.map((tool, index) => validateTool(tool, pluginName, index));
}

/** Validate one tool entry (closed keys, Anthropic name pattern); throws on failure. */
function validateTool(tool: unknown, pluginName: string, index: number): PluginTool {
  if (typeof tool !== "object" || tool === null || Array.isArray(tool)) {
    throw new Error(`plugin '${pluginName}': tools[${index}] must be an object`);
  }
  const rec = tool as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!PLUGIN_TOOL_KEYS.has(key)) {
      throw new Error(`plugin '${pluginName}': tools[${index}] has unknown key "${key}"`);
    }
  }
  const name = rec["name"];
  if (typeof name !== "string") {
    throw new Error(`plugin '${pluginName}': tools[${index}].name must be a string`);
  }
  if (!TOOL_NAME_PATTERN.test(name)) {
    throw new Error(
      `plugin '${pluginName}': tools[${index}].name must match [a-zA-Z0-9_-]{1,64}`,
    );
  }
  if (RESERVED_NAMES.has(name)) {
    throw new Error(`plugin '${pluginName}': tools[${index}].name '${name}' is a built-in tool name`);
  }
  const description = rec["description"];
  if (typeof description !== "string") {
    throw new Error(`plugin '${pluginName}': tools[${index}].description must be a string`);
  }
  if (description.trim() === "") {
    throw new Error(`plugin '${pluginName}': tools[${index}].description must be non-empty`);
  }
  const execute = rec["execute"];
  if (typeof execute !== "function") {
    throw new Error(`plugin '${pluginName}': tools[${index}].execute must be a function`);
  }
  const inputSchema = rec["inputSchema"];
  if (
    inputSchema !== undefined &&
    (typeof inputSchema !== "object" || inputSchema === null || Array.isArray(inputSchema))
  ) {
    throw new Error(`plugin '${pluginName}': tools[${index}].inputSchema must be an object`);
  }
  return {
    name,
    description,
    ...(inputSchema !== undefined ? { inputSchema } : {}),
    execute: execute as (input: unknown) => Promise<ToolResult> | ToolResult,
  };
}

/** Wrap a validated PluginTool as a ToolExecutor: eager input validation, then
 *  a defensive execute (a throw becomes an attributed is_error result). */
function wrapPluginTool(pluginName: string, tool: PluginTool): ToolExecutor {
  const schema = (tool.inputSchema ?? { type: "object" }) as ToolInputSchema;
  return {
    name: tool.name,
    definition: {
      name: tool.name,
      description: tool.description,
      input_schema: schema,
    },
    execute: async (input: unknown): Promise<ToolResult> => {
      const validationError = validateToolInput(schema, input);
      if (validationError !== null) {
        return { content: validationError, isError: true };
      }
      try {
        return await tool.execute(input);
      } catch (err) {
        return {
          content: `plugin tool "${tool.name}" (plugin "${pluginName}") failed: ${errorMessage(err)}`,
          isError: true,
        };
      }
    },
  };
}