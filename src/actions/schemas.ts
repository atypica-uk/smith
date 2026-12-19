import { z } from "zod";

/** Maximum serialized UTF-8 bytes accepted for one host action payload. */
export const MAX_HOST_ACTION_PAYLOAD_BYTES = 8_192;

/** Maximum serialized UTF-8 bytes accepted for one host action output. */
export const MAX_HOST_ACTION_OUTPUT_BYTES = 4_096;

/** Maximum bounded host action requests/ledger entries retained per session. */
export const MAX_ACTION_LEDGER_ENTRIES = 32;

/** Maximum steering messages retained in one session queue. */
export const MAX_STEERING_QUEUE = 8;

/** Maximum characters accepted for one steering message. */
export const MAX_STEERING_MESSAGE_CHARS = 4_000;

/** Maximum steering messages consumed by one model turn boundary. */
export const MAX_STEERING_BATCH = 4;

/** Age after which an unresolved approval claim may be recovered fail-closed. */
export const HOST_ACTION_CLAIM_TIMEOUT_MS = 30_000;

const nonBlank = (value: string): boolean => value.trim().length > 0;
const IsoDateSchema = z.iso.datetime();
const MAX_TURN = 64;

/** Validated action name accepted in a generic host action request. */
export const HostActionNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9_.-]*$/);

/** Validated host actor identifier used for approval decisions. */
export const HostActorSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.:@/-]*$/);

const SafeReasonSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Z0-9_]+$/);

const HostActionSummarySchema = z
  .string()
  .min(1)
  .max(2_000)
  .refine(nonBlank, { message: "Action summary must not be blank" });

/** A bounded JSON-compatible value accepted in host action payloads/outputs. */
export type HostActionJson =
  null | boolean | number | string | HostActionJson[] | { [key: string]: HostActionJson };

/** Validated bounded JSON object carried by a host action. */
export type HostActionPayload = { [key: string]: HostActionJson };

function isBoundedJsonObject(value: unknown, maxBytes: number): value is HostActionPayload {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  const seen = new Set<unknown>();
  let nodes = 0;
  const maxNodes = 256;
  const maxDepth = 8;
  while (stack.length > 0) {
    const entry = stack.pop();
    if (entry === undefined) break;
    const current = entry.value;
    nodes += 1;
    if (nodes > maxNodes || entry.depth > maxDepth) return false;
    if (
      current === null ||
      typeof current === "boolean" ||
      typeof current === "number" ||
      typeof current === "string"
    ) {
      if (typeof current === "number" && !Number.isFinite(current)) return false;
      if (typeof current === "string" && Buffer.byteLength(current, "utf8") > maxBytes) {
        return false;
      }
      continue;
    }
    if (typeof current !== "object" || seen.has(current)) return false;
    seen.add(current);
    if (Array.isArray(current)) {
      if (current.length > 32) return false;
      for (const item of current) stack.push({ value: item, depth: entry.depth + 1 });
      continue;
    }
    const prototype = Object.getPrototypeOf(current);
    if (prototype !== Object.prototype && prototype !== null) return false;
    const record = current as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length > 32) return false;
    for (const key of keys) {
      if (key.length === 0 || key.length > 64) return false;
      stack.push({ value: record[key], depth: entry.depth + 1 });
    }
  }
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === "string" && Buffer.byteLength(serialized, "utf8") <= maxBytes;
  } catch {
    return false;
  }
}

/** Strict bounded host action payload schema. */
export const HostActionPayloadSchema = z
  .record(z.string().min(1).max(64), z.unknown())
  .refine((value) => isBoundedJsonObject(value, MAX_HOST_ACTION_PAYLOAD_BYTES), {
    message: "Host action payload must be bounded JSON",
  });

/** Strict bounded host action output schema. */
export const HostActionOutputSchema = z
  .record(z.string().min(1).max(64), z.unknown())
  .refine((value) => isBoundedJsonObject(value, MAX_HOST_ACTION_OUTPUT_BYTES), {
    message: "Host action output must be bounded JSON",
  });

/** Agent-requested generic host action carried in a turn envelope. */
export const HostActionRequestSchema = z
  .strictObject({
    kind: z.literal("host_action"),
    action: HostActionNameSchema,
    summary: HostActionSummarySchema,
    payload: HostActionPayloadSchema.optional(),
  })
  .strict();
