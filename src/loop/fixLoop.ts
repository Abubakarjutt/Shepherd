/**
 * The bounded fix loop (design §12 decision 5): when the initial gate verdict
 * is fail, the agent gets failed-gate evidence, fixes the root cause in the
 * workspace, and the SAME runner re-runs the gates. Feedback injection happens
 * between iterations — the agent always sees the latest failure evidence.
 *
 * Entry condition (A9): the loop runs ONLY under `enforcement: enforce` — the
 * default "report-only" skips it with a stated reason (`auto-fix skipped: …`),
 * and `--no-fix` skips it regardless. Auto-fix is an explicit opt-in; a fail
 * verdict never triggers unattended edits by default.
 *
 * Anti-gaming: the system prompt forbids weakening tests / gate configs to force
 * a pass, and the harness enforces it mechanically — after the agent acts, the
 * workspace is diffed against the loop-start snapshot and any changed
 * verification-sensitive file (gate config, CI workflow, or test) voids the pass
 * (gates/proveTest.ts detectVerifierTampering). The verdict is assembled by the
 * harness from re-run evidence — the agent can never declare victory itself.
 *
 * Status → verdict mapping (routeFixVerdict, called by cmdGate):
 *  - fixed          → evidence-driven verdict (gates passed, workspace changed);
 *                     attribution "unknown" (non-git workspace) → needs-human
 *                     (fail closed — a pass we cannot attribute is not credited)
 *  - unproven       → needs-human (prove-the-test, thesis P5: gates passed but
 *                     the workspace never changed — the pass is not attributable
 *                     to a fix; a flaky gate going away is not a fix)
 *  - probe-failed    → needs-human (opt-in mutation probe, thesis P5 full form:
 *                     the pass survived the revert — flaky/environmental — or
 *                     the probe could not run safely; see gates/proveTest.ts)
 *  - gaming-detected → needs-human (anti-gaming: gates re-passed but the agent
 *                     modified verification-sensitive files — the pass is gamed)
 *  - exhausted /
 *    guard-stop /
 *    refused /
 *    retries-exhausted → stay fail (never silently pass)
 *  - provider-error → needs-human (the harness couldn't do its job)
 */

import { createDocsGate } from "../docs/enforce";
import type {
  SandboxConfig, Evidence, GateVerdict, SessionEvent, ShepherdConfig } from "../types";
import {
  captureSnapshot,
  checkFixAttribution,
  detectVerifierTampering,
  untrackedFiles,
  gitRunner,
  runRevertProbe,
  type AttributionSnapshot,
  type FixAttribution,
  type GitRunner,
  type RevertProbeResult,
} from "../gates/proveTest";
import { appendReason } from "../gates/verdict";
import type { Provider } from "../providers";
import type { ToolHookConfig } from "../hooks/tools";
import { workspaceTools } from "../tools";
import { LoopGuards } from "./guards";
import { runAgentTurn } from "./step";
import * as history from "./history";

export type FixLoopStatus =
  | "fixed" // gates re-passed after agent fixes AND the workspace demonstrably changed
  | "unproven" // gates passed but the workspace is unchanged — pass not attributable (prove-the-test)
  | "probe-failed" // opt-in mutation probe: the pass survived the revert, or the probe could not run safely
  | "gaming-detected" // anti-gaming: gates re-passed but the agent modified verification-sensitive files
  | "exhausted" // maxIterations reached, gates still failing
  | "guard-stop" // a guard fired before gates could re-pass
  | "provider-error" // provider failed → route to needs-human
  | "refused" // model refused → gates unchanged
  | "retries-exhausted"; // turn re-issues hit the cap

export interface FixLoopOptions {
  /** Sandbox the fix agent's commands run in (the gate run's resolved one). */
  sandbox?: SandboxConfig;
  config: ShepherdConfig;
  provider: Provider;
  cwd: string;
  runId: string;
  /** Evidence from the initial gate run that failed. */
  failedEvidence: Evidence[];
  /** Re-run the configured gates (injected so tests can mock; cmdGate passes the real pipeline). */
  runGates: () => Promise<Evidence[]>;
  /** Workspace-attribution runner for prove-the-test (injected so tests never shell out; defaults to real git in cwd). */
  git?: GitRunner;
  onEvent?: (event: SessionEvent) => void;
}

