/**
 * G4 AI review stage tests — verdict mapping, JSON parsing, prompt building,
 * and provider-resolution failure paths. ALL provider calls go through
 * MockProvider; the suite makes ZERO live API calls (resolveProvider only
 * constructs a client, and the failing-resolution tests never reach one).
 */

import { test, expect, afterAll, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aiReviewStage } from "../src/gates/stages/aireview";
import { defaultConfig } from "../src/config";
import type { ShepherdConfig } from "../src/types";
import type { Spec } from "../src/specs/parser";
import { ProviderError } from "../src/providers";
import { MockProvider, mockMessage } from "./mockProvider";

const TEST_KEY_ENV = "SHEPHERD_AIREVIEW_TEST_KEY";
const TEST_KEY_DEFAULT = "SHEPHERD_AIREVIEW_TEST_KEY_DEFAULT";
const TEST_KEY_NAMED = "SHEPHERD_AIREVIEW_TEST_KEY_NAMED";
afterAll(() => {
  delete process.env[TEST_KEY_ENV];
  delete process.env[TEST_KEY_DEFAULT];
  delete process.env[TEST_KEY_NAMED];
});
afterEach(() => {
  delete process.env[TEST_KEY_ENV];
  delete process.env[TEST_KEY_DEFAULT];
  delete process.env[TEST_KEY_NAMED];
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
  const dir = mkdtempSync(join(tmpdir(), "shepherd-aireview-"));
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

/** A JSON review response as the model's text content. */
function reviewMessage(verdict: string, extra: Record<string, unknown> = {}) {
  return mockMessage({
    content: [
      {
        type: "text",
        text: JSON.stringify({ verdict, summary: "review summary", ...extra }),
        citations: null,
      },
    ],
  });
}

function baseConfig(overrides: Partial<ShepherdConfig> = {}): ShepherdConfig {
  return { ...defaultConfig(), ...overrides };
}

const specFixture: Spec = {
  id: "rate-limit",
  goal: "Limit API requests per user to prevent abuse.",
  requirements: { R1: "The limiter tracks requests per user id." },
  acceptance: { A1: "Over-limit requests return 429." },
  expectedPlaces: ["src/limiter.ts"],
  outOfScope: ["docs/"],
  risks: "False positives under shared NAT.",
  closed: false,
  text: "",
};

// ── Verdict mapping ──────────────────────────────────────────────────────

test("verdict pass → pass evidence with bounded details", async () => {
  const { dir, baseSha } = await makeRepo();
  const provider = new MockProvider();
  provider.enqueue(reviewMessage("pass", { findings: [{ severity: "low", issue: "nit", file: "a.txt", line: 2 }] }));
  const ev = await aiReviewStage({
    config: baseConfig(),
    cwd: dir,
    baseRef: baseSha,
    provider,
  });
  expect(ev.status).toBe("pass");
  expect(ev.details?.verdict).toBe("pass");
  expect(ev.details?.provider).toBe("mock");
  expect(ev.details?.criteria).toEqual(["correctness", "maintainability"]);
  expect(ev.details?.changedFiles).toBe(1);
  expect(ev.details?.truncated).toBe(false);
  expect(ev.details?.stopReason).toBe("end_turn");
  expect(JSON.stringify(ev.details?.findings)).toContain("nit");

  // One model call, no tools, JSON contract in the system prompt.
  expect(provider.stepCalls.length).toBe(1);
  const call = provider.stepCalls[0]!;
  expect(call.tools).toEqual([]);
  expect(call.system).toContain("ONLY a JSON object");
  expect(call.messages.length).toBe(1);
  expect(String(call.messages[0]?.content)).toContain("diff --git a/a.txt b/a.txt");
});

test("verdict fail → fail evidence with the summary as outputExcerpt", async () => {
  const { dir, baseSha } = await makeRepo();
  const provider = new MockProvider();
  provider.enqueue(
    mockMessage({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            verdict: "fail",
            summary: "SQL injection in the search path",
            findings: [{ severity: "high", issue: "unescaped input", file: "src/search.ts", line: 10 }],
          }),
          citations: null,
        },
      ],
    }),
  );
  const ev = await aiReviewStage({ config: baseConfig(), cwd: dir, baseRef: baseSha, provider });
  expect(ev.status).toBe("fail");
  expect(ev.outputExcerpt).toBe("SQL injection in the search path");
  expect(ev.details?.verdict).toBe("fail");
});

