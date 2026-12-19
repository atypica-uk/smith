import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type AgentRuntime,
  type CliContext,
  type HostActionAdapterResult,
  HOST_ACTION_CLAIM_TIMEOUT_MS,
  HostActionCoordinator,
  HostActionRequestSchema,
  hostActionIdempotencyKey,
  MAX_ACTION_LEDGER_ENTRIES,
  MAX_STEERING_QUEUE,
  SessionError,
  SessionHarness,
  SessionRecordSchema,
  SessionStore,
  ScriptedRuntime,
  type SessionTurnInput,
  TurnEnvelopeSchema,
} from "../src/index.js";
import { runCli } from "../src/index.js";

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(directory);
  return directory;
}

function fixtureRepo(): string {
  const repo = tempDir("smith-p1-repo-");
  writeFileSync(path.join(repo, "README.md"), "# Fixture\n");
  return repo;
}

function makeStore(stateDir = tempDir("smith-p1-state-")): SessionStore {
  return new SessionStore({ stateDir });
}

function expectSessionErrorSync(action: () => unknown, code: string): void {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(SessionError);
    expect((error as SessionError).code).toBe(code);
    return;
  }
  throw new Error(`Expected SessionError(${code})`);
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolveHook: ((value: T) => void) | undefined;
  const promise = new Promise<T>((resolve) => {
    resolveHook = resolve;
  });
  return {
    promise,
    resolve(value: T) {
      resolveHook?.(value);
    },
  };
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

function request(text = "Do the task.") {
  return { source: "local" as const, repository: fixtureRepo(), text };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const directory = tempDirs.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

describe("session revision and extended state schema", () => {
  it("increments revisions and rejects stale CAS updates without changing the record", () => {
    const store = makeStore();
    const created = store.create(request());
    expect(created.revision).toBe(0);
    expect(created.steeringQueue).toEqual([]);
    expect(created.actionLedger).toEqual([]);

    const updated = store.update(created.id, (current) => ({
      ...current,
      status: "done",
    }));
    expect(updated.revision).toBe(1);

    expectSessionErrorSync(
      () =>
        store.updateIfRevision(created.id, 0, (current) => ({
          ...current,
          status: "stopped",
        })),
      "STATE_CONFLICT",
    );
    expect(store.load(created.id)).toEqual(updated);

    const cas = store.updateIfRevision(created.id, 1, (current) => ({
      ...current,
      status: "stopped",
    }));
    expect(cas.revision).toBe(2);
    expect(cas.status).toBe("stopped");
    expectSessionErrorSync(
      () => store.updateIfRevision(created.id, -1, (current) => current),
      "INVALID_OPTIONS",
    );
  });

  it("fails closed on live lock files and recovers stale locks", () => {
    const store = makeStore();
    const created = store.create(request());
    const lockPath = path.join(store.stateDir, "sessions", `.${created.id}.lock`);
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
    expectSessionErrorSync(
      () =>
        store.update(created.id, (current) => ({
          ...current,
          status: "done",
        })),
      "STATE_CONFLICT",
    );
    expect(store.load(created.id)).toEqual(created);
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() - 60_000 }));
    expectSessionErrorSync(
      () =>
        store.update(created.id, (current) => ({
          ...current,
          status: "done",
        })),
      "STATE_CONFLICT",
    );
    writeFileSync(lockPath, JSON.stringify({ pid: 2_000_000_000, createdAt: Date.now() }));
    const recoverPath = `${lockPath}.recover`;
    writeFileSync(recoverPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
    expectSessionErrorSync(
      () =>
        store.update(created.id, (current) => ({
          ...current,
          status: "done",
        })),
      "STATE_CONFLICT",
    );
    unlinkSync(recoverPath);
    const updated = store.update(created.id, (current) => ({
      ...current,
      status: "done",
    }));
    expect(updated.status).toBe("done");
    expect(updated.revision).toBe(1);
    expect(existsSync(lockPath)).toBe(false);
  });

  it("validates waiting_for_approval, pending approvals, blocked and bounded queues", () => {
    const store = makeStore();
    const created = store.create(request());
    expect(
      SessionRecordSchema.safeParse({ ...created, status: "waiting_for_approval" }).success,
    ).toBe(false);
    expect(
      SessionRecordSchema.safeParse({
        ...created,
        pendingApproval: {
          id: "apr_1_0",
          actionId: "act_1_0",
          action: "fixture.echo",
          summary: "Echo",
          requestedAt: created.createdAt,
        },
      }).success,
    ).toBe(false);
    expect(
      SessionRecordSchema.safeParse({
        ...created,
        status: "waiting_for_approval",
        pendingApproval: {
          id: "apr_1_0",
          actionId: "act_1_0",
          action: "fixture.echo",
          summary: "Echo",
          requestedAt: created.createdAt,
        },
      }).success,
    ).toBe(true);
    expect(
      SessionRecordSchema.safeParse({
        ...created,
        status: "blocked",
        error: { code: "HOST_ACTION_DENIED", message: "Denied" },
      }).success,
    ).toBe(true);
    expect(
      SessionRecordSchema.safeParse({
        ...created,
        steeringQueue: Array.from({ length: MAX_STEERING_QUEUE + 1 }, () => ({
          text: "steer",
          createdAt: created.createdAt,
        })),
      }).success,
    ).toBe(false);
  });
});

