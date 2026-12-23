import { test, expect } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "../src/gates/runner";
import { seatbeltArgv, seatbeltAvailable, seatbeltProfile } from "../src/gates/seatbelt";
import type { SandboxConfig } from "../src/types";

const seatbeltNone: SandboxConfig = { mode: "seatbelt", network: "none" };
const seatbeltAllow: SandboxConfig = { mode: "seatbelt", network: "allow" };

const isMac = process.platform === "darwin";

// ── Pure profile generator (platform-independent) ────────────────────────

test("profile: version header", () => {
  expect(seatbeltProfile("/fake/root", "none").startsWith("(version 1)")).toBe(true);
});

test("profile: allow-default baseline precedes every deny rule", () => {
  const lines = seatbeltProfile("/fake/root", "none").split("\n");
  const allowIdx = lines.findIndex((l) => l === "(allow default)");
  expect(allowIdx).toBeGreaterThanOrEqual(0);
  lines.forEach((l, i) => {
    if (l.startsWith("(deny")) expect(i).toBeGreaterThan(allowIdx);
  });
});

test("profile: network=none denies all network ops; network=allow does not", () => {
  expect(seatbeltProfile("/fake/root", "none")).toContain("(deny network*)");
  expect(seatbeltProfile("/fake/root", "allow")).not.toContain("network");
});

test("profile: write confinement lists root verbatim plus all four temp-path forms", () => {
  expect(seatbeltProfile("/fake/root", "none")).toContain(
    '(deny file-write* (require-not (subpath "/fake/root" "/tmp" "/private/tmp" "/private/var/folders" "/var/folders")))',
  );
});

test("profile: /dev/null + /dev/tty allow comes AFTER the write deny (last-match-wins order pin)", () => {
  const lines = seatbeltProfile("/fake/root", "none").split("\n");
  const denyIdx = lines.findIndex((l) => l.startsWith("(deny file-write*"));
  const allowIdx = lines.findIndex(
    (l) => l === '(allow file-write* (literal "/dev/null") (literal "/dev/tty"))',
  );
  expect(denyIdx).toBeGreaterThanOrEqual(0);
  expect(allowIdx).toBeGreaterThan(denyIdx);
});

test("profile: deterministic — same input yields the identical string", () => {
  expect(seatbeltProfile("/fake/root", "none")).toBe(seatbeltProfile("/fake/root", "none"));
  expect(seatbeltProfile("/fake/root", "allow")).toBe(seatbeltProfile("/fake/root", "allow"));
  expect(seatbeltProfile("/fake/root", "none")).not.toBe(seatbeltProfile("/fake/root", "allow"));
});

test("seatbeltArgv: exact shape", () => {
  expect(seatbeltArgv("PROFILE", "echo hi")).toEqual(["sandbox-exec", "-p", "PROFILE", "sh", "-c", "echo hi"]);
});

test("seatbeltAvailable tracks the platform", () => {
  expect(seatbeltAvailable()).toBe(process.platform === "darwin");
});

// ── macOS-gated execution tests (fresh tmpdir fixture per writing test) ──

