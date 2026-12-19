import { accessSync, constants, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { CapabilityError } from "../capabilities/errors.js";
import {
  CapabilityScope,
  validateCapabilityPolicy,
  type CapabilityAuditHook,
  type CapabilityPolicy,
} from "../capabilities/policy.js";
import { createBuiltinToolRegistry } from "../capabilities/repo-tools.js";
import { createBuiltinSkillRegistry, type SkillRegistry } from "../capabilities/skills.js";
import { ToolRegistry } from "../capabilities/tools.js";
import { evaluatePublishChecks, type PublishEvaluation } from "../environment/actions.js";
import { type EnvironmentConfig, validateEnvironmentConfig } from "../environment/config.js";
import { EnvironmentError } from "../environment/errors.js";
import type { CommandResult, WorkspaceState } from "../environment/schemas.js";
import {
  clipStoredCommandResult,
  disposeWorkspace,
  prepareWorkspace,
} from "../environment/workspace.js";
import { RuntimeAdapterError, SessionError } from "./errors.js";
import {
  DEFAULT_MAX_TURNS,
  formatSchemaIssues,
  MAX_ACTION_REQUESTS,
  MAX_ACTION_RESULTS,
  MAX_HISTORY_MESSAGES,
  MAX_REPAIR_ATTEMPTS_LIMIT,
  MAX_TURNS_LIMIT,
  MessageTextSchema,
  RequestRecordSchema,
  TurnEnvelopeSchema,
  type ActionResult,
  type PublishActionResult,
  type RequestRecord,
  type SessionMessage,
  type SessionRecord,
  type StoredActionRequest,
  type TurnEnvelope,
} from "./schemas.js";
import type { AgentRuntime, SessionTurnInput } from "./runtime.js";
import { assertStateDirOutsideRepository, type SessionStore } from "./store.js";

/** Host-owned skill, tool, policy and audit options for harness sessions. */
export interface SessionCapabilityOptions {
  skills?: SkillRegistry;
  tools?: ToolRegistry;
  policy?: CapabilityPolicy;
  workspaceRoot?: string;
  audit?: CapabilityAuditHook;
}

/** Host-supplied repository environment config for disposable session workspaces. */
export interface SessionEnvironmentOptions {
  config: EnvironmentConfig;
  workspaceParentDir?: string;
}

/** Options for constructing the session harness. */
export interface SessionHarnessOptions {
  store: SessionStore;
  runtime: AgentRuntime;
  maxTurns?: number;
  clock?: () => Date;
  capabilities?: SessionCapabilityOptions;
  environment?: SessionEnvironmentOptions;
  maxRepairAttempts?: number;
}

interface TurnContext {
  history: SessionMessage[];
  pendingQuestion?: string;
  userMessage: string;
  repairFeedback?: string;
}

interface ActivePublish {
  original: StoredActionRequest;
  attempts: number;
  checks: CommandResult[];
  workspace?: WorkspaceState;
  feedback: string;
}

type PublishBlockedReason =
  | "no_environment"
  | "no_checks"
  | "no_workspace"
  | "workspace_capture_failed"
  | "checks_failed"
  | "turn_limit";

function appendMessage(
  messages: SessionMessage[],
  message: SessionMessage,
): { items: SessionMessage[]; truncated: boolean } {
  const combined = [...messages, message];
  if (combined.length <= MAX_HISTORY_MESSAGES) {
    return { items: combined, truncated: false };
  }
  return { items: combined.slice(-MAX_HISTORY_MESSAGES), truncated: true };
}

function appendActions(
  actions: StoredActionRequest[],
  additions: StoredActionRequest[],
): { items: StoredActionRequest[]; truncated: boolean } {
  const combined = [...actions, ...additions];
  if (combined.length <= MAX_ACTION_REQUESTS) {
    return { items: combined, truncated: false };
  }
  return { items: combined.slice(-MAX_ACTION_REQUESTS), truncated: true };
}

function normalizeWorkspaceRoot(workspaceRoot: string | undefined): string | undefined {
  if (workspaceRoot === undefined) return undefined;
  if (typeof workspaceRoot !== "string" || workspaceRoot.trim() === "") {
    throw new CapabilityError(
      "INVALID_CAPABILITY_CONTEXT",
      "Workspace root must be a non-empty path",
    );
  }
  try {
    if (!statSync(workspaceRoot).isDirectory()) {
      throw new CapabilityError("INVALID_CAPABILITY_CONTEXT", "Workspace root is not a directory");
    }
    return realpathSync(workspaceRoot);
  } catch (error) {
    if (error instanceof CapabilityError) throw error;
    throw new CapabilityError(
      "INVALID_CAPABILITY_CONTEXT",
      "Workspace root is not an existing directory",
    );
  }
}

function resolveRepository(repository: string): string {
  const resolved = path.resolve(repository);
  try {
    if (!statSync(resolved).isDirectory()) {
      throw new SessionError("REPOSITORY_NOT_FOUND", "Repository path is not a directory");
    }
    accessSync(resolved, constants.R_OK);
  } catch (error) {
    if (error instanceof SessionError) throw error;
    throw new SessionError("REPOSITORY_NOT_FOUND", "Repository path is not an existing directory");
  }
  return resolved;
}

/**
 * Stops a running or waiting session. Stopping an already stopped session is
 * idempotent; terminal done/failed sessions reject the transition.
 */
export function stopSession(
  store: SessionStore,
  sessionId: string,
  clock: () => Date = () => new Date(),
): SessionRecord {
  const current = store.load(sessionId);
  assertStateDirOutsideRepository(store.stateDir, current.repository);
  if (current.status === "stopped") return current;
  if (current.status !== "running" && current.status !== "waiting_for_answer") {
    throw new SessionError(
      "INVALID_TRANSITION",
      `Cannot stop session ${current.id} in status ${current.status}`,
    );
  }
  const updatedAt = clock().toISOString();
  return store.update(sessionId, (session) => ({
    ...session,
    status: "stopped",
    pendingQuestion: undefined,
    error: undefined,
    updatedAt,
  }));
}

/**
 * Drives durable sessions through free-form requests, scripted runtime turns,
 * pending questions, host-run dry-run actions and lifecycle transitions.
 */
export class SessionHarness {
  readonly store: SessionStore;
  readonly runtime: AgentRuntime;
  readonly maxTurns: number;
  readonly maxRepairAttempts: number;
  private readonly clock: () => Date;
  private readonly skills: SkillRegistry;
  private readonly tools: ToolRegistry;
  private readonly policy: CapabilityPolicy;
  private readonly workspaceRoot: string | undefined;
  private readonly audit: CapabilityAuditHook | undefined;
  private readonly environmentConfig: EnvironmentConfig | undefined;
  private readonly workspaceParentDir: string | undefined;

  constructor(options: SessionHarnessOptions) {
    const maxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS;
    if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > MAX_TURNS_LIMIT) {
      throw new SessionError(
        "INVALID_OPTIONS",
        `maxTurns must be an integer between 1 and ${MAX_TURNS_LIMIT}`,
      );
    }
    const maxRepairAttempts = options.maxRepairAttempts ?? 1;
    if (
      !Number.isInteger(maxRepairAttempts) ||
      maxRepairAttempts < 0 ||
      maxRepairAttempts > MAX_REPAIR_ATTEMPTS_LIMIT
    ) {
      throw new SessionError(
        "INVALID_OPTIONS",
        `maxRepairAttempts must be an integer between 0 and ${MAX_REPAIR_ATTEMPTS_LIMIT}`,
      );
    }
    const environmentConfig =
      options.environment === undefined
        ? undefined
        : validateEnvironmentConfig(options.environment.config);
    this.store = options.store;
    this.runtime = options.runtime;
    this.maxTurns = maxTurns;
    this.maxRepairAttempts = maxRepairAttempts;
    this.clock = options.clock ?? (() => new Date());
    const capabilities = options.capabilities ?? {};
    this.skills = capabilities.skills ?? createBuiltinSkillRegistry();
    this.tools =
      capabilities.tools ??
      (capabilities.workspaceRoot !== undefined || environmentConfig !== undefined
        ? createBuiltinToolRegistry()
        : new ToolRegistry());
    this.policy = validateCapabilityPolicy(capabilities.policy ?? {});
    this.workspaceRoot = normalizeWorkspaceRoot(capabilities.workspaceRoot);
    this.audit = capabilities.audit;
    this.environmentConfig = environmentConfig;
    this.workspaceParentDir = options.environment?.workspaceParentDir;
  }

  /** Starts a durable session from a free-form request and runs the first turn. */
  async start(request: RequestRecord): Promise<SessionRecord> {
    const parsed = RequestRecordSchema.safeParse(request);
    if (!parsed.success) {
      throw new SessionError(
        "INVALID_REQUEST",
        `Invalid request: ${formatSchemaIssues(parsed.error)}`,
      );
    }
    const repository = resolveRepository(parsed.data.repository);
    assertStateDirOutsideRepository(this.store.stateDir, repository);
    let prepared: { path: string } | undefined;
    if (this.environmentConfig !== undefined) {
      prepared = await prepareWorkspace({
        sourceRepository: repository,
        config: this.environmentConfig,
        ...(this.workspaceParentDir === undefined
          ? {}
          : { workspaceParentDir: this.workspaceParentDir }),
        forbiddenRoots: [this.store.stateDir],
      });
    }
    let session: SessionRecord;
    try {
      session = this.store.create(
        { ...parsed.data, repository },
        {
          maxTurns: this.maxTurns,
          ...(prepared === undefined ? {} : { workspacePath: prepared.path }),
        },
      );
    } catch (error) {
      if (prepared !== undefined) disposeWorkspace(prepared.path);
      throw error;
    }
    return await this.runTurnLoop(session, {
      history: [],
      userMessage: parsed.data.text,
    });
  }

  /** Resumes a waiting session with a free-form follow-up answer. */
  async respond(sessionId: string, message: string): Promise<SessionRecord> {
    const parsedText = MessageTextSchema.safeParse(message);
    if (!parsedText.success) {
      throw new SessionError(
        "INVALID_MESSAGE",
        `Invalid follow-up message: ${formatSchemaIssues(parsedText.error)}`,
      );
    }
    const current = this.store.load(sessionId);
    assertStateDirOutsideRepository(this.store.stateDir, current.repository);
    if (current.status !== "waiting_for_answer") {
      throw new SessionError(
        "INVALID_TRANSITION",
        `Session ${current.id} is not waiting for an answer (status: ${current.status})`,
      );
    }
    const effectiveMaxTurns = Math.min(current.maxTurns, this.maxTurns);
    if (current.turnCount >= effectiveMaxTurns) {
      const now = this.clock().toISOString();
      this.store.update(current.id, (session) => ({
        ...session,
        status: "failed",
        pendingQuestion: undefined,
        error: {
          code: "TURN_LIMIT",
          message: `Turn limit reached (${effectiveMaxTurns})`,
        },
        updatedAt: now,
      }));
      throw new SessionError(
        "TURN_LIMIT",
        `Session ${current.id} reached the turn limit (${effectiveMaxTurns})`,
      );
    }
    if (current.pendingQuestion === undefined) {
      throw new SessionError("INVALID_TRANSITION", "Waiting session has no pending question");
    }
    this.resolveSessionWorkspace(current);
    const nextTurn = current.turnCount + 1;
    const now = this.clock().toISOString();
    const historyForRuntime = structuredClone(current.messages);
    const pendingQuestion = current.pendingQuestion.text;
    const followUp: SessionMessage = {
      id: `msg_${nextTurn}_user`,
      role: "user",
      kind: "follow_up",
      text: parsedText.data,
      turn: nextTurn,
      createdAt: now,
    };
    const running = this.store.update(current.id, (session) => {
      const appended = appendMessage(session.messages, followUp);
      return {
        ...session,
        status: "running",
        turnCount: nextTurn,
        pendingQuestion: undefined,
        error: undefined,
        messages: appended.items,
        historyTruncated: session.historyTruncated || appended.truncated,
        updatedAt: now,
      };
    });
    return await this.runTurnLoop(running, {
      history: historyForRuntime,
      pendingQuestion,
      userMessage: parsedText.data,
    });
  }

  /** Stops a running or waiting session. */
  stop(sessionId: string): SessionRecord {
    return stopSession(this.store, sessionId, this.clock);
  }

  /** Loads one session record by id. */
  status(sessionId: string): SessionRecord {
    return this.store.load(sessionId);
  }

  /** Lists sessions in this harness state directory. */
  list(): SessionRecord[] {
    return this.store.list();
  }

  /** Explicitly removes a session's disposable workspace and clears its path. */
  cleanupWorkspace(sessionId: string): SessionRecord {
    const current = this.store.load(sessionId);
    if (current.workspacePath === undefined) return current;
    if (current.status === "running" || current.status === "waiting_for_answer") {
      throw new SessionError(
        "INVALID_TRANSITION",
        `Cannot clean workspace of active session ${current.id} (status: ${current.status})`,
      );
    }
    disposeWorkspace(current.workspacePath);
    const updatedAt = this.clock().toISOString();
    return this.store.update(sessionId, (session) => {
      const next: SessionRecord = { ...session, updatedAt };
      delete next.workspacePath;
      return next;
    });
  }

  private resolveSessionWorkspace(session: SessionRecord): string | undefined {
    if (session.workspacePath !== undefined) {
      try {
        if (statSync(session.workspacePath).isDirectory()) {
          return realpathSync(session.workspacePath);
        }
      } catch (error) {
        if (error instanceof EnvironmentError) throw error;
      }
      throw new EnvironmentError("WORKSPACE_MISSING", "Session workspace is not available");
    }
    return this.workspaceRoot;
  }

  private async invokeRuntimeTurn(
    session: SessionRecord,
    context: TurnContext,
    workspaceRoot: string | undefined,
  ): Promise<TurnEnvelope> {
    const capabilities = new CapabilityScope({
      skills: this.skills,
      tools: this.tools,
      policy: this.policy,
      ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
      sessionId: session.id,
      turn: session.turnCount,
      ...(this.audit === undefined ? {} : { audit: this.audit }),
    });
    const input: SessionTurnInput = {
      sessionId: session.id,
      repository: session.repository,
      ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
      turn: session.turnCount,
      source: session.source,
      ...(session.metadata === undefined ? {} : { metadata: structuredClone(session.metadata) }),
      history: structuredClone(context.history),
      ...(context.pendingQuestion === undefined
        ? {}
        : { pendingQuestion: context.pendingQuestion }),
      userMessage: context.userMessage,
      ...(context.repairFeedback === undefined ? {} : { repairFeedback: context.repairFeedback }),
      skills: capabilities.skillCatalog(),
      tools: capabilities.toolCatalog(),
    };
    let raw: unknown;
    try {
      raw = await this.runtime.runTurn(input, capabilities);
    } catch (error) {
      if (error instanceof RuntimeAdapterError) {
        this.failSession(session.id, error.code, error.message);
        throw new SessionError("RUNTIME_ERROR", error.message);
      }
      const message = "Agent runtime failed";
      this.failSession(session.id, "RUNTIME_ERROR", message);
      throw new SessionError("RUNTIME_ERROR", message);
    }
    const parsed = TurnEnvelopeSchema.safeParse(raw);
    if (!parsed.success) {
      const message = "Agent returned an invalid turn envelope";
      this.failSession(session.id, "INVALID_TURN", message);
      throw new SessionError("INVALID_TURN", message);
    }
    return parsed.data;
  }

  private async runTurnLoop(session: SessionRecord, initial: TurnContext): Promise<SessionRecord> {
    const workspaceRoot = this.resolveSessionWorkspace(session);
    let current = session;
    let context = initial;
    let activePublish: ActivePublish | undefined;
    while (true) {
      const envelope = await this.invokeRuntimeTurn(current, context, workspaceRoot);
      const publishRequests = (envelope.actionRequests ?? []).filter(
        (action) => action.kind === "publish_change",
      );
      if (publishRequests.length > 1) {
        const message = "At most one publish_change action is allowed per turn";
        this.failSession(current.id, "INVALID_ACTION", message);
        throw new SessionError("INVALID_ACTION", message);
      }
      const now = this.clock().toISOString();
      const assistant: SessionMessage = {
        id: `msg_${current.turnCount}_assistant`,
        role: "assistant",
        kind: "message",
        text: envelope.message,
        turn: current.turnCount,
        createdAt: now,
      };
      const messageAppend = appendMessage(current.messages, assistant);
      const storedActions: StoredActionRequest[] = (envelope.actionRequests ?? []).map(
        (action, index) => ({
          id: `act_${current.turnCount}_${index}`,
          turn: current.turnCount,
          kind: action.kind,
          summary: action.summary,
          ...(action.kind === "propose_split" && action.items !== undefined
            ? { items: structuredClone(action.items) }
            : {}),
          createdAt: now,
        }),
      );
      const actionAppend = appendActions(current.actionRequests, storedActions);
      current = this.store.update(current.id, (existing) => ({
        ...existing,
        status: "running",
        messages: messageAppend.items,
        actionRequests: actionAppend.items,
        historyTruncated:
          existing.historyTruncated || messageAppend.truncated || actionAppend.truncated,
        pendingQuestion: undefined,
        error: undefined,
        updatedAt: now,
      }));

      const requests = envelope.actionRequests ?? [];
      for (let index = 0; index < requests.length; index += 1) {
        const action = requests[index];
        const stored = storedActions[index];
        if (action === undefined || stored === undefined) continue;
        if (action.kind !== "propose_split") continue;
        const result: ActionResult = {
          id: stored.id.replace(/^act_/, "res_"),
          actionId: stored.id,
          turn: stored.turn,
          dryRun: true,
          kind: "propose_split",
          status: "recorded",
          summary: action.summary,
          proposal: {
            summary: action.summary,
            ...(action.items === undefined ? {} : { items: structuredClone(action.items) }),
          },
          createdAt: now,
        };
        current = this.addActionResult(current, result, now);
      }

      const publishIndex = requests.findIndex((action) => action.kind === "publish_change");
      if (publishIndex === -1) {
        if (activePublish !== undefined) {
          const result = this.buildPublishResult(
            activePublish.original,
            "blocked",
            activePublish.attempts,
            activePublish.checks,
            activePublish.workspace,
            "checks_failed",
            now,
          );
          current = this.addActionResult(current, result, now);
        }
        return this.finalizeEnvelope(current, envelope, now);
      }
      const publishAction = requests[publishIndex];
      const publishStored = storedActions[publishIndex];
      if (publishAction?.kind !== "publish_change" || publishStored === undefined) {
        return this.finalizeEnvelope(current, envelope, now);
      }
      const attemptNumber = activePublish === undefined ? 1 : activePublish.attempts + 1;
      const original = activePublish?.original ?? publishStored;
      let evaluation: PublishEvaluation;
      try {
        evaluation = await evaluatePublishChecks({
          ...(this.environmentConfig === undefined ? {} : { config: this.environmentConfig }),
          ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
        });
      } catch {
        evaluation = { status: "blocked", reason: "workspace_capture_failed", checks: [] };
      }
      if (evaluation.status === "ready") {
        const result = this.buildPublishResult(
          original,
          "ready",
          attemptNumber,
          evaluation.checks.map(clipStoredCommandResult),
          evaluation.workspace,
          undefined,
          now,
        );
        current = this.addActionResult(current, result, now);
        return this.finalizeEnvelope(current, envelope, now);
      }
      if (evaluation.status === "blocked") {
        const result = this.buildPublishResult(
          original,
          "blocked",
          attemptNumber,
          evaluation.checks.map(clipStoredCommandResult),
          evaluation.workspace,
          evaluation.reason,
          now,
        );
        current = this.addActionResult(current, result, now);
        return this.finalizeEnvelope(current, envelope, now);
      }
      const checks = evaluation.checks.map(clipStoredCommandResult);
      const effectiveMaxTurns = Math.min(current.maxTurns, this.maxTurns);
      const canRepair =
        attemptNumber <= this.maxRepairAttempts && current.turnCount < effectiveMaxTurns;
      if (canRepair) {
        activePublish = {
          original,
          attempts: attemptNumber,
          checks,
          workspace: evaluation.workspace,
          feedback: evaluation.feedback,
        };
        const nextTurn = current.turnCount + 1;
        const repairNow = this.clock().toISOString();
        const historyForRuntime = structuredClone(current.messages);
        const repairMessage: SessionMessage = {
          id: `msg_${nextTurn}_user`,
          role: "user",
          kind: "repair_feedback",
          text: evaluation.feedback,
          turn: nextTurn,
          createdAt: repairNow,
        };
        const appended = appendMessage(current.messages, repairMessage);
        current = this.store.update(current.id, (existing) => ({
          ...existing,
          status: "running",
          turnCount: nextTurn,
          messages: appended.items,
          historyTruncated: existing.historyTruncated || appended.truncated,
          pendingQuestion: undefined,
          error: undefined,
          updatedAt: repairNow,
        }));
        context = {
          history: historyForRuntime,
          userMessage: evaluation.feedback,
          repairFeedback: evaluation.feedback,
        };
        continue;
      }
      const reason: PublishBlockedReason =
        attemptNumber <= this.maxRepairAttempts ? "turn_limit" : "checks_failed";
      const result = this.buildPublishResult(
        original,
        "blocked",
        attemptNumber,
        checks,
        evaluation.workspace,
        reason,
        now,
      );
      current = this.addActionResult(current, result, now);
      return this.finalizeEnvelope(current, envelope, now);
    }
  }

  private addActionResult(
    session: SessionRecord,
    result: ActionResult,
    updatedAt: string,
  ): SessionRecord {
    const combined = [...session.actionResults, result];
    const truncated = combined.length > MAX_ACTION_RESULTS;
    const actionResults = truncated ? combined.slice(-MAX_ACTION_RESULTS) : combined;
    return this.store.update(session.id, (existing) => ({
      ...existing,
      actionResults,
      historyTruncated: existing.historyTruncated || truncated,
      updatedAt,
    }));
  }

  private buildPublishResult(
    original: StoredActionRequest,
    status: "ready" | "blocked",
    attempts: number,
    checks: CommandResult[],
    workspace: WorkspaceState | undefined,
    reason: PublishBlockedReason | undefined,
    createdAt: string,
  ): PublishActionResult {
    return {
      id: original.id.replace(/^act_/, "res_"),
      actionId: original.id,
      turn: original.turn,
      dryRun: true,
      kind: "publish_change",
      status,
      summary: original.summary,
      attempts,
      checks: structuredClone(checks),
      ...(workspace === undefined ? {} : { workspace: structuredClone(workspace) }),
      ...(reason === undefined ? {} : { reason }),
      createdAt,
    };
  }

  private finalizeEnvelope(
    session: SessionRecord,
    envelope: TurnEnvelope,
    updatedAt: string,
  ): SessionRecord {
    const waiting = envelope.question !== undefined;
    return this.store.update(session.id, (existing) => ({
      ...existing,
      status: waiting ? "waiting_for_answer" : "done",
      pendingQuestion: waiting
        ? {
            turn: existing.turnCount,
            text: envelope.question?.text ?? "",
            askedAt: updatedAt,
          }
        : undefined,
      error: undefined,
      updatedAt,
    }));
  }

  private failSession(sessionId: string, code: string, message: string): SessionRecord {
    const updatedAt = this.clock().toISOString();
    return this.store.update(sessionId, (session) => ({
      ...session,
      status: "failed",
      pendingQuestion: undefined,
      error: { code, message },
      updatedAt,
    }));
  }
}