export interface FixLoopResult {
  status: FixLoopStatus;
  iterations: number;
  reason?: string;
  /** Latest gate evidence after the fix loop — replaces initial evidence for verdict assembly. */
  finalEvidence: Evidence[];
  /** prove-the-test attribution of the passing re-run (thesis P5); absent when gates never passed. */
  attribution?: FixAttribution;
  /** Opt-in mutation probe outcome (thesis P5 full form); absent when the probe did not run. */
  probe?: RevertProbeResult;
  /** Verification-sensitive files the agent changed (anti-gaming); present only on "gaming-detected". */
  tampered?: string[];
}

const FIX_SYSTEM = `You are Shepherd, the fix agent of an automated verification harness running unattended in CI. You receive gate failure evidence and must fix the underlying code so the gates pass — without gaming the gates. Be surgical: the smallest change that fixes the root cause. The code index (find_code / file_api / trace_calls / repo_map) locates the code to fix cheaply — prefer it over reading whole files. You cannot ask questions; decide from the evidence. When you are done fixing, stop — the harness re-runs the gates itself.`;

function formatEvidence(failed: Evidence[]): string {
  return failed
    .map((e) => {
      const excerpt = e.outputExcerpt !== undefined ? `\n--- output (truncated) ---\n${e.outputExcerpt}` : "";
      return `stage: ${e.stage}\nstatus: ${e.status}${e.exitCode !== undefined ? `\nexit code: ${e.exitCode}` : ""}${excerpt}`;
    })
    .join("\n\n");
}

export function buildFixPrompt(failedEvidence: Evidence[]): string {
  return `Shepherd's verification gates failed on this repository. Your job: make minimal, targeted fixes so the gates pass on re-run.

Failed gate evidence:

${formatEvidence(failedEvidence)}

Rules:
- Work only inside the workspace. Use read_file / edit_file / write_file to inspect and fix; run_command for quick checks (test and typecheck commands are auto-approved by policy).
- Fix root causes in source code. NEVER weaken, delete, skip, or rewrite tests, assertions, gate commands, or security scans to make a check pass — that defeats the purpose of verification.
- Do not touch .shepherd.yaml, CI workflow files, or gate configuration.
- Prove-the-test: a pass you did not cause does not count. If the gates pass again with no workspace change, the harness rejects the run as unproven — make the failing check pass because of your change, not because the failure went away.
- After your fixes, stop. The harness re-runs the gates; do not run the full gate suite yourself.`;
}

function buildGateFailureFeedback(iteration: number, stillFailing: Evidence[]): string {
  return `Iteration ${iteration} finished but the gates still fail. Latest failure evidence:

${formatEvidence(stillFailing)}

Fix the remaining root causes and stop. Remember: never weaken tests or gate configuration to force a pass.`;
}

