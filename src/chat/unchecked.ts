/**
 * Did anything check the code after it was last edited? Watches the tools a
 * turn actually ran, so the answer does not depend on what the model says.
 */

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

export function isCheckCommand(command: string, configured: readonly string[] = []): boolean {
  if (configured.some((c) => c !== "" && command.includes(c))) return true;
  return command.split(/&&|\|\||[;|\n]/).some((part) => {
    const bare = part.trim().replace(/^(?:(?:[A-Za-z_]\w*=\S*|env|time)\s+)+/, "");
    return CHECKS.some((re) => re.test(bare));
  });
}

export class CheckWatch {
  private readonly edited = new Set<string>();
  private failed = false;
  /** Background checks still running. */
  private readonly jobs = new Set<string>();

  constructor(private readonly configured: readonly string[] = []) {}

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
    if (passed) this.edited.clear();
    this.failed = !passed;
  }

  /** What to tell the person at the end of the turn, if anything. */
  notice(): string | undefined {
    if (this.edited.size === 0) return undefined;
    const files = [...this.edited];
    const named = files.slice(0, 3).join(", ") + (files.length > 3 ? ` and ${String(files.length - 3)} more` : "");
    return this.failed
      ? `unchecked: the last check after editing ${named} did not pass`
      : `unchecked: no test, typecheck or build ran after editing ${named}`;
  }
}
