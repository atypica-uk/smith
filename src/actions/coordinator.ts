import { createHash } from "node:crypto";
import {
  HostActionOutputSchema,
  normalizeHostActionReason,
  type HostActionPayload,
} from "./schemas.js";

/** Context supplied to host action authorization policy hooks. */
export interface HostActionPolicyContext {
  sessionId: string;
  repository: string;
  action: string;
  summary: string;
  payload?: HostActionPayload;
  actor?: string;
}

/** Policy decision returned by a host action authorization hook. */
export interface HostActionAuthorization {
  allowed: boolean;
  approvalRequired?: boolean;
  reason?: string;
}

/** Host-supplied authorization policy for generic host actions. */
export interface HostActionPolicy {
  allowedActions?: readonly string[];
  deniedActions?: readonly string[];
  approvalRequired?: boolean;
  authorize?: (
    context: HostActionPolicyContext,
  ) => HostActionAuthorization | Promise<HostActionAuthorization>;
}

/** Request passed to a host action execution adapter after approval. */
export interface HostActionAdapterRequest {
  sessionId: string;
  repository: string;
  action: string;
  summary: string;
  payload?: HostActionPayload;
  idempotencyKey: string;
  actor?: string;
}

/** Adapter result for one executed host action. */
export interface HostActionAdapterResult {
  output?: HostActionPayload;
}

/** Host-supplied adapter that performs one approved host action. */
export interface HostActionAdapter {
  execute(
    input: HostActionAdapterRequest,
  ): HostActionAdapterResult | Promise<HostActionAdapterResult>;
}

/** Options for constructing a host action coordinator. */
export interface HostActionCoordinatorOptions {
  policy?: HostActionPolicy;
  adapter?: HostActionAdapter;
  dryRun?: boolean;
}

/** Result of authorizing a host action request. */
export interface HostActionAuthorizationResult {
  allowed: boolean;
  approvalRequired: boolean;
  reason?: string;
}

/** Result of executing (or dry-running) one approved host action. */
export interface HostActionExecutionResult {
  status: "dry_run" | "executed" | "failed";
  reason?: string;
  output?: HostActionPayload;
  remoteAttempted: boolean;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

/** Computes the deterministic host action idempotency key for a request. */
export function hostActionIdempotencyKey(input: {
  sessionId: string;
  repository: string;
  action: string;
  payload?: HostActionPayload;
}): string {
  const canonical = canonicalJson({
    action: input.action,
    payload: input.payload ?? {},
    repository: input.repository,
    sessionId: input.sessionId,
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Coordinates host-side generic actions: fail-closed policy/authorization,
 * approval decisions owned by the host and bounded execution through an
 * optional adapter (dry-run by default).
 */
export class HostActionCoordinator {
  private readonly policy: HostActionPolicy;
  private readonly adapter: HostActionAdapter | undefined;
  readonly dryRun: boolean;

  constructor(options: HostActionCoordinatorOptions = {}) {
    this.policy = options.policy ?? {};
    this.adapter = options.adapter;
    if (options.dryRun !== undefined && typeof options.dryRun !== "boolean") {
      throw new TypeError("dryRun must be a boolean");
    }
    this.dryRun = options.dryRun ?? true;
  }

  /** Authorizes a host action request against allow/deny lists and hooks. */
  async authorize(context: HostActionPolicyContext): Promise<HostActionAuthorizationResult> {
    const denied = this.policy.deniedActions ?? [];
    if (denied.includes(context.action)) {
      return { allowed: false, approvalRequired: false, reason: "ACTION_DENIED" };
    }
    const allowed = this.policy.allowedActions;
    if (allowed !== undefined && !allowed.includes(context.action)) {
      return { allowed: false, approvalRequired: false, reason: "ACTION_NOT_ALLOWED" };
    }
    if (this.policy.authorize === undefined) {
      if (allowed === undefined) {
        return { allowed: false, approvalRequired: false, reason: "ACTION_NOT_ALLOWED" };
      }
      return {
        allowed: true,
        approvalRequired: this.policy.approvalRequired ?? true,
      };
    }
    let decision: HostActionAuthorization;
    try {
      decision = await this.policy.authorize(context);
    } catch {
      return { allowed: false, approvalRequired: false, reason: "AUTHORIZATION_ERROR" };
    }
    if (
      typeof decision !== "object" ||
      decision === null ||
      typeof decision.allowed !== "boolean"
    ) {
      return { allowed: false, approvalRequired: false, reason: "AUTHORIZATION_ERROR" };
    }
    if (!decision.allowed) {
      return {
        allowed: false,
        approvalRequired: false,
        reason: normalizeHostActionReason(decision.reason, "AUTHORIZATION_DENIED"),
      };
    }
    return {
      allowed: true,
      approvalRequired:
        typeof decision.approvalRequired === "boolean"
          ? decision.approvalRequired
          : (this.policy.approvalRequired ?? true),
    };
  }

  /** Executes one host-approved action adapter call; dry-run never calls the adapter. */
  async execute(input: HostActionAdapterRequest): Promise<HostActionExecutionResult> {
    if (this.dryRun) {
      return { status: "dry_run", remoteAttempted: false };
    }
    if (this.adapter === undefined) {
      return { status: "failed", reason: "ADAPTER_UNAVAILABLE", remoteAttempted: false };
    }
    let raw: unknown;
    try {
      raw = await this.adapter.execute({
        ...input,
        payload: input.payload === undefined ? undefined : structuredClone(input.payload),
      });
    } catch {
      return { status: "failed", reason: "ADAPTER_FAILED", remoteAttempted: true };
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return { status: "failed", reason: "INVALID_ADAPTER_OUTPUT", remoteAttempted: true };
    }
    const output = (raw as { output?: unknown }).output;
    if (output !== undefined) {
      const parsed = HostActionOutputSchema.safeParse(output);
      if (!parsed.success) {
        return { status: "failed", reason: "INVALID_ADAPTER_OUTPUT", remoteAttempted: true };
      }
      return {
        status: "executed",
        output: structuredClone(parsed.data),
        remoteAttempted: true,
      };
    }
    return { status: "executed", remoteAttempted: true };
  }
}
