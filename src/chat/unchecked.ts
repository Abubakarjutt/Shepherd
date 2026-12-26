/**
 * Did anything check the code after it was last edited? Watches the tools a
 * turn actually ran, so the answer does not depend on what the model says.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

/** A command segment that starts a test run, a typecheck, a lint or a build. */
const CHECKS: readonly RegExp[] = [
  /^(?:bun|npm|pnpm|yarn)(?:\s+run)?\s+(?:test|typecheck|type-check|lint|build|check)(?![\w-])/,
  /^(?:(?:bunx|npx)\s+)?(?:tsc|vitest|jest|mocha|eslint|biome|playwright\s+test)(?![\w-])/,
  /^(?:python3?\s+-m\s+)?(?:pytest|unittest|mypy|ruff)(?![\w-])/,
  /^cargo\s+(?:test|check|build|clippy|nextest|tauri\s+build)(?![\w-])/,
  /^(?:go|swift|zig|dotnet)\s+(?:test|build|vet)(?![\w-])/,
  /^(?:mvn|gradle|\.\/gradlew)\s+(?:\S+\s+)*?(?:test|build|check|verify)(?![\w-])/,
  /^(?:make|just)(?:\s+(?:test|check|lint|build|all))?\s*$/,
];

/** Files whose edits nothing needs to run. */
const PROSE = /\.(?:md|mdx|txt|rst)$/i;

/** Flags that list or describe instead of running. */
const NOT_A_RUN = /(?:^|\s)(?:--help|--version|--collect-only|--list[\w-]*|--dry-run|-h)(?=\s|=|$)/;

/**
 * True when the command's exit status is the check's own: after `||`, a pipe,
 * `;` or a background `&`, a failed check can still exit 0.
 */
export function isCheckCommand(command: string, configured: readonly string[] = []): boolean {
  const typed = command.trim();
  if (configured.includes(typed)) return true;
  if (/\|\||[;|\n]|(?<!&)&(?!&)/.test(typed.replace(/\d*>&\d+|&>\S+/g, ""))) return false;
  return typed.split("&&").some((part) => {
    const bare = part.trim().replace(/^(?:(?:[A-Za-z_]\w*=\S*|env|time)\s+)+/, "");
    if (NOT_A_RUN.test(bare)) return false;
    return CHECKS.some((re) => re.test(bare)) || configured.some((c) => c !== "" && bare.startsWith(c));
  });
}

/** Changed and untracked files with a hash of each; null outside a git workspace. */
function treeState(root: string): Map<string, string> | null {
  const listed = Bun.spawnSync(["git", "status", "--porcelain", "-z", "-uall", "--no-renames"], { cwd: root, stderr: "ignore" });
  if (listed.exitCode !== 0) return null;
  const state = new Map<string, string>();
  for (const entry of listed.stdout.toString().split("\0")) {
    const file = entry.slice(3);
    // `.shepherd` is the harness's own state.
    if (file === "" || PROSE.test(file) || file.startsWith(".shepherd/")) continue;
    let hash = "gone";
    try {
      hash = String(Bun.hash(readFileSync(join(root, file))));
    } catch {
      // deleted
    }
    state.set(file, hash);
  }
  return state;
}

export class CheckWatch {
  private readonly edited = new Set<string>();
  private failed = false;
  /** Background checks still running. */
  private readonly jobs = new Set<string>();
  /** The tree as last known good: at the start of the turn or the last passing check. */
  private checked: Map<string, string> | null;

  constructor(
    private readonly configured: readonly string[] = [],
    private readonly root?: string,
  ) {
    this.checked = root === undefined ? null : treeState(root);
  }

  /** Files changed since then by any means, a shell command included. */
  private changedOnDisk(): string[] {
    if (this.root === undefined || this.checked === null) return [];
    const before = this.checked;
    return [...(treeState(this.root) ?? [])].filter(([file, hash]) => before.get(file) !== hash).map(([file]) => file);
  }

  /** A tool that ran (never one that was declined or blocked). */
  saw(tool: string, input: unknown, content: string, isError: boolean): void {
    const args = (input ?? {}) as Record<string, unknown>;
    if (tool === "write_file" || tool === "edit_file") {
      const file = args["path"];
      if (isError || typeof file !== "string" || PROSE.test(file)) return;
      this.edited.add(file);
      this.failed = false; // an earlier result says nothing about this edit
      this.jobs.clear();
    } else if (tool === "run_command") {
      const command = args["command"];
      if (typeof command !== "string" || !isCheckCommand(command, this.configured)) return;
      const job = /^background job (\S+) started/.exec(content)?.[1];
      if (job !== undefined) this.jobs.add(job);
      else this.finished(!isError && /^(?:\[output truncated\] )?exit code: 0(?!\d)/.test(content));
    } else if (tool === "jobs") {
      const done = /^job (\S+): completed \(exit code (\d+)/.exec(content);
      if (done !== null && this.jobs.delete(done[1] ?? "")) this.finished(done[2] === "0");
    }
  }

  private finished(passed: boolean): void {
    if (passed) {
      this.edited.clear();
      if (this.root !== undefined) this.checked = treeState(this.root);
    }
    this.failed = !passed;
  }

  /** What to tell the person at the end of the turn, if anything. */
  /** True when the last check after an edit failed. */
  get lastFailed(): boolean {
    return this.failed;
  }

  notice(): string | undefined {
    const files = [...new Set([...this.edited, ...this.changedOnDisk()])];
    if (files.length === 0) return undefined;
    const named = files.slice(0, 3).join(", ") + (files.length > 3 ? ` and ${String(files.length - 3)} more` : "");
    return this.failed
      ? `unchecked: the last check after editing ${named} did not pass`
      : `unchecked: no test, typecheck or build ran after editing ${named}`;
  }
}
