/**
 * The configured-gate pipeline — command stages + runtime verification +
 * security + coverage + AI review from `.shepherd.yaml`. Used both by the
 * initial gate run (cmdGate) and by the fix loop's re-runs (design §12
 * decision 5: fixes are verified on the same runner). The ingest evidence
 * stays with cmdGate; this module owns the configured stages only.
 *
 * A gate category that is not enabled still contributes skip evidence — the
 * verdict shows every mandated category was considered, and "verified nothing"
 * stays distinguishable from "everything considered, nothing configured".
 *
 * A3: task-adaptive gate selection — for a confidently docs-only change, the
 * code gates (lint/typecheck/build/advanced-tests/runtime/coverage/ai-review)
 * are adaptively skipped with the same skip-evidence shape. tests + security
 * are the floor and never adaptively skip; an unknown shape skips nothing.
 */

import { aiReviewStage } from "./stages/aireview";
import { commandStage } from "./stages/command";
import { coverageStage } from "./stages/coverage";
import { runtimeStage } from "./stages/runtime";
import { securityStage } from "./stages/security";
import { adaptivelySkipped, selectChangeShape } from "./selection";
import type { Spec } from "../specs/parser";
import type { Evidence, GateStageId, SandboxConfig, ShepherdConfig } from "../types";

export interface PipelineOptions {
  config: ShepherdConfig;
  sandbox: SandboxConfig;
  cwd: string;
  /** Human log hook (cmdGate logs to stderr). */
  log: (msg: string) => void;
  /** Detected base ref — powers coverage minDiff and the ai-review diff. */
  baseRef?: string;
  /** Loaded change spec (SHEPHERD_SPEC) — feeds the ai-review prompt. */
  spec?: Spec | null;
}

export interface PipelineResult {
  evidence: Evidence[];
  /** Number of gates actually configured — zero means "verified nothing". */
  configuredGates: number;
}

/**
 * Count configured gates without running them — used by cmdGate when a
 * pre-gate hook halts the run and the pipeline is skipped (the zero-gate
 * guard still applies).
 */
export function countConfiguredGates(config: ShepherdConfig): number {
  const g = config.gates;
  return (
    [g.tests, g.lint, g.typecheck, g.build, g.advanced].filter((s) => s?.command).length +
    (g.security?.enabled ? 1 : 0) +
    (g.coverage?.enabled ? 1 : 0) +
    (g.aiReview?.enabled ? 1 : 0) +
    (g.runtime?.enabled ? 1 : 0)
  );
}

/** Skip evidence for a stage adaptively skipped by selection (docs-only change). */
function adaptiveSkipEvidence(stage: GateStageId): Evidence {
  return {
    stage,
    status: "skip",
    durationMs: 0,
    details: { reason: "adaptive selection: docs-only change" },
  };
}

