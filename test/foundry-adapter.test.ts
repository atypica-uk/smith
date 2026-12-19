import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type FoundryConfig, FoundryError, type RunInput, type RunResult } from "@atypica/foundry";
import {
  type AgentRuntime,
  type CapabilityAuditEvent,
  createBuiltinSkillRegistry,
  createBuiltinToolRegistry,
  type FoundryEngineFactory,
  FoundryAdapterError,
  FoundryAgentRuntime,
  resolveFoundryModelConfig,
  type SessionTurnInput,
  SessionError,
  SessionHarness,
  SessionStore,
  type TurnCapabilities,
  validateEnvironmentConfig,
} from "../src/index.js";
import { createScriptedFoundryFactory } from "./foundry-double.js";

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(directory);
  return directory;
}

function turnInput(): SessionTurnInput {
  return {
    sessionId: "ses_00000000-0000-4000-8000-000000000001",
    repository: "/tmp/repo",
    workspaceRoot: "/tmp/workspace",
    turn: 1,
    source: "local",
    history: [],
    userMessage: "Do the task.",
    skills: createBuiltinSkillRegistry().catalog(),
    tools: createBuiltinToolRegistry().catalog(),
  };
}

const capabilities: TurnCapabilities = {
  readSkill() {
    return { id: "investigate", name: "investigate", description: "d", content: "# Investigate" };
  },
  async executeTool(name) {
    return { content: `ran ${name}` };
  },
};

function expectAdapterError(action: () => unknown, code: string): void {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(FoundryAdapterError);
    expect((error as FoundryAdapterError).code).toBe(code);
    return;
  }
  throw new Error(`Expected FoundryAdapterError(${code})`);
}

async function expectAsyncAdapterError(
  action: Promise<unknown>,
  code: string,
): Promise<FoundryAdapterError> {
  try {
    await action;
  } catch (error) {
    expect(error).toBeInstanceOf(FoundryAdapterError);
    expect((error as FoundryAdapterError).code).toBe(code);
    return error as FoundryAdapterError;
  }
  throw new Error(`Expected FoundryAdapterError(${code})`);
}

function fakeResult(overrides: Partial<RunResult> = {}): RunResult {
  return {
    runID: "run_1",
    sessionID: "ses_1",
    output: '{"message":"ok"}',
    status: "completed",
    value: { message: "ok" },
    ...overrides,
  };
}

