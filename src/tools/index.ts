/**
 * Agent tools — the fix agent's hands.
 *
 * strict:true schemas (additionalProperties:false, every field required with
 * nullable unions for optional ones) + eager_input_streaming means the CLIENT
 * owns input validation: validateToolInput runs before any tool executes —
 * the SDK's tolerant parsers can return silently-truncated input instead of
 * raising, so schema validation is mandatory here.
 *
 * Path confinement: model-supplied paths are untrusted. Every file tool
 * resolves against the workspace root and rejects escapes lexically
 * (absolute paths, `..`) AND canonically (symlinks via realpath). Schema
 * validation is not path validation.
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { runCommand } from "../gates/runner";
import type { SandboxConfig } from "../types";

export const MAX_READ_CHARS = 50_000;
export const MAX_WRITE_CHARS = 200_000;
export const MAX_COMMAND_OUTPUT_CHARS = 16_000;
export const MAX_COMMAND_CHARS = 8_000;
export const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;

export interface ToolResult {
  content: string;
  isError?: boolean;
}

export interface ToolExecutor {
  name: string;
  definition: Anthropic.Beta.BetaTool;
  execute(input: unknown): Promise<ToolResult>;
}

// ── Input validation (client owns it — eager_input_streaming) ───────────

interface PropertySchema {
  type?: string | string[];
  description?: string;
}

function propertiesOf(schema: unknown): Record<string, PropertySchema> {
  if (typeof schema !== "object" || schema === null) return {};
  const props = (schema as Record<string, unknown>)["properties"];
  return typeof props === "object" && props !== null ? (props as Record<string, PropertySchema>) : {};
}

function requiredOf(schema: unknown): string[] {
  if (typeof schema !== "object" || schema === null) return [];
  const req = (schema as Record<string, unknown>)["required"];
  return Array.isArray(req) ? req.filter((x): x is string => typeof x === "string") : [];
}

function typeMatches(value: unknown, type: string): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    case "array":
      return Array.isArray(value);
    default:
      return true; // unknown type keyword — don't invent failures
  }
}

/**
 * Validate parsed tool input against a strict tool schema. Returns null when
 * valid, else an error message. The "INVALID_JSON:" prefix marks unparseable /
 * non-object input — the caller feeds that back as
 * `JSON.stringify({ INVALID_JSON: input })` per claude-api guidance.
 */
export function validateToolInput(schema: unknown, input: unknown): string | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return "INVALID_JSON: tool input is not a JSON object";
  }
  const rec = input as Record<string, unknown>;
  const props = propertiesOf(schema);
  const required = requiredOf(schema);

  for (const key of required) {
    if (!(key in rec)) return `missing required field "${key}"`;
  }

  const additionalProperties =
    typeof schema === "object" && schema !== null ? (schema as Record<string, unknown>)["additionalProperties"] : undefined;
  if (additionalProperties === false) {
    for (const key of Object.keys(rec)) {
      if (!(key in props)) return `unknown field "${key}" — the tool schema is strict`;
    }
  }

  for (const [key, prop] of Object.entries(props)) {
    const value = rec[key];
    const types = prop.type === undefined ? [] : Array.isArray(prop.type) ? prop.type : [prop.type];
    const nullable = types.includes("null");
    if (value === null && !nullable) return `field "${key}" must not be null`;
    if (value === null) continue;
    const nonNullTypes = types.filter((t) => t !== "null");
    if (nonNullTypes.length > 0 && !nonNullTypes.some((t) => typeMatches(value, t))) {
      return `field "${key}" expected type ${nonNullTypes.join(" or ")}`;
    }
  }
  return null;
}

// ── Path confinement ────────────────────────────────────────────────────

function isWithin(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * realpath the deepest existing ancestor and re-append the missing suffix —
 * works for write targets that don't exist yet, and catches symlink escapes
 * (a symlinked directory pointing outside the workspace).
 */
function canonicalizeWithin(target: string, realRoot: string): string {
  const suffix: string[] = [];
  let probe = target;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    suffix.unshift(basename(probe));
    probe = parent;
  }
  const realTarget = join(realpathSync(probe), ...suffix);
  if (!isWithin(realRoot, realTarget)) {
    throw new Error(`path escapes the workspace through a symlink: "${target}"`);
  }
  return realTarget;
}

/**
 * Resolve a model-supplied path against the workspace root. Rejects absolute
 * paths and lexical escapes, then canonicalizes (symlinks). Throws on escape —
 * callers turn that into an is_error tool result.
 */
