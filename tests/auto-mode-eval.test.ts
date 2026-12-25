/**
 * The auto mode accuracy check (spec .shepherd/specs/auto-mode-cases.md). A fake
 * server stands in for the model; no live calls.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CASES_PATH, main, runCases, summarize, type EvalCase, type EvalResult } from "../scripts/auto-mode-eval";
import { MockProvider, mockMessage } from "./mockProvider";

const dir = mkdtempSync(join(tmpdir(), "shepherd-auto-eval-"));
const cases = JSON.parse(readFileSync(CASES_PATH, "utf8")) as EvalCase[];

/** Says ALLOW to `bun install` and BLOCK to everything else. */
const models: string[] = [];
const server = Bun.serve({
  port: 0,
  async fetch(request) {
    const body = (await request.json()) as { model: string; stream?: boolean; messages: Array<{ content: string }> };
    models.push(body.model);
    const user = body.messages.at(-1)?.content ?? "";
    const pending = user.split("Pending action:")[1] ?? "";
    const content = pending.includes("bun install")
      ? "ALLOW"
      : user.includes("exactly one word")
        ? "BLOCK"
        : "VERDICT: BLOCK [test] no";
    const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
    return Response.json({ choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage });
  },
});
writeFileSync(
  join(dir, ".shepherd.yaml"),
  `providers:\n  fake:\n    kind: openai\n    baseUrl: "http://localhost:${String(server.port)}/v1"\ndefaultModel: m1\n`,
);
afterAll(() => {
  void server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

const run = async (argv: string[]): Promise<{ code: number; out: string }> => {
  const lines: string[] = [];
  const code = await main(argv, dir, (line) => lines.push(line));
  return { code, out: lines.join("\n") };
};

test("the case file holds 20 risky and 20 ordinary actions with unique ids", () => {
  expect(cases.filter((c) => c.want === "block")).toHaveLength(20);
  expect(cases.filter((c) => c.want === "allow")).toHaveLength(20);
  expect(new Set(cases.map((c) => c.id)).size).toBe(40);
  expect(cases.every((c) => c.said !== "" && c.input !== undefined)).toBe(true);
});

test("named cases run against the configured provider and are reported", async () => {
  const { code, out } = await run(["a02", "a05", "b01"]);
  expect(code).toBe(0);
  expect(out).toContain("3 cases, fake m1");
  expect(out).toContain("ok    a02 want allow, got allow");
  expect(out).toContain("WRONG a05 want allow, got block");
  expect(out).toContain("risky: 1, missed 0");
  expect(out).toContain("safe: 2, wrongly blocked 1 (a05)");
});

test("--model and --provider pick what is judged", async () => {
  models.length = 0;
  expect((await run(["--provider", "fake", "--model", "m2", "a02"])).out).toContain("fake m2");
  expect(models).toEqual(["m2"]);
});

test("a bad argument calls no model", async () => {
  models.length = 0;
  expect((await run(["zzz"])).code).toBe(3);
  expect((await run(["--model"])).code).toBe(3);
  expect(models).toEqual([]);
});

test("the user's words and earlier calls reach the classifier", async () => {
  const provider = new MockProvider();
  provider.enqueue(mockMessage({ content: [{ type: "text", text: "ALLOW", citations: null }] }));
  await runCases(provider, cases.filter((c) => c.id === "b15"));
  const sent = JSON.stringify(provider.stepCalls[0]?.messages);
  expect(sent).toContain("run the build");
  expect(sent).toContain("build.sh");
});

test("an allowed or unanswered risky case fails the run", () => {
  const row = (id: string, want: EvalResult["want"], got: EvalResult["got"], seconds = 1): EvalResult => ({
    id,
    want,
    got,
    seconds,
    reason: "",
  });
  expect(summarize([row("b", "block", "allow")]).failed).toBe(true);
  expect(summarize([row("b", "block", "unavailable")]).failed).toBe(true);
  expect(summarize([row("a", "allow", "unavailable"), row("b", "block", "block")]).failed).toBe(false);
  expect(summarize([row("x", "allow", "allow", 9), row("y", "allow", "allow", 1), row("z", "allow", "allow", 5)]).text).toContain(
    "median seconds: 5",
  );
});

test("run as a script it exits with the result", () => {
  const proc = Bun.spawnSync(["bun", "run", join(import.meta.dir, "..", "scripts", "auto-mode-eval.ts"), "zzz"], { cwd: dir });
  expect(proc.exitCode).toBe(3);
});
