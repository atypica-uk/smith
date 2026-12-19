import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type AgentRuntime,
  createGitHubHostActions,
  GITHUB_ACTION_LIMITS,
  GitHubActionNameSchema,
  GitHubCommentActionPayloadSchema,
  GitHubCreateDraftPrActionPayloadSchema,
  GitHubCreateSplitIssuesActionPayloadSchema,
  GitHubError,
  GitHubFixtureActionAdapter,
  GitHubHttpActionAdapter,
  GitHubUpdateLabelsActionPayloadSchema,
  GitHubUpdatePrActionPayloadSchema,
  GitHubUpdateStatusActionPayloadSchema,
  isCodeChangingGitHubAction,
  MAX_GITHUB_ACTION_BODY_CHARS,
  MAX_GITHUB_ACTION_SPLIT_ITEMS,
  parseGitHubActionPayload,
  SessionHarness,
  SessionStore,
  type SessionTurnInput,
  type TurnCapabilities,
  validateEnvironmentConfig,
  type WorkspaceState,
} from "../src/index.js";

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(directory);
  return directory;
}

function fixtureRepo(): string {
  const repo = tempDir("smith-actions-repo-");
  mkdirSync(path.join(repo, "src"), { recursive: true });
  writeFileSync(path.join(repo, "README.md"), "# Fixture\n");
  writeFileSync(path.join(repo, "src/app.ts"), "export const value = 1;\n");
  return repo;
}

function envConfig(mode: "pass" | "fail" | "none"): ReturnType<typeof validateEnvironmentConfig> {
  const commands: Record<string, Array<{ command: string; args: string[] }>> = {
    setup: [{ command: process.execPath, args: ["-e", ""] }],
  };
  if (mode === "pass") {
    commands.check = [{ command: process.execPath, args: ["-e", "process.exit(0)"] }];
  } else if (mode === "fail") {
    commands.check = [{ command: process.execPath, args: ["-e", "process.exit(1)"] }];
  }
  return validateEnvironmentConfig({ version: 1, commands });
}

function hostActionEnvelope(action: string, payload: Record<string, unknown>) {
  return {
    message: "Requesting a GitHub host action.",
    actionRequests: [
      {
        kind: "host_action",
        action,
        summary: "GitHub host action",
        payload,
      },
    ],
  };
}

const defaultCommentPayload = {
  repository: "atypica/smith",
  number: 12,
  body: "Thanks, I will investigate.",
};

function makeHarness(options: {
  runtime: AgentRuntime;
  repo?: string;
  environment?: ReturnType<typeof validateEnvironmentConfig>;
  allowWrite?: boolean;
}) {
  const stateDir = tempDir("smith-actions-state-");
  const store = new SessionStore({ stateDir });
  const workspaceParentDir = tempDir("smith-actions-parent-");
  const harness = new SessionHarness({
    store,
    runtime: options.runtime,
    ...(options.environment === undefined
      ? {}
      : { environment: { config: options.environment, workspaceParentDir } }),
    ...(options.allowWrite === true ? { capabilities: { policy: { allowWrite: true } } } : {}),
  });
  return { stateDir, store, harness, repo: options.repo ?? fixtureRepo() };
}

class WriteThenActionRuntime implements AgentRuntime {
  private readonly writes: Array<{ path: string; content: string }>;
  private readonly envelope: unknown;

  constructor(
    writes: Array<{ path: string; content: string }>,
    transform?: (envelope: Record<string, unknown>) => Record<string, unknown>,
  ) {
    this.writes = writes;
    const base = hostActionEnvelope("github.create_draft_pr", {
      repository: "atypica/smith",
      baseBranch: "main",
      headBranch: "feature/fix",
      title: "Fix startup warning",
      body: "Fixes the issue.",
      commitMessage: "fix: address warning",
    });
    this.envelope = transform === undefined ? base : transform(base);
  }

  async runTurn(input: SessionTurnInput, capabilities?: TurnCapabilities): Promise<unknown> {
    if (capabilities === undefined) throw new Error("capabilities missing");
    for (const file of this.writes) {
      await capabilities.executeTool("write", file);
    }
    void input;
    return this.envelope;
  }
}

function actionInput(
  action: string,
  payload: Record<string, unknown>,
  extra: Partial<{
    workspaceRoot: string;
    workspace: WorkspaceState;
    gate: Record<string, unknown>;
    actor: string;
  }> = {},
) {
  return {
    sessionId: "ses_00000000-0000-0000-0000-000000000000",
    action,
    payload,
    summary: "GitHub host action",
    idempotencyKey: "a".repeat(64),
    localRepository: "/fixture/repo",
    ...extra,
  } as never;
}

function workspaceState(overrides: Partial<WorkspaceState> = {}): WorkspaceState {
  return {
    baselineHead: "a".repeat(40),
    dirty: true,
    status: "M  src/app.ts\n",
    changedFiles: ["src/app.ts"],
    diff: "diff --git a/src/app.ts b/src/app.ts\n+export const value = 2;\n",
    truncated: false,
    ...overrides,
  };
}

