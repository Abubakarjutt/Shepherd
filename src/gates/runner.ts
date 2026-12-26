/**
 * Sandboxed command execution for gate stages.
 *
 * docker mode: throwaway container, workspace mounted at /workspace,
 *   network cut by default (`--network none`) — untrusted PR code gets no
 *   network. On timeout the docker CLI client is killed, then the container
 *   is force-removed best-effort.
 * local mode: `sh -c <cmd>` directly on the runner — development/testing only.
 *   Spawned detached (its own process group); on timeout the whole group is
 *   killed (SIGTERM, then SIGKILL after a grace beat) and the await is
 *   force-resolved, so a hanging command can never stall the gate by holding
 *   pipes open through an orphaned descendant.
 * seatbelt mode: `sandbox-exec` (macOS only) with a generated profile —
 *   full network cut when network=none, writes confined to the realpath'd
 *   workspace + temp dirs + /dev/null//dev/tty. Spawned detached exactly
 *   like local mode, so timeout kills the whole tree through sandbox-exec.
 *   Non-macOS runners get an honest `{ ok: false, error }` (docker-missing
 *   precedent) — never a fabricated run.
 */

import { statSync } from "node:fs";
import { join } from "node:path";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { seatbeltArgv, seatbeltAvailable, seatbeltProfile } from "./seatbelt";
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
  /** Kills the command tree when it aborts. */
  signal?: AbortSignal;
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
  pid: number;
  stdin: unknown;
  stdout: unknown;
  stderr: unknown;
  exited: Promise<number>;
}

/** Minimal structural view of a piped stdin sink (FileSink). */
interface StdinSink {
  write(chunk: string): void;
  end(): void;
}

function tail(text: string): string {
  return text.length > EXCERPT_LIMIT ? text.slice(-EXCERPT_LIMIT) : text;
}

/** Post-timeout safety beat: after SIGTERM to the tree, SIGKILL + force-resolve
 *  anything still alive — the gate moves on, never stalls on a hang. */
const TIMEOUT_GRACE_MS = 1_000;

/**
 * Kill a spawned command's whole process tree: the process group first (works
 * when the spawn was `detached` — the child is then the group leader), then
 * the leader directly as belt-and-suspenders. Signal delivery failures mean
 * the target is already gone; that is fine.
 */
export function killProcessTree(pid: number, sig: "SIGTERM" | "SIGKILL"): void {
  try {
    process.kill(-pid, sig); // whole process group
  } catch {
    /* group already gone */
  }
  try {
    process.kill(pid, sig); // belt-and-suspenders for the leader itself
  } catch {
    /* process already gone */
  }
}

/**
 * Incremental pipe drain into caller-owned buffers. A one-shot
 * `Response.text()` would block forever when a killed command's orphaned
 * descendant keeps the write end open (dash forks its command and waits;
 * bash execs it — the orphan case is shell-dependent, so never rely on it).
 */
function pipeDrain(stream: unknown, append: (chunk: string) => void): Promise<void> {
  if (!(stream instanceof ReadableStream)) return Promise.resolve();
  const reader = (stream as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  const pump = async (): Promise<void> => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        append(decoder.decode(value, { stream: true }));
      }
    } catch {
      /* the stream closes abruptly when the process is killed — keep what was captured */
    }
  };
  return pump();
}

