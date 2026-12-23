/**
 * Background jobs for the interactive chat (C4) — process-lifetime job state
 * owned by the chat launch (cmdChat in src/index.ts), shared by every session
 * the TUI builds (fresh + resumed), and disposed when the TUI exits.
 *
 * Model: `run_command(run_in_background: true)` starts a detached `sh -c`
 * command and returns a job id immediately; the model polls with the `jobs`
 * tool (list / output / kill). Jobs are process state, NOT session state —
 * they never enter the JSONL transcript, are not compaction subjects, and a
 * cross-process resume honestly reports unknown ids (the registry belongs to
 * the process that launched them).
 *
 * Bounds (spec R1): at most MAX_CONCURRENT_JOBS running jobs; finished jobs
 * are pruned past MAX_RETAINED_JOBS (oldest finished first); each job's
 * output is a tail-keeping buffer capped at MAX_JOB_OUTPUT_CHARS (overflow
 * dropped from the front, `truncated` flagged). kill escalates SIGTERM →
 * SIGKILL after KILL_GRACE_MS. The registry never throws — every failure
 * path returns an honest error string for the tool layer to format.
 */

import { killProcessTree } from "../gates/runner";
import type { SandboxConfig } from "../types";

/** Tail-keeping output cap — mirrors the foreground run_command cap. */
export const MAX_JOB_OUTPUT_CHARS = 16_000;
/** Concurrent running-job cap — the excess start fails honestly. */
export const MAX_CONCURRENT_JOBS = 8;
/** Finished-job retention cap — oldest finished pruned past this. */
export const MAX_RETAINED_JOBS = 32;
/** SIGTERM → SIGKILL escalation window for kill() and dispose(). */
export const KILL_GRACE_MS = 1_000;

export type JobStatus = "running" | "completed" | "killed";

/** Immutable view of a job — what list()/output()/start() hand to the tool layer. */
export interface JobSnapshot {
  id: number;
  command: string;
  status: JobStatus;
  /** Exit code of a completed job; null while running, killed, or signal-death. */
  exitCode: number | null;
  startedAt: number;
  /** Set when the process exited (completed or killed); null while running. */
  finishedAt: number | null;
  /** Tail-kept stdout+stderr, chronological into ONE buffer. */
  output: string;
  /** True once the buffer overflowed and early output was dropped from the front. */
  truncated: boolean;
  /** Running: time since launch. Finished: total run time. */
  elapsedMs: number;
}

export type StartResult = { ok: true; job: JobSnapshot } | { ok: false; error: string };
export type KillResult = { ok: true } | { ok: false; error: string };

export interface BackgroundJobRegistryOptions {
  /** Workspace root — jobs spawn here (same cwd as the foreground run_command). */
  cwd: string;
  /** Chat sandbox — only local mode is supported; docker and seatbelt background jobs are out of scope. */
  sandbox: SandboxConfig;
  /**
   * C11: job-completion callback — fires ONCE per job after the status
   * transition, the finishedAt stamp, and pruning: natural completion
   * ("completed" + exit code) and kill ("killed", exitCode null) both
   * converge here (dispose's kills do too). Wrapped defensively at the call
   * site: a throw never skips pruning and never escapes the exit watcher.
   */
  onJobFinished?: (job: { id: number; command: string; status: JobStatus; exitCode: number | null }) => void;
}

/** Structural view of the spawned process — mirrors runner.ts's TrackedProc. */
interface SpawnedProc {
  pid: number;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
}

interface JobRecord {
  id: number;
  command: string;
  status: JobStatus;
  exitCode: number | null;
  startedAt: number;
  finishedAt: number | null;
  output: string;
  truncated: boolean;
  pid: number;
  exited: Promise<number>;
  killTimer: ReturnType<typeof setTimeout> | null;
}