describe("HostActionCoordinator", () => {
  it("fails closed by default and enforces allow/deny lists and authorization hooks", async () => {
    const coordinator = new HostActionCoordinator();
    expect(
      await coordinator.authorize({
        sessionId: "ses_1",
        repository: "/tmp/repo",
        action: "fixture.echo",
        summary: "Echo",
      }),
    ).toEqual({ allowed: false, approvalRequired: false, reason: "ACTION_NOT_ALLOWED" });

    const allowed = new HostActionCoordinator({
      policy: {
        allowedActions: ["fixture.echo"],
        deniedActions: ["fixture.echo"],
      },
    });
    expect(
      (
        await allowed.authorize({
          sessionId: "ses_1",
          repository: "/tmp/repo",
          action: "fixture.echo",
          summary: "Echo",
        })
      ).reason,
    ).toBe("ACTION_DENIED");

    const hook = new HostActionCoordinator({
      policy: {
        authorize: async (context) => ({
          allowed: context.action === "fixture.echo",
          approvalRequired: false,
          reason: "bad reason!",
        }),
      },
    });
    expect(
      await hook.authorize({
        sessionId: "ses_1",
        repository: "/tmp/repo",
        action: "fixture.echo",
        summary: "Echo",
      }),
    ).toEqual({ allowed: true, approvalRequired: false });
    expect(
      await hook.authorize({
        sessionId: "ses_1",
        repository: "/tmp/repo",
        action: "fixture.other",
        summary: "Other",
      }),
    ).toEqual({
      allowed: false,
      approvalRequired: false,
      reason: "AUTHORIZATION_DENIED",
    });

    const throwing = new HostActionCoordinator({
      policy: {
        authorize: () => {
          throw new Error("raw secret authorization failure");
        },
      },
    });
    expect(
      await throwing.authorize({
        sessionId: "ses_1",
        repository: "/tmp/repo",
        action: "fixture.echo",
        summary: "Echo",
      }),
    ).toEqual({
      allowed: false,
      approvalRequired: false,
      reason: "AUTHORIZATION_ERROR",
    });

    const invalidHook = new HostActionCoordinator({
      policy: {
        authorize: () => ({ allowed: "yes" }) as never,
      },
    });
    expect(
      (
        await invalidHook.authorize({
          sessionId: "ses_1",
          repository: "/tmp/repo",
          action: "fixture.echo",
          summary: "Echo",
        })
      ).reason,
    ).toBe("AUTHORIZATION_ERROR");
  });

  it("defaults to dry-run and validates adapter output safely", async () => {
    const calls: unknown[] = [];
    const adapter = {
      execute(input: unknown) {
        calls.push(input);
        return { output: { value: "ok" } };
      },
    };
    const dryRun = new HostActionCoordinator({
      policy: { allowedActions: ["fixture.echo"] },
      adapter,
    });
    expect(dryRun.dryRun).toBe(true);
    expect(
      await dryRun.execute({
        sessionId: "ses_1",
        repository: "/tmp/repo",
        action: "fixture.echo",
        summary: "Echo",
        idempotencyKey: "a".repeat(64),
      }),
    ).toEqual({ status: "dry_run", remoteAttempted: false });
    expect(calls).toEqual([]);

    const live = new HostActionCoordinator({
      policy: { allowedActions: ["fixture.echo"] },
      adapter,
      dryRun: false,
    });
    expect(
      await live.execute({
        sessionId: "ses_1",
        repository: "/tmp/repo",
        action: "fixture.echo",
        summary: "Echo",
        idempotencyKey: "a".repeat(64),
      }),
    ).toEqual({
      status: "executed",
      output: { value: "ok" },
      remoteAttempted: true,
    });
    expect(calls).toHaveLength(1);

    const failingAdapter = new HostActionCoordinator({
      policy: { allowedActions: ["fixture.echo"] },
      adapter: {
        execute() {
          throw new Error("adapter secret token");
        },
      },
      dryRun: false,
    });
    expect(
      await failingAdapter.execute({
        sessionId: "ses_1",
        repository: "/tmp/repo",
        action: "fixture.echo",
        summary: "Echo",
        idempotencyKey: "a".repeat(64),
      }),
    ).toEqual({ status: "failed", reason: "ADAPTER_FAILED", remoteAttempted: true });

    const invalidOutput = new HostActionCoordinator({
      policy: { allowedActions: ["fixture.echo"] },
      adapter: {
        execute() {
          return { output: { huge: "x".repeat(5_000) } };
        },
      },
      dryRun: false,
    });
    expect(
      await invalidOutput.execute({
        sessionId: "ses_1",
        repository: "/tmp/repo",
        action: "fixture.echo",
        summary: "Echo",
        idempotencyKey: "a".repeat(64),
      }),
    ).toEqual({
      status: "failed",
      reason: "INVALID_ADAPTER_OUTPUT",
      remoteAttempted: true,
    });

    const noAdapter = new HostActionCoordinator({
      policy: { allowedActions: ["fixture.echo"] },
      dryRun: false,
    });
    expect(
      await noAdapter.execute({
        sessionId: "ses_1",
        repository: "/tmp/repo",
        action: "fixture.echo",
        summary: "Echo",
        idempotencyKey: "a".repeat(64),
      }),
    ).toEqual({ status: "failed", reason: "ADAPTER_UNAVAILABLE", remoteAttempted: false });
  });

  it("computes stable idempotency keys and rejects malformed/oversized payloads", () => {
    const first = hostActionIdempotencyKey({
      sessionId: "ses_1",
      repository: "/tmp/repo",
      action: "fixture.echo",
      payload: { a: 1, b: { c: 2, d: [true, null] } },
    });
    const reordered = hostActionIdempotencyKey({
      sessionId: "ses_1",
      repository: "/tmp/repo",
      action: "fixture.echo",
      payload: { b: { d: [true, null], c: 2 }, a: 1 },
    });
    const different = hostActionIdempotencyKey({
      sessionId: "ses_1",
      repository: "/tmp/repo",
      action: "fixture.echo",
      payload: { a: 2 },
    });
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(reordered).toBe(first);
    expect(different).not.toBe(first);

    expect(
      HostActionRequestSchema.safeParse({
        kind: "host_action",
        action: "Bad Action",
        summary: "bad",
      }).success,
    ).toBe(false);
    expect(
      HostActionRequestSchema.safeParse({
        kind: "host_action",
        action: "fixture.echo",
        summary: "too big",
        payload: { text: "x".repeat(9_000) },
      }).success,
    ).toBe(false);
    let deep: unknown = "leaf";
    for (let index = 0; index < 12; index += 1) deep = { nested: deep };
    expect(
      HostActionRequestSchema.safeParse({
        kind: "host_action",
        action: "fixture.echo",
        summary: "too deep",
        payload: deep,
      }).success,
    ).toBe(false);
    expect(
      TurnEnvelopeSchema.safeParse({
        message: "ok",
        actionRequests: [
          {
            kind: "host_action",
            action: "fixture.echo",
            summary: "valid",
            payload: { a: [1, 2] },
          },
        ],
      }).success,
    ).toBe(true);
  });
});

