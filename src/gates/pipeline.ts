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
 *
 * A7: command gates refuse no-op commands and undeclared advanced-test claims
 * at runtime (fail-closed error evidence). Validated configs are already
 * rejected at load; the guard here is defense-in-depth for hand-built configs.
 *
 * A8: spec-conformance is spec-driven, not config-driven — it runs whenever a
 * change spec is loaded (SHEPHERD_SPEC or a `Spec:` line extracted from the
 * PR description), contributes no configuredGates count, and is never
 * adaptively skipped. Without a spec it contributes skip evidence.
 *
 * Docs-driven development (R4): docs-conformance is MANDATED whenever docs
 * enforcement is enabled — it runs no commands, is never adaptively skipped,
 * and never counts toward configuredGates. Disabled → skip evidence.
 */

import { ADVANCED_TEST_KINDS, isTrivialCommand } from "./commands";
import { aiReviewStage } from "./stages/aireview";
import { propertyGenStage } from "./stages/propertygen";
import { commandStage } from "./stages/command";
import { coverageStage } from "./stages/coverage";
import { runtimeStage } from "./stages/runtime";
import { securityStage } from "./stages/security";
import { specConformanceStage } from "./stages/specconformance";
import { docsConformanceStage } from "./stages/docs";
import { testIntegrityStage } from "./stages/testIntegrity";
import { testProofStage } from "./stages/testProof";
import { adaptivelySkipped, computeChangedFiles, selectChangeShape } from "./selection";
import { changedLines, diffText, type ChangedLinesResult, type DiffTextResult } from "./diff";
import type { ChangedFilesResult } from "./selection";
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
  /** Loaded change spec — runs spec-conformance and feeds the ai-review prompt. */
  spec?: Spec | null;
  /** Where that spec was read from; only a base spec can excuse test changes. */
  specSource?: "base" | "worktree";
}

export interface PipelineResult {
  evidence: Evidence[];
  /** Number of gates actually configured — zero means "verified nothing". */
  configuredGates: number;
}

/** Verdict-relevant artifacts captured at pipeline start, before any command
 *  stage runs. Read-only stages judge these frozen snapshots instead of
 *  recomputing from the live working tree after command stages may have
 *  mutated it. */
interface FrozenArtifacts {
  diffText: DiffTextResult;
  changedLines: ChangedLinesResult;
  changedFiles: ChangedFilesResult;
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
    (g.propertyGeneration?.enabled ? 1 : 0) +
    (g.runtime?.enabled ? 1 : 0)
  );
}

/** Result of the gate-set floor check (A4) — a discriminated union so the
 *  reason is guaranteed present exactly when the config is below the floor. */
export type GateFloorResult = { ok: true } | { ok: false; reason: string };

/**
 * A4: gate-set floor — a config must enable the security scan AND configure at
 * least one behavior verification (a tests command, the coverage gate, or the
 * runtime gate) to earn
 * a machine "pass". A lint-only or security-only config cannot honestly claim
 * "verified": syntax checks catch neither regressions nor leaked secrets, and a
 * run whose gate set cannot catch regressions must not exit 0.
 *
 * Enforced by cmdGate on the FINAL verdict: a machine pass below the floor is
 * downgraded to needs-human (fail/needs-human verdicts already block, so the
 * floor only ever downgrades a pass). A recorded override bypasses the floor —
 * the override IS the human routing (design §9). The fix loop's verdict is
 * covered too: cmdGate re-checks the floor after attemptFix returns.
 */
