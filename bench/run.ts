/**
 * Does the agent finish real tasks? Runs `shepherd chat --print` on each task in
 * bench/tasks and grades the result with a check the agent never sees.
 *
 *   bun bench/run.ts --label before --provider splash --model local/qwen4 [--trials 3]
 *                    [--shepherd <checkout>] [--tasks a,b] [--minutes 15] [--window <tokens>]
 */
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { globalConfigPath, loadConfig } from "../src/config";
import { providerModels } from "../src/providers";

export const TASKS_DIR = join(import.meta.dir, "tasks");
export const taskIds = (): string[] => readdirSync(TASKS_DIR).sort();

/** A fresh copy of a task's starting files; with `solution`, the reference answer applied on top. */
export function prepare(id: string, into: string, solution = false): void {
  // Large tasks are written by a script, so the repository stays small.
  const generator = join(TASKS_DIR, id, "generate.py");
  if (existsSync(generator)) {
    mkdirSync(into, { recursive: true });
    const made = Bun.spawnSync(["python3", "-B", generator, into, ...(solution ? ["--solution"] : [])]);
    if (made.exitCode !== 0) throw new Error(`${id}: ${made.stderr.toString().slice(-600)}`);
    return;
  }
  cpSync(join(TASKS_DIR, id, "start"), into, { recursive: true });
  if (!solution) return;
  const from = join(TASKS_DIR, id, "solution");
  cpSync(from, into, { recursive: true });
  const remove = join(into, ".remove");
  if (!existsSync(remove)) return;
  for (const name of readFileSync(remove, "utf8").split("\n").filter(Boolean)) rmSync(join(into, name));
  rmSync(remove);
}

/**
 * What the agent may do. Nobody is there to answer a prompt, so everything is allowed (banned
 * shell wrappers stay refused) unless the task has its own list, to make the agent read.
 */
export function permissions(id: string): unknown {
  const own = join(TASKS_DIR, id, "permissions.json");
  if (existsSync(own)) return JSON.parse(readFileSync(own, "utf8")) as unknown;
  const allow = [{ action: "write_file" }, { action: "edit_file" }, { action: "run_command", local: true }];
  return allow.map((r) => ({ ...r, effect: "allow" }));
}

