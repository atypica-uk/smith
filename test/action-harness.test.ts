import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type AgentRuntime,
  type CapabilityAuditEvent,
  EnvironmentError,
  MAX_REPAIR_FEEDBACK_CHARS,
  MAX_STORED_COMMAND_OUTPUT_CHARS,
  runCli,
  SessionError,
  SessionHarness,
  SessionStore,
  type SessionTurnInput,
  type TurnCapabilities,
  validateEnvironmentConfig,
} from "../src/index.js";

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(directory);
  return directory;
}

function fixtureRepo(): string {
  const repo = tempDir("smith-action-repo-");
  mkdirSync(path.join(repo, "src"), { recursive: true });
  writeFileSync(path.join(repo, "README.md"), "# Fixture\n");
  writeFileSync(path.join(repo, "src", "value.mjs"), "export const answer = 42;\n");
  writeFileSync(
    path.join(repo, "check.mjs"),
    [
      'import { readFileSync } from "node:fs";',
      'const text = readFileSync(new URL("./src/value.mjs", import.meta.url), "utf8");',
      'if (!text.includes("answer = 42")) {',
      '  console.error("check failed: expected answer = 42 in src/value.mjs");',
      "  process.exit(1);",
      "}",
      'console.log("tests passed");',
      "",
    ].join("\n"),
  );
  return repo;
}

function testConfig(extra: Record<string, unknown> = {}) {
  return validateEnvironmentConfig({
    version: 1,
    commands: {
      test: [{ command: "node", args: ["check.mjs"] }],
      ...extra,
    },
  });
}

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function makeHarness(
  runtime: AgentRuntime,
  options: {
    environment?: ReturnType<typeof validateEnvironmentConfig>;
    workspaceParentDir?: string;
    maxRepairAttempts?: number;
    maxTurns?: number;
    audit?: (event: CapabilityAuditEvent) => void;
    allowWrite?: boolean;
  } = {},
): { harness: SessionHarness; store: SessionStore } {
  const store = new SessionStore({ stateDir: tempDir("smith-action-state-") });
  const harness = new SessionHarness({
    store,
    runtime,
    ...(options.maxRepairAttempts === undefined
      ? {}
      : { maxRepairAttempts: options.maxRepairAttempts }),
    ...(options.maxTurns === undefined ? {} : { maxTurns: options.maxTurns }),
    ...(options.environment === undefined
      ? {}
      : {
          environment: {
            config: options.environment,
            workspaceParentDir: options.workspaceParentDir ?? tempDir("smith-workspace-parent-"),
          },
        }),
    capabilities: {
      policy: { allowWrite: options.allowWrite === true },
      ...(options.audit === undefined ? {} : { audit: options.audit }),
    },
  });
  return { harness, store };
}

async function expectSessionError(action: Promise<unknown>, code: string): Promise<SessionError> {
  try {
    await action;
  } catch (error) {
    expect(error).toBeInstanceOf(SessionError);
    expect((error as SessionError).code).toBe(code);
    return error as SessionError;
  }
  throw new Error(`Expected SessionError(${code})`);
}

