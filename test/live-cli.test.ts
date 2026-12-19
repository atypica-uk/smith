import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type FoundryConfig,
  FoundryError,
  type RunInput,
  type ToolDescriptor,
} from "@atypica/foundry";
import { afterEach, describe, expect, it } from "vitest";
import {
  type CliContext,
  type FoundryEngineFactory,
  runCli,
  type SessionRecord,
} from "../src/index.js";

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(directory);
  return directory;
}

function fixtureRepo(): string {
  const repo = tempDir("smith-live-cli-repo-");
  mkdirSync(path.join(repo, "src"), { recursive: true });
  writeFileSync(path.join(repo, "README.md"), "# Live CLI fixture\n");
  writeFileSync(path.join(repo, "src", "value.mjs"), "export const answer = 42;\n");
  writeFileSync(
    path.join(repo, "check.mjs"),
    [
      'import { readFileSync } from "node:fs";',
      'const text = readFileSync(new URL("./src/value.mjs", import.meta.url), "utf8");',
      'if (!text.includes("answer = 42")) {',
      '  console.error("check failed");',
      "  process.exit(1);",
      "}",
      'console.log("checks passed");',
      "",
    ].join("\n"),
  );
  return repo;
}

async function invoke(
  argv: string[],
  context: CliContext = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(
    argv,
    {
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
    },
    context,
  );
  return { code, stdout: stdout.join(""), stderr: stderr.join("") };
}

interface FakeCall {
  config: FoundryConfig;
  agentID: string;
  input: RunInput;
  tools: Map<string, ToolDescriptor>;
}

