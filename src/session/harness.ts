import { accessSync, constants, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { HostActionCoordinator, hostActionIdempotencyKey } from "../actions/coordinator.js";
import {
  HOST_ACTION_CLAIM_TIMEOUT_MS,
  HostActorSchema,
  MAX_ACTION_LEDGER_ENTRIES,
  MAX_STEERING_BATCH,
  MAX_STEERING_QUEUE,
  SteeringMessageTextSchema,
  type HostActionPayload,
  type HostActionResult,
  type SteeringQueueEntry,
} from "../actions/schemas.js";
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
  MAX_MESSAGE_CHARS,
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
  type SessionStatus,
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
  hostActions?: HostActionCoordinator;
}

/** Host actor identity options for approval decisions. */
export interface ApprovalDecisionOptions {
  actor?: string;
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

function appendActionResult(
  results: ActionResult[],
  result: ActionResult,
): { items: ActionResult[]; truncated: boolean } {
  const combined = [...results, result];
  if (combined.length <= MAX_ACTION_RESULTS) {
    return { items: combined, truncated: false };
  }
  return { items: combined.slice(-MAX_ACTION_RESULTS), truncated: true };
}

function isClaimExpired(claim: { claimedAt: string }, nowMs: number): boolean {
  const claimedMs = Date.parse(claim.claimedAt);
  return !Number.isFinite(claimedMs) || nowMs - claimedMs > HOST_ACTION_CLAIM_TIMEOUT_MS;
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
  if (
    current.status !== "running" &&
    current.status !== "waiting_for_answer" &&
    current.status !== "waiting_for_approval" &&
    current.status !== "blocked"
  ) {
    throw new SessionError(
      "INVALID_TRANSITION",
      `Cannot stop session ${current.id} in status ${current.status}`,
    );
  }
  const nowMs = clock().getTime();
  if (
    current.pendingApproval?.claim !== undefined &&
    !isClaimExpired(current.pendingApproval.claim, nowMs)
  ) {
    throw new SessionError("STATE_CONFLICT", "Host action approval is in progress");
  }
  const updatedAt = clock().toISOString();
  return store.update(sessionId, (session) => {
    if (
      session.status !== "running" &&
      session.status !== "waiting_for_answer" &&
      session.status !== "waiting_for_approval" &&
      session.status !== "blocked"
    ) {
      throw new SessionError(
        "INVALID_TRANSITION",
        `Cannot stop session ${session.id} in status ${session.status}`,
      );
    }
    if (
      session.pendingApproval?.claim !== undefined &&
      !isClaimExpired(session.pendingApproval.claim, nowMs)
    ) {
      throw new SessionError("STATE_CONFLICT", "Host action approval is in progress");
    }
    return {
      ...session,
      status: "stopped",
      pendingQuestion: undefined,
      pendingApproval: undefined,
      steeringQueue: [],
      actionLedger: session.actionLedger.map((entry) =>
        entry.status === "in_flight"
          ? {
              ...entry,
              status: "failed" as const,
              reason: "ACTION_IN_FLIGHT",
              dryRun: false,
            }
          : entry,
      ),
      error: undefined,
      updatedAt,
    };
  });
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
  private readonly hostActions: HostActionCoordinator;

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
    this.hostActions = options.hostActions ?? new HostActionCoordinator();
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
      this.store.updateIfRevision(current.id, current.revision, (session) => {
        if (session.status !== "waiting_for_answer") {
          throw new SessionError("STATE_CONFLICT", "Session changed concurrently");
        }
        return {
          ...session,
          status: "failed",
          pendingQuestion: undefined,
          error: {
            code: "TURN_LIMIT",
            message: `Turn limit reached (${effectiveMaxTurns})`,
          },
          updatedAt: now,
        };
      });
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
    const running = this.store.updateIfRevision(current.id, current.revision, (session) => {
      if (session.status !== "waiting_for_answer" || session.turnCount !== current.turnCount) {
        throw new SessionError("STATE_CONFLICT", "Session changed concurrently");
      }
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

  /** Approves one pending host action, executing it at most once and replaying idempotently. */
  async approve(
    sessionId: string,
    approvalId: string,
    options: ApprovalDecisionOptions = {},
  ): Promise<SessionRecord> {
    const actor = this.resolveActor(options);
    const current = this.store.load(sessionId);
    assertStateDirOutsideRepository(this.store.stateDir, current.repository);
    const decided = current.actionResults.find(
      (result): result is HostActionResult =>
        result.kind === "host_action" && result.approvalId === approvalId,
    );
    if (decided !== undefined) {
      if (decided.approvalDecision === "approved" && decided.decidedBy === actor) {
        return current;
      }
      throw new SessionError(
        "APPROVAL_CONFLICT",
        "Approval decision conflicts with an existing decision",
      );
    }
    if (
      current.status !== "waiting_for_approval" ||
      current.pendingApproval === undefined ||
      current.pendingApproval.id !== approvalId
    ) {
      throw new SessionError("APPROVAL_CONFLICT", "Unknown or stale approval");
    }
    const pending = current.pendingApproval;
    const now = this.clock().toISOString();
    if (pending.claim !== undefined) {
      if (!isClaimExpired(pending.claim, this.clock().getTime())) {
        throw new SessionError("APPROVAL_CONFLICT", "Approval action is already in progress");
      }
      const recovered = this.recoverStaleApproval(current, approvalId, actor, "approved", now);
      return await this.resumeQueuedSteering(recovered);
    }
    const action = current.actionRequests.find((entry) => entry.id === pending.actionId);
    if (action === undefined || action.kind !== "host_action" || action.action !== pending.action) {
      throw new SessionError("APPROVAL_CONFLICT", "Approval action request is inconsistent");
    }
    const workspaceRoot = this.actionWorkspaceRoot(current);
    const authorization = await this.hostActions.authorize({
      sessionId: current.id,
      repository: current.repository,
      action: pending.action,
      summary: pending.summary,
      ...(pending.payload === undefined ? {} : { payload: structuredClone(pending.payload) }),
      actor,
      ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
      ...this.actionEnvironmentConfig(),
    });
    if (!authorization.allowed) {
      const result = this.buildHostActionResult({
        stored: action,
        status: "denied",
        dryRun: true,
        reason: authorization.reason ?? "AUTHORIZATION_DENIED",
        approvalId: pending.id,
        approvalDecision: "approved",
        decidedBy: actor,
        decidedAt: now,
        createdAt: now,
      });
      const updated = this.store.update(current.id, (session) => {
        if (
          session.status !== "waiting_for_approval" ||
          session.pendingApproval?.id !== pending.id ||
          session.pendingApproval.claim !== undefined
        ) {
          throw new SessionError("APPROVAL_CONFLICT", "Pending approval changed");
        }
        const appended = appendActionResult(session.actionResults, result);
        return {
          ...session,
          status: "blocked",
          pendingQuestion: undefined,
          pendingApproval: undefined,
          actionResults: appended.items,
          historyTruncated: session.historyTruncated || appended.truncated,
          error: { code: "HOST_ACTION_DENIED", message: "Host action denied by policy" },
          updatedAt: now,
        };
      });
      return await this.resumeQueuedSteering(updated);
    }
    const idempotencyKey = hostActionIdempotencyKey({
      sessionId: current.id,
      repository: current.repository,
      action: pending.action,
      ...(pending.payload === undefined ? {} : { payload: structuredClone(pending.payload) }),
    });
    let shouldExecute = false;
    const claimed = this.store.update(current.id, (session) => {
      if (session.status !== "waiting_for_approval" || session.pendingApproval?.id !== pending.id) {
        throw new SessionError("APPROVAL_CONFLICT", "Pending approval changed");
      }
      if (session.pendingApproval.claim !== undefined) {
        throw new SessionError("APPROVAL_CONFLICT", "Approval action is already in progress");
      }
      const existingEntry = session.actionLedger.find(
        (entry) => entry.idempotencyKey === idempotencyKey,
      );
      if (existingEntry !== undefined) {
        const inFlight = existingEntry.status === "in_flight";
        const status: HostActionResult["status"] =
          existingEntry.status === "in_flight" ? "failed" : existingEntry.status;
        const reason = inFlight ? "ACTION_IN_FLIGHT" : existingEntry.reason;
        const dryRun = inFlight
          ? false
          : (existingEntry.dryRun ?? existingEntry.status === "dry_run");
        const output = inFlight ? undefined : existingEntry.output;
        const result = this.buildHostActionResult({
          stored: action,
          status,
          dryRun,
          ...(reason === undefined ? {} : { reason }),
          approvalId: pending.id,
          approvalDecision: "approved",
          decidedBy: actor,
          decidedAt: now,
          idempotencyKey,
          ...(output === undefined ? {} : { output }),
          ...(inFlight ? {} : { replayed: true }),
          createdAt: now,
        });
        const ledger = inFlight
          ? session.actionLedger.map((entry) =>
              entry.idempotencyKey === idempotencyKey
                ? { ...entry, status: "failed" as const, reason: "ACTION_IN_FLIGHT", dryRun: false }
                : entry,
            )
          : session.actionLedger;
        const failed = result.status === "failed";
        const appended = appendActionResult(session.actionResults, result);
        return {
          ...session,
          status: failed ? "blocked" : "done",
          pendingQuestion: undefined,
          pendingApproval: undefined,
          actionResults: appended.items,
          actionLedger: ledger,
          historyTruncated: session.historyTruncated || appended.truncated,
          error: failed
            ? { code: reason ?? "HOST_ACTION_FAILED", message: "Host action failed" }
            : undefined,
          updatedAt: now,
        };
      }
      if (session.actionLedger.length >= MAX_ACTION_LEDGER_ENTRIES) {
        const result = this.buildHostActionResult({
          stored: action,
          status: "failed",
          dryRun: true,
          reason: "ACTION_LEDGER_FULL",
          approvalId: pending.id,
          approvalDecision: "approved",
          decidedBy: actor,
          decidedAt: now,
          idempotencyKey,
          createdAt: now,
        });
        const appended = appendActionResult(session.actionResults, result);
        return {
          ...session,
          status: "blocked",
          pendingQuestion: undefined,
          pendingApproval: undefined,
          actionResults: appended.items,
          historyTruncated: session.historyTruncated || appended.truncated,
          error: { code: "ACTION_LEDGER_FULL", message: "Host action failed" },
          updatedAt: now,
        };
      }
      shouldExecute = true;
      return {
        ...session,
        pendingApproval: {
          ...session.pendingApproval,
          claim: { actor, claimedAt: now, idempotencyKey },
        },
        actionLedger: [
          ...session.actionLedger,
          {
            idempotencyKey,
            turn: action.turn,
            action: pending.action,
            status: "in_flight",
            createdAt: now,
          },
        ],
        updatedAt: now,
      };
    });
    if (!shouldExecute) {
      return await this.resumeQueuedSteering(claimed);
    }
    const executed = await this.executeHostAction(
      claimed,
      action,
      pending.payload,
      { approvalId: pending.id, actor, decidedAt: now, claimedAt: now, idempotencyKey },
      now,
      workspaceRoot,
    );
    return await this.resumeQueuedSteering(executed);
  }

  /** Denies one pending host action without executing the adapter. */
  async deny(
    sessionId: string,
    approvalId: string,
    options: ApprovalDecisionOptions = {},
  ): Promise<SessionRecord> {
    const actor = this.resolveActor(options);
    const current = this.store.load(sessionId);
    assertStateDirOutsideRepository(this.store.stateDir, current.repository);
    const decided = current.actionResults.find(
      (result): result is HostActionResult =>
        result.kind === "host_action" && result.approvalId === approvalId,
    );
    if (decided !== undefined) {
      if (decided.approvalDecision === "denied" && decided.decidedBy === actor) {
        return current;
      }
      throw new SessionError(
        "APPROVAL_CONFLICT",
        "Approval decision conflicts with an existing decision",
      );
    }
    if (
      current.status !== "waiting_for_approval" ||
      current.pendingApproval === undefined ||
      current.pendingApproval.id !== approvalId
    ) {
      throw new SessionError("APPROVAL_CONFLICT", "Unknown or stale approval");
    }
    const pending = current.pendingApproval;
    const now = this.clock().toISOString();
    if (pending.claim !== undefined) {
      if (!isClaimExpired(pending.claim, this.clock().getTime())) {
        throw new SessionError("APPROVAL_CONFLICT", "Approval action is already in progress");
      }
      const recovered = this.recoverStaleApproval(current, approvalId, actor, "denied", now);
      return await this.resumeQueuedSteering(recovered);
    }
    const action = current.actionRequests.find((entry) => entry.id === pending.actionId);
    if (action === undefined || action.kind !== "host_action" || action.action !== pending.action) {
      throw new SessionError("APPROVAL_CONFLICT", "Approval action request is inconsistent");
    }
    const result = this.buildHostActionResult({
      stored: action,
      status: "denied",
      dryRun: true,
      reason: "APPROVAL_DENIED",
      approvalId: pending.id,
      approvalDecision: "denied",
      decidedBy: actor,
      decidedAt: now,
      createdAt: now,
    });
    const updated = this.store.update(current.id, (session) => {
      if (
        session.status !== "waiting_for_approval" ||
        session.pendingApproval?.id !== pending.id ||
        session.pendingApproval.claim !== undefined
      ) {
        throw new SessionError("APPROVAL_CONFLICT", "Pending approval changed");
      }
      const appended = appendActionResult(session.actionResults, result);
      return {
        ...session,
        status: "done",
        pendingQuestion: undefined,
        pendingApproval: undefined,
        actionResults: appended.items,
        historyTruncated: session.historyTruncated || appended.truncated,
        error: undefined,
        updatedAt: now,
      };
    });
    return await this.resumeQueuedSteering(updated);
  }

  private recoverStaleApproval(
    session: SessionRecord,
    approvalId: string,
    actor: string,
    decision: "approved" | "denied",
    now: string,
  ): SessionRecord {
    return this.store.update(session.id, (existing) => {
      if (
        existing.status !== "waiting_for_approval" ||
        existing.pendingApproval?.id !== approvalId ||
        existing.pendingApproval.claim === undefined ||
        !isClaimExpired(existing.pendingApproval.claim, this.clock().getTime())
      ) {
        throw new SessionError("APPROVAL_CONFLICT", "Pending approval changed");
      }
      const pending = existing.pendingApproval;
      const claim = existing.pendingApproval.claim;
      if (claim === undefined) {
        throw new SessionError("APPROVAL_CONFLICT", "Pending approval changed");
      }
      const action = existing.actionRequests.find((entry) => entry.id === pending.actionId);
      if (
        action === undefined ||
        action.kind !== "host_action" ||
        action.action !== pending.action
      ) {
        throw new SessionError("APPROVAL_CONFLICT", "Approval action request is inconsistent");
      }
      const claimKey = claim.idempotencyKey;
      const ledger =
        claimKey === undefined
          ? existing.actionLedger
          : existing.actionLedger.map((entry) =>
              entry.idempotencyKey === claimKey && entry.status === "in_flight"
                ? {
                    ...entry,
                    status: "failed" as const,
                    reason: "APPROVAL_CLAIM_EXPIRED",
                    dryRun: false,
                  }
                : entry,
            );
      const result = this.buildHostActionResult({
        stored: action,
        status: "failed",
        dryRun: false,
        reason: "APPROVAL_CLAIM_EXPIRED",
        approvalId: pending.id,
        approvalDecision: decision,
        decidedBy: actor,
        decidedAt: now,
        ...(claimKey === undefined ? {} : { idempotencyKey: claimKey }),
        createdAt: now,
      });
      const appended = appendActionResult(existing.actionResults, result);
      return {
        ...existing,
        status: "blocked",
        pendingQuestion: undefined,
        pendingApproval: undefined,
        actionResults: appended.items,
        actionLedger: ledger,
        historyTruncated: existing.historyTruncated || appended.truncated,
        error: { code: "APPROVAL_CLAIM_EXPIRED", message: "Approval action claim expired" },
        updatedAt: now,
      };
    });
  }

  /** Queues a steering message for a running session or resumes a waiting/blocked one. */
  async steer(sessionId: string, message: string): Promise<SessionRecord> {
    const parsedMessage = SteeringMessageTextSchema.safeParse(message);
    if (!parsedMessage.success) {
      throw new SessionError(
        "INVALID_MESSAGE",
        `Invalid steering message: ${formatSchemaIssues(parsedMessage.error)}`,
      );
    }
    const current = this.store.load(sessionId);
    assertStateDirOutsideRepository(this.store.stateDir, current.repository);
    if (
      current.status !== "running" &&
      current.status !== "waiting_for_answer" &&
      current.status !== "waiting_for_approval" &&
      current.status !== "blocked" &&
      current.status !== "done"
    ) {
      throw new SessionError(
        "INVALID_TRANSITION",
        `Cannot steer session ${current.id} in status ${current.status}`,
      );
    }
    const now = this.clock().toISOString();
    const queued = this.store.update(sessionId, (session) => {
      if (
        session.status !== "running" &&
        session.status !== "waiting_for_answer" &&
        session.status !== "waiting_for_approval" &&
        session.status !== "blocked" &&
        session.status !== "done"
      ) {
        throw new SessionError(
          "INVALID_TRANSITION",
          `Cannot steer session ${session.id} in status ${session.status}`,
        );
      }
      if (session.steeringQueue.length >= MAX_STEERING_QUEUE) {
        throw new SessionError("STEERING_QUEUE_FULL", "Steering queue is full");
      }
      return {
        ...session,
        steeringQueue: [...session.steeringQueue, { text: parsedMessage.data, createdAt: now }],
        updatedAt: now,
      };
    });
    if (queued.status === "running" || queued.status === "waiting_for_approval") {
      return queued;
    }
    const pendingQuestion = queued.pendingQuestion?.text;
    const steered = this.startSteeringTurn(queued, now, pendingQuestion, [
      "waiting_for_answer",
      "blocked",
      "done",
    ]);
    if (steered === undefined) return queued;
    return await this.runTurnLoop(steered.session, steered.context);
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
    if (
      current.status === "running" ||
      current.status === "waiting_for_answer" ||
      current.status === "waiting_for_approval" ||
      current.status === "blocked"
    ) {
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

  private resolveActor(options: ApprovalDecisionOptions): string {
    const parsed = HostActorSchema.safeParse(options.actor ?? "host");
    if (!parsed.success) {
      throw new SessionError("INVALID_OPTIONS", "Invalid approval actor");
    }
    return parsed.data;
  }

  private buildHostActionResult(input: {
    stored: StoredActionRequest;
    status: HostActionResult["status"];
    dryRun: boolean;
    reason?: string;
    approvalId?: string;
    approvalDecision?: "approved" | "denied";
    decidedBy?: string;
    decidedAt?: string;
    idempotencyKey?: string;
    output?: HostActionPayload;
    replayed?: boolean;
    createdAt: string;
  }): HostActionResult {
    const action = input.stored.action;
    if (action === undefined) {
      throw new SessionError("INVALID_ACTION", "Host action request is missing an action name");
    }
    return {
      id: input.stored.id.replace(/^act_/, "res_"),
      actionId: input.stored.id,
      turn: input.stored.turn,
      dryRun: input.dryRun,
      kind: "host_action",
      action,
      summary: input.stored.summary,
      status: input.status,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
      ...(input.approvalId === undefined ? {} : { approvalId: input.approvalId }),
      ...(input.approvalDecision === undefined ? {} : { approvalDecision: input.approvalDecision }),
      ...(input.decidedBy === undefined ? {} : { decidedBy: input.decidedBy }),
      ...(input.decidedAt === undefined ? {} : { decidedAt: input.decidedAt }),
      ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
      ...(input.output === undefined ? {} : { output: structuredClone(input.output) }),
      ...(input.replayed === undefined ? {} : { replayed: input.replayed }),
      createdAt: input.createdAt,
    };
  }

  private async handleHostActionRequest(
    session: SessionRecord,
    action: { action: string; summary: string; payload?: HostActionPayload },
    stored: StoredActionRequest,
    now: string,
    workspaceRoot?: string,
  ): Promise<SessionRecord> {
    const authorization = await this.hostActions.authorize({
      sessionId: session.id,
      repository: session.repository,
      action: action.action,
      summary: action.summary,
      ...(action.payload === undefined ? {} : { payload: structuredClone(action.payload) }),
      ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
      ...this.actionEnvironmentConfig(),
    });
    const latest = this.store.load(session.id);
    if (latest.status === "stopped") return latest;
    if (latest.status !== "running" || latest.turnCount !== session.turnCount) {
      throw new SessionError("STATE_CONFLICT", "Session changed concurrently during host action");
    }
    if (!authorization.allowed) {
      const result = this.buildHostActionResult({
        stored,
        status: "denied",
        dryRun: true,
        reason: authorization.reason ?? "ACTION_NOT_ALLOWED",
        createdAt: now,
      });
      return this.store.update(session.id, (existing) => {
        if (existing.status !== "running" || existing.turnCount !== session.turnCount) {
          throw new SessionError(
            "STATE_CONFLICT",
            "Session changed concurrently during host action",
          );
        }
        const appended = appendActionResult(existing.actionResults, result);
        return {
          ...existing,
          status: "blocked",
          pendingQuestion: undefined,
          pendingApproval: undefined,
          actionResults: appended.items,
          historyTruncated: existing.historyTruncated || appended.truncated,
          error: { code: "HOST_ACTION_DENIED", message: "Host action denied by policy" },
          updatedAt: now,
        };
      });
    }
    if (authorization.approvalRequired) {
      const approvalId = `apr_${stored.id.replace(/^act_/, "")}`;
      return this.store.update(session.id, (existing) => {
        if (existing.status !== "running" || existing.turnCount !== session.turnCount) {
          throw new SessionError(
            "STATE_CONFLICT",
            "Session changed concurrently during host action",
          );
        }
        return {
          ...existing,
          status: "waiting_for_approval",
          pendingQuestion: undefined,
          pendingApproval: {
            id: approvalId,
            actionId: stored.id,
            action: action.action,
            summary: action.summary,
            ...(action.payload === undefined ? {} : { payload: structuredClone(action.payload) }),
            requestedAt: now,
          },
          error: undefined,
          updatedAt: now,
        };
      });
    }
    return await this.executeHostAction(
      session,
      stored,
      action.payload,
      undefined,
      now,
      workspaceRoot,
    );
  }

  private async executeHostAction(
    session: SessionRecord,
    stored: StoredActionRequest,
    payload: HostActionPayload | undefined,
    approval:
      | {
          approvalId: string;
          actor: string;
          decidedAt: string;
          claimedAt: string;
          idempotencyKey: string;
        }
      | undefined,
    now: string,
    workspaceRoot?: string,
  ): Promise<SessionRecord> {
    const action = stored.action;
    if (action === undefined) {
      throw new SessionError("INVALID_ACTION", "Host action request is missing an action name");
    }
    const idempotencyKey =
      approval?.idempotencyKey ??
      hostActionIdempotencyKey({
        sessionId: session.id,
        repository: session.repository,
        action,
        ...(payload === undefined ? {} : { payload: structuredClone(payload) }),
      });
    let latest = this.store.load(session.id);
    if (approval !== undefined) {
      const claim = latest.pendingApproval?.claim;
      if (
        latest.status !== "waiting_for_approval" ||
        latest.pendingApproval?.id !== approval.approvalId ||
        claim?.actor !== approval.actor ||
        claim?.claimedAt !== approval.claimedAt ||
        claim?.idempotencyKey !== idempotencyKey
      ) {
        throw new SessionError("APPROVAL_CONFLICT", "Pending approval changed");
      }
      const entry = latest.actionLedger.find(
        (candidate) => candidate.idempotencyKey === idempotencyKey,
      );
      if (entry === undefined || entry.status !== "in_flight") {
        throw new SessionError("APPROVAL_CONFLICT", "Approval in-flight entry is missing");
      }
    }
    let resultStatus: HostActionResult["status"] | undefined;
    let reason: string | undefined;
    let output: HostActionPayload | undefined;
    let dryRun = false;
    let replayed = false;
    let shouldExecute = false;
    let finalizedFailure = false;
    if (approval === undefined) {
      const existingEntry = latest.actionLedger.find(
        (entry) => entry.idempotencyKey === idempotencyKey,
      );
      if (existingEntry !== undefined) {
        if (existingEntry.status === "in_flight") {
          resultStatus = "failed";
          reason = "ACTION_IN_FLIGHT";
          dryRun = false;
          finalizedFailure = true;
        } else {
          resultStatus = existingEntry.status;
          reason = existingEntry.reason;
          output = existingEntry.output;
          dryRun = existingEntry.dryRun ?? existingEntry.status === "dry_run";
          replayed = true;
        }
      } else if (latest.actionLedger.length >= MAX_ACTION_LEDGER_ENTRIES) {
        resultStatus = "failed";
        reason = "ACTION_LEDGER_FULL";
        dryRun = true;
      } else {
        const prepared = this.store.update(latest.id, (existing) => {
          if (existing.status === "stopped") return existing;
          if (existing.status !== "running" || existing.turnCount !== session.turnCount) {
            throw new SessionError(
              "STATE_CONFLICT",
              "Session changed concurrently during host action",
            );
          }
          if (
            existing.actionLedger.some((entry) => entry.idempotencyKey === idempotencyKey) ||
            existing.actionLedger.length >= MAX_ACTION_LEDGER_ENTRIES
          ) {
            throw new SessionError(
              "STATE_CONFLICT",
              "Session changed concurrently during host action",
            );
          }
          return {
            ...existing,
            actionLedger: [
              ...existing.actionLedger,
              {
                idempotencyKey,
                turn: stored.turn,
                action,
                status: "in_flight",
                createdAt: now,
              },
            ],
            updatedAt: now,
          };
        });
        if (prepared.status === "stopped") return prepared;
        latest = prepared;
        shouldExecute = true;
      }
    } else {
      shouldExecute = true;
    }
    if (shouldExecute) {
      const execution = await this.hostActions.execute({
        sessionId: latest.id,
        repository: latest.repository,
        action,
        summary: stored.summary,
        ...(payload === undefined ? {} : { payload: structuredClone(payload) }),
        idempotencyKey,
        ...(approval === undefined ? {} : { actor: approval.actor }),
        ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
        ...this.actionEnvironmentConfig(),
      });
      resultStatus = execution.status;
      reason = execution.reason;
      output = execution.output;
      dryRun = !execution.remoteAttempted;
    }
    if (resultStatus === undefined) {
      throw new SessionError("STATE_CONFLICT", "Host action result was not determined");
    }
    if (finalizedFailure) {
      resultStatus = "failed";
    }
    const finalStatus: HostActionResult["status"] = resultStatus;
    const result = this.buildHostActionResult({
      stored,
      status: finalStatus,
      dryRun,
      ...(reason === undefined ? {} : { reason }),
      ...(approval === undefined
        ? {}
        : {
            approvalId: approval.approvalId,
            approvalDecision: "approved",
            decidedBy: approval.actor,
            decidedAt: approval.decidedAt,
          }),
      idempotencyKey,
      ...(output === undefined ? {} : { output }),
      ...(replayed ? { replayed: true } : {}),
      createdAt: now,
    });
    const finalReason = reason;
    const finalOutput = output;
    const finalDryRun = dryRun;
    const didExecute = shouldExecute;
    const wasReplayed = replayed;
    return this.store.update(latest.id, (existing) => {
      const entryIndex = existing.actionLedger.findIndex(
        (entry) => entry.idempotencyKey === idempotencyKey,
      );
      const existingEntry = entryIndex === -1 ? undefined : existing.actionLedger[entryIndex];
      const pendingMatches =
        approval === undefined ||
        (existing.status === "waiting_for_approval" &&
          existing.pendingApproval?.id === approval.approvalId &&
          existing.pendingApproval.claim?.actor === approval.actor &&
          existing.pendingApproval.claim?.claimedAt === approval.claimedAt &&
          existing.pendingApproval.claim?.idempotencyKey === idempotencyKey);
      let actionLedger = existing.actionLedger;
      if (!wasReplayed && existingEntry !== undefined && (didExecute || finalizedFailure)) {
        const ledgerStatus: "dry_run" | "executed" | "failed" =
          finalStatus === "failed" ? "failed" : finalStatus === "dry_run" ? "dry_run" : "executed";
        actionLedger = existing.actionLedger.map((entry, index) =>
          index === entryIndex
            ? {
                idempotencyKey: entry.idempotencyKey,
                turn: entry.turn,
                action: entry.action,
                status: ledgerStatus,
                ...(finalReason === undefined ? {} : { reason: finalReason }),
                ...(finalOutput === undefined ? {} : { output: structuredClone(finalOutput) }),
                dryRun: finalDryRun,
                createdAt: entry.createdAt,
              }
            : entry,
        );
      }
      if (approval !== undefined && !pendingMatches) {
        return { ...existing, actionLedger, updatedAt: now };
      }
      const appended = appendActionResult(existing.actionResults, result);
      const failed = result.status === "failed";
      const stopped = existing.status === "stopped";
      return {
        ...existing,
        status: stopped ? "stopped" : failed ? "blocked" : "done",
        pendingQuestion: undefined,
        pendingApproval: undefined,
        actionResults: appended.items,
        actionLedger,
        historyTruncated: existing.historyTruncated || appended.truncated,
        error:
          !stopped && failed
            ? { code: result.reason ?? "HOST_ACTION_FAILED", message: "Host action failed" }
            : undefined,
        updatedAt: now,
      };
    });
  }

  private commitActiveTurn(
    sessionId: string,
    expectedTurn: number,
    updater: (current: SessionRecord) => SessionRecord,
  ): SessionRecord {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const latest = this.store.load(sessionId);
      if (latest.status === "stopped") return latest;
      if (latest.status !== "running" || latest.turnCount !== expectedTurn) {
        throw new SessionError(
          "STATE_CONFLICT",
          "Session changed concurrently during an active turn",
        );
      }
      try {
        return this.store.updateIfRevision(sessionId, latest.revision, (existing) => {
          if (existing.status === "stopped") return existing;
          if (existing.status !== "running" || existing.turnCount !== expectedTurn) {
            throw new SessionError(
              "STATE_CONFLICT",
              "Session changed concurrently during an active turn",
            );
          }
          return updater(existing);
        });
      } catch (error) {
        if (error instanceof SessionError && error.code === "STATE_CONFLICT" && attempt < 2) {
          continue;
        }
        if (error instanceof SessionError && error.code === "STATE_CONFLICT") {
          const latestAfter = this.store.load(sessionId);
          if (latestAfter.status === "stopped") return latestAfter;
        }
        throw error;
      }
    }
    throw new SessionError("STATE_CONFLICT", "Session changed concurrently during an active turn");
  }

  private startSteeringTurn(
    session: SessionRecord,
    now: string,
    pendingQuestion: string | undefined,
    allowedStatuses: readonly SessionStatus[] = [
      "running",
      "waiting_for_answer",
      "waiting_for_approval",
      "blocked",
      "done",
    ],
    expectedTurn?: number,
  ): { session: SessionRecord; context: TurnContext } | undefined {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const latest = this.store.load(session.id);
      if (latest.status === "stopped") return undefined;
      if (latest.steeringQueue.length === 0) return undefined;
      if (!allowedStatuses.includes(latest.status)) {
        throw new SessionError("STATE_CONFLICT", "Session state changed before steering turn");
      }
      if (
        latest.status === "running" &&
        expectedTurn !== undefined &&
        latest.turnCount !== expectedTurn
      ) {
        throw new SessionError("STATE_CONFLICT", "Another turn is already running");
      }
      const batchEntries: SteeringQueueEntry[] = [];
      let text = "";
      for (const entry of latest.steeringQueue.slice(0, MAX_STEERING_BATCH)) {
        const next = text === "" ? entry.text : `${text}\n\n${entry.text}`;
        if (text !== "" && next.length > MAX_MESSAGE_CHARS) break;
        batchEntries.push(entry);
        text = next;
      }
      if (batchEntries.length === 0) return undefined;
      const nextTurn = latest.turnCount + 1;
      const effectiveMaxTurns = Math.min(latest.maxTurns, this.maxTurns);
      if (nextTurn > effectiveMaxTurns) {
        this.failSessionForTurnLimit(latest.id, effectiveMaxTurns, latest.turnCount);
        throw new SessionError(
          "TURN_LIMIT",
          `Session ${latest.id} reached the turn limit (${effectiveMaxTurns})`,
        );
      }
      const historyForRuntime = structuredClone(latest.messages);
      const steerMessage: SessionMessage = {
        id: `msg_${nextTurn}_user`,
        role: "user",
        kind: "steer",
        text,
        turn: nextTurn,
        createdAt: now,
      };
      try {
        const updated = this.store.updateIfRevision(latest.id, latest.revision, (existing) => {
          const appended = appendMessage(existing.messages, steerMessage);
          return {
            ...existing,
            status: "running",
            turnCount: nextTurn,
            messages: appended.items,
            historyTruncated: existing.historyTruncated || appended.truncated,
            steeringQueue: existing.steeringQueue.slice(batchEntries.length),
            pendingQuestion: undefined,
            pendingApproval: undefined,
            error: undefined,
            updatedAt: now,
          };
        });
        return {
          session: updated,
          context: {
            history: historyForRuntime,
            ...(pendingQuestion === undefined ? {} : { pendingQuestion }),
            userMessage: text,
          },
        };
      } catch (error) {
        if (error instanceof SessionError && error.code === "STATE_CONFLICT" && attempt < 2) {
          continue;
        }
        throw error;
      }
    }
    throw new SessionError("STATE_CONFLICT", "Session changed concurrently during steering");
  }

  private async resumeQueuedSteering(session: SessionRecord): Promise<SessionRecord> {
    if (session.steeringQueue.length === 0) return session;
    const steered = this.startSteeringTurn(session, this.clock().toISOString(), undefined, [
      "done",
      "blocked",
    ]);
    if (steered === undefined) return session;
    return await this.runTurnLoop(steered.session, steered.context);
  }

  private async finalizeOrSteer(
    session: SessionRecord,
    envelope: TurnEnvelope,
    updatedAt: string,
  ): Promise<SessionRecord> {
    const beforeFinalize = this.store.load(session.id);
    if (beforeFinalize.status === "stopped") return beforeFinalize;
    const steered = this.startSteeringTurn(
      session,
      updatedAt,
      envelope.question?.text,
      session.status === "running" ? ["running"] : ["blocked", "done", "waiting_for_answer"],
      session.status === "running" ? session.turnCount : undefined,
    );
    if (steered !== undefined) {
      return await this.runTurnLoop(steered.session, steered.context);
    }
    const finalized = this.finalizeEnvelope(session, envelope, updatedAt);
    if (finalized.status === "stopped") return finalized;
    const late = this.startSteeringTurn(finalized, updatedAt, envelope.question?.text, [
      "done",
      "waiting_for_answer",
      "blocked",
    ]);
    if (late !== undefined) {
      return await this.runTurnLoop(late.session, late.context);
    }
    return finalized;
  }

  private actionWorkspaceRoot(session: SessionRecord): string | undefined {
    try {
      return this.resolveSessionWorkspace(session);
    } catch {
      return undefined;
    }
  }

  private actionEnvironmentConfig(): { environmentConfig?: EnvironmentConfig } {
    return this.environmentConfig === undefined
      ? {}
      : { environmentConfig: structuredClone(this.environmentConfig) };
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
        const latest = this.store.load(session.id);
        if (latest.status === "stopped") {
          throw new SessionError("RUNTIME_ERROR", error.message);
        }
        if (latest.status !== "running" || latest.turnCount !== session.turnCount) {
          throw new SessionError(
            "STATE_CONFLICT",
            "Session changed concurrently during an active turn",
          );
        }
        this.failSession(session.id, error.code, error.message, session.turnCount);
        throw new SessionError("RUNTIME_ERROR", error.message);
      }
      const message = "Agent runtime failed";
      const latest = this.store.load(session.id);
      if (latest.status === "stopped") {
        throw new SessionError("RUNTIME_ERROR", message);
      }
      if (latest.status !== "running" || latest.turnCount !== session.turnCount) {
        throw new SessionError(
          "STATE_CONFLICT",
          "Session changed concurrently during an active turn",
        );
      }
      this.failSession(session.id, "RUNTIME_ERROR", message, session.turnCount);
      throw new SessionError("RUNTIME_ERROR", message);
    }
    const parsed = TurnEnvelopeSchema.safeParse(raw);
    if (!parsed.success) {
      const message = "Agent returned an invalid turn envelope";
      const latest = this.store.load(session.id);
      if (latest.status === "stopped") {
        throw new SessionError("INVALID_TURN", message);
      }
      if (latest.status !== "running" || latest.turnCount !== session.turnCount) {
        throw new SessionError(
          "STATE_CONFLICT",
          "Session changed concurrently during an active turn",
        );
      }
      this.failSession(session.id, "INVALID_TURN", message, session.turnCount);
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
      let envelope: TurnEnvelope;
      try {
        envelope = await this.invokeRuntimeTurn(current, context, workspaceRoot);
      } catch (error) {
        const latest = this.store.load(current.id);
        if (latest.status === "stopped") return latest;
        throw error;
      }
      const latest = this.store.load(current.id);
      if (latest.status === "stopped") return latest;
      if (latest.status !== "running" || latest.turnCount !== current.turnCount) {
        throw new SessionError(
          "STATE_CONFLICT",
          "Session changed concurrently during an active turn",
        );
      }
      current = latest;
      const requests = envelope.actionRequests ?? [];
      const publishRequests = requests.filter((action) => action.kind === "publish_change");
      if (publishRequests.length > 1) {
        const message = "At most one publish_change action is allowed per turn";
        this.failSession(current.id, "INVALID_ACTION", message, current.turnCount);
        throw new SessionError("INVALID_ACTION", message);
      }
      const hostRequests = requests.filter((action) => action.kind === "host_action");
      if (hostRequests.length > 1 || (hostRequests.length === 1 && requests.length > 1)) {
        const message = "host_action must be the only action request in a turn";
        this.failSession(current.id, "INVALID_ACTION", message, current.turnCount);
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
      const storedActions: StoredActionRequest[] = requests.map((action, index) => ({
        id: `act_${current.turnCount}_${index}`,
        turn: current.turnCount,
        kind: action.kind,
        summary: action.summary,
        ...(action.kind === "propose_split" && action.items !== undefined
          ? { items: structuredClone(action.items) }
          : {}),
        ...(action.kind === "host_action" ? { action: action.action } : {}),
        ...(action.kind === "host_action" && action.payload !== undefined
          ? { payload: structuredClone(action.payload) }
          : {}),
        createdAt: now,
      }));
      current = this.commitActiveTurn(current.id, current.turnCount, (existing) => {
        const messageAppend = appendMessage(existing.messages, assistant);
        const actionAppend = appendActions(existing.actionRequests, storedActions);
        return {
          ...existing,
          status: "running",
          messages: messageAppend.items,
          actionRequests: actionAppend.items,
          historyTruncated:
            existing.historyTruncated || messageAppend.truncated || actionAppend.truncated,
          pendingQuestion: undefined,
          error: undefined,
          updatedAt: now,
        };
      });
      if (current.status === "stopped") return current;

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
        if (current.status === "stopped") return current;
      }

      const hostActionIndex = requests.findIndex((action) => action.kind === "host_action");
      if (hostActionIndex !== -1) {
        const hostAction = requests[hostActionIndex];
        const hostStored = storedActions[hostActionIndex];
        if (hostAction?.kind === "host_action" && hostStored !== undefined) {
          const afterHost = await this.handleHostActionRequest(
            current,
            hostAction,
            hostStored,
            now,
            workspaceRoot,
          );
          if (afterHost.status === "done" && afterHost.error === undefined) {
            return await this.finalizeOrSteer(afterHost, envelope, now);
          }
          if (afterHost.status === "blocked" && afterHost.steeringQueue.length > 0) {
            return await this.finalizeOrSteer(afterHost, envelope, now);
          }
          return afterHost;
        }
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
        return await this.finalizeOrSteer(current, envelope, now);
      }
      const publishAction = requests[publishIndex];
      const publishStored = storedActions[publishIndex];
      if (publishAction?.kind !== "publish_change" || publishStored === undefined) {
        return await this.finalizeOrSteer(current, envelope, now);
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
      const afterChecks = this.store.load(current.id);
      if (afterChecks.status === "stopped") return afterChecks;
      if (afterChecks.status !== "running" || afterChecks.turnCount !== current.turnCount) {
        throw new SessionError(
          "STATE_CONFLICT",
          "Session changed concurrently during an active turn",
        );
      }
      current = afterChecks;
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
        return await this.finalizeOrSteer(current, envelope, now);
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
        return await this.finalizeOrSteer(current, envelope, now);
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
        current = this.commitActiveTurn(current.id, current.turnCount, (existing) => {
          const appended = appendMessage(existing.messages, repairMessage);
          return {
            ...existing,
            status: "running",
            turnCount: nextTurn,
            messages: appended.items,
            historyTruncated: existing.historyTruncated || appended.truncated,
            pendingQuestion: undefined,
            error: undefined,
            updatedAt: repairNow,
          };
        });
        if (current.status === "stopped") return current;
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
      return await this.finalizeOrSteer(current, envelope, now);
    }
  }

  private addActionResult(
    session: SessionRecord,
    result: ActionResult,
    updatedAt: string,
  ): SessionRecord {
    return this.commitActiveTurn(session.id, session.turnCount, (existing) => {
      const appended = appendActionResult(existing.actionResults, result);
      return {
        ...existing,
        actionResults: appended.items,
        historyTruncated: existing.historyTruncated || appended.truncated,
        updatedAt,
      };
    });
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
    return this.store.update(session.id, (existing) => {
      if (existing.status === "stopped") return existing;
      if (existing.status !== "running" && existing.status !== "done") {
        throw new SessionError(
          "STATE_CONFLICT",
          "Session changed concurrently during an active turn",
        );
      }
      return {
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
      };
    });
  }

  private failSessionForTurnLimit(
    sessionId: string,
    maxTurns: number,
    expectedTurn: number,
  ): SessionRecord {
    const updatedAt = this.clock().toISOString();
    return this.store.update(sessionId, (session) => {
      if (session.status === "stopped" || session.turnCount !== expectedTurn) return session;
      return {
        ...session,
        status: "failed",
        pendingQuestion: undefined,
        pendingApproval: undefined,
        steeringQueue: [],
        error: { code: "TURN_LIMIT", message: `Turn limit reached (${maxTurns})` },
        updatedAt,
      };
    });
  }

  private failSession(
    sessionId: string,
    code: string,
    message: string,
    expectedTurn?: number,
  ): SessionRecord {
    const updatedAt = this.clock().toISOString();
    return this.store.update(sessionId, (session) => {
      if (session.status === "stopped" || session.status !== "running") return session;
      if (expectedTurn !== undefined && session.turnCount !== expectedTurn) return session;
      return {
        ...session,
        status: "failed",
        pendingQuestion: undefined,
        pendingApproval: undefined,
        error: { code, message },
        updatedAt,
      };
    });
  }
}