export class BackgroundJobRegistry {
  private readonly cwd: string;
  private readonly sandbox: SandboxConfig;
  /** C11: job-completion callback — undefined when the chat built no notifier. */
  private readonly onJobFinished: BackgroundJobRegistryOptions["onJobFinished"];
  private jobs: JobRecord[] = [];
  private nextId = 1;
  private disposed = false;

  constructor(options: BackgroundJobRegistryOptions) {
    this.cwd = options.cwd;
    this.sandbox = options.sandbox;
    this.onJobFinished = options.onJobFinished;
  }

  /**
   * Start a detached job (`sh -c`, own process group, stdin ignored — the same
   * spawn shape as the runner's local mode). Never throws: disposed, wrong
   * sandbox mode, empty command, cap reached, and spawn failures all come back
   * as { ok: false, error }.
   */
  start(command: string): StartResult {
    if (this.disposed) {
      return { ok: false, error: "background jobs are unavailable — the chat process is shutting down" };
    }
    if (this.sandbox.mode !== "local") {
      return {
        ok: false,
        error: `background jobs require the local sandbox (got "${this.sandbox.mode}") — docker and seatbelt background jobs are out of scope`,
      };
    }
    if (command.trim() === "") {
      return { ok: false, error: "command must not be empty" };
    }
    const running = this.jobs.filter((j) => j.status === "running").length;
    if (running >= MAX_CONCURRENT_JOBS) {
      return {
        ok: false,
        error: `job cap reached — ${MAX_CONCURRENT_JOBS} background jobs are already running; wait for one to finish or kill it first`,
      };
    }
    this.prune();
    let proc: SpawnedProc;
    try {
      const spawned = Bun.spawn(["sh", "-c", command], {
        cwd: this.cwd,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        detached: true, // own process group — killProcessTree can take the whole tree
      });
      proc = { pid: spawned.pid, stdout: spawned.stdout, stderr: spawned.stderr, exited: spawned.exited };
    } catch (err) {
      return { ok: false, error: `could not start background job: ${err instanceof Error ? err.message : String(err)}` };
    }
    const job: JobRecord = {
      id: this.nextId++,
      command,
      status: "running",
      exitCode: null,
      startedAt: Date.now(),
      finishedAt: null,
      output: "",
      truncated: false,
      pid: proc.pid,
      exited: proc.exited,
      killTimer: null,
    };
    this.jobs.push(job);
    this.drain(proc.stdout, job);
    this.drain(proc.stderr, job);
    this.watchExit(job);
    return { ok: true, job: this.snapshot(job) };
  }

  /**
   * SIGTERM a running job's whole tree, escalating to SIGKILL after
   * KILL_GRACE_MS (a stubborn signal handler must not pin a slot forever).
   * Unknown ids and finished jobs are honest errors — never throws.
   */
  kill(id: number): KillResult {
    const job = this.find(id);
    if (job === undefined) {
      return { ok: false, error: `no background job with id ${id}` };
    }
    if (job.status !== "running") {
      return { ok: false, error: `job ${id} is already ${job.status} — nothing to kill` };
    }
    job.status = "killed";
    killProcessTree(job.pid, "SIGTERM");
    job.killTimer = setTimeout(() => {
      job.killTimer = null;
      killProcessTree(job.pid, "SIGKILL");
    }, KILL_GRACE_MS);
    return { ok: true };
  }

  /** Every job as an immutable snapshot, launch order. Never throws. */
  list(): JobSnapshot[] {
    return this.jobs.map((j) => this.snapshot(j));
  }

  /** One job's snapshot, or null when the id is unknown (or pruned). Never throws. */
  output(id: number): JobSnapshot | null {
    const job = this.find(id);
    return job === undefined ? null : this.snapshot(job);
  }

