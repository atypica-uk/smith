import { z } from "zod";
import {
  ActionLedgerEntrySchema,
  HostActionNameSchema,
  HostActionPayloadSchema,
  HostActionResultSchema,
  HostActionRequestSchema,
  MAX_ACTION_LEDGER_ENTRIES,
  MAX_STEERING_QUEUE,
  PendingApprovalSchema,
  SteeringQueueEntrySchema,
} from "../actions/schemas.js";
import { CommandResultSchema, WorkspaceStateSchema } from "../environment/schemas.js";

/** Version of the persisted session record schema. */
export const SESSION_SCHEMA_VERSION = 1;

/** Maximum length of a free-form request text. */
export const MAX_REQUEST_CHARS = 16_000;

/** Maximum length of a free-form message or follow-up text. */
export const MAX_MESSAGE_CHARS = 16_000;

/** Maximum length of a pending question text. */
export const MAX_QUESTION_CHARS = 4_000;

/** Maximum length of an action request summary. */
export const MAX_ACTION_SUMMARY_CHARS = 2_000;

/** Maximum action requests accepted in one turn envelope. */
export const MAX_ACTIONS_PER_TURN = 8;

/** Maximum stored action requests per session. */
export const MAX_ACTION_REQUESTS = 32;

/** Maximum stored dry-run action results per session. */
export const MAX_ACTION_RESULTS = 8;

/** Maximum configured repair attempts per publish-change action. */
export const MAX_REPAIR_ATTEMPTS_LIMIT = 5;

/** Maximum total attempts for one publish-change action. */
export const MAX_ACTION_ATTEMPTS_LIMIT = MAX_REPAIR_ATTEMPTS_LIMIT + 1;

/** Maximum structured items accepted in a split proposal. */
export const MAX_SPLIT_ITEMS = 16;

const MAX_SPLIT_ITEM_TITLE_CHARS = 200;
const MAX_SPLIT_ITEM_DETAILS_CHARS = 1_000;

/** Maximum messages kept in session history. */
export const MAX_HISTORY_MESSAGES = 32;

/** Maximum metadata entries on a request record. */
export const MAX_METADATA_ENTRIES = 16;

/** Maximum length of a metadata value. */
export const MAX_METADATA_VALUE_CHARS = 512;

/** Maximum repository reference or path length. */
export const MAX_REPOSITORY_CHARS = 1_024;

/** Default maximum turns per session. */
export const DEFAULT_MAX_TURNS = 8;

/** Maximum configurable turns per session. */
export const MAX_TURNS_LIMIT = 32;

/** Maximum serialized session file size in bytes. */
export const MAX_SESSION_FILE_BYTES = 2_000_000;

/** Maximum scripted runtime fixture file size in bytes. */
export const MAX_SCRIPT_FILE_BYTES = 2_000_000;

const nonBlank = (value: string): boolean => value.trim().length > 0;

const IsoDateSchema = z.iso.datetime();

/** Session lifecycle statuses supported by the durable session harness. */
export const SessionStatusSchema = z.enum([
  "running",
  "waiting_for_answer",
  "waiting_for_approval",
  "blocked",
  "done",
  "failed",
  "stopped",
]);
/** Lifecycle status stored on a persisted session. */
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

/** Request sources accepted by local, fixture and GitHub event runners. */
export const RequestSourceSchema = z.enum(["local", "fixture", "github"]);
/** Source of a free-form request record. */
export type RequestSource = z.infer<typeof RequestSourceSchema>;

/** Bounded string metadata attached to a free-form request. */
export const RequestMetadataSchema = z
  .record(z.string().min(1).max(64), z.string().max(MAX_METADATA_VALUE_CHARS))
  .refine((value) => Object.keys(value).length <= MAX_METADATA_ENTRIES, {
    message: `Metadata must have at most ${MAX_METADATA_ENTRIES} entries`,
  });
/** Bounded string metadata attached to a free-form request. */
export type RequestMetadata = z.infer<typeof RequestMetadataSchema>;