describe("approval and steering harness flow", () => {
  function hostActionEnvelope(
    action = "fixture.write",
    payload: Record<string, unknown> = { text: "hello" },
    extra: Record<string, unknown> = {},
  ) {
    return {
      message: "Requesting host action.",
      actionRequests: [{ kind: "host_action", action, summary: "Host action", payload }],
      ...extra,
    };
  }

  it("pauses for approval, executes once on approve, and replays identical decisions idempotently", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-p1-state-");
    const store = makeStore(stateDir);
    const adapterCalls: unknown[] = [];
    const coordinator = new HostActionCoordinator({
      policy: { allowedActions: ["fixture.write"], approvalRequired: true },
      adapter: {
        execute(input) {
          adapterCalls.push(input);
          return { output: { done: true } };
        },
      },
      dryRun: false,
    });
    const runtime = new ScriptedRuntime([hostActionEnvelope()]);
    const harness = new SessionHarness({ store, runtime, hostActions: coordinator });

    const waiting = await harness.start({
      source: "local",
      repository: repo,
      text: "Write via host.",
    });
    expect(waiting.status).toBe("waiting_for_approval");
    expect(waiting.pendingApproval).toMatchObject({
      id: "apr_1_0",
      actionId: "act_1_0",
      action: "fixture.write",
      summary: "Host action",
      payload: { text: "hello" },
    });
    expect(waiting.pendingQuestion).toBeUndefined();
    expect(waiting.actionRequests).toEqual([
      expect.objectContaining({
        id: "act_1_0",
        kind: "host_action",
        action: "fixture.write",
        payload: { text: "hello" },
      }),
    ]);
    expect(waiting.actionResults).toEqual([]);
    expect(waiting.actionLedger).toEqual([]);
    expect(adapterCalls).toEqual([]);

    await expectSessionError(harness.approve(waiting.id, "apr_9_9"), "APPROVAL_CONFLICT");
    expect(harness.status(waiting.id).pendingApproval?.id).toBe("apr_1_0");

    const approved = await harness.approve(waiting.id, "apr_1_0", { actor: "alice" });
    expect(approved.status).toBe("done");
    expect(approved.pendingApproval).toBeUndefined();
    expect(approved.actionResults).toEqual([
      expect.objectContaining({
        kind: "host_action",
        actionId: "act_1_0",
        action: "fixture.write",
        status: "executed",
        dryRun: false,
        approvalId: "apr_1_0",
        approvalDecision: "approved",
        decidedBy: "alice",
        output: { done: true },
      }),
    ]);
    expect(approved.actionResults[0]).toMatchObject({
      idempotencyKey: hostActionIdempotencyKey({
        sessionId: waiting.id,
        repository: repo,
        action: "fixture.write",
        payload: { text: "hello" },
      }),
    });
    expect(approved.actionLedger).toHaveLength(1);
    expect(approved.actionLedger[0]).toMatchObject({
      action: "fixture.write",
      status: "executed",
      output: { done: true },
    });
    expect(adapterCalls).toHaveLength(1);

    const replay = await harness.approve(waiting.id, "apr_1_0", { actor: "alice" });
    expect(replay).toEqual(approved);
    expect(adapterCalls).toHaveLength(1);
    await expectSessionError(
      harness.approve(waiting.id, "apr_1_0", { actor: "bob" }),
      "APPROVAL_CONFLICT",
    );
    await expectSessionError(
      harness.deny(waiting.id, "apr_1_0", { actor: "alice" }),
      "APPROVAL_CONFLICT",
    );
  });

  it("denies without adapter execution, replays idempotently, and defaults to dry-run", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-p1-state-");
    const store = makeStore(stateDir);
    const adapterCalls: unknown[] = [];
    const coordinator = new HostActionCoordinator({
      policy: { allowedActions: ["fixture.write"], approvalRequired: true },
      adapter: {
        execute(input) {
          adapterCalls.push(input);
          return { output: { done: true } };
        },
      },
      dryRun: true,
    });
    const runtime = new ScriptedRuntime([hostActionEnvelope(), hostActionEnvelope()]);
    const harness = new SessionHarness({ store, runtime, hostActions: coordinator });

    const deniedWaiting = await harness.start({
      source: "local",
      repository: repo,
      text: "Write via host.",
    });
    const denied = await harness.deny(deniedWaiting.id, "apr_1_0", { actor: "bob" });
    expect(denied.status).toBe("done");
    expect(denied.actionResults).toEqual([
      expect.objectContaining({
        kind: "host_action",
        status: "denied",
        dryRun: true,
        reason: "APPROVAL_DENIED",
        approvalDecision: "denied",
        decidedBy: "bob",
      }),
    ]);
    expect(denied.actionLedger).toEqual([]);
    expect(adapterCalls).toEqual([]);
    expect(await harness.deny(deniedWaiting.id, "apr_1_0", { actor: "bob" })).toEqual(denied);
    await expectSessionError(
      harness.approve(deniedWaiting.id, "apr_1_0", { actor: "bob" }),
      "APPROVAL_CONFLICT",
    );

    const dryRunWaiting = await harness.start({
      source: "local",
      repository: repo,
      text: "Write via host.",
    });
    const dryRunResult = await harness.approve(dryRunWaiting.id, "apr_1_0", { actor: "bob" });
    expect(dryRunResult.status).toBe("done");
    expect(dryRunResult.actionResults).toEqual([
      expect.objectContaining({
        kind: "host_action",
        status: "dry_run",
        dryRun: true,
        approvalDecision: "approved",
        decidedBy: "bob",
      }),
    ]);
    expect(dryRunResult.actionLedger[0]).toMatchObject({ status: "dry_run" });
    expect(adapterCalls).toEqual([]);
  });

  it("redacts adapter failures, records failed ledger entries and blocks the session", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-p1-state-");
    const store = makeStore(stateDir);
    const secret = "adapter-secret-token-123";
    let calls = 0;
    const coordinator = new HostActionCoordinator({
      policy: { allowedActions: ["fixture.write"], approvalRequired: true },
      adapter: {
        execute() {
          calls += 1;
          throw new Error(`raw ${secret}`);
        },
      },
      dryRun: false,
    });
    const harness = new SessionHarness({
      store,
      runtime: new ScriptedRuntime([hostActionEnvelope()]),
      hostActions: coordinator,
    });
    const waiting = await harness.start({
      source: "local",
      repository: repo,
      text: "Write via host.",
    });
    const failed = await harness.approve(waiting.id, "apr_1_0", { actor: "alice" });
    expect(failed.status).toBe("blocked");
    expect(failed.error).toEqual({ code: "ADAPTER_FAILED", message: "Host action failed" });
    expect(failed.actionResults).toEqual([
      expect.objectContaining({
        kind: "host_action",
        status: "failed",
        dryRun: false,
        reason: "ADAPTER_FAILED",
      }),
    ]);
    expect(failed.actionLedger).toEqual([
      expect.objectContaining({ status: "failed", reason: "ADAPTER_FAILED" }),
    ]);
    expect(calls).toBe(1);
    expect(JSON.stringify(failed)).not.toContain(secret);
    expect(await harness.approve(waiting.id, "apr_1_0", { actor: "alice" })).toEqual(failed);
    expect(calls).toBe(1);
  });

  it("refuses new host actions fail-closed when the idempotency ledger is full", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-p1-state-");
    const store = makeStore(stateDir);
    let calls = 0;
    const coordinator = new HostActionCoordinator({
      policy: { allowedActions: ["fixture.write"], approvalRequired: true },
      adapter: {
        execute() {
          calls += 1;
          return { output: { value: "should-not-run" } };
        },
      },
      dryRun: false,
    });
    const harness = new SessionHarness({
      store,
      runtime: new ScriptedRuntime([hostActionEnvelope()]),
      hostActions: coordinator,
    });
    const waiting = await harness.start({
      source: "local",
      repository: repo,
      text: "Write via host.",
    });
    const ledgerEntries = Array.from({ length: MAX_ACTION_LEDGER_ENTRIES }, (_, index) => ({
      idempotencyKey: String(index + 1).padStart(64, "0"),
      turn: 1,
      action: "fixture.write",
      status: "executed" as const,
      createdAt: waiting.createdAt,
    }));
    const full = store.update(waiting.id, (session) => ({
      ...session,
      actionLedger: ledgerEntries,
    }));
    expect(full.actionLedger).toHaveLength(MAX_ACTION_LEDGER_ENTRIES);
    const refused = await harness.approve(waiting.id, "apr_1_0", { actor: "alice" });
    expect(refused.status).toBe("blocked");
    expect(refused.error).toEqual({
      code: "ACTION_LEDGER_FULL",
      message: "Host action failed",
    });
    expect(refused.actionResults).toEqual([
      expect.objectContaining({
        kind: "host_action",
        status: "failed",
        reason: "ACTION_LEDGER_FULL",
      }),
    ]);
    expect(refused.actionLedger).toHaveLength(MAX_ACTION_LEDGER_ENTRIES);
    expect(calls).toBe(0);
    expect(await harness.approve(waiting.id, "apr_1_0", { actor: "alice" })).toEqual(refused);
    expect(calls).toBe(0);
  });

  it("blocks policy-denied actions without adapter calls and resumes blocked sessions on steer", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-p1-state-");
    const store = makeStore(stateDir);
    let calls = 0;
    const coordinator = new HostActionCoordinator({
      policy: { allowedActions: ["fixture.allowed"], approvalRequired: true },
      adapter: {
        execute() {
          calls += 1;
          return { output: { value: "no" } };
        },
      },
      dryRun: false,
    });
    const runtime = new ScriptedRuntime([
      hostActionEnvelope("fixture.forbidden"),
      { message: "Handled after steering." },
    ]);
    const harness = new SessionHarness({ store, runtime, hostActions: coordinator });
    const blocked = await harness.start({
      source: "local",
      repository: repo,
      text: "Try forbidden action.",
    });
    expect(blocked.status).toBe("blocked");
    expect(blocked.pendingApproval).toBeUndefined();
    expect(blocked.error).toEqual({
      code: "HOST_ACTION_DENIED",
      message: "Host action denied by policy",
    });
    expect(blocked.actionResults).toEqual([
      expect.objectContaining({
        kind: "host_action",
        status: "denied",
        reason: "ACTION_NOT_ALLOWED",
      }),
    ]);
    expect(calls).toBe(0);

    const resumed = await harness.steer(blocked.id, "Try the supported action instead.");
    expect(resumed.status).toBe("done");
    expect(resumed.turnCount).toBe(2);
    expect(resumed.error).toBeUndefined();
    expect(resumed.messages.map((message) => message.kind)).toEqual([
      "request",
      "message",
      "steer",
      "message",
    ]);
    expect(runtime.calls).toHaveLength(2);
    expect(runtime.calls[1]?.userMessage).toBe("Try the supported action instead.");
    expect(runtime.calls[1]?.pendingQuestion).toBeUndefined();
  });

  it("queues steering while waiting for approval and delivers it after the decision", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-p1-state-");
    const store = makeStore(stateDir);
    let adapterCalls = 0;
    const coordinator = new HostActionCoordinator({
      policy: { allowedActions: ["fixture.write"], approvalRequired: true },
      adapter: {
        execute() {
          adapterCalls += 1;
          return { output: { done: true } };
        },
      },
      dryRun: false,
    });
    const runtime = new ScriptedRuntime([
      hostActionEnvelope(),
      { message: "Handled after approval steering." },
    ]);
    const harness = new SessionHarness({ store, runtime, hostActions: coordinator });
    const waiting = await harness.start({
      source: "local",
      repository: repo,
      text: "Write via host.",
    });
    const queued = await harness.steer(waiting.id, "After approval, mention the result.");
    expect(queued.status).toBe("waiting_for_approval");
    expect(queued.steeringQueue).toHaveLength(1);
    const completed = await harness.approve(waiting.id, "apr_1_0", { actor: "alice" });
    expect(completed.status).toBe("done");
    expect(completed.turnCount).toBe(2);
    expect(completed.steeringQueue).toEqual([]);
    expect(adapterCalls).toBe(1);
    expect(completed.messages.map((message) => message.kind)).toEqual([
      "request",
      "message",
      "steer",
      "message",
    ]);
    expect(runtime.calls[1]?.userMessage).toBe("After approval, mention the result.");
  });

  it("does not let a concurrent denied approval overwrite an in-flight claim", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-p1-state-");
    const store = makeStore(stateDir);
    type AuthDecision = { allowed: boolean; approvalRequired: boolean; reason?: string };
    const aliceGate = deferred<AuthDecision>();
    const bobGate = deferred<AuthDecision>();
    let adapterCalls = 0;
    let markAdapterStarted: (() => void) | undefined;
    const adapterStarted = new Promise<void>((resolve) => {
      markAdapterStarted = resolve;
    });
    const adapterGate = deferred<HostActionAdapterResult>();
    const coordinator = new HostActionCoordinator({
      policy: {
        authorize: (context) => {
          if (context.actor === undefined) {
            return { allowed: true, approvalRequired: true };
          }
          return context.actor === "alice" ? aliceGate.promise : bobGate.promise;
        },
      },
      adapter: {
        execute() {
          adapterCalls += 1;
          markAdapterStarted?.();
          return adapterGate.promise;
        },
      },
      dryRun: false,
    });
    const harness = new SessionHarness({
      store,
      runtime: new ScriptedRuntime([hostActionEnvelope()]),
      hostActions: coordinator,
    });
    const waiting = await harness.start({
      source: "local",
      repository: repo,
      text: "Write via host.",
    });
    const aliceApprove = harness.approve(waiting.id, "apr_1_0", { actor: "alice" });
    const bobApprove = harness.approve(waiting.id, "apr_1_0", { actor: "bob" });
    aliceGate.resolve({ allowed: true, approvalRequired: true });
    await adapterStarted;
    expect(store.load(waiting.id).pendingApproval?.claim?.actor).toBe("alice");
    bobGate.resolve({ allowed: false, approvalRequired: false, reason: "BOB_DENIED" });
    await expectSessionError(bobApprove, "APPROVAL_CONFLICT");
    expect(store.load(waiting.id).pendingApproval?.claim?.actor).toBe("alice");
    expect(store.load(waiting.id).status).toBe("waiting_for_approval");
    adapterGate.resolve({ output: { ok: true } });
    const approved = await aliceApprove;
    expect(approved.status).toBe("done");
    expect(approved.actionResults[0]).toMatchObject({
      kind: "host_action",
      status: "executed",
      approvalDecision: "approved",
      decidedBy: "alice",
    });
    expect(approved.actionLedger).toEqual([
      expect.objectContaining({ status: "executed", output: { ok: true } }),
    ]);
    expect(adapterCalls).toBe(1);
  });

  it("recovers expired approval claims fail-closed and still allows stopping stale claims", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-p1-state-");
    const store = makeStore(stateDir);
    let nowMs = Date.parse("2026-12-19T12:00:00.000Z");
    const clock = () => new Date(nowMs);
    let adapterCalls = 0;
    const firstAdapterGate = deferred<HostActionAdapterResult>();
    let markFirstStarted: (() => void) | undefined;
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    const coordinator = new HostActionCoordinator({
      policy: { allowedActions: ["fixture.write"], approvalRequired: true },
      adapter: {
        execute() {
          adapterCalls += 1;
          markFirstStarted?.();
          return firstAdapterGate.promise;
        },
      },
      dryRun: false,
    });
    const harness = new SessionHarness({
      store,
      runtime: new ScriptedRuntime([hostActionEnvelope(), hostActionEnvelope()]),
      hostActions: coordinator,
      clock,
    });
    const waiting = await harness.start({
      source: "local",
      repository: repo,
      text: "Write via host.",
    });
    const approving = harness.approve(waiting.id, "apr_1_0", { actor: "alice" });
    await firstStarted;
    nowMs += HOST_ACTION_CLAIM_TIMEOUT_MS + 1_000;
    const recovered = await harness.deny(waiting.id, "apr_1_0", { actor: "bob" });
    expect(recovered.status).toBe("blocked");
    expect(recovered.error).toEqual({
      code: "APPROVAL_CLAIM_EXPIRED",
      message: "Approval action claim expired",
    });
    expect(recovered.pendingApproval).toBeUndefined();
    expect(recovered.actionResults).toEqual([
      expect.objectContaining({
        kind: "host_action",
        status: "failed",
        reason: "APPROVAL_CLAIM_EXPIRED",
        approvalDecision: "denied",
        decidedBy: "bob",
      }),
    ]);
    expect(recovered.actionLedger[0]).toMatchObject({
      status: "failed",
      reason: "APPROVAL_CLAIM_EXPIRED",
    });
    expect(await harness.deny(waiting.id, "apr_1_0", { actor: "bob" })).toEqual(recovered);
    firstAdapterGate.resolve({ output: { late: true } });
    const lateCompleted = await approving;
    expect(lateCompleted.status).toBe("blocked");
    expect(lateCompleted.error).toEqual({
      code: "APPROVAL_CLAIM_EXPIRED",
      message: "Approval action claim expired",
    });
    expect(lateCompleted.actionLedger[0]).toMatchObject({
      status: "executed",
      output: { late: true },
    });
    expect(lateCompleted.actionLedger[0]?.reason).toBeUndefined();
    expect(adapterCalls).toBe(1);

    const secondAdapterGate = deferred<HostActionAdapterResult>();
    let markSecondStarted: (() => void) | undefined;
    const secondStarted = new Promise<void>((resolve) => {
      markSecondStarted = resolve;
    });
    const secondCoordinator = new HostActionCoordinator({
      policy: { allowedActions: ["fixture.write"], approvalRequired: true },
      adapter: {
        execute() {
          adapterCalls += 1;
          markSecondStarted?.();
          return secondAdapterGate.promise;
        },
      },
      dryRun: false,
    });
    const secondHarness = new SessionHarness({
      store,
      runtime: new ScriptedRuntime([hostActionEnvelope()]),
      hostActions: secondCoordinator,
      clock,
    });
    const secondWaiting = await secondHarness.start({
      source: "local",
      repository: repo,
      text: "Write via host again.",
    });
    const secondApprove = secondHarness.approve(secondWaiting.id, "apr_1_0", {
      actor: "alice",
    });
    await secondStarted;
    nowMs += HOST_ACTION_CLAIM_TIMEOUT_MS + 1_000;
    const stopped = secondHarness.stop(secondWaiting.id);
    expect(stopped.status).toBe("stopped");
    expect(stopped.actionLedger[0]).toMatchObject({
      status: "failed",
      reason: "ACTION_IN_FLIGHT",
    });
    secondAdapterGate.resolve({ output: { late: true } });
    const finalStopped = await secondApprove;
    expect(finalStopped.status).toBe("stopped");
    expect(finalStopped.error).toBeUndefined();
    expect(finalStopped.actionLedger[0]).toMatchObject({
      status: "executed",
      output: { late: true },
    });
    expect(finalStopped.actionLedger[0]?.reason).toBeUndefined();
    expect(adapterCalls).toBe(2);
  });

  it("fails closed with TURN_LIMIT without stranding queued steering", async () => {
    const repo = fixtureRepo();
    const blockedStore = makeStore(tempDir("smith-p1-state-"));
    const blockedHarness = new SessionHarness({
      store: blockedStore,
      runtime: new ScriptedRuntime([hostActionEnvelope("fixture.forbidden")]),
      maxTurns: 1,
      hostActions: new HostActionCoordinator({
        policy: { allowedActions: ["fixture.allowed"], approvalRequired: true },
      }),
    });
    const blocked = await blockedHarness.start({
      source: "local",
      repository: repo,
      text: "Try forbidden action.",
    });
    expect(blocked.status).toBe("blocked");
    await expectSessionError(blockedHarness.steer(blocked.id, "Try again."), "TURN_LIMIT");
    const failedBlocked = blockedStore.load(blocked.id);
    expect(failedBlocked.status).toBe("failed");
    expect(failedBlocked.error).toEqual({
      code: "TURN_LIMIT",
      message: "Turn limit reached (1)",
    });
    expect(failedBlocked.steeringQueue).toEqual([]);

    const approvalStore = makeStore(tempDir("smith-p1-state-"));
    let adapterCalls = 0;
    const approvalHarness = new SessionHarness({
      store: approvalStore,
      runtime: new ScriptedRuntime([hostActionEnvelope()]),
      maxTurns: 1,
      hostActions: new HostActionCoordinator({
        policy: { allowedActions: ["fixture.write"], approvalRequired: true },
        adapter: {
          execute() {
            adapterCalls += 1;
            return { output: { done: true } };
          },
        },
        dryRun: false,
      }),
    });
    const waiting = await approvalHarness.start({
      source: "local",
      repository: repo,
      text: "Write via host.",
    });
    const queued = await approvalHarness.steer(waiting.id, "After approval.");
    expect(queued.steeringQueue).toHaveLength(1);
    await expectSessionError(
      approvalHarness.approve(waiting.id, "apr_1_0", { actor: "alice" }),
      "TURN_LIMIT",
    );
    const failedApproval = approvalStore.load(waiting.id);
    expect(failedApproval.status).toBe("failed");
    expect(failedApproval.error).toEqual({
      code: "TURN_LIMIT",
      message: "Turn limit reached (1)",
    });
    expect(failedApproval.steeringQueue).toEqual([]);
    expect(failedApproval.actionResults).toEqual([
      expect.objectContaining({ kind: "host_action", status: "executed" }),
    ]);
    expect(failedApproval.actionLedger).toHaveLength(1);
    expect(adapterCalls).toBe(1);
  });

  it("re-checks authorization at approval time and fails closed on inconsistent action records", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-p1-state-");
    const store = makeStore(stateDir);
    let allowed = true;
    let adapterCalls = 0;
    const coordinator = new HostActionCoordinator({
      policy: {
        authorize: () => ({ allowed, approvalRequired: true, reason: "REVOKED" }),
      },
      adapter: {
        execute() {
          adapterCalls += 1;
          return {};
        },
      },
      dryRun: false,
    });
    const runtime = new ScriptedRuntime([hostActionEnvelope(), hostActionEnvelope()]);
    const harness = new SessionHarness({ store, runtime, hostActions: coordinator });
    const waiting = await harness.start({
      source: "local",
      repository: repo,
      text: "Write via host.",
    });
    allowed = false;
    const denied = await harness.approve(waiting.id, "apr_1_0", { actor: "alice" });
    expect(denied.status).toBe("blocked");
    expect(denied.error).toEqual({
      code: "HOST_ACTION_DENIED",
      message: "Host action denied by policy",
    });
    expect(denied.actionResults).toEqual([
      expect.objectContaining({
        kind: "host_action",
        status: "denied",
        dryRun: true,
        reason: "REVOKED",
        approvalDecision: "approved",
        decidedBy: "alice",
      }),
    ]);
    expect(denied.actionLedger).toEqual([]);
    expect(adapterCalls).toBe(0);
    expect(await harness.approve(waiting.id, "apr_1_0", { actor: "alice" })).toEqual(denied);

    allowed = true;
    const mismatchWaiting = await harness.start({
      source: "local",
      repository: repo,
      text: "Write via host.",
    });
    store.update(mismatchWaiting.id, (session) => {
      if (session.pendingApproval === undefined) {
        throw new SessionError("INVALID_TRANSITION", "Missing pending approval");
      }
      return {
        ...session,
        pendingApproval: {
          ...session.pendingApproval,
          actionId: "act_1_9",
        },
      };
    });
    await expectSessionError(
      harness.approve(mismatchWaiting.id, "apr_1_0", { actor: "alice" }),
      "APPROVAL_CONFLICT",
    );
    expect(store.load(mismatchWaiting.id).status).toBe("waiting_for_approval");
    expect(adapterCalls).toBe(0);
  });

  it("executes at most once under concurrent approvals and rejects racing deny/stop", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-p1-state-");
    const store = makeStore(stateDir);
    const adapterCalls: unknown[] = [];
    let markStarted: (() => void) | undefined;
    const adapterStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const adapterGate = deferred<HostActionAdapterResult>();
    const coordinator = new HostActionCoordinator({
      policy: { allowedActions: ["fixture.write"], approvalRequired: true },
      adapter: {
        execute(input) {
          adapterCalls.push(input);
          markStarted?.();
          return adapterGate.promise;
        },
      },
      dryRun: false,
    });
    const harness = new SessionHarness({
      store,
      runtime: new ScriptedRuntime([hostActionEnvelope()]),
      hostActions: coordinator,
    });
    const waiting = await harness.start({
      source: "local",
      repository: repo,
      text: "Write via host.",
    });
    const firstApprove = harness.approve(waiting.id, "apr_1_0", { actor: "alice" });
    await adapterStarted;
    expect(store.load(waiting.id).pendingApproval?.claim).toEqual(
      expect.objectContaining({
        actor: "alice",
        claimedAt: expect.any(String),
        idempotencyKey: expect.stringMatching(/^[0-9a-f]{64}$/),
      }),
    );
    await expectSessionError(
      harness.approve(waiting.id, "apr_1_0", { actor: "alice" }),
      "APPROVAL_CONFLICT",
    );
    await expectSessionError(
      harness.deny(waiting.id, "apr_1_0", { actor: "bob" }),
      "APPROVAL_CONFLICT",
    );
    expectSessionErrorSync(() => harness.stop(waiting.id), "STATE_CONFLICT");
    expect(adapterCalls).toHaveLength(1);
    adapterGate.resolve({ output: { done: true } });
    const approved = await firstApprove;
    expect(approved.status).toBe("done");
    expect(approved.pendingApproval).toBeUndefined();
    expect(approved.actionResults).toHaveLength(1);
    expect(approved.actionLedger).toHaveLength(1);
    expect(adapterCalls).toHaveLength(1);
    expect(await harness.approve(waiting.id, "apr_1_0", { actor: "alice" })).toEqual(approved);
    expect(adapterCalls).toHaveLength(1);
  });

  it("fails closed when approve races deny or stop before claiming the approval", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-p1-state-");
    const store = makeStore(stateDir);
    type AuthResult = { allowed: boolean; approvalRequired: boolean };
    const gates = [deferred<AuthResult>(), deferred<AuthResult>()];
    let authCalls = 0;
    let adapterCalls = 0;
    const coordinator = new HostActionCoordinator({
      policy: {
        authorize: (context) => {
          if (context.actor === undefined) {
            return { allowed: true, approvalRequired: true };
          }
          const gate = gates[authCalls];
          authCalls += 1;
          if (gate === undefined) throw new Error("Unexpected auth call");
          return gate.promise;
        },
      },
      adapter: {
        execute() {
          adapterCalls += 1;
          return {};
        },
      },
      dryRun: false,
    });
    const harness = new SessionHarness({
      store,
      runtime: new ScriptedRuntime([hostActionEnvelope(), hostActionEnvelope()]),
      hostActions: coordinator,
    });
    const waiting = await harness.start({
      source: "local",
      repository: repo,
      text: "Write via host.",
    });
    const approvePromise = harness.approve(waiting.id, "apr_1_0", { actor: "alice" });
    expect(authCalls).toBe(1);
    const denied = await harness.deny(waiting.id, "apr_1_0", { actor: "bob" });
    expect(denied.status).toBe("done");
    gates[0]?.resolve({ allowed: true, approvalRequired: true });
    await expectSessionError(approvePromise, "APPROVAL_CONFLICT");
    expect(adapterCalls).toBe(0);
    expect(store.load(waiting.id).actionLedger).toEqual([]);

    const secondWaiting = await harness.start({
      source: "local",
      repository: repo,
      text: "Write via host again.",
    });
    const secondApprove = harness.approve(secondWaiting.id, "apr_1_0", { actor: "alice" });
    expect(authCalls).toBe(2);
    const stopped = harness.stop(secondWaiting.id);
    expect(stopped.status).toBe("stopped");
    gates[1]?.resolve({ allowed: true, approvalRequired: true });
    await expectSessionError(secondApprove, "APPROVAL_CONFLICT");
    expect(adapterCalls).toBe(0);
    expect(store.load(secondWaiting.id).status).toBe("stopped");
  });

  it("does not overwrite stopped sessions with late runtime failures or invalid output", async () => {
    const repo = fixtureRepo();
    for (const mode of ["error", "invalid"] as const) {
      const stateDir = tempDir("smith-p1-state-");
      const store = makeStore(stateDir);
      let markStarted: (() => void) | undefined;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      let release: ((value: unknown) => void) | undefined;
      let rejectRun: ((error: Error) => void) | undefined;
      const runtime: AgentRuntime = {
        runTurn: () =>
          new Promise((resolve, reject) => {
            markStarted?.();
            release = resolve;
            rejectRun = reject;
          }),
      };
      const harness = new SessionHarness({ store, runtime });
      const promise = harness.start({
        source: "local",
        repository: repo,
        text: "Stop while running.",
      });
      await started;
      const [active] = harness.list();
      if (active === undefined) throw new Error("Expected active session");
      const stopped = harness.stop(active.id);
      expect(stopped.status).toBe("stopped");
      if (mode === "error") {
        rejectRun?.(new Error("late secret failure"));
      } else {
        release?.({ message: "" });
      }
      const final = await promise;
      expect(final.status).toBe("stopped");
      expect(final.error).toBeUndefined();
      expect(JSON.stringify(final)).not.toContain("late secret failure");
    }
  });

  it("preserves stopped state when stop races an auto-approved adapter execution", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-p1-state-");
    const store = makeStore(stateDir);
    let markStarted: (() => void) | undefined;
    const adapterStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const adapterGate = deferred<HostActionAdapterResult>();
    let calls = 0;
    const coordinator = new HostActionCoordinator({
      policy: { allowedActions: ["fixture.write"], approvalRequired: false },
      adapter: {
        execute() {
          calls += 1;
          markStarted?.();
          return adapterGate.promise;
        },
      },
      dryRun: false,
    });
    const harness = new SessionHarness({
      store,
      runtime: new ScriptedRuntime([hostActionEnvelope()]),
      hostActions: coordinator,
    });
    const promise = harness.start({
      source: "local",
      repository: repo,
      text: "Run auto action.",
    });
    await adapterStarted;
    const [active] = harness.list();
    if (active === undefined) throw new Error("Expected active session");
    const stopped = harness.stop(active.id);
    expect(stopped.status).toBe("stopped");
    adapterGate.resolve({ output: { ok: true } });
    const final = await promise;
    expect(final.status).toBe("stopped");
    expect(final.error).toBeUndefined();
    expect(final.actionResults).toEqual([
      expect.objectContaining({ kind: "host_action", status: "executed", output: { ok: true } }),
    ]);
    expect(final.actionLedger).toHaveLength(1);
    expect(calls).toBe(1);
  });

  it("does not strand queued steering when a running host action is policy-denied", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-p1-state-");
    const store = makeStore(stateDir);
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let releaseFirst: ((value: unknown) => void) | undefined;
    let calls = 0;
    const runtime: AgentRuntime = {
      async runTurn() {
        calls += 1;
        if (calls === 1) {
          markStarted?.();
          return await new Promise((resolve) => {
            releaseFirst = resolve;
          });
        }
        return { message: "Handled after denial." };
      },
    };
    const harness = new SessionHarness({
      store,
      runtime,
      hostActions: new HostActionCoordinator({
        policy: { allowedActions: ["fixture.allowed"], approvalRequired: true },
        adapter: {
          execute() {
            return {};
          },
        },
        dryRun: false,
      }),
    });
    const promise = harness.start({
      source: "local",
      repository: repo,
      text: "Try forbidden host action.",
    });
    await started;
    const [active] = harness.list();
    if (active === undefined) throw new Error("Expected active session");
    await harness.steer(active.id, "Use an allowed approach.");
    releaseFirst?.(hostActionEnvelope("fixture.forbidden"));
    const final = await promise;
    expect(final.status).toBe("done");
    expect(final.turnCount).toBe(2);
    expect(final.steeringQueue).toEqual([]);
    expect(final.error).toBeUndefined();
    expect(final.actionResults).toEqual([
      expect.objectContaining({
        kind: "host_action",
        status: "denied",
        reason: "ACTION_NOT_ALLOWED",
      }),
    ]);
    expect(final.messages.map((message) => message.kind)).toEqual([
      "request",
      "message",
      "steer",
      "message",
    ]);
    expect(calls).toBe(2);
  });

  it("auto-approved host actions dry-run/replay through the ledger without duplicate adapter calls", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-p1-state-");
    const store = makeStore(stateDir);
    let calls = 0;
    const coordinator = new HostActionCoordinator({
      policy: { allowedActions: ["fixture.ping"], approvalRequired: false },
      adapter: {
        execute() {
          calls += 1;
          return { output: { pong: true } };
        },
      },
      dryRun: false,
    });
    const runtime = new ScriptedRuntime([
      {
        message: "Pinged; one follow-up?",
        question: { text: "Continue?" },
        actionRequests: [
          {
            kind: "host_action",
            action: "fixture.ping",
            summary: "Ping",
            payload: { sequence: 1 },
          },
        ],
      },
      {
        message: "Pinged again.",
        actionRequests: [
          {
            kind: "host_action",
            action: "fixture.ping",
            summary: "Ping",
            payload: { sequence: 1 },
          },
        ],
      },
    ]);
    const harness = new SessionHarness({ store, runtime, hostActions: coordinator });
    const waiting = await harness.start({
      source: "local",
      repository: repo,
      text: "Ping.",
    });
    expect(waiting.status).toBe("waiting_for_answer");
    expect(waiting.actionResults).toHaveLength(1);
    expect(waiting.actionResults[0]).toMatchObject({
      kind: "host_action",
      status: "executed",
      dryRun: false,
      output: { pong: true },
    });
    expect(waiting.actionLedger).toHaveLength(1);
    expect(calls).toBe(1);

    const done = await harness.respond(waiting.id, "yes");
    expect(done.status).toBe("done");
    expect(done.actionResults).toHaveLength(2);
    expect(done.actionResults[1]).toMatchObject({
      kind: "host_action",
      status: "executed",
      replayed: true,
      output: { pong: true },
    });
    expect(done.actionLedger).toHaveLength(1);
    expect(calls).toBe(1);
  });

  it("delivers concurrent steering at turn boundaries without losing updates", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-p1-state-");
    const store = makeStore(stateDir);
    let resolveFirst: ((value: unknown) => void) | undefined;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const calls: SessionTurnInput[] = [];
    const runtime: AgentRuntime = {
      async runTurn(input) {
        calls.push(structuredClone(input));
        if (calls.length === 1) {
          markStarted?.();
          return await new Promise((resolve) => {
            resolveFirst = resolve;
          });
        }
        return { message: "Steered response." };
      },
    };
    const harness = new SessionHarness({ store, runtime });
    const startPromise = harness.start({
      source: "local",
      repository: repo,
      text: "Start a long turn.",
    });
    await started;
    const [active] = harness.list();
    if (active === undefined) throw new Error("Expected an active session");
    expect(active.status).toBe("running");

    const queued = await harness.steer(active.id, "Change direction.");
    expect(queued.status).toBe("running");
    expect(queued.turnCount).toBe(1);
    expect(queued.steeringQueue).toHaveLength(1);
    await expectSessionError(harness.approve(active.id, "apr_1_0"), "APPROVAL_CONFLICT");
    await expectSessionError(harness.respond(active.id, "ignored"), "INVALID_TRANSITION");
    expect(harness.status(active.id).steeringQueue).toHaveLength(1);

    resolveFirst?.({ message: "First pass." });
    const final = await startPromise;
    expect(final.status).toBe("done");
    expect(final.turnCount).toBe(2);
    expect(final.steeringQueue).toEqual([]);
    expect(final.messages.map((message) => message.kind)).toEqual([
      "request",
      "message",
      "steer",
      "message",
    ]);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.userMessage).toBe("Change direction.");
    expect(calls[1]?.history.map((message) => message.text)).toEqual([
      "Start a long turn.",
      "First pass.",
    ]);
  });

  it("drains bounded steering batches across turn boundaries", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-p1-state-");
    const store = makeStore(stateDir);
    let resolveFirst: ((value: unknown) => void) | undefined;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const calls: SessionTurnInput[] = [];
    const runtime: AgentRuntime = {
      async runTurn(input) {
        calls.push(structuredClone(input));
        if (calls.length === 1) {
          markStarted?.();
          return await new Promise((resolve) => {
            resolveFirst = resolve;
          });
        }
        return { message: `Batch response ${calls.length}.` };
      },
    };
    const harness = new SessionHarness({ store, runtime });
    const startPromise = harness.start({
      source: "local",
      repository: repo,
      text: "Long turn with batches.",
    });
    await started;
    const [active] = harness.list();
    if (active === undefined) throw new Error("Expected active session");
    for (let index = 1; index <= 5; index += 1) {
      await harness.steer(active.id, `message ${index}`);
    }
    resolveFirst?.({ message: "First pass." });
    const final = await startPromise;
    expect(final.status).toBe("done");
    expect(final.turnCount).toBe(3);
    expect(final.steeringQueue).toEqual([]);
    expect(final.messages.map((message) => message.kind)).toEqual([
      "request",
      "message",
      "steer",
      "message",
      "steer",
      "message",
    ]);
    expect(calls).toHaveLength(3);
    expect(calls[1]?.userMessage).toBe("message 1\n\nmessage 2\n\nmessage 3\n\nmessage 4");
    expect(calls[2]?.userMessage).toBe("message 5");
  });

  it("rejects steering queue overflow and lets stop resolve a running session", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-p1-state-");
    const store = makeStore(stateDir);
    let resolveFirst: ((value: unknown) => void) | undefined;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const runtime: AgentRuntime = {
      async runTurn() {
        markStarted?.();
        return await new Promise((resolve) => {
          resolveFirst = resolve;
        });
      },
    };
    const harness = new SessionHarness({ store, runtime });
    const startPromise = harness.start({
      source: "local",
      repository: repo,
      text: "Long turn.",
    });
    await started;
    const [active] = harness.list();
    if (active === undefined) throw new Error("Expected active session");
    for (let index = 0; index < MAX_STEERING_QUEUE; index += 1) {
      await harness.steer(active.id, `steer ${index}`);
    }
    await expectSessionError(harness.steer(active.id, "overflow"), "STEERING_QUEUE_FULL");
    expect(harness.status(active.id).steeringQueue).toHaveLength(MAX_STEERING_QUEUE);
    const stopped = harness.stop(active.id);
    expect(stopped.status).toBe("stopped");
    resolveFirst?.({ message: "Late response." });
    const final = await startPromise;
    expect(final.status).toBe("stopped");
    expect(harness.status(active.id).status).toBe("stopped");
  });

  it("delivers steering to waiting questions and rejects malformed payload envelopes", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-p1-state-");
    const store = makeStore(stateDir);
    const runtime = new ScriptedRuntime([
      { message: "Need input.", question: { text: "Which path?" } },
      { message: "Used steering." },
    ]);
    const harness = new SessionHarness({ store, runtime });
    const waiting = await harness.start({
      source: "local",
      repository: repo,
      text: "Need clarification.",
    });
    expect(waiting.status).toBe("waiting_for_answer");
    const steered = await harness.steer(waiting.id, "Use src/main.ts.");
    expect(steered.status).toBe("done");
    expect(steered.messages.map((message) => message.kind)).toEqual([
      "request",
      "message",
      "steer",
      "message",
    ]);
    expect(runtime.calls[1]).toMatchObject({
      pendingQuestion: "Which path?",
      userMessage: "Use src/main.ts.",
    });

    const invalidStore = makeStore(tempDir("smith-p1-state-"));
    let adapterCalls = 0;
    const invalidHarness = new SessionHarness({
      store: invalidStore,
      runtime: new ScriptedRuntime([
        {
          message: "bad action",
          actionRequests: [
            {
              kind: "host_action",
              action: "fixture.echo",
              summary: "Bad payload",
              payload: { text: "x".repeat(9_000) },
            },
          ],
        },
      ]),
      hostActions: new HostActionCoordinator({
        policy: { allowedActions: ["fixture.echo"] },
        adapter: {
          execute() {
            adapterCalls += 1;
            return {};
          },
        },
        dryRun: false,
      }),
    });
    await expectSessionError(
      invalidHarness.start({ source: "local", repository: repo, text: "Bad payload." }),
      "INVALID_TURN",
    );
    expect(invalidHarness.list()[0]?.status).toBe("failed");
    expect(invalidHarness.list()[0]?.error?.code).toBe("INVALID_TURN");
    expect(adapterCalls).toBe(0);
    await expectSessionError(harness.steer(waiting.id, "   "), "INVALID_MESSAGE");
  });
});