  /**
   * Kill every job whose process has not exited yet (SIGTERM → bounded wait →
   * SIGKILL → bounded wait), then mark the registry disposed: later start()
   * calls fail honestly. Idempotent; bounded at ~2 × KILL_GRACE_MS worst case.
   * Never throws.
   */
  async dispose(): Promise<void> {
    this.disposed = true;
    const pending = this.jobs.filter((j) => j.finishedAt === null);
    for (const job of pending) {
      job.status = "killed";
      killProcessTree(job.pid, "SIGTERM");
    }
    await this.settle(pending);
    for (const job of pending) killProcessTree(job.pid, "SIGKILL");
    for (const job of pending) {
      if (job.killTimer !== null) {
        clearTimeout(job.killTimer);
        job.killTimer = null;
      }
    }
    await this.settle(pending);
  }

  // ── internals ──────────────────────────────────────────────────────────

  private find(id: number): JobRecord | undefined {
    return this.jobs.find((j) => j.id === id);
  }

  private snapshot(job: JobRecord): JobSnapshot {
    return {
      id: job.id,
      command: job.command,
      status: job.status,
      exitCode: job.exitCode,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      output: job.output,
      truncated: job.truncated,
      elapsedMs:
        job.status === "running"
          ? Date.now() - job.startedAt
          : (job.finishedAt ?? Date.now()) - job.startedAt,
    };
  }

  /**
   * Drain one pipe into the job's tail-keeping buffer — the same incremental
   * pump shape as runner.ts's pipeDrain (a killed command's orphaned descendant
   * can hold the write end open; never rely on a one-shot full read).
   */
  private drain(stream: ReadableStream<Uint8Array>, job: JobRecord): void {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const pump = async (): Promise<void> => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          this.append(job, decoder.decode(value, { stream: true }));
        }
      } catch {
        /* the stream closes abruptly when the job is killed — keep what was captured */
      }
    };
    void pump();
  }

  /** Append a chunk, dropping from the FRONT once the cap is exceeded (tail-keeping). */
  private append(job: JobRecord, chunk: string): void {
    const merged = job.output + chunk;
    if (merged.length > MAX_JOB_OUTPUT_CHARS) {
      job.output = merged.slice(-MAX_JOB_OUTPUT_CHARS);
      job.truncated = true;
    } else {
      job.output = merged;
    }
  }

  /** Exit watcher: transition status, stamp finishedAt, clear the escalation timer, prune. */
  private watchExit(job: JobRecord): void {
    void job.exited
      .then((code) => {
        if (job.killTimer !== null) {
          clearTimeout(job.killTimer);
          job.killTimer = null;
        }
        if (job.status === "running") {
          job.status = "completed";
          job.exitCode = code;
        }
        job.finishedAt = Date.now();
        this.prune();
        // C11: job-complete fires ONCE here — after the status transition, the
        // finishedAt stamp, and pruning. Covers natural completion AND kill
        // (dispose's kills converge here too). Defensive: a throwing callback
        // never skips pruning and never escapes the watcher.
        if (this.onJobFinished !== undefined) {
          try {
            this.onJobFinished({ id: job.id, command: job.command, status: job.status, exitCode: job.exitCode });
          } catch {
            /* inform-only: job notification failures never escape */
          }
        }
      })
      .catch(() => {
        /* Bun's exited resolves; belt-and-suspenders so a rejection never escapes */
      });
  }

  /** Drop finished jobs past the retention cap — oldest finished first. */
  private prune(): void {
    const finished = this.jobs.filter((j) => j.status !== "running");
    const excess = finished.length - MAX_RETAINED_JOBS;
    if (excess <= 0) return;
    const oldest = [...finished].sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0)).slice(0, excess);
    const drop = new Set(oldest);
    this.jobs = this.jobs.filter((j) => !drop.has(j));
  }

  /** Wait for all given jobs to exit, bounded by KILL_GRACE_MS. Never rejects. */
  private async settle(jobs: JobRecord[]): Promise<void> {
    if (jobs.length === 0) return;
    const exits = Promise.all(jobs.map((j) => j.exited.then(() => 0).catch(() => 0)));
    await Promise.race([
      exits,
      new Promise<void>((resolve) => {
        setTimeout(resolve, KILL_GRACE_MS);
      }),
    ]);
  }
}