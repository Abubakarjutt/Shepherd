/**
 * plan mode — read-only exploration with a plan-approval seam (C6). While the
 * session is in "plan" mode the turn's toolset is restricted to the read-only
 * allowlist below plus exit_plan_mode; write_file / edit_file / run_command /
 * jobs / task and every MCP extra tool are excluded fail-closed by absence, so
 * a model call to them hits the loop's unknown-tool error instead of executing.
 * The exit_plan_mode tool presents the plan through the approval seam: approve
 * ends plan mode and feeds the plan back as the execution directive, reject
 * returns an is_error telling the model to revise — the mode restricts
 * capability, it never relaxes approval.
 */

import type { ToolExecutor } from "../tools/index";
import type { ApprovalRequest } from "../types";

/**
 * The read-only allowlist: tools that observe without mutating the workspace or
 * spawning anything. Everything else (write_file, edit_file, run_command, jobs,
 * task, MCP extra tools) is excluded in plan mode — fail-closed by absence.
 */
export const PLAN_MODE_READ_ONLY_TOOLS: readonly string[] = [
  "read_file",
  "glob",
  "grep",
  "find_code",
  "file_api",
  "trace_calls",
  "repo_map",
  "web_fetch",
  "use_skill",
  "question",
  "todo",
];

/** Keep only the read-only tools (order preserved). */
export function filterPlanModeTools(tools: readonly ToolExecutor[]): ToolExecutor[] {
  return tools.filter((t) => PLAN_MODE_READ_ONLY_TOOLS.includes(t.name));
}

export interface ExitPlanModeToolOptions {
  /** Host seam: presents the plan and returns true when the user approves it. */
  approve: (request: ApprovalRequest) => Promise<boolean>;
  /** Called after approval so the session can exit plan mode and record the plan. */
  onApproved: (plan: string) => void;
}

export function createExitPlanModeTool(options: ExitPlanModeToolOptions): ToolExecutor {
  return {
    name: "exit_plan_mode",
    definition: {
      name: "exit_plan_mode",
      description:
        "Present your plan to the user for approval. Use this once you have explored enough (read-only tools only are available in plan mode) — pass a complete, specific plan covering the files/changes you will make and how you will verify them. If the user approves, execution begins with your full toolset; if they reject, revise the plan and call this tool again. Never use it before you have a concrete plan.",
      strict: true,
      input_schema: {
        type: "object",
        properties: {
          plan: {
            type: "string",
            description: "The complete plan: files/changes to make and how to verify them",
          },
        },
        required: ["plan"],
        additionalProperties: false,
      },
    },
    async execute(input: unknown) {
      const rec = input as Record<string, unknown>;
      const plan = typeof rec["plan"] === "string" ? rec["plan"].trim() : "";
      if (plan === "") return { content: "plan must be a non-empty string", isError: true };
      let approved: boolean;
      try {
        approved = await options.approve({
          tool: "exit_plan_mode",
          resource: plan,
          reason: "plan mode — approve to begin execution, or reject to revise",
        });
      } catch (err) {
        return { content: `plan approval failed: ${err instanceof Error ? err.message : String(err)}`, isError: true };
      }
      if (!approved) {
        return {
          content:
            "The user rejected the plan. Revise it and call exit_plan_mode again — you remain in read-only plan mode.",
          isError: true,
        };
      }
      options.onApproved(plan);
      return { content: "Plan approved — execute the approved plan." };
    },
  };
}