async function expectEnvironmentError(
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

describe("host dry-run actions", () => {
  it("runs configured tests, captures diff/status and records a ready dry-run result", async () => {
    const repo = fixtureRepo();
    const originalValue = readFileSync(path.join(repo, "src", "value.mjs"), "utf8");
    const parent = tempDir("smith-workspace-parent-");
    const events: CapabilityAuditEvent[] = [];
    const runtime: AgentRuntime = {
      async runTurn(input: SessionTurnInput, capabilities?: TurnCapabilities) {
        if (capabilities === undefined) throw new Error("capabilities missing");
        await capabilities.executeTool("write", { path: "notes.md", content: "note\n" });
        expect(input.tools.map((entry) => entry.name)).toEqual([
          "edit",
          "glob",
          "grep",
          "read",
          "write",
        ]);
        return {
          message: "Added a note and requested publish.",
          actionRequests: [{ kind: "publish_change", summary: "Add note" }],
        };
      },
    };
    const { harness, store } = makeHarness(runtime, {
      environment: testConfig(),
      workspaceParentDir: parent,
      allowWrite: true,
      audit: (event) => events.push(event),
    });
    const session = await harness.start({
      source: "local",
      repository: repo,
      text: "Add a short note and prepare a publish action.",
    });
    expect(session.status).toBe("done");
    expect(session.actionRequests).toHaveLength(1);
    expect(session.actionResults).toHaveLength(1);
    const result = session.actionResults[0];
    expect(result).toMatchObject({
      id: "res_1_0",
      actionId: "act_1_0",
      turn: 1,
      dryRun: true,
      kind: "publish_change",
      status: "ready",
      summary: "Add note",
      attempts: 1,
    });
    if (result.kind !== "publish_change") throw new Error("expected publish result");
    expect(result.reason).toBeUndefined();
    expect(result.checks).toHaveLength(1);
    expect(result.checks[0]).toMatchObject({
      name: "test",
      exitCode: 0,
      timedOut: false,
      stdout: "tests passed\n",
      stderr: "",
    });
    expect(result.workspace).toMatchObject({
      dirty: true,
      changedFiles: ["notes.md"],
      truncated: false,
    });
    expect(result.workspace?.diff).toContain("+note");
    expect(result.workspace?.baselineHead).toMatch(/^[0-9a-f]{40}$/);
    expect(session.workspacePath).toBeDefined();
    expect(existsSync(path.join(session.workspacePath ?? "", "notes.md"))).toBe(true);
    expect(readFileSync(path.join(repo, "src", "value.mjs"), "utf8")).toBe(originalValue);
    expect(existsSync(path.join(repo, "notes.md"))).toBe(false);
    expect(store.load(session.id).actionResults).toEqual([result]);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "tool_call", name: "write", status: "ok" }),
      ]),
    );
    const workspacePath = session.workspacePath;
    const cleaned = harness.cleanupWorkspace(session.id);
    expect(cleaned.workspacePath).toBeUndefined();
    expect(existsSync(workspacePath ?? "")).toBe(false);
    expect(harness.status(session.id).workspacePath).toBeUndefined();
  });

  it("repairs once after a failed check using bounded feedback, then finalizes ready", async () => {
    const repo = fixtureRepo();
    const originalValue = readFileSync(path.join(repo, "src", "value.mjs"), "utf8");
    const calls: Array<{
      turn: number;
      userMessage: string;
      repairFeedback: string | undefined;
      historyKinds: string[];
    }> = [];
    const runtime: AgentRuntime = {
      async runTurn(input: SessionTurnInput, capabilities?: TurnCapabilities) {
        if (capabilities === undefined) throw new Error("capabilities missing");
        calls.push({
          turn: input.turn,
          userMessage: input.userMessage,
          repairFeedback: input.repairFeedback,
          historyKinds: input.history.map((message) => message.kind),
        });
        if (input.turn === 1) {
          await capabilities.executeTool("write", {
            path: "src/value.mjs",
            content: "export const answer = 43;\n",
          });
          return {
            message: "Updated the answer and requested publish.",
            actionRequests: [{ kind: "publish_change", summary: "Update answer" }],
          };
        }
        await capabilities.executeTool("write", {
          path: "src/value.mjs",
          content: "export const answer = 42;\n",
        });
        await capabilities.executeTool("write", { path: "notes.md", content: "fixed\n" });
        return {
          message: "Restored the test expectation and added a note.",
          actionRequests: [{ kind: "publish_change", summary: "Restore and note" }],
        };
      },
    };
    const { harness } = makeHarness(runtime, {
      environment: testConfig(),
      allowWrite: true,
    });
    const session = await harness.start({
      source: "local",
      repository: repo,
      text: "Change the answer and get it verified.",
    });
    expect(session.status).toBe("done");
    expect(session.turnCount).toBe(2);
    expect(session.actionRequests.map((action) => action.id)).toEqual(["act_1_0", "act_2_0"]);
    expect(session.actionResults).toHaveLength(1);
    const result = session.actionResults[0];
    expect(result).toMatchObject({
      id: "res_1_0",
      actionId: "act_1_0",
      kind: "publish_change",
      status: "ready",
      attempts: 2,
      summary: "Update answer",
    });
    if (result.kind !== "publish_change") throw new Error("expected publish result");
    expect(result.workspace?.changedFiles).toEqual(["notes.md"]);
    expect(result.checks[0].exitCode).toBe(0);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ turn: 1, repairFeedback: undefined });
    expect(calls[1]?.turn).toBe(2);
    expect(calls[1]?.repairFeedback).toContain("Host check failed (test)");
    expect(calls[1]?.repairFeedback).toContain("check failed: expected answer = 42");
    expect(calls[1]?.userMessage).toBe(calls[1]?.repairFeedback);
    expect((calls[1]?.repairFeedback ?? "").length).toBeLessThanOrEqual(MAX_REPAIR_FEEDBACK_CHARS);
    expect(calls[1]?.historyKinds).toEqual(["request", "message"]);
    expect(session.messages.map((message) => message.kind)).toEqual([
      "request",
      "message",
      "repair_feedback",
      "message",
    ]);
    expect(session.messages[2].text).toBe(calls[1]?.repairFeedback);
    expect(readFileSync(path.join(repo, "src", "value.mjs"), "utf8")).toBe(originalValue);
    expect(existsSync(path.join(repo, "notes.md"))).toBe(false);
  });

  it("finalizes blocked after configured attempts and does not self-certify failures", async () => {
    const repo = fixtureRepo();
    const failingRuntime = (calls: SessionTurnInput[]): AgentRuntime => ({
      async runTurn(input, capabilities) {
        calls.push(structuredClone(input));
        if (capabilities === undefined) throw new Error("capabilities missing");
        await capabilities.executeTool("write", {
          path: "src/value.mjs",
          content: "export const answer = 99;\n",
        });
        return {
          message: "Tried updating the answer.",
          actionRequests: [{ kind: "publish_change", summary: "Update answer to 99" }],
        };
      },
    });

    const noRepairCalls: SessionTurnInput[] = [];
    const noRepair = makeHarness(failingRuntime(noRepairCalls), {
      environment: testConfig(),
      allowWrite: true,
      maxRepairAttempts: 0,
    });
    const blocked = await noRepair.harness.start({
      source: "local",
      repository: repo,
      text: "Try once.",
    });
    expect(blocked.status).toBe("done");
    expect(noRepairCalls).toHaveLength(1);
    expect(blocked.messages.map((message) => message.kind)).toEqual(["request", "message"]);
    expect(blocked.actionResults[0]).toMatchObject({
      kind: "publish_change",
      status: "blocked",
      reason: "checks_failed",
      attempts: 1,
    });
    if (blocked.actionResults[0]?.kind !== "publish_change") throw new Error("expected publish");
    expect(blocked.actionResults[0].checks[0].exitCode).toBe(1);
    expect(blocked.actionResults[0].checks[0].stderr).toContain("expected answer = 42");
    expect(blocked.actionResults[0].workspace?.changedFiles).toEqual(["src/value.mjs"]);

    const repairedOnceCalls: SessionTurnInput[] = [];
    const repairedOnce = makeHarness(failingRuntime(repairedOnceCalls), {
      environment: testConfig(),
      allowWrite: true,
    });
    const stillBlocked = await repairedOnce.harness.start({
      source: "local",
      repository: repo,
      text: "Try twice.",
    });
    expect(repairedOnceCalls).toHaveLength(2);
    expect(stillBlocked.turnCount).toBe(2);
    expect(stillBlocked.messages.map((message) => message.kind)).toEqual([
      "request",
      "message",
      "repair_feedback",
      "message",
    ]);
    expect(stillBlocked.actionResults[0]).toMatchObject({
      kind: "publish_change",
      status: "blocked",
      reason: "checks_failed",
      attempts: 2,
    });
    const blockedResult = stillBlocked.actionResults[0];
    if (blockedResult?.kind !== "publish_change") throw new Error("expected publish result");
    expect(blockedResult.checks[0].exitCode).toBe(1);
    expect(blockedResult.workspace?.diff).toContain("+export const answer = 99;");

    const turnLimitedCalls: SessionTurnInput[] = [];
    const turnLimited = makeHarness(failingRuntime(turnLimitedCalls), {
      environment: testConfig(),
      allowWrite: true,
      maxTurns: 1,
    });
    const turnBlocked = await turnLimited.harness.start({
      source: "local",
      repository: repo,
      text: "One turn only.",
    });
    expect(turnLimitedCalls).toHaveLength(1);
    expect(turnBlocked.turnCount).toBe(1);
    expect(turnBlocked.actionResults[0]).toMatchObject({
      kind: "publish_change",
      status: "blocked",
      reason: "turn_limit",
      attempts: 1,
    });
  });

  it("skips code gates and actions for read-only requests and records split proposals", async () => {
    const repo = fixtureRepo();
    const runtime: AgentRuntime = {
      async runTurn(input, capabilities) {
        if (capabilities === undefined) throw new Error("capabilities missing");
        if (input.userMessage.includes("split")) {
          return {
            message: "This is too large for one task.",
            actionRequests: [
              {
                kind: "propose_split",
                summary: "Split into two slices",
                items: [
                  { title: "First slice", details: "Investigate the fixture." },
                  { title: "Second slice" },
                ],
              },
            ],
          };
        }
        const read = await capabilities.executeTool("read", { path: "src/value.mjs" });
        return { message: `Read-only answer: ${read.content}` };
      },
    };
    const gateConfig = validateEnvironmentConfig({
      version: 1,
      commands: {
        test: [
          {
            command: "node",
            args: ["-e", "require('fs').writeFileSync('gate-ran.txt','yes')"],
          },
        ],
      },
    });
    const readOnly = makeHarness(runtime, {
      environment: gateConfig,
      workspaceParentDir: tempDir("smith-workspace-parent-"),
    });
    const answer = await readOnly.harness.start({
      source: "local",
      repository: repo,
      text: "Explain where answer is defined.",
    });
    expect(answer.status).toBe("done");
    expect(answer.actionRequests).toEqual([]);
    expect(answer.actionResults).toEqual([]);
    expect(answer.turnCount).toBe(1);
    expect(existsSync(path.join(answer.workspacePath ?? "", "gate-ran.txt"))).toBe(false);
    expect(existsSync(path.join(repo, "gate-ran.txt"))).toBe(false);

    const splitHarness = makeHarness(runtime);
    const split = await splitHarness.harness.start({
      source: "local",
      repository: repo,
      text: "Please split this work.",
    });
    expect(split.status).toBe("done");
    expect(split.actionRequests[0]).toMatchObject({
      id: "act_1_0",
      kind: "propose_split",
      summary: "Split into two slices",
      items: [
        { title: "First slice", details: "Investigate the fixture." },
        { title: "Second slice" },
      ],
    });
    expect(split.actionResults).toEqual([
      expect.objectContaining({
        id: "res_1_0",
        actionId: "act_1_0",
        kind: "propose_split",
        dryRun: true,
        status: "recorded",
        summary: "Split into two slices",
        proposal: {
          summary: "Split into two slices",
          items: [
            { title: "First slice", details: "Investigate the fixture." },
            { title: "Second slice" },
          ],
        },
      }),
    ]);
  });

  it("blocks when environment/checks are missing and bounds failed feedback", async () => {
    const repo = fixtureRepo();
    const publishRuntime: AgentRuntime = {
      async runTurn(_input, capabilities) {
        if (capabilities === undefined) throw new Error("capabilities missing");
        await capabilities
          .executeTool("write", { path: "notes.md", content: "x\n" })
          .catch(() => undefined);
        return {
          message: "Requesting publish.",
          actionRequests: [{ kind: "publish_change", summary: "Publish change" }],
        };
      },
    };

    const noEnvironment = makeHarness(publishRuntime);
    const blockedNoEnv = await noEnvironment.harness.start({
      source: "local",
      repository: repo,
      text: "Publish without environment.",
    });
    expect(blockedNoEnv.actionResults).toEqual([
      expect.objectContaining({
        kind: "publish_change",
        status: "blocked",
        reason: "no_environment",
        attempts: 1,
        checks: [],
      }),
    ]);
    expect(blockedNoEnv.actionResults[0]).not.toHaveProperty("workspace");

    const setupOnlyConfig = validateEnvironmentConfig({
      version: 1,
      commands: {
        setup: [{ command: "node", args: ["-e", "process.exit(0)"] }],
      },
    });
    const setupOnly = makeHarness(publishRuntime, {
      environment: setupOnlyConfig,
      allowWrite: true,
    });
    const blockedNoChecks = await setupOnly.harness.start({
      source: "local",
      repository: repo,
      text: "Publish without checks.",
    });
    expect(blockedNoChecks.actionResults[0]).toMatchObject({
      kind: "publish_change",
      status: "blocked",
      reason: "no_checks",
      attempts: 1,
      checks: [],
      workspace: { changedFiles: ["notes.md"] },
    });

    const noisyConfig = validateEnvironmentConfig({
      version: 1,
      commands: {
        test: [
          {
            command: "node",
            args: ["-e", "process.stderr.write('é'.repeat(10000)); process.exit(1)"],
            maxOutputBytes: 20_000,
          },
        ],
      },
    });
    const noisyFeedback: Array<string | undefined> = [];
    const noisyRuntime: AgentRuntime = {
      async runTurn(input) {
        noisyFeedback.push(input.repairFeedback);
        if (input.turn === 1) {
          return {
            message: "Requesting noisy check.",
            actionRequests: [{ kind: "publish_change", summary: "Noisy" }],
          };
        }
        return { message: "Could not fix the noisy check." };
      },
    };
    const noisy = makeHarness(noisyRuntime, {
      environment: noisyConfig,
      maxRepairAttempts: 1,
    });
    const noisySession = await noisy.harness.start({
      source: "local",
      repository: repo,
      text: "Run noisy check.",
    });
    expect(noisyFeedback).toHaveLength(2);
    expect(noisyFeedback[1]?.length).toBeLessThanOrEqual(MAX_REPAIR_FEEDBACK_CHARS);
    expect(noisyFeedback[1]).toContain("[truncated]");
    expect(hasLoneSurrogate(noisyFeedback[1] ?? "")).toBe(false);
    expect(noisySession.actionResults[0]).toMatchObject({
      kind: "publish_change",
      status: "blocked",
      reason: "checks_failed",
      attempts: 1,
    });
    const noisyResult = noisySession.actionResults[0];
    if (noisyResult?.kind !== "publish_change") throw new Error("expected publish result");
    expect(noisyResult.checks[0].truncated.stderr).toBe(true);
    expect(noisyResult.checks[0].stderr.length).toBeLessThanOrEqual(
      MAX_STORED_COMMAND_OUTPUT_CHARS + 12,
    );
    expect(hasLoneSurrogate(noisyResult.checks[0].stderr)).toBe(false);

    const timeoutConfig = validateEnvironmentConfig({
      version: 1,
      commands: {
        test: [
          {
            command: "node",
            args: ["-e", "setTimeout(() => {}, 5000)"],
            timeoutMs: 100,
          },
        ],
      },
    });
    const timedOut = makeHarness(publishRuntime, {
      environment: timeoutConfig,
      maxRepairAttempts: 0,
    });
    const timeoutSession = await timedOut.harness.start({
      source: "local",
      repository: repo,
      text: "Run timed out check.",
    });
    expect(timeoutSession.actionResults[0]).toMatchObject({
      kind: "publish_change",
      status: "blocked",
      reason: "checks_failed",
      attempts: 1,
    });
    const timeoutResult = timeoutSession.actionResults[0];
    if (timeoutResult?.kind !== "publish_change") throw new Error("expected publish result");
    expect(timeoutResult.checks[0].timedOut).toBe(true);
    expect(statSync(noisy.store.stateDir).isDirectory()).toBe(true);
  });

  it("fails closed on malformed, oversized and unsupported actions without running checks", async () => {
    const repo = fixtureRepo();
    const markerConfig = validateEnvironmentConfig({
      version: 1,
      commands: {
        test: [
          {
            command: "node",
            args: ["-e", "require('fs').writeFileSync('check-ran.txt','yes')"],
          },
        ],
      },
    });
    const cases: Array<{ actionRequests: unknown; code: string }> = [
      {
        actionRequests: [{ kind: "deploy_production", summary: "Nope" }],
        code: "INVALID_TURN",
      },
      {
        actionRequests: [
          {
            kind: "publish_change",
            summary: "First",
          },
          {
            kind: "publish_change",
            summary: "Second",
          },
        ],
        code: "INVALID_ACTION",
      },
      {
        actionRequests: [
          {
            kind: "propose_split",
            summary: "Bad items",
            items: Array.from({ length: 17 }, (_, index) => ({ title: `Item ${index}` })),
          },
        ],
        code: "INVALID_TURN",
      },
      {
        actionRequests: [
          {
            kind: "propose_split",
            summary: "Blank item",
            items: [{ title: "   " }],
          },
        ],
        code: "INVALID_TURN",
      },
      {
        actionRequests: [{ kind: "publish_change", summary: "x".repeat(2_001) }],
        code: "INVALID_TURN",
      },
    ];
    for (const [index, testCase] of cases.entries()) {
      const parent = tempDir(`smith-action-malformed-${index}-`);
      const runtime: AgentRuntime = {
        async runTurn() {
          return { message: "Malformed action request.", actionRequests: testCase.actionRequests };
        },
      };
      const { harness, store } = makeHarness(runtime, {
        environment: markerConfig,
        workspaceParentDir: parent,
        allowWrite: true,
      });
      await expectSessionError(
        harness.start({ source: "local", repository: repo, text: `Malformed ${index}` }),
        testCase.code,
      );
      const [failed] = store.list();
      expect(failed?.status).toBe("failed");
      expect(failed?.error?.code).toBe(testCase.code);
      expect(failed?.actionResults).toEqual([]);
      const workspacePath = failed?.workspacePath;
      expect(workspacePath).toBeDefined();
      expect(existsSync(path.join(workspacePath ?? "", "check-ran.txt"))).toBe(false);
      expect(readdirSync(repo).sort()).toEqual(["README.md", "check.mjs", "src"]);
    }
  });

  it("validates configured repair attempt limits", () => {
    const store = new SessionStore({ stateDir: tempDir("smith-action-state-") });
    const runtime: AgentRuntime = {
      async runTurn() {
        return { message: "ok" };
      },
    };
    for (const maxRepairAttempts of [-1, 1.5, 6]) {
      expect(() => new SessionHarness({ store, runtime, maxRepairAttempts })).toThrowError(
        SessionError,
      );
    }
  });

  it("finalizes blocked when the workspace disappears and rejects active cleanup", async () => {
    const repo = fixtureRepo();
    const parent = tempDir("smith-workspace-parent-");
    const runtime: AgentRuntime = {
      async runTurn(input, capabilities) {
        if (capabilities === undefined) throw new Error("capabilities missing");
        if (input.userMessage === "cleanup active") {
          return { message: "Need confirmation.", question: { text: "Continue?" } };
        }
        for (const entry of readdirSync(parent)) {
          if (entry.startsWith("smith-workspace-")) {
            rmSync(path.join(parent, entry), { recursive: true, force: true });
          }
        }
        return {
          message: "Workspace disappeared before publish.",
          actionRequests: [{ kind: "publish_change", summary: "Publish after delete" }],
        };
      },
    };
    const { harness, store } = makeHarness(runtime, {
      environment: testConfig(),
      workspaceParentDir: parent,
    });
    const deleted = await harness.start({
      source: "local",
      repository: repo,
      text: "Delete workspace then publish.",
    });
    expect(deleted.status).toBe("done");
    expect(deleted.actionResults).toHaveLength(1);
    expect(deleted.actionResults[0]).toMatchObject({
      kind: "publish_change",
      status: "blocked",
      reason: "no_workspace",
      checks: [],
    });
    expect(store.load(deleted.id).status).toBe("done");

    const active = await harness.start({
      source: "local",
      repository: repo,
      text: "cleanup active",
    });
    expect(active.status).toBe("waiting_for_answer");
    expect(() => harness.cleanupWorkspace(active.id)).toThrowError(SessionError);
    expect(existsSync(active.workspacePath ?? "")).toBe(true);
    const stopped = harness.stop(active.id);
    expect(stopped.status).toBe("stopped");
    const cleaned = harness.cleanupWorkspace(active.id);
    expect(cleaned.workspacePath).toBeUndefined();
  });

  it("fails closed on setup failure and records publish actions through the CLI", async () => {
    const repo = fixtureRepo();
    const failingSetup = validateEnvironmentConfig({
      version: 1,
      commands: {
        setup: [{ command: "node", args: ["-e", "process.exit(1)"] }],
        test: [{ command: "node", args: ["check.mjs"] }],
      },
    });
    const runtime: AgentRuntime = {
      async runTurn() {
        return { message: "Should not run." };
      },
    };
    const setupFailure = makeHarness(runtime, { environment: failingSetup });
    await expectEnvironmentError(
      setupFailure.harness.start({ source: "local", repository: repo, text: "Setup fails." }),
      "WORKSPACE_SETUP_FAILED",
    );
    expect(setupFailure.store.list()).toEqual([]);

    const script = path.join(tempDir("smith-action-script-"), "turns.json");
    writeFileSync(
      script,
      JSON.stringify([
        {
          message: "Requested publish without environment.",
          actionRequests: [{ kind: "publish_change", summary: "Publish locally" }],
        },
      ]),
    );
    const stateDir = tempDir("smith-action-state-");
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(
      [
        "run",
        "--repo",
        repo,
        "--request",
        "Publish",
        "--script",
        script,
        "--state-dir",
        stateDir,
        "--json",
      ],
      { stdout: (text) => stdout.push(text), stderr: (text) => stderr.push(text) },
    );
    expect(code).toBe(0);
    expect(stderr).toEqual([]);
    const session = JSON.parse(stdout.join("")) as {
      id: string;
      actionResults: Array<{ kind: string; status: string; reason?: string }>;
    };
    expect(session.actionResults).toEqual([
      expect.objectContaining({
        kind: "publish_change",
        status: "blocked",
        reason: "no_environment",
      }),
    ]);
    const summaryOut: string[] = [];
    const summaryCode = await runCli(["status", session.id, "--state-dir", stateDir], {
      stdout: (text) => summaryOut.push(text),
      stderr: () => undefined,
    });
    expect(summaryCode).toBe(0);
    expect(summaryOut.join("")).toContain("Action results: publish_change=blocked(no_environment)");
  });
});