export async function runFixLoop(options: FixLoopOptions): Promise<FixLoopResult> {
  const { config, provider, cwd, runId, failedEvidence, runGates, onEvent } = options;
  const fixConfig = config.fixLoop;
  // The run's resolved sandbox (CLI flags included) wins over the config's.
  const sandbox = options.sandbox ?? config.sandbox ?? { mode: "local" as const, network: "none" as const };
  const guards = new LoopGuards(fixConfig);
  const tools = workspaceTools({ root: cwd, sandbox });
  const toolPolicy = createDocsGate(cwd, config.docs);
  // Per-tool hooks (config): preToolUse gates every call (fail-closed),
  // postToolUse annotates results. Hook SessionEvents flow through onEvent,
  // so cmdGate gets the audit log for free.
  const preToolUse = config.hooks?.preToolUse ?? [];
  const postToolUse = config.hooks?.postToolUse ?? [];
  const toolHooks: ToolHookConfig | undefined =
    preToolUse.length + postToolUse.length > 0
      ? { pre: preToolUse, post: postToolUse, cwd, sandbox }
      : undefined;
  const sessionId = crypto.randomUUID();
  const messages = history.buildInitialMessages(buildFixPrompt(failedEvidence));
  let iterations = 0;
  let lastEvidence = failedEvidence;

  // Prove-the-test (thesis P5): snapshot the workspace before the agent acts,
  // so a passing re-run can be checked for attribution — did anything actually
  // change? Non-git workspaces degrade to "unknown" (see gates/proveTest.ts).
  const git = options.git ?? gitRunner(cwd);
  const startSnapshot: AttributionSnapshot | null = await captureSnapshot(cwd, git);

  while (iterations < fixConfig.maxIterations) {
    iterations++;
    onEvent?.({ type: "fix.iteration", runId, n: iterations, at: new Date().toISOString() });

    const turn = await runAgentTurn({
      provider,
      system: FIX_SYSTEM,
      messages,
      tools,
      permissions: config.permissions,
      guards,
      runId,
      sessionId,
      onEvent,
      ...(toolHooks !== undefined ? { toolHooks } : {}),
      // Same docs-first write block the chat surfaces apply.
      ...(toolPolicy !== undefined ? { toolPolicy } : {}),
    });

    if (turn.status !== "completed") {
      // The agent couldn't complete a turn — gates were NOT re-run; evidence unchanged.
      const status: FixLoopStatus =
        turn.status === "provider-error"
          ? "provider-error"
          : turn.status === "refused"
            ? "refused"
            : turn.status === "retries-exhausted"
              ? "retries-exhausted"
              : "guard-stop";
      return {
        status,
        iterations,
        ...(turn.reason !== undefined ? { reason: turn.reason } : {}),
        finalEvidence: lastEvidence,
      };
    }

    // Re-run gates on the same runner (design §12 decision 5).
    lastEvidence = await runGates();
    const stillFailing = lastEvidence.filter((e) => e.status === "fail" || e.status === "error");
    if (stillFailing.length === 0) {
      // Prove-the-test gate: credit the pass only when the workspace
      // demonstrably changed. Identical snapshots mean the agent fixed nothing
      // and a flaky gate merely went away — fail closed to "unproven" rather
      // than report a pass nobody caused.
      const attribution = await checkFixAttribution(cwd, startSnapshot, git);
      if (attribution === "unchanged") {
        return {
          status: "unproven",
          iterations,
          attribution,
          reason: "gates passed but the workspace is unchanged — the pass is not attributable to a fix",
          finalEvidence: lastEvidence,
        };
      }
      // Anti-gaming (constraint ladder): the fix prompt forbids touching tests or
      // gate config to force a pass. Enforce it mechanically — if the agent
      // changed any verification-sensitive file, the re-run pass is not credited;
      // route to a reviewer. Non-git workspaces (startSnapshot null) skip this —
      // attribution "unknown" already fails closed in routeFixVerdict.
      if (startSnapshot !== null) {
        const tampered = await detectVerifierTampering(git, startSnapshot, untrackedFiles(cwd));
        if (tampered === null) {
          // Fail closed: the anti-gaming check could not run — do not credit the pass.
          return {
            status: "provider-error",
            iterations,
            attribution,
            reason:
              "anti-gaming check could not run (git diff failed) — the pass cannot be verified as un-gamed",
            finalEvidence: lastEvidence,
          };
        }
        if (tampered.length > 0) {
          onEvent?.({ type: "fix.gaming", runId, files: tampered, at: new Date().toISOString() });
          return {
            status: "gaming-detected",
            iterations,
            attribution,
            tampered,
            reason: `the fix agent modified verification-sensitive files (${tampered.join(", ")}) — the pass cannot be credited`,
            finalEvidence: lastEvidence,
          };
        }
      }
      // Opt-in mutation probe (thesis P5 full form): attribution shows the
      // workspace CHANGED; the probe shows the change CAUSED the pass — revert
      // to the pre-fix state, re-run the gates, expect fail. Default OFF (see
      // gates/proveTest.ts header); requires a clean start snapshot. Non-git
      // workspaces (startSnapshot null) skip the probe — attribution "unknown"
      // already fails closed in routeFixVerdict.
      if (fixConfig.mutationProbe === true && attribution === "changed" && startSnapshot !== null) {
        const probe = await runRevertProbe(cwd, git, startSnapshot, runGates);
        onEvent?.({
          type: "fix.probe",
          runId,
          status: probe.status,
          detail: probe.detail,
          at: new Date().toISOString(),
        });
        if (probe.status !== "proven") {
          return {
            status: "probe-failed",
            iterations,
            attribution,
            probe,
            reason: `mutation probe ${probe.status === "flaky-pass" ? "failed" : "errored"}: ${probe.detail}`,
            finalEvidence: lastEvidence,
          };
        }
        return { status: "fixed", iterations, attribution, probe, finalEvidence: lastEvidence };
      }
      return { status: "fixed", iterations, attribution, finalEvidence: lastEvidence };
    }

    if (iterations < fixConfig.maxIterations) {
      // Feedback injection: the next iteration sees the latest failure evidence.
      history.appendFeedback(messages, buildGateFailureFeedback(iterations, stillFailing));
    }
  }

  return {
    status: "exhausted",
    iterations,
    reason: `fix loop exhausted ${fixConfig.maxIterations} iterations — gates still failing`,
    finalEvidence: lastEvidence,
  };
}

