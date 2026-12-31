/**
 * Property-generation stage tests — verdict mapping, property/violation shape
 * validation, JSON parsing, and provider-resolution failure paths. ALL provider
 * calls go through MockProvider; the suite makes ZERO live API calls
 * (resolveProvider only constructs a client, and the failing-resolution tests
 * never reach one). The stage never executes generated tests — these tests only
 * assert the drafted properties/violations ride in details.
 */

import { test, expect, afterAll, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { propertyGenStage } from "../src/gates/stages/propertygen";
import { defaultConfig } from "../src/config";
import type { ShepherdConfig } from "../src/types";
import { ProviderError } from "../src/providers";
import { MockProvider, mockMessage } from "./mockProvider";

const TEST_KEY_ENV = "SHEPHERD_PROPERTYGEN_TEST_KEY";
afterAll(() => {
  delete process.env[TEST_KEY_ENV];
});
afterEach(() => {
  delete process.env[TEST_KEY_ENV];
});

const tempDirs: string[] = [];
afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed (${code}): ${stderr.trim()}`);
  return stdout;
}

/** Repo on `main`: base commit, then a HEAD commit changing a.txt. */
async function makeRepo(): Promise<{ dir: string; baseSha: string; headSha: string }> {
  const dir = mkdtempSync(join(tmpdir(), "shepherd-propertygen-"));
  tempDirs.push(dir);
  await git(dir, "init", "-b", "main");
  await git(dir, "config", "user.email", "shepherd@test.local");
  await git(dir, "config", "user.name", "Shepherd Test");
  await git(dir, "config", "commit.gpgsign", "false");
  writeFileSync(join(dir, "a.txt"), "L1\nL2\nL3\n");
  await git(dir, "add", ".");
  await git(dir, "commit", "-m", "base");
  const baseSha = (await git(dir, "rev-parse", "HEAD")).trim();
  writeFileSync(join(dir, "a.txt"), "L1\nX2 CHANGED\nL3\n");
  await git(dir, "add", ".");
  await git(dir, "commit", "-m", "change");
  const headSha = (await git(dir, "rev-parse", "HEAD")).trim();
  return { dir, baseSha, headSha };
}

/** A JSON property-generation response as the model's text content. */
function propMessage(verdict: string, extra: Record<string, unknown> = {}) {
  return mockMessage({
    content: [
      {
        type: "text",
        text: JSON.stringify({ verdict, summary: "prop summary", ...extra }),
        citations: null,
      },
    ],
  });
}

function baseConfig(overrides: Partial<ShepherdConfig> = {}): ShepherdConfig {
  return { ...defaultConfig(), ...overrides };
}

// ── Verdict mapping ──────────────────────────────────────────────────────

test("verdict pass → pass evidence carrying properties in details", async () => {
  const { dir, baseSha } = await makeRepo();
  const provider = new MockProvider();
  provider.enqueue(
    propMessage("pass", {
      properties: [{ name: "roundtrip", invariant: "parse(serialize(x)) === x", test: "property test" }],
    }),
  );
  const ev = await propertyGenStage({ config: baseConfig(), cwd: dir, baseRef: baseSha, provider });
  expect(ev.status).toBe("pass");
  expect(ev.details?.verdict).toBe("pass");
  expect(ev.details?.provider).toBe("mock");
  expect(ev.details?.changedFiles).toBe(1);
  expect(ev.details?.truncated).toBe(false);
  expect(ev.details?.stopReason).toBe("end_turn");
  expect(JSON.stringify(ev.details?.properties)).toContain("roundtrip");

  // One model call, no tools, JSON contract in the system prompt.
  expect(provider.stepCalls.length).toBe(1);
  const call = provider.stepCalls[0]!;
  expect(call.tools).toEqual([]);
  expect(call.system).toContain("ONLY a JSON object");
  expect(call.system).toContain("Study the pull request diff and draft");
  expect(call.system).toContain("<number or null>");
  expect(call.system).toContain("property and detail");
  expect(call.system).toContain("properties and judge");
  expect(call.messages.length).toBe(1);
  expect(String(call.messages[0]?.content)).toContain("diff --git a/a.txt b/a.txt");
});

test("verdict fail → fail evidence naming violations, summary as outputExcerpt", async () => {
  const { dir, baseSha } = await makeRepo();
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            verdict: "fail",
            summary: "empty-input case breaks the length invariant",
            properties: [{ name: "length", invariant: "len(out) >= len(in)" }],
            violations: [{ file: "src/x.ts", line: 10, property: "length", detail: "empty input yields empty output" }],
          }),
          citations: null,
        },
      ],
    }),
  );
  const ev = await propertyGenStage({ config: baseConfig(), cwd: dir, baseRef: baseSha, provider });
  expect(ev.status).toBe("fail");
  expect(ev.outputExcerpt).toBe("empty-input case breaks the length invariant");
  expect(ev.details?.verdict).toBe("fail");
  expect(JSON.stringify(ev.details?.violations)).toContain("length");
});

test("verdict uncertain → error evidence routed to human (never Blocked)", async () => {
  const { dir, baseSha } = await makeRepo();
  const provider = new MockProvider();
  provider.enqueue(propMessage("uncertain"));
  const ev = await propertyGenStage({ config: baseConfig(), cwd: dir, baseRef: baseSha, provider });
  expect(ev.status).toBe("error");
  expect(JSON.stringify(ev.details?.reason)).toContain("routed to human");
  expect(ev.details?.verdict).toBe("uncertain");
});

// ── Response parsing ──────────────────────────────────────────────────────

test("prose without JSON → error evidence (needs-human)", async () => {
  const { dir, baseSha } = await makeRepo();
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "Looks fine to me!", citations: null }] }));
  const ev = await propertyGenStage({ config: baseConfig(), cwd: dir, baseRef: baseSha, provider });
  expect(ev.status).toBe("error");
  expect(JSON.stringify(ev.details?.reason)).toContain("unparseable");
});

test("a fenced ```json block is parsed", async () => {
  const { dir, baseSha } = await makeRepo();
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      content: [
        {
          type: "text",
          text: 'Here are my properties:\n```json\n{"verdict": "pass", "summary": "ok", "properties": []}\n```\n',
          citations: null,
        },
      ],
    }),
  );
  const ev = await propertyGenStage({ config: baseConfig(), cwd: dir, baseRef: baseSha, provider });
  expect(ev.status).toBe("pass");
  expect(ev.details?.verdict).toBe("pass");
});