async function spawnTracked(
  argv: string[],
  cwd: string,
  timeoutMs: number,
  stdinData?: string,
  /** Own process group — required for whole-tree kill on timeout (local mode). */
  detached = false,
  signal?: AbortSignal,
): Promise<RunResult> {
  const start = Date.now();
  let proc: TrackedProc;
  try {
    proc = Bun.spawn(argv, {
      cwd,
      stdin: stdinData !== undefined ? "pipe" : "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached,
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
  let stdoutBuf = "";
  let stderrBuf = "";
  const stdoutDone = pipeDrain(proc.stdout, (chunk) => { stdoutBuf += chunk; });
  const stderrDone = pipeDrain(proc.stderr, (chunk) => { stderrBuf += chunk; });

  const build = (exitCode: number | null): RunResult => {
    const output = tail([stdoutBuf, stderrBuf].filter((s) => s.length > 0).join("\n"));
    const durationMs = Date.now() - start;
    if (timedOut) {
      return { ok: true, exitCode: null, timedOut: true, durationMs, output, stdout: stdoutBuf, stderr: stderrBuf };
    }
    return { ok: true, exitCode: exitCode ?? null, timedOut: false, durationMs, output, stdout: stdoutBuf, stderr: stderrBuf };
  };

  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  let forceResolve: ((result: RunResult) => void) | null = null;
  // Safety net: if the tree somehow outlives the kill (detached unsupported,
  // stubborn signal handler), escalate to SIGKILL and force-resolve with
  // whatever was captured — the await must never hang on a killed command.
  const grace = new Promise<RunResult>((resolve) => { forceResolve = resolve; });

  const stop = (): void => {
    killProcessTree(proc.pid, "SIGTERM");
    graceTimer = setTimeout(() => {
      if (!finished) {
        killProcessTree(proc.pid, "SIGKILL");
        forceResolve?.(build(null));
      }
    }, TIMEOUT_GRACE_MS);
  };
  const timer = setTimeout(() => {
    if (!finished) {
      timedOut = true;
      stop();
    }
  }, timeoutMs);
  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted === true) stop();

  let exitCode: number | null = null;
  const exited = proc.exited.then((code) => {
    exitCode = code;
    return code;
  });
  const normal = Promise.all([stdoutDone, stderrDone, exited]).then(() => build(exitCode));

  const result = await Promise.race([normal, grace]);
  finished = true;
  clearTimeout(timer);
  signal?.removeEventListener("abort", stop);
  if (graceTimer !== null) clearTimeout(graceTimer);
  return result;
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
    // detached → own process group → timeout kills the whole tree, not just sh.
    return spawnTracked(["sh", "-c", command], cwd, timeoutMs, opts.stdinData, true, opts.signal);
  }

  // seatbelt mode — macOS sandbox-exec with a generated profile.
  if (sandbox.mode === "seatbelt") {
    if (!seatbeltAvailable()) {
      return {
        ok: false,
        exitCode: null,
        timedOut: false,
        durationMs: 0,
        output: "",
        stdout: "",
        stderr: "",
        error:
          'sandbox.mode is "seatbelt" but this runner is not macOS — ' +
          "sandbox-exec is unavailable (use --sandbox local or docker)",
      };
    }
    // Seatbelt resolves symlinks before path matching (verified): the profile
    // carries the realpath'd root so it matches either access form. A truly
    // unusable cwd surfaces honestly through spawnTracked's spawn error —
    // runCommand never throws.
    let root = cwd;
    try {
      root = realpathSync(cwd);
    } catch {
      /* keep the resolved form */
    }
    // detached like local mode → timeout kills the whole tree through sandbox-exec.
    return spawnTracked(
      seatbeltArgv(seatbeltProfile(root, sandbox.network ?? "none"), command),
      cwd,
      timeoutMs,
      opts.stdinData,
      true,
      opts.signal,
    );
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
  argv.push(...mountArgs(cwd), image, "sh", "-c", command);

  const result = await spawnTracked(argv, cwd, timeoutMs, opts.stdinData, false, opts.signal);
  if (result.timedOut || opts.signal?.aborted === true) {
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

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The workspace mount. The runner's own git reads .git/config, which can name
 * programs to run, so code inside the sandbox must not be able to write it.
 */
export function mountArgs(cwd: string): string[] {
  const dotGit = join(cwd, ".git");
  const readOnly = isDirectory(dotGit) ? ["-v", `${dotGit}:/workspace/.git:ro`] : [];
  return ["-v", `${cwd}:/workspace`, ...readOnly, "-w", "/workspace"];
}
