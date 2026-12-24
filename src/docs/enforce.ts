/**
 * Docs-driven development — enforcement policy (change spec R3): a deterministic
 * ToolPolicy that blocks write_file/edit_file on source/test-classified paths
 * while the docset is missing or malformed.
 *
 * Judged inside runAgentTurn AFTER PreToolUse hooks (so a hook rewrite is
 * judged on its final merged input/resource) and BEFORE the permission gate.
 * Rules:
 *  - docs disabled (or unset) → no policy at all (undefined).
 *  - non-write tools → never judged. A run_command bypass is accepted: the
 *    docs-conformance gate catches source changes at verification time.
 *  - writes under the docset directory → never blocked (no deadlock — the
 *    agent must be able to fix the docset).
 *  - writes to paths classifyFile() places in source/tests while the docset
 *    does not validate → blocked, with the problem list fed back to the model.
 *
 * Stateless per call: checkDocSet re-reads the docset on every judgment, so the
 * block lifts the moment the docset validates. No caching — a stale cache could
 * keep blocking after the fix.
 */

import { isAbsolute, relative, resolve, sep } from "node:path";
import { classifyFile } from "../gates/selection";
import type { DocProblem } from "./docset";
import type { DocsConfig, ToolPolicy } from "../types";
import { checkDocSet } from "./validate";

/** True when `abs` is strictly inside `docsAbs` (the directory itself is not). */
function isUnderDocsDir(docsAbs: string, abs: string): boolean {
  const rel = relative(docsAbs, abs);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  return true;
}

/** Block feedback: state the policy, list the problems, say what to do. The
 *  retry guidance mirrors the permission gate's denial pattern (step.ts). */
function formatBlock(docs: DocsConfig, problems: DocProblem[]): string {
  const lines = problems.map((p) => `  - ${p.detail}`);
  return [
    `Blocked by the docs-driven development policy: source and test writes are not allowed until the docset is complete and well-formed.`,
    `Docset problems:`,
    ...lines,
    `Fix the docset first — writes under ${docs.dir}/ are always allowed — then retry.`,
    `Do not retry the blocked write as-is; find another way within policy, or stop and explain why the task cannot proceed.`,
  ].join("\n");
}

/**
 * Build the docs tool policy for a workspace. Returns undefined when docs is
 * unset or disabled — callers pass the result straight through as the optional
 * `toolPolicy` on runAgentTurn.
 */
export function createDocsGate(cwd: string, docs: DocsConfig | undefined): ToolPolicy | undefined {
  if (docs === undefined || !docs.enabled) return undefined;
  const docsAbs = resolve(cwd, docs.dir);
  return {
    judge(tool: string, resource: string): string | null {
      // Only the two file-write tools are judged; everything else is unjudged.
      if (tool !== "write_file" && tool !== "edit_file") return null;
      if (resource === "") return null; // no path in the input — nothing to judge
      const abs = isAbsolute(resource) ? resource : resolve(cwd, resource);
      // Docset writes are never blocked — fixing the docset must always be possible.
      if (isUnderDocsDir(docsAbs, abs)) return null;
      // Harness state (.shepherd/**) is never blocked (PRD non-goal).
      if (isUnderDocsDir(resolve(cwd, ".shepherd"), abs)) return null;
      const kind = classifyFile(relative(cwd, abs));
      if (kind !== "source" && kind !== "tests") return null;
      const result = checkDocSet(cwd, docs);
      if (result.ok) return null;
      return formatBlock(docs, result.problems);
    },
  };
}