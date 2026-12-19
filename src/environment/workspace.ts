import { chmodSync, cpSync, lstatSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type EnvironmentConfig, validateEnvironmentConfig } from "./config.js";
import { runWorkspaceCommand } from "./command.js";
import { sliceCodePoints } from "./text.js";
import { EnvironmentError } from "./errors.js";
import {
  MAX_STORED_COMMAND_OUTPUT_CHARS,
  MAX_WORKSPACE_CHANGED_FILES,
  MAX_WORKSPACE_DIFF_BYTES,
  MAX_WORKSPACE_STATUS_BYTES,
  type CommandResult,
  type WorkspaceState,
} from "./schemas.js";

const WORKSPACE_PREFIX = "smith-workspace-";
const WORKSPACE_BASENAME = /^smith-workspace-[A-Za-z0-9]{6}$/;

const GIT_ENV: Readonly<Record<string, string>> = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};

/** Result of copying a fixture checkout into a disposable host workspace. */
export interface PreparedWorkspace {
  path: string;
  baselineHead: string;
  setupResults: CommandResult[];
}

/** Options for creating a disposable workspace from a trusted local fixture. */
export interface PrepareWorkspaceOptions {
  sourceRepository: string;
  config: EnvironmentConfig;
  workspaceParentDir?: string;
  forbiddenRoots?: readonly string[];
}

