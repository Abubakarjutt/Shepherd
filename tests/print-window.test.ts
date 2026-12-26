/** `chat --print` manages history against the server's window (spec .shepherd/specs/print-window.md). */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withServedWindow } from "../src/providers";
import type { ShepherdConfig } from "../src/types";

/** A model that reads three large files, then answers. */
async function printTurn(listed: number, configured?: number) {
  const dir = mkdtempSync(join(tmpdir(), "print-window-"));
  const home = join(dir, "home");
  mkdirSync(home);
  for (const n of [1, 2, 3]) writeFileSync(join(dir, `f${n}.txt`), `${"word ".repeat(12)}\n`.repeat(300));
  const bodies: string[] = [];
  let listings = 0;
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      if (req.url.endsWith("/models")) {
        listings++;
        return Response.json({ data: [{ id: "m", context_length: listed }] });
      }
      const body = await req.text();
      bodies.push(body);
      const n = bodies.length;
      const delta =
        n <= 3
          ? { tool_calls: [{ index: 0, id: `c${n}`, type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: `f${n}.txt` }) } }] }
          : { content: "done" };
      return Response.json({
        choices: [{ message: { role: "assistant", ...delta }, finish_reason: n <= 3 ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: Math.ceil(body.length / 4), completion_tokens: 5 },
      });
    },
  });
  const window = configured !== undefined ? `\n    contextWindow: ${configured}` : "";
  writeFileSync(
    join(dir, ".shepherd.yaml"),
    `providers:\n  local:\n    kind: openai\n    baseUrl: http://localhost:${server.port}/v1\n    model: m${window}\ndefaultProvider: local\n`,
  );
  const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "src", "index.ts"), "chat", "--print", "read the files", "--cwd", dir], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, HOME: home },
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  await proc.exited;
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
  return { stdout, stderr, listings, trimmed: bodies.some((b, i) => i > 0 && b.length < (bodies[i - 1]?.length ?? 0)) };
}

test("--print trims against the window the server reports", async () => {
  const out = await printTurn(20_000);
  expect(out.stdout).toContain("done");
  expect(out.trimmed).toBe(true);
}, 30_000);

test("a configured window wins and the server is not asked", async () => {
  const out = await printTurn(20_000, 200_000);
  expect(out.listings).toBe(0);
  expect(out.trimmed).toBe(false);
}, 30_000);

test("a server that cannot be listed leaves the window unset", async () => {
  const config = { providers: { local: { kind: "openai", baseUrl: "http://127.0.0.1:1/v1", model: "m" } } } as unknown as ShepherdConfig;
  const resolved = { name: "local", provider: { name: "local", model: "m" } } as unknown as Parameters<typeof withServedWindow>[1];
  expect((await withServedWindow(config, resolved)).contextWindow).toBeUndefined();
});
