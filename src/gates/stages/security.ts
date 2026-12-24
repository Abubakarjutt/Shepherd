/**
 * G2 — secret detection gate (+ optional SAST / dependency audit).
 *
 * Conservative, high-signal patterns only (false positives erode trust in a
 * blocking gate). Findings report file:line + pattern NAME only — the matched
 * content is never echoed into the verdict, logs, or check output.
 *
 * When `gates.security.sast` or `gates.security.audit` is configured, the
 * scanner command also runs under the sandbox after the secret scan; its
 * outcome is folded into the stage verdict (exit ≠ 0 → fail; spawn error /
 * timeout → error, fail-closed → needs-human). The scanner's truncated output
 * excerpt is recorded in details (details.sast / details.audit).
 */

import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import type { Dirent } from "node:fs";
import type { Evidence, SandboxConfig } from "../../types";
import { runCommand } from "../runner";

export interface SecretFinding {
  file: string;
  line: number;
  pattern: string;
}

export interface SecurityStageOptions {
  cwd: string;
  allowlist?: string[];
  /**
   * SAST command to run under the sandbox after the secret scan (optional).
   * When set, the scanner's exit code participates in the stage verdict:
   * exit ≠ 0 → fail, spawn error / timeout → error (fail-closed → needs-human).
   */
  sast?: string;
  /**
   * Dependency audit command (A7) — same slot shape as `sast`: runs under the
   * sandbox after the secret scan; exit ≠ 0 → fail, spawn error / timeout →
   * error (fail-closed → needs-human). Recorded in details.audit.
   */
  audit?: string;
  /** Sandbox for scanner runs — required when `sast` or `audit` is set. */
  sandbox?: SandboxConfig;
  /** Scanner timeout (ms) — required when `sast` or `audit` is set. */
  timeoutMs?: number;
}

const SECRET_PATTERNS: ReadonlyArray<{ name: string; re: RegExp }> = [
  { name: "aws-access-key-id", re: /\b(?:AKIA|ASIA|ABIA|ACCA|AIDA|AROA|ANPA|ANVA|ASCA)[0-9A-Z]{16}\b/ },
  { name: "google-api-key", re: /\bAIza[0-9A-Za-z\-_]{35}\b/ },
  { name: "stripe-secret-key", re: /\b(?:sk|rk|pk)_(?:live|test)_[0-9a-zA-Z]{16,}\b/ },
  { name: "slack-token", re: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/ },
  { name: "github-token", re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
  { name: "npm-access-token", re: /\bnpm_[A-Za-z0-9]{36,}\b/ },
  { name: "anthropic-api-key", re: /\bsk-ant-[A-Za-z0-9\-_]{20,}\b/ },
  { name: "openai-api-key", re: /\bsk-[A-Za-z0-9\-_]{20,}\b/ },
  { name: "private-key-block", re: /-----BEGIN\s+(?:RSA\s+|DSA\s+|EC\s+|OPENSSH\s+|PGP\s+)?PRIVATE\s+KEY-----/ },
  {
    name: "slack-webhook-url",
    re: /https:\/\/hooks\.slack\.com\/services\/T[0-9A-Za-z_]+\/B[0-9A-Za-z_]+\/[0-9A-Za-z_]+/,
  },
  { name: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/ },
  {
    name: "generic-secret-assignment",
    re: /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token)["']?\s*[:=]\s*["'][A-Za-z0-9\-_+/=]{16,}["']/,
  },
];

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".next",
  ".nuxt",
  "vendor",
  "__pycache__",
  ".venv",
  "venv",
  "target",
  ".shepherd",
  "research", // third-party clones under research/repos must never be scanned
]);

const MAX_FILE_BYTES = 20_000_000;
const MAX_DEPTH = 12;
const MAX_FINDINGS = 50;

/** Yields ABSOLUTE paths of scannable files; the caller relativizes. */
async function* walkFiles(dir: string, depth = 0): AsyncGenerator<string> {
  if (depth > MAX_DEPTH) return;
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      yield* walkFiles(join(dir, entry.name), depth + 1);
    } else if (entry.isFile()) {
      yield join(dir, entry.name);
    }
  }
}

/**
 * The walk skips build-output and vendor directories, but whatever git tracks
 * ships with the PR — list it so committed files there are scanned too.
 */
function trackedFiles(cwd: string): string[] {
  try {
    const proc = Bun.spawnSync(["git", "ls-files", "-z"], { cwd, stderr: "ignore" });
    if (proc.exitCode !== 0) return [];
    return proc.stdout.toString().split("\0").filter((p) => p !== "");
  } catch {
    return [];
  }
}

