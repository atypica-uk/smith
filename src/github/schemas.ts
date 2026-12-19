import { z } from "zod";

/** Maximum repository name length accepted in GitHub boundaries. */
export const MAX_GITHUB_REPOSITORY_CHARS = 200;

/** Maximum GitHub actor/login length accepted in GitHub boundaries. */
export const MAX_GITHUB_LOGIN_CHARS = 64;

/** Maximum GitHub delivery id length accepted in GitHub boundaries. */
export const MAX_GITHUB_DELIVERY_ID_CHARS = 128;

/** Maximum GitHub title length accepted in event/context boundaries. */
export const MAX_GITHUB_TITLE_CHARS = 512;

/** Maximum GitHub event body length accepted from event input. */
export const MAX_GITHUB_EVENT_TEXT_CHARS = 10_000;

/** Maximum raw GitHub context body length accepted from fixture or HTTP input. */
export const MAX_GITHUB_CONTEXT_BODY_CHARS = 32_000;

/** Maximum comments retained in one bounded GitHub context response. */
export const MAX_GITHUB_CONTEXT_COMMENTS = 32;

/** Maximum characters returned by one read-only GitHub context tool. */
export const MAX_GITHUB_CONTEXT_OUTPUT_CHARS = 12_000;

/** Maximum URL length accepted in GitHub context records. */
export const MAX_GITHUB_URL_CHARS = 512;

/** Maximum entries per collection in a GitHub context fixture. */
export const MAX_GITHUB_FIXTURE_ENTRIES = 128;

/** Maximum repositories or actors allowed in one GitHub host policy. */
export const MAX_GITHUB_POLICY_ENTRIES = 64;

/** Maximum GitHub events or thread mappings retained by the durable route state. */
export const MAX_GITHUB_ROUTE_ENTRIES = 128;

/** Maximum characters accepted for one GitHub commit message summary. */
export const MAX_GITHUB_COMMIT_MESSAGE_CHARS = 1_000;

const nonBlank = (value: string): boolean => value.trim().length > 0;

const IsoDateSchema = z.iso.datetime();

/** Validated `owner/repo` GitHub repository name. */
export const GitHubRepositorySchema = z
  .string()
  .min(3)
  .max(MAX_GITHUB_REPOSITORY_CHARS)
  .superRefine((value, ctx) => {
    const parts = value.split("/");
    if (parts.length !== 2) {
      ctx.addIssue({ code: "custom", message: "Repository must be owner/name" });
      return;
    }
    for (const part of parts) {
      if (
        part.length === 0 ||
        part.length > 100 ||
        part === "." ||
        part === ".." ||
        !/^[A-Za-z0-9_.-]+$/.test(part)
      ) {
        ctx.addIssue({ code: "custom", message: "Invalid GitHub repository name" });
        return;
      }
    }
  });

/** Validated GitHub actor login. */
export const GitHubLoginSchema = z
  .string()
  .min(1)
  .max(MAX_GITHUB_LOGIN_CHARS)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*(?:\[bot\])?$/);

/** Validated GitHub delivery id. */
export const GitHubDeliveryIdSchema = z
  .string()
  .min(1)
  .max(MAX_GITHUB_DELIVERY_ID_CHARS)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/);

/** Validated positive GitHub issue/PR/comment number. */
export const GitHubNumberSchema = z.number().int().min(1).max(2_147_483_647);

/** Validated GitHub opaque identifier (comment/review/comment id). */
export const GitHubIdentifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/);

/** Validated bounded GitHub title. */
export const GitHubTitleSchema = z
  .string()
  .min(1)
  .max(MAX_GITHUB_TITLE_CHARS)
  .refine(nonBlank, { message: "Title must not be blank" })
  .refine((value) => !value.includes("\0"), { message: "Title must not contain NUL" });

/** Validated bounded GitHub event body text. */
export const GitHubEventTextSchema = z
  .string()
  .max(MAX_GITHUB_EVENT_TEXT_CHARS)
  .refine((value) => !value.includes("\0"), { message: "Event text must not contain NUL" });

/** Validated bounded GitHub context body text. */
export const GitHubContextBodySchema = z
  .string()
  .max(MAX_GITHUB_CONTEXT_BODY_CHARS)
  .refine((value) => !value.includes("\0"), { message: "Context body must not contain NUL" });

/** Validated bounded GitHub URL. */
export const GitHubUrlSchema = z
  .string()
  .max(MAX_GITHUB_URL_CHARS)
  .refine((value) => /^https?:\/\//.test(value) && !value.includes("\0"), {
    message: "URL must be an http(s) URL",
  });

