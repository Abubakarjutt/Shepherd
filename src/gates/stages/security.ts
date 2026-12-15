/**
 * G2 — secret detection gate.
 *
 * Conservative, high-signal patterns only (false positives erode trust in a
 * blocking gate). Findings report file:line + pattern NAME only — the matched
 * content is never echoed into the verdict, logs, or check output.
 */

import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import type { Dirent } from "node:fs";
import type { Evidence } from "../../types";

export interface SecretFinding {
  file: string;
  line: number;
  pattern: string;
}

export interface SecurityStageOptions {
  cwd: string;
  allowlist?: string[];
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

const MAX_FILE_BYTES = 1_000_000;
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

function isBinary(buf: Uint8Array): boolean {
  const probe = buf.subarray(0, Math.min(buf.length, 8192));
  return probe.includes(0);
}

export async function securityStage(opts: SecurityStageOptions): Promise<Evidence> {
  const start = Date.now();
  const findings: SecretFinding[] = [];
  let filesScanned = 0;
  let truncated = false;
  const allowGlobs = (opts.allowlist ?? []).map((p) => new Bun.Glob(p));

  for await (const abs of walkFiles(opts.cwd)) {
    const rel = relative(opts.cwd, abs);
    if (allowGlobs.some((g) => g.match(rel))) continue;
    const file = Bun.file(abs);
    if (file.size > MAX_FILE_BYTES) continue;
    let buf: Uint8Array;
    try {
      buf = new Uint8Array(await file.arrayBuffer());
    } catch {
      continue;
    }
    if (isBinary(buf)) continue;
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

  const status = findings.length > 0 ? "fail" : "pass";
  return {
    stage: "security",
    status,
    durationMs: Date.now() - start,
    details: {
      filesScanned,
      patternsChecked: SECRET_PATTERNS.length,
      findings,
      truncated,
    },
  };
}