/** Free-form request record accepted by the session harness. */
export const RequestRecordSchema = z
  .strictObject({
    source: RequestSourceSchema,
    text: z
      .string()
      .min(1)
      .max(MAX_REQUEST_CHARS)
      .refine(nonBlank, { message: "Request text must not be blank" }),
    repository: z
      .string()
      .min(1)
      .max(MAX_REPOSITORY_CHARS)
      .refine(nonBlank, { message: "Repository must not be blank" }),
    metadata: RequestMetadataSchema.optional(),
  })
  .strict();
/** Validated free-form request record. */
export type RequestRecord = z.infer<typeof RequestRecordSchema>;

const ActionSummarySchema = z
  .string()
  .min(1)
  .max(MAX_ACTION_SUMMARY_CHARS)
  .refine(nonBlank, { message: "Action summary must not be blank" });

/** One bounded item in a structured split proposal. */
export const SplitProposalItemSchema = z
  .strictObject({
    title: z
      .string()
      .min(1)
      .max(MAX_SPLIT_ITEM_TITLE_CHARS)
      .refine(nonBlank, { message: "Split item title must not be blank" }),
    details: z
      .string()
      .min(1)
      .max(MAX_SPLIT_ITEM_DETAILS_CHARS)
      .refine(nonBlank, { message: "Split item details must not be blank" })
      .optional(),
  })
  .strict();
/** Validated structured split proposal item. */
export type SplitProposalItem = z.infer<typeof SplitProposalItemSchema>;

/** A dry-run action request the agent may include in a turn envelope. */
export const ActionRequestSchema = z.discriminatedUnion("kind", [
  z
    .strictObject({
      kind: z.literal("publish_change"),
      summary: ActionSummarySchema,
    })
    .strict(),
  z
    .strictObject({
      kind: z.literal("propose_split"),
      summary: ActionSummarySchema,
      items: z.array(SplitProposalItemSchema).max(MAX_SPLIT_ITEMS).optional(),
    })
    .strict(),
  HostActionRequestSchema,
]);
/** Validated dry-run action request from a turn envelope. */
export type ActionRequest = z.infer<typeof ActionRequestSchema>;

/** Optional clarifying question recorded by the host for a waiting session. */
export const QuestionSchema = z
  .strictObject({
    text: z
      .string()
      .min(1)
      .max(MAX_QUESTION_CHARS)
      .refine(nonBlank, { message: "Question text must not be blank" }),
  })
  .strict();
/** Validated clarifying question from a turn envelope. */
export type Question = z.infer<typeof QuestionSchema>;

/** Turn envelope returned by a runtime adapter and validated by the host. */
export const TurnEnvelopeSchema = z
  .strictObject({
    message: z
      .string()
      .min(1)
      .max(MAX_MESSAGE_CHARS)
      .refine(nonBlank, { message: "Message must not be blank" }),
    question: QuestionSchema.optional(),
    actionRequests: z.array(ActionRequestSchema).max(MAX_ACTIONS_PER_TURN).optional(),
  })
  .strict();
/** Validated agent turn envelope. */
export type TurnEnvelope = z.infer<typeof TurnEnvelopeSchema>;

/** Free-form follow-up message text validated before resuming a session. */
export const MessageTextSchema = z
  .string()
  .min(1)
  .max(MAX_MESSAGE_CHARS)
  .refine(nonBlank, { message: "Message text must not be blank" });

