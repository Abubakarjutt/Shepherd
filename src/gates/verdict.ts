/**
 * Verdict assembly — the single authoritative terminal result of a gate run.
 *
 * Semantics (design.md §4):
 *   any fail evidence          → fail      (exit 1)
 *   else any error evidence     → needs-human (exit 2) — a gate that could not
 *                                            run must never be reported as pass
 *   else                       → pass      (exit 0)
 */

import type { Evidence, GateVerdict, Verdict } from "../types";

export const EXIT_CODES: Readonly<Record<Verdict, number>> = {
  pass: 0,
  fail: 1,
  "needs-human": 2,
};

/** Config/internal/usage errors — distinct from any gate outcome. */
export const EXIT_CONFIG_ERROR = 3;

export interface VerdictMeta {
  runId: string;
  headSha: string;
  prNumber?: number;
  fixIterations?: number;
}

export function assembleVerdict(evidence: Evidence[], meta: VerdictMeta): GateVerdict {
  const failed = evidence.filter((e) => e.status === "fail");
  const errored = evidence.filter((e) => e.status === "error");

  let verdict: Verdict;
  if (failed.length > 0) verdict = "fail";
  else if (errored.length > 0) verdict = "needs-human";
  else verdict = "pass";

  const parts = [
    ...failed.map((e) => `${e.stage}: fail`),
    ...errored.map((e) => `${e.stage}: error`),
  ];

  return {
    verdict,
    runId: meta.runId,
    headSha: meta.headSha,
    ...(meta.prNumber !== undefined ? { prNumber: meta.prNumber } : {}),
    evidence,
    fixIterations: meta.fixIterations ?? 0,
    ...(parts.length > 0 ? { reason: parts.join("; ") } : {}),
    createdAt: new Date().toISOString(),
  };
}

/** Join a reason note onto an existing verdict reason ("a; b"), so earlier reasons survive. */
export function appendReason(existing: string | undefined, extra: string): string {
  return existing !== undefined ? `${existing}; ${extra}` : extra;
}
