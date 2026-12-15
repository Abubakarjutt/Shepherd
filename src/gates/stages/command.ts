/**
 * Generic command gate stage: run a shell command under the sandbox and
 * map the outcome to Evidence.
 *
 * Mapping (design.md §4): exit 0 → pass · nonzero exit → fail ·
 * timeout / runner error → error (routes to needs-human, never silently fails).
 */

import type { Evidence, GateStageId, GateStatus, SandboxConfig } from "../../types";
import { runCommand } from "../runner";

export interface CommandStageOptions {
  stage: GateStageId;
  command: string;
  sandbox: SandboxConfig;
  timeoutMs: number;
  cwd: string;
}

export async function commandStage(opts: CommandStageOptions): Promise<Evidence> {
  const start = Date.now();
  const res = await runCommand(opts.command, {
    sandbox: opts.sandbox,
    timeoutMs: opts.timeoutMs,
    cwd: opts.cwd,
  });
  const durationMs = Date.now() - start;

  if (!res.ok) {
    return {
      stage: opts.stage,
      status: "error",
      durationMs,
      outputExcerpt: res.error,
      details: { reason: res.error },
    };
  }
  if (res.timedOut) {
    return {
      stage: opts.stage,
      status: "error",
      durationMs,
      outputExcerpt: res.output,
      details: { reason: `command timed out after ${opts.timeoutMs}ms` },
    };
  }
  const status: GateStatus = res.exitCode === 0 ? "pass" : "fail";
  return {
    stage: opts.stage,
    status,
    exitCode: res.exitCode ?? undefined,
    durationMs,
    outputExcerpt: res.output,
  };
}