/** Walked files plus tracked files, each once. */
async function* scanTargets(cwd: string): AsyncGenerator<{ abs: string; tracked: boolean }> {
  const tracked = new Set(trackedFiles(cwd).map((rel) => join(cwd, rel)));
  const seen = new Set<string>();
  for await (const abs of walkFiles(cwd)) {
    seen.add(abs);
    yield { abs, tracked: tracked.has(abs) };
  }
  for (const abs of tracked) {
    if (seen.has(abs)) continue;
    // Deleted-but-tracked paths and submodule directories are not files.
    if (await Bun.file(abs).exists()) yield { abs, tracked: true };
  }
}

/** Outcome of one scanner run (sast / audit) folded into the security verdict. */
interface ScannerOutcome {
  /** Spawn error / timeout / missing sandbox → the stage is incomplete (error, fail-closed). */
  error: string | undefined;
  /** Scanner ran and exited non-zero → definitive fail. */
  failed: boolean;
  details: Record<string, unknown> | undefined;
}

/**
 * Run one configured scanner command under the sandbox. Fail-closed: if the
 * scanner cannot run (spawn error / timeout, or a hand-built call missing its
 * sandbox), that is an `error` — never a silent pass. The runner already
 * truncates merged output to EXCERPT_LIMIT chars, so the excerpt stays bounded.
 */
async function runScanner(
  name: "sast" | "audit",
  cmd: string | undefined,
  opts: { sandbox?: SandboxConfig; timeoutMs?: number; cwd: string },
): Promise<ScannerOutcome> {
  const trimmed = cmd?.trim();
  if (trimmed === undefined || trimmed === "") return { error: undefined, failed: false, details: undefined };
  if (opts.sandbox === undefined || opts.timeoutMs === undefined) {
    // The pipeline always supplies sandbox + timeout when a scanner is configured;
    // a hand-built call that omits them must fail closed rather than skip.
    const error = `${name} configured but sandbox/timeout not supplied to the security stage`;
    return { error, failed: false, details: { error } };
  }
  const res = await runCommand(trimmed, {
    sandbox: opts.sandbox,
    timeoutMs: opts.timeoutMs,
    cwd: opts.cwd,
  });
  if (!res.ok) return { error: res.error, failed: false, details: { error: res.error } };
  if (res.timedOut) {
    return {
      error: `${name} command timed out after ${opts.timeoutMs}ms`,
      failed: false,
      details: { timedOut: true, outputExcerpt: res.output },
    };
  }
  if (res.exitCode !== 0) {
    return { error: undefined, failed: true, details: { exitCode: res.exitCode, outputExcerpt: res.output } };
  }
  return { error: undefined, failed: false, details: { exitCode: 0, outputExcerpt: res.output } };
}

export async function securityStage(opts: SecurityStageOptions): Promise<Evidence> {
  const start = Date.now();
  const findings: SecretFinding[] = [];
  const unscanned: string[] = [];
  let filesScanned = 0;
  let truncated = false;
  const allowGlobs = (opts.allowlist ?? []).map((p) => new Bun.Glob(p));

  for await (const { abs, tracked } of scanTargets(opts.cwd)) {
    const rel = relative(opts.cwd, abs);
    if (allowGlobs.some((g) => g.match(rel))) continue;
    const file = Bun.file(abs);
    if (file.size > MAX_FILE_BYTES) {
      unscanned.push(rel);
      continue;
    }
    let buf: Uint8Array;
    try {
      buf = new Uint8Array(await file.arrayBuffer());
    } catch {
      continue;
    }
    // Untracked binaries are build output; a tracked one ships with the PR.
    if (!tracked && buf.subarray(0, 8192).includes(0)) continue;
    filesScanned++;

    const text = new TextDecoder().decode(buf);
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line) continue;
      for (const p of SECRET_PATTERNS) {
        if (p.re.test(line)) {
          if (findings.length >= MAX_FINDINGS) {
            truncated = true;
          } else {
            findings.push({ file: rel, line: i + 1, pattern: p.name });
          }
          break;
        }
      }
      if (truncated) break;
    }
    if (truncated) break;
  }

  // ── Optional scanners (SAST / dependency audit) under the sandbox ──
  const sast = await runScanner("sast", opts.sast, opts);
  const audit = await runScanner("audit", opts.audit, opts);

  // Verdict: an incomplete scanner routes to needs-human (error); otherwise any
  // secret finding or a failing scanner is a definitive fail; else pass.
  let status: Evidence["status"];
  if (sast.error !== undefined || audit.error !== undefined) status = "error";
  else if (findings.length > 0 || sast.failed || audit.failed) status = "fail";
  // A file too large to scan leaves the stage incomplete — never a silent pass.
  else if (unscanned.length > 0) status = "error";
  else status = "pass";

  return {
    stage: "security",
    status,
    durationMs: Date.now() - start,
    details: {
      ...(unscanned.length > 0 ? { unscanned } : {}),
      filesScanned,
      patternsChecked: SECRET_PATTERNS.length,
      findings,
      truncated,
      ...(sast.details !== undefined ? { sast: sast.details } : {}),
      ...(audit.details !== undefined ? { audit: audit.details } : {}),
    },
  };
}