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
import { SessionError } from "./errors.js";
import {
  formatSchemaIssues,
  MAX_HISTORY_MESSAGES,
  MAX_ACTION_REQUESTS,
  MAX_TURNS_LIMIT,
  DEFAULT_MAX_TURNS,
  MessageTextSchema,
  RequestRecordSchema,
  TurnEnvelopeSchema,
  type RequestRecord,
  type SessionMessage,
  type SessionRecord,
  type StoredActionRequest,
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

/** Options for constructing the session harness. */
export interface SessionHarnessOptions {
  store: SessionStore;
  runtime: AgentRuntime;
  maxTurns?: number;
  clock?: () => Date;
  capabilities?: SessionCapabilityOptions;
}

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
 * pending questions and host-owned lifecycle transitions.
 */
export class SessionHarness {
  readonly store: SessionStore;
  readonly runtime: AgentRuntime;
  readonly maxTurns: number;
  private readonly clock: () => Date;
  private readonly skills: SkillRegistry;
  private readonly tools: ToolRegistry;
  private readonly policy: CapabilityPolicy;
  private readonly workspaceRoot: string | undefined;
  private readonly audit: CapabilityAuditHook | undefined;

  constructor(options: SessionHarnessOptions) {
    const maxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS;
    if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > MAX_TURNS_LIMIT) {
      throw new SessionError(
        "INVALID_OPTIONS",
        `maxTurns must be an integer between 1 and ${MAX_TURNS_LIMIT}`,
      );
    }
    this.store = options.store;
    this.runtime = options.runtime;
    this.maxTurns = maxTurns;
    this.clock = options.clock ?? (() => new Date());
    const capabilities = options.capabilities ?? {};
    this.skills = capabilities.skills ?? createBuiltinSkillRegistry();
    this.tools =
      capabilities.tools ??
      (capabilities.workspaceRoot === undefined ? new ToolRegistry() : createBuiltinToolRegistry());
    this.policy = validateCapabilityPolicy(capabilities.policy ?? {});
    this.workspaceRoot = normalizeWorkspaceRoot(capabilities.workspaceRoot);
    this.audit = capabilities.audit;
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
    const session = this.store.create({ ...parsed.data, repository }, { maxTurns: this.maxTurns });
    return await this.executeTurn(session, {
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
    return await this.executeTurn(running, {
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

  private async executeTurn(
    session: SessionRecord,
    context: {
      history: SessionMessage[];
      pendingQuestion?: string;
      userMessage: string;
    },
  ): Promise<SessionRecord> {
    const capabilities = new CapabilityScope({
      skills: this.skills,
      tools: this.tools,
      policy: this.policy,
      ...(this.workspaceRoot === undefined ? {} : { workspaceRoot: this.workspaceRoot }),
      sessionId: session.id,
      turn: session.turnCount,
      ...(this.audit === undefined ? {} : { audit: this.audit }),
    });
    const input: SessionTurnInput = {
      sessionId: session.id,
      repository: session.repository,
      turn: session.turnCount,
      source: session.source,
      ...(session.metadata === undefined ? {} : { metadata: structuredClone(session.metadata) }),
      history: structuredClone(context.history),
      ...(context.pendingQuestion === undefined
        ? {}
        : { pendingQuestion: context.pendingQuestion }),
      userMessage: context.userMessage,
      skills: capabilities.skillCatalog(),
      tools: capabilities.toolCatalog(),
    };
    let raw: unknown;
    try {
      raw = await this.runtime.runTurn(input, capabilities);
    } catch {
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
    const envelope = parsed.data;
    const now = this.clock().toISOString();
    const assistant: SessionMessage = {
      id: `msg_${session.turnCount}_assistant`,
      role: "assistant",
      kind: "message",
      text: envelope.message,
      turn: session.turnCount,
      createdAt: now,
    };
    const messageAppend = appendMessage(session.messages, assistant);
    const storedActions: StoredActionRequest[] = (envelope.actionRequests ?? []).map(
      (action, index) => ({
        id: `act_${session.turnCount}_${index}`,
        turn: session.turnCount,
        kind: action.kind,
        summary: action.summary,
        createdAt: now,
      }),
    );
    const actionAppend = appendActions(session.actionRequests, storedActions);
    const waiting = envelope.question !== undefined;
    const next: SessionRecord = {
      ...session,
      status: waiting ? "waiting_for_answer" : "done",
      messages: messageAppend.items,
      actionRequests: actionAppend.items,
      historyTruncated:
        session.historyTruncated || messageAppend.truncated || actionAppend.truncated,
      pendingQuestion: waiting
        ? {
            turn: session.turnCount,
            text: envelope.question?.text ?? "",
            askedAt: now,
          }
        : undefined,
      error: undefined,
      updatedAt: now,
    };
    return this.store.update(session.id, () => next);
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
