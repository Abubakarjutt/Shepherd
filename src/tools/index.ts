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

import { existsSync, mkdirSync, readFileSync, readdirSync, lstatSync, realpathSync, statSync, writeFileSync } from "node:fs";
import type { Dirent, Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { runCommand } from "../gates/runner";
import { boundOutput } from "./output";
import { FileTracker, replaceLoosely } from "./tracker";
import { MAX_JOB_OUTPUT_CHARS, type BackgroundJobRegistry, type JobSnapshot } from "../chat/jobs";
import { indexTools } from "../index/tools";
import { CodeIndex } from "../index/store";
import { groupGrepHits, type GrepHit, type GrepSymbolGroup } from "../index/query";
import type { LspRegistry } from "../lsp/registry";
import type { LspDiagnostic } from "../lsp/client";
import type { SandboxConfig } from "../types";

export const MAX_READ_CHARS = 50_000;
export const MAX_WRITE_CHARS = 200_000;
export const MAX_COMMAND_OUTPUT_CHARS = 16_000;
export const MAX_COMMAND_CHARS = 8_000;
export const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
export const MAX_GLOB_RESULTS = 1000;
export const MAX_GREP_OUTPUT_CHARS = 20_000;
export const DEFAULT_GREP_RESULTS = 100;
/** D2: hard cap on paths per lsp_diagnostics call — bounds wall clock (one
 *  server timeout per file, in parallel) and output size. */
export const MAX_LSP_PATHS_PER_CALL = 20;
/** D2: hard cap on rendered diagnostics per file — output stays readable. */
export const MAX_LSP_DIAGNOSTISTICS_PER_FILE = 100;

export interface ToolResult {
  content: string;
  isError?: boolean;
}

export interface ToolExecutor {
  name: string;
  definition: Anthropic.Beta.BetaTool;
  /** `signal` aborts when the user stops the turn; commands honour it. */
  execute(input: unknown, signal?: AbortSignal): Promise<ToolResult>;
  /** Drop the record of which files have been read. */
  forget?: () => void;
  /** The directory a command tool runs in; the permission rail resolves paths against it. */
  root?: string;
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
    // Absent optional field: the property schema does not apply (JSON Schema
    // semantics). Required fields are checked above, so skipping here is safe.
    if (!(key in rec)) continue;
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

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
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
    // A dangling symlink "does not exist", yet a write would follow it anywhere.
    if (isSymlink(probe)) {
      throw new Error(`path escapes the workspace through a symlink: "${target}"`);
    }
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

// ── Workspace scan (glob/grep) ─────────────────────────────────

/** Directories never scanned by default — dependency/VCS/build noise dominates
 *  results. A pattern that explicitly names one as a literal path segment
 *  unlocks it for that search (see explicitScanTargets). */
const SCAN_SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "coverage", ".shepherd"]);
/** Hard cap on files examined per search — keeps scans bounded on huge trees. */
const MAX_SCAN_FILES = 5_000;
/** Files larger than this are skipped by grep (minified bundles, fixtures…). */
const MAX_SCAN_FILE_BYTES = 1_000_000;
/** Per-line cap in grep content mode — one giant line must not eat the budget. */
const MAX_GREP_LINE_CHARS = 500;
/** Wall-clock deadline for a grep scan — pathological trees stop, honestly noted. */
const GREP_SCAN_DEADLINE_MS = 30_000;

/**
 * The literal path segments of a glob pattern that name a skipped directory —
 * an explicit target unlocks that directory name for the walk (learning
 * finding LF-a1cfec92aa05: ".shepherd/docs/*" must reach .shepherd/docs).
 * Segments carrying glob metacharacters (* ? [ ] {) never count as explicit.
 */
function explicitScanTargets(pattern: string): Set<string> {
  const allowed = new Set<string>();
  for (const seg of pattern.split("/")) {
    if (seg !== "" && !/[*?[\]{}]/.test(seg) && SCAN_SKIP_DIRS.has(seg)) allowed.add(seg);
  }
  return allowed;
}

/**
 * Depth-first file list under `base`. Symlinked entries are skipped entirely
 * (escape + cycle risk — the same rule path confinement enforces), plus the
 * noise directories above — unless `allowed` explicitly targets them. Order
 * is not guaranteed; callers sort.
 */