/** Validated bounded GitHub ref name. */
export const GitHubRefSchema = z
  .string()
  .min(1)
  .max(200)
  .refine(
    (value) =>
      !value.includes("\0") &&
      !value.startsWith("/") &&
      !value.endsWith("/") &&
      !value.includes("//") &&
      !value.includes("..") &&
      !/\s/.test(value) &&
      /^[A-Za-z0-9._/-]+$/.test(value),
    { message: "Invalid GitHub ref" },
  );

/** Validated GitHub issue/PR thread reference. */
export const GitHubThreadSchema = z
  .strictObject({
    kind: z.enum(["issue", "pull_request"]),
    number: GitHubNumberSchema,
  })
  .strict();

/** Validated GitHub review state. */
export const GitHubReviewStateSchema = z.enum(["approved", "changes_requested", "commented"]);

/** Validated GitHub event action. */
export const GitHubEventActionSchema = z.enum([
  "opened",
  "created",
  "edited",
  "assigned",
  "unassigned",
  "closed",
  "reopened",
  "submitted",
  "dismissed",
]);

/** Strict GitHub-shaped event fixture/input accepted by event normalization. */
export const GitHubRawEventSchema = z
  .strictObject({
    deliveryId: GitHubDeliveryIdSchema,
    event: z.enum([
      "issues",
      "issue_comment",
      "mention",
      "pull_request_review",
      "pull_request_review_comment",
    ]),
    action: GitHubEventActionSchema,
    repository: GitHubRepositorySchema,
    actor: GitHubLoginSchema,
    thread: GitHubThreadSchema,
    title: GitHubTitleSchema.optional(),
    body: GitHubEventTextSchema.optional(),
    commentId: GitHubIdentifierSchema.optional(),
    reviewState: GitHubReviewStateSchema.optional(),
    createdAt: IsoDateSchema,
  })
  .strict()
  .superRefine((event, ctx) => {
    const issueAction = ["opened", "edited", "assigned", "unassigned", "closed", "reopened"];
    const commentAction = ["created", "edited"];
    const reviewAction = ["submitted", "dismissed", "edited"];
    if (event.event === "issues") {
      if (event.commentId !== undefined || event.reviewState !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["commentId"],
          message: "Issue events must not carry comment or review metadata",
        });
      }
      if (event.thread.kind !== "issue") {
        ctx.addIssue({
          code: "custom",
          path: ["thread", "kind"],
          message: "Issue events require an issue thread",
        });
      }
      if (!issueAction.includes(event.action)) {
        ctx.addIssue({
          code: "custom",
          path: ["action"],
          message: "Unsupported issue event action",
        });
      }
      if (
        (event.body === undefined || !nonBlank(event.body)) &&
        (event.title === undefined || !nonBlank(event.title))
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["body"],
          message: "Issue events require a title or body",
        });
      }
    } else if (event.event === "issue_comment") {
      if (event.reviewState !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["reviewState"],
          message: "Comment events must not carry review metadata",
        });
      }
      if (!commentAction.includes(event.action)) {
        ctx.addIssue({
          code: "custom",
          path: ["action"],
          message: "Unsupported comment event action",
        });
      }
      if (event.body === undefined || !nonBlank(event.body)) {
        ctx.addIssue({
          code: "custom",
          path: ["body"],
          message: "Comment events require a non-blank body",
        });
      }
      if (event.commentId === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["commentId"],
          message: "Comment events require a commentId",
        });
      }
    } else if (event.event === "mention") {
      if (event.reviewState !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["reviewState"],
          message: "Mention events must not carry review metadata",
        });
      }
      if (event.action !== "created") {
        ctx.addIssue({
          code: "custom",
          path: ["action"],
          message: "Mention events require action created",
        });
      }
      if (event.body === undefined || !nonBlank(event.body)) {
        ctx.addIssue({
          code: "custom",
          path: ["body"],
          message: "Mention events require a non-blank body",
        });
      }
    } else if (event.event === "pull_request_review") {
      if (event.commentId !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["commentId"],
          message: "Review events must not carry comment metadata",
        });
      }
      if (event.thread.kind !== "pull_request") {
        ctx.addIssue({
          code: "custom",
          path: ["thread", "kind"],
          message: "Pull request review events require a pull_request thread",
        });
      }
      if (!reviewAction.includes(event.action)) {
        ctx.addIssue({
          code: "custom",
          path: ["action"],
          message: "Unsupported review event action",
        });
      }
      if (event.reviewState === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["reviewState"],
          message: "Pull request review events require reviewState",
        });
      }
    } else {
      if (event.reviewState !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["reviewState"],
          message: "Review comment events must not carry review state",
        });
      }
      if (event.thread.kind !== "pull_request") {
        ctx.addIssue({
          code: "custom",
          path: ["thread", "kind"],
          message: "Pull request review comment events require a pull_request thread",
        });
      }
      if (!commentAction.includes(event.action)) {
        ctx.addIssue({
          code: "custom",
          path: ["action"],
          message: "Unsupported review comment event action",
        });
      }
      if (event.commentId === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["commentId"],
          message: "Pull request review comment events require a commentId",
        });
      }
      if (event.body === undefined || !nonBlank(event.body)) {
        ctx.addIssue({
          code: "custom",
          path: ["body"],
          message: "Pull request review comment events require a non-blank body",
        });
      }
    }
  });
