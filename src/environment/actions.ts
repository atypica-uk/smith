import { statSync } from "node:fs";
import { runWorkspaceCommand } from "./command.js";
import type { EnvironmentConfig } from "./config.js";
import type { CommandResult, WorkspaceState } from "./schemas.js";
import { sliceCodePoints } from "./text.js";
import { captureWorkspaceState } from "./workspace.js";

function workspaceAvailable(workspaceRoot: string): boolean {
  try {
    return statSync(workspaceRoot).isDirectory();
  } catch {
    return false;
  }
}

/** Maximum bounded failure feedback characters fed back to a repair turn. */
export const MAX_REPAIR_FEEDBACK_CHARS = 8_000;

/** Outcome of evaluating the configured checks for a publish-change action. */
export type PublishEvaluation =
  | { status: "ready"; checks: CommandResult[]; workspace: WorkspaceState }
  | {
      status: "blocked";
      reason: "no_environment" | "no_checks" | "no_workspace" | "workspace_capture_failed";
      checks: CommandResult[];
      workspace?: WorkspaceState;
    }
  | {
      status: "failed_checks";
      checks: CommandResult[];
      workspace?: WorkspaceState;
      feedback: string;
    };

/** Options controlling dry-run publish-change check evaluation. */
export interface EvaluatePublishOptions {
  config?: EnvironmentConfig;
  workspaceRoot?: string;
}

function commandFailed(result: CommandResult): boolean {
  return result.exitCode !== 0 || result.timedOut || result.exitCode === null;
}

/** Builds bounded feedback text from the most recent failed check result. */
export function buildRepairFeedback(checks: readonly CommandResult[]): string {
  const failed = [...checks].reverse().find(commandFailed) ?? checks[checks.length - 1];
  if (failed === undefined) return "Host checks failed without command output.";
  const lines = [
    `Host check failed (${failed.name}): ${failed.command}`,
    failed.timedOut
      ? "The command timed out."
      : `Exit code: ${failed.exitCode ?? "none"}${failed.signal === null ? "" : ` (signal ${failed.signal})`}`,
    "Fix the workspace and request publish_change again if appropriate.",
  ];
  if (failed.stdout !== "") lines.push("stdout:", failed.stdout);
  if (failed.stderr !== "") lines.push("stderr:", failed.stderr);
  if (failed.truncated.stdout || failed.truncated.stderr) {
    lines.push("Command output was truncated.");
  }
  const text = lines.join("\n");
  const marker = "\n[truncated]";
  if (text.length <= MAX_REPAIR_FEEDBACK_CHARS) return text;
  return `${sliceCodePoints(text, MAX_REPAIR_FEEDBACK_CHARS - marker.length)}${marker}`;
}

/**
 * Evaluates configured non-setup check commands in the host workspace and
 * captures a bounded workspace diff/status snapshot. Missing config/checks or
 * capture failures produce explicit blocked evaluations; failed checks return
 * bounded feedback for a repair turn.
 */
export async function evaluatePublishChecks(
  options: EvaluatePublishOptions,
): Promise<PublishEvaluation> {
  if (options.config === undefined) {
    return { status: "blocked", reason: "no_environment", checks: [] };
  }
  if (options.workspaceRoot === undefined || !workspaceAvailable(options.workspaceRoot)) {
    return { status: "blocked", reason: "no_workspace", checks: [] };
  }
  const checkNames = Object.keys(options.config.commands)
    .filter((name) => name !== "setup")
    .sort((left, right) => left.localeCompare(right));
  const checks: CommandResult[] = [];
  if (checkNames.length === 0) {
    try {
      const workspace = await captureWorkspaceState(options.workspaceRoot);
      return { status: "blocked", reason: "no_checks", checks, workspace };
    } catch {
      return { status: "blocked", reason: "no_checks", checks };
    }
  }
  let allPassed = true;
  for (const name of checkNames) {
    for (const spec of options.config.commands[name] ?? []) {
      if (!workspaceAvailable(options.workspaceRoot)) {
        return { status: "blocked", reason: "no_workspace", checks };
      }
      let result: CommandResult;
      try {
        result = await runWorkspaceCommand(spec, {
          workspaceRoot: options.workspaceRoot,
          name,
        });
      } catch {
        return {
          status: "blocked",
          reason: workspaceAvailable(options.workspaceRoot)
            ? "workspace_capture_failed"
            : "no_workspace",
          checks,
        };
      }
      checks.push(result);
      if (commandFailed(result)) {
        allPassed = false;
        break;
      }
    }
    if (!allPassed) break;
  }
  let workspace: WorkspaceState | undefined;
  try {
    workspace = await captureWorkspaceState(options.workspaceRoot);
  } catch {
    return {
      status: "blocked",
      reason: workspaceAvailable(options.workspaceRoot)
        ? "workspace_capture_failed"
        : "no_workspace",
      checks,
    };
  }
  if (!allPassed) {
    return {
      status: "failed_checks",
      checks,
      workspace,
      feedback: buildRepairFeedback(checks),
    };
  }
  return { status: "ready", checks, workspace };
}