/**
 * Route the fix loop's result onto the assembled verdict (thesis P5, fail-closed).
 *
 * Mutates and returns `verdict`. The policy in one sentence: a pass the harness
 * cannot attribute or demonstrate is never credited — provider failures,
 * unattributable passes (unchanged workspace, or no git to attribute against),
 * mutation-probe failures (opt-in, thesis P5 full form), and unfinished fixes
 * all route to a reviewer or keep the fail.
 */
export function routeFixVerdict(verdict: GateVerdict, result: FixLoopResult): GateVerdict {
  if (result.status === "provider-error") {
    // The harness couldn't do its job — route to a reviewer.
    verdict.verdict = "needs-human";
    verdict.reason = appendReason(verdict.reason, `fix loop aborted: ${result.reason ?? "provider error"}`);
  } else if (result.status === "unproven") {
    // Prove-the-test (thesis P5): gates passed on re-run, but the workspace
    // never changed — the pass is not attributable to a fix (a flaky gate going
    // away is not a fix). Fail closed: route to a reviewer instead of crediting
    // a pass nobody caused.
    verdict.verdict = "needs-human";
    verdict.reason = appendReason(verdict.reason, `prove-the-test failed: ${result.reason ?? "workspace unchanged"}`);
  } else if (result.status === "probe-failed") {
    // Opt-in mutation probe (thesis P5 full form): the pass survived the revert
    // (flaky/environmental — not caused by the fix), or the probe could not run
    // safely. Fail closed: route to a reviewer — an undemonstrated pass is never
    // credited.
    verdict.verdict = "needs-human";
    verdict.reason = appendReason(
      verdict.reason,
      `prove-the-test mutation probe: ${result.probe?.detail ?? result.reason ?? "probe failed"}`,
    );
  } else if (result.status === "gaming-detected") {
    // Anti-gaming: gates re-passed, but the agent modified verification-sensitive
    // files (tests / gate config) to force it. The pass is not credible — route to
    // a reviewer instead of crediting a gamed pass.
    verdict.verdict = "needs-human";
    verdict.reason = appendReason(
      verdict.reason,
      `anti-gaming: ${result.reason ?? "the fix agent modified verification-sensitive files"}`,
    );
  } else if (result.status !== "fixed") {
    // exhausted / guard-stop / refused / retries-exhausted: gates unchanged or
    // still failing — the verdict stays fail. Never silently pass.
    verdict.reason = appendReason(
      verdict.reason,
      `fix loop ended (${result.status}): ${result.reason ?? "no reason recorded"}`,
    );
  }
  if (result.status === "fixed" && result.attribution !== "unknown") {
    // The gates passed on uncommitted edits; the commit the verdict names still fails.
    verdict.verdict = "needs-human";
    verdict.reason = appendReason(
      verdict.reason,
      "the fix loop got the gates passing on uncommitted edits — commit them and run the gate again",
    );
  }
  if (result.status === "fixed" && result.attribution === "unknown") {
    // Not a git workspace: attribution cannot run — the pass cannot be shown
    // to be caused by the fix. Fail closed (thesis P5): a pass we cannot
    // attribute is not credited; route to a reviewer.
    verdict.verdict = "needs-human";
    verdict.reason = appendReason(
      verdict.reason,
      "prove-the-test: attribution unavailable (workspace is not a git repository) — a pass we cannot attribute is not credited",
    );
  }
  return verdict;
}
