import {
  copyFileSync,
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
  MAX_HISTORY_MESSAGES,
  MAX_TURNS_LIMIT,
  SessionError,
  SessionHarness,
  SessionStore,
  ScriptedRuntime,
  stopSession,
  TurnEnvelopeSchema,
} from "../src/index.js";

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(directory);
  return directory;
}

function fixtureRepo(files: Record<string, string> = { "README.md": "# Fixture\n" }): string {
  const repo = tempDir("smith-repo-");
  for (const [relative, contents] of Object.entries(files)) {
    const target = path.join(repo, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, contents);
  }
  return repo;
}

function makeHarness(
  runtime: AgentRuntime,
  options: { stateDir?: string; maxTurns?: number; clock?: () => Date } = {},
): SessionHarness {
  const store = new SessionStore({ stateDir: options.stateDir ?? tempDir("smith-state-") });
  return new SessionHarness({
    store,
    runtime,
    ...(options.maxTurns === undefined ? {} : { maxTurns: options.maxTurns }),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
}

function expectSyncSessionError(action: () => unknown, code: string): void {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(SessionError);
    expect((error as SessionError).code).toBe(code);
    return;
  }
  throw new Error(`Expected SessionError(${code})`);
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

afterEach(() => {
  while (tempDirs.length > 0) {
    const directory = tempDirs.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

describe("SessionHarness", () => {
  it("drives free-form requests through the same harness without templates or repo writes", async () => {
    const repo = fixtureRepo({
      "README.md": "# Fixture\n",
      "src/app.ts": "export const answer = 42;\n",
    });
    const beforeFiles = readdirSync(repo).sort();
    const beforeReadme = readFileSync(path.join(repo, "README.md"), "utf8");
    const stateDir = tempDir("smith-state-");

    const questionRuntime = new ScriptedRuntime([
      { message: "The fixture exports answer = 42 from src/app.ts." },
    ]);
    const questionHarness = makeHarness(questionRuntime, { stateDir });
    const questionSession = await questionHarness.start({
      source: "local",
      repository: repo,
      text: "What does this repository do?\n\n(Free-form; no issue template.)",
    });
    expect(questionSession.status).toBe("done");
    expect(questionSession.turnCount).toBe(1);
    expect(questionSession.pendingQuestion).toBeUndefined();
    expect(questionSession.messages.map((message) => message.text)).toContain(
      "The fixture exports answer = 42 from src/app.ts.",
    );
    expect(questionRuntime.calls[0]).toMatchObject({
      turn: 1,
      repository: path.resolve(repo),
      history: [],
      userMessage: questionSession.messages[0].text,
    });

    const investigationRuntime = new ScriptedRuntime([
      {
        message: "Investigated the error path and found no change needed.",
        actionRequests: [{ kind: "propose_split", summary: "Follow up on logging separately." }],
      },
    ]);
    const investigationHarness = makeHarness(investigationRuntime, { stateDir });
    const investigationSession = await investigationHarness.start({
      source: "fixture",
      repository: repo,
      text: "Investigate the intermittent startup warning.",
      metadata: { origin: "fixture" },
    });
    expect(investigationSession.status).toBe("done");
    expect(investigationSession.source).toBe("fixture");
    expect(investigationSession.metadata).toEqual({ origin: "fixture" });
    expect(investigationSession.actionRequests).toEqual([
      expect.objectContaining({
        id: "act_1_0",
        turn: 1,
        kind: "propose_split",
        summary: "Follow up on logging separately.",
      }),
    ]);
    expect(questionHarness.list()).toHaveLength(2);

    expect(readdirSync(repo).sort()).toEqual(beforeFiles);
    expect(readFileSync(path.join(repo, "README.md"), "utf8")).toBe(beforeReadme);
  });

  it("pauses on a question and resumes with prior bounded context on follow-up", async () => {
    const repo = fixtureRepo();
    const runtime = new ScriptedRuntime([
      { message: "I need one detail before inspecting.", question: { text: "Which file?" } },
      { message: "Inspected src/app.ts and answered your follow-up." },
    ]);
    const harness = makeHarness(runtime);
    const waiting = await harness.start({
      source: "local",
      repository: repo,
      text: "Please investigate the issue in the app.",
    });
    expect(waiting.status).toBe("waiting_for_answer");
    expect(waiting.pendingQuestion).toEqual(
      expect.objectContaining({ turn: 1, text: "Which file?" }),
    );
    expect(waiting.messages).toHaveLength(2);

    const resumed = await harness.respond(waiting.id, "src/app.ts");
    expect(resumed.status).toBe("done");
    expect(resumed.turnCount).toBe(2);
    expect(resumed.pendingQuestion).toBeUndefined();
    expect(resumed.messages).toHaveLength(4);
    expect(resumed.messages.map((message) => message.kind)).toEqual([
      "request",
      "message",
      "follow_up",
      "message",
    ]);
    expect(runtime.calls).toHaveLength(2);
    expect(runtime.calls[1]).toMatchObject({
      turn: 2,
      pendingQuestion: "Which file?",
      userMessage: "src/app.ts",
    });
    expect(runtime.calls[1].history.map((message) => message.text)).toEqual([
      "Please investigate the issue in the app.",
      "I need one detail before inspecting.",
    ]);

    await expectSessionError(harness.respond(waiting.id, "again"), "INVALID_TRANSITION");
    expect(harness.status(waiting.id)).toEqual(resumed);
  });

  it("fails closed on malformed envelopes and runtime errors without leaking input secrets", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-state-");
    const secret = "fake-secret-value-123";
    const malformedRuntime = new ScriptedRuntime([{ message: "ok", unexpected: secret }]);
    const malformedHarness = makeHarness(malformedRuntime, { stateDir });
    await expectSessionError(
      malformedHarness.start({ source: "local", repository: repo, text: "Do the work." }),
      "INVALID_TURN",
    );
    const [failed] = malformedHarness.list();
    expect(failed.status).toBe("failed");
    expect(failed.error).toEqual({
      code: "INVALID_TURN",
      message: "Agent returned an invalid turn envelope",
    });
    expect(failed.pendingQuestion).toBeUndefined();
    expect(failed.messages).toHaveLength(1);
    const failedFile = path.join(stateDir, "sessions", `${failed.id}.json`);
    expect(readFileSync(failedFile, "utf8")).not.toContain(secret);

    const throwingRuntime: AgentRuntime = {
      runTurn() {
        throw new Error(`token=${secret}`);
      },
    };
    const throwingHarness = makeHarness(throwingRuntime, { stateDir });
    const runtimeError = await expectSessionError(
      throwingHarness.start({ source: "local", repository: repo, text: "Fail safely." }),
      "RUNTIME_ERROR",
    );
    expect(runtimeError.cause).toBeUndefined();
    const failedRuntimeSession = throwingHarness.list().find((session) => session.id !== failed.id);
    expect(failedRuntimeSession?.status).toBe("failed");
    expect(failedRuntimeSession?.error).toEqual({
      code: "RUNTIME_ERROR",
      message: "Agent runtime failed",
    });
    expect(
      readFileSync(path.join(stateDir, "sessions", `${failedRuntimeSession?.id}.json`), "utf8"),
    ).not.toContain(secret);

    const resumeRuntime = new ScriptedRuntime([
      { message: "Question first.", question: { text: "Continue?" } },
      { message: "", secret },
    ]);
    const resumeHarness = makeHarness(resumeRuntime, { stateDir });
    const waiting = await resumeHarness.start({
      source: "local",
      repository: repo,
      text: "Start a waiting session.",
    });
    await expectSessionError(resumeHarness.respond(waiting.id, "Yes"), "INVALID_TURN");
    const failedResume = resumeHarness.status(waiting.id);
    expect(failedResume.status).toBe("failed");
    expect(failedResume.error?.code).toBe("INVALID_TURN");
    expect(failedResume.pendingQuestion).toBeUndefined();
    expect(failedResume.messages).toHaveLength(3);
    expect(
      readFileSync(path.join(stateDir, "sessions", `${waiting.id}.json`), "utf8"),
    ).not.toContain(secret);
  });

  it("validates strict turn and request contracts", async () => {
    expect(
      TurnEnvelopeSchema.safeParse({
        message: "ok",
        question: { text: "   " },
      }).success,
    ).toBe(false);
    expect(
      TurnEnvelopeSchema.safeParse({
        message: "ok",
        actionRequests: [{ kind: "unknown_action", summary: "x" }],
      }).success,
    ).toBe(false);
    expect(
      TurnEnvelopeSchema.safeParse({
        message: "ok",
        actionRequests: Array.from({ length: 9 }, () => ({
          kind: "publish_change" as const,
          summary: "change",
        })),
      }).success,
    ).toBe(false);
    expect(TurnEnvelopeSchema.safeParse({ message: "" }).success).toBe(false);

    const repo = fixtureRepo();
    const harness = makeHarness(new ScriptedRuntime([]));
    await expectSessionError(
      harness.start({ source: "local", repository: repo, text: "   " }),
      "INVALID_REQUEST",
    );
    await expectSessionError(
      harness.start({ source: "local", repository: repo, text: "x".repeat(16_001) }),
      "INVALID_REQUEST",
    );
    await expectSessionError(
      harness.start({ source: "local", repository: repo, text: "ok", extra: true } as never),
      "INVALID_REQUEST",
    );

    const stateDir = tempDir("smith-state-");
    const waiting = await makeHarness(
      new ScriptedRuntime([{ message: "Need detail.", question: { text: "Which?" } }]),
      { stateDir },
    ).start({ source: "local", repository: repo, text: "Ask me." });
    const resumeHarness = makeHarness(new ScriptedRuntime([]), { stateDir });
    await expectSessionError(resumeHarness.respond(waiting.id, "   "), "INVALID_MESSAGE");
  });

  it("enforces turn limits and bounds history while preserving a valid session record", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-state-");
    const store = new SessionStore({ stateDir });
    const limitedRuntime = new ScriptedRuntime([
      { message: "Turn one.", question: { text: "Next?" } },
      { message: "Turn two.", question: { text: "Again?" } },
      { message: "Turn three." },
    ]);
    const limited = new SessionHarness({ store, runtime: limitedRuntime, maxTurns: 2 });
    const started = await limited.start({
      source: "local",
      repository: repo,
      text: "Start limited session.",
    });
    const second = await limited.respond(started.id, "layer two");
    expect(second.status).toBe("waiting_for_answer");
    const resumedWithDefaultLimit = new SessionHarness({
      store,
      runtime: limitedRuntime,
      maxTurns: 8,
    });
    await expectSessionError(
      resumedWithDefaultLimit.respond(started.id, "layer three"),
      "TURN_LIMIT",
    );
    const failed = limited.status(started.id);
    expect(failed.status).toBe("failed");
    expect(failed.error?.code).toBe("TURN_LIMIT");
    expect(failed.pendingQuestion).toBeUndefined();
    expect(failed.messages).toHaveLength(4);
    expect(limitedRuntime.calls).toHaveLength(2);

    for (const maxTurns of [0, 1.5, MAX_TURNS_LIMIT + 1]) {
      expect(() => new SessionHarness({ store, runtime: limitedRuntime, maxTurns })).toThrowError(
        SessionError,
      );
    }

    const boundedStore = new SessionStore({ stateDir: tempDir("smith-state-") });
    const turns = Array.from({ length: 20 }, (_, index) => ({
      ...(index === 19
        ? { message: `assistant ${index + 1}` }
        : { message: `assistant ${index + 1}`, question: { text: `question ${index + 1}` } }),
      ...(index < 5
        ? {
            actionRequests: Array.from({ length: 8 }, (_, actionIndex) => ({
              kind: "propose_split" as const,
              summary: `action ${index + 1}-${actionIndex + 1}`,
            })),
          }
        : {}),
    }));
    const boundedRuntime = new ScriptedRuntime(turns);
    const bounded = new SessionHarness({
      store: boundedStore,
      runtime: boundedRuntime,
      maxTurns: 20,
    });
    let session = await bounded.start({
      source: "local",
      repository: repo,
      text: "long bounded session",
    });
    for (let turn = 2; turn <= 20; turn += 1) {
      session = await bounded.respond(session.id, `follow-up ${turn}`);
    }
    expect(session.status).toBe("done");
    expect(session.turnCount).toBe(20);
    expect(session.messages.length).toBeLessThanOrEqual(MAX_HISTORY_MESSAGES);
    expect(session.messages).toHaveLength(MAX_HISTORY_MESSAGES);
    expect(session.historyTruncated).toBe(true);
    expect(session.messages[0].turn).toBeGreaterThan(1);
    expect(session.actionRequests).toHaveLength(32);
    expect(session.actionRequests[0].turn).toBe(2);
    expect(boundedRuntime.calls.every((call) => call.history.length <= MAX_HISTORY_MESSAGES)).toBe(
      true,
    );
    const file = path.join(boundedStore.stateDir, "sessions", `${session.id}.json`);
    expect(statSync(file).size).toBeLessThan(2_000_000);
  });

  it("handles stop/status/list transitions and rejects overlapping state directories", async () => {
    const repo = fixtureRepo();
    for (const stateDirName of [".smith-state", "..state"]) {
      const repoStateDir = path.join(repo, stateDirName);
      const unsafe = makeHarness(new ScriptedRuntime([]), { stateDir: repoStateDir });
      await expectSessionError(
        unsafe.start({ source: "local", repository: repo, text: "Do not store inside repo." }),
        "STATE_DIR_INVALID",
      );
      expect(existsSync(repoStateDir)).toBe(false);
    }
    expect(readdirSync(repo)).toEqual(["README.md"]);

    const parentStateDir = tempDir("smith-state-");
    const repoAtSessionsDir = path.join(parentStateDir, "sessions");
    mkdirSync(repoAtSessionsDir, { recursive: true });
    const sessionsInsideHarness = makeHarness(new ScriptedRuntime([]), {
      stateDir: parentStateDir,
    });
    await expectSessionError(
      sessionsInsideHarness.start({
        source: "local",
        repository: repoAtSessionsDir,
        text: "Do not place sessions storage in the repo.",
      }),
      "STATE_DIR_INVALID",
    );
    expect(readdirSync(repoAtSessionsDir)).toEqual([]);

    const missingRepoHarness = makeHarness(new ScriptedRuntime([]));
    await expectSessionError(
      missingRepoHarness.start({
        source: "local",
        repository: path.join(repo, "missing"),
        text: "Missing repo.",
      }),
      "REPOSITORY_NOT_FOUND",
    );

    let now = new Date("2026-12-18T10:00:00.000Z");
    const runtime = new ScriptedRuntime([{ message: "Waiting.", question: { text: "Proceed?" } }]);
    const stateDir = tempDir("smith-state-");
    const harness = makeHarness(runtime, { stateDir, clock: () => now });
    const waiting = await harness.start({
      source: "local",
      repository: repo,
      text: "Ask before continuing.",
    });
    expect(waiting.updatedAt).toBe("2026-12-18T10:00:00.000Z");
    expect(harness.status(waiting.id).status).toBe("waiting_for_answer");
    expect(harness.list()).toHaveLength(1);

    const copiedStateDir = path.join(repo, "copied-state");
    mkdirSync(path.join(copiedStateDir, "sessions"), { recursive: true });
    const copiedFile = path.join(copiedStateDir, "sessions", `${waiting.id}.json`);
    copyFileSync(path.join(stateDir, "sessions", `${waiting.id}.json`), copiedFile);
    const copiedBefore = readFileSync(copiedFile, "utf8");
    const insideStore = new SessionStore({ stateDir: copiedStateDir });
    const insideHarness = new SessionHarness({
      store: insideStore,
      runtime: new ScriptedRuntime([{ message: "Should not run." }]),
    });
    await expectSessionError(insideHarness.respond(waiting.id, "no"), "STATE_DIR_INVALID");
    expectSyncSessionError(() => stopSession(insideStore, waiting.id), "STATE_DIR_INVALID");
    expect(readFileSync(copiedFile, "utf8")).toBe(copiedBefore);

    now = new Date("2026-12-18T10:05:00.000Z");
    const stopped = harness.stop(waiting.id);
    expect(stopped.status).toBe("stopped");
    expect(stopped.updatedAt).toBe("2026-12-18T10:05:00.000Z");
    expect(stopped.pendingQuestion).toBeUndefined();
    expect(harness.stop(waiting.id)).toEqual(stopped);
    await expectSessionError(harness.respond(waiting.id, "no"), "INVALID_TRANSITION");

    const doneHarness = makeHarness(new ScriptedRuntime([{ message: "Done." }]));
    const done = await doneHarness.start({
      source: "local",
      repository: repo,
      text: "Complete this.",
    });
    expectSyncSessionError(() => doneHarness.stop(done.id), "INVALID_TRANSITION");
  });
});
