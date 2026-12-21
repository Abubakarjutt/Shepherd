/**
 * Sandboxed command execution for gate stages.
 *
 * docker mode: throwaway container, workspace mounted at /workspace,
 *   network cut by default (`--network none`) — untrusted PR code gets no
 *   network. On timeout the docker CLI client is killed, then the container
 *   is force-removed best-effort.
 * local mode: `sh -c <cmd>` directly on the runner — development/testing only.
 */

import { resolve } from "node:path";
import type { SandboxConfig } from "../types";

/** Output excerpt cap — verdicts stay machine-readable, logs stay bounded. */
export const EXCERPT_LIMIT = 8192;

export interface RunOptions {
  sandbox: SandboxConfig;
  timeoutMs: number;
  /** Absolute path to the workspace root. */
  cwd: string;
  /** When set, the string is piped to the command's stdin (hooks: JSON context). */
  stdinData?: string;
}

export interface RunResult {
  ok: boolean;
  /** Process exit code; null when killed by signal / docker client killed. */
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  /** stdout+stderr merged, truncated to the last EXCERPT_LIMIT chars. */
  output: string;
  /**
   * Raw, unmerged stdout — tool hooks parse this for structured JSON
   * (`hookSpecificOutput`); kept whole so the JSON stays parseable.
   */
  stdout: string;
  /** Raw, unmerged stderr — exit-2 deny reasons and post-hook feedback live here. */
  stderr: string;
  /** Present when the runner itself failed (spawn error, docker missing...). */
  error?: string;
}

// ── Docker availability (cached) ─────────────────────────────────────────

let dockerCheck: Promise<boolean> | null = null;

export function dockerAvailable(): Promise<boolean> {
  dockerCheck ??= (async () => {
    try {
      const proc = Bun.spawn(["docker", "version", "--format", "{{.Server.Version}}"], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      void out;
      void err;
      return code === 0;
    } catch {
      return false;
    }
  })();
  return dockerCheck;
}

// ── Spawn with timeout ───────────────────────────────────────────────────

/** Minimal structural view of a Bun subprocess (avoids widening generics). */
interface TrackedProc {
  stdin: unknown;
  stdout: unknown;
  stderr: unknown;
  exited: Promise<number>;
  kill(): void;
}

/** Minimal structural view of a piped stdin sink (FileSink). */
interface StdinSink {
  write(chunk: string): void;
  end(): void;
}

function tail(text: string): string {
  return text.length > EXCERPT_LIMIT ? text.slice(-EXCERPT_LIMIT) : text;
}

async function readPipe(stream: unknown): Promise<string> {
  return stream instanceof ReadableStream ? new Response(stream).text() : "";
}

async function spawnTracked(argv: string[], cwd: string, timeoutMs: number, stdinData?: string): Promise<RunResult> {
  const start = Date.now();
  let proc: TrackedProc;
  try {
    proc = Bun.spawn(argv, {
      cwd,
      stdin: stdinData !== undefined ? "pipe" : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (err) {
    return {
      ok: false,
      exitCode: null,
      timedOut: false,
      durationMs: Date.now() - start,
      output: "",
      stdout: "",
      stderr: "",
      error: `failed to spawn: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  // Pipe stdin for hooks (JSON context) — write then close so the command sees EOF.
  if (stdinData !== undefined) {
    const sink = proc.stdin as Partial<StdinSink> | null | undefined;
    if (typeof sink?.write === "function") {
      try {
        sink.write(stdinData);
        sink.end?.();
      } catch {
        /* the command may exit before consuming stdin */
      }
    }
  }

  let timedOut = false;
  let finished = false;
  const timer = setTimeout(() => {
    if (!finished) {
      timedOut = true;
      try {
        proc.kill();
      } catch {
        /* already gone */
      }
    }
  }, timeoutMs);

  const [stdout, stderr, exitCode] = await Promise.all([
    readPipe(proc.stdout),
    readPipe(proc.stderr),
    proc.exited,
  ]);
  finished = true;
  clearTimeout(timer);

  const output = tail([stdout, stderr].filter((s) => s.length > 0).join("\n"));
  const durationMs = Date.now() - start;

  if (timedOut) {
    return { ok: true, exitCode: null, timedOut: true, durationMs, output, stdout, stderr };
  }
  return { ok: true, exitCode: exitCode ?? null, timedOut: false, durationMs, output, stdout, stderr };
}

// ── Public entry ─────────────────────────────────────────────────────────

/**
 * Run `command` (a shell command string) under the configured sandbox.
 * Never throws: runner-level failures come back as `{ ok: false, error }`.
 */
export async function runCommand(command: string, opts: RunOptions): Promise<RunResult> {
  const cwd = resolve(opts.cwd);
  const sandbox = opts.sandbox;
  const timeoutMs = opts.timeoutMs;

  if (sandbox.mode === "local") {
    return spawnTracked(["sh", "-c", command], cwd, timeoutMs, opts.stdinData);
  }

  // docker mode
  const image = sandbox.image;
  if (!image || image.trim() === "") {
    return {
      ok: false,
      exitCode: null,
      timedOut: false,
      durationMs: 0,
      output: "",
      stdout: "",
      stderr: "",
      error:
        'sandbox.mode is "docker" but no image is configured — set sandbox.image ' +
        "(e.g. oven/bun:1.3, node:22, python:3.12) or use --sandbox local",
    };
  }
  if (!(await dockerAvailable())) {
    return {
      ok: false,
      exitCode: null,
      timedOut: false,
      durationMs: 0,
      output: "",
      stdout: "",
      stderr: "",
      error: "docker is not available on this runner — install docker or use --sandbox local",
    };
  }

  const containerName = `shepherd-gate-${crypto.randomUUID().slice(0, 8)}`;
  const argv = ["docker", "run", "--rm", "--name", containerName];
  if ((sandbox.network ?? "none") === "none") argv.push("--network", "none");
  // -i keeps stdin open so piped hook JSON reaches the command inside the container.
  if (opts.stdinData !== undefined) argv.push("-i");
  argv.push("-v", `${cwd}:/workspace`, "-w", "/workspace", image, "sh", "-c", command);

  const result = await spawnTracked(argv, cwd, timeoutMs, opts.stdinData);
  if (result.timedOut) {
    // The docker CLI client is dead but the container may still be running.
    try {
      const cleanup = Bun.spawn(["docker", "rm", "-f", containerName], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
      await cleanup.exited;
    } catch {
      /* best-effort */
    }
  }
  return result;
}