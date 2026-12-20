/**
 * Runtime verification gate — verifies *running software*, not just the repo.
 *
 * Thesis implication 1 (research/analysis/llm-coding-thesis.md): "Treat passing
 * tests as evidence, not proof" — Tan's create-verification-skill launches the
 * app, drives it, observes it. This stage is the deterministic core of that:
 * launch the real app, wait for readiness, drive behavior probes, scan output
 * for runtime errors, and record the observed artifacts as evidence. No LLM in
 * the verification itself — generator/verifier separation is preserved.
 *
 * Protocol (fail-closed throughout):
 *   1. Guard: v1 requires sandbox.mode "local". Launching the app and probing
 *      it over localhost is the honest form; a docker throwaway container with
 *      network cut off cannot reach a launched app — refuse rather than skip.
 *   2. Launch the app as a background process in its own process group (so
 *      cleanup reaps the whole tree). Spawn failure → error.
 *   3. Readiness: poll an http endpoint (expected status) or a log marker until
 *      the deadline. Timeout → fail ("never became ready"); app exits before
 *      ready → fail (crashed at startup).
 *   4. Probes, in order — http (status + body substring) and/or command (exit
 *      code + output substring). First failure fails the gate (fail-fast: later
 *      probes against a broken app are noise). App exits mid-verification → fail.
 *   5. Observation: forbiddenLogPatterns — regexes matched against the captured
 *      app output; any match → fail (runtime errors during verification).
 *   6. Cleanup ALWAYS runs: SIGTERM to the process group, 2s grace, SIGKILL.
 *
 * Verdict mapping (design §4): readiness/probe/observation/crash failures →
 * fail (the app ran but misbehaved); launch/docker/config/overall-timeout →
 * error (verification could not run → needs-human). A runtime gate that could
 * not complete is never reported as pass.
 */

import { resolve } from "node:path";
import { EXCERPT_LIMIT, runCommand } from "../runner";
import type { RunResult } from "../runner";
import type { Evidence, RuntimeGateConfig, RuntimeProbe, SandboxConfig } from "../../types";

/** Readiness poll interval. */
const READY_POLL_MS = 250;
/** Observation buffer keeps the most recent ~256KB of app output. */
const OUTPUT_BUFFER_LIMIT = 256_000;
/** Grace between SIGTERM and SIGKILL during cleanup. */
const STOP_GRACE_MS = 2_000;
/** Hard cap on cleanup wait — stop() never hangs the gate. */
const STOP_CAP_MS = 4_000;
/** Default readiness deadline when neither ready.timeoutMs nor readyTimeoutMs is set. */
export const DEFAULT_READY_TIMEOUT_MS = 30_000;

/** One probe's observed result — the artifact the gate records. */
export interface ProbeOutcome {
  name: string;
  type: "http" | "command";
  status: "pass" | "fail";
  detail: string;
}

/**
 * A launched app process — the stage's process abstraction (injectable for
 * tests; the real implementation is launchApp below).
 */
export interface LaunchedApp {
  isRunning(): boolean;
  /** Recent captured output (stdout+stderr merged, bounded). */
  output(): string;
  /** Resolves when the process exits; null = killed by signal. */
  exited: Promise<number | null>;
  /** Terminate the app (process group: SIGTERM → grace → SIGKILL). Idempotent. */
  stop(): Promise<void>;
}

/** HTTP fetch abstraction for http readiness/probes (injectable for tests). */
export type HttpFetcher = (url: string) => Promise<{ status: number; body: string }>;

export const defaultHttpFetch: HttpFetcher = async (url) => {
  const res = await fetch(url);
  return { status: res.status, body: await res.text() };
};

