import { z } from "zod";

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

/** Session lifecycle statuses supported by the P0.2 walking skeleton. */
export const SessionStatusSchema = z.enum([
  "running",
  "waiting_for_answer",
  "done",
  "failed",
  "stopped",
]);
/** Lifecycle status stored on a persisted session. */
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

/** Request source values accepted by the local runner skeleton. */
export const RequestSourceSchema = z.enum(["local", "fixture"]);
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

/** A dry-run action request the agent may include in a turn envelope. */
export const ActionRequestSchema = z
  .strictObject({
    kind: z.enum(["publish_change", "propose_split"]),
    summary: z
      .string()
      .min(1)
      .max(MAX_ACTION_SUMMARY_CHARS)
      .refine(nonBlank, { message: "Action summary must not be blank" }),
  })
  .strict();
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
    kind: z.enum(["request", "follow_up", "message"]),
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
    kind: z.enum(["publish_change", "propose_split"]),
    summary: z.string().min(1).max(MAX_ACTION_SUMMARY_CHARS),
    createdAt: IsoDateSchema,
  })
  .strict();
/** Stored action request record. */
export type StoredActionRequest = z.infer<typeof StoredActionRequestSchema>;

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
    turnCount: z.number().int().min(1).max(MAX_TURNS_LIMIT),
    maxTurns: z.number().int().min(1).max(MAX_TURNS_LIMIT),
    messages: z.array(SessionMessageSchema).max(MAX_HISTORY_MESSAGES),
    pendingQuestion: PendingQuestionSchema.optional(),
    actionRequests: z.array(StoredActionRequestSchema).max(MAX_ACTION_REQUESTS),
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
    if (session.status === "failed" && session.error === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["error"],
        message: "Failed sessions require an error record",
      });
    }
    if (session.status !== "failed" && session.error !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["error"],
        message: "Only failed sessions may have an error record",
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
