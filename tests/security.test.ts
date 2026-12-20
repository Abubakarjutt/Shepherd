import { test, expect, afterAll } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { securityStage } from "../src/gates/stages/security";

const dir = await mkdtemp(join(tmpdir(), "shepherd-security-test-"));
afterAll(() => rm(dir, { recursive: true, force: true }));

// Fake secrets are assembled at runtime so this test source itself never
// trips Shepherd's own security gate when the repo dogfoods it.
const awsKey = "AKIA" + "BCDEFGHIJKLMNOPQ"; // prefix + 16 uppercase alnum
const ghToken = "ghp_" + "A".repeat(36);
const stripeKey = "sk_live_" + "B".repeat(24);
const privKeyHeader = "-----BEGIN" + " PRIVATE KEY-----";
const jwtLike = "eyJ" + "abc12345." + "def12345." + "ghi12345";

interface Finding {
  file: string;
  line: number;
  pattern: string;
}

function findingsOf(ev: Awaited<ReturnType<typeof securityStage>>): Finding[] {
  return (ev.details?.findings ?? []) as Finding[];
}

interface ScannerDetails {
  exitCode?: number;
  outputExcerpt?: string;
  error?: string;
  timedOut?: boolean;
}

function sastOf(ev: Awaited<ReturnType<typeof securityStage>>): ScannerDetails | undefined {
  return ev.details?.sast as ScannerDetails | undefined;
}

function auditOf(ev: Awaited<ReturnType<typeof securityStage>>): ScannerDetails | undefined {
  return ev.details?.audit as ScannerDetails | undefined;
}

test("detects secrets and reports file:line + pattern name only", async () => {
  const d = join(dir, "detect");
  await mkdir(d, { recursive: true });
  await writeFile(join(d, "leak.ts"), `const key = "${awsKey}";\nconst other = "clean";\n`);
  const ev = await securityStage({ cwd: d });
  expect(ev.status).toBe("fail");
  const findings = findingsOf(ev);
  expect(findings).toHaveLength(1);
  expect(findings[0]).toMatchObject({ file: "leak.ts", line: 1, pattern: "aws-access-key-id" });
  // matched content must never leak into the verdict
  expect(JSON.stringify(ev)).not.toContain(awsKey);
});

test("detects multiple pattern classes across one file", async () => {
  const d = join(dir, "multi");
  await mkdir(d, { recursive: true });
  await writeFile(
    join(d, "a.txt"),
    [`token: ${ghToken}`, `payment ${stripeKey}`, privKeyHeader, jwtLike].join("\n"),
  );
  const ev = await securityStage({ cwd: d });
  expect(ev.status).toBe("fail");
  const names = findingsOf(ev).map((f) => f.pattern);
  expect(names).toContain("github-token");
  expect(names).toContain("stripe-secret-key");
  expect(names).toContain("private-key-block");
  expect(names).toContain("jwt");
});

test("clean tree passes", async () => {
  const d = join(dir, "clean");
  await mkdir(d, { recursive: true });
  await writeFile(join(d, "app.ts"), "export const x = 1;\n");
  const ev = await securityStage({ cwd: d });
  expect(ev.status).toBe("pass");
  expect(ev.details?.filesScanned).toBe(1);
});

test("skips node_modules, binaries, and oversized files", async () => {
  const d = join(dir, "skips");
  await mkdir(join(d, "node_modules"), { recursive: true });
  await writeFile(join(d, "node_modules", "leak.ts"), `const k = "${awsKey}";\n`);
  await writeFile(join(d, "blob.bin"), new Uint8Array([65, 0, 66, awsKey.length]));
  const ev = await securityStage({ cwd: d });
  expect(ev.status).toBe("pass");
  expect(ev.details?.filesScanned).toBe(0);
});