export function checkGateFloor(config: ShepherdConfig): GateFloorResult {
  const g = config.gates;
  const hasSecurity = g.security?.enabled === true;
  // Behavior verification = something that actually runs the code/tests:
  // a tests command, the coverage gate (runs the suite with instrumentation),
  // or the runtime gate (launches the app). Lint/typecheck/build alone do not
  // count — they catch neither regressions nor runtime behavior.
  const hasBehavior =
    Boolean(g.tests?.command) || g.runtime?.enabled === true || g.coverage?.enabled === true;
  if (hasSecurity && hasBehavior) return { ok: true };
  if (!hasSecurity && !hasBehavior) {
    return {
      ok: false,
      reason:
        "gate-set floor not met — no security scan and no behavior verification (configure gates.tests, gates.runtime, or gates.coverage); refusing to pass a config that verifies neither secrets nor behavior",
    };
  }
  if (!hasSecurity) {
    return {
      ok: false,
      reason:
        "gate-set floor not met — security scan not enabled (gates.security); refusing to pass a config that cannot catch leaked secrets",
    };
  }
  return {
    ok: false,
    reason:
      "gate-set floor not met — no behavior verification (configure gates.tests, gates.runtime, or gates.coverage); refusing to pass a config that only lints/types/builds",
  };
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

  const evidence: Evidence[] = [];

  // Runs first, before any command from this checkout could rewrite HEAD or
  // the tests. Never counts toward configuredGates.
  if (g.testIntegrity?.enabled !== false) {
    const ev = await testIntegrityStage({
      cwd,
      ...(baseRef !== undefined ? { baseRef } : {}),
      ...(options.specSource === "base" && spec ? { approvedSpec: spec } : {}),
    });
    evidence.push(ev);
    const count = typeof ev.details?.heldCount === "number" ? ev.details.heldCount : 0;
    log(`▶ test-integrity: ${ev.status}${count > 0 ? ` · ${count} held` : ""} · ${ev.durationMs}ms`);
    if (count > 0) log(String(ev.outputExcerpt));
  }

  // Checkout-freeze: capture verdict-relevant artifacts BEFORE any command stage
  // can mutate the working tree. Read-only stages judge these frozen snapshots
  // instead of recomputing from the live tree after command stages may have
  // written build artifacts, installed deps, or otherwise dirtied the checkout.
  // When baseRef is absent (no diff context), frozen stays undefined and stages
  // compute from cwd as before — backward-compatible.
  let frozen: FrozenArtifacts | undefined;
  if (baseRef !== undefined) {
    log("▶ checkout-freeze: capturing verdict-relevant artifacts");
    const [dt, cl, cf] = await Promise.all([
      diffText(cwd, baseRef),
      changedLines(cwd, baseRef),
      computeChangedFiles(cwd, baseRef),
    ]);
    frozen = { diffText: dt, changedLines: cl, changedFiles: cf };
  }

  const commandStages: Array<{ stage: GateStageId; command: string | undefined; timeoutMs: number }> = [
    { stage: "tests", command: g.tests?.command, timeoutMs: g.tests?.timeoutMs ?? defaultTimeout },
    { stage: "lint", command: g.lint?.command, timeoutMs: g.lint?.timeoutMs ?? defaultTimeout },
    { stage: "typecheck", command: g.typecheck?.command, timeoutMs: g.typecheck?.timeoutMs ?? defaultTimeout },
    { stage: "build", command: g.build?.command, timeoutMs: g.build?.timeoutMs ?? defaultTimeout },
    // M4: advanced testing (fuzz/property/mutation) — where the stack supports it.
    { stage: "advanced-tests", command: g.advanced?.command, timeoutMs: g.advanced?.timeoutMs ?? defaultTimeout },
  ];

  for (const s of commandStages) {
    if (!s.command) continue;
    if (adaptiveSkip && adaptivelySkipped(s.stage)) {
      log(`▶ ${s.stage}: skipped — adaptive selection: docs-only change`);
      evidence.push(adaptiveSkipEvidence(s.stage));
      continue;
    }
    // A7 guard: a no-op command verifies nothing — refuse loudly (error →
    // needs-human) rather than manufacture a pass. Conservative direction:
    // `true && bun test` runs real work and passes this check.
    if (isTrivialCommand(s.command)) {
      log(`▶ ${s.stage}: rejected — no-op command`);
      evidence.push({
        stage: s.stage,
        status: "error",
        durationMs: 0,
        details: { reason: `${s.stage} command is a no-op ("${s.command}") — refusing to verify nothing` },
      });
      continue;
    }
    // A7 guard: an advanced-testing claim must declare what it runs (fuzz/
    // property/mutation); an undeclared claim is unverifiable → fail closed.
    if (s.stage === "advanced-tests") {
      const kinds = g.advanced?.kinds;
      const kindsValid = kinds !== undefined && kinds.length > 0 && kinds.every((k) => ADVANCED_TEST_KINDS.includes(k));
      if (!kindsValid) {
        log(`▶ ${s.stage}: rejected — declared kinds required (${ADVANCED_TEST_KINDS.join("|")})`);
        evidence.push({
          stage: s.stage,
          status: "error",
          durationMs: 0,
          details: {
            reason: "advanced-tests requires declared kinds (fuzz, property, mutation) — an undeclared claim is unverifiable",
          },
        });
        continue;
      }
    }
    log(`▶ ${s.stage}: ${s.command}`);
    const ev = await commandStage({ stage: s.stage, command: s.command, sandbox, timeoutMs: s.timeoutMs, cwd });
    evidence.push(ev);
    const code = ev.exitCode !== undefined ? ` (exit ${ev.exitCode})` : "";
    log(`  ${ev.status}${code} · ${ev.durationMs}ms`);
  }

  // Checkout-freeze: detect mutation after command stages. Re-compute the
  // verdict-relevant artifacts and compare against the frozen snapshots. If
  // they differ, a command stage mutated the working tree in a way that
  // affects the diff — route to needs-human (fail-closed). The frozen
  // snapshots are still used by read-only stages below, so their verdicts
  // remain coherent even when mutation is detected.
  if (frozen !== undefined) {
    log("▶ checkout-freeze: verifying working tree coherence");
    const [dt2, cl2, cf2] = await Promise.all([
      diffText(cwd, baseRef!),
      changedLines(cwd, baseRef!),
      computeChangedFiles(cwd, baseRef!),
    ]);
    // Compare only when both snapshots succeeded; an error in either is not
    // mutation (it's a compute failure). If the re-compute failed but the
    // freeze succeeded, that's suspicious but not actionable here.
    let mutated = false;
    if (dt2.ok && frozen.diffText.ok) {
      mutated = dt2.text !== frozen.diffText.text || dt2.fileCount !== frozen.diffText.fileCount;
    }
    if (!mutated && cl2.ok && frozen.changedLines.ok) {
      mutated = cl2.files.size !== frozen.changedLines.files.size;
      if (!mutated) {
        for (const [k, v] of cl2.files) {
          const frozenSet = frozen.changedLines.files.get(k);
          if (frozenSet === undefined || v.size !== frozenSet.size) {
            mutated = true;
            break;
          }
          for (const n of v) {
            if (!frozenSet.has(n)) {
              mutated = true;
              break;
            }
          }
          if (mutated) break;
        }
      }
    }
    if (!mutated && cf2.ok && frozen.changedFiles.ok) {
      mutated = cf2.files.length !== frozen.changedFiles.files.length;
      if (!mutated) {
        for (let i = 0; i < cf2.files.length; i++) {
          if (cf2.files[i] !== frozen.changedFiles.files[i]) {
            mutated = true;
            break;
          }
        }
      }
    }
    if (mutated) {
      log("▶ checkout-freeze: mutation detected — routing to needs-human");
      evidence.push({
        stage: "checkout-freeze",
        status: "error",
        durationMs: 0,
        details: {
          reason:
            "command stages mutated the working tree in a way that affects the diff — read-only stages judge frozen snapshots, but the mutation is flagged for human review",
        },
      });
    } else {
      log("▶ checkout-freeze: working tree coherent");
    }
  }

  // Opt-in, and only meaningful once the tests pass on the unbroken code.
  const proof = g.testProof;
  const testsPassed = evidence.some((e) => e.stage === "tests" && e.status === "pass");
  if (proof?.enabled && g.tests?.command && testsPassed) {
    log("▶ test-proof: breaking changed lines");
    const ev = await testProofStage({
      cwd,
      ...(baseRef !== undefined ? { baseRef } : {}),
      command: g.tests.command,
      sandbox,
      timeoutMs: g.tests.timeoutMs ?? defaultTimeout,
      ...(proof.maxMutants !== undefined ? { maxMutants: proof.maxMutants } : {}),
      ...(options.specSource === "base" && spec ? { approvedSpec: spec } : {}),
    });
    evidence.push(ev);
    log(`  ${ev.status} · ${ev.durationMs}ms`);
    if (ev.status === "error") log(String(ev.outputExcerpt));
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
    const sastCmd = sec.sast?.trim();
    const auditCmd = sec.audit?.trim();
    const parts = ["secret scan"];
    if (sastCmd !== undefined && sastCmd !== "") parts.push("sast");
    if (auditCmd !== undefined && auditCmd !== "") parts.push("audit");
    log(`▶ security: ${parts.join(" + ")}`);
    const ev = await securityStage({
      cwd,
      allowlist: sec.allowlist,
      ...(sastCmd !== undefined && sastCmd !== ""
        ? { sast: sastCmd, sandbox, timeoutMs: defaultTimeout }
        : {}),
      ...(auditCmd !== undefined && auditCmd !== ""
        ? { audit: auditCmd, sandbox, timeoutMs: defaultTimeout }
        : {}),
    });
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
        ...(frozen !== undefined ? { frozenChangedLines: frozen.changedLines } : {}),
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

  // A8: deterministic spec conformance — spec-driven, not config-driven: it
  // runs whenever a change spec is loaded, is never adaptively skipped (it
  // runs no commands) and never counts toward configuredGates. Out-of-scope
  // touches fail definitively; files with no mechanical link to the spec
  // route to needs-human; a fully linked change passes. The ai-review's
  // "spec compliance" criterion then judges the prose acceptance on top of
  // this deterministic floor.
  if (spec !== null && spec !== undefined) {
    log(`▶ spec-conformance: ${spec.id}`);
    const ev = await specConformanceStage({
      cwd,
      spec,
      ...(baseRef !== undefined ? { baseRef } : {}),
      ...(frozen !== undefined ? { frozenChangedFiles: frozen.changedFiles } : {}),
    });
    evidence.push(ev);
    const linked = typeof ev.details?.linkedCount === "number" ? ev.details.linkedCount : 0;
    const unlinked = typeof ev.details?.unlinkedCount === "number" ? ev.details.unlinkedCount : 0;
    const violations = typeof ev.details?.violationCount === "number" ? ev.details.violationCount : 0;
    const counts =
      ` · ${linked} linked` +
      (unlinked > 0 ? ` · ${unlinked} unlinked` : "") +
      (violations > 0 ? ` · ${violations} violation(s)` : "");
    log(`  ${ev.status}${counts} · ${ev.durationMs}ms`);
  } else {
    evidence.push({
      stage: "spec-conformance",
      status: "skip",
      durationMs: 0,
      details: {
        reason: "change spec not loaded — set SHEPHERD_SPEC or add a `Spec: <id>` line to the PR description",
      },
    });
  }

  // Docs-driven development (R4): mandated docs-conformance stage — docset
  // structure + the spec-driven rule over code-kind changed files. Runs on
  // EVERY gate run when docs enforcement is enabled: never adaptively skipped
  // (it runs no commands) and never counted toward configuredGates.
  const docs = config.docs;
  if (docs !== undefined && docs.enabled) {
    log(`▶ docs-conformance: ${docs.dir}`);
    const ev = await docsConformanceStage({
      cwd,
      docs,
      ...(baseRef !== undefined ? { baseRef } : {}),
      spec,
      ...(frozen !== undefined ? { frozenChangedFiles: frozen.changedFiles } : {}),
    });
    evidence.push(ev);
    const problems = typeof ev.details?.problemCount === "number" ? ev.details.problemCount : 0;
    const codeFiles = typeof ev.details?.codeFileCount === "number" ? ev.details.codeFileCount : 0;
    log(`  ${ev.status} · ${problems} docset problem(s) · ${codeFiles} code file(s) · ${ev.durationMs}ms`);
  } else {
    evidence.push({
      stage: "docs-conformance",
      status: "skip",
      durationMs: 0,
      details: { reason: "docs enforcement not enabled in config (docs.enabled)" },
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
      ...(frozen !== undefined ? { frozenDiffText: frozen.diffText } : {}),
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

  const pg = g.propertyGeneration;
  if (pg?.enabled && adaptiveSkip) {
    log("▶ property-generation: skipped — adaptive selection: docs-only change");
    evidence.push(adaptiveSkipEvidence("property-generation"));
  } else if (pg?.enabled) {
    log("▶ property-generation: draft property-based tests");
    const ev = await propertyGenStage({
      config,
      cwd,
      ...(baseRef !== undefined ? { baseRef } : {}),
      ...(pg.maxProperties !== undefined ? { maxProperties: pg.maxProperties } : {}),
      ...(frozen !== undefined ? { frozenDiffText: frozen.diffText } : {}),
    });
    evidence.push(ev);
    const verdict = typeof ev.details?.verdict === "string" ? ` · ${ev.details.verdict}` : "";
    log(`  ${ev.status}${verdict} · ${ev.durationMs}ms`);
  }

  return { evidence, configuredGates: countConfiguredGates(config) };
}