test.skipIf(!isMac)("seatbelt: command runs and stdout is captured", async () => {
  const ws = mkdtempSync(join(tmpdir(), "shepherd-seatbelt-run-"));
  try {
    const res = await runCommand("echo hello", { sandbox: seatbeltNone, timeoutMs: 10_000, cwd: ws });
    expect(res.ok).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("hello");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test.skipIf(!isMac)("seatbelt: workspace write succeeds (realpath'd profile matches symlink-form access)", async () => {
  const ws = mkdtempSync(join(tmpdir(), "shepherd-seatbelt-write-"));
  try {
    const res = await runCommand("echo x > inside.txt && cat inside.txt", {
      sandbox: seatbeltNone,
      timeoutMs: 10_000,
      cwd: ws,
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("x");
    // The fixture dir is the symlink-form tmpdir path; Seatbelt resolves
    // symlinks before matching, so the kernel-resolved path matches the
    // profile's realpath'd root (assert via realpathSync per the pattern).
    expect(existsSync(join(realpathSync(ws), "inside.txt"))).toBe(true);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test.skipIf(!isMac)("seatbelt: writes outside the workspace ($HOME) are denied", async () => {
  const ws = mkdtempSync(join(tmpdir(), "shepherd-seatbelt-home-"));
  const probe = join(homedir(), `shepherd-seatbelt-probe-${Date.now()}.txt`);
  try {
    const res = await runCommand(`echo x > "${probe}"`, { sandbox: seatbeltNone, timeoutMs: 10_000, cwd: ws });
    // The denial IS the assertion: non-zero exit, file absent — nothing written.
    expect(res.exitCode).not.toBe(0);
    expect(existsSync(probe)).toBe(false);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(probe, { force: true }); // defensive cleanup — nothing should exist
  }
});

test.skipIf(!isMac)("seatbelt: temp-dir write succeeds", async () => {
  const ws = mkdtempSync(join(tmpdir(), "shepherd-seatbelt-tmp-"));
  const probe = join(tmpdir(), `shepherd-seatbelt-tmp-probe-${Date.now()}.txt`);
  try {
    const res = await runCommand(`echo x > "${probe}"`, { sandbox: seatbeltNone, timeoutMs: 10_000, cwd: ws });
    expect(res.exitCode).toBe(0);
    expect(existsSync(realpathSync(probe))).toBe(true);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(probe, { force: true });
  }
});

test.skipIf(!isMac)("seatbelt: /dev/null write exits 0", async () => {
  const ws = mkdtempSync(join(tmpdir(), "shepherd-seatbelt-devnull-"));
  try {
    const res = await runCommand("echo x > /dev/null && echo ok", { sandbox: seatbeltNone, timeoutMs: 10_000, cwd: ws });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("ok");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// Loopback discriminator: a LIVE listener runs in the (unsandboxed) test
// process, so CONNECTED proves the connect went through and ERR proves it was
// cut — no "nothing listening" ambiguity. Note: bun's node:net maps a
// sandbox-denied connect to ECONNREFUSED rather than the true EPERM (verified:
// a raw python probe under the same profile reports EPERM, and the denial is
// observable at the socket level), so the EPERM-vs-ECONNREFUSED split is not
// observable through bun — the live listener is the robust equivalent.
async function startListener(): Promise<{ port: number; server: Server }> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("listener address unavailable");
  return { port: addr.port, server };
}

function loopbackProbe(port: number): string {
  return `const net = require("node:net"); const s = net.connect(${port}, "127.0.0.1", () => { console.log("CONNECTED"); s.end(); }); s.on("error", (e) => { console.log("ERR:" + e.code); });`;
}

test.skipIf(!isMac)("seatbelt network=none: loopback connect to a live listener is cut", async () => {
  const ws = mkdtempSync(join(tmpdir(), "shepherd-seatbelt-net-cut-"));
  const { port, server } = await startListener();
  try {
    const res = await runCommand(`bun -e '${loopbackProbe(port)}'`, {
      sandbox: seatbeltNone,
      timeoutMs: 20_000,
      cwd: ws,
    });
    expect(res.stdout).toContain("ERR:");
    expect(res.stdout).not.toContain("CONNECTED");
  } finally {
    server.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test.skipIf(!isMac)("seatbelt network=allow: loopback connect reaches a live listener", async () => {
  const ws = mkdtempSync(join(tmpdir(), "shepherd-seatbelt-net-allow-"));
  const { port, server } = await startListener();
  try {
    const res = await runCommand(`bun -e '${loopbackProbe(port)}'`, {
      sandbox: seatbeltAllow,
      timeoutMs: 20_000,
      cwd: ws,
    });
    expect(res.stdout).toContain("CONNECTED");
  } finally {
    server.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test.skipIf(!isMac)("seatbelt: nonzero exit code propagates", async () => {
  const ws = mkdtempSync(join(tmpdir(), "shepherd-seatbelt-exit-"));
  try {
    const res = await runCommand("exit 3", { sandbox: seatbeltNone, timeoutMs: 10_000, cwd: ws });
    expect(res.exitCode).toBe(3);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test.skipIf(!isMac)("seatbelt: stdin passthrough", async () => {
  const ws = mkdtempSync(join(tmpdir(), "shepherd-seatbelt-stdin-"));
  try {
    const res = await runCommand("cat", { sandbox: seatbeltNone, timeoutMs: 10_000, cwd: ws, stdinData: "piped" });
    expect(res.stdout).toContain("piped");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test.skipIf(!isMac)("seatbelt: timeout kills the whole tree through sandbox-exec", async () => {
  const ws = mkdtempSync(join(tmpdir(), "shepherd-seatbelt-timeout-"));
  try {
    const res = await runCommand("sleep 30", { sandbox: seatbeltNone, timeoutMs: 500, cwd: ws });
    expect(res.timedOut).toBe(true);
    expect(res.exitCode).toBeNull();
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test.skipIf(!isMac)("seatbelt: stderr is captured", async () => {
  const ws = mkdtempSync(join(tmpdir(), "shepherd-seatbelt-stderr-"));
  try {
    const res = await runCommand("echo oops >&2", { sandbox: seatbeltNone, timeoutMs: 10_000, cwd: ws });
    expect(res.stderr).toContain("oops");
    expect(res.output).toContain("oops");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ── Linux-gated: the honest platform-guard error ─────────────────────────

test.skipIf(isMac)("seatbelt on a non-macOS runner: honest error, never a fabricated run", async () => {
  const ws = mkdtempSync(join(tmpdir(), "shepherd-seatbelt-linux-"));
  try {
    const res = await runCommand("echo hi", { sandbox: seatbeltNone, timeoutMs: 10_000, cwd: ws });
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBeNull();
    expect(res.timedOut).toBe(false);
    expect(res.output).toBe("");
    expect(res.error).toContain("seatbelt");
    expect(res.error).toContain("not macOS");
    expect(res.error).toContain("sandbox-exec");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});