export interface RuntimeStageOptions {
  config: RuntimeGateConfig;
  sandbox: SandboxConfig;
  /** Absolute path to the workspace root — the app launches here. */
  cwd: string;
  /** Overall budget (launch + readiness + probes), ms. */
  timeoutMs: number;
  /** Readiness deadline fallback; config.ready.timeoutMs wins when both set. */
  readyTimeoutMs?: number;
  /** Injectable app launcher (tests). */
  launch?: (command: string, cwd: string) => LaunchedApp;
  /** Injectable http fetcher (tests). */
  httpFetch?: HttpFetcher;
  /** Injectable command-probe runner (tests). */
  runProbe?: (command: string, timeoutMs: number) => Promise<RunResult>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

function tail(text: string): string {
  return text.length > EXCERPT_LIMIT ? text.slice(-EXCERPT_LIMIT) : text;
}

/** Incremental pipe drain into the bounded buffer — readPipe's one-shot
 *  Response.text() would block forever on a server that never exits. */
function drain(stream: unknown, append: (chunk: string) => void): void {
  if (!(stream instanceof ReadableStream)) return;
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
  void pump();
}

/**
 * Real launcher: `sh -c` in its own process group (detached), pipes drained
 * incrementally into a bounded buffer. The group kill in stop() reaps the whole
 * tree (sh + whatever it spawned), not just the shell.
 */
export function launchApp(command: string, cwd: string): LaunchedApp {
  const proc = Bun.spawn(["sh", "-c", command], {
    cwd: resolve(cwd),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });

  let buffer = "";
  let running = true;
  const append = (chunk: string): void => {
    buffer = (buffer + chunk).slice(-OUTPUT_BUFFER_LIMIT);
  };
  drain(proc.stdout, append);
  drain(proc.stderr, append);

  const exited = proc.exited.then((code) => {
    running = false;
    return code;
  });

  const stop = async (): Promise<void> => {
    if (!running) return;
    const killTree = (sig: "SIGTERM" | "SIGKILL"): void => {
      try {
        process.kill(-proc.pid, sig); // whole process group
      } catch {
        /* group already gone */
      }
      try {
        process.kill(proc.pid, sig); // belt-and-suspenders for the leader itself
      } catch {
        /* process already gone */
      }
    };
    killTree("SIGTERM");
    const grace = setTimeout(() => killTree("SIGKILL"), STOP_GRACE_MS);
    await Promise.race([proc.exited, sleep(STOP_CAP_MS)]);
    clearTimeout(grace);
  };

  return { isRunning: () => running, output: () => buffer, exited, stop };
}

export async function runtimeStage(opts: RuntimeStageOptions): Promise<Evidence> {
  const start = Date.now();
  const { config, sandbox, cwd } = opts;

  const errorEvidence = (reason: string): Evidence => ({
    stage: "runtime",
    status: "error",
    durationMs: Date.now() - start,
    details: { reason },
  });

  // 1. v1 guard — fail-closed, never silently skip.
  if (sandbox.mode !== "local") {
    return errorEvidence(
      `runtime gate requires sandbox.mode "local" (got "${sandbox.mode}") — launching and probing the app on the runner; the docker throwaway container cannot reach a launched app`,
    );
  }

  // 2. Config integrity — validation catches this at parse time; a hand-built
  //    config could slip through, and an enabled gate with nothing to run is
  //    an error, not a pass.
  if (config.launch === undefined || config.launch.trim() === "" || config.ready === undefined) {
    return errorEvidence("runtime gate enabled but launch/ready not configured");
  }
  // Capture as a local — property narrowing does not survive into closures.
  const ready = config.ready;

  // 3. Regex validation before any work — an invalid pattern is a config error.
  const compile = (source: string, where: string): RegExp | string => {
    try {
      return new RegExp(source);
    } catch (err) {
      return `${where}: invalid regex "${source}" (${err instanceof Error ? err.message : String(err)})`;
    }
  };
  const forbidden: { pattern: string; re: RegExp }[] = [];
  for (const pattern of config.forbiddenLogPatterns ?? []) {
    const compiled = compile(pattern, "forbiddenLogPatterns");
    if (typeof compiled === "string") return errorEvidence(compiled);
    forbidden.push({ pattern, re: compiled });
  }
  let readyLog: RegExp | undefined;
  if (ready.type === "log") {
    const compiled = compile(ready.pattern, "ready.pattern");
    if (typeof compiled === "string") return errorEvidence(compiled);
    readyLog = compiled;
  }

  const launch = opts.launch ?? launchApp;
  const httpFetch = opts.httpFetch ?? defaultHttpFetch;
  const runProbe =
    opts.runProbe ?? ((command, timeoutMs) => runCommand(command, { sandbox, timeoutMs, cwd }));

  // 4. Launch — spawn failure → error (nothing to clean up: the app never started).
  let app: LaunchedApp;
  try {
    app = launch(config.launch, cwd);
  } catch (err) {
    return errorEvidence(`failed to launch app: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Overall budget — a hanging readiness/probe is raced against this signal.
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOutSignal = new Promise<"timeout">((resolveSignal) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolveSignal("timeout");
    }, opts.timeoutMs);
  });

  const probes: ProbeOutcome[] = [];
  let readinessMs: number | undefined;
  let appExitCode: number | null | undefined;
  let status: "pass" | "fail" | "error" = "pass";
  let reason: string | undefined;

  try {
    // 5. Readiness — poll until ready, deadline, app exit, or overall timeout.
    const readyDescribe =
      ready.type === "http"
        ? `GET ${ready.url} → status ${ready.expectStatus ?? 200}`
        : `log marker /${ready.pattern}/`;
    const readyDeadline = Date.now() + (ready.timeoutMs ?? opts.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS);

    const checkReady = async (): Promise<boolean> => {
      if (ready.type === "log") {
        return readyLog !== undefined && readyLog.test(app.output());
      }
      try {
        const res = await Promise.race([httpFetch(ready.url), timedOutSignal]);
        if (res === "timeout") return false;
        return res.status === (ready.expectStatus ?? 200);
      } catch {
        return false; // connection refused while the app boots — keep polling
      }
    };

    const launchStart = Date.now();
    for (;;) {
      if (timedOut) break;
      if (!app.isRunning()) {
        appExitCode = await app.exited;
        status = "fail";
        reason = `app exited (exit code ${appExitCode ?? "signal"}) before becoming ready`;
        break;
      }
      if (await checkReady()) {
        readinessMs = Date.now() - launchStart;
        break;
      }
      if (Date.now() >= readyDeadline) {
        status = "fail";
        reason = `app never became ready within the deadline (${readyDescribe})`;
        break;
      }
      await sleep(READY_POLL_MS);
    }

    // 6. Behavioral probes — fail-fast; skipped when the app never came up.
    const runHttpProbe = async (
      probe: Extract<RuntimeProbe, { type: "http" }>,
      name: string,
    ): Promise<ProbeOutcome> => {
      try {
        const res = await Promise.race([httpFetch(probe.url), timedOutSignal]);
        if (res === "timeout") {
          return { name, type: "http", status: "fail", detail: "request did not complete within the overall timeout" };
        }
        const expectStatus = probe.expectStatus ?? 200;
        if (res.status !== expectStatus) {
          return { name, type: "http", status: "fail", detail: `expected status ${expectStatus}, got ${res.status}` };
        }
        if (probe.expectBodyContains !== undefined && !res.body.includes(probe.expectBodyContains)) {
          return { name, type: "http", status: "fail", detail: `body does not contain "${probe.expectBodyContains}"` };
        }
        return { name, type: "http", status: "pass", detail: `status ${res.status}` };
      } catch (err) {
        return { name, type: "http", status: "fail", detail: `request failed: ${err instanceof Error ? err.message : String(err)}` };
      }
    };

    const runCommandProbe = async (
      probe: Extract<RuntimeProbe, { type: "command" }>,
      name: string,
    ): Promise<ProbeOutcome> => {
      const remaining = Math.max(1, opts.timeoutMs - (Date.now() - start));
      const res = await runProbe(probe.command, remaining);
      if (res.error !== undefined) {
        return { name, type: "command", status: "fail", detail: `command runner error: ${res.error}` };
      }
      if (res.timedOut) {
        return { name, type: "command", status: "fail", detail: `command timed out after ${remaining}ms` };
      }
      const expectExitCode = probe.expectExitCode ?? 0;
      const output = `${res.stdout}${res.stderr}`;
      if (res.exitCode !== expectExitCode) {
        return { name, type: "command", status: "fail", detail: `expected exit code ${expectExitCode}, got ${res.exitCode ?? "signal"}` };
      }
      if (probe.expectOutputContains !== undefined && !output.includes(probe.expectOutputContains)) {
        return { name, type: "command", status: "fail", detail: `output does not contain "${probe.expectOutputContains}"` };
      }
      return { name, type: "command", status: "pass", detail: `exit code ${res.exitCode}` };
    };

    if (status === "pass") {
      for (const [index, probe] of (config.probes ?? []).entries()) {
        if (timedOut) break;
        if (!app.isRunning()) {
          appExitCode = await app.exited;
          status = "fail";
          reason = `app exited (exit code ${appExitCode ?? "signal"}) during verification`;
          break;
        }
        const name = probe.name ?? `${probe.type}-probe-${index + 1}`;
        const outcome =
          probe.type === "http" ? await runHttpProbe(probe, name) : await runCommandProbe(probe, name);
        probes.push(outcome);
        if (outcome.status === "fail") {
          status = "fail";
          reason = `probe "${name}" failed: ${outcome.detail}`;
          break; // fail-fast — later probes against a broken app are noise
        }
      }
    }

    // 7. Observation — forbidden patterns in the captured app output.
    if (status === "pass" && forbidden.length > 0) {
      const output = app.output();
      const matches = forbidden.filter(({ re }) => re.test(output)).map(({ pattern }) => pattern);
      if (matches.length > 0) {
        status = "fail";
        reason = `app output matched forbidden pattern(s) during verification: ${matches.join(", ")}`;
      }
    }

    // 8. Overall timeout — verification that could not complete is an error, never a pass.
    if (timedOut && status === "pass") {
      status = "error";
      reason = `runtime verification did not complete within ${opts.timeoutMs}ms`;
    }

    const details: Record<string, unknown> = {};
    if (readinessMs !== undefined) details.readinessMs = readinessMs;
    if (probes.length > 0) details.probes = probes;
    if (appExitCode !== undefined) details.appExitCode = appExitCode;
    if (reason !== undefined) details.reason = reason;

    return {
      stage: "runtime",
      status,
      durationMs: Date.now() - start,
      outputExcerpt: tail(app.output()),
      details,
    };
  } finally {
    // 9. Cleanup ALWAYS runs — the app never outlives the gate.
    if (timer !== undefined) clearTimeout(timer);
    await app.stop();
  }
}