function walkWorkspaceFiles(base: string, allowed: ReadonlySet<string>): string[] {
  const files: string[] = [];
  const stack: string[] = [base];
  while (stack.length > 0 && files.length < MAX_SCAN_FILES) {
    const dir = stack.pop();
    if (dir === undefined) continue;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue; // unreadable directory — skip rather than fail the whole search
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SCAN_SKIP_DIRS.has(entry.name) || allowed.has(entry.name)) stack.push(full);
      } else if (entry.isFile()) {
        files.push(full);
        if (files.length >= MAX_SCAN_FILES) break;
      }
    }
  }
  return files;
}

/**
 * Read one file for grep: null means skipped — missing, oversized, unreadable,
 * or binary (a NUL byte in the first 8KB, git's rule).
 */
function readScanFile(abs: string): string | null {
  let st: Stats | undefined;
  try {
    st = statSync(abs, { throwIfNoEntry: false });
  } catch {
    return null;
  }
  if (st === undefined || !st.isFile() || st.size > MAX_SCAN_FILE_BYTES) return null;
  let buf: Buffer;
  try {
    buf = readFileSync(abs);
  } catch {
    return null;
  }
  const head = buf.subarray(0, Math.min(buf.length, 8192));
  if (head.includes(0)) return null;
  return buf.toString("utf8");
}

// ── Tools ───────────────────────────────────────────────────────────────

function readFileTool(root: string, tracker: FileTracker): ToolExecutor {
  return {
    forget: () => tracker.forget(),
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
      // Only whole lines that were shown count as read.
      const shown = text.length > MAX_READ_CHARS ? text.slice(0, MAX_READ_CHARS).split("\n").length - 1 : end - start;
      tracker.sawLines(path, start + 1, start + shown, lines.length);
      if (text.length > MAX_READ_CHARS) {
        text = `${text.slice(0, MAX_READ_CHARS)}\n[truncated at ${MAX_READ_CHARS} chars — use offset/limit to page]`;
      }
      return { content: content === "" ? "(empty file)" : text };
    },
  };
}

function writeFileTool(root: string, tracker: FileTracker): ToolExecutor {
  return {
    root,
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
      const refused = tracker.refusal(path, String(rec["path"]), true);
      if (refused !== undefined) return { content: refused, isError: true };
      try {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content, "utf8");
      } catch (err) {
        return { content: `failed to write: ${err instanceof Error ? err.message : String(err)}`, isError: true };
      }
      tracker.wrote(path);
      return { content: `wrote ${content.length} chars to ${String(rec["path"])}` };
    },
  };
}

function editFileTool(root: string, tracker: FileTracker): ToolExecutor {
  return {
    root,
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
      const refused = tracker.refusal(path, String(rec["path"]), false);
      if (refused !== undefined) return { content: refused, isError: true };
      const occurrences = content.split(oldString).length - 1;
      const replaceAll = rec["replace_all"] === true;
      let updated: string | undefined;
      let note = "";
      if (occurrences === 0) {
        updated = replaceLoosely(content, oldString, newString);
        note = " — old_string differed only in trailing space or line endings";
        if (updated === undefined) {
          return { content: "old_string not found in the file — read it first and copy the exact text", isError: true };
        }
      } else {
        if (occurrences > 1 && !replaceAll) {
          return {
            content: `old_string occurs ${occurrences} times — provide a longer unique old_string or set replace_all: true`,
            isError: true,
          };
        }
        updated = replaceAll ? content.split(oldString).join(newString) : content.replace(oldString, () => newString);
      }
      try {
        writeFileSync(path, updated, "utf8");
      } catch (err) {
        return { content: `failed to write: ${err instanceof Error ? err.message : String(err)}`, isError: true };
      }
      tracker.edited(path);
      const count = replaceAll && occurrences > 0 ? occurrences : 1;
      return { content: `edited ${String(rec["path"])} (${count} occurrence(s) replaced)${note}` };
    },
  };
}