test("verdict uncertain → error evidence routed to human (never Blocked)", async () => {
  const { dir, baseSha } = await makeRepo();
  const provider = new MockProvider();
  provider.enqueue(reviewMessage("uncertain"));
  const ev = await aiReviewStage({ config: baseConfig(), cwd: dir, baseRef: baseSha, provider });
  expect(ev.status).toBe("error");
  expect(JSON.stringify(ev.details?.reason)).toContain("routed to human");
  expect(ev.details?.verdict).toBe("uncertain");
});

// ── Response parsing ──────────────────────────────────────────────────────

test("prose without JSON → error evidence (needs-human)", async () => {
  const { dir, baseSha } = await makeRepo();
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "Looks fine to me!", citations: null }] }));
  const ev = await aiReviewStage({ config: baseConfig(), cwd: dir, baseRef: baseSha, provider });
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
          text: 'Here is my review:\n```json\n{"verdict": "pass", "summary": "ok", "findings": []}\n```\n',
          citations: null,
        },
      ],
    }),
  );
  const ev = await aiReviewStage({ config: baseConfig(), cwd: dir, baseRef: baseSha, provider });
  expect(ev.status).toBe("pass");
  expect(ev.details?.verdict).toBe("pass");
});

test("an invalid verdict value → error evidence", async () => {
  const { dir, baseSha } = await makeRepo();
  const provider = new MockProvider();
  provider.enqueue(reviewMessage("ok")); // not pass/fail/uncertain
  const ev = await aiReviewStage({ config: baseConfig(), cwd: dir, baseRef: baseSha, provider });
  expect(ev.status).toBe("error");
});

test("findings are shape-validated: malformed entries dropped, long text truncated", async () => {
  const { dir, baseSha } = await makeRepo();
  const provider = new MockProvider();
  provider.enqueue(
    reviewMessage("pass", {
      findings: [
        { issue: "   " }, // blank issue → dropped
        "not-an-object", // → dropped
        { issue: "x".repeat(600), file: "a.txt" }, // kept, truncated with …
      ],
    }),
  );
  const ev = await aiReviewStage({ config: baseConfig(), cwd: dir, baseRef: baseSha, provider });
  expect(ev.status).toBe("pass");
  const findings = ev.details?.findings as Array<Record<string, unknown>>;
  expect(findings.length).toBe(1);
  expect(String(findings[0]?.issue).endsWith("…")).toBe(true);
});

// ── Provider errors ───────────────────────────────────────────────────────

test("ProviderError → error evidence naming the kind", async () => {
  const { dir, baseSha } = await makeRepo();
  const provider = new MockProvider();
  provider.enqueueError(new ProviderError("connection", "socket hang up"));
  const ev = await aiReviewStage({ config: baseConfig(), cwd: dir, baseRef: baseSha, provider });
  expect(ev.status).toBe("error");
  expect(JSON.stringify(ev.details?.reason)).toContain("provider error (connection): socket hang up");
});

// ── Preconditions and resolution ──────────────────────────────────────────

test("no base ref → error before any provider work", async () => {
  const { dir } = await makeRepo();
  const provider = new MockProvider(); // queue stays empty — step must never be called
  const ev = await aiReviewStage({ config: baseConfig(), cwd: dir, provider });
  expect(ev.status).toBe("error");
  expect(JSON.stringify(ev.details?.reason)).toContain("requires a base ref");
  expect(provider.stepCalls.length).toBe(0);
});

test("empty diff → pass without calling the model", async () => {
  const { dir, headSha } = await makeRepo();
  const provider = new MockProvider();
  const ev = await aiReviewStage({ config: baseConfig(), cwd: dir, baseRef: headSha, provider });
  expect(ev.status).toBe("pass");
  expect(ev.details?.changedFiles).toBe(0);
  expect(JSON.stringify(ev.details?.note)).toContain("empty diff");
  expect(provider.stepCalls.length).toBe(0);
});

test("no providers configured → error naming the fix", async () => {
  const { dir, baseSha } = await makeRepo();
  const ev = await aiReviewStage({
    config: baseConfig({ providers: {} }),
    cwd: dir,
    baseRef: baseSha,
  });
  expect(ev.status).toBe("error");
  expect(JSON.stringify(ev.details?.reason)).toContain("no providers configured");
});