function isInsideDirectory(parentReal: string, targetReal: string): boolean {
  const relative = path.relative(parentReal, targetReal);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function realDirectory(target: string, message: string): string {
  try {
    if (!statSync(target).isDirectory()) {
      throw new EnvironmentError("INVALID_WORKSPACE_PATH", message);
    }
    return realpathSync(target);
  } catch (error) {
    if (error instanceof EnvironmentError) throw error;
    throw new EnvironmentError("INVALID_WORKSPACE_PATH", message);
  }
}

async function runGit(
  workspaceRoot: string,
  args: readonly string[],
  maxOutputBytes = MAX_WORKSPACE_DIFF_BYTES,
): Promise<CommandResult> {
  return runWorkspaceCommand(
    {
      command: "git",
      args: [...args],
      timeoutMs: 10_000,
      maxOutputBytes,
    },
    { workspaceRoot, name: "git", extraEnv: GIT_ENV },
  );
}

function gitSucceeded(result: CommandResult): boolean {
  return result.exitCode === 0 && !result.timedOut && result.signal === null;
}

async function runSetupCommands(
  workspaceRoot: string,
  config: EnvironmentConfig,
): Promise<CommandResult[]> {
  const setup = config.commands.setup ?? [];
  const results: CommandResult[] = [];
  for (const spec of setup) {
    const result = await runWorkspaceCommand(spec, { workspaceRoot, name: "setup" });
    results.push(result);
    if (!gitSucceeded(result)) {
      throw new EnvironmentError("WORKSPACE_SETUP_FAILED", "Workspace setup command failed");
    }
  }
  return results;
}

/**
 * Copies a trusted local fixture checkout (excluding `.git` metadata) into a
 * new private temporary workspace, runs configured setup commands, and creates
 * a clean Git baseline commit for later diff/status capture.
 */
export async function prepareWorkspace(
  options: PrepareWorkspaceOptions,
): Promise<PreparedWorkspace> {
  const config = validateEnvironmentConfig(options.config);
  const sourceReal = realDirectory(
    options.sourceRepository,
    "Source repository is not an existing directory",
  );
  const requestedParent = options.workspaceParentDir ?? tmpdir();
  const parentReal = realDirectory(
    requestedParent,
    "Workspace parent is not an existing directory",
  );
  const forbiddenRoots = (options.forbiddenRoots ?? []).map((root) => {
    try {
      return realpathSync(root);
    } catch {
      return path.resolve(root);
    }
  });
  if (
    isInsideDirectory(sourceReal, parentReal) ||
    forbiddenRoots.some((root) => isInsideDirectory(root, parentReal))
  ) {
    throw new EnvironmentError(
      "INVALID_WORKSPACE_PATH",
      "Workspace parent must be outside the repository and state directory",
    );
  }
  let workspacePath: string;
  try {
    workspacePath = mkdtempSync(path.join(parentReal, WORKSPACE_PREFIX));
    chmodSync(workspacePath, 0o700);
  } catch {
    throw new EnvironmentError("WORKSPACE_PREPARE_FAILED", "Unable to create disposable workspace");
  }
  const workspaceReal = realpathSync(workspacePath);
  if (
    isInsideDirectory(sourceReal, workspaceReal) ||
    forbiddenRoots.some((root) => isInsideDirectory(root, workspaceReal))
  ) {
    rmSync(workspacePath, { recursive: true, force: true });
    throw new EnvironmentError(
      "INVALID_WORKSPACE_PATH",
      "Workspace must be outside the repository and state directory",
    );
  }
  try {
    cpSync(sourceReal, workspacePath, {
      recursive: true,
      filter: (source) => path.basename(source) !== ".git",
    });
    const setupResults = await runSetupCommands(workspacePath, config);
    for (const args of [
      ["init", "-q"],
      ["add", "-A"],
      [
        "-c",
        "user.name=Smith",
        "-c",
        "user.email=smith@localhost",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "baseline",
      ],
    ]) {
      const result = await runGit(workspacePath, args, MAX_WORKSPACE_DIFF_BYTES);
      if (!gitSucceeded(result)) {
        throw new EnvironmentError(
          "WORKSPACE_PREPARE_FAILED",
          "Unable to initialize workspace baseline",
        );
      }
    }
    const head = await runGit(workspacePath, ["rev-parse", "HEAD"], 256);
    const baselineHead = head.stdout.trim();
    if (!gitSucceeded(head) || !/^[0-9a-f]{7,64}$/.test(baselineHead)) {
      throw new EnvironmentError(
        "WORKSPACE_PREPARE_FAILED",
        "Unable to capture workspace baseline",
      );
    }
    return { path: workspaceReal, baselineHead, setupResults };
  } catch (error) {
    rmSync(workspacePath, { recursive: true, force: true });
    if (error instanceof EnvironmentError) throw error;
    throw new EnvironmentError(
      "WORKSPACE_PREPARE_FAILED",
      "Unable to prepare disposable workspace",
    );
  }
}

/** Captures a bounded Git status/diff snapshot of a disposable workspace. */
export async function captureWorkspaceState(workspaceRoot: string): Promise<WorkspaceState> {
  const root = realDirectory(workspaceRoot, "Workspace is not an existing directory");
  const add = await runGit(root, ["add", "-A"], MAX_WORKSPACE_STATUS_BYTES);
  if (!gitSucceeded(add)) {
    throw new EnvironmentError("WORKSPACE_CAPTURE_FAILED", "Unable to stage workspace changes");
  }
  const statusResult = await runGit(
    root,
    ["status", "--porcelain=v1", "--untracked-files=all"],
    MAX_WORKSPACE_STATUS_BYTES,
  );
  const filesResult = await runGit(
    root,
    ["diff", "--cached", "--name-only", "-z", "HEAD"],
    MAX_WORKSPACE_STATUS_BYTES,
  );
  const diffResult = await runGit(
    root,
    ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-color", "HEAD"],
    MAX_WORKSPACE_DIFF_BYTES,
  );
  const headResult = await runGit(root, ["rev-parse", "HEAD"], 256);
  if (
    !gitSucceeded(statusResult) ||
    !gitSucceeded(filesResult) ||
    !gitSucceeded(diffResult) ||
    !gitSucceeded(headResult)
  ) {
    throw new EnvironmentError("WORKSPACE_CAPTURE_FAILED", "Unable to capture workspace state");
  }
  const baselineHead = headResult.stdout.trim();
  if (!/^[0-9a-f]{7,64}$/.test(baselineHead)) {
    throw new EnvironmentError("WORKSPACE_CAPTURE_FAILED", "Unable to resolve workspace baseline");
  }
  const rawFiles = filesResult.stdout.split("\0").filter((entry) => entry !== "");
  const changedFiles = rawFiles.slice(0, MAX_WORKSPACE_CHANGED_FILES);
  const filesTruncated = rawFiles.length > MAX_WORKSPACE_CHANGED_FILES;
  const status = statusResult.stdout.slice(0, MAX_WORKSPACE_STATUS_BYTES);
  const diff = diffResult.stdout.slice(0, MAX_WORKSPACE_DIFF_BYTES);
  const truncated =
    statusResult.truncated.stdout ||
    filesResult.truncated.stdout ||
    diffResult.truncated.stdout ||
    filesTruncated ||
    statusResult.stdout.length > MAX_WORKSPACE_STATUS_BYTES ||
    diffResult.stdout.length > MAX_WORKSPACE_DIFF_BYTES;
  return {
    baselineHead,
    dirty: status.trim() !== "" || changedFiles.length > 0 || diff !== "",
    status,
    changedFiles,
    diff,
    truncated,
  };
}

/** Bounds stored check outputs for persistence in session action results. */
export function clipStoredCommandResult(result: CommandResult): CommandResult {
  const clip = (value: string): { value: string; truncated: boolean } => {
    if (value.length <= MAX_STORED_COMMAND_OUTPUT_CHARS) return { value, truncated: false };
    return {
      value: `${sliceCodePoints(value, MAX_STORED_COMMAND_OUTPUT_CHARS)}\n[truncated]`,
      truncated: true,
    };
  };
  const stdout = clip(result.stdout);
  const stderr = clip(result.stderr);
  return {
    ...result,
    stdout: stdout.value,
    stderr: stderr.value,
    truncated: {
      stdout: result.truncated.stdout || stdout.truncated,
      stderr: result.truncated.stderr || stderr.truncated,
    },
  };
}

/** Removes a host-created disposable workspace directory by validated name. */
export function disposeWorkspace(workspacePath: string): void {
  if (typeof workspacePath !== "string" || workspacePath.trim() === "") {
    throw new EnvironmentError("INVALID_WORKSPACE_PATH", "Workspace path must be non-empty");
  }
  const resolved = path.resolve(workspacePath);
  if (!WORKSPACE_BASENAME.test(path.basename(resolved))) {
    throw new EnvironmentError(
      "INVALID_WORKSPACE_PATH",
      "Workspace path is not a Smith disposable workspace",
    );
  }
  try {
    const stats = lstatSync(resolved);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new EnvironmentError(
        "INVALID_WORKSPACE_PATH",
        "Workspace path is not a regular directory",
      );
    }
  } catch (error) {
    if (error instanceof EnvironmentError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return;
    throw new EnvironmentError("INVALID_WORKSPACE_PATH", "Workspace path is not accessible");
  }
  rmSync(resolved, { recursive: true, force: true });
}