export function resolveWorkspacePath(root: string, rawPath: unknown): string {
  if (typeof rawPath !== "string" || rawPath.trim() === "") {
    throw new Error("path must be a non-empty string");
  }
  if (isAbsolute(rawPath)) {
    throw new Error("absolute paths are not allowed — tool paths are relative to the workspace root");
  }
  const realRoot = realpathSync(root);
  const joined = resolve(realRoot, rawPath);
  if (!isWithin(realRoot, joined)) {
    throw new Error(`path "${rawPath}" escapes the workspace`);
  }
  return canonicalizeWithin(joined, realRoot);
}

function intOrNull(rec: Record<string, unknown>, key: string): number | null {
  const v = rec[key];
  return typeof v === "number" && Number.isInteger(v) ? v : null;
}

// ── Tools ───────────────────────────────────────────────────────────────

function readFileTool(root: string): ToolExecutor {
  return {
    name: "read_file",
    definition: {
      name: "read_file",
      description:
        "Read a UTF-8 text file from the workspace. Output is line-numbered (N|content). Use offset/limit to page through large files.",
      strict: true,
      input_schema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Workspace-relative file path" },
          offset: { type: ["integer", "null"], description: "1-based first line to read, or null for the beginning" },
          limit: { type: ["integer", "null"], description: "Maximum number of lines, or null for all" },
        },
        required: ["path", "offset", "limit"],
        additionalProperties: false,
      },
    },
    async execute(input: unknown) {
      const rec = input as Record<string, unknown>;
      let path: string;
      try {
        path = resolveWorkspacePath(root, rec["path"]);
      } catch (err) {
        return { content: err instanceof Error ? err.message : String(err), isError: true };
      }
      let content: string;
      try {
        content = readFileSync(path, "utf8");
      } catch {
        return { content: `file not found or unreadable: ${String(rec["path"])}`, isError: true };
      }
      const offset = intOrNull(rec, "offset");
      const limit = intOrNull(rec, "limit");
      if (rec["offset"] !== null && rec["offset"] !== undefined && offset === null) {
        return { content: "offset must be an integer or null", isError: true };
      }
      if (rec["limit"] !== null && rec["limit"] !== undefined && limit === null) {
        return { content: "limit must be an integer or null", isError: true };
      }
      if (offset !== null && offset < 1) return { content: "offset must be >= 1", isError: true };
      if (limit !== null && limit < 1) return { content: "limit must be >= 1", isError: true };

      const lines = content.split("\n");
      const start = offset !== null ? offset - 1 : 0;
      if (start >= lines.length) {
        return { content: `offset ${offset} is beyond the end of the file (${lines.length} lines)`, isError: true };
      }
      const end = limit !== null ? Math.min(lines.length, start + limit) : lines.length;
      let text = lines
        .slice(start, end)
        .map((line, i) => `${start + i + 1}|${line}`)
        .join("\n");
      if (text.length > MAX_READ_CHARS) {
        text = `${text.slice(0, MAX_READ_CHARS)}\n[truncated at ${MAX_READ_CHARS} chars — use offset/limit to page]`;
      }
      return { content: content === "" ? "(empty file)" : text };
    },
  };
}

function writeFileTool(root: string): ToolExecutor {
  return {
    name: "write_file",
    definition: {
      name: "write_file",
      description: "Create or overwrite a file in the workspace. Parent directories are created automatically.",
      strict: true,
      input_schema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Workspace-relative file path" },
          content: { type: "string", description: "Full file content" },
        },
        required: ["path", "content"],
        additionalProperties: false,
      },
    },
    async execute(input: unknown) {
      const rec = input as Record<string, unknown>;
      const content = rec["content"];
      if (typeof content !== "string") return { content: "content must be a string", isError: true };
      if (content.length > MAX_WRITE_CHARS) {
        return { content: `content exceeds ${MAX_WRITE_CHARS} chars — write a smaller file`, isError: true };
      }
      let path: string;
      try {
        path = resolveWorkspacePath(root, rec["path"]);
      } catch (err) {
        return { content: err instanceof Error ? err.message : String(err), isError: true };
      }
      try {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content, "utf8");
      } catch (err) {
        return { content: `failed to write: ${err instanceof Error ? err.message : String(err)}`, isError: true };
      }
      return { content: `wrote ${content.length} chars to ${String(rec["path"])}` };
    },
  };
}

