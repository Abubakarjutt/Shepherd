/**
 * Holds a pull request that changes the files CI takes from the PR itself: the
 * workflows and the action. Everything else the gate runs comes from the base.
 *
 * Run from a BASE checkout with PR data passed as text only — never with PR
 * code on disk. Changed paths arrive on stdin, one per line.
 */

import { globMatch } from "../src/gates/glob";
import { liveDeclarations } from "../src/specs/exemptions";
import { loadSpec } from "../src/specs/loader";
import { specLine } from "../src/specs/parser";

export const GUARDED = /^(\.github\/|action\.ya?ml$)/;

/** The guarded paths a change touches that no declaration covers. */
export function undeclared(files: string[], declared: string[]): string[] {
  return files.filter((f) => GUARDED.test(f) && !declared.some((d) => d === f || globMatch(f, d)));
}

if (import.meta.main) {
  const files = (await Bun.stdin.text()).split("\n").filter((f) => f !== "");
  let declared: string[] = [];
  try {
    const id = specLine(process.env.PR_BODY ?? "");
    if (id !== null) {
      // The checkout is the base, so HEAD is the ref the spec is judged against.
      const result = await loadSpec(process.cwd(), id, "HEAD");
      if (result.ok) declared = liveDeclarations(process.cwd(), result.loaded.spec, "changes the gate");
      else console.log(`spec not loaded: ${result.error}`);
    }
  } catch (err) {
    console.log(err instanceof Error ? err.message : String(err));
  }
  const held = undeclared(files, declared);
  if (held.length === 0) {
    console.log(`gate-guard: pass (${String(files.length)} changed path(s))`);
  } else {
    console.log(`gate-guard: the gate's own files changed without a declaration in the base spec:\n${held.join("\n")}`);
    console.log('Declare them with a requirement: "Changes the gate: `path`".');
    process.exit(1);
  }
}
