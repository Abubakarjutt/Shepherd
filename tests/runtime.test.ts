/**
 * runtimeStage tests — the runtime verification gate driven through its
 * injected seams (app launcher, http fetcher, command-probe runner) for
 * deterministic verdict coverage, plus one real end-to-end run: a real
 * Bun.serve in-process, a real launchApp process group, real fetch, and
 * process-group cleanup verified by pid.
 *
 * Verdict contract under test: readiness/probe/observation/crash failures →
 * fail (the app ran but misbehaved); docker/launch/config/overall-timeout →
 * error (verification could not run → needs-human). A gate that could not
 * complete is never reported as pass.
 */

import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  runtimeStage,
  type LaunchedApp,
  type HttpFetcher,
  type RuntimeStageOptions,
} from "../src/gates/stages/runtime";
import type { RunResult } from "../src/gates/runner";
import type { Evidence, RuntimeGateConfig } from "../src/types";

const cleanDir = mkdtempSync(join(tmpdir(), "shepherd-runtime-"));
afterAll(() => rmSync(cleanDir, { recursive: true, force: true }));

const localSandbox = { mode: "local" as const, network: "none" as const };
const dockerSandbox = { mode: "docker" as const, network: "none" as const };
const httpReady = { type: "http" as const, url: "http://127.0.0.1:9999/health" };

function enabledConfig(overrides: Partial<RuntimeGateConfig> = {}): RuntimeGateConfig {
  return { enabled: true, launch: "bun run serve", ready: httpReady, ...overrides };
}

function runStage(config: RuntimeGateConfig, extra: Partial<RuntimeStageOptions> = {}): Promise<Evidence> {
  return runtimeStage({ config, sandbox: localSandbox, cwd: cleanDir, timeoutMs: 5000, ...extra });
}

/** Controllable fake app — the stage's process abstraction, test-driven. */
interface FakeAppHandle {
  app: LaunchedApp;
  state: { running: boolean; output: string; stopCalls: number };
  /** Simulate the app exiting (crash or clean) from the test side. */
  kill: (code: number | null) => void;
}

function fakeApp(opts: { output?: string; running?: boolean; exitCode?: number | null } = {}): FakeAppHandle {
  const state = { running: opts.running ?? true, output: opts.output ?? "", stopCalls: 0 };
  let resolveExited!: (code: number | null) => void;
  const exited = new Promise<number | null>((res) => {
    resolveExited = res;
    if (!state.running) res(opts.exitCode ?? null); // already exited before the stage started
  });
  const app: LaunchedApp = {
    isRunning: () => state.running,
    output: () => state.output,
    exited,
    stop: async () => {
      state.stopCalls++;
      state.running = false;
      resolveExited(opts.exitCode ?? null);
    },
  };
  const kill = (code: number | null): void => {
    state.running = false;
    resolveExited(code);
  };
  return { app, state, kill };
}

/**
 * Scripted http fetcher — each readiness/probe call consumes the next step;
 * the last step repeats once exhausted. An Error step throws (connection
 * refused / request failure).
 */
function scriptedFetch(steps: Array<{ status: number; body?: string } | Error>): HttpFetcher & { calls: () => number } {
  const counter = { calls: 0 };
  const fetch: HttpFetcher = async () => {
    const step = steps[Math.min(counter.calls, steps.length - 1)] as { status: number; body?: string } | Error;
    counter.calls++;
    if (step instanceof Error) throw step;
    return { status: step.status, body: step.body ?? "" };
  };
  return Object.assign(fetch, { calls: () => counter.calls });
}

function cmdResult(partial: Partial<RunResult> = {}): RunResult {
  return { ok: true, exitCode: 0, timedOut: false, durationMs: 5, output: "", stdout: "", stderr: "", ...partial };
}

// ── Fail-closed guards: error, never pass, never launch ─────────────────

test("docker sandbox → error fail-closed; the app is never launched", async () => {
  let launchCalls = 0;
  const fake = fakeApp();
  const ev = await runtimeStage({
    config: enabledConfig(),
    sandbox: dockerSandbox,
    cwd: cleanDir,
    timeoutMs: 5000,
    launch: () => {
      launchCalls++;
      return fake.app;
    },
  });
  expect(ev.stage).toBe("runtime");
  expect(ev.status).toBe("error");
  expect(String(ev.details?.reason)).toContain("sandbox.mode");
  expect(launchCalls).toBe(0);
  expect(fake.state.stopCalls).toBe(0); // nothing to clean up
});

