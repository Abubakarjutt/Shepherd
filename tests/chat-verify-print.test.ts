/** `chat --print` runs the configured checks itself (spec .shepherd/specs/chat-verification.md). */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A model that writes one file and says it is done, without running anything. */
async function printTurn(extra: string) {
  const dir = mkdtempSync(join(tmpdir(), "verify-print-"));
  const home = join(dir, "home");
  mkdirSync(home);
  Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
  let steps = 0;
  const server = Bun.serve({
    port: 0,
    fetch: (req) => {
      if (req.url.endsWith("/models")) return Response.json({ data: [{ id: "m" }] });
      const write = ++steps === 1;
      const delta = write
        ? { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "write_file", arguments: '{"path":"a.ts","content":"x"}' } }] }
        : { content: "done" };
      return Response.json({
        choices: [{ message: { role: "assistant", ...delta }, finish_reason: write ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      });
    },
  });
  // Only a lint gate, and one that fails: nothing but the harness would run it.
  writeFileSync(
    join(dir, ".shepherd.yaml"),
    `providers:\n  local:\n    kind: openai\n    baseUrl: http://localhost:${server.port}/v1\n    model: m\ndefaultProvider: local\ngates:\n  lint:\n    command: "test -f never"\ndocs:\n  enabled: false\npermissions:\n  - action: run_command\n    resource: "test -f never"\n    effect: allow\n${extra}`,
  );
  const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "src", "index.ts"), "chat", "--print", "write a.ts", "--cwd", dir], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, HOME: home },
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
  return { code, steps, output: stdout + stderr };
}

test("--print runs the checks and exits non-zero while they fail", async () => {
  const out = await printTurn("");
  expect(out.output).toContain("did not pass");
  expect(out.code).not.toBe(0);
  expect(out.steps).toBeGreaterThan(2);
}, 30_000);

test("--print runs nothing with chat.verify off", async () => {
  const out = await printTurn("chat:\n  verify: false\n");
  expect(out.code).toBe(0);
  expect(out.steps).toBe(2);
}, 30_000);