function runCommandTool(root: string, sandbox: SandboxConfig, jobs?: BackgroundJobRegistry): ToolExecutor {
  return {
    root,
    name: "run_command",
    definition: {
      name: "run_command",
      description:
        "Run a shell command in the sandboxed workspace. Non-zero exit codes come back as output (not tool errors) — reading test failures is expected. Policy auto-approves read-only inspection and the repo's own test/typecheck commands." +
        (jobs !== undefined
          ? " Set run_in_background: true to launch the command detached and return a job id immediately — poll it with the jobs tool; timeout_ms does not apply."
          : ""),
      strict: true,
      input_schema: {
        type: "object",
        properties:
          jobs !== undefined
            ? {
                command: { type: "string", description: "Shell command to run" },
                timeout_ms: { type: ["integer", "null"], description: "Timeout in ms, or null for the default" },
                run_in_background: {
                  type: ["boolean", "null"],
                  description:
                    "true launches the command detached as a background job and returns immediately with a job id — poll it with the jobs tool; timeout_ms does not apply",
                },
              }
            : {
                command: { type: "string", description: "Shell command to run" },
                timeout_ms: { type: ["integer", "null"], description: "Timeout in ms, or null for the default" },
              },
        required: ["command", "timeout_ms"],
        additionalProperties: false,
      },
    },
    async execute(input: unknown, signal?: AbortSignal) {
      const rec = input as Record<string, unknown>;
      const command = rec["command"];
      if (typeof command !== "string" || command.trim() === "") {
        return { content: "command must be a non-empty string", isError: true };
      }
      if (command.length > MAX_COMMAND_CHARS) {
        return { content: `command exceeds ${MAX_COMMAND_CHARS} chars`, isError: true };
      }
      const background = rec["run_in_background"];
      if (background !== undefined && background !== null && typeof background !== "boolean") {
        return { content: "run_in_background must be a boolean or null", isError: true };
      }
      if (background === true) {
        // The launch command passed the same validation as the foreground path,
        // and the permission gate already ran at the loop level (same action,
        // same command-string resource — the banned-wrapper rail included).
        // timeout_ms does not apply: background jobs run until they finish or
        // are killed. Without a registry the flag fails closed.
        if (jobs === undefined) {
          return {
            content: "background jobs are not available in this context — run the command in the foreground",
            isError: true,
          };
        }
        const started = jobs.start(command);
        if (!started.ok) return { content: started.error, isError: true };
        return {
          content: `background job ${started.job.id} started — poll it with the jobs tool (action "output", task_id ${started.job.id})`,
        };
      }
      const requested = intOrNull(rec, "timeout_ms");
      if (rec["timeout_ms"] !== null && rec["timeout_ms"] !== undefined && requested === null) {
        return { content: "timeout_ms must be an integer or null", isError: true };
      }
      const sandboxTimeout = sandbox.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
      const timeoutMs = Math.min(requested ?? DEFAULT_COMMAND_TIMEOUT_MS, sandboxTimeout);
      const res = await runCommand(command, { sandbox, timeoutMs, cwd: root, ...(signal !== undefined ? { signal } : {}) });
      if (!res.ok) {
        return { content: `command runner failed: ${res.error ?? "unknown error"}`, isError: true };
      }
      // res.output keeps only the end; the full streams are bounded here.
      const output = [res.stdout, res.stderr].filter((s) => s !== "").join("\n");
      const stopped = signal?.aborted === true;
      const status = stopped
        ? "stopped by the user before it finished"
        : res.timedOut
          ? `command timed out after ${timeoutMs}ms`
          : `exit code: ${res.exitCode ?? "unknown"}`;
      const content = boundOutput(output === "" && res.timedOut ? status : `${status}\n${output}`, MAX_COMMAND_OUTPUT_CHARS, root);
      return res.timedOut || stopped ? { content, isError: true } : { content };
    },
  };
}

