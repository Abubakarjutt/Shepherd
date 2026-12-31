/**
 * Did anything check the code after it was last edited? Watches the tools a
 * turn actually ran, so the answer does not depend on what the model says.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

/** A command segment that starts a test run, a typecheck, a lint, a build or a gate. */
const CHECKS: readonly RegExp[] = [
  /^(?:bun|npm|pnpm|yarn)(?:\s+run)?\s+(?:test|typecheck|type-check|lint|build|check|gate)(?![\w-])/,
  /^(?:(?:bunx|npx)\s+)?(?:tsc|vitest|jest|mocha|eslint|biome|playwright\s+test)(?![\w-])/,
  /^(?:python3?\s+-m\s+)?(?:pytest|unittest|mypy|ruff)(?![\w-])/,
  /^cargo\s+(?:test|check|build|clippy|nextest|tauri\s+build)(?![\w-])/,
  /^(?:go|swift|zig|dotnet)\s+(?:test|build|vet)(?![\w-])/,
  /^(?:mvn|gradle|\.\/gradlew)\s+(?:\S+\s+)*?(?:test|build|check|verify)(?![\w-])/,
  /^(?:make|just)(?:\s+(?:test|check|lint|build|all))?\s*$/,
  /^shepherd\s+gate(?![\w-])/,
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

/** Why a `run_command` result counts as failed: a non-zero exit or a timeout. */
export function runFailure(output: string): string | undefined {
  const found = /^(?:\[output truncated\] )?(?:exit code: (?!0\b)(\S+)|command (timed out))/.exec(output);
  if (found === null) return undefined;
  return found[2] ?? `exit code ${found[1] ?? "unknown"}`;
}

function sameTree(a: Map<string, string>, b: Map<string, string>): boolean {
  return a.size === b.size && [...a].every(([file, hash]) => b.get(file) === hash);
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
  /** Each check's latest result on the code as it is now: command → passed. */
  private readonly results = new Map<string, boolean>();
  private latestFailed = false;
  /** The tree the latest result was measured on. */
  private measured: Map<string, string> | null = null;
  /** Background checks still running: job id → command. */
  private readonly jobs = new Map<string, string>();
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
      this.forget(); // an earlier result says nothing about this edit
      this.jobs.clear();
    } else if (tool === "run_command") {
      const command = args["command"];
      if (typeof command !== "string") return;
      if (!isCheckCommand(command, this.configured)) {
        this.forgetIfChanged(); // a shell command may have edited the code
        return;
      }
      const job = /^background job (\S+) started/.exec(content)?.[1];
      if (job !== undefined) this.jobs.set(job, command);
      else this.finished(command.trim(), !isError && /^(?:\[output truncated\] )?exit code: 0(?!\d)/.test(content));
    } else if (tool === "jobs") {
      const done = /^job (\S+): completed \(exit code (\d+)/.exec(content);
      const command = this.jobs.get(done?.[1] ?? "");
      if (done !== null && command !== undefined && this.jobs.delete(done[1] ?? "")) this.finished(command.trim(), done[2] === "0");
    }
  }

  private forget(): void {
    this.results.clear();
    this.latestFailed = false;
  }

  private forgetIfChanged(): void {
    if (this.root === undefined || this.measured === null) return;
    const now = treeState(this.root);
    if (now !== null && !sameTree(now, this.measured)) this.forget();
  }

  private finished(command: string, passed: boolean): void {
    this.results.set(command, passed);
    this.latestFailed = !passed;
    this.measured = this.root === undefined ? null : treeState(this.root);
    if (passed && !this.lastFailed) {
      this.edited.clear();
      if (this.root !== undefined) this.checked = this.measured;
    }
  }

  /** True when a check of the code as it is now failed; another one passing does not undo that. */
  get lastFailed(): boolean {
    return this.latestFailed || this.configured.some((command) => this.results.get(command) === false);
  }

  /** The configured checks still to run: none twice on the same code. */
  pending(): string[] {
    if (this.notice() === undefined) return [];
    this.forgetIfChanged();
    return this.configured.filter((command) => !this.results.has(command));
  }

  /** What to tell the person at the end of the turn, if anything. */
  notice(): string | undefined {
    const files = [...new Set([...this.edited, ...this.changedOnDisk()])];
    if (files.length === 0) return undefined;
    const named = files.slice(0, 3).join(", ") + (files.length > 3 ? ` and ${String(files.length - 3)} more` : "");
    return this.lastFailed
      ? `unchecked: the last check after editing ${named} did not pass`
      : `unchecked: no test, typecheck or build ran after editing ${named}`;
  }
}