/** Validated host action request. */
export type HostActionRequest = z.infer<typeof HostActionRequestSchema>;

/** Pending host action approval record stored on a waiting session. */
export const PendingApprovalSchema = z
  .strictObject({
    id: z.string().regex(/^apr_[0-9]+_[0-9]+$/),
    actionId: z.string().regex(/^act_[0-9]+_[0-9]+$/),
    action: HostActionNameSchema,
    summary: HostActionSummarySchema,
    payload: HostActionPayloadSchema.optional(),
    requestedAt: IsoDateSchema,
    claim: z
      .strictObject({
        actor: HostActorSchema,
        claimedAt: IsoDateSchema,
        idempotencyKey: z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
/** Validated pending approval record. */
export type PendingApproval = z.infer<typeof PendingApprovalSchema>;

/** Persisted append-only idempotency ledger entry for one host action execution. */
export const ActionLedgerEntrySchema = z
  .strictObject({
    idempotencyKey: z.string().regex(/^[0-9a-f]{64}$/),
    turn: z.number().int().min(1).max(MAX_TURN),
    action: HostActionNameSchema,
    status: z.enum(["in_flight", "dry_run", "executed", "failed"]),
    reason: SafeReasonSchema.optional(),
    output: HostActionOutputSchema.optional(),
    dryRun: z.boolean().optional(),
    createdAt: IsoDateSchema,
  })
  .strict()
  .superRefine((entry, ctx) => {
    if (entry.status === "failed" && entry.reason === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["reason"],
        message: "Failed ledger entries require a reason",
      });
    }
  });
/** Validated action ledger entry. */
export type ActionLedgerEntry = z.infer<typeof ActionLedgerEntrySchema>;

/** Persisted result of one host action request. */
export const HostActionResultSchema = z
  .strictObject({
    id: z.string().regex(/^res_[0-9]+_[0-9]+$/),
    actionId: z.string().regex(/^act_[0-9]+_[0-9]+$/),
    turn: z.number().int().min(1).max(MAX_TURN),
    dryRun: z.boolean(),
    kind: z.literal("host_action"),
    action: HostActionNameSchema,
    summary: HostActionSummarySchema,
    status: z.enum(["denied", "dry_run", "executed", "failed"]),
    reason: SafeReasonSchema.optional(),
    approvalId: z
      .string()
      .regex(/^apr_[0-9]+_[0-9]+$/)
      .optional(),
    approvalDecision: z.enum(["approved", "denied"]).optional(),
    decidedBy: HostActorSchema.optional(),
    decidedAt: IsoDateSchema.optional(),
    idempotencyKey: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    output: HostActionOutputSchema.optional(),
    replayed: z.boolean().optional(),
    createdAt: IsoDateSchema,
  })
  .strict()
  .superRefine((result, ctx) => {
    if ((result.status === "denied" || result.status === "failed") && result.reason === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["reason"],
        message: "Denied or failed host action results require a reason",
      });
    }
    if (
      (result.status === "dry_run" || result.status === "executed") &&
      result.idempotencyKey === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["idempotencyKey"],
        message: "Executed host action results require an idempotency key",
      });
    }
    if (
      result.approvalDecision === undefined &&
      (result.decidedBy !== undefined || result.decidedAt !== undefined)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["approvalDecision"],
        message: "Decision metadata requires an approval decision",
      });
    }
  });
/** Validated persisted host action result. */
export type HostActionResult = z.infer<typeof HostActionResultSchema>;

/** Validated steering message text. */
export const SteeringMessageTextSchema = z
  .string()
  .min(1)
  .max(MAX_STEERING_MESSAGE_CHARS)
  .refine(nonBlank, { message: "Steering message must not be blank" });

/** One queued steering message stored on a session. */
export const SteeringQueueEntrySchema = z
  .strictObject({
    text: SteeringMessageTextSchema,
    createdAt: IsoDateSchema,
  })
  .strict();
/** Validated steering queue entry. */
export type SteeringQueueEntry = z.infer<typeof SteeringQueueEntrySchema>;

/** Sanitizes a host supplied denial/error reason to a safe result code. */
export function normalizeHostActionReason(reason: string | undefined, fallback: string): string {
  if (
    typeof reason === "string" &&
    reason.length > 0 &&
    reason.length <= 64 &&
    /^[A-Z0-9_]+$/.test(reason)
  ) {
    return reason;
  }
  return fallback;
}