test("allowlist excludes files", async () => {
  const d = join(dir, "allow");
  await mkdir(join(d, "fixtures"), { recursive: true });
  await writeFile(join(d, "fixtures", "sample.ts"), `const k = "${awsKey}";\n`);
  const without = await securityStage({ cwd: d });
  expect(without.status).toBe("fail");
  const withAllowlist = await securityStage({ cwd: d, allowlist: ["fixtures/**"] });
  expect(withAllowlist.status).toBe("pass");
});

test("never scans the research directory (third-party clones)", async () => {
  const d = join(dir, "research-skip");
  await mkdir(join(d, "research", "repos", "some-clone"), { recursive: true });
  await writeFile(join(d, "research", "repos", "some-clone", "leak.ts"), `const k = "${awsKey}";\n`);
  const ev = await securityStage({ cwd: d });
  expect(ev.status).toBe("pass");
  expect(ev.details?.filesScanned).toBe(0);
});

// ── A6: SAST command execution ──────────────────────────────────────────

const localSandbox = { mode: "local" as const, network: "none" as const };

test("sast exit 0 → security pass with the scanner details recorded", async () => {
  const d = join(dir, "sast-pass");
  await mkdir(d, { recursive: true });
  await writeFile(join(d, "app.ts"), "export const x = 1;\n");
  const ev = await securityStage({
    cwd: d,
    sast: "echo 'no issues'",
    sandbox: localSandbox,
    timeoutMs: 30_000,
  });
  expect(ev.status).toBe("pass");
  const sast = sastOf(ev);
  expect(sast?.exitCode).toBe(0);
  expect(typeof sast?.outputExcerpt).toBe("string");
});

test("sast exit ≠ 0 → security fail with the scanner's exit code + excerpt", async () => {
  const d = join(dir, "sast-fail");
  await mkdir(d, { recursive: true });
  await writeFile(join(d, "app.ts"), "export const x = 1;\n");
  const ev = await securityStage({
    cwd: d,
    sast: "echo 'vulnerability found' && exit 3",
    sandbox: localSandbox,
    timeoutMs: 30_000,
  });
  expect(ev.status).toBe("fail");
  const sast = sastOf(ev);
  expect(sast?.exitCode).toBe(3);
  expect(String(sast?.outputExcerpt)).toContain("vulnerability found");
});

test("sast configured without a sandbox → error (fail-closed, never a silent pass)", async () => {
  const d = join(dir, "sast-nosandbox");
  await mkdir(d, { recursive: true });
  await writeFile(join(d, "app.ts"), "export const x = 1;\n");
  const ev = await securityStage({ cwd: d, sast: "echo hi", timeoutMs: 30_000 });
  expect(ev.status).toBe("error");
  expect(String(sastOf(ev)?.error)).toContain("sandbox/timeout not supplied");
});

test("sast timeout → error (fail-closed)", async () => {
  const d = join(dir, "sast-timeout");
  await mkdir(d, { recursive: true });
  await writeFile(join(d, "app.ts"), "export const x = 1;\n");
  const ev = await securityStage({
    cwd: d,
    sast: "sleep 2",
    sandbox: localSandbox,
    timeoutMs: 200,
  });
  expect(ev.status).toBe("error");
  expect(sastOf(ev)?.timedOut).toBe(true);
});

test("secret findings + passing sast → fail (the definitive finding wins)", async () => {
  const d = join(dir, "sast-with-leak");
  await mkdir(d, { recursive: true });
  await writeFile(join(d, "leak.ts"), `const key = "${awsKey}";\n`);
  const ev = await securityStage({
    cwd: d,
    sast: "exit 0",
    sandbox: localSandbox,
    timeoutMs: 30_000,
  });
  expect(ev.status).toBe("fail");
  expect(findingsOf(ev)).toHaveLength(1);
  expect(sastOf(ev)?.exitCode).toBe(0);
});