test("enabled without launch/ready (hand-built config) → error, not a silent pass", async () => {
  let launchCalls = 0;
  const fake = fakeApp();
  const ev = await runStage({ enabled: true }, {
    launch: () => {
      launchCalls++;
      return fake.app;
    },
  });
  expect(ev.status).toBe("error");
  expect(String(ev.details?.reason)).toContain("launch/ready not configured");
  expect(launchCalls).toBe(0);
});

test("invalid readiness regex → error before any launch", async () => {
  let launchCalls = 0;
  const ev = await runStage(
    enabledConfig({ ready: { type: "log", pattern: "([" } }),
    { launch: () => { launchCalls++; return fakeApp().app; } },
  );
  expect(ev.status).toBe("error");
  expect(String(ev.details?.reason)).toContain("invalid regex");
  expect(launchCalls).toBe(0);
});

test("invalid forbidden pattern → error before any launch", async () => {
  let launchCalls = 0;
  const ev = await runStage(
    enabledConfig({ forbiddenLogPatterns: ["[bad"] }),
    { launch: () => { launchCalls++; return fakeApp().app; } },
  );
  expect(ev.status).toBe("error");
  expect(String(ev.details?.reason)).toContain("invalid regex");
  expect(launchCalls).toBe(0);
});

test("launch spawn failure → error (nothing to clean up)", async () => {
  const ev = await runStage(enabledConfig(), {
    launch: () => {
      throw new Error("ENOENT: sh");
    },
  });
  expect(ev.status).toBe("error");
  expect(String(ev.details?.reason)).toContain("failed to launch app");
  expect(String(ev.details?.reason)).toContain("ENOENT");
});

// ── Readiness: pass / deadline-fail / crash-fail ─────────────────────────

test("http readiness succeeds → pass with readinessMs, excerpt, and cleanup", async () => {
  const fake = fakeApp({ output: "booting...\nlistening on 9999\n" });
  const fetch = scriptedFetch([{ status: 200 }]);
  const ev = await runStage(enabledConfig(), { launch: () => fake.app, httpFetch: fetch });
  expect(ev.status).toBe("pass");
  expect(typeof ev.details?.readinessMs).toBe("number");
  expect(ev.outputExcerpt).toContain("listening on 9999");
  expect(fetch.calls()).toBe(1);
  expect(fake.state.stopCalls).toBe(1); // cleanup ALWAYS runs
});

test("http readiness never matches until the deadline → fail; probes are skipped", async () => {
  const fake = fakeApp();
  const fetch = scriptedFetch([{ status: 503 }]);
  const ev = await runStage(
    enabledConfig({
      ready: { type: "http", url: "http://127.0.0.1:9999/health", timeoutMs: 200 },
      probes: [{ type: "http", url: "http://127.0.0.1:9999/api" }],
    }),
    { launch: () => fake.app, httpFetch: fetch },
  );
  expect(ev.status).toBe("fail"); // the app ran but never came up — misbehaved, not "could not run"
  expect(String(ev.details?.reason)).toContain("never became ready");
  expect(String(ev.details?.reason)).toContain("http://127.0.0.1:9999/health");
  expect(ev.details?.probes).toBeUndefined(); // fail-fast: no probes against a dead app
  expect(fake.state.stopCalls).toBe(1);
});

test("log-marker readiness matches captured output → pass", async () => {
  const fake = fakeApp({ output: "starting\nserver ready\n" });
  const ev = await runStage(
    enabledConfig({ ready: { type: "log", pattern: "server ready" } }),
    { launch: () => fake.app },
  );
  expect(ev.status).toBe("pass");
  expect(typeof ev.details?.readinessMs).toBe("number");
  expect(fake.state.stopCalls).toBe(1);
});

test("app exits before becoming ready → fail with the exit code recorded", async () => {
  const fake = fakeApp({ running: false, exitCode: 1 }); // crashed at startup
  const ev = await runStage(enabledConfig(), { launch: () => fake.app, httpFetch: scriptedFetch([{ status: 200 }]) });
  expect(ev.status).toBe("fail");
  expect(String(ev.details?.reason)).toContain("before becoming ready");
  expect(ev.details?.appExitCode).toBe(1);
});

test("app exits mid-verification → fail with the exit code recorded", async () => {
  const fake = fakeApp();
  // Readiness succeeds, then the app dies before the first probe runs.
  const fetch: HttpFetcher = async () => {
    fake.kill(0);
    return { status: 200, body: "" };
  };
  const ev = await runStage(
    enabledConfig({ probes: [{ type: "http", url: "http://127.0.0.1:9999/api" }] }),
    { launch: () => fake.app, httpFetch: fetch },
  );
  expect(ev.status).toBe("fail");
  expect(String(ev.details?.reason)).toContain("during verification");
  expect(ev.details?.appExitCode).toBe(0);
});