function adapterWithEngine(
  run: (agentID: string, input: RunInput) => Promise<RunResult>,
  extra: {
    close?: () => Promise<void>;
    onConfig?: (config: FoundryConfig) => void;
  } = {},
): FoundryAgentRuntime {
  const engineFactory: FoundryEngineFactory = async (config) => {
    extra.onConfig?.(config);
    return {
      run: async (agentID, input) => await run(String(agentID), input),
      close: extra.close ?? (async () => {}),
    };
  };
  return new FoundryAgentRuntime({
    env: {},
    outputRepairs: 1,
    engineFactory,
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const directory = tempDirs.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

describe("FoundryAgentRuntime adapter", () => {
  it("runs one structured turn, passes directory/budget/config and closes the engine", async () => {
    let seenConfig: FoundryConfig | undefined;
    let seenAgentID: string | undefined;
    let seenInput: RunInput | undefined;
    let closed = 0;
    const adapter = adapterWithEngine(
      async (agentID, input) => {
        seenAgentID = agentID;
        seenInput = input;
        return fakeResult();
      },
      {
        onConfig: (config) => {
          seenConfig = config;
        },
        close: async () => {
          closed += 1;
        },
      },
    );
    const result = await adapter.runTurn(turnInput(), capabilities);
    expect(result).toEqual({ message: "ok" });
    expect(closed).toBe(1);
    expect(seenAgentID).toBe("smith");
    expect(seenConfig?.agents).toHaveLength(1);
    expect(seenConfig?.tools?.map((tool) => tool.name)).toEqual([
      "smith_edit",
      "smith_glob",
      "smith_grep",
      "smith_read",
      "smith_write",
      "skill_read",
    ]);
    const seenAgent = Array.isArray(seenConfig?.agents) ? seenConfig.agents[0] : undefined;
    expect(seenAgent?.permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "execute", resource: "*", effect: "allow" },
      { action: "smith_edit", resource: "*", effect: "allow" },
      { action: "smith_glob", resource: "*", effect: "allow" },
      { action: "smith_grep", resource: "*", effect: "allow" },
      { action: "smith_read", resource: "*", effect: "allow" },
      { action: "smith_write", resource: "*", effect: "allow" },
      { action: "skill_read", resource: "*", effect: "allow" },
    ]);
    expect(seenInput).toMatchObject({
      directory: "/tmp/workspace",
      budget: { maxTurns: 8 },
    });
    expect(seenInput?.capabilities).toBeUndefined();
    expect(seenInput?.output?.schema.safeParse({ message: "x" }).success).toBe(true);
    expect(adapter.budget).toEqual({ maxTurns: 8 });
  });

  it("fails closed in isolated runtime mode until Smith tools move to brokered plugins", async () => {
    let booted = 0;
    const engineFactory: FoundryEngineFactory = async () => {
      booted += 1;
      return fakeEngine();
    };
    const adapter = new FoundryAgentRuntime({
      env: {},
      runtime: { mode: "isolated" },
      engineFactory,
    });
    const error = await expectAsyncAdapterError(
      adapter.runTurn(turnInput(), capabilities),
      "INVALID_FOUNDRY_OPTIONS",
    );
    expect(error.message).toContain("isolated mode");
    expect(booted).toBe(0);
  });

  it("fails closed in client runtime mode because it bypasses Smith bridge policy", async () => {
    let booted = 0;
    const engineFactory: FoundryEngineFactory = async () => {
      booted += 1;
      return fakeEngine();
    };
    const adapter = new FoundryAgentRuntime({
      env: {},
      runtime: { mode: "client", baseURL: "http://127.0.0.1:1" },
      engineFactory,
    });
    const error = await expectAsyncAdapterError(
      adapter.runTurn(turnInput(), capabilities),
      "INVALID_FOUNDRY_OPTIONS",
    );
    expect(error.message).toContain("client mode");
    expect(booted).toBe(0);
  });

  it("fails closed with explicit adapter errors on invalid options and engine failures", async () => {
    await expectAsyncAdapterError(
      new FoundryAgentRuntime({ engineFactory: async () => fakeEngine() }).runTurn(turnInput()),
      "MISSING_CAPABILITIES",
    );
    expectAdapterError(
      () => new FoundryAgentRuntime({ env: { SMITH_MAX_TURNS: "0" } }),
      "INVALID_BUDGET",
    );
    expectAdapterError(
      () => new FoundryAgentRuntime({ env: { SMITH_MODEL_PROVIDER: "" } }),
      "INVALID_MODEL_CONFIG",
    );
    expectAdapterError(
      () => new FoundryAgentRuntime({ env: {}, modelSets: { bad: [] } }),
      "INVALID_MODEL_CONFIG",
    );
    expectAdapterError(
      () =>
        new FoundryAgentRuntime({
          env: {},
          modelPolicy: { tiers: {}, defaultTier: "fast" } as never,
        }),
      "INVALID_MODEL_CONFIG",
    );
    const explicitPolicy = resolveFoundryModelConfig({ env: {} }).modelPolicy;
    expectAdapterError(
      () =>
        new FoundryAgentRuntime({
          env: {},
          modelPolicy: explicitPolicy,
          providerID: "openrouter",
        }),
      "INVALID_MODEL_CONFIG",
    );
    expectAdapterError(
      () =>
        new FoundryAgentRuntime({
          env: { SMITH_MODEL_ID: "vendor/model" },
          modelPolicy: explicitPolicy,
        }),
      "INVALID_MODEL_CONFIG",
    );
    expect(new FoundryAgentRuntime({ env: {}, modelPolicy: explicitPolicy }).modelPolicy).toEqual(
      explicitPolicy,
    );
    const previousProvider = process.env.SMITH_MODEL_PROVIDER;
    process.env.SMITH_MODEL_PROVIDER = "openrouter";
    try {
      expectAdapterError(
        () => new FoundryAgentRuntime({ modelPolicy: explicitPolicy }),
        "INVALID_MODEL_CONFIG",
      );
    } finally {
      if (previousProvider === undefined) delete process.env.SMITH_MODEL_PROVIDER;
      else process.env.SMITH_MODEL_PROVIDER = previousProvider;
    }
    expectAdapterError(
      () => new FoundryAgentRuntime({ env: {}, outputRepairs: 6 }),
      "INVALID_FOUNDRY_OPTIONS",
    );

    await expectAsyncAdapterError(
      new FoundryAgentRuntime({
        env: {},
        engineFactory: async () => {
          throw new Error("boot failed");
        },
      }).runTurn(turnInput(), capabilities),
      "ENGINE_BOOT_FAILED",
    );

    let closed = 0;
    const close = async () => {
      closed += 1;
    };
    const runError = await expectAsyncAdapterError(
      adapterWithEngine(
        async () => {
          throw new Error("model failure");
        },
        { close },
      ).runTurn(turnInput(), capabilities),
      "ENGINE_RUN_FAILED",
    );
    expect(runError.message).toBe("Foundry run failed");
    expect(closed).toBe(1);
    const foundryRunError = await expectAsyncAdapterError(
      adapterWithEngine(
        async () => {
          throw new FoundryError({ code: "BUDGET_EXCEEDED", message: "raw details" });
        },
        { close: async () => {} },
      ).runTurn(turnInput(), capabilities),
      "ENGINE_RUN_FAILED",
    );
    expect(foundryRunError.message).toBe("Foundry run failed (BUDGET_EXCEEDED)");
    const failedResult = await expectAsyncAdapterError(
      adapterWithEngine(async () =>
        fakeResult({
          status: "failed",
          value: undefined,
          error: new FoundryError({ code: "ARTIFACT_VALIDATION_FAILED", message: "raw" }),
        }),
      ).runTurn(turnInput(), capabilities),
      "ENGINE_RUN_FAILED",
    );
    expect(failedResult.message).toBe(
      "Foundry run did not complete (failed) (ARTIFACT_VALIDATION_FAILED)",
    );
    await expectAsyncAdapterError(
      adapterWithEngine(async () => fakeResult({ status: "failed", value: undefined })).runTurn(
        turnInput(),
        capabilities,
      ),
      "ENGINE_RUN_FAILED",
    );
    await expectAsyncAdapterError(
      adapterWithEngine(async () => fakeResult({ value: { message: "" } })).runTurn(
        turnInput(),
        capabilities,
      ),
      "INVALID_FOUNDRY_OUTPUT",
    );
    await expectAsyncAdapterError(
      adapterWithEngine(async () => fakeResult({ value: undefined })).runTurn(
        turnInput(),
        capabilities,
      ),
      "INVALID_FOUNDRY_OUTPUT",
    );
    await expectAsyncAdapterError(
      adapterWithEngine(async () => fakeResult(), {
        close: async () => {
          throw new Error("close failed");
        },
      }).runTurn(turnInput(), capabilities),
      "ENGINE_CLOSE_FAILED",
    );
  });
});

function fakeEngine(): {
  run: () => Promise<RunResult>;
  close: () => Promise<void>;
} {
  return {
    run: async () => fakeResult(),
    close: async () => {},
  };
}

function fixtureRepo(): string {
  const repo = tempDir("smith-foundry-repo-");
  mkdirSync(path.join(repo, "src"), { recursive: true });
  writeFileSync(path.join(repo, "README.md"), "# Fixture\n");
  writeFileSync(path.join(repo, "src", "value.mjs"), "export const answer = 42;\n");
  writeFileSync(
    path.join(repo, "check.mjs"),
    [
      'import { readFileSync, writeFileSync } from "node:fs";',
      'writeFileSync(process.argv[2], "yes");',
      'const text = readFileSync(new URL("./src/value.mjs", import.meta.url), "utf8");',
      'if (!text.includes("answer = 42")) {',
      '  console.error("check failed: expected answer = 42 in src/value.mjs");',
      "  process.exit(1);",
      "}",
      'console.log("fixture check passed");',
      "",
    ].join("\n"),
  );
  return repo;
}

describe("Foundry adapter through SessionHarness", () => {
  it("records safe Foundry failure code/message and marks the session failed", async () => {
    const repo = tempDir("smith-foundry-failure-");
    writeFileSync(path.join(repo, "README.md"), "# Fixture\n");
    const engineFactory: FoundryEngineFactory = async () => ({
      async run() {
        throw new FoundryError({ code: "BUDGET_EXCEEDED", message: "raw details not exposed" });
      },
      async close() {},
    });
    const runtime = new FoundryAgentRuntime({ env: {}, engineFactory });
    const store = new SessionStore({ stateDir: tempDir("smith-foundry-state-") });
    const harness = new SessionHarness({ store, runtime });
    let error: unknown;
    try {
      await harness.start({ source: "local", repository: repo, text: "Run and fail." });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(SessionError);
    expect((error as SessionError).message).toBe("Foundry run failed (BUDGET_EXCEEDED)");
    const [failed] = store.list();
    expect(failed).toMatchObject({
      status: "failed",
      error: { code: "ENGINE_RUN_FAILED", message: "Foundry run failed (BUDGET_EXCEEDED)" },
      actionResults: [],
    });
  });

  it("handles question, investigation, change with repair, and clarification through one harness", async () => {
    const markerPath = path.join(tempDir("smith-foundry-marker-"), "gate-ran.txt");
    const repo = fixtureRepo();
    const originalReadme = readFileSync(path.join(repo, "README.md"), "utf8");
    const originalValue = readFileSync(path.join(repo, "src", "value.mjs"), "utf8");
    const parent = tempDir("smith-foundry-workspaces-");
    const stateDir = tempDir("smith-foundry-state-");
    const audit: CapabilityAuditEvent[] = [];
    const observed: Array<{
      prompt: string;
      workspaceRoot: string | undefined;
      tools: string[];
      system: string;
      budget: unknown;
    }> = [];
    const toolResults: string[] = [];
    let repairPrompt = "";
    let clarifyFollowUpPrompt = "";

    const scripted = createScriptedFoundryFactory(async (call) => {
      const prompt = call.runInput.prompt;
      observed.push({
        prompt,
        workspaceRoot: call.runInput.directory,
        tools: call.agent?.tools ?? [],
        system: call.agent?.system ?? "",
        budget: call.runInput.budget,
      });
      if (prompt.includes("Start with src/value.mjs")) {
        clarifyFollowUpPrompt = prompt;
        return { message: "Starting with src/value.mjs as requested." };
      }
      if (prompt.includes("This might be large")) {
        return {
          message: "I need scope before starting.",
          question: { text: "Which area should I start with?" },
        };
      }
      if (prompt.includes("<repair_feedback>")) {
        repairPrompt = prompt;
        const edit = await call.executeTool("smith_edit", {
          path: "src/value.mjs",
          oldText: "answer = 99",
          newText: "answer = 42",
        });
        toolResults.push(JSON.stringify(edit));
        return {
          message: "Restored the fixture behavior after host feedback.",
          actionRequests: [{ kind: "publish_change", summary: "Add README note" }],
        };
      }
      if (prompt.includes("Add a note to README")) {
        const skill = await call.executeTool("skill_read", { id: "change" });
        const writeValue = await call.executeTool("smith_write", {
          path: "src/value.mjs",
          content: "export const answer = 99;\n",
        });
        const writeReadme = await call.executeTool("smith_write", {
          path: "README.md",
          content: "# Fixture\n\nLive note.\n",
        });
        toolResults.push(JSON.stringify([skill, writeValue, writeReadme]));
        return {
          message: "Added the note and requested publish.",
          actionRequests: [{ kind: "publish_change", summary: "Add README note" }],
        };
      }
      if (prompt.includes("What value does src/value.mjs export")) {
        const read = await call.executeTool("smith_read", { path: "src/value.mjs" });
        toolResults.push(JSON.stringify(read));
        return { message: "src/value.mjs exports answer = 42." };
      }
      if (prompt.includes("Investigate where the answer")) {
        const skill = await call.executeTool("skill_read", { id: "investigate" });
        const glob = await call.executeTool("smith_glob", { pattern: "src/*.mjs" });
        const grep = await call.executeTool("smith_grep", { pattern: "answer", path: "src" });
        const read = await call.executeTool("smith_read", { path: "src/value.mjs" });
        toolResults.push(JSON.stringify([skill, glob, grep, read]));
        return {
          message: "The answer is defined in src/value.mjs:1 as answer = 42.",
        };
      }
      throw new Error(`Unexpected prompt: ${prompt.slice(0, 100)}`);
    });
    const runtime = new FoundryAgentRuntime({
      env: {},
      engineFactory: scripted.factory,
    });
    const config = validateEnvironmentConfig({
      version: 1,
      commands: {
        test: [{ command: "node", args: ["check.mjs", markerPath], timeoutMs: 5_000 }],
      },
    });
    const harness = new SessionHarness({
      store: new SessionStore({ stateDir }),
      runtime: runtime as AgentRuntime,
      environment: { config, workspaceParentDir: parent },
      capabilities: {
        policy: { allowWrite: true },
        audit: (event) => audit.push(event),
      },
    });

    const question = await harness.start({
      source: "local",
      repository: repo,
      text: "What value does src/value.mjs export? Answer from the repository.",
    });
    expect(question.status).toBe("done");
    expect(question.turnCount).toBe(1);
    expect(question.actionRequests).toEqual([]);
    expect(question.actionResults).toEqual([]);
    expect(existsSync(markerPath)).toBe(false);

    const investigation = await harness.start({
      source: "local",
      repository: repo,
      text: "Investigate where the answer is defined and report evidence.",
    });
    expect(investigation.status).toBe("done");
    expect(investigation.actionRequests).toEqual([]);
    expect(investigation.actionResults).toEqual([]);
    expect(existsSync(markerPath)).toBe(false);

    const change = await harness.start({
      source: "local",
      repository: repo,
      text: "Add a note to README without changing existing behavior.",
    });
    expect(change.status).toBe("done");
    expect(change.turnCount).toBe(2);
    expect(change.actionRequests).toHaveLength(2);
    expect(change.actionResults).toHaveLength(1);
    expect(change.actionResults[0]).toMatchObject({
      kind: "publish_change",
      status: "ready",
      attempts: 2,
    });
    if (change.actionResults[0]?.kind !== "publish_change") {
      throw new Error("expected publish result");
    }
    expect(change.actionResults[0].checks).toHaveLength(1);
    expect(change.actionResults[0].checks[0]).toMatchObject({
      exitCode: 0,
      stdout: "fixture check passed\n",
    });
    expect(change.actionResults[0].workspace?.changedFiles).toEqual(["README.md"]);
    expect(change.actionResults[0].workspace?.diff).toContain("+Live note.");
    expect(existsSync(markerPath)).toBe(true);
    expect(existsSync(path.join(change.workspacePath ?? "", "gate-ran.txt"))).toBe(false);
    expect(readFileSync(path.join(change.workspacePath ?? "", "README.md"), "utf8")).toBe(
      "# Fixture\n\nLive note.\n",
    );
    expect(readFileSync(path.join(change.workspacePath ?? "", "src", "value.mjs"), "utf8")).toBe(
      originalValue,
    );
    expect(repairPrompt).toContain("<repair_feedback>");
    expect(repairPrompt).toContain("Host check failed (test)");
    expect(repairPrompt).toContain("expected answer = 42");

    const clarify = await harness.start({
      source: "local",
      repository: repo,
      text: "This might be large; should we split it?",
    });
    expect(clarify.status).toBe("waiting_for_answer");
    expect(clarify.pendingQuestion?.text).toBe("Which area should I start with?");
    expect(clarify.actionResults).toEqual([]);
    const resumed = await harness.respond(clarify.id, "Start with src/value.mjs.");
    expect(resumed.status).toBe("done");
    expect(resumed.turnCount).toBe(2);
    expect(resumed.actionResults).toEqual([]);
    expect(clarifyFollowUpPrompt).toContain("<pending_question>");
    expect(clarifyFollowUpPrompt).toContain("Which area should I start with?");
    expect(clarifyFollowUpPrompt).toContain("<current_request>");
    expect(clarifyFollowUpPrompt).toContain("Start with src/value.mjs.");
    expect(existsSync(path.join(resumed.workspacePath ?? "", "gate-ran.txt"))).toBe(false);
    expect(existsSync(path.join(repo, "gate-ran.txt"))).toBe(false);

    expect(scripted.calls).toHaveLength(6);
    expect(scripted.closeCount()).toBe(6);
    expect(observed).toHaveLength(6);
    for (const call of observed) {
      expect(call.tools).toEqual([
        "execute",
        "smith_edit",
        "smith_glob",
        "smith_grep",
        "smith_read",
        "smith_write",
        "skill_read",
      ]);
      expect(call.system).toContain("Available skills");
      expect(call.system).toContain("no required issue template or fixed pipeline");
      expect(call.workspaceRoot).toBeDefined();
      expect(call.budget).toEqual({ maxTurns: 8 });
    }
    expect(new Set(observed.map((call) => call.workspaceRoot)).size).toBe(4);
    expect(toolResults.join("\n")).not.toContain("isError");
    expect(toolResults.join("\n")).toContain("answer = 42");
    expect(audit).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "skill_read", name: "investigate", status: "ok" }),
        expect.objectContaining({ kind: "skill_read", name: "change", status: "ok" }),
        expect.objectContaining({ kind: "tool_call", name: "read", status: "ok" }),
        expect.objectContaining({ kind: "tool_call", name: "edit", status: "ok" }),
      ]),
    );

    expect(harness.list()).toHaveLength(4);
    expect(readFileSync(path.join(repo, "README.md"), "utf8")).toBe(originalReadme);
    expect(readFileSync(path.join(repo, "src", "value.mjs"), "utf8")).toBe(originalValue);
    expect(readdirSync(repo).sort()).toEqual(["README.md", "check.mjs", "src"]);
  });
});