/** Validated raw GitHub-shaped event input. */
export type GitHubRawEvent = z.infer<typeof GitHubRawEventSchema>;

/** Normalized bounded GitHub incoming event. */
export const GitHubIncomingEventSchema = z
  .strictObject({
    deliveryId: GitHubDeliveryIdSchema,
    rawEvent: z.enum([
      "issues",
      "issue_comment",
      "mention",
      "pull_request_review",
      "pull_request_review_comment",
    ]),
    kind: z.enum(["issue", "comment", "mention", "pull_request_review"]),
    action: GitHubEventActionSchema,
    repository: GitHubRepositorySchema,
    actor: GitHubLoginSchema,
    thread: z
      .strictObject({
        kind: z.enum(["issue", "pull_request"]),
        number: GitHubNumberSchema,
        key: z.string().min(3).max(300),
      })
      .strict(),
    title: GitHubTitleSchema.optional(),
    text: GitHubEventTextSchema,
    commentId: GitHubIdentifierSchema.optional(),
    reviewState: GitHubReviewStateSchema.optional(),
    createdAt: IsoDateSchema,
  })
  .strict();
/** Validated normalized GitHub incoming event. */
export type GitHubIncomingEvent = z.infer<typeof GitHubIncomingEventSchema>;

/** Strict bounded GitHub issue context record. */
export const GitHubIssueContextSchema = z
  .strictObject({
    repository: GitHubRepositorySchema,
    number: GitHubNumberSchema,
    title: GitHubTitleSchema,
    body: GitHubContextBodySchema,
    state: z.enum(["open", "closed"]),
    author: GitHubLoginSchema,
    updatedAt: IsoDateSchema,
    url: GitHubUrlSchema.optional(),
  })
  .strict();
/** Validated GitHub issue context record. */
export type GitHubIssueContext = z.infer<typeof GitHubIssueContextSchema>;

/** Strict bounded GitHub pull request context record. */
export const GitHubPullRequestContextSchema = z
  .strictObject({
    repository: GitHubRepositorySchema,
    number: GitHubNumberSchema,
    title: GitHubTitleSchema,
    body: GitHubContextBodySchema,
    state: z.enum(["open", "closed"]),
    draft: z.boolean(),
    author: GitHubLoginSchema,
    baseRef: GitHubRefSchema.optional(),
    headRef: GitHubRefSchema.optional(),
    updatedAt: IsoDateSchema,
    url: GitHubUrlSchema.optional(),
  })
  .strict();
/** Validated GitHub pull request context record. */
export type GitHubPullRequestContext = z.infer<typeof GitHubPullRequestContextSchema>;

/** Strict bounded GitHub comment record. */
export const GitHubCommentSchema = z
  .strictObject({
    id: GitHubIdentifierSchema,
    author: GitHubLoginSchema,
    body: GitHubContextBodySchema,
    createdAt: IsoDateSchema,
    url: GitHubUrlSchema.optional(),
  })
  .strict();
/** Validated GitHub comment record. */
export type GitHubComment = z.infer<typeof GitHubCommentSchema>;

/** Strict bounded GitHub comment list result. */
export const GitHubCommentsResultSchema = z
  .strictObject({
    comments: z.array(GitHubCommentSchema).max(MAX_GITHUB_CONTEXT_COMMENTS),
    truncated: z.boolean(),
  })
  .strict();
/** Validated GitHub comment list result. */
export type GitHubCommentsResult = z.infer<typeof GitHubCommentsResultSchema>;

/** Strict bounded GitHub repository-ref context record. */
export const GitHubRepoRefContextSchema = z
  .strictObject({
    repository: GitHubRepositorySchema,
    ref: GitHubRefSchema,
    sha: z.string().regex(/^[0-9a-f]{7,64}$/),
    message: z
      .string()
      .min(1)
      .max(MAX_GITHUB_COMMIT_MESSAGE_CHARS)
      .refine((value) => !value.includes("\0"), { message: "Commit message must not contain NUL" })
      .optional(),
    url: GitHubUrlSchema.optional(),
  })
  .strict();