/** Human-readable duration for job listings ("12s", "3m 5s"). */
function humanDuration(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

function formatJobLine(job: JobSnapshot): string {
  const cmd = job.command.length > 80 ? `${job.command.slice(0, 77)}...` : job.command;
  const state =
    job.status === "running"
      ? `running ${humanDuration(job.elapsedMs)}`
      : job.status === "completed"
        ? `completed exit ${job.exitCode ?? "unknown"} (ran ${humanDuration(job.elapsedMs)})`
        : `killed (ran ${humanDuration(job.elapsedMs)})`;
  return `#${job.id} ${state} — ${cmd}`;
}

/**
 * Background job management (C4) — offered only when a registry is wired (the
 * interactive chat). The launch command was already gated by run_command's
 * permission check; listing, reading output, and killing a job the model
 * itself launched is read/cleanup, so the "jobs" action default-allows in the
 * policy (it is not the command action).
 */
function jobsTool(jobs: BackgroundJobRegistry): ToolExecutor {
  return {
    name: "jobs",
    definition: {
      name: "jobs",
      description:
        'Manage background jobs launched with run_command(run_in_background: true). action "list" shows every job (id, status, command); action "output" with task_id shows the job\'s status, exit code, and tail-kept output; action "kill" with task_id stops a running job. null action means "list".',
      strict: true,
      input_schema: {
        type: "object",
        properties: {
          action: { type: ["string", "null"], description: '"list", "output", or "kill" — null means list' },
          task_id: {
            type: ["integer", "null"],
            description: 'integer job id from the launch result — required for "output" and "kill"',
          },
        },
        required: ["action", "task_id"],
        additionalProperties: false,
      },
    },
    async execute(input: unknown) {
      const rec = input as Record<string, unknown>;
      const rawAction = rec["action"];
      if (rawAction !== undefined && rawAction !== null && typeof rawAction !== "string") {
        return { content: "action must be a string or null", isError: true };
      }
      const action = rawAction === undefined || rawAction === null ? "list" : rawAction;
      if (action !== "list" && action !== "output" && action !== "kill") {
        return { content: `unknown action "${action}" — use "list", "output", or "kill"`, isError: true };
      }
      const rawTaskId = rec["task_id"];
      if (rawTaskId !== undefined && rawTaskId !== null && typeof rawTaskId !== "number") {
        return { content: "task_id must be an integer or null", isError: true };
      }
      const taskId = rawTaskId === undefined || rawTaskId === null ? null : rawTaskId;
      if (action === "list") {
        const snapshots = jobs.list();
        if (snapshots.length === 0) return { content: "no background jobs" };
        return { content: snapshots.map(formatJobLine).join("\n") };
      }
      if (taskId === null || !Number.isInteger(taskId)) {
        return { content: `action "${action}" needs task_id — the integer job id from the launch result`, isError: true };
      }
      const job = jobs.output(taskId);
      if (job === null) {
        return { content: `no background job with id ${taskId}`, isError: true };
      }
      if (action === "kill") {
        if (job.status !== "running") {
          return { content: `job ${taskId} is already ${job.status} — nothing to kill`, isError: true };
        }
        const killed = jobs.kill(taskId);
        if (!killed.ok) return { content: killed.error, isError: true };
        return { content: `killed background job ${taskId}` };
      }
      const header =
        job.status === "running"
          ? `job ${taskId}: still running (${humanDuration(job.elapsedMs)} so far)`
          : job.status === "completed"
            ? `job ${taskId}: completed (exit code ${job.exitCode ?? "unknown"}, ran ${humanDuration(job.elapsedMs)})`
            : `job ${taskId}: killed (ran ${humanDuration(job.elapsedMs)})`;
      let text = header;
      if (job.output !== "") text += `\n${job.output}`;
      else if (job.status === "running") text += "\n(no output yet)";
      if (job.truncated) text += `\n[output truncated — keeping the last ${MAX_JOB_OUTPUT_CHARS} chars]`;
      return { content: text };
    },
  };
}

// ── LSP diagnostics (D2) ────────────────────────────────────────────────

/** LSP severity → name (1=error 2=warning 3=information 4=hint); anything
 *  else — including a server that omitted severity — renders "unknown". */
function lspSeverityName(severity: number | undefined): string {
  switch (severity) {
    case 1:
      return "error";
    case 2:
      return "warning";
    case 3:
      return "information";
    case 4:
      return "hint";
    default:
      return "unknown";
  }
}

/**
 * One diagnostic line: `<path>:<line>:<col> [severity] <source>: <message>` —
 * positions are 1-based (LSP ranges are 0-based), and the source segment is
 * omitted entirely when the diagnostic has no source.
 */
function formatLspDiagnostic(relPath: string, d: LspDiagnostic): string {
  const head = `${relPath}:${String(d.line + 1)}:${String(d.character + 1)} [${lspSeverityName(d.severity)}]`;
  return d.source !== undefined ? `${head} ${d.source}: ${d.message}` : `${head} ${d.message}`;
}

/**
 * D2: the `lsp_diagnostics` tool — reports language-server diagnostics for
 * workspace files. Absent by construction: only the surfaces that wire a
 * registry (chat / chat --print / task, when config.lspServers carries an
 * enabled entry) ever see it. Fail-closed like every tool here: strict
 * schema, workspace-confined paths (any escape fails the WHOLE call — same
 * as the file tools), and execute() never throws.
 */
export function lspDiagnosticsTool(registry: LspRegistry): ToolExecutor {
  return {
    name: "lsp_diagnostics",
    definition: {
      name: "lsp_diagnostics",
      description:
        "Report language-server diagnostics (errors, warnings) for workspace files via the configured lspServers. paths are workspace-relative file paths; each file is read fresh and analyzed by the server whose extension match wins. Output is one line per diagnostic: <path>:<line>:<col> [severity] <source>: <message> (1-based line:col). A file with no diagnostics reports \"no diagnostics\"; a server timeout, start failure, or unreadable file reports an honest reason — never a fabricated clean result.",
      strict: true,
      input_schema: {
        type: "object",
        properties: {
          paths: {
            type: "array",
            items: { type: "string" },
            description: "Workspace-relative file paths to diagnose (up to 20 per call)",
          },
        },
        required: ["paths"],
        additionalProperties: false,
      },
    },
    async execute(input: unknown) {
      // Defensive checks — the loop's validateToolInput owns schema strictness
      // before execute() ever runs; execute() stays honest when called
      // directly (the tests do), mirroring jobsTool's manual checks.
      if (typeof input !== "object" || input === null || Array.isArray(input)) {
        return { content: "lsp_diagnostics: input must be an object with a paths array", isError: true };
      }
      const rec = input as Record<string, unknown>;
      const rawPaths = rec["paths"];
      if (!Array.isArray(rawPaths) || rawPaths.some((p) => typeof p !== "string")) {
        return { content: "lsp_diagnostics: paths must be an array of strings", isError: true };
      }
      const paths = rawPaths as string[];
      if (paths.length === 0) {
        return {
          content: "lsp_diagnostics: paths must not be empty — pass at least one workspace-relative file",
          isError: true,
        };
      }
      try {
        // Confinement FIRST: any escaping or unreadable-as-given path fails the
        // whole call loudly — a partial diagnosis of an escape attempt would
        // leak which paths were inside the workspace.
        const files = paths.slice(0, MAX_LSP_PATHS_PER_CALL).map((p) => ({
          relPath: p,
          absPath: resolveWorkspacePath(registry.root, p),
        }));
        const results = await registry.diagnostics(files);
        const lines: string[] = [];
        for (const r of results) {
          if (!r.ok) {
            lines.push(`${r.relPath}: ${r.reason}`);
            continue;
          }
          if (r.diagnostics.length === 0) {
            lines.push(`${r.relPath}: no diagnostics`);
            continue;
          }
          for (const d of r.diagnostics.slice(0, MAX_LSP_DIAGNOSTISTICS_PER_FILE)) {
            lines.push(formatLspDiagnostic(r.relPath, d));
          }
          if (r.diagnostics.length > MAX_LSP_DIAGNOSTISTICS_PER_FILE) {
            lines.push(`[truncated at ${MAX_LSP_DIAGNOSTISTICS_PER_FILE} diagnostics for ${r.relPath}]`);
          }
        }
        if (paths.length > MAX_LSP_PATHS_PER_CALL) {
          lines.push(`[truncated at ${MAX_LSP_PATHS_PER_CALL} paths]`);
        }
        return { content: lines.join("\n") };
      } catch (err) {
        // The tool contract: execute never throws — a defensive net only
        // (registry.diagnostics never throws; resolveWorkspacePath does).
        return { content: err instanceof Error ? err.message : String(err), isError: true };
      }
    },
  };
}

function globTool(root: string): ToolExecutor {
  return {
    name: "glob",
    definition: {
      name: "glob",
      description:
        "List workspace files matching a glob pattern (e.g. \"**/*.ts\", \"src/*.md\"). Patterns match paths relative to the search directory: * and ? do not cross /, ** crosses any number of directories. Prefer this over run_command for locating files. node_modules, .git, dist, build, coverage, .shepherd are not scanned unless the pattern explicitly targets inside them — a literal path segment naming one, e.g. \".shepherd/docs/*\", unlocks it; symlinks are never followed.",
      strict: true,
      input_schema: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Glob pattern, matched against paths relative to the search directory" },
          path: {
            type: ["string", "null"],
            description: "Directory or file to search in, workspace-relative, or null for the workspace root",
          },
        },
        required: ["pattern", "path"],
        additionalProperties: false,
      },
    },
    async execute(input: unknown) {
      const rec = input as Record<string, unknown>;
      const pattern = rec["pattern"];
      if (typeof pattern !== "string" || pattern.trim() === "") {
        return { content: "pattern must be a non-empty string", isError: true };
      }
      // resolveWorkspacePath canonicalizes through realpath, so scan results live
      // under the REAL root — display paths must be relative to it too (on macOS
      // tmpdir, root is /var/... while realpath is /private/var/...).
      let realRoot: string;
      try {
        realRoot = realpathSync(root);
      } catch {
        realRoot = root;
      }
      let base: string;
      try {
        base = rec["path"] === null ? realRoot : resolveWorkspacePath(root, rec["path"]);
      } catch (err) {
        return { content: err instanceof Error ? err.message : String(err), isError: true };
      }
      let st: Stats | undefined;
      try {
        st = statSync(base, { throwIfNoEntry: false });
      } catch {
        st = undefined;
      }
      if (st === undefined) {
        return { content: `path not found: ${String(rec["path"])}`, isError: true };
      }
      let glob: Bun.Glob;
      try {
        glob = new Bun.Glob(pattern);
      } catch (err) {
        return { content: `invalid glob pattern: ${err instanceof Error ? err.message : String(err)}`, isError: true };
      }

      const matches: string[] = [];
      let scanCapped = false;
      if (st.isFile()) {
        // A file target is matched directly — by its workspace-relative path or basename.
        const relFromRoot = relative(realRoot, base);
        if (glob.match(relFromRoot) || glob.match(basename(base))) matches.push(relFromRoot);
      } else {
        const scanned = walkWorkspaceFiles(base, explicitScanTargets(pattern));
        scanCapped = scanned.length >= MAX_SCAN_FILES;
        for (const abs of scanned) {
          if (glob.match(relative(base, abs))) matches.push(relative(realRoot, abs));
        }
      }
      matches.sort();
      if (matches.length === 0) {
        return { content: `no files matched "${pattern}"` };
      }
      let text = matches.slice(0, MAX_GLOB_RESULTS).join("\n");
      if (matches.length > MAX_GLOB_RESULTS) {
        text += `\n[${matches.length - MAX_GLOB_RESULTS} more matches truncated — narrow the pattern or scope with path]`;
      }
      if (scanCapped) {
        text += `\n[scan limited to ${MAX_SCAN_FILES} files — narrow with path]`;
      }
      return { content: text };
    },
  };
}