function editFileTool(root: string): ToolExecutor {
  return {
    name: "edit_file",
    definition: {
      name: "edit_file",
      description:
        "Replace an exact string in a workspace file. old_string must be unique in the file unless replace_all is true.",
      strict: true,
      input_schema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Workspace-relative file path" },
          old_string: { type: "string", description: "Exact text to replace (must match uniquely)" },
          new_string: { type: "string", description: "Replacement text" },
          replace_all: {
            type: ["boolean", "null"],
            description: "Replace every occurrence, or null/false for unique-occurrence mode",
          },
        },
        required: ["path", "old_string", "new_string", "replace_all"],
        additionalProperties: false,
      },
    },
    async execute(input: unknown) {
      const rec = input as Record<string, unknown>;
      const oldString = rec["old_string"];
      const newString = rec["new_string"];
      if (typeof oldString !== "string" || typeof newString !== "string") {
        return { content: "old_string and new_string must be strings", isError: true };
      }
      if (oldString === newString) {
        return { content: "old_string and new_string are identical — this edit would be a no-op", isError: true };
      }
      let path: string;
      try {
        path = resolveWorkspacePath(root, rec["path"]);
      } catch (err) {
        return { content: err instanceof Error ? err.message : String(err), isError: true };
      }
      let content: string;
      try {
        content = readFileSync(path, "utf8");
      } catch {
        return { content: `file not found or unreadable: ${String(rec["path"])}`, isError: true };
      }
      const occurrences = content.split(oldString).length - 1;
      if (occurrences === 0) {
        return { content: "old_string not found in the file — read it first and copy the exact text", isError: true };
      }
      const replaceAll = rec["replace_all"] === true;
      if (occurrences > 1 && !replaceAll) {
        return {
          content: `old_string occurs ${occurrences} times — provide a longer unique old_string or set replace_all: true`,
          isError: true,
        };
      }
      const updated = replaceAll ? content.split(oldString).join(newString) : content.replace(oldString, newString);
      try {
        writeFileSync(path, updated, "utf8");
      } catch (err) {
        return { content: `failed to write: ${err instanceof Error ? err.message : String(err)}`, isError: true };
      }
      return { content: `edited ${String(rec["path"])} (${replaceAll ? occurrences : 1} occurrence(s) replaced)` };
    },
  };
}

function runCommandTool(root: string, sandbox: SandboxConfig): ToolExecutor {
  return {
    name: "run_command",
    definition: {
      name: "run_command",
      description:
        "Run a shell command in the sandboxed workspace. Non-zero exit codes come back as output (not tool errors) — reading test failures is expected. Policy auto-approves read-only inspection and the repo's own test/typecheck commands.",
      strict: true,
      input_schema: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command to run" },
          timeout_ms: { type: ["integer", "null"], description: "Timeout in ms, or null for the default" },
        },
        required: ["command", "timeout_ms"],
        additionalProperties: false,
      },
    },
    async execute(input: unknown) {
      const rec = input as Record<string, unknown>;
      const command = rec["command"];
      if (typeof command !== "string" || command.trim() === "") {
        return { content: "command must be a non-empty string", isError: true };
      }
      if (command.length > MAX_COMMAND_CHARS) {
        return { content: `command exceeds ${MAX_COMMAND_CHARS} chars`, isError: true };
      }
      const requested = intOrNull(rec, "timeout_ms");
      if (rec["timeout_ms"] !== null && rec["timeout_ms"] !== undefined && requested === null) {
        return { content: "timeout_ms must be an integer or null", isError: true };
      }
      const sandboxTimeout = sandbox.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
      const timeoutMs = Math.min(requested ?? DEFAULT_COMMAND_TIMEOUT_MS, sandboxTimeout);
      const res = await runCommand(command, { sandbox, timeoutMs, cwd: root });
      if (!res.ok) {
        return { content: `command runner failed: ${res.error ?? "unknown error"}`, isError: true };
      }
      if (res.timedOut) {
        return { content: `command timed out after ${timeoutMs}ms`, isError: true };
      }
      let text = `exit code: ${res.exitCode ?? "unknown"}\n${res.output}`;
      if (text.length > MAX_COMMAND_OUTPUT_CHARS) {
        text = `[output truncated]\n${text.slice(-MAX_COMMAND_OUTPUT_CHARS)}`;
      }
      return { content: text };
    },
  };
}

export interface WorkspaceToolsOptions {
  /** Absolute workspace root — every file path resolves against it. */
  root: string;
  sandbox: SandboxConfig;
}

/** The fix agent's toolset: workspace-confined file tools + sandboxed shell. */
export function workspaceTools(options: WorkspaceToolsOptions): ToolExecutor[] {
  const root = resolve(options.root);
  return [readFileTool(root), writeFileTool(root), editFileTool(root), runCommandTool(root, options.sandbox)];
}