/** Identifier schema for persisted sessions. */
export const SessionIdSchema = z
  .string()
  .regex(/^ses_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

/** Bounded transcript message stored in a session record. */
export const SessionMessageSchema = z
  .strictObject({
    id: z.string().regex(/^msg_[0-9]+_(user|assistant)$/),
    role: z.enum(["user", "assistant"]),
    kind: z.enum(["request", "follow_up", "steer", "repair_feedback", "message"]),
    text: z.string().min(1).max(MAX_MESSAGE_CHARS),
    turn: z.number().int().min(1).max(MAX_TURNS_LIMIT),
    createdAt: IsoDateSchema,
  })
  .strict();
/** Stored transcript message record. */
export type SessionMessage = z.infer<typeof SessionMessageSchema>;

/** Pending question reference stored on a waiting session. */
export const PendingQuestionSchema = z
  .strictObject({
    turn: z.number().int().min(1).max(MAX_TURNS_LIMIT),
    text: z.string().min(1).max(MAX_QUESTION_CHARS),
    askedAt: IsoDateSchema,
  })
  .strict();
/** Stored pending question reference. */
export type PendingQuestion = z.infer<typeof PendingQuestionSchema>;

/** Stored action request metadata recorded in a session record. */
export const StoredActionRequestSchema = z
  .strictObject({
    id: z.string().regex(/^act_[0-9]+_[0-9]+$/),
    turn: z.number().int().min(1).max(MAX_TURNS_LIMIT),
    kind: z.enum(["publish_change", "propose_split", "host_action"]),
    summary: z.string().min(1).max(MAX_ACTION_SUMMARY_CHARS),
    items: z.array(SplitProposalItemSchema).max(MAX_SPLIT_ITEMS).optional(),
    action: HostActionNameSchema.optional(),
    payload: HostActionPayloadSchema.optional(),
    createdAt: IsoDateSchema,
  })
  .strict()
  .superRefine((request, ctx) => {
    if (request.kind === "host_action" && request.action === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["action"],
        message: "Host action requests require an action name",
      });
    }
    if (
      request.kind !== "host_action" &&
      (request.action !== undefined || request.payload !== undefined)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["action"],
        message: "Only host action requests may carry action/payload fields",
      });
    }
    if (request.kind !== "propose_split" && request.items !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["items"],
        message: "Only split proposals may carry items",
      });
    }
  });
/** Stored action request record. */
export type StoredActionRequest = z.infer<typeof StoredActionRequestSchema>;

const ActionResultBaseShape = {
  id: z.string().regex(/^res_[0-9]+_[0-9]+$/),
  actionId: z.string().regex(/^act_[0-9]+_[0-9]+$/),
  turn: z.number().int().min(1).max(MAX_TURNS_LIMIT),
  dryRun: z.literal(true),
  summary: z.string().min(1).max(MAX_ACTION_SUMMARY_CHARS),
  createdAt: IsoDateSchema,
};

/** Persisted dry-run result for a publish-change action. */
export const PublishActionResultSchema = z
  .strictObject({
    ...ActionResultBaseShape,
    kind: z.literal("publish_change"),
    status: z.enum(["ready", "blocked"]),
    attempts: z.number().int().min(1).max(MAX_ACTION_ATTEMPTS_LIMIT),
    checks: z.array(CommandResultSchema).max(32),
    workspace: WorkspaceStateSchema.optional(),
    reason: z
      .enum([
        "no_environment",
        "no_checks",
        "no_workspace",
        "workspace_capture_failed",
        "checks_failed",
        "turn_limit",
      ])
      .optional(),
  })
  .strict()
  .superRefine((result, ctx) => {
    if (result.status === "blocked" && result.reason === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["reason"],
        message: "Blocked publish results require a reason",
      });
    }
    if (result.status === "ready" && result.reason !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["reason"],
        message: "Ready publish results must not include a reason",
      });
    }
  });
/** Validated persisted publish-change action result. */
export type PublishActionResult = z.infer<typeof PublishActionResultSchema>;

const SplitProposalSchema = z
  .strictObject({
    summary: ActionSummarySchema,
    items: z.array(SplitProposalItemSchema).max(MAX_SPLIT_ITEMS).optional(),
  })
  .strict();

/** Persisted dry-run structured result for a propose-split action. */
export const SplitActionResultSchema = z
  .strictObject({
    ...ActionResultBaseShape,
    kind: z.literal("propose_split"),
    status: z.literal("recorded"),
    proposal: SplitProposalSchema,
  })
  .strict();
/** Validated persisted split-proposal action result. */
export type SplitActionResult = z.infer<typeof SplitActionResultSchema>;

/** Persisted dry-run action result union. */
export const ActionResultSchema = z.discriminatedUnion("kind", [
  PublishActionResultSchema,
  SplitActionResultSchema,
  HostActionResultSchema,
]);
/** Validated persisted dry-run action result. */
export type ActionResult = z.infer<typeof ActionResultSchema>;

/** Safe error record persisted when a session fails closed. */
export const SessionErrorRecordSchema = z
  .strictObject({
    code: z.string().min(1).max(64),
    message: z.string().min(1).max(1_000),
  })
  .strict();