describe("approval and steering CLI", () => {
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

  function scriptFile(turns: unknown[]): string {
    const file = path.join(tempDir("smith-p1-script-"), "turns.json");
    writeFileSync(file, JSON.stringify(turns));
    return file;
  }

  it("runs approve/deny/steer CLI commands through shared host action and steering state", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-p1-state-");
    let adapterCalls = 0;
    const coordinator = new HostActionCoordinator({
      policy: { allowedActions: ["fixture.echo"], approvalRequired: true },
      adapter: {
        execute() {
          adapterCalls += 1;
          return { output: { ok: true } };
        },
      },
      dryRun: false,
    });
    const context: CliContext = { hostActions: coordinator };
    const script = scriptFile([
      {
        message: "Need approval.",
        actionRequests: [
          { kind: "host_action", action: "fixture.echo", summary: "Echo", payload: { x: 1 } },
        ],
      },
    ]);
    const started = await invoke(
      [
        "run",
        "--repo",
        repo,
        "--request",
        "Echo via host.",
        "--script",
        script,
        "--state-dir",
        stateDir,
        "--json",
      ],
      context,
    );
    expect(started.code).toBe(0);
    const waiting = JSON.parse(started.stdout) as {
      id: string;
      status: string;
      pendingApproval?: { id: string };
    };
    expect(waiting.status).toBe("waiting_for_approval");
    expect(waiting.pendingApproval?.id).toBe("apr_1_0");
    const statusSummary = await invoke(["status", waiting.id, "--state-dir", stateDir]);
    expect(statusSummary.stdout).toContain("Approval: apr_1_0 fixture.echo - Echo");

    const approved = await invoke(
      [
        "approve",
        waiting.id,
        "--approval-id",
        "apr_1_0",
        "--actor",
        "alice",
        "--state-dir",
        stateDir,
        "--json",
      ],
      context,
    );
    expect(approved.code).toBe(0);
    const approvedSession = JSON.parse(approved.stdout) as {
      status: string;
      actionResults: Array<{ status: string }>;
    };
    expect(approvedSession.status).toBe("done");
    expect(approvedSession.actionResults[0]?.status).toBe("executed");
    expect(adapterCalls).toBe(1);
    const replay = await invoke(
      [
        "approve",
        waiting.id,
        "--approval-id",
        "apr_1_0",
        "--actor",
        "alice",
        "--state-dir",
        stateDir,
        "--json",
      ],
      context,
    );
    expect(replay.code).toBe(0);
    expect(adapterCalls).toBe(1);
    const replayDeny = await invoke(
      ["deny", waiting.id, "--approval-id", "apr_1_0", "--actor", "alice", "--state-dir", stateDir],
      context,
    );
    expect(replayDeny.code).toBe(1);
    expect(replayDeny.stderr).toContain("Approval decision conflicts");

    const denyStart = await invoke(
      [
        "run",
        "--repo",
        repo,
        "--request",
        "Echo via host.",
        "--script",
        script,
        "--state-dir",
        stateDir,
        "--json",
      ],
      context,
    );
    const denyWaiting = JSON.parse(denyStart.stdout) as { id: string };
    const denied = await invoke(
      [
        "deny",
        denyWaiting.id,
        "--approval-id",
        "apr_1_0",
        "--actor",
        "bob",
        "--state-dir",
        stateDir,
        "--json",
      ],
      context,
    );
    expect(denied.code).toBe(0);
    expect(JSON.parse(denied.stdout)).toMatchObject({
      status: "done",
      actionResults: [expect.objectContaining({ status: "denied", approvalDecision: "denied" })],
    });
    expect(adapterCalls).toBe(1);

    const steerScript = scriptFile([
      { message: "Need steering.", question: { text: "Which file?" } },
      { message: "Steered by CLI." },
    ]);
    const steerStart = await invoke(
      [
        "run",
        "--repo",
        repo,
        "--request",
        "Ask then steer.",
        "--script",
        steerScript,
        "--state-dir",
        stateDir,
        "--json",
      ],
      context,
    );
    const steerWaiting = JSON.parse(steerStart.stdout) as { id: string };
    const steered = await invoke(
      [
        "steer",
        steerWaiting.id,
        "--message",
        "Use src/main.ts.",
        "--script",
        steerScript,
        "--state-dir",
        stateDir,
        "--json",
      ],
      context,
    );
    expect(steered.code).toBe(0);
    expect(JSON.parse(steered.stdout)).toMatchObject({
      status: "done",
      turnCount: 2,
      messages: [
        { kind: "request" },
        { kind: "message" },
        { kind: "steer", text: "Use src/main.ts." },
        { kind: "message", text: "Steered by CLI." },
      ],
    });
    const help = await invoke(["--help"]);
    expect(help.stdout).toContain("approve <session-id>");
    expect(help.stdout).toContain("deny <session-id>");
    expect(help.stdout).toContain("steer <session-id>");
    const invalidActor = await invoke(
      [
        "approve",
        waiting.id,
        "--approval-id",
        "apr_1_0",
        "--actor",
        "bad actor!",
        "--state-dir",
        stateDir,
      ],
      context,
    );
    expect(invalidActor.code).toBe(1);
    expect(invalidActor.stderr).toContain("Invalid approval actor");
  });

  it("fails before mutating when a follow-up runtime is required but --live/--script was omitted", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-p1-state-");
    const questionScript = scriptFile([
      { message: "Need info.", question: { text: "Which file?" } },
      { message: "Resumed." },
    ]);
    const started = await invoke([
      "run",
      "--repo",
      repo,
      "--request",
      "Ask first.",
      "--script",
      questionScript,
      "--state-dir",
      stateDir,
      "--json",
    ]);
    const waiting = JSON.parse(started.stdout) as { id: string };
    const steerWithoutRuntime = await invoke([
      "steer",
      waiting.id,
      "--message",
      "Use src/main.ts.",
      "--state-dir",
      stateDir,
    ]);
    expect(steerWithoutRuntime.code).toBe(1);
    expect(steerWithoutRuntime.stderr).toContain(
      "Specify --live or --script to resume steering for this session",
    );
    const stillWaiting = await invoke(["status", waiting.id, "--state-dir", stateDir, "--json"]);
    expect(JSON.parse(stillWaiting.stdout)).toMatchObject({
      status: "waiting_for_answer",
      pendingQuestion: { text: "Which file?" },
      steeringQueue: [],
    });

    let adapterCalls = 0;
    const coordinator = new HostActionCoordinator({
      policy: { allowedActions: ["fixture.echo"], approvalRequired: true },
      adapter: {
        execute() {
          adapterCalls += 1;
          return { output: { ok: true } };
        },
      },
      dryRun: false,
    });
    const context: CliContext = { hostActions: coordinator };
    const approvalScript = scriptFile([
      {
        message: "Need approval.",
        actionRequests: [
          { kind: "host_action", action: "fixture.echo", summary: "Echo", payload: { x: 1 } },
        ],
      },
      { message: "Follow-up after approval." },
    ]);
    const approvalStart = await invoke(
      [
        "run",
        "--repo",
        repo,
        "--request",
        "Echo via host.",
        "--script",
        approvalScript,
        "--state-dir",
        stateDir,
        "--json",
      ],
      context,
    );
    const approvalWaiting = JSON.parse(approvalStart.stdout) as { id: string };
    const queued = await invoke(
      [
        "steer",
        approvalWaiting.id,
        "--message",
        "After approval note.",
        "--state-dir",
        stateDir,
        "--json",
      ],
      context,
    );
    expect(queued.code).toBe(0);
    expect(JSON.parse(queued.stdout)).toMatchObject({
      status: "waiting_for_approval",
      steeringQueue: [{ text: "After approval note." }],
    });
    const approveWithoutRuntime = await invoke(
      [
        "approve",
        approvalWaiting.id,
        "--approval-id",
        "apr_1_0",
        "--actor",
        "alice",
        "--state-dir",
        stateDir,
      ],
      context,
    );
    expect(approveWithoutRuntime.code).toBe(1);
    expect(approveWithoutRuntime.stderr).toContain(
      "Specify --live or --script to continue queued steering",
    );
    expect(adapterCalls).toBe(0);
    const unchanged = await invoke([
      "status",
      approvalWaiting.id,
      "--state-dir",
      stateDir,
      "--json",
    ]);
    expect(JSON.parse(unchanged.stdout)).toMatchObject({
      status: "waiting_for_approval",
      pendingApproval: { id: "apr_1_0" },
      actionLedger: [],
    });

    const approved = await invoke(
      [
        "approve",
        approvalWaiting.id,
        "--approval-id",
        "apr_1_0",
        "--actor",
        "alice",
        "--script",
        approvalScript,
        "--state-dir",
        stateDir,
        "--json",
      ],
      context,
    );
    expect(approved.code).toBe(0);
    expect(JSON.parse(approved.stdout)).toMatchObject({
      status: "done",
      turnCount: 2,
      steeringQueue: [],
      actionResults: [expect.objectContaining({ kind: "host_action", status: "executed" })],
      messages: [
        { kind: "request" },
        { kind: "message" },
        { kind: "steer", text: "After approval note." },
        { kind: "message", text: "Follow-up after approval." },
      ],
    });
    expect(adapterCalls).toBe(1);
  });
});
