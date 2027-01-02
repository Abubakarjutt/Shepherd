/**
 * Models Shepherd may start on a one-model local server (`localModels:`).
 *
 * The entries are commands this module runs, so they are read ONLY from the
 * user's own ~/.shepherd.yaml — never from a project's config, which would let
 * a cloned repository run a command from the model picker. A running server is
 * stopped only when what it serves is one of the declared models.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config";
import { listServedModels, type ServedModel } from "./discovery";

export interface LocalModel {
  model: string;
  provider: string;
  command: string;
}

/** The launch commands declared in ~/.shepherd.yaml; none when there is no such file. */
export function loadLocalModels(home: string = homedir()): LocalModel[] {
  const path = join(home, ".shepherd.yaml");
  if (!existsSync(path)) return [];
  return Object.entries(loadConfig(path).localModels ?? {}).map(([model, entry]) => ({ model, ...entry }));
}

export interface ServerControl {
  list(baseUrl: string): Promise<ServedModel[]>;
  /** The process listening on a local port, if any. */
  listener(port: number): number | undefined;
  /** The direct children of a process — the engine a server spawns. */
  children(pid: number): number[];
  /** Whether a process id is still alive. */
  alive(pid: number): boolean;
  stop(pid: number): void;
  /** Runs a command that outlives Shepherd; `failed` turns true if it exits. */
  start(command: string, log: string): { failed(): boolean };
  sleep(ms: number): Promise<void>;
}

const listenerPid = (port: number): number | undefined => {
  const found = spawnSync("lsof", ["-nP", "-t", `-iTCP:${String(port)}`, "-sTCP:LISTEN"], { encoding: "utf8" });
  const pid = Number(found.stdout?.trim().split("\n")[0]);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
};

const childPids = (pid: number): number[] => {
  const found = spawnSync("pgrep", ["-P", String(pid)], { encoding: "utf8" });
  const lines = (found.stdout ?? "").trim().split("\n");
  return lines.filter(Boolean).map(Number).filter(Number.isInteger);
};

const pidAlive = (pid: number): boolean => {
  const found = spawnSync("ps", ["-p", String(pid), "-o", "pid="], { encoding: "utf8" });
  return Boolean(found.stdout?.trim());
};

export const systemControl: ServerControl = {
  list: (baseUrl) => listServedModels(baseUrl),
  listener: listenerPid,
  children: childPids,
  alive: pidAlive,
  stop: (pid) => process.kill(pid, "SIGINT"),
  start: (command, log) => {
    mkdirSync(join(log, ".."), { recursive: true });
    const out = openSync(log, "w");
    const child = spawn("sh", ["-c", command], { detached: true, stdio: ["ignore", out, out] });
    let exited = false;
    child.on("exit", () => (exited = true));
    child.on("error", () => (exited = true));
    child.unref();
    return { failed: () => exited };
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export const serverLog = (port: number, home: string = homedir()): string =>
  join(home, ".shepherd", "logs", `server-${String(port)}.log`);

const STOP_TRIES = 60;
const START_TRIES = 120;

/**
 * Restarts the server at `baseUrl` with `target`. `declared` is every command
 * known for this provider. Throws with a plain reason; if the new model fails
 * to start, the one that was running is started again. Before launching, the
 * engine children of the stopped server are waited for — they hold the memory
 * budget the new engine needs — and that wait is best-effort.
 */
export async function switchServer(
  baseUrl: string,
  target: LocalModel,
  declared: readonly LocalModel[],
  control: ServerControl = systemControl,
): Promise<ServedModel> {
  const url = new URL(baseUrl);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error(`${baseUrl} is not on this machine — Shepherd only restarts local servers`);
  }
  const port = Number(url.port || "80");
  const served = await control.list(baseUrl).catch(() => [] as ServedModel[]);
  const already = served.find((m) => m.id === target.model);
  if (already !== undefined) return already;

  const previous = declared.find((d) => served.some((m) => m.id === d.model));
  const pid = control.listener(port);
  if (pid !== undefined) {
    if (previous === undefined) {
      throw new Error(`port ${String(port)} is in use by a server Shepherd has no launch command for — stop it yourself`);
    }
    const engines = control.children(pid);
    control.stop(pid);
    for (let i = 0; control.listener(port) !== undefined; i++) {
      if (i >= STOP_TRIES) throw new Error(`the server on port ${String(port)} did not stop`);
      await control.sleep(1000);
    }
    for (let i = 0; engines.length > 0 && i < STOP_TRIES; i++) {
      if (engines.every((p) => !control.alive(p))) break;
      await control.sleep(1000);
    }
  }

  const launch = async (entry: LocalModel): Promise<ServedModel | undefined> => {
    const running = control.start(entry.command, serverLog(port));
    for (let i = 0; i < START_TRIES; i++) {
      const models = await control.list(baseUrl).catch(() => [] as ServedModel[]);
      const up = models.find((m) => m.id === entry.model);
      if (up !== undefined) return up;
      if (running.failed()) return undefined;
      await control.sleep(5000);
    }
    return undefined;
  };

  const up = await launch(target);
  if (up !== undefined) return up;
  const restored =
    previous !== undefined && control.listener(port) === undefined && (await launch(previous)) !== undefined;
  throw new Error(
    `${target.model} did not start (see ${serverLog(port)})${restored ? ` — ${previous.model} is running again` : ""}`,
  );
}

/** The last lines of a server log, for showing why a start failed. */
export function logTail(path: string, lines = 5): string {
  return existsSync(path) ? readFileSync(path, "utf8").trimEnd().split("\n").slice(-lines).join("\n") : "";
}