// ── Behavioral probes ────────────────────────────────────────────────────

test("http probe status mismatch → fail; auto-named; cleanup ran", async () => {
  const fake = fakeApp();
  const fetch = scriptedFetch([{ status: 200 }, { status: 500 }]);
  const ev = await runStage(
    enabledConfig({ probes: [{ type: "http", url: "http://127.0.0.1:9999/api" }] }),
    { launch: () => fake.app, httpFetch: fetch },
  );
  expect(ev.status).toBe("fail");
  expect(String(ev.details?.reason)).toContain("http-probe-1");
  const probes = ev.details?.probes as Array<{ name: string; type: string; status: string; detail: string }>;
  expect(probes).toHaveLength(1);
  expect(probes[0]?.name).toBe("http-probe-1");
  expect(probes[0]?.status).toBe("fail");
  expect(probes[0]?.detail).toContain("expected status 200, got 500");
  expect(fake.state.stopCalls).toBe(1);
});

test("http probe body mismatch → fail with the missing substring named", async () => {
  const fake = fakeApp();
  const fetch = scriptedFetch([{ status: 200 }, { status: 200, body: "hello" }]);
  const ev = await runStage(
    enabledConfig({ probes: [{ type: "http", url: "http://127.0.0.1:9999/api", expectBodyContains: "world" }] }),
    { launch: () => fake.app, httpFetch: fetch },
  );
  expect(ev.status).toBe("fail");
  expect(String(ev.details?.reason)).toContain('body does not contain "world"');
});

test("http probe request failure → fail with the error detail", async () => {
  const fake = fakeApp();
  const fetch = scriptedFetch([{ status: 200 }, new Error("ECONNREFUSED")]);
  const ev = await runStage(
    enabledConfig({ probes: [{ type: "http", url: "http://127.0.0.1:9999/api" }] }),
    { launch: () => fake.app, httpFetch: fetch },
  );
  expect(ev.status).toBe("fail");
  expect(String(ev.details?.reason)).toContain("request failed: ECONNREFUSED");
});

test("probe failure is fail-fast — later probes never run", async () => {
  const fake = fakeApp();
  const fetch = scriptedFetch([{ status: 200 }, { status: 500 }, { status: 200 }]);
  const ev = await runStage(
    enabledConfig({
      probes: [
        { name: "first", type: "http", url: "http://127.0.0.1:9999/a" },
        { name: "second", type: "http", url: "http://127.0.0.1:9999/b" },
      ],
    }),
    { launch: () => fake.app, httpFetch: fetch },
  );
  expect(ev.status).toBe("fail");
  const probes = ev.details?.probes as Array<{ name: string }>;
  expect(probes).toHaveLength(1); // "second" is noise against a broken app
  expect(probes[0]?.name).toBe("first"); // named probes keep their name
});

test("command probe: exit code mismatch → fail", async () => {
  const fake = fakeApp();
  const ev = await runStage(
    enabledConfig({ probes: [{ type: "command", command: "pg_isready" }] }),
    { launch: () => fake.app, httpFetch: scriptedFetch([{ status: 200 }]), runProbe: async () => cmdResult({ ok: false, exitCode: 1 }) },
  );
  expect(ev.status).toBe("fail");
  expect(String(ev.details?.reason)).toContain("expected exit code 0, got 1");
});

test("command probe: output mismatch → fail", async () => {
  const fake = fakeApp();
  const ev = await runStage(
    enabledConfig({ probes: [{ type: "command", command: "check-db", expectOutputContains: "accepting" }] }),
    { launch: () => fake.app, httpFetch: scriptedFetch([{ status: 200 }]), runProbe: async () => cmdResult({ stdout: "refused" }) },
  );
  expect(ev.status).toBe("fail");
  expect(String(ev.details?.reason)).toContain('output does not contain "accepting"');
});

test("command probe: runner error → probe fail (the evidence shows what happened)", async () => {
  const fake = fakeApp();
  const ev = await runStage(
    enabledConfig({ probes: [{ type: "command", command: "x" }] }),
    { launch: () => fake.app, httpFetch: scriptedFetch([{ status: 200 }]), runProbe: async () => cmdResult({ ok: false, exitCode: null, output: "", error: "spawn failed" }) },
  );
  expect(ev.status).toBe("fail");
  expect(String(ev.details?.reason)).toContain("command runner error: spawn failed");
});