function gateFor(workspace: WorkspaceState) {
  return {
    gate: "passed",
    checks: [{ name: "check", exitCode: 0, timedOut: false }],
    changedFileCount: workspace.changedFiles.length,
    workspaceDirty: workspace.dirty,
    diffSha256: createHash("sha256").update(workspace.diff, "utf8").digest("hex"),
    workspaceTruncated: workspace.truncated,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const directory = tempDirs.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

describe("GitHub host action payload schemas", () => {
  it("validates each action kind and classifies code-changing writes", () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["github.comment", defaultCommentPayload],
      [
        "github.create_draft_pr",
        {
          repository: "atypica/smith",
          baseBranch: "main",
          headBranch: "feature/fix",
          title: "Fix",
          commitMessage: "fix: update",
        },
      ],
      [
        "github.update_pr",
        {
          repository: "atypica/smith",
          number: 7,
          title: "Better title",
        },
      ],
      [
        "github.update_pr",
        {
          repository: "atypica/smith",
          number: 7,
          pushChanges: true,
          commitMessage: "fix: push",
        },
      ],
      [
        "github.create_split_issues",
        {
          repository: "atypica/smith",
          items: [{ title: "Part one", body: "Details", labels: ["task"] }],
        },
      ],
      [
        "github.update_labels",
        {
          repository: "atypica/smith",
          number: 12,
          add: ["bug"],
          remove: ["triage"],
        },
      ],
      ["github.update_status", { repository: "atypica/smith", number: 12, state: "closed" }],
    ];
    for (const [action, payload] of cases) {
      const parsed = parseGitHubActionPayload(action, payload);
      expect(parsed.repository).toBe("atypica/smith");
    }
    expect(
      isCodeChangingGitHubAction(
        "github.create_draft_pr",
        parseGitHubActionPayload("github.create_draft_pr", cases[1]?.[1]),
      ),
    ).toBe(true);
    expect(
      isCodeChangingGitHubAction(
        "github.update_pr",
        parseGitHubActionPayload("github.update_pr", cases[3]?.[1]),
      ),
    ).toBe(true);
    expect(
      isCodeChangingGitHubAction(
        "github.update_pr",
        parseGitHubActionPayload("github.update_pr", cases[2]?.[1]),
      ),
    ).toBe(false);
    expect(
      isCodeChangingGitHubAction(
        "github.comment",
        parseGitHubActionPayload("github.comment", defaultCommentPayload),
      ),
    ).toBe(false);
    expect(GitHubActionNameSchema.safeParse("github.merge").success).toBe(false);
    expect(GITHUB_ACTION_LIMITS.maxSplitItems).toBe(MAX_GITHUB_ACTION_SPLIT_ITEMS);
  });

  it("rejects malformed, unknown, inconsistent and oversized payloads", () => {
    expect(() =>
      parseGitHubActionPayload("github.merge", { repository: "atypica/smith" }),
    ).toThrowError(GitHubError);
    expect(() => parseGitHubActionPayload("github.comment", undefined)).toThrowError(GitHubError);
    expect(() =>
      parseGitHubActionPayload("github.comment", { ...defaultCommentPayload, extra: true }),
    ).toThrowError(GitHubError);
    expect(() =>
      parseGitHubActionPayload("github.comment", {
        ...defaultCommentPayload,
        body: "x".repeat(MAX_GITHUB_ACTION_BODY_CHARS + 1),
      }),
    ).toThrowError(GitHubError);
    expect(() =>
      parseGitHubActionPayload("github.comment", {
        repository: "atypica/smith",
        number: 12,
        body: "   ",
      }),
    ).toThrowError(GitHubError);
    expect(() =>
      parseGitHubActionPayload("github.comment", {
        repository: "not-a-repo",
        number: 12,
        body: "hello",
      }),
    ).toThrowError(GitHubError);
    expect(
      GitHubCreateDraftPrActionPayloadSchema.safeParse({
        repository: "atypica/smith",
        baseBranch: "main",
        headBranch: "main",
        title: "Same branch",
        commitMessage: "bad",
      }).success,
    ).toBe(false);
    expect(
      GitHubUpdatePrActionPayloadSchema.safeParse({
        repository: "atypica/smith",
        number: 7,
      }).success,
    ).toBe(false);
    expect(
      GitHubUpdatePrActionPayloadSchema.safeParse({
        repository: "atypica/smith",
        number: 7,
        pushChanges: true,
      }).success,
    ).toBe(false);
    expect(
      GitHubUpdatePrActionPayloadSchema.safeParse({
        repository: "atypica/smith",
        number: 7,
        title: "title",
        commitMessage: "unexpected",
      }).success,
    ).toBe(false);
    expect(
      GitHubUpdateLabelsActionPayloadSchema.safeParse({
        repository: "atypica/smith",
        number: 12,
        add: ["bug"],
        remove: ["BUG"],
      }).success,
    ).toBe(false);
    expect(
      GitHubUpdateLabelsActionPayloadSchema.safeParse({
        repository: "atypica/smith",
        number: 12,
      }).success,
    ).toBe(false);
    expect(
      GitHubUpdateLabelsActionPayloadSchema.safeParse({
        repository: "atypica/smith",
        number: 12,
        add: Array.from({ length: 11 }, (_, index) => `label-${index}`),
      }).success,
    ).toBe(false);
    expect(
      GitHubCreateSplitIssuesActionPayloadSchema.safeParse({
        repository: "atypica/smith",
        items: Array.from({ length: 17 }, (_, index) => ({
          title: `Item ${index}`,
          body: "details",
        })),
      }).success,
    ).toBe(false);
    expect(
      GitHubUpdateStatusActionPayloadSchema.safeParse({
        repository: "atypica/smith",
        number: 12,
        state: "merged",
      }).success,
    ).toBe(false);
    expect(
      GitHubCommentActionPayloadSchema.safeParse({
        ...defaultCommentPayload,
        body: "x".repeat(9_000),
      }).success,
    ).toBe(false);
  });
});

