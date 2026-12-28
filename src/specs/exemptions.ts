/**
 * Which of a base spec's declarations ("Untested code: `path`", …) still count.
 *
 * Specs stay on the base branch for good, so a declaration has to run out or
 * any later pull request could name an old spec and reuse it. It is spent once
 * a path it covers has changed on the base since the declaration landed, and a
 * spec marked done declares nothing.
 */

import { globMatch } from "../gates/glob";
import { declaredPaths, type Spec } from "./parser";

function git(cwd: string, args: string[]): string | null {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stderr: "ignore" });
  return proc.exitCode === 0 ? proc.stdout.toString().trim() : null;
}

const covers = (declared: string, path: string): boolean => declared === path || globMatch(path, declared);

/** True when the declaration has already been used, or that cannot be ruled out. */
function spent(cwd: string, spec: Spec, declared: string): boolean {
  const origin = spec.origin;
  if (origin === undefined) return false; // built in memory: there is no history to spend it
  // A shallow clone would make every declaration look new.
  if (git(cwd, ["rev-parse", "--is-shallow-repository"]) !== "false") return true;
  const declaring = origin.files.filter((f) => f.text.includes(`\`${declared}\``)).map((f) => f.path);
  if (declaring.length === 0) return true;
  const since = git(cwd, ["log", "-1", "--format=%H", origin.ref, "--", ...declaring]);
  if (since === null || since === "") return true;
  const changed = git(cwd, ["log", "--format=", "--name-only", "--no-renames", "--diff-merges=first-parent", `${since}..${origin.ref}`]);
  return changed === null || changed.split("\n").some((path) => path !== "" && covers(declared, path));
}

/** The spec's declarations under `label` that are still unspent. */
export function liveDeclarations(cwd: string, spec: Spec | null | undefined, label: string): string[] {
  if (spec === null || spec === undefined || spec.closed) return [];
  return declaredPaths(spec, label).filter((declared) => !spent(cwd, spec, declared));
}

/** Whether a path is excused by the spec's declarations under `label`. */
export function exemption(cwd: string, spec: Spec | null | undefined, label: string): (path: string) => boolean {
  const live = liveDeclarations(cwd, spec, label);
  return (path) => live.some((declared) => covers(declared, path));
}