test("command probe: timeout → fail", async () => {
  const fake = fakeApp();
  const ev = await runStage(
    enabledConfig({ probes: [{ type: "command", command: "slow-check" }] }),
    { launch: () => fake.app, httpFetch: scriptedFetch([{ status: 200 }]), runProbe: async () => cmdResult({ timedOut: true }) },
  );
  expect(ev.status).toBe("fail");
  expect(String(ev.details?.reason)).toContain("timed out");
});

test("all probes pass → pass with the probe artifacts recorded", async () => {
  const fake = fakeApp();
  const fetch = scriptedFetch([{ status: 200 }, { status: 200, body: "ok" }]);
  const ev = await runStage(
    enabledConfig({
      probes: [
        { type: "http", url: "http://127.0.0.1:9999/api", expectBodyContains: "ok" },
        { name: "db", type: "command", command: "pg_isready", expectExitCode: 0 },
      ],
    }),
    { launch: () => fake.app, httpFetch: fetch, runProbe: async () => cmdResult() },
  );
  expect(ev.status).toBe("pass");
  const probes = ev.details?.probes as Array<{ name: string; status: string }>;
  expect(probes).toHaveLength(2);
  expect(probes.map((p) => p.status)).toEqual(["pass", "pass"]);
  expect(probes[1]?.name).toBe("db");
});

// ── Observation + overall budget ─────────────────────────────────────────

test("forbidden pattern in app output → fail naming the pattern", async () => {
  const fake = fakeApp({ output: "listening\nUncaughtException: boom\n" });
  const ev = await runStage(
    enabledConfig({ forbiddenLogPatterns: ["UncaughtException"] }),
    { launch: () => fake.app, httpFetch: scriptedFetch([{ status: 200 }]) },
  );
  expect(ev.status).toBe("fail");
  expect(String(ev.details?.reason)).toContain("UncaughtException");
  expect(fake.state.stopCalls).toBe(1);
});

test("overall timeout with verification incomplete → error, never pass", async () => {
  const fake = fakeApp();
  const hanging: HttpFetcher = () => new Promise(() => {}); // never settles — raced against the budget
  const ev = await runStage(enabledConfig(), { launch: () => fake.app, httpFetch: hanging, timeoutMs: 300 });
  expect(ev.status).toBe("error");
  expect(String(ev.details?.reason)).toContain("did not complete within 300ms");
  expect(fake.state.stopCalls).toBe(1);
});

// ── Real end-to-end: real launcher, real fetch, real process-group kill ──

test("e2e: launch a real process group, readiness via log marker, probe via real fetch, reap the tree", async () => {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response("ok"),
  });
  const pidFile = join(cleanDir, "sleep.pid");
  try {
    // The launched app: prints a readiness marker, backgrounds a sleep (so the
    // process group has more than the shell), and waits — it must be reaped.
    const ev = await runtimeStage({
      config: {
        enabled: true,
        launch: `echo server-up; sleep 5 & echo $! > '${pidFile}'; wait`,
        ready: { type: "log", pattern: "server-up" },
        probes: [{ type: "http", url: `http://127.0.0.1:${server.port}/`, expectBodyContains: "ok" }],
        forbiddenLogPatterns: ["UncaughtException"],
      },
      sandbox: localSandbox,
      cwd: cleanDir,
      timeoutMs: 10_000,
      readyTimeoutMs: 5_000,
      // Real launchApp + real defaultHttpFetch — no injection here.
    });
    expect(ev.status).toBe("pass");
    expect(ev.outputExcerpt).toContain("server-up");
    const probes = ev.details?.probes as Array<{ name: string; status: string; detail: string }>;
    expect(probes).toHaveLength(1);
    expect(probes[0]?.status).toBe("pass");
    expect(probes[0]?.detail).toContain("status 200");

    // Cleanup reaped the whole process group: the backgrounded sleep is gone.
    const sleepPid = Number(await Bun.file(pidFile).text());
    expect(sleepPid).toBeGreaterThan(0);
    let dead = false;
    for (let i = 0; i < 20 && !dead; i++) {
      try {
        process.kill(sleepPid, 0); // signal 0 = existence check
      } catch {
        dead = true;
        break;
      }
      await new Promise((done) => setTimeout(done, 100));
    }
    expect(dead).toBe(true);
  } finally {
    server.stop(true);
  }
});