test("an invalid verdict value → error evidence", async () => {
  const { dir, baseSha } = await makeRepo();
  const provider = new MockProvider();
  provider.enqueue(propMessage("ok")); // not pass/fail/uncertain
  const ev = await propertyGenStage({ config: baseConfig(), cwd: dir, baseRef: baseSha, provider });
  expect(ev.status).toBe("error");
});

test("properties are shape-validated: malformed entries dropped, long text truncated, capped by maxProperties", async () => {
  const { dir, baseSha } = await makeRepo();
  const provider = new MockProvider();
  provider.enqueue(
    propMessage("pass", {
      properties: [
        { name: "   ", invariant: "x" }, // blank name → dropped
        "not-an-object", // → dropped
        { name: "good", invariant: "x".repeat(600) }, // kept, invariant truncated with …
        { name: "second", invariant: "y" }, // kept
        { name: "third", invariant: "z" }, // dropped by the cap (maxProperties 2)
      ],
    }),
  );
  const ev = await propertyGenStage({
    config: baseConfig(),
    cwd: dir,
    baseRef: baseSha,
    provider,
    maxProperties: 2,
  });
  expect(ev.status).toBe("pass");
  const properties = ev.details?.properties as Array<Record<string, unknown>>;
  expect(properties.length).toBe(2);
  expect(properties[0]?.name).toBe("good");
  expect(String(properties[0]?.invariant).endsWith("…")).toBe(true);
});

test("violations are shape-validated: malformed entries dropped", async () => {
  const { dir, baseSha } = await makeRepo();
  const provider = new MockProvider();
  provider.enqueue(
    propMessage("fail", {
      violations: [
        { property: "  ", detail: "x" }, // blank property → dropped
        { property: "len", detail: "" }, // blank detail → dropped
        "not-an-object", // → dropped
        { property: "len", detail: "empty input", file: "src/x.ts", line: 3 }, // kept
      ],
    }),
  );
  const ev = await propertyGenStage({ config: baseConfig(), cwd: dir, baseRef: baseSha, provider });
  expect(ev.status).toBe("fail");
  const violations = ev.details?.violations as Array<Record<string, unknown>>;
  expect(violations.length).toBe(1);
  expect(violations[0]?.property).toBe("len");
});