function renderGrepGroups(groups: GrepSymbolGroup[]): string {
  const lines: string[] = [];
  let lastFile: string | null = null;
  for (const g of groups) {
    if (g.file !== lastFile) {
      lines.push(`${g.file}:`);
      lastFile = g.file;
    }
    if (g.symbol === null) {
      lines.push("  (top-level)");
    } else {
      lines.push(`  [${g.kind}] ${g.symbol} (L${g.startLine}-${g.endLine})`);
    }
    for (const h of g.hits) lines.push(`    ${h.line}: ${h.text}`);
  }
  return lines.join("\n");
}

function grepTool(root: string, index: CodeIndex): ToolExecutor {
  return {
    name: "grep",
    definition: {
      name: "grep",
      description:
        "Search workspace file contents for a regular expression (JS syntax). output_mode: content (default — path:line:match lines), files_with_matches (matching file list), count (matching lines per file). group_by_symbol groups content matches under their enclosing symbol (function/class/method) from the code index — much cheaper to read than flat path:line output; the index builds lazily on first grouped search. The glob filter limits which files are searched: \"*.ts\" matches basenames at any depth; a pattern containing / matches paths relative to the search directory. Prefer this over run_command for searching contents. Binary files, files over 1MB, node_modules, .git, dist, build, coverage, .shepherd are skipped unless the glob filter explicitly targets inside them (e.g. \".shepherd/*.md\"); symlinks are never followed.",
      strict: true,
      input_schema: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Regular expression to search for (JS syntax)" },
          path: {
            type: ["string", "null"],
            description: "File or directory to search in, workspace-relative, or null for the workspace root",
          },
          glob: {
            type: ["string", "null"],
            description: "Only search files matching this glob (e.g. \"*.ts\"), or null for all files",
          },
          ignore_case: { type: ["boolean", "null"], description: "Case-insensitive search, or null for case-sensitive" },
          output_mode: {
            type: ["string", "null"],
            description: "\"content\" (default) · \"files_with_matches\" · \"count\"",
          },
          max_results: {
            type: ["integer", "null"],
            description: `Maximum results to return (default ${DEFAULT_GREP_RESULTS}), or null for the default`,
          },
          group_by_symbol: {
            type: ["boolean", "null"],
            description:
              "Group content-mode matches by their enclosing symbol via the code index, or null for flat path:line output",
          },
        },
        required: ["pattern", "path", "glob", "ignore_case", "output_mode", "max_results", "group_by_symbol"],
        additionalProperties: false,
      },
    },
    async execute(input: unknown) {
      const rec = input as Record<string, unknown>;
      const pattern = rec["pattern"];
      if (typeof pattern !== "string" || pattern === "") {
        return { content: "pattern must be a non-empty string", isError: true };
      }
      // Non-global regex: .test() stays stateless across lines — a /g regex
      // would advance lastIndex and silently skip alternating lines.
      let re: RegExp;
      try {
        re = new RegExp(pattern, rec["ignore_case"] === true ? "i" : undefined);
      } catch (err) {
        return { content: `invalid regex: ${err instanceof Error ? err.message : String(err)}`, isError: true };
      }
      const mode = rec["output_mode"] === null ? "content" : rec["output_mode"];
      if (mode !== "content" && mode !== "files_with_matches" && mode !== "count") {
        return { content: "output_mode must be \"content\", \"files_with_matches\", or \"count\"", isError: true };
      }
      const groupBySymbol = rec["group_by_symbol"] === true;
      if (groupBySymbol && mode !== "content") {
        return { content: "group_by_symbol applies only to content mode", isError: true };
      }
      const maxResults = intOrNull(rec, "max_results");
      if (rec["max_results"] !== null && rec["max_results"] !== undefined && maxResults === null) {
        return { content: "max_results must be an integer or null", isError: true };
      }
      if (maxResults !== null && maxResults < 1) {
        return { content: "max_results must be >= 1", isError: true };
      }
      const limit = maxResults ?? DEFAULT_GREP_RESULTS;

      // Same realpath rule as glob: scan results live under the real root,
      // so display paths are computed relative to it.
      let realRoot: string;
      try {
        realRoot = realpathSync(root);
      } catch {
        realRoot = root;
      }
      let target: string;
      try {
        target = rec["path"] === null ? realRoot : resolveWorkspacePath(root, rec["path"]);
      } catch (err) {
        return { content: err instanceof Error ? err.message : String(err), isError: true };
      }
      let st: Stats | undefined;
      try {
        st = statSync(target, { throwIfNoEntry: false });
      } catch {
        st = undefined;
      }
      if (st === undefined) {
        return { content: `path not found: ${String(rec["path"])}`, isError: true };
      }

      // glob filter: basename match when the pattern has no / (so "*.ts" catches
      // files at any depth), path-relative-to-target otherwise.
      let filter: Bun.Glob | null = null;
      if (typeof rec["glob"] === "string" && rec["glob"].trim() !== "") {
        try {
          filter = new Bun.Glob(rec["glob"]);
        } catch (err) {
          return { content: `invalid glob filter: ${err instanceof Error ? err.message : String(err)}`, isError: true };
        }
      }
      const globPattern = typeof rec["glob"] === "string" ? rec["glob"] : "";
      const keep = (abs: string): boolean => {
        if (filter === null) return true;
        return globPattern.includes("/") ? filter.match(relative(target, abs)) : filter.match(basename(abs));
      };

      const files = (st.isFile() ? [target] : walkWorkspaceFiles(target, explicitScanTargets(globPattern))).sort();
      const scanCapped = !st.isFile() && files.length >= MAX_SCAN_FILES;
      const hits: string[] = [];
      const groupedHits: GrepHit[] = []; // structured hits when grouping by symbol
      let total = 0; // hits before capping — powers the truncation note
      let timedOut = false;
      const deadline = Date.now() + GREP_SCAN_DEADLINE_MS;
      for (const abs of files) {
        if (Date.now() >= deadline) {
          timedOut = true;
          break;
        }
        if (!keep(abs)) continue;
        const text = readScanFile(abs);
        if (text === null) continue; // binary / oversized / unreadable — skipped
        const outRel = relative(realRoot, abs);
        const lines = text.split("\n");
        if (mode === "content") {
          for (const [i, line] of lines.entries()) {
            if (!re.test(line)) continue;
            total++;
            if (groupBySymbol ? groupedHits.length < limit : hits.length < limit) {
              const shown = line.length > MAX_GREP_LINE_CHARS ? `${line.slice(0, MAX_GREP_LINE_CHARS)}…` : line;
              if (groupBySymbol) groupedHits.push({ file: outRel, line: i + 1, text: shown });
              else hits.push(`${outRel}:${i + 1}:${shown}`);
            }
          }
        } else if (mode === "files_with_matches") {
          if (lines.some((line) => re.test(line))) {
            total++;
            if (hits.length < limit) hits.push(outRel);
          }
        } else {
          let count = 0;
          for (const line of lines) if (re.test(line)) count++;
          if (count > 0) {
            total++;
            if (hits.length < limit) hits.push(`${outRel}:${count}`);
          }
        }
      }
      const shownCount = groupBySymbol ? groupedHits.length : hits.length;
      if (shownCount === 0) {
        return { content: `no matches for "${pattern}"` };
      }
      let text: string;
      if (groupBySymbol) {
        // Lazy-build the index once so grouping works even before any index
        // tool ran; a failed build degrades to top-level groups with a note.
        let doc = index.getDoc();
        if (doc === null) {
          try {
            await index.ensureFresh();
            doc = index.getDoc();
          } catch {
            doc = null;
          }
        }
        text = renderGrepGroups(groupGrepHits(doc, groupedHits));
        if (doc === null) {
          text += "\n[code index unavailable — matches shown without symbol grouping]";
        }
      } else {
        text = hits.join("\n");
      }
      if (total > shownCount) {
        const noun = mode === "content" ? "matches" : "files";
        text += `\n[${total - shownCount} more ${noun} truncated — narrow with path/glob, or raise max_results]`;
      }
      if (timedOut) {
        text += "\n[scan stopped after the 30s deadline — narrow the search with path or glob]";
      }
      if (scanCapped) {
        text += `\n[scan limited to ${MAX_SCAN_FILES} files — narrow with path or glob]`;
      }
      if (text.length > MAX_GREP_OUTPUT_CHARS) {
        text = `${text.slice(0, MAX_GREP_OUTPUT_CHARS)}\n[truncated at ${MAX_GREP_OUTPUT_CHARS} chars]`;
      }
      return { content: text };
    },
  };
}