export async function runConfiguredGates(options: PipelineOptions): Promise<PipelineResult> {
  const { config, sandbox, cwd, log, baseRef, spec } = options;
  const defaultTimeout = config.sandbox?.timeoutMs ?? 600_000;
  const g = config.gates;

  // A3: task-adaptive gate selection. The shape is computed once per run —
  // the fix loop's re-runs re-evaluate it against the edited worktree, so a
  // fix that changes code shape restores the full gate set automatically.
  const selection = await selectChangeShape(cwd, baseRef);
  const adaptiveSkip = selection.shape === "docs-only";
  const kindSummary = Object.entries(selection.kinds)
    .map(([kind, n]) => `${kind} ${n}`)
    .join(", ");
  log(
    selection.reason !== undefined
      ? `▶ selection: ${selection.shape} · ${selection.reason}`
      : (`▶ selection: ${selection.shape} · ${selection.files.length} file(s)` +
          (kindSummary !== "" ? ` (${kindSummary})` : "") +
          (adaptiveSkip ? " — code gates adaptively skipped" : " — all configured gates run")),
  );

  const commandStages: Array<{ stage: GateStageId; command: string | undefined; timeoutMs: number }> = [
    { stage: "tests", command: g.tests?.command, timeoutMs: g.tests?.timeoutMs ?? defaultTimeout },
    { stage: "lint", command: g.lint?.command, timeoutMs: g.lint?.timeoutMs ?? defaultTimeout },
    { stage: "typecheck", command: g.typecheck?.command, timeoutMs: g.typecheck?.timeoutMs ?? defaultTimeout },
    { stage: "build", command: g.build?.command, timeoutMs: g.build?.timeoutMs ?? defaultTimeout },
    // M4: advanced testing (fuzz/property/mutation) — where the stack supports it.
    { stage: "advanced-tests", command: g.advanced?.command, timeoutMs: g.advanced?.timeoutMs ?? defaultTimeout },
  ];

  const evidence: Evidence[] = [];
  for (const s of commandStages) {
    if (!s.command) continue;
    if (adaptiveSkip && adaptivelySkipped(s.stage)) {
      log(`▶ ${s.stage}: skipped — adaptive selection: docs-only change`);
      evidence.push(adaptiveSkipEvidence(s.stage));
      continue;
    }
    log(`▶ ${s.stage}: ${s.command}`);
    const ev = await commandStage({ stage: s.stage, command: s.command, sandbox, timeoutMs: s.timeoutMs, cwd });
    evidence.push(ev);
    const code = ev.exitCode !== undefined ? ` (exit ${ev.exitCode})` : "";
    log(`  ${ev.status}${code} · ${ev.durationMs}ms`);
  }

  // Runtime verification — launch/drive/observe the real app (thesis
  // implication 1: passing tests are evidence, not proof). Runs on the runner
  // after the command stages; v1 requires sandbox.mode "local" (the stage
  // fails closed otherwise — see stages/runtime.ts).
  const rt = g.runtime;
  if (rt?.enabled && adaptiveSkip) {
    log("▶ runtime: skipped — adaptive selection: docs-only change");
    evidence.push(adaptiveSkipEvidence("runtime"));
  } else if (rt?.enabled) {
    log(`▶ runtime: ${rt.launch ?? "(no launch command)"}`);
    const ev = await runtimeStage({
      config: rt,
      sandbox,
      cwd,
      timeoutMs: rt.timeoutMs ?? defaultTimeout,
      ...(rt.readyTimeoutMs !== undefined ? { readyTimeoutMs: rt.readyTimeoutMs } : {}),
    });
    evidence.push(ev);
    const probeCount = Array.isArray(ev.details?.probes) ? ev.details.probes.length : 0;
    const reason = typeof ev.details?.reason === "string" ? ` · ${ev.details.reason}` : "";
    log(`  ${ev.status} · ${probeCount} probe(s) · ${ev.durationMs}ms${reason}`);
  } else {
    evidence.push({
      stage: "runtime",
      status: "skip",
      durationMs: 0,
      details: { reason: "runtime gate not enabled in config" },
    });
  }

  const sec = g.security;
  if (sec?.enabled) {
    log("▶ security: secret scan");
    const ev = await securityStage({ cwd, allowlist: sec.allowlist });
    evidence.push(ev);
    const count = Array.isArray(ev.details?.findings) ? ev.details.findings.length : 0;
    log(`  ${ev.status} · ${ev.durationMs}ms · ${count} finding(s)`);
  } else {
    evidence.push({
      stage: "security",
      status: "skip",
      durationMs: 0,
      details: { reason: "security gate not enabled in config" },
    });
  }

  const cov = g.coverage;
  if (cov?.enabled && adaptiveSkip) {
    log("▶ coverage: skipped — adaptive selection: docs-only change");
    evidence.push(adaptiveSkipEvidence("coverage"));
  } else if (cov?.enabled) {
    if (cov.command === undefined || cov.command.trim() === "") {
      // Config validation rejects this; a hand-built config could still slip
      // through — refuse loudly rather than verify nothing.
      evidence.push({
        stage: "coverage",
        status: "error",
        durationMs: 0,
        details: { reason: "coverage gate enabled but no command configured" },
      });
    } else {
      log(`▶ coverage: ${cov.command}`);
      const ev = await coverageStage({
        command: cov.command,
        sandbox,
        timeoutMs: cov.timeoutMs ?? defaultTimeout,
        cwd,
        ...(cov.minOverall !== undefined ? { minOverall: cov.minOverall } : {}),
        ...(cov.minDiff !== undefined ? { minDiff: cov.minDiff } : {}),
        ...(baseRef !== undefined ? { baseRef } : {}),
      });
      evidence.push(ev);
      const overall = typeof ev.details?.overall === "number" ? ` · overall ${ev.details.overall}%` : "";
      const diff = typeof ev.details?.diffPct === "number" ? ` · diff ${ev.details.diffPct}%` : "";
      log(`  ${ev.status}${overall}${diff} · ${ev.durationMs}ms`);
    }
  } else {
    evidence.push({
      stage: "coverage",
      status: "skip",
      durationMs: 0,
      details: { reason: "coverage gate not enabled in config" },
    });
  }

  const ar = g.aiReview;
  if (ar?.enabled && adaptiveSkip) {
    log("▶ ai-review: skipped — adaptive selection: docs-only change");
    evidence.push(adaptiveSkipEvidence("ai-review"));
  } else if (ar?.enabled) {
    log("▶ ai-review: diff review");
    const ev = await aiReviewStage({
      config,
      cwd,
      ...(baseRef !== undefined ? { baseRef } : {}),
      ...(ar.criteria !== undefined ? { criteria: ar.criteria } : {}),
      spec,
    });
    evidence.push(ev);
    const verdict = typeof ev.details?.verdict === "string" ? ` · ${ev.details.verdict}` : "";
    log(`  ${ev.status}${verdict} · ${ev.durationMs}ms`);
  } else {
    evidence.push({
      stage: "ai-review",
      status: "skip",
      durationMs: 0,
      details: { reason: "ai-review gate not enabled in config" },
    });
  }

  return { evidence, configuredGates: countConfiguredGates(config) };
}