describe("GitHub host action coordinator, approvals and gates", () => {
  it("requires approval, executes once with the allowed actor and replays idempotently", async () => {
    const repo = fixtureRepo();
    const runtime = new ScriptedRuntimeDouble([
      hostActionEnvelope("github.comment", defaultCommentPayload),
    ]);
    const { harness } = makeHarness({ runtime, repo });
    const adapter = new GitHubFixtureActionAdapter();
    const coordinator = createGitHubHostActions({
      adapter,
      allowedRepositories: ["atypica/smith"],
      allowedActors: ["alice"],
      dryRun: false,
    });
    const actionHarness = new SessionHarness({
      store: new SessionStore({ stateDir: tempDir("smith-actions-state-") }),
      runtime,
      hostActions: coordinator,
    });
    void harness;
    const waiting = await actionHarness.start({
      source: "local",
      repository: repo,
      text: "Comment on the issue.",
    });
    expect(waiting.status).toBe("waiting_for_approval");
    expect(waiting.pendingApproval).toMatchObject({
      action: "github.comment",
      summary: "GitHub host action",
    });
    expect(adapter.calls).toEqual([]);

    const denied = await actionHarness.approve(waiting.id, waiting.pendingApproval?.id ?? "", {
      actor: "bob",
    });
    expect(denied.status).toBe("blocked");
    expect(denied.error?.code).toBe("HOST_ACTION_DENIED");
    expect(denied.actionResults[0]).toMatchObject({
      kind: "host_action",
      status: "denied",
      reason: "ACTOR_NOT_ALLOWED",
      dryRun: true,
    });
    expect(adapter.calls).toEqual([]);

    const second = new ScriptedRuntimeDouble([
      hostActionEnvelope("github.comment", defaultCommentPayload),
    ]);
    const secondHarness = new SessionHarness({
      store: new SessionStore({ stateDir: tempDir("smith-actions-state-") }),
      runtime: second,
      hostActions: coordinator,
    });
    const approvedWaiting = await secondHarness.start({
      source: "local",
      repository: repo,
      text: "Comment on the issue.",
    });
    const approved = await secondHarness.approve(
      approvedWaiting.id,
      approvedWaiting.pendingApproval?.id ?? "",
      { actor: "alice" },
    );
    expect(approved.status).toBe("done");
    expect(approved.actionResults[0]).toMatchObject({
      kind: "host_action",
      status: "executed",
      dryRun: false,
      output: {
        kind: "github_comment",
        repository: "atypica/smith",
        number: 12,
      },
    });
    expect(approved.actionLedger).toHaveLength(1);
    expect(adapter.calls).toHaveLength(1);
    expect(adapter.calls[0]).toMatchObject({
      action: "github.comment",
      actor: "alice",
      payload: defaultCommentPayload,
    });
    expect(adapter.calls[0]?.gate).toBeUndefined();
    const replay = await secondHarness.approve(
      approvedWaiting.id,
      approvedWaiting.pendingApproval?.id ?? "",
      { actor: "alice" },
    );
    expect(replay).toEqual(approved);
    expect(adapter.calls).toHaveLength(1);
  });

  it("defaults to dry-run so approved actions never call the write adapter", async () => {
    const repo = fixtureRepo();
    const runtime = new ScriptedRuntimeDouble([
      hostActionEnvelope("github.comment", defaultCommentPayload),
    ]);
    const adapter = new GitHubFixtureActionAdapter();
    const harness = new SessionHarness({
      store: new SessionStore({ stateDir: tempDir("smith-actions-state-") }),
      runtime,
      hostActions: createGitHubHostActions({
        adapter,
        allowedRepositories: ["atypica/smith"],
        allowedActors: ["alice"],
      }),
    });
    const waiting = await harness.start({
      source: "local",
      repository: repo,
      text: "Comment in dry-run.",
    });
    const result = await harness.approve(waiting.id, waiting.pendingApproval?.id ?? "", {
      actor: "alice",
    });
    expect(result.status).toBe("done");
    expect(result.actionResults[0]).toMatchObject({
      kind: "host_action",
      status: "dry_run",
      dryRun: true,
    });
    expect(result.actionLedger[0]).toMatchObject({ status: "dry_run" });
    expect(adapter.calls).toEqual([]);
  });

  it("denies disallowed repositories, actions and authorization hook decisions before writes", async () => {
    const repo = fixtureRepo();
    const adapter = new GitHubFixtureActionAdapter();
    const outOfRepo = new ScriptedRuntimeDouble([
      hostActionEnvelope("github.comment", {
        ...defaultCommentPayload,
        repository: "other/repo",
      }),
    ]);
    const h1 = new SessionHarness({
      store: new SessionStore({ stateDir: tempDir("smith-actions-state-") }),
      runtime: outOfRepo,
      hostActions: createGitHubHostActions({
        adapter,
        allowedRepositories: ["atypica/smith"],
        allowedActors: ["alice"],
        dryRun: false,
      }),
    });
    const blocked = await h1.start({
      source: "local",
      repository: repo,
      text: "Try out-of-policy repo.",
    });
    expect(blocked.status).toBe("blocked");
    expect(blocked.pendingApproval).toBeUndefined();
    expect(blocked.actionResults[0]).toMatchObject({
      status: "denied",
      reason: "REPOSITORY_NOT_ALLOWED",
    });

    const wrongAction = new ScriptedRuntimeDouble([
      hostActionEnvelope("github.comment", defaultCommentPayload),
    ]);
    const h2 = new SessionHarness({
      store: new SessionStore({ stateDir: tempDir("smith-actions-state-") }),
      runtime: wrongAction,
      hostActions: createGitHubHostActions({
        adapter,
        allowedRepositories: ["atypica/smith"],
        allowedActors: ["alice"],
        allowedActions: ["github.update_status"],
        dryRun: false,
      }),
    });
    const blockedAction = await h2.start({
      source: "local",
      repository: repo,
      text: "Try disallowed action.",
    });
    expect(blockedAction.actionResults[0]).toMatchObject({ reason: "ACTION_NOT_ALLOWED" });

    const observedActors: Array<string | undefined> = [];
    const custom = new ScriptedRuntimeDouble([
      hostActionEnvelope("github.comment", defaultCommentPayload),
    ]);
    const h3 = new SessionHarness({
      store: new SessionStore({ stateDir: tempDir("smith-actions-state-") }),
      runtime: custom,
      hostActions: createGitHubHostActions({
        adapter,
        allowedRepositories: ["atypica/smith"],
        authorize: (context) => {
          observedActors.push(context.actor);
          return context.actor === undefined || context.actor === "owner";
        },
        dryRun: false,
      }),
    });
    const waiting = await h3.start({
      source: "local",
      repository: repo,
      text: "Custom auth.",
    });
    expect(waiting.status).toBe("waiting_for_approval");
    const denied = await h3.approve(waiting.id, waiting.pendingApproval?.id ?? "", {
      actor: "alice",
    });
    expect(denied.actionResults[0]).toMatchObject({
      status: "denied",
      reason: "AUTHORIZATION_DENIED",
    });
    expect(observedActors).toEqual([undefined, "alice"]);
    expect(adapter.calls).toEqual([]);

    const invalidPayload = new ScriptedRuntimeDouble([
      hostActionEnvelope("github.comment", { repository: "atypica/smith", number: 12 }),
    ]);
    const h4 = new SessionHarness({
      store: new SessionStore({ stateDir: tempDir("smith-actions-state-") }),
      runtime: invalidPayload,
      hostActions: createGitHubHostActions({
        adapter,
        allowedRepositories: ["atypica/smith"],
        allowedActors: ["alice"],
      }),
    });
    const invalid = await h4.start({
      source: "local",
      repository: repo,
      text: "Invalid payload.",
    });
    expect(invalid.actionResults[0]).toMatchObject({
      status: "denied",
      reason: "INVALID_GITHUB_PAYLOAD",
    });
    expect(adapter.calls).toEqual([]);
  });

  it("runs configured checks and captures evidence for code-changing actions", async () => {
    const repo = fixtureRepo();
    const environment = envConfig("pass");
    const runtime = new WriteThenActionRuntime([
      { path: "src/app.ts", content: "export const value = 2;\n" },
    ]);
    const adapter = new GitHubFixtureActionAdapter();
    const harness = new SessionHarness({
      store: new SessionStore({ stateDir: tempDir("smith-actions-state-") }),
      runtime,
      environment: {
        config: environment,
        workspaceParentDir: tempDir("smith-actions-parent-"),
      },
      capabilities: { policy: { allowWrite: true } },
      hostActions: createGitHubHostActions({
        adapter,
        allowedRepositories: ["atypica/smith"],
        allowedActors: ["alice"],
        dryRun: false,
      }),
    });
    const waiting = await harness.start({
      source: "local",
      repository: repo,
      text: "Create a draft PR.",
    });
    expect(waiting.status).toBe("waiting_for_approval");
    expect(adapter.calls).toEqual([]);
    const approved = await harness.approve(waiting.id, waiting.pendingApproval?.id ?? "", {
      actor: "alice",
    });
    expect(approved.status).toBe("done");
    expect(adapter.calls).toHaveLength(1);
    const input = adapter.calls[0];
    expect(input?.workspace?.changedFiles).toEqual(["src/app.ts"]);
    expect(input?.gate).toMatchObject({
      gate: "passed",
      changedFileCount: 1,
      workspaceDirty: true,
      workspaceTruncated: false,
    });
    expect(input?.gate?.checks).toEqual([
      expect.objectContaining({ name: "check", exitCode: 0, timedOut: false }),
    ]);
    expect(input?.gate?.diffSha256).toMatch(/^[0-9a-f]{64}$/);
    const result = approved.actionResults[0];
    expect(result).toMatchObject({
      kind: "host_action",
      status: "executed",
      output: {
        kind: "github_draft_pr",
        draft: true,
        gate: {
          gate: "passed",
          changedFileCount: 1,
          workspaceDirty: true,
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain("export const value = 2");
  });

  it("blocks code-changing actions without checks, failing checks or missing environment before adapter calls", async () => {
    const repo = fixtureRepo();
    const cases: Array<{
      label: string;
      environment: ReturnType<typeof validateEnvironmentConfig> | undefined;
      reason: string;
      withEnvironmentConfig: boolean;
    }> = [
      {
        label: "missing environment",
        environment: undefined,
        reason: "CODE_GATE_NO_ENVIRONMENT",
        withEnvironmentConfig: false,
      },
      {
        label: "missing checks",
        environment: envConfig("none"),
        reason: "CODE_GATE_NO_CHECKS",
        withEnvironmentConfig: true,
      },
      {
        label: "failing checks",
        environment: envConfig("fail"),
        reason: "CODE_GATE_CHECKS_FAILED",
        withEnvironmentConfig: true,
      },
    ];
    for (const testCase of cases) {
      const adapter = new GitHubFixtureActionAdapter();
      const runtime =
        testCase.environment === undefined
          ? new ScriptedRuntimeDouble([
              hostActionEnvelope("github.create_draft_pr", {
                repository: "atypica/smith",
                baseBranch: "main",
                headBranch: "feature/fix",
                title: "Fix startup warning",
                commitMessage: "fix: address warning",
              }),
            ])
          : new WriteThenActionRuntime([
              { path: "src/app.ts", content: "export const value = 2;\n" },
            ]);
      const harness = new SessionHarness({
        store: new SessionStore({ stateDir: tempDir("smith-actions-state-") }),
        runtime,
        ...(testCase.environment === undefined
          ? {}
          : {
              environment: {
                config: testCase.environment,
                workspaceParentDir: tempDir("smith-actions-parent-"),
              },
            }),
        ...(testCase.withEnvironmentConfig
          ? { capabilities: { policy: { allowWrite: true } } }
          : {}),
        hostActions: createGitHubHostActions({
          adapter,
          allowedRepositories: ["atypica/smith"],
          allowedActors: ["alice"],
          ...(testCase.environment === undefined ? {} : { environment: testCase.environment }),
          dryRun: false,
        }),
      });
      const waiting = await harness.start({
        source: "local",
        repository: repo,
        text: `Create a draft PR (${testCase.label}).`,
      });
      const approved = await harness.approve(waiting.id, waiting.pendingApproval?.id ?? "", {
        actor: "alice",
      });
      expect(approved.status).toBe("blocked");
      expect(approved.error?.code).toBe(testCase.reason);
      expect(approved.actionResults[0]).toMatchObject({
        kind: "host_action",
        status: "failed",
        dryRun: true,
        reason: testCase.reason,
        output: { gate: { gate: "blocked", reason: testCase.reason } },
      });
      expect(approved.actionLedger[0]).toMatchObject({
        status: "failed",
        reason: testCase.reason,
      });
      expect(adapter.calls).toEqual([]);
    }
  });

  it("blocks protected paths and secret diffs before adapter calls and redacts the secret", async () => {
    const repo = fixtureRepo();
    const environment = envConfig("pass");
    const protectedRuntime = new WriteThenActionRuntime(
      [{ path: ".github/workflows/ci.yml", content: "name: ci\n" }],
      () =>
        hostActionEnvelope("github.create_draft_pr", {
          repository: "atypica/smith",
          baseBranch: "main",
          headBranch: "feature/ci",
          title: "Update workflow",
          commitMessage: "ci: update",
        }),
    );
    const protectedAdapter = new GitHubFixtureActionAdapter();
    const protectedHarness = new SessionHarness({
      store: new SessionStore({ stateDir: tempDir("smith-actions-state-") }),
      runtime: protectedRuntime,
      environment: {
        config: environment,
        workspaceParentDir: tempDir("smith-actions-parent-"),
      },
      capabilities: { policy: { allowWrite: true } },
      hostActions: createGitHubHostActions({
        adapter: protectedAdapter,
        allowedRepositories: ["atypica/smith"],
        allowedActors: ["alice"],
        environment,
        dryRun: false,
      }),
    });
    const protectedWaiting = await protectedHarness.start({
      source: "local",
      repository: repo,
      text: "Touch a protected workflow.",
    });
    const protectedResult = await protectedHarness.approve(
      protectedWaiting.id,
      protectedWaiting.pendingApproval?.id ?? "",
      { actor: "alice" },
    );
    expect(protectedResult.error?.code).toBe("PROTECTED_PATH_BLOCKED");
    expect(protectedResult.actionResults[0]).toMatchObject({
      status: "failed",
      reason: "PROTECTED_PATH_BLOCKED",
    });
    expect(protectedAdapter.calls).toEqual([]);

    const secret = "ghp_abcdefghijklmnopqrstuvwxyz123456";
    const secretRuntime = new WriteThenActionRuntime([
      { path: "src/config.ts", content: `export const token = "${secret}";\n` },
    ]);
    const secretAdapter = new GitHubFixtureActionAdapter();
    const secretHarness = new SessionHarness({
      store: new SessionStore({ stateDir: tempDir("smith-actions-state-") }),
      runtime: secretRuntime,
      environment: {
        config: environment,
        workspaceParentDir: tempDir("smith-actions-parent-"),
      },
      capabilities: { policy: { allowWrite: true } },
      hostActions: createGitHubHostActions({
        adapter: secretAdapter,
        allowedRepositories: ["atypica/smith"],
        allowedActors: ["alice"],
        environment,
        dryRun: false,
      }),
    });
    const secretWaiting = await secretHarness.start({
      source: "local",
      repository: repo,
      text: "Commit a secret by mistake.",
    });
    const secretResult = await secretHarness.approve(
      secretWaiting.id,
      secretWaiting.pendingApproval?.id ?? "",
      { actor: "alice" },
    );
    expect(secretResult.error?.code).toBe("SECRET_SCAN_BLOCKED");
    expect(secretResult.actionResults[0]).toMatchObject({
      status: "failed",
      reason: "SECRET_SCAN_BLOCKED",
    });
    expect(secretAdapter.calls).toEqual([]);
    expect(JSON.stringify(secretResult)).not.toContain(secret);

    const callbackEnvironment = envConfig("pass");
    const callbackRuntime = new WriteThenActionRuntime([
      { path: "src/private/notes.txt", content: "notes\n" },
    ]);
    const callbackAdapter = new GitHubFixtureActionAdapter();
    const callbackHarness = new SessionHarness({
      store: new SessionStore({ stateDir: tempDir("smith-actions-state-") }),
      runtime: callbackRuntime,
      environment: {
        config: callbackEnvironment,
        workspaceParentDir: tempDir("smith-actions-parent-"),
      },
      capabilities: { policy: { allowWrite: true } },
      hostActions: createGitHubHostActions({
        adapter: callbackAdapter,
        allowedRepositories: ["atypica/smith"],
        allowedActors: ["alice"],
        environment: callbackEnvironment,
        protectedPaths: ["src/private/**"],
        secretScanner: ({ changedFiles }) =>
          changedFiles.some((file) => file.endsWith(".txt")) ? "HOST_SECRET_FOUND" : undefined,
        dryRun: false,
      }),
    });
    const callbackWaiting = await callbackHarness.start({
      source: "local",
      repository: repo,
      text: "Touch another protected path.",
    });
    const callbackResult = await callbackHarness.approve(
      callbackWaiting.id,
      callbackWaiting.pendingApproval?.id ?? "",
      { actor: "alice" },
    );
    expect(callbackResult.actionResults[0]).toMatchObject({
      status: "failed",
      reason: "PROTECTED_PATH_BLOCKED",
    });
    expect(callbackAdapter.calls).toEqual([]);

    const scannerRuntime = new WriteThenActionRuntime([
      { path: "src/notes.txt", content: "custom scanner content\n" },
    ]);
    const scannerAdapter = new GitHubFixtureActionAdapter();
    const scannerHarness = new SessionHarness({
      store: new SessionStore({ stateDir: tempDir("smith-actions-state-") }),
      runtime: scannerRuntime,
      environment: {
        config: callbackEnvironment,
        workspaceParentDir: tempDir("smith-actions-parent-"),
      },
      capabilities: { policy: { allowWrite: true } },
      hostActions: createGitHubHostActions({
        adapter: scannerAdapter,
        allowedRepositories: ["atypica/smith"],
        allowedActors: ["alice"],
        environment: callbackEnvironment,
        secretScanner: () => "HOST_SECRET_FOUND",
        dryRun: false,
      }),
    });
    const scannerWaiting = await scannerHarness.start({
      source: "local",
      repository: repo,
      text: "Trigger the host secret scanner.",
    });
    const scannerResult = await scannerHarness.approve(
      scannerWaiting.id,
      scannerWaiting.pendingApproval?.id ?? "",
      { actor: "alice" },
    );
    expect(scannerResult.actionResults[0]).toMatchObject({
      status: "failed",
      reason: "HOST_SECRET_FOUND",
    });
    expect(scannerAdapter.calls).toEqual([]);
  });

  it("blocks control-character paths and non-boolean protected-path callbacks fail-closed", async () => {
    const environment = envConfig("pass");
    const newlineRuntime = new WriteThenActionRuntime([
      { path: ".github/workflows/x\n.yml", content: "name: ci\n" },
    ]);
    const newlineAdapter = new GitHubFixtureActionAdapter();
    const newlineHarness = new SessionHarness({
      store: new SessionStore({ stateDir: tempDir("smith-actions-state-") }),
      runtime: newlineRuntime,
      environment: {
        config: environment,
        workspaceParentDir: tempDir("smith-actions-parent-"),
      },
      capabilities: { policy: { allowWrite: true } },
      hostActions: createGitHubHostActions({
        adapter: newlineAdapter,
        allowedRepositories: ["atypica/smith"],
        allowedActors: ["alice"],
        environment,
        dryRun: false,
      }),
    });
    const newlineWaiting = await newlineHarness.start({
      source: "local",
      repository: fixtureRepo(),
      text: "Touch a workflow path containing a newline.",
    });
    const newlineResult = await newlineHarness.approve(
      newlineWaiting.id,
      newlineWaiting.pendingApproval?.id ?? "",
      { actor: "alice" },
    );
    expect(newlineResult.error?.code).toBe("CODE_GATE_INVALID_PATH");
    expect(newlineResult.actionResults[0]).toMatchObject({
      status: "failed",
      reason: "CODE_GATE_INVALID_PATH",
    });
    expect(newlineAdapter.calls).toEqual([]);

    for (const badCallback of [
      (() => "yes") as unknown as (relativePath: string) => boolean,
      (() => Promise.resolve(true)) as unknown as (relativePath: string) => boolean,
      (() => {
        throw new Error("callback failure");
      }) as unknown as (relativePath: string) => boolean,
    ]) {
      const callbackRuntime = new WriteThenActionRuntime([{ path: "src/ok.ts", content: "ok\n" }]);
      const callbackAdapter = new GitHubFixtureActionAdapter();
      const callbackHarness = new SessionHarness({
        store: new SessionStore({ stateDir: tempDir("smith-actions-state-") }),
        runtime: callbackRuntime,
        environment: {
          config: environment,
          workspaceParentDir: tempDir("smith-actions-parent-"),
        },
        capabilities: { policy: { allowWrite: true } },
        hostActions: createGitHubHostActions({
          adapter: callbackAdapter,
          allowedRepositories: ["atypica/smith"],
          allowedActors: ["alice"],
          environment,
          isProtectedPath: badCallback,
          dryRun: false,
        }),
      });
      const callbackWaiting = await callbackHarness.start({
        source: "local",
        repository: fixtureRepo(),
        text: "Invalid protected path callback.",
      });
      const callbackResult = await callbackHarness.approve(
        callbackWaiting.id,
        callbackWaiting.pendingApproval?.id ?? "",
        { actor: "alice" },
      );
      expect(callbackResult.error?.code).toBe("PROTECTED_PATH_CHECK_FAILED");
      expect(callbackAdapter.calls).toEqual([]);
    }
  });

  it("applies the code gate only to PR updates that push code", async () => {
    const repo = fixtureRepo();
    const metadataRuntime = new ScriptedRuntimeDouble([
      hostActionEnvelope("github.update_pr", {
        repository: "atypica/smith",
        number: 7,
        title: "Metadata only",
      }),
    ]);
    const adapter = new GitHubFixtureActionAdapter();
    const metadataHarness = new SessionHarness({
      store: new SessionStore({ stateDir: tempDir("smith-actions-state-") }),
      runtime: metadataRuntime,
      hostActions: createGitHubHostActions({
        adapter,
        allowedRepositories: ["atypica/smith"],
        allowedActors: ["alice"],
        dryRun: false,
      }),
    });
    const metadataWaiting = await metadataHarness.start({
      source: "local",
      repository: repo,
      text: "Update PR title only.",
    });
    const metadataResult = await metadataHarness.approve(
      metadataWaiting.id,
      metadataWaiting.pendingApproval?.id ?? "",
      { actor: "alice" },
    );
    expect(metadataResult.status).toBe("done");
    expect(adapter.calls).toHaveLength(1);
    expect(adapter.calls[0]?.action).toBe("github.update_pr");
    expect(adapter.calls[0]?.workspace).toBeUndefined();
    expect(adapter.calls[0]?.gate).toBeUndefined();

    const environment = envConfig("fail");
    const pushRuntime = new WriteThenActionRuntime(
      [{ path: "src/app.ts", content: "export const value = 3;\n" }],
      () =>
        hostActionEnvelope("github.update_pr", {
          repository: "atypica/smith",
          number: 7,
          title: "Also push code",
          pushChanges: true,
          commitMessage: "fix: push code",
        }),
    );
    const pushAdapter = new GitHubFixtureActionAdapter();
    const pushHarness = new SessionHarness({
      store: new SessionStore({ stateDir: tempDir("smith-actions-state-") }),
      runtime: pushRuntime,
      environment: {
        config: environment,
        workspaceParentDir: tempDir("smith-actions-parent-"),
      },
      capabilities: { policy: { allowWrite: true } },
      hostActions: createGitHubHostActions({
        adapter: pushAdapter,
        allowedRepositories: ["atypica/smith"],
        allowedActors: ["alice"],
        environment,
        dryRun: false,
      }),
    });
    const pushWaiting = await pushHarness.start({
      source: "local",
      repository: repo,
      text: "Push code with PR metadata.",
    });
    const pushResult = await pushHarness.approve(
      pushWaiting.id,
      pushWaiting.pendingApproval?.id ?? "",
      { actor: "alice" },
    );
    expect(pushResult.actionResults[0]).toMatchObject({
      status: "failed",
      reason: "CODE_GATE_CHECKS_FAILED",
    });
    expect(pushAdapter.calls).toEqual([]);
  });

  it("records failed adapter results fail-closed without retrying on approval replay", async () => {
    const repo = fixtureRepo();
    let calls = 0;
    const adapter = new GitHubFixtureActionAdapter({
      handler: () => {
        calls += 1;
        return {
          status: "failed",
          reason: "GITHUB_RATE_LIMITED",
          remoteAttempted: true,
        };
      },
    });
    const runtime = new ScriptedRuntimeDouble([
      hostActionEnvelope("github.comment", defaultCommentPayload),
    ]);
    const harness = new SessionHarness({
      store: new SessionStore({ stateDir: tempDir("smith-actions-state-") }),
      runtime,
      hostActions: createGitHubHostActions({
        adapter,
        allowedRepositories: ["atypica/smith"],
        allowedActors: ["alice"],
        dryRun: false,
      }),
    });
    const waiting = await harness.start({
      source: "local",
      repository: repo,
      text: "Hit a rate limit.",
    });
    const failed = await harness.approve(waiting.id, waiting.pendingApproval?.id ?? "", {
      actor: "alice",
    });
    expect(failed.status).toBe("blocked");
    expect(failed.error?.code).toBe("GITHUB_RATE_LIMITED");
    expect(failed.actionResults[0]).toMatchObject({
      status: "failed",
      dryRun: false,
      reason: "GITHUB_RATE_LIMITED",
    });
    expect(failed.actionLedger[0]).toMatchObject({
      status: "failed",
      reason: "GITHUB_RATE_LIMITED",
    });
    const replay = await harness.approve(waiting.id, waiting.pendingApproval?.id ?? "", {
      actor: "alice",
    });
    expect(replay).toEqual(failed);
    expect(calls).toBe(1);
  });
});

class ScriptedRuntimeDouble implements AgentRuntime {
  private readonly turns: unknown[];
  constructor(turns: unknown[]) {
    this.turns = turns;
  }
  async runTurn(input: SessionTurnInput): Promise<unknown> {
    return structuredClone(this.turns[input.turn - 1] ?? { message: "No scripted turn." });
  }
}

describe("GitHub HTTP action adapter", () => {
  it("validates configuration and executes comment/labels/status/split actions with bounded responses", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const responses: Response[] = [
      new Response(JSON.stringify({ id: 55 }), { status: 200 }),
      new Response(JSON.stringify([{ name: "triage" }]), { status: 200 }),
      new Response(JSON.stringify([{ name: "bug" }]), { status: 200 }),
      new Response(JSON.stringify({ number: 12, state: "closed" }), { status: 200 }),
      new Response(JSON.stringify({ number: 21 }), { status: 200 }),
      new Response(JSON.stringify({ number: 22 }), { status: 200 }),
    ];
    const adapter = new GitHubHttpActionAdapter({
      baseUrl: "https://api.github.test",
      token: "ghp_write-secret-123",
      fetch: async (url, init) => {
        calls.push({ url, init });
        const response = responses.shift();
        if (response === undefined) throw new Error("unexpected request");
        return response;
      },
      allowedRepositories: ["atypica/smith"],
    });
    const comment = await adapter.execute(actionInput("github.comment", defaultCommentPayload));
    expect(comment).toMatchObject({
      status: "executed",
      output: {
        kind: "github_comment",
        repository: "atypica/smith",
        number: 12,
        commentId: "55",
      },
    });
    expect(JSON.stringify(comment)).not.toContain("ghp_write-secret-123");

    const labels = await adapter.execute(
      actionInput("github.update_labels", {
        repository: "atypica/smith",
        number: 12,
        add: ["bug"],
        remove: ["triage"],
      }),
    );
    expect(labels).toMatchObject({
      status: "executed",
      output: { kind: "github_labels", added: ["bug"], removed: ["triage"] },
    });

    const status = await adapter.execute(
      actionInput("github.update_status", {
        repository: "atypica/smith",
        number: 12,
        state: "closed",
      }),
    );
    expect(status).toMatchObject({
      status: "executed",
      output: { kind: "github_status", state: "closed" },
    });

    const split = await adapter.execute(
      actionInput("github.create_split_issues", {
        repository: "atypica/smith",
        items: [
          { title: "Part 1", body: "Details 1" },
          { title: "Part 2", body: "Details 2" },
        ],
      }),
    );
    expect(split).toEqual({
      status: "executed",
      output: { kind: "github_split_issues", repository: "atypica/smith", numbers: [21, 22] },
      remoteAttempted: true,
    });

    expect(calls.map((call) => `${call.init.method} ${call.url}`)).toEqual([
      "POST https://api.github.test/repos/atypica/smith/issues/12/comments",
      "DELETE https://api.github.test/repos/atypica/smith/issues/12/labels/triage",
      "POST https://api.github.test/repos/atypica/smith/issues/12/labels",
      "PATCH https://api.github.test/repos/atypica/smith/issues/12",
      "POST https://api.github.test/repos/atypica/smith/issues",
      "POST https://api.github.test/repos/atypica/smith/issues",
    ]);
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({ body: defaultCommentPayload.body });
    expect(JSON.parse(calls[2]?.init.body as string)).toEqual({ labels: ["bug"] });
    expect(((calls[0]?.init.headers ?? {}) as Record<string, string>).Authorization).toBe(
      "Bearer ghp_write-secret-123",
    );
    for (const call of calls) {
      expect(call.init.redirect).toBe("error");
    }
  });

  it("redacts echo tokens in outputs and reports HTTP failures safely", async () => {
    const token = "ghp_echoWriteSecret123";
    const echoAdapter = new GitHubHttpActionAdapter({
      token,
      fetch: async () => new Response(JSON.stringify({ id: `comment-${token}` }), { status: 200 }),
    });
    const echoed = await echoAdapter.execute(actionInput("github.comment", defaultCommentPayload));
    expect(echoed.status).toBe("executed");
    expect(JSON.stringify(echoed)).not.toContain(token);
    expect((echoed as { output?: { commentId?: string } }).output?.commentId).toContain(
      "[REDACTED]",
    );

    const cases: Array<{
      response: Response | Error;
      reason: string;
      remoteAttempted: boolean;
      options?: Record<string, unknown>;
    }> = [
      {
        response: new Response("{}", { status: 429 }),
        reason: "GITHUB_RATE_LIMITED",
        remoteAttempted: true,
      },
      {
        response: new Response("{}", {
          status: 403,
          headers: { "x-ratelimit-remaining": "0" },
        }),
        reason: "GITHUB_RATE_LIMITED",
        remoteAttempted: true,
      },
      {
        response: new Response("{}", { status: 403 }),
        reason: "GITHUB_PERMISSION_DENIED",
        remoteAttempted: true,
      },
      {
        response: new Response("{}", { status: 401 }),
        reason: "GITHUB_PERMISSION_DENIED",
        remoteAttempted: true,
      },
      {
        response: new Response("{}", { status: 404 }),
        reason: "GITHUB_NOT_FOUND",
        remoteAttempted: true,
      },
      {
        response: new Response("{}", { status: 422 }),
        reason: "GITHUB_REJECTED",
        remoteAttempted: true,
      },
      {
        response: new Response("{}", { status: 500 }),
        reason: "GITHUB_HTTP_ERROR",
        remoteAttempted: true,
      },
      {
        response: new Error(`network secret ${token}`),
        reason: "GITHUB_REQUEST_FAILED",
        remoteAttempted: true,
      },
      {
        response: new Response("not-json", { status: 200 }),
        reason: "GITHUB_INVALID_RESPONSE",
        remoteAttempted: true,
      },
      {
        response: new Response(JSON.stringify({ nope: true }), { status: 200 }),
        reason: "GITHUB_INVALID_RESPONSE",
        remoteAttempted: true,
      },
      {
        response: new Response("x".repeat(524_289), { status: 200 }),
        reason: "GITHUB_RESPONSE_TOO_LARGE",
        remoteAttempted: true,
      },
    ];
    for (const testCase of cases) {
      const adapter = new GitHubHttpActionAdapter({
        token,
        fetch: async () => {
          if (testCase.response instanceof Error) throw testCase.response;
          return testCase.response;
        },
        ...testCase.options,
      });
      const result = await adapter.execute(actionInput("github.comment", defaultCommentPayload));
      expect(result).toMatchObject({
        status: "failed",
        reason: testCase.reason,
        remoteAttempted: testCase.remoteAttempted,
      });
      expect(JSON.stringify(result)).not.toContain(token);
    }

    const authFailure = new GitHubHttpActionAdapter({
      token: () => {
        throw new Error("secret source");
      },
      fetch: async () => new Response("{}", { status: 200 }),
    });
    expect(await authFailure.execute(actionInput("github.comment", defaultCommentPayload))).toEqual(
      {
        status: "failed",
        reason: "GITHUB_AUTH_UNAVAILABLE",
        remoteAttempted: false,
      },
    );

    let missingTokenFetchCalls = 0;
    const missingToken = new GitHubHttpActionAdapter({
      fetch: async () => {
        missingTokenFetchCalls += 1;
        return new Response(JSON.stringify({ id: 1 }), { status: 200 });
      },
    });
    expect(
      await missingToken.execute(actionInput("github.comment", defaultCommentPayload)),
    ).toEqual({
      status: "failed",
      reason: "GITHUB_AUTH_UNAVAILABLE",
      remoteAttempted: false,
    });
    expect(missingTokenFetchCalls).toBe(0);

    let fetchCalls = 0;
    const allowlisted = new GitHubHttpActionAdapter({
      token: "ghp_test-secret",
      allowedRepositories: ["atypica/smith"],
      fetch: async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({ id: 1 }), { status: 200 });
      },
    });
    expect(
      await allowlisted.execute(
        actionInput("github.comment", { ...defaultCommentPayload, repository: "other/repo" }),
      ),
    ).toEqual({
      status: "failed",
      reason: "REPOSITORY_NOT_ALLOWED",
      remoteAttempted: false,
    });
    expect(fetchCalls).toBe(0);

    for (const invalid of [
      () => new GitHubHttpActionAdapter({ baseUrl: "http://api.github.test" }),
      () => new GitHubHttpActionAdapter({ baseUrl: "https://user:pass@api.github.test" }),
      () => new GitHubHttpActionAdapter({ token: "bad token" }),
      () => new GitHubHttpActionAdapter({ timeoutMs: 10 }),
      () => new GitHubHttpActionAdapter({ allowedRepositories: ["bad repo"] }),
    ]) {
      expect(invalid).toThrowError(GitHubError);
    }
  });

  it("pushes bounded workspace changes to a branch and creates a draft PR via mocked HTTP", async () => {
    const workspaceRoot = tempDir("smith-actions-workspace-");
    mkdirSync(path.join(workspaceRoot, "src"), { recursive: true });
    writeFileSync(path.join(workspaceRoot, "src/app.ts"), "export const value = 2;\n");
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const shaA = "a".repeat(40);
    const shaB = "b".repeat(40);
    const shaC = "c".repeat(40);
    const shaD = "d".repeat(40);
    const shaE = "e".repeat(40);
    const responses: Response[] = [
      new Response(JSON.stringify({ object: { sha: shaA } }), { status: 200 }),
      new Response(JSON.stringify({ tree: { sha: shaB } }), { status: 200 }),
      new Response(JSON.stringify({ sha: shaC }), { status: 200 }),
      new Response(JSON.stringify({ sha: shaD }), { status: 200 }),
      new Response(JSON.stringify({ sha: shaE }), { status: 200 }),
      new Response(JSON.stringify({ ref: "refs/heads/feature/fix", object: { sha: shaE } }), {
        status: 201,
      }),
      new Response(
        JSON.stringify({
          number: 42,
          draft: true,
          html_url: "https://github.com/atypica/smith/pull/42",
        }),
        { status: 201 },
      ),
    ];
    const adapter = new GitHubHttpActionAdapter({
      baseUrl: "https://api.github.test",
      token: "ghp_push-secret",
      fetch: async (url, init) => {
        calls.push({ url, init });
        const response = responses.shift();
        if (response === undefined) throw new Error("unexpected request");
        return response;
      },
    });
    const draftWorkspace = workspaceState({
      changedFiles: ["src/app.ts", "src/deleted.ts"],
      status: "M  src/app.ts\nD  src/deleted.ts\n",
    });
    const result = await adapter.execute(
      actionInput(
        "github.create_draft_pr",
        {
          repository: "atypica/smith",
          baseBranch: "main",
          headBranch: "feature/fix",
          title: "Fix startup warning",
          body: "Fixes the warning.",
          commitMessage: "fix: address warning",
        },
        {
          workspaceRoot,
          workspace: draftWorkspace,
          gate: gateFor(draftWorkspace),
        },
      ),
    );
    expect(result).toMatchObject({
      status: "executed",
      output: {
        kind: "github_draft_pr",
        repository: "atypica/smith",
        number: 42,
        draft: true,
        headBranch: "feature/fix",
        baseBranch: "main",
      },
    });
    expect(calls.map((call) => `${call.init.method} ${call.url}`)).toEqual([
      `GET https://api.github.test/repos/atypica/smith/git/ref/heads/main`,
      `GET https://api.github.test/repos/atypica/smith/git/commits/${shaA}`,
      "POST https://api.github.test/repos/atypica/smith/git/blobs",
      "POST https://api.github.test/repos/atypica/smith/git/trees",
      "POST https://api.github.test/repos/atypica/smith/git/commits",
      "POST https://api.github.test/repos/atypica/smith/git/refs",
      "POST https://api.github.test/repos/atypica/smith/pulls",
    ]);
    expect(JSON.parse(calls[2]?.init.body as string)).toEqual({
      content: Buffer.from("export const value = 2;\n").toString("base64"),
      encoding: "base64",
    });
    expect(JSON.parse(calls[3]?.init.body as string)).toEqual({
      base_tree: shaB,
      tree: [
        { path: "src/app.ts", mode: "100644", type: "blob", sha: shaC },
        { path: "src/deleted.ts", mode: "100644", type: "blob", sha: null },
      ],
    });
    expect(JSON.parse(calls[4]?.init.body as string)).toEqual({
      message: "fix: address warning",
      tree: shaD,
      parents: [shaA],
    });
    expect(JSON.parse(calls[5]?.init.body as string)).toEqual({
      ref: "refs/heads/feature/fix",
      sha: shaE,
    });
    expect(JSON.parse(calls[6]?.init.body as string)).toEqual({
      title: "Fix startup warning",
      body: "Fixes the warning.",
      head: "feature/fix",
      base: "main",
      draft: true,
    });
    for (const call of calls) {
      expect((call.init.headers as Record<string, string>).Authorization).toBe(
        "Bearer ghp_push-secret",
      );
    }

    let stage = 0;
    const sequence = [
      new Response(JSON.stringify({ object: { sha: shaA } }), { status: 200 }),
      new Response(JSON.stringify({ tree: { sha: shaB } }), { status: 200 }),
      new Response(JSON.stringify({ sha: shaC }), { status: 200 }),
      new Response(JSON.stringify({ sha: shaD }), { status: 200 }),
      new Response(JSON.stringify({ sha: shaE }), { status: 200 }),
      new Response(JSON.stringify({ ref: "refs/heads/feature/fix" }), { status: 201 }),
      new Response(JSON.stringify({ number: 1, draft: false }), { status: 201 }),
    ];
    const notDraftAdapter = new GitHubHttpActionAdapter({
      token: "ghp_test-secret",
      fetch: async () => {
        stage += 1;
        const response = sequence.shift();
        if (response === undefined) throw new Error("missing response");
        return response;
      },
    });
    const notDraftWorkspace = workspaceState({ changedFiles: ["src/app.ts"] });
    expect(
      await notDraftAdapter.execute(
        actionInput(
          "github.create_draft_pr",
          {
            repository: "atypica/smith",
            baseBranch: "main",
            headBranch: "feature/fix",
            title: "Not draft",
            commitMessage: "fix",
          },
          {
            workspaceRoot,
            workspace: notDraftWorkspace,
            gate: gateFor(notDraftWorkspace),
          },
        ),
      ),
    ).toMatchObject({
      status: "failed",
      reason: "GITHUB_INVALID_RESPONSE",
      remoteAttempted: true,
    });
    expect(stage).toBe(7);
  });

  it("updates PR metadata and pushes code to an existing PR branch with mocked HTTP", async () => {
    const workspaceRoot = tempDir("smith-actions-workspace-");
    mkdirSync(path.join(workspaceRoot, "src"), { recursive: true });
    writeFileSync(path.join(workspaceRoot, "src/app.ts"), "export const value = 4;\n");
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const responses: Response[] = [
      new Response(
        JSON.stringify({
          head: { ref: "feature/fix", repo: { full_name: "atypica/smith" } },
          base: { ref: "main" },
        }),
        { status: 200 },
      ),
      new Response(JSON.stringify({ object: { sha: "a".repeat(40) } }), { status: 200 }),
      new Response(JSON.stringify({ tree: { sha: "b".repeat(40) } }), { status: 200 }),
      new Response(JSON.stringify({ sha: "c".repeat(40) }), { status: 200 }),
      new Response(JSON.stringify({ sha: "d".repeat(40) }), { status: 200 }),
      new Response(JSON.stringify({ sha: "e".repeat(40) }), { status: 200 }),
      new Response(JSON.stringify({ ref: "refs/heads/feature/fix" }), { status: 200 }),
      new Response(JSON.stringify({ number: 7 }), { status: 200 }),
    ];
    const adapter = new GitHubHttpActionAdapter({
      token: "ghp_update-secret",
      fetch: async (url, init) => {
        calls.push({ url, init });
        const response = responses.shift();
        if (response === undefined) throw new Error("unexpected request");
        return response;
      },
    });
    const pullWorkspace = workspaceState();
    const result = await adapter.execute(
      actionInput(
        "github.update_pr",
        {
          repository: "atypica/smith",
          number: 7,
          title: "Updated title",
          body: "Updated body",
          pushChanges: true,
          commitMessage: "fix: update PR",
        },
        { workspaceRoot, workspace: pullWorkspace, gate: gateFor(pullWorkspace) },
      ),
    );
    expect(result).toMatchObject({
      status: "executed",
      output: {
        kind: "github_pr_update",
        repository: "atypica/smith",
        number: 7,
        pushed: true,
        titleUpdated: true,
        bodyUpdated: true,
      },
    });
    expect(calls.map((call) => `${call.init.method} ${call.url}`)).toEqual([
      "GET https://api.github.com/repos/atypica/smith/pulls/7",
      "GET https://api.github.com/repos/atypica/smith/git/ref/heads/feature/fix",
      `GET https://api.github.com/repos/atypica/smith/git/commits/${"a".repeat(40)}`,
      "POST https://api.github.com/repos/atypica/smith/git/blobs",
      "POST https://api.github.com/repos/atypica/smith/git/trees",
      "POST https://api.github.com/repos/atypica/smith/git/commits",
      "PATCH https://api.github.com/repos/atypica/smith/git/refs/heads/feature/fix",
      "PATCH https://api.github.com/repos/atypica/smith/pulls/7",
    ]);
    expect(JSON.parse(calls[6]?.init.body as string)).toEqual({
      sha: "e".repeat(40),
      force: false,
    });

    const forkWorkspace = tempDir("smith-actions-workspace-");
    mkdirSync(path.join(forkWorkspace, "src"), { recursive: true });
    writeFileSync(path.join(forkWorkspace, "src/app.ts"), "changed\n");
    const forkAdapter = new GitHubHttpActionAdapter({
      token: "ghp_test-secret",
      fetch: async () =>
        new Response(
          JSON.stringify({
            head: { ref: "feature/fix", repo: { full_name: "other/fork" } },
            base: { ref: "main" },
          }),
          { status: 200 },
        ),
    });
    expect(
      await forkAdapter.execute(
        actionInput(
          "github.update_pr",
          {
            repository: "atypica/smith",
            number: 7,
            pushChanges: true,
            commitMessage: "fix: fork",
          },
          {
            workspaceRoot: forkWorkspace,
            workspace: workspaceState(),
            gate: gateFor(workspaceState()),
          },
        ),
      ),
    ).toEqual({
      status: "failed",
      reason: "GITHUB_UNSUPPORTED_FORK",
      remoteAttempted: true,
    });

    const sameBranchAdapter = new GitHubHttpActionAdapter({
      token: "ghp_test-secret",
      fetch: async () =>
        new Response(
          JSON.stringify({
            head: { ref: "main", repo: { full_name: "atypica/smith" } },
            base: { ref: "main" },
          }),
          { status: 200 },
        ),
    });
    expect(
      await sameBranchAdapter.execute(
        actionInput(
          "github.update_pr",
          {
            repository: "atypica/smith",
            number: 7,
            pushChanges: true,
            commitMessage: "fix: same branch",
          },
          {
            workspaceRoot: forkWorkspace,
            workspace: workspaceState(),
            gate: gateFor(workspaceState()),
          },
        ),
      ),
    ).toEqual({
      status: "failed",
      reason: "GITHUB_INVALID_RESPONSE",
      remoteAttempted: true,
    });

    const metadataCalls: string[] = [];
    const metadataAdapter = new GitHubHttpActionAdapter({
      token: "ghp_test-secret",
      fetch: async (url, init) => {
        metadataCalls.push(`${init.method} ${url}`);
        return new Response(JSON.stringify({ number: 7 }), { status: 200 });
      },
    });
    const metadata = await metadataAdapter.execute(
      actionInput("github.update_pr", {
        repository: "atypica/smith",
        number: 7,
        title: "Only title",
      }),
    );
    expect(metadata).toMatchObject({
      status: "executed",
      output: { kind: "github_pr_update", number: 7, pushed: false, titleUpdated: true },
    });
    expect(metadataCalls).toEqual(["PATCH https://api.github.com/repos/atypica/smith/pulls/7"]);
  });

  it("fails closed when a GitHub write response echoes the token in commit SHAs", async () => {
    const workspaceRoot = tempDir("smith-actions-workspace-");
    mkdirSync(path.join(workspaceRoot, "src"), { recursive: true });
    writeFileSync(path.join(workspaceRoot, "src/app.ts"), "changed\n");
    const hexToken = "deadbeefdeadbeefdeadbeef";
    const workspace = workspaceState();
    let calls = 0;
    const adapter = new GitHubHttpActionAdapter({
      token: hexToken,
      fetch: async () => {
        calls += 1;
        return new Response(JSON.stringify({ object: { sha: hexToken.toUpperCase() } }), {
          status: 200,
        });
      },
    });
    const result = await adapter.execute(
      actionInput(
        "github.create_draft_pr",
        {
          repository: "atypica/smith",
          baseBranch: "main",
          headBranch: "feature/fix",
          title: "Fix",
          commitMessage: "fix",
        },
        { workspaceRoot, workspace, gate: gateFor(workspace) },
      ),
    );
    expect(result).toEqual({
      status: "failed",
      reason: "GITHUB_INVALID_RESPONSE",
      remoteAttempted: true,
    });
    expect(JSON.stringify(result)).not.toContain(hexToken);
    expect(calls).toBe(1);
  });

  it("rejects local workspace preflight violations before any HTTP call", async () => {
    const workspaceRoot = tempDir("smith-actions-workspace-");
    mkdirSync(path.join(workspaceRoot, "src"), { recursive: true });
    writeFileSync(path.join(workspaceRoot, "src/app.ts"), "ok\n");
    const outside = tempDir("smith-actions-outside-");
    writeFileSync(path.join(outside, "secret.txt"), "outside");
    symlinkSync(path.join(outside, "secret.txt"), path.join(workspaceRoot, "src/link.ts"));
    let calls = 0;
    const adapter = new GitHubHttpActionAdapter({
      token: "ghp_test-secret",
      fetch: async () => {
        calls += 1;
        return new Response("{}", { status: 200 });
      },
    });
    const payload = {
      repository: "atypica/smith",
      baseBranch: "main",
      headBranch: "feature/fix",
      title: "Fix",
      commitMessage: "fix",
    };
    const linkWorkspace = workspaceState({ changedFiles: ["src/link.ts"] });
    expect(
      await adapter.execute(
        actionInput("github.create_draft_pr", payload, {
          workspaceRoot,
          workspace: linkWorkspace,
          gate: gateFor(linkWorkspace),
        }),
      ),
    ).toEqual({
      status: "failed",
      reason: "WORKSPACE_INVALID_FILE",
      remoteAttempted: false,
    });
    const manyWorkspace = workspaceState({
      changedFiles: Array.from({ length: 101 }, (_, index) => `src/file-${index}.ts`),
    });
    expect(
      await adapter.execute(
        actionInput("github.create_draft_pr", payload, {
          workspaceRoot,
          workspace: manyWorkspace,
          gate: gateFor(manyWorkspace),
        }),
      ),
    ).toEqual({
      status: "failed",
      reason: "WORKSPACE_TOO_MANY_FILES",
      remoteAttempted: false,
    });
    const escapeWorkspace = workspaceState({ changedFiles: ["../escape.ts"] });
    expect(
      await adapter.execute(
        actionInput("github.create_draft_pr", payload, {
          workspaceRoot,
          workspace: escapeWorkspace,
          gate: gateFor(escapeWorkspace),
        }),
      ),
    ).toEqual({
      status: "failed",
      reason: "WORKSPACE_INVALID_PATH",
      remoteAttempted: false,
    });
    const noGateWorkspace = workspaceState();
    expect(
      await adapter.execute(
        actionInput("github.create_draft_pr", payload, {
          workspaceRoot,
          workspace: noGateWorkspace,
        }),
      ),
    ).toEqual({
      status: "failed",
      reason: "CODE_GATE_REQUIRED",
      remoteAttempted: false,
    });
    expect(await adapter.execute(actionInput("github.create_draft_pr", payload))).toEqual({
      status: "failed",
      reason: "CODE_GATE_REQUIRED",
      remoteAttempted: false,
    });
    expect(calls).toBe(0);
  });
});