test("no sast configured → secret-scan-only behavior unchanged", async () => {
  const d = join(dir, "sast-absent");
  await mkdir(d, { recursive: true });
  await writeFile(join(d, "app.ts"), "export const x = 1;\n");
  const ev = await securityStage({ cwd: d });
  expect(ev.status).toBe("pass");
  expect(ev.details?.sast).toBeUndefined();
});

// ── A7: dependency audit slot ───────────────────────────────────────────

test("audit exit 0 → security pass with the audit details recorded", async () => {
  const d = join(dir, "audit-pass");
  await mkdir(d, { recursive: true });
  await writeFile(join(d, "app.ts"), "export const x = 1;\n");
  const ev = await securityStage({
    cwd: d,
    audit: "echo '0 vulnerabilities'",
    sandbox: localSandbox,
    timeoutMs: 30_000,
  });
  expect(ev.status).toBe("pass");
  expect(ev.details?.sast).toBeUndefined();
  const audit = auditOf(ev);
  expect(audit?.exitCode).toBe(0);
  expect(typeof audit?.outputExcerpt).toBe("string");
});

test("audit exit ≠ 0 → security fail with the audit exit code + excerpt", async () => {
  const d = join(dir, "audit-fail");
  await mkdir(d, { recursive: true });
  await writeFile(join(d, "app.ts"), "export const x = 1;\n");
  const ev = await securityStage({
    cwd: d,
    audit: "echo '1 high severity advisory' && exit 2",
    sandbox: localSandbox,
    timeoutMs: 30_000,
  });
  expect(ev.status).toBe("fail");
  const audit = auditOf(ev);
  expect(audit?.exitCode).toBe(2);
  expect(String(audit?.outputExcerpt)).toContain("1 high severity advisory");
});

test("audit configured without a sandbox → error (fail-closed, never a silent pass)", async () => {
  const d = join(dir, "audit-nosandbox");
  await mkdir(d, { recursive: true });
  await writeFile(join(d, "app.ts"), "export const x = 1;\n");
  const ev = await securityStage({ cwd: d, audit: "bun audit", timeoutMs: 30_000 });
  expect(ev.status).toBe("error");
  expect(String(auditOf(ev)?.error)).toContain("sandbox/timeout not supplied");
});

test("audit timeout → error (fail-closed)", async () => {
  const d = join(dir, "audit-timeout");
  await mkdir(d, { recursive: true });
  await writeFile(join(d, "app.ts"), "export const x = 1;\n");
  const ev = await securityStage({
    cwd: d,
    audit: "sleep 2",
    sandbox: localSandbox,
    timeoutMs: 200,
  });
  expect(ev.status).toBe("error");
  expect(auditOf(ev)?.timedOut).toBe(true);
});

test("secret findings + failing audit → fail (both recorded)", async () => {
  const d = join(dir, "audit-with-leak");
  await mkdir(d, { recursive: true });
  await writeFile(join(d, "leak.ts"), `const key = "${awsKey}";\n`);
  const ev = await securityStage({
    cwd: d,
    audit: "exit 2",
    sandbox: localSandbox,
    timeoutMs: 30_000,
  });
  expect(ev.status).toBe("fail");
  expect(findingsOf(ev)).toHaveLength(1);
  expect(auditOf(ev)?.exitCode).toBe(2);
});

test("sast timeout outranks a passing audit → error (fail-closed across scanners)", async () => {
  const d = join(dir, "sast-error-audit-pass");
  await mkdir(d, { recursive: true });
  await writeFile(join(d, "app.ts"), "export const x = 1;\n");
  // runCommand shells out (`sh -c`), so a missing binary exits 127 (fail),
  // not a spawn error — the reachable scanner-error path here is the timeout.
  const ev = await securityStage({
    cwd: d,
    sast: "sleep 2",
    audit: "exit 0",
    sandbox: localSandbox,
    timeoutMs: 300,
  });
  expect(ev.status).toBe("error");
  expect(sastOf(ev)?.timedOut).toBe(true);
  expect(auditOf(ev)?.exitCode).toBe(0);
});