function fakeEngineFactory(
  handler: (
    call: FakeCall,
    toolContext: { signal: AbortSignal; progress: () => Promise<void> },
  ) => unknown,
): {
  factory: FoundryEngineFactory;
  calls: FakeCall[];
  closeCount: () => number;
} {
  const calls: FakeCall[] = [];
  let closed = 0;
  const toolContext = {
    signal: new AbortController().signal,
    progress: async () => {},
  };
  const factory: FoundryEngineFactory = async (config) => {
    const tools = new Map((config.tools ?? []).map((tool) => [tool.name, tool]));
    return {
      async run(agentID, input) {
        const resolvedAgentID = typeof agentID === "string" ? agentID : agentID.id;
        const call: FakeCall = { config, agentID: resolvedAgentID, input, tools };
        calls.push(call);
        const value = await handler(call, toolContext);
        return {
          runID: `run_${calls.length}`,
          sessionID: "ses_fake_engine",
          output: JSON.stringify(value),
          status: "completed",
          value,
        };
      },
      async close() {
        closed += 1;
      },
    };
  };
  return { factory, calls, closeCount: () => closed };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const directory = tempDirs.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

describe("live CLI runner", () => {
  it("drives the real Foundry adapter with explicit model and workspace flags", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-live-cli-state-");
    const workspaceParent = tempDir("smith-live-cli-workspaces-");
    const fake = fakeEngineFactory(() => ({ message: "Read the fixture README." }));

    const result = await invoke(
      [
        "run",
        "--repo",
        repo,
        "--request",
        "What does the fixture contain?",
        "--live",
        "--model-provider",
        "mock-provider",
        "--model-id",
        "mock-model",
        "--workspace-parent",
        workspaceParent,
        "--state-dir",
        stateDir,
        "--json",
      ],
      { env: {}, engineFactory: fake.factory },
    );

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const session = JSON.parse(result.stdout) as SessionRecord;
    expect(session.status).toBe("done");
    expect(session.turnCount).toBe(1);
    expect(session.messages[0]?.text).toBe("What does the fixture contain?");
    expect(session.messages.at(-1)?.text).toBe("Read the fixture README.");
    expect(session.workspacePath).toBeDefined();
    expect(realpathSync(path.dirname(session.workspacePath ?? ""))).toBe(
      realpathSync(workspaceParent),
    );
    expect(existsSync(session.workspacePath ?? "")).toBe(true);

    expect(fake.calls).toHaveLength(1);
    expect(fake.closeCount()).toBe(1);
    const call = fake.calls[0];
    expect(call?.agentID).toBe("smith");
    expect(call?.config.modelPolicy.tiers.fast).toEqual({
      providerID: "mock-provider",
      modelID: "mock-model",
    });
    expect(call?.config.modelPolicy.tiers.balanced).toEqual({
      providerID: "mock-provider",
      modelID: "mock-model",
    });
    expect(call?.config.tools?.map((tool) => tool.name)).toEqual([
      "smith_glob",
      "smith_grep",
      "smith_read",
      "skill_read",
    ]);
    expect(call?.tools.get("smith_read")?.description).toContain("Read");
    expect(call?.input.directory).toBe(session.workspacePath);
    expect(call?.input.prompt).toContain("What does the fixture contain?");
    expect(call?.input.budget).toEqual({ maxTurns: 8 });
    expect(readFileSync(path.join(repo, "README.md"), "utf8")).toBe("# Live CLI fixture\n");
  }, 30_000);

  it("uses a setup-only no-check environment by default and blocks publish with no_checks", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-live-cli-state-");
    const workspaceParent = tempDir("smith-live-cli-workspaces-");
    const fake = fakeEngineFactory(() => ({
      message: "Requesting publish without a configured check.",
      actionRequests: [{ kind: "publish_change", summary: "Publish without checks" }],
    }));

    const result = await invoke(
      [
        "run",
        "--repo",
        repo,
        "--request",
        "Request publish.",
        "--live",
        "--workspace-parent",
        workspaceParent,
        "--state-dir",
        stateDir,
        "--json",
      ],
      { env: {}, engineFactory: fake.factory },
    );

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const session = JSON.parse(result.stdout) as SessionRecord;
    expect(session.status).toBe("done");
    expect(session.actionResults).toEqual([
      expect.objectContaining({
        kind: "publish_change",
        status: "blocked",
        reason: "no_checks",
      }),
    ]);
    expect(session.workspacePath).toBeDefined();
  }, 30_000);

  it("loads explicit environment checks and enforces per-invocation --allow-write", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-live-cli-state-");
    const workspaceParent = tempDir("smith-live-cli-workspaces-");
    const envConfigPath = path.join(tempDir("smith-live-cli-config-"), "environment.json");
    writeFileSync(
      envConfigPath,
      JSON.stringify({
        version: 1,
        commands: { test: [{ command: "node", args: ["check.mjs"], timeoutMs: 5_000 }] },
      }),
    );

    const blockedWriteResults: Array<{ content: string; isError?: boolean }> = [];
    const withoutWrite = fakeEngineFactory(async (call, toolContext) => {
      const writeTool = call.tools.get("smith_write");
      if (writeTool !== undefined) {
        blockedWriteResults.push(
          (await writeTool.execute({ path: "notes.md", content: "blocked\n" }, toolContext)) as {
            content: string;
            isError?: boolean;
          },
        );
      }
      return {
        message: "Write denied; requested publish anyway.",
        actionRequests: [{ kind: "publish_change", summary: "Publish checked workspace" }],
      };
    });
    const blockedWrite = await invoke(
      [
        "run",
        "--repo",
        repo,
        "--request",
        "Try writing without permission.",
        "--live",
        "--env-config",
        envConfigPath,
        "--workspace-parent",
        workspaceParent,
        "--state-dir",
        stateDir,
        "--json",
      ],
      { env: {}, engineFactory: withoutWrite.factory },
    );
    expect(blockedWrite.code).toBe(0);
    expect(blockedWriteResults).toEqual([]);
    expect(withoutWrite.calls[0]?.config.tools?.map((tool) => tool.name)).toEqual([
      "smith_glob",
      "smith_grep",
      "smith_read",
      "skill_read",
    ]);
    const blockedSession = JSON.parse(blockedWrite.stdout) as SessionRecord;
    expect(existsSync(path.join(blockedSession.workspacePath ?? "", "notes.md"))).toBe(false);
    expect(blockedSession.actionResults).toEqual([
      expect.objectContaining({
        kind: "publish_change",
        status: "ready",
        attempts: 1,
        checks: [
          expect.objectContaining({
            command: "node",
            args: ["check.mjs"],
            exitCode: 0,
          }),
        ],
      }),
    ]);

    const allowedWriteResults: Array<{ content: string; isError?: boolean }> = [];
    const withWrite = fakeEngineFactory(async (call, toolContext) => {
      const writeTool = call.tools.get("smith_write");
      expect(writeTool).toBeDefined();
      allowedWriteResults.push(
        (await writeTool?.execute({ path: "notes.md", content: "written\n" }, toolContext)) as {
          content: string;
          isError?: boolean;
        },
      );
      return {
        message: "Wrote notes and requested publish.",
        actionRequests: [{ kind: "publish_change", summary: "Publish notes" }],
      };
    });
    const allowedWrite = await invoke(
      [
        "run",
        "--repo",
        repo,
        "--request",
        "Write notes and publish.",
        "--live",
        "--allow-write",
        "--env-config",
        envConfigPath,
        "--workspace-parent",
        workspaceParent,
        "--state-dir",
        stateDir,
        "--json",
      ],
      { env: {}, engineFactory: withWrite.factory },
    );
    expect(allowedWrite.code).toBe(0);
    expect(allowedWriteResults[0]?.isError).toBeUndefined();
    const allowedSession = JSON.parse(allowedWrite.stdout) as SessionRecord;
    expect(readFileSync(path.join(allowedSession.workspacePath ?? "", "notes.md"), "utf8")).toBe(
      "written\n",
    );
    expect(allowedSession.actionResults).toEqual([
      expect.objectContaining({
        kind: "publish_change",
        status: "ready",
        workspace: expect.objectContaining({ changedFiles: ["notes.md"] }),
      }),
    ]);
  }, 30_000);

  it("resumes a waiting live session and applies respond flags without persisting write policy", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-live-cli-state-");
    const workspaceParent = tempDir("smith-live-cli-workspaces-");
    const writeAttempts: Array<{ content: string; isError?: boolean }> = [];
    let invocation = 0;
    const fake = fakeEngineFactory(async (call, toolContext) => {
      const currentInvocation = invocation;
      invocation += 1;
      const writeTool = call.tools.get("smith_write");
      if (writeTool !== undefined) {
        writeAttempts.push(
          (await writeTool.execute(
            {
              path: currentInvocation === 0 ? "turn1.txt" : "turn2.txt",
              content: currentInvocation === 0 ? "allowed\n" : "should not persist\n",
            },
            toolContext,
          )) as { content: string; isError?: boolean },
        );
      }
      if (currentInvocation === 0) {
        return {
          message: "Wrote turn1 and need one detail.",
          question: { text: "Which file?" },
        };
      }
      return { message: "Used README.md to resolve." };
    });
    const context: CliContext = { env: {}, engineFactory: fake.factory };
    const started = await invoke(
      [
        "run",
        "--repo",
        repo,
        "--request",
        "Inspect and ask if needed.",
        "--live",
        "--allow-write",
        "--workspace-parent",
        workspaceParent,
        "--state-dir",
        stateDir,
        "--json",
      ],
      context,
    );
    expect(started.code).toBe(0);
    const waiting = JSON.parse(started.stdout) as SessionRecord;
    expect(waiting.status).toBe("waiting_for_answer");
    expect(waiting.pendingQuestion?.text).toBe("Which file?");
    expect(writeAttempts[0]?.isError).toBeUndefined();

    const responded = await invoke(
      [
        "respond",
        waiting.id,
        "--message",
        "README.md",
        "--live",
        "--state-dir",
        stateDir,
        "--json",
      ],
      context,
    );
    expect(responded.code).toBe(0);
    expect(responded.stderr).toBe("");
    const done = JSON.parse(responded.stdout) as SessionRecord;
    expect(done.status).toBe("done");
    expect(done.turnCount).toBe(2);
    expect(done.messages.map((message) => message.kind)).toEqual([
      "request",
      "message",
      "follow_up",
      "message",
    ]);
    expect(done.workspacePath).toBe(waiting.workspacePath);
    expect(writeAttempts).toHaveLength(1);
    expect(writeAttempts[0]?.isError).toBeUndefined();
    expect(existsSync(path.join(done.workspacePath ?? "", "turn1.txt"))).toBe(true);
    expect(existsSync(path.join(done.workspacePath ?? "", "turn2.txt"))).toBe(false);
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[1]?.config.tools?.map((tool) => tool.name)).not.toContain("smith_write");
    expect(fake.calls[1]?.input.directory).toBe(waiting.workspacePath);
    expect(fake.calls[1]?.input.prompt).toContain("Which file?");
    expect(fake.calls[1]?.input.prompt).toContain("README.md");
  }, 30_000);

  it("fails closed before session creation on invalid environment configs and conflicting runtime flags", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-live-cli-state-");
    const fake = fakeEngineFactory(() => ({ message: "Should not run." }));
    const scriptPath = path.join(tempDir("smith-live-cli-script-"), "turns.json");
    writeFileSync(scriptPath, JSON.stringify([{ message: "scripted" }]));
    const badConfigPath = path.join(tempDir("smith-live-cli-config-"), "bad.json");
    writeFileSync(badConfigPath, JSON.stringify({ version: 1, commands: {} }));

    const missingConfig = await invoke(
      [
        "run",
        "--repo",
        repo,
        "--request",
        "x",
        "--live",
        "--env-config",
        path.join(stateDir, "missing.json"),
        "--state-dir",
        stateDir,
      ],
      { env: {}, engineFactory: fake.factory },
    );
    expect(missingConfig.code).toBe(1);
    expect(missingConfig.stderr).toContain("Environment config file was not found");

    const invalidConfig = await invoke(
      [
        "run",
        "--repo",
        repo,
        "--request",
        "x",
        "--live",
        "--env-config",
        badConfigPath,
        "--state-dir",
        stateDir,
      ],
      { env: {}, engineFactory: fake.factory },
    );
    expect(invalidConfig.code).toBe(1);
    expect(invalidConfig.stderr).toContain("Invalid environment config");

    const both = await invoke(
      [
        "run",
        "--repo",
        repo,
        "--request",
        "x",
        "--live",
        "--script",
        scriptPath,
        "--state-dir",
        stateDir,
      ],
      { env: {}, engineFactory: fake.factory },
    );
    expect(both.code).toBe(1);
    expect(both.stderr).toContain("Specify exactly one of --live or --script");

    const neither = await invoke(
      ["run", "--repo", repo, "--request", "x", "--state-dir", stateDir],
      { env: {}, engineFactory: fake.factory },
    );
    expect(neither.code).toBe(1);
    expect(neither.stderr).toContain("Missing required option: --script (or pass --live)");

    const liveOnlyWithScript = await invoke(
      [
        "run",
        "--repo",
        repo,
        "--request",
        "x",
        "--script",
        scriptPath,
        "--allow-write",
        "--state-dir",
        stateDir,
      ],
      { env: {}, engineFactory: fake.factory },
    );
    expect(liveOnlyWithScript.code).toBe(1);
    expect(liveOnlyWithScript.stderr).toContain("Option --allow-write requires --live");

    const list = await invoke(["list", "--state-dir", stateDir, "--json"]);
    expect(list.code).toBe(0);
    expect(JSON.parse(list.stdout)).toEqual([]);
    expect(fake.calls).toEqual([]);
    expect(fake.closeCount()).toBe(0);

    const help = await invoke(["--help"]);
    expect(help.stdout).toContain("--live");
    expect(help.stdout).toContain("--env-config");
    expect(help.stdout).toContain("--allow-write");

    const invalidWorkspaceParentOnRespond = await invoke(
      [
        "respond",
        "ses_00000000-0000-4000-8000-000000000001",
        "--message",
        "x",
        "--live",
        "--workspace-parent",
        tempDir("smith-live-cli-ignored-parent-"),
        "--state-dir",
        stateDir,
        "--json",
      ],
      { env: {}, engineFactory: fake.factory },
    );
    expect(invalidWorkspaceParentOnRespond.code).toBe(1);
    expect(invalidWorkspaceParentOnRespond.stderr).toContain(
      "Option --workspace-parent is only valid for run",
    );
  }, 30_000);

  it("gives explicit model flags precedence over env for both run and respond", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-live-cli-state-");
    const workspaceParent = tempDir("smith-live-cli-workspaces-");
    const fake = fakeEngineFactory((call) => {
      if (call.input.prompt.includes("Which model?")) {
        return { message: "Resolved with explicit flags." };
      }
      return {
        message: "Need one follow-up.",
        question: { text: "Which model?" },
      };
    });
    const context: CliContext = {
      env: { SMITH_MODEL_PROVIDER: "env-provider", SMITH_MODEL_ID: "env-model" },
      engineFactory: fake.factory,
    };
    const started = await invoke(
      [
        "run",
        "--repo",
        repo,
        "--request",
        "Run with flag models.",
        "--live",
        "--model-provider",
        "flag-provider",
        "--model-id",
        "flag-model",
        "--workspace-parent",
        workspaceParent,
        "--state-dir",
        stateDir,
        "--json",
      ],
      context,
    );
    expect(started.code).toBe(0);
    const waiting = JSON.parse(started.stdout) as SessionRecord;
    expect(waiting.status).toBe("waiting_for_answer");
    expect(fake.calls[0]?.config.modelPolicy.tiers.balanced).toEqual({
      providerID: "flag-provider",
      modelID: "flag-model",
    });

    const responded = await invoke(
      [
        "respond",
        waiting.id,
        "--message",
        "Use the respond flags.",
        "--live",
        "--model-provider",
        "flag-provider-2",
        "--model-id",
        "flag-model-2",
        "--state-dir",
        stateDir,
        "--json",
      ],
      context,
    );
    expect(responded.code).toBe(0);
    expect(JSON.parse(responded.stdout)).toMatchObject({ status: "done", turnCount: 2 });
    expect(fake.calls[1]?.config.modelPolicy.tiers.balanced).toEqual({
      providerID: "flag-provider-2",
      modelID: "flag-model-2",
    });
  }, 30_000);

  it("maps invalid model/budget configuration and engine failures to safe CLI errors", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-live-cli-state-");
    const workspaceParent = tempDir("smith-live-cli-workspaces-");
    const secret = "secret-token-should-not-leak";
    const fake = fakeEngineFactory(() => ({ message: "unused" }));

    const invalidModel = await invoke(
      [
        "run",
        "--repo",
        repo,
        "--request",
        "x",
        "--live",
        "--workspace-parent",
        workspaceParent,
        "--state-dir",
        stateDir,
      ],
      {
        env: { SMITH_MODEL_PROVIDER: " ", SMITH_TEST_SECRET: secret },
        engineFactory: fake.factory,
      },
    );
    expect(invalidModel.code).toBe(1);
    expect(invalidModel.stderr).toContain("Error: SMITH_MODEL_PROVIDER must not be empty");
    expect(invalidModel.stderr).not.toContain(secret);

    const invalidBudget = await invoke(
      [
        "run",
        "--repo",
        repo,
        "--request",
        "x",
        "--live",
        "--workspace-parent",
        workspaceParent,
        "--state-dir",
        stateDir,
      ],
      {
        env: { SMITH_MAX_TURNS: "0", SMITH_TEST_SECRET: secret },
        engineFactory: fake.factory,
      },
    );
    expect(invalidBudget.code).toBe(1);
    expect(invalidBudget.stderr).toContain("Error: SMITH_MAX_TURNS must be between 1 and 64");
    expect(invalidBudget.stderr).not.toContain(secret);

    const failingEngine = fakeEngineFactory(() => {
      throw new FoundryError({ code: "BUDGET_EXCEEDED", message: secret });
    });
    const runFailed = await invoke(
      [
        "run",
        "--repo",
        repo,
        "--request",
        "x",
        "--live",
        "--workspace-parent",
        workspaceParent,
        "--state-dir",
        stateDir,
      ],
      { env: {}, engineFactory: failingEngine.factory },
    );
    expect(runFailed.code).toBe(1);
    expect(runFailed.stderr).toContain("Error: Foundry run failed (BUDGET_EXCEEDED)");
    expect(runFailed.stderr).not.toContain(secret);

    const failingBoot: FoundryEngineFactory = async () => {
      throw new Error(secret);
    };
    const bootFailed = await invoke(
      [
        "run",
        "--repo",
        repo,
        "--request",
        "x",
        "--live",
        "--workspace-parent",
        workspaceParent,
        "--state-dir",
        stateDir,
      ],
      { env: {}, engineFactory: failingBoot },
    );
    expect(bootFailed.code).toBe(1);
    expect(bootFailed.stderr).toContain("Error: Unable to start Foundry runtime");
    expect(bootFailed.stderr).not.toContain(secret);
  }, 30_000);
});