/** Grade a workspace on a copy of it; `wrap` confines the command that runs the agent's code. */
export function check(id: string, work: string, wrap: (argv: string[], dir: string) => string[] = (argv) => argv): { passed: boolean; output: string; score: string } {
  const copy = mkdtempSync(join(tmpdir(), "bench-check-"));
  try {
    cpSync(work, copy, { recursive: true });
    cpSync(join(TASKS_DIR, id, "check.py"), join(copy, "check.py"));
    const run = Bun.spawnSync(wrap(["python3", "-B", "check.py"], realpathSync(copy)), { cwd: copy, timeout: 60_000 });
    const score = /SCORE (\d+\/\d+)/.exec(run.stdout.toString())?.[1] ?? "";
    return { passed: run.exitCode === 0, output: run.stderr.toString().slice(-600), score };
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

/** Tool calls, and commands re-run for the same output with no edit in between, from a session log. */
export function measure(log: string): { calls: number; reruns: number; trims: number; status: string; reason: string } {
  const uses = new Map<string, { name: string; input: { command?: string } }>();
  const answered = new Set<string>();
  const last = new Map<string, string>();
  let reruns = 0;
  let trims = 0;
  let status = "none";
  let reason = "";
  for (const line of log.split("\n")) {
    if (line === "") continue;
    const event = JSON.parse(line) as { type: string; status?: string; reason?: string; message?: { content: unknown } };
    if (event.type === "session.compact") trims++;
    if (event.type === "turn.end") {
      status = event.status ?? status;
      reason = event.reason ?? "";
    }
    const content = event.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content as { type: string; id?: string; tool_use_id?: string; name?: string; input?: object; content?: unknown }[]) {
      if (block.type === "tool_use" && block.id !== undefined) uses.set(block.id, { name: block.name ?? "", input: block.input ?? {} });
      if (block.type !== "tool_result" || block.tool_use_id === undefined || answered.has(block.tool_use_id)) continue;
      answered.add(block.tool_use_id);
      const use = uses.get(block.tool_use_id);
      if (use === undefined) continue;
      if (use.name === "edit_file" || use.name === "write_file") last.clear();
      if (use.name !== "run_command") continue;
      const command = use.input.command ?? "";
      // Shepherd's own note on a repeated result is not part of the result.
      const output = JSON.stringify(typeof block.content === "string" ? block.content.split("\n[same result as before]")[0] : block.content);
      if (last.get(command) === output) reruns++;
      last.set(command, output);
    }
  }
  return { calls: uses.size, reruns, trims, status, reason };
}

/** macOS: nothing outside `dir` can be written, and the reference answers cannot be read. */
const confine = (argv: string[], dir: string): string[] => [
  "sandbox-exec",
  "-p",
  `(version 1)(allow default)(deny file-write*)(allow file-write* (subpath ${JSON.stringify(dir)}) (subpath "/dev"))` +
    `(deny file-read* (subpath ${JSON.stringify(realpathSync(TASKS_DIR))}))`,
  ...argv,
];

function flag(name: string, fallback?: string): string {
  const at = process.argv.indexOf(`--${name}`);
  const value = at < 0 ? fallback : process.argv[at + 1];
  if (value === undefined) throw new Error(`--${name} is required`);
  return value;
}

async function main(): Promise<void> {
  if (process.platform !== "darwin") throw new Error("the runner confines the agent with macOS sandbox-exec");
  const label = flag("label");
  const providerName = flag("provider");
  const model = flag("model");
  const trials = Number(flag("trials", "3"));
  const minutes = Number(flag("minutes", "15"));
  const shepherd = resolve(flag("shepherd", join(import.meta.dir, "..")));
  const ids = flag("tasks", taskIds().join(",")).split(",");
  const entry = loadConfig(globalConfigPath()).providers[providerName];
  if (entry === undefined) throw new Error(`no provider "${providerName}" in ${globalConfigPath()}`);
  // Written into the config so that every run, on any checkout, manages history against the real window.
  const served = await providerModels(loadConfig(globalConfigPath()), providerName).listModels?.().catch(() => []);
  const window = Number(flag("window", String(served?.find((m) => m.id === model)?.contextWindow ?? entry.contextWindow ?? 0)));
  if (window <= 0) throw new Error("the server does not say its context window: give --window <tokens>");

  mkdirSync(join(import.meta.dir, "results"), { recursive: true });
  const results = join(import.meta.dir, "results", `${label}.jsonl`);
  const rows: { task: string; passed: boolean }[] = [];
  for (let trial = 1; trial <= trials; trial++) {
    for (const id of ids) {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "bench-")));
      const work = join(root, "work");
      mkdirSync(join(root, "tmp"));
      prepare(id, work);
      mkdirSync(join(work, ".shepherd"));
      writeFileSync(join(work, ".shepherd", "permissions.json"), JSON.stringify(permissions(id)));
      for (const git of [["init", "-q"], ["add", "-A"], ["-c", "user.name=bench", "-c", "user.email=bench@localhost", "commit", "-qm", "start"]]) {
        Bun.spawnSync(["git", ...git], { cwd: work });
      }
      // Outside the workspace, so no project or personal settings leak into the run.
      const config = join(root, "config.yaml");
      writeFileSync(config, JSON.stringify({
        providers: { [providerName]: { ...entry, contextWindow: window } },
        defaultProvider: providerName,
        defaultModel: model,
        docs: { enabled: false },
        chat: { turnTimeoutMs: minutes * 60_000 },
      }));

      const prompt = readFileSync(join(TASKS_DIR, id, "prompt.txt"), "utf8");
      const started = Date.now();
      const agent = Bun.spawn(
        confine([process.execPath, join(shepherd, "src", "index.ts"), "chat", "--print", prompt, "--cwd", work, "--config", config], root),
        { cwd: work, env: { ...process.env, TMPDIR: join(root, "tmp") }, stdout: "pipe", stderr: "pipe", timeout: (minutes + 3) * 60_000 },
      );
      const [stderr] = await Promise.all([new Response(agent.stderr).text(), new Response(agent.stdout).text()]);
      await agent.exited;

      const sessions = join(work, ".shepherd", "sessions");
      const file = existsSync(sessions) ? readdirSync(sessions).find((f) => f.endsWith(".jsonl")) : undefined;
      const seen = measure(file === undefined ? "" : readFileSync(join(sessions, file), "utf8"));
      const graded = check(id, work, confine);
      const row = { task: id, trial, passed: graded.passed, score: graded.score, ...seen, seconds: Math.round((Date.now() - started) / 1000), model };
      appendFileSync(results, `${JSON.stringify({ ...row, check: graded.output, log: stderr.slice(-600), workspace: work })}\n`);
      rows.push(row);
      console.log(`${row.passed ? "PASS" : "FAIL"} ${id} #${trial}  ${row.status}  ${row.score === "" ? "" : `score ${row.score}  `}${row.calls} calls, ${row.reruns} reruns, ${row.trims} trims, ${row.seconds}s`);
    }
  }
  console.log(`\n${label}: ${rows.filter((r) => r.passed).length}/${rows.length} passed`);
  for (const id of ids) console.log(`  ${id}: ${rows.filter((r) => r.task === id && r.passed).length}/${trials}`);
}

if (import.meta.main) await main();
