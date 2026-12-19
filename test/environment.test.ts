import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  captureWorkspaceState,
  disposeWorkspace,
  EnvironmentError,
  evaluatePublishChecks,
  loadEnvironmentConfig,
  MAX_COMMAND_OUTPUT_BYTES,
  MAX_ENVIRONMENT_CONFIG_BYTES,
  MAX_WORKSPACE_DIFF_BYTES,
  prepareWorkspace,
  runWorkspaceCommand,
  validateEnvironmentConfig,
} from "../src/index.js";

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(directory);
  return directory;
}

function expectEnvironmentError(action: () => unknown, code: string): void {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(EnvironmentError);
    expect((error as EnvironmentError).code).toBe(code);
    return;
  }
  throw new Error(`Expected EnvironmentError(${code})`);
}

async function expectAsyncEnvironmentError(
  action: Promise<unknown>,
  code: string,
): Promise<EnvironmentError> {
  try {
    await action;
  } catch (error) {
    expect(error).toBeInstanceOf(EnvironmentError);
    expect((error as EnvironmentError).code).toBe(code);
    return error as EnvironmentError;
  }
  throw new Error(`Expected EnvironmentError(${code})`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const directory = tempDirs.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

describe("environment config", () => {
  it("validates versioned named command arrays and loads explicit JSON files", () => {
    const config = validateEnvironmentConfig({
      version: 1,
      commands: {
        setup: [{ command: "node", args: ["-e", "console.log('setup')"] }],
        test: [
          {
            command: "node",
            args: ["--test"],
            cwd: "tests",
            timeoutMs: 5_000,
            maxOutputBytes: 4_096,
          },
        ],
        lint: [{ command: "node", args: ["lint.mjs"] }],
      },
    });
    expect(config.version).toBe(1);
    expect(Object.keys(config.commands)).toEqual(["setup", "test", "lint"]);
    expect(config.commands.test?.[0]).toMatchObject({
      command: "node",
      cwd: "tests",
      timeoutMs: 5_000,
      maxOutputBytes: 4_096,
    });

    const configDir = tempDir("smith-env-config-");
    const configPath = path.join(configDir, "environment.json");
    writeFileSync(
      configPath,
      JSON.stringify({ version: 1, commands: { test: [{ command: "node" }] } }),
    );
    expect(loadEnvironmentConfig(configPath)).toEqual({
      version: 1,
      commands: { test: [{ command: "node" }] },
    });

    const missing = path.join(configDir, "missing.json");
    expectEnvironmentError(() => loadEnvironmentConfig(missing), "ENVIRONMENT_CONFIG_NOT_FOUND");
    const directoryPath = path.join(configDir, "dir");
    mkdirSync(directoryPath);
    expectEnvironmentError(() => loadEnvironmentConfig(directoryPath), "INVALID_ENVIRONMENT_PATH");
    expectEnvironmentError(() => loadEnvironmentConfig("   "), "INVALID_ENVIRONMENT_PATH");

    const badJson = path.join(configDir, "bad.json");
    writeFileSync(badJson, "{bad");
    expectEnvironmentError(() => loadEnvironmentConfig(badJson), "INVALID_ENVIRONMENT_CONFIG");

    const tooLarge = path.join(configDir, "large.json");
    writeFileSync(tooLarge, "x".repeat(MAX_ENVIRONMENT_CONFIG_BYTES + 1));
    expectEnvironmentError(() => loadEnvironmentConfig(tooLarge), "ENVIRONMENT_CONFIG_TOO_LARGE");
  });

  it("rejects malformed environment configs", () => {
    const invalidConfigs = [
      null,
      [],
      {},
      { version: 2, commands: { test: [{ command: "node" }] } },
      { version: 1, commands: {} },
      { version: 1, commands: { Bad: [{ command: "node" }] } },
      { version: 1, commands: { test: [] } },
      { version: 1, commands: { test: [{ command: "   " }] } },
      { version: 1, commands: { test: [{ command: "node\0" }] } },
      { version: 1, commands: { test: [{ command: "node", args: ["x".repeat(2_049)] }] } },
      { version: 1, commands: { test: [{ command: "node", args: Array(65).fill("x") }] } },
      { version: 1, commands: { test: [{ command: "node", cwd: "/tmp" }] } },
      { version: 1, commands: { test: [{ command: "node", cwd: "../outside" }] } },
      { version: 1, commands: { test: [{ command: "node", timeoutMs: 99 }] } },
      { version: 1, commands: { test: [{ command: "node", timeoutMs: 300_001 }] } },
      { version: 1, commands: { test: [{ command: "node", maxOutputBytes: 255 }] } },
      { version: 1, commands: { test: [{ command: "node", maxOutputBytes: 65_537 }] } },
      { version: 1, commands: { test: [{ command: "node", extra: true }] } },
      {
        version: 1,
        commands: Object.fromEntries(
          Array.from({ length: 9 }, (_, index) => [`cmd-${index}`, [{ command: "node" }]]),
        ),
      },
      {
        version: 1,
        commands: { test: Array.from({ length: 9 }, () => ({ command: "node" })) },
      },
      {
        version: 1,
        commands: Object.fromEntries(
          Array.from({ length: 5 }, (_, index) => [
            `cmd-${index}`,
            Array.from({ length: 4 }, () => ({ command: "node" })),
          ]),
        ),
      },
    ];
    for (const invalid of invalidConfigs) {
      expectEnvironmentError(
        () => validateEnvironmentConfig(invalid),
        "INVALID_ENVIRONMENT_CONFIG",
      );
    }
  });
});

describe("workspace commands", () => {
  it("runs argv commands directly with pass/fail results and minimal environment", async () => {
    const workspace = tempDir("smith-command-workspace-");
    const args = ["-e", "console.log(process.argv.slice(1).join(','))", "a", "b"];
    const pass = await runWorkspaceCommand(
      { command: "node", args, timeoutMs: 5_000, maxOutputBytes: 1_024 },
      { workspaceRoot: workspace, name: "test" },
    );
    expect(pass).toMatchObject({
      name: "test",
      command: "node",
      args,
      cwd: ".",
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: "a,b\n",
      stderr: "",
      truncated: { stdout: false, stderr: false },
    });
    expect(pass.durationMs).toBeGreaterThanOrEqual(0);
    expect(pass.startedAt).toMatch(/Z$/);

    const fail = await runWorkspaceCommand(
      { command: "node", args: ["-e", "console.error('bad'); process.exit(3)"] },
      { workspaceRoot: workspace, name: "test" },
    );
    expect(fail.exitCode).toBe(3);
    expect(fail.stderr).toContain("bad");
    expect(fail.timedOut).toBe(false);

    const previousSecret = process.env.SMITH_TEST_SECRET;
    process.env.SMITH_TEST_SECRET = "must-not-leak";
    try {
      const envResult = await runWorkspaceCommand(
        { command: "node", args: ["-e", "console.log(Object.keys(process.env).sort().join(','))"] },
        { workspaceRoot: workspace, name: "test" },
      );
      expect(envResult.exitCode).toBe(0);
      expect(envResult.stdout).toContain("PATH");
      expect(envResult.stdout).not.toContain("SMITH_TEST_SECRET");
      expect(envResult.stdout).not.toContain("must-not-leak");
    } finally {
      if (previousSecret === undefined) delete process.env.SMITH_TEST_SECRET;
      else process.env.SMITH_TEST_SECRET = previousSecret;
    }

    const missingCwd = await runWorkspaceCommand(
      { command: "node", cwd: "missing" },
      { workspaceRoot: workspace, name: "test" },
    );
    expect(missingCwd.exitCode).toBeNull();
    expect(missingCwd.stderr).toBe("Command working directory is not accessible");

    const missingCommand = await runWorkspaceCommand(
      { command: "smith-command-that-does-not-exist" },
      { workspaceRoot: workspace, name: "test" },
    );
    expect(missingCommand.exitCode).toBeNull();
    expect(missingCommand.stderr).toContain("Unable to start command");
  });

  it("times out processes and bounds multi-byte output streams", async () => {
    const workspace = tempDir("smith-command-workspace-");
    const timeout = await runWorkspaceCommand(
      { command: "node", args: ["-e", "setTimeout(() => {}, 5000)"], timeoutMs: 100 },
      { workspaceRoot: workspace, name: "test" },
    );
    expect(timeout.timedOut).toBe(true);
    expect(timeout.exitCode).toBeNull();
    expect(timeout.durationMs).toBeLessThan(3_000);

    const bounded = await runWorkspaceCommand(
      {
        command: "node",
        args: [
          "-e",
          "process.stdout.write('x'.repeat(5000)); process.stderr.write('é'.repeat(500))",
        ],
        maxOutputBytes: 256,
      },
      { workspaceRoot: workspace, name: "test" },
    );
    expect(bounded.exitCode).toBe(0);
    expect(bounded.truncated).toEqual({ stdout: true, stderr: true });
    expect(Buffer.byteLength(bounded.stdout, "utf8")).toBeLessThanOrEqual(256);
    expect(Buffer.byteLength(bounded.stderr, "utf8")).toBeLessThanOrEqual(256);
    expect(bounded.stdout).not.toContain("\uFFFD");
    expect(bounded.stderr).not.toContain("\uFFFD");
    expect(MAX_COMMAND_OUTPUT_BYTES).toBe(65_536);

    const detachedScript = [
      "const { spawn } = require('node:child_process');",
      "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 2000)'], {",
      "  detached: true,",
      "  stdio: 'inherit',",
      "});",
      "child.unref();",
      "setTimeout(() => {}, 5000);",
    ].join("\n");
    const detached = await runWorkspaceCommand(
      {
        command: "node",
        args: ["-e", detachedScript],
        timeoutMs: 100,
      },
      { workspaceRoot: workspace, name: "test" },
    );
    expect(detached.timedOut).toBe(true);
    expect(detached.exitCode).toBeNull();
    expect(detached.signal).toBe("SIGKILL");
    expect(detached.durationMs).toBeLessThan(1_000);
  });

  it("returns blocked evaluations for missing or deleted workspaces", async () => {
    const config = validateEnvironmentConfig({
      version: 1,
      commands: {
        test: [{ command: "node", args: ["-e", "process.exit(0)"] }],
      },
    });
    const missing = await evaluatePublishChecks({
      config,
      workspaceRoot: path.join(tempDir("smith-missing-workspace-"), "gone"),
    });
    expect(missing).toEqual({ status: "blocked", reason: "no_workspace", checks: [] });
    const noWorkspace = await evaluatePublishChecks({ config });
    expect(noWorkspace).toEqual({ status: "blocked", reason: "no_workspace", checks: [] });
    const noEnvironment = await evaluatePublishChecks({ workspaceRoot: tempDir("smith-env-") });
    expect(noEnvironment).toEqual({ status: "blocked", reason: "no_environment", checks: [] });

    const workspace = tempDir("smith-deleted-workspace-");
    const deletingConfig = validateEnvironmentConfig({
      version: 1,
      commands: {
        test: [
          {
            command: "node",
            args: [
              "-e",
              "require('node:fs').rmSync(process.cwd(), { recursive: true, force: true })",
            ],
          },
          { command: "node", args: ["-e", "console.log('second should not run')"] },
        ],
      },
    });
    const deleted = await evaluatePublishChecks({
      config: deletingConfig,
      workspaceRoot: workspace,
    });
    expect(deleted).toMatchObject({
      status: "blocked",
      reason: "no_workspace",
      checks: [expect.objectContaining({ exitCode: 0 })],
    });
    if (deleted.status === "blocked") expect(deleted.checks).toHaveLength(1);
  });
});

describe("disposable workspace preparation and capture", () => {
  it("copies excluding .git, runs setup, initializes baseline and leaves source untouched", async () => {
    const repo = tempDir("smith-fixture-repo-");
    mkdirSync(path.join(repo, "src"));
    mkdirSync(path.join(repo, ".git"));
    writeFileSync(path.join(repo, "README.md"), "# Fixture\n");
    writeFileSync(path.join(repo, "src", "app.ts"), "export const answer = 42;\n");
    writeFileSync(path.join(repo, ".git", "config"), "source-secret-credential");
    const parent = tempDir("smith-workspace-parent-");
    const config = validateEnvironmentConfig({
      version: 1,
      commands: {
        setup: [
          {
            command: "node",
            args: ["-e", "require('fs').writeFileSync('setup-marker.txt','ready')"],
          },
        ],
        test: [{ command: "node", args: ["-e", "process.exit(0)"] }],
      },
    });
    const prepared = await prepareWorkspace({
      sourceRepository: repo,
      config,
      workspaceParentDir: parent,
      forbiddenRoots: [tempDir("smith-state-")],
    });
    expect(path.dirname(prepared.path)).toBe(realpathSync(parent));
    expect(path.basename(prepared.path)).toMatch(/^smith-workspace-[A-Za-z0-9]{6}$/);
    expect(prepared.baselineHead).toMatch(/^[0-9a-f]{40}$/);
    expect(prepared.setupResults).toHaveLength(1);
    expect(prepared.setupResults[0].exitCode).toBe(0);
    expect(existsSync(path.join(prepared.path, "setup-marker.txt"))).toBe(true);
    expect(existsSync(path.join(prepared.path, "src", "app.ts"))).toBe(true);
    expect(readFileSync(path.join(prepared.path, ".git", "config"), "utf8")).not.toContain(
      "source-secret-credential",
    );
    expect(readFileSync(path.join(repo, ".git", "config"), "utf8")).toBe(
      "source-secret-credential",
    );
    expect(existsSync(path.join(repo, "setup-marker.txt"))).toBe(false);

    const initial = await captureWorkspaceState(prepared.path);
    expect(initial).toMatchObject({
      baselineHead: prepared.baselineHead,
      dirty: false,
      status: "",
      changedFiles: [],
      diff: "",
      truncated: false,
    });

    writeFileSync(path.join(prepared.path, "README.md"), "# Updated\n");
    writeFileSync(path.join(prepared.path, "new-file.txt"), "new content\n");
    const changed = await captureWorkspaceState(prepared.path);
    expect(changed.dirty).toBe(true);
    expect(changed.changedFiles.sort()).toEqual(["README.md", "new-file.txt"]);
    expect(changed.status).toContain("README.md");
    expect(changed.diff).toContain("+# Updated");
    expect(changed.diff).toContain("+new content");
    expect(changed.truncated).toBe(false);
    expect(readFileSync(path.join(repo, "README.md"), "utf8")).toBe("# Fixture\n");

    writeFileSync(
      path.join(prepared.path, "huge.txt"),
      "z".repeat(MAX_WORKSPACE_DIFF_BYTES + 5_000),
    );
    const capped = await captureWorkspaceState(prepared.path);
    expect(capped.truncated).toBe(true);
    expect(capped.changedFiles).toContain("huge.txt");
    expect(Buffer.byteLength(capped.diff, "utf8")).toBeLessThanOrEqual(MAX_WORKSPACE_DIFF_BYTES);
    expect(capped.diff).not.toContain("\uFFFD");

    disposeWorkspace(prepared.path);
    expect(existsSync(prepared.path)).toBe(false);
    expectEnvironmentError(
      () => disposeWorkspace(path.join(parent, "not-a-workspace")),
      "INVALID_WORKSPACE_PATH",
    );
  });

  it("rejects unsafe parents and cleans up on setup failure", async () => {
    const repo = tempDir("smith-fixture-repo-");
    writeFileSync(path.join(repo, "README.md"), "# Fixture\n");
    const config = validateEnvironmentConfig({
      version: 1,
      commands: { test: [{ command: "node" }] },
    });
    await expectAsyncEnvironmentError(
      prepareWorkspace({
        sourceRepository: repo,
        config,
        workspaceParentDir: repo,
      }),
      "INVALID_WORKSPACE_PATH",
    );
    await expectAsyncEnvironmentError(
      prepareWorkspace({
        sourceRepository: repo,
        config,
        workspaceParentDir: path.join(repo, "missing-parent"),
      }),
      "INVALID_WORKSPACE_PATH",
    );
    const stateDir = tempDir("smith-state-");
    await expectAsyncEnvironmentError(
      prepareWorkspace({
        sourceRepository: repo,
        config,
        workspaceParentDir: stateDir,
        forbiddenRoots: [stateDir],
      }),
      "INVALID_WORKSPACE_PATH",
    );

    const parent = tempDir("smith-workspace-parent-");
    const failingConfig = validateEnvironmentConfig({
      version: 1,
      commands: {
        setup: [
          { command: "node", args: ["-e", "console.error('setup failed'); process.exit(1)"] },
        ],
        test: [{ command: "node" }],
      },
    });
    const error = await expectAsyncEnvironmentError(
      prepareWorkspace({
        sourceRepository: repo,
        config: failingConfig,
        workspaceParentDir: parent,
      }),
      "WORKSPACE_SETUP_FAILED",
    );
    expect(error.message).not.toContain("setup failed");
    expect(readdirSync(parent)).toEqual([]);
  });
});