export interface WorkspaceToolsOptions {
  /** Absolute workspace root — every file path resolves against it. */
  root: string;
  sandbox: SandboxConfig;
  /**
   * Background job registry (C4) — only the interactive chat wires one. When
   * present, run_command grows the optional run_in_background property and the
   * jobs tool is offered; when absent, both fail closed (schema-strict).
   */
  jobs?: BackgroundJobRegistry;
}

/** Call when the conversation no longer holds what was read. */
export function forgetReads(tools: ToolExecutor[]): void {
  for (const tool of tools) tool.forget?.();
}

/** With a language server configured, an edit's result carries the errors it left in that file. */
export function withDiagnostics(tools: ToolExecutor[], lsp: ToolExecutor | undefined): ToolExecutor[] {
  if (lsp === undefined) return tools;
  return tools.map((tool) =>
    tool.name !== "edit_file" && tool.name !== "write_file"
      ? tool
      : {
          ...tool,
          async execute(input: unknown, signal?: AbortSignal) {
            const result = await tool.execute(input, signal);
            if (result.isError === true) return result;
            const report = await lsp.execute({ paths: [(input as { path?: unknown }).path] });
            const errors = report.content.split("\n").filter((line) => line.includes("[error]"));
            if (errors.length === 0) return result;
            return { ...result, content: `${result.content}\n[errors now in this file]\n${errors.slice(0, 20).join("\n")}` };
          },
        },
  );
}

/** The fix agent's toolset: workspace-confined file tools + search + code index + sandboxed shell + background jobs (when wired). */
export function workspaceTools(options: WorkspaceToolsOptions): ToolExecutor[] {
  const root = resolve(options.root);
  // One CodeIndex per workspace, shared by grep (group_by_symbol) and the four
  // index tools — a single lazy refresh serves every index-backed tool.
  const codeIndex = new CodeIndex(root);
  const tracker = new FileTracker();
  return [
    readFileTool(root, tracker),
    writeFileTool(root, tracker),
    editFileTool(root, tracker),
    globTool(root),
    grepTool(root, codeIndex),
    ...indexTools(root, codeIndex),
    runCommandTool(root, options.sandbox, options.jobs),
    ...(options.jobs !== undefined ? [jobsTool(options.jobs)] : []),
  ];
}
