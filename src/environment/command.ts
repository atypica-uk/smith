import { spawn } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
  DEFAULT_COMMAND_OUTPUT_BYTES,
  DEFAULT_COMMAND_TIMEOUT_MS,
  type CommandSpec,
} from "./config.js";
import { EnvironmentError } from "./errors.js";
import type { CommandResult } from "./schemas.js";

interface OutputCapture {
  push(chunk: Buffer): void;
  text(): string;
  readonly truncated: boolean;
}

function decodePrefix(buffer: Buffer, truncated: boolean): string {
  if (!truncated) return buffer.toString("utf8");
  let end = buffer.length;
  while (end > 0) {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, end));
    } catch {
      end -= 1;
    }
  }
  return "";
}

function createCapture(maxBytes: number): OutputCapture {
  const chunks: Buffer[] = [];
  let total = 0;
  let truncated = false;
  return {
    push(chunk) {
      if (chunk.length === 0) return;
      const remaining = maxBytes - total;
      if (remaining <= 0) {
        truncated = true;
        return;
      }
      if (chunk.length > remaining) {
        chunks.push(chunk.subarray(0, remaining));
        total = maxBytes;
        truncated = true;
        return;
      }
      chunks.push(chunk);
      total += chunk.length;
    },
    text() {
      return decodePrefix(Buffer.concat(chunks), truncated);
    },
    get truncated() {
      return truncated;
    },
  };
}

function workspaceRootOrThrow(workspaceRoot: string): string {
  if (typeof workspaceRoot !== "string" || workspaceRoot.trim() === "") {
    throw new EnvironmentError("INVALID_WORKSPACE_PATH", "Workspace root must be a non-empty path");
  }
  try {
    if (!statSync(workspaceRoot).isDirectory()) {
      throw new EnvironmentError("INVALID_WORKSPACE_PATH", "Workspace root is not a directory");
    }
    return realpathSync(workspaceRoot);
  } catch (error) {
    if (error instanceof EnvironmentError) throw error;
    throw new EnvironmentError("INVALID_WORKSPACE_PATH", "Workspace root is not a directory");
  }
}

function resolveCwd(root: string, cwd: string | undefined): string | null {
  const relative = cwd ?? ".";
  if (
    path.isAbsolute(relative) ||
    /^[A-Za-z]:/.test(relative) ||
    relative.includes("\0") ||
    relative.split(/[\\/]/).includes("..")
  ) {
    return null;
  }
  const resolved = path.resolve(root, relative);
  const rel = path.relative(root, resolved);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  try {
    const stats = statSync(resolved);
    if (!stats.isDirectory()) return null;
    const real = realpathSync(resolved);
    const realRel = path.relative(root, real);
    if (realRel === ".." || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
      return null;
    }
    return real;
  } catch {
    return null;
  }
}

/**
 * Runs one configured argv command in a host workspace with no shell, minimal
 * PATH-only environment, timeout process-group kill and bounded stream capture.
 */
export function runWorkspaceCommand(
  spec: CommandSpec,
  options: {
    workspaceRoot: string;
    name: string;
    extraEnv?: Readonly<Record<string, string>>;
  },
): Promise<CommandResult> {
  return new Promise<CommandResult>((resolve) => {
    const root = workspaceRootOrThrow(options.workspaceRoot);
    const started = Date.now();
    const startedAt = new Date(started).toISOString();
    const args = spec.args ?? [];
    const timeoutMs = spec.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    const maxOutputBytes = spec.maxOutputBytes ?? DEFAULT_COMMAND_OUTPUT_BYTES;
    const cwd = resolveCwd(root, spec.cwd);
    if (cwd === null) {
      resolve({
        name: options.name,
        command: spec.command,
        args,
        cwd: spec.cwd ?? ".",
        exitCode: null,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "Command working directory is not accessible",
        truncated: { stdout: false, stderr: false },
        durationMs: Date.now() - started,
        startedAt,
      });
      return;
    }
    const stdout = createCapture(maxOutputBytes);
    const stderr = createCapture(maxOutputBytes);
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "",
      ...(options.extraEnv ?? {}),
    };
    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(spec.command, args, {
        cwd,
        env,
        shell: false,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      resolve({
        name: options.name,
        command: spec.command,
        args,
        cwd: spec.cwd ?? ".",
        exitCode: null,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "Unable to start command",
        truncated: { stdout: false, stderr: false },
        durationMs: Date.now() - started,
        startedAt,
      });
      return;
    }
    const finish = (exitCode: number | null, signal: string | null) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      const relativeCwd = path.relative(root, cwd).split(path.sep).join("/") || ".";
      resolve({
        name: options.name,
        command: spec.command,
        args,
        cwd: relativeCwd,
        exitCode,
        signal,
        timedOut,
        stdout: stdout.text(),
        stderr: stderr.text(),
        truncated: { stdout: stdout.truncated, stderr: stderr.truncated },
        durationMs: Math.max(0, Date.now() - started),
        startedAt,
      });
    };
    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    child.on("error", () => {
      if (!settled) {
        stderr.push(Buffer.from("Unable to start command"));
        finish(null, null);
      }
    });
    child.on("close", (code, signal) => {
      finish(code, signal);
    });
    timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      if (child.pid !== undefined && process.platform !== "win32") {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            timedOut = true;
          }
        }
      } else {
        try {
          child.kill("SIGKILL");
        } catch {
          timedOut = true;
        }
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      try {
        child.unref();
      } catch {
        timedOut = true;
      }
      finish(null, "SIGKILL");
    }, timeoutMs);
  });
}