/** Validated GitHub repository-ref context record. */
export type GitHubRepoRefContext = z.infer<typeof GitHubRepoRefContextSchema>;

/** Strict tool input for reading a GitHub issue. */
export const GitHubIssueToolInputSchema = z
  .strictObject({
    repository: GitHubRepositorySchema,
    number: GitHubNumberSchema,
  })
  .strict();
/** Validated GitHub issue tool input. */
export type GitHubIssueToolInput = z.infer<typeof GitHubIssueToolInputSchema>;

/** Strict tool input for reading a GitHub pull request. */
export const GitHubPullRequestToolInputSchema = z
  .strictObject({
    repository: GitHubRepositorySchema,
    number: GitHubNumberSchema,
  })
  .strict();
/** Validated GitHub pull request tool input. */
export type GitHubPullRequestToolInput = z.infer<typeof GitHubPullRequestToolInputSchema>;

/** Strict tool input for listing bounded GitHub issue/PR comments. */
export const GitHubCommentsToolInputSchema = z
  .strictObject({
    repository: GitHubRepositorySchema,
    number: GitHubNumberSchema,
    limit: z.number().int().min(1).max(MAX_GITHUB_CONTEXT_COMMENTS).optional(),
  })
  .strict();
/** Validated GitHub comments tool input. */
export type GitHubCommentsToolInput = z.infer<typeof GitHubCommentsToolInputSchema>;

/** Strict tool input for reading bounded GitHub repository-ref metadata. */
export const GitHubRepoRefToolInputSchema = z
  .strictObject({
    repository: GitHubRepositorySchema,
    ref: GitHubRefSchema,
  })
  .strict();
/** Validated GitHub repository-ref tool input. */
export type GitHubRepoRefToolInput = z.infer<typeof GitHubRepoRefToolInputSchema>;

const GitHubCommentsFixtureEntrySchema = z
  .strictObject({
    repository: GitHubRepositorySchema,
    number: GitHubNumberSchema,
    comments: z.array(GitHubCommentSchema).max(MAX_GITHUB_CONTEXT_COMMENTS),
  })
  .strict();

/** Strict bounded fixture input for the read-only GitHub context adapter. */
export const GitHubContextFixtureSchema = z
  .strictObject({
    version: z.literal(1),
    issues: z.array(GitHubIssueContextSchema).max(MAX_GITHUB_FIXTURE_ENTRIES).default([]),
    pullRequests: z
      .array(GitHubPullRequestContextSchema)
      .max(MAX_GITHUB_FIXTURE_ENTRIES)
      .default([]),
    comments: z.array(GitHubCommentsFixtureEntrySchema).max(MAX_GITHUB_FIXTURE_ENTRIES).default([]),
    refs: z.array(GitHubRepoRefContextSchema).max(MAX_GITHUB_FIXTURE_ENTRIES).default([]),
  })
  .strict()
  .superRefine((fixture, ctx) => {
    const seen = new Set<string>();
    const addUnique = (key: string, path: Array<string | number>) => {
      if (seen.has(key)) {
        ctx.addIssue({ code: "custom", path, message: "Duplicate GitHub fixture entry" });
        return;
      }
      seen.add(key);
    };
    fixture.issues.forEach((issue, index) => {
      addUnique(`issue:${issue.repository}#${issue.number}`, ["issues", index]);
    });
    fixture.pullRequests.forEach((pull, index) => {
      addUnique(`pull:${pull.repository}#${pull.number}`, ["pullRequests", index]);
    });
    fixture.comments.forEach((entry, index) => {
      addUnique(`comments:${entry.repository}#${entry.number}`, ["comments", index]);
    });
    fixture.refs.forEach((ref, index) => {
      addUnique(`ref:${ref.repository}@${ref.ref}`, ["refs", index]);
    });
  });
/** Validated GitHub context fixture. */
export type GitHubContextFixture = z.infer<typeof GitHubContextFixtureSchema>;

/** Validates a GitHub repository list for host policy configuration. */
export const GitHubRepositoryListSchema = z
  .array(GitHubRepositorySchema)
  .max(MAX_GITHUB_POLICY_ENTRIES)
  .refine((values) => new Set(values).size === values.length, {
    message: "Repository list must be unique",
  });

/** Validates a GitHub actor list for host policy configuration. */
export const GitHubActorListSchema = z
  .array(GitHubLoginSchema)
  .max(MAX_GITHUB_POLICY_ENTRIES)
  .refine((values) => new Set(values).size === values.length, {
    message: "Actor list must be unique",
  });