test("missing API-key env → error naming the env var (resolution fails before any client is built)", async () => {
  const { dir, baseSha } = await makeRepo();
  const ev = await aiReviewStage({
    config: baseConfig({ providers: { anthropic: { apiKeyEnv: TEST_KEY_ENV } } }),
    cwd: dir,
    baseRef: baseSha,
  });
  expect(ev.status).toBe("error");
  const reason = JSON.stringify(ev.details?.reason);
  expect(reason).toContain("ai-review unavailable:");
  expect(reason).toContain(TEST_KEY_ENV);
});

test("named provider resolves via the selector — failure names the named entry's key, not the default's", async () => {
  const { dir, baseSha } = await makeRepo();
  const ev = await aiReviewStage({
    config: baseConfig({
      providers: {
        // The default provider (splash) is a keyless local entry; its key env
        // is only reachable under the mutant where the stage ignores the
        // selector — the reason must never name it.
        splash: {
          kind: "openai",
          baseUrl: "http://localhost:8001/v1",
          model: "local/qwen4",
          apiKeyEnv: TEST_KEY_DEFAULT,
        },
        anthropic: { apiKeyEnv: TEST_KEY_NAMED, model: "claude-opus-5-5" },
      },
      defaultProvider: "splash",
      gates: { aiReview: { enabled: true, provider: "anthropic" } },
    }),
    cwd: dir,
    baseRef: baseSha,
  });
  expect(ev.status).toBe("error");
  const reason = JSON.stringify(ev.details?.reason);
  expect(reason).toContain("ai-review unavailable:");
  expect(reason).toContain(TEST_KEY_NAMED);
  expect(reason).not.toContain(TEST_KEY_DEFAULT);
});

test("missing named provider → 'not present in providers'", async () => {
  const { dir, baseSha } = await makeRepo();
  const ev = await aiReviewStage({
    config: baseConfig({
      providers: { anthropic: { apiKeyEnv: TEST_KEY_NAMED, model: "claude-opus-5-5" } },
      gates: { aiReview: { enabled: true, provider: "ghost" } },
    }),
    cwd: dir,
    baseRef: baseSha,
  });
  expect(ev.status).toBe("error");
  const reason = JSON.stringify(ev.details?.reason);
  expect(reason).toContain("ai-review unavailable:");
  expect(reason).toContain("not present in providers");
});

// ── Prompt building ───────────────────────────────────────────────────────

test("a loaded spec adds the spec-compliance criterion and the spec to the prompt", async () => {
  const { dir, baseSha } = await makeRepo();
  const provider = new MockProvider();
  provider.enqueue(reviewMessage("pass"));
  const ev = await aiReviewStage({
    config: baseConfig(),
    cwd: dir,
    baseRef: baseSha,
    provider,
    spec: specFixture,
  });
  expect(ev.status).toBe("pass");
  expect(ev.details?.criteria).toEqual(["correctness", "maintainability", "spec compliance"]);
  const prompt = String(provider.stepCalls[0]?.messages[0]?.content);
  expect(prompt).toContain("## Change spec: rate-limit");
  expect(prompt).toContain("Limit API requests per user to prevent abuse.");
  expect(prompt).toContain("R1: The limiter tracks requests per user id.");
  expect(prompt).toContain("A1: Over-limit requests return 429.");
});

test("custom criteria override the defaults", async () => {
  const { dir, baseSha } = await makeRepo();
  const provider = new MockProvider();
  provider.enqueue(reviewMessage("pass"));
  const ev = await aiReviewStage({
    config: baseConfig(),
    cwd: dir,
    baseRef: baseSha,
    provider,
    criteria: ["security", "performance"],
  });
  expect(ev.details?.criteria).toEqual(["security", "performance"]);
  const prompt = String(provider.stepCalls[0]?.messages[0]?.content);
  expect(prompt).toContain("- security");
  expect(prompt).toContain("- performance");
  expect(prompt).not.toContain("- maintainability");
});

test("a truncated diff is flagged in details and the prompt header", async () => {
  const { dir, baseSha } = await makeRepo();
  const provider = new MockProvider();
  provider.enqueue(reviewMessage("pass"));
  const ev = await aiReviewStage({
    config: baseConfig(),
    cwd: dir,
    baseRef: baseSha,
    provider,
    maxDiffChars: 50,
  });
  expect(ev.details?.truncated).toBe(true);
  const prompt = String(provider.stepCalls[0]?.messages[0]?.content);
  expect(prompt).toContain("truncated");
});