/** Safe persisted failure record. */
export type SessionErrorRecord = z.infer<typeof SessionErrorRecordSchema>;

/** Strict persisted session record schema. */
export const SessionRecordSchema = z
  .strictObject({
    version: z.literal(SESSION_SCHEMA_VERSION),
    id: SessionIdSchema,
    status: SessionStatusSchema,
    repository: z.string().min(1).max(MAX_REPOSITORY_CHARS),
    source: RequestSourceSchema,
    metadata: RequestMetadataSchema.optional(),
    workspacePath: z.string().min(1).max(MAX_REPOSITORY_CHARS).optional(),
    turnCount: z.number().int().min(1).max(MAX_TURNS_LIMIT),
    maxTurns: z.number().int().min(1).max(MAX_TURNS_LIMIT),
    messages: z.array(SessionMessageSchema).max(MAX_HISTORY_MESSAGES),
    revision: z.number().int().min(0).default(0),
    steeringQueue: z.array(SteeringQueueEntrySchema).max(MAX_STEERING_QUEUE).default([]),
    pendingQuestion: PendingQuestionSchema.optional(),
    pendingApproval: PendingApprovalSchema.optional(),
    actionRequests: z.array(StoredActionRequestSchema).max(MAX_ACTION_REQUESTS),
    actionResults: z.array(ActionResultSchema).max(MAX_ACTION_RESULTS).default([]),
    actionLedger: z.array(ActionLedgerEntrySchema).max(MAX_ACTION_LEDGER_ENTRIES).default([]),
    historyTruncated: z.boolean(),
    error: SessionErrorRecordSchema.optional(),
    createdAt: IsoDateSchema,
    updatedAt: IsoDateSchema,
  })
  .strict()
  .superRefine((session, ctx) => {
    if (session.status === "waiting_for_answer" && session.pendingQuestion === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["pendingQuestion"],
        message: "Waiting sessions require a pending question",
      });
    }
    if (session.status !== "waiting_for_answer" && session.pendingQuestion !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["pendingQuestion"],
        message: "Only waiting sessions may have a pending question",
      });
    }
    if (session.status === "waiting_for_approval" && session.pendingApproval === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["pendingApproval"],
        message: "Waiting-for-approval sessions require a pending approval",
      });
    }
    if (session.status !== "waiting_for_approval" && session.pendingApproval !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["pendingApproval"],
        message: "Only waiting-for-approval sessions may have a pending approval",
      });
    }
    if (session.status === "failed" && session.error === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["error"],
        message: "Failed sessions require an error record",
      });
    }
    if (
      session.status !== "failed" &&
      session.status !== "blocked" &&
      session.error !== undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["error"],
        message: "Only failed or blocked sessions may have an error record",
      });
    }
    if (session.turnCount > session.maxTurns) {
      ctx.addIssue({
        code: "custom",
        path: ["turnCount"],
        message: "Turn count exceeds session maxTurns",
      });
    }
    session.messages.forEach((message, index) => {
      if (message.turn > session.turnCount) {
        ctx.addIssue({
          code: "custom",
          path: ["messages", index, "turn"],
          message: "Message turn exceeds session turn count",
        });
      }
    });
    if (session.pendingQuestion !== undefined && session.pendingQuestion.turn > session.turnCount) {
      ctx.addIssue({
        code: "custom",
        path: ["pendingQuestion", "turn"],
        message: "Pending question turn exceeds session turn count",
      });
    }
    session.actionRequests.forEach((action, index) => {
      if (action.turn > session.turnCount) {
        ctx.addIssue({
          code: "custom",
          path: ["actionRequests", index, "turn"],
          message: "Action request turn exceeds session turn count",
        });
      }
    });
    session.actionResults.forEach((result, index) => {
      if (result.turn > session.turnCount) {
        ctx.addIssue({
          code: "custom",
          path: ["actionResults", index, "turn"],
          message: "Action result turn exceeds session turn count",
        });
      }
    });
  });
/** Strict persisted session record. */
export type SessionRecord = z.infer<typeof SessionRecordSchema>;

/** Formats Zod issues without echoing untrusted input values. */
export function formatSchemaIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 3)
    .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "root"}: ${issue.message}`)
    .join("; ");
}