test("violations are capped at the count limit", async () => {
  const { dir, baseSha } = await makeRepo();
  const provider = new MockProvider();
  const many = Array.from({ length: 14 }, (_, i) => ({ property: `p${i}`, detail: `d${i}` }));
  provider.enqueue(propMessage("fail", { violations: many }));
  const ev = await propertyGenStage({ config: baseConfig(), cwd: dir, baseRef: baseSha, provider });
  expect(ev.status).toBe("fail");
  const violations = ev.details?.violations as Array<Record<string, unknown>>;
  expect(violations.length).toBe(10);
});

// ── Provider errors ───────────────────────────────────────────────────────

test("ProviderError → error evidence naming the kind", async () => {
  const { dir, baseSha } = await makeRepo();
  const provider = new MockProvider();
  provider.enqueueError(new ProviderError("connection", "socket hang up"));
  const ev = await propertyGenStage({ config: baseConfig(), cwd: dir, baseRef: baseSha, provider });
  expect(ev.status).toBe("error");
  expect(JSON.stringify(ev.details?.reason)).toContain("provider error (connection): socket hang up");
});

// ── Preconditions and resolution ──────────────────────────────────────────

test("no base ref → error before any provider work", async () => {
  const { dir } = await makeRepo();
  const provider = new MockProvider(); // queue stays empty — step must never be called
  const ev = await propertyGenStage({ config: baseConfig(), cwd: dir, provider });
  expect(ev.status).toBe("error");
  expect(JSON.stringify(ev.details?.reason)).toContain("requires a base ref");
  expect(provider.stepCalls.length).toBe(0);
});

test("an invalid base ref → error (the diff cannot be produced)", async () => {
  const { dir } = await makeRepo();
  const provider = new MockProvider();
  const ev = await propertyGenStage({ config: baseConfig(), cwd: dir, baseRef: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef", provider });
  expect(ev.status).toBe("error");
  expect(provider.stepCalls.length).toBe(0);
});

test("empty diff → pass without calling the model", async () => {
  const { dir, headSha } = await makeRepo();
  const provider = new MockProvider();
  const ev = await propertyGenStage({ config: baseConfig(), cwd: dir, baseRef: headSha, provider });
  expect(ev.status).toBe("pass");
  expect(ev.details?.changedFiles).toBe(0);
  expect(JSON.stringify(ev.details?.note)).toContain("empty diff");
  expect(provider.stepCalls.length).toBe(0);
});

test("no providers configured → error naming the fix", async () => {
  const { dir, baseSha } = await makeRepo();
  const ev = await propertyGenStage({
    config: baseConfig({ providers: {} }),
    cwd: dir,
    baseRef: baseSha,
  });
  expect(ev.status).toBe("error");
  expect(JSON.stringify(ev.details?.reason)).toContain("no providers configured");
});

test("missing API-key env → error naming the env var (resolution fails before any client is built)", async () => {
  const { dir, baseSha } = await makeRepo();
  const ev = await propertyGenStage({
    config: baseConfig({ providers: { anthropic: { apiKeyEnv: TEST_KEY_ENV } } }),
    cwd: dir,
    baseRef: baseSha,
  });
  expect(ev.status).toBe("error");
  const reason = JSON.stringify(ev.details?.reason);
  expect(reason).toContain("property-generation unavailable:");
  expect(reason).toContain(TEST_KEY_ENV);
});

// ── Truncated diff ────────────────────────────────────────────────────────

test("a truncated diff routes to human even on a pass verdict", async () => {
  const { dir, baseSha } = await makeRepo();
  const provider = new MockProvider();
  provider.enqueue(propMessage("pass"));
  const ev = await propertyGenStage({
    config: baseConfig(),
    cwd: dir,
    baseRef: baseSha,
    provider,
    maxDiffChars: 50,
  });
  expect(ev.details?.truncated).toBe(true);
  expect(ev.status).toBe("error");
  expect(JSON.stringify(ev.details?.reason)).toContain("routed to human");
  const prompt = String(provider.stepCalls[0]?.messages[0]?.content);
  expect(prompt).toContain("truncated");
});