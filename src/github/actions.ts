import { createHash } from "node:crypto";
import { z } from "zod";
import {
  HostActionCoordinator,
  type HostActionAdapterRequest,
  type HostActionAdapterResult,
  type HostActionPolicyContext,
} from "../actions/coordinator.js";
import {
  HostActionPayloadSchema,
  normalizeHostActionReason,
  type HostActionPayload,
} from "../actions/schemas.js";
import { evaluatePublishChecks } from "../environment/actions.js";
import { validateEnvironmentConfig, type EnvironmentConfig } from "../environment/config.js";
import type { WorkspaceState } from "../environment/schemas.js";
import { GitHubError } from "./errors.js";
import {
  GitHubActorListSchema,
  GitHubNumberSchema,
  GitHubRefSchema,
  GitHubRepositoryListSchema,
  GitHubRepositorySchema,
} from "./schemas.js";

/** Maximum characters accepted in a GitHub action comment/body field. */
export const MAX_GITHUB_ACTION_BODY_CHARS = 6_000;

/** Maximum characters accepted in a GitHub action title field. */
export const MAX_GITHUB_ACTION_TITLE_CHARS = 512;

/** Maximum characters accepted in a GitHub action commit message. */
export const MAX_GITHUB_ACTION_COMMIT_MESSAGE_CHARS = 1_000;

/** Maximum labels accepted in one GitHub action label list. */
export const MAX_GITHUB_ACTION_LABELS = 10;

/** Maximum characters accepted in one GitHub label. */
export const MAX_GITHUB_ACTION_LABEL_CHARS = 50;

/** Maximum split issue items accepted in one GitHub action. */
export const MAX_GITHUB_ACTION_SPLIT_ITEMS = 16;

/** Maximum changed workspace files accepted for one code-changing GitHub action. */
export const MAX_GITHUB_ACTION_CHANGED_FILES = 100;

/** Maximum bytes accepted for one changed workspace file upload. */
export const MAX_GITHUB_ACTION_FILE_BYTES = 256_000;

/** Maximum total changed workspace bytes accepted for one GitHub action upload. */
export const MAX_GITHUB_ACTION_TOTAL_FILE_BYTES = 1_000_000;

/** Maximum host-protected path patterns accepted in one policy. */
export const MAX_GITHUB_PROTECTED_PATHS = 64;

/** Default protected repository path globs that code-changing GitHub actions may not modify. */
export const DEFAULT_GITHUB_PROTECTED_PATHS = [
  ".github/**",
  "**/.env",
  "**/.env.*",
  "**/*.pem",
  "**/*.key",
  "**/*.p12",
  "**/secrets/**",
  "**/CODEOWNERS",
] as const;

/** Supported approval-gated GitHub host action names. */
export const GITHUB_ACTION_NAMES = [
  "github.comment",
  "github.create_draft_pr",
  "github.update_pr",
  "github.create_split_issues",
  "github.update_labels",
  "github.update_status",
] as const;

/** Validated approval-gated GitHub host action name. */
export const GitHubActionNameSchema = z.enum(GITHUB_ACTION_NAMES);
/** Validated approval-gated GitHub host action name. */
export type GitHubActionName = z.infer<typeof GitHubActionNameSchema>;

const nonBlank = (value: string): boolean => value.trim().length > 0;
const BranchNameSchema = GitHubRefSchema.refine(
  (value) =>
    !value.includes("@{") &&
    !value.startsWith("refs/") &&
    !value.endsWith(".lock") &&
    value !== "@",
  { message: "Invalid branch name" },
);

const ActionTitleSchema = z
  .string()
  .min(1)
  .max(MAX_GITHUB_ACTION_TITLE_CHARS)
  .refine((value) => nonBlank(value) && !value.includes("\0"), {
    message: "Title must be non-blank and bounded",
  });

const ActionBodySchema = z
  .string()
  .max(MAX_GITHUB_ACTION_BODY_CHARS)
  .refine((value) => !value.includes("\0"), { message: "Body must not contain NUL" });

const NonBlankActionBodySchema = ActionBodySchema.refine(nonBlank, {
  message: "Body must not be blank",
});

const CommitMessageSchema = z
  .string()
  .min(1)
  .max(MAX_GITHUB_ACTION_COMMIT_MESSAGE_CHARS)
  .refine((value) => nonBlank(value) && !value.includes("\0"), {
    message: "Commit message must be non-blank and bounded",
  });

const LabelSchema = z
  .string()
  .min(1)
  .max(MAX_GITHUB_ACTION_LABEL_CHARS)
  .refine(
    (value) =>
      nonBlank(value) && !value.includes("\0") && /^[A-Za-z0-9][A-Za-z0-9 _./:-]*$/.test(value),
    { message: "Invalid GitHub label" },
  );

const LabelListSchema = z
  .array(LabelSchema)
  .min(1)
  .max(MAX_GITHUB_ACTION_LABELS)
  .refine((values) => new Set(values).size === values.length, {
    message: "Labels must be unique",
  });

/** Strict payload for an approved GitHub issue/PR comment action. */
export const GitHubCommentActionPayloadSchema = z
  .strictObject({
    repository: GitHubRepositorySchema,
    number: GitHubNumberSchema,
    body: NonBlankActionBodySchema,
  })
  .strict();
/** Validated GitHub comment action payload. */
export type GitHubCommentActionPayload = z.infer<typeof GitHubCommentActionPayloadSchema>;

/** Strict payload for an approved branch + draft pull request action. */
export const GitHubCreateDraftPrActionPayloadSchema = z
  .strictObject({
    repository: GitHubRepositorySchema,
    baseBranch: BranchNameSchema,
    headBranch: BranchNameSchema,
    title: ActionTitleSchema,
    body: ActionBodySchema.optional(),
    commitMessage: CommitMessageSchema,
  })
  .strict()
  .superRefine((payload, ctx) => {
    if (payload.baseBranch === payload.headBranch) {
      ctx.addIssue({
        code: "custom",
        path: ["headBranch"],
        message: "Head branch must differ from base branch",
      });
    }
  });
/** Validated branch + draft pull request action payload. */
export type GitHubCreateDraftPrActionPayload = z.infer<
  typeof GitHubCreateDraftPrActionPayloadSchema
>;

/** Strict payload for an approved pull request metadata/code update action. */
export const GitHubUpdatePrActionPayloadSchema = z
  .strictObject({
    repository: GitHubRepositorySchema,
    number: GitHubNumberSchema,
    title: ActionTitleSchema.optional(),
    body: ActionBodySchema.optional(),
    pushChanges: z.boolean().optional(),
    commitMessage: CommitMessageSchema.optional(),
  })
  .strict()
  .superRefine((payload, ctx) => {
    if (payload.title === undefined && payload.body === undefined && payload.pushChanges !== true) {
      ctx.addIssue({
        code: "custom",
        path: ["pushChanges"],
        message: "Update PR requires title, body or pushChanges",
      });
    }
    if (payload.pushChanges === true && payload.commitMessage === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["commitMessage"],
        message: "Pushing code requires a commit message",
      });
    }
    if (payload.pushChanges !== true && payload.commitMessage !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["commitMessage"],
        message: "Commit message requires pushChanges",
      });
    }
  });
/** Validated pull request update action payload. */
export type GitHubUpdatePrActionPayload = z.infer<typeof GitHubUpdatePrActionPayloadSchema>;

const GitHubSplitIssueItemSchema = z
  .strictObject({
    title: ActionTitleSchema,
    body: NonBlankActionBodySchema,
    labels: LabelListSchema.optional(),
  })
  .strict();

/** Strict payload for an approved split issue creation action. */
export const GitHubCreateSplitIssuesActionPayloadSchema = z
  .strictObject({
    repository: GitHubRepositorySchema,
    items: z.array(GitHubSplitIssueItemSchema).min(1).max(MAX_GITHUB_ACTION_SPLIT_ITEMS),
  })
  .strict();
/** Validated split issue creation action payload. */
export type GitHubCreateSplitIssuesActionPayload = z.infer<
  typeof GitHubCreateSplitIssuesActionPayloadSchema
>;

/** Strict payload for an approved GitHub labels update action. */
export const GitHubUpdateLabelsActionPayloadSchema = z
  .strictObject({
    repository: GitHubRepositorySchema,
    number: GitHubNumberSchema,
    add: LabelListSchema.optional(),
    remove: LabelListSchema.optional(),
  })
  .strict()
  .superRefine((payload, ctx) => {
    if (payload.add === undefined && payload.remove === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["add"],
        message: "Label update requires add or remove",
      });
    }
    if (payload.add !== undefined && payload.remove !== undefined) {
      const removeSet = new Set(payload.remove.map((label) => label.toLowerCase()));
      if (payload.add.some((label) => removeSet.has(label.toLowerCase()))) {
        ctx.addIssue({
          code: "custom",
          path: ["remove"],
          message: "Labels cannot be added and removed in the same action",
        });
      }
    }
  });
/** Validated GitHub labels action payload. */
export type GitHubUpdateLabelsActionPayload = z.infer<typeof GitHubUpdateLabelsActionPayloadSchema>;

/** Strict payload for an approved GitHub issue/PR status update action. */
export const GitHubUpdateStatusActionPayloadSchema = z
  .strictObject({
    repository: GitHubRepositorySchema,
    number: GitHubNumberSchema,
    state: z.enum(["open", "closed"]),
  })
  .strict();
/** Validated GitHub status action payload. */
export type GitHubUpdateStatusActionPayload = z.infer<typeof GitHubUpdateStatusActionPayloadSchema>;

/** Validated normalized payload union for supported GitHub host actions. */
export type GitHubActionPayload =
  | GitHubCommentActionPayload
  | GitHubCreateDraftPrActionPayload
  | GitHubUpdatePrActionPayload
  | GitHubCreateSplitIssuesActionPayload
  | GitHubUpdateLabelsActionPayload
  | GitHubUpdateStatusActionPayload;

/** Validates and normalizes a bounded payload for one GitHub host action. */
export function parseGitHubActionPayload(action: string, payload: unknown): GitHubActionPayload {
  const parsedAction = GitHubActionNameSchema.safeParse(action);
  if (!parsedAction.success) {
    throw new GitHubError("INVALID_GITHUB_ACTION", "Unsupported GitHub host action");
  }
  const bounded = HostActionPayloadSchema.safeParse(payload);
  if (!bounded.success) {
    throw new GitHubError("INVALID_GITHUB_PAYLOAD", "GitHub action payload is missing or invalid");
  }
  let parsed: z.ZodType<GitHubActionPayload>;
  switch (parsedAction.data) {
    case "github.comment":
      parsed = GitHubCommentActionPayloadSchema;
      break;
    case "github.create_draft_pr":
      parsed = GitHubCreateDraftPrActionPayloadSchema;
      break;
    case "github.update_pr":
      parsed = GitHubUpdatePrActionPayloadSchema;
      break;
    case "github.create_split_issues":
      parsed = GitHubCreateSplitIssuesActionPayloadSchema;
      break;
    case "github.update_labels":
      parsed = GitHubUpdateLabelsActionPayloadSchema;
      break;
    case "github.update_status":
      parsed = GitHubUpdateStatusActionPayloadSchema;
      break;
  }
  const result = parsed.safeParse(bounded.data);
  if (!result.success) {
    throw new GitHubError("INVALID_GITHUB_PAYLOAD", "GitHub action payload is invalid");
  }
  return result.data;
}

/** Reports whether one action requires the repository check/protected-path/secret gate. */
export function isCodeChangingGitHubAction(
  action: GitHubActionName,
  payload: GitHubActionPayload,
): boolean {
  if (action === "github.create_draft_pr") return true;
  return (
    action === "github.update_pr" && (payload as GitHubUpdatePrActionPayload).pushChanges === true
  );
}

/** Bounded evidence captured for a GitHub code-changing action gate. */
export interface GitHubActionGateEvidence {
  gate: "passed" | "blocked";
  reason?: string;
  checks?: Array<{ name: string; exitCode: number | null; timedOut: boolean }>;
  changedFileCount?: number;
  workspaceDirty?: boolean;
  diffSha256?: string;
  workspaceTruncated?: boolean;
}

/** Input passed to a host-supplied GitHub write/fixture adapter after gating. */
export interface GitHubActionAdapterInput {
  sessionId: string;
  action: GitHubActionName;
  payload: GitHubActionPayload;
  summary: string;
  idempotencyKey: string;
  localRepository: string;
  workspaceRoot?: string;
  workspace?: WorkspaceState;
  gate?: GitHubActionGateEvidence;
  actor?: string;
}

/** Host-owned adapter that executes one validated, gated GitHub write action. */
export interface GitHubActionAdapter {
  execute(
    input: GitHubActionAdapterInput,
  ): HostActionAdapterResult | Promise<HostActionAdapterResult>;
}

/** Host authorization context for a GitHub host action request or decision. */
export interface GitHubActionAuthorizationContext {
  sessionId: string;
  localRepository: string;
  repository: string;
  action: GitHubActionName;
  payload: GitHubActionPayload;
  summary: string;
  actor?: string;
  workspaceRoot?: string;
}

/** Result returned by an optional host GitHub action authorization hook. */
export interface GitHubActionAuthorization {
  allowed: boolean;
  reason?: string;
}

/** Options for constructing the approval-gated GitHub host action coordinator. */
export interface GitHubHostActionsOptions {
  adapter: GitHubActionAdapter;
  allowedRepositories?: readonly string[];
  allowedActors?: readonly string[];
  allowedActions?: readonly GitHubActionName[];
  authorize?: (
    context: GitHubActionAuthorizationContext,
  ) => boolean | GitHubActionAuthorization | Promise<boolean | GitHubActionAuthorization>;
  environment?: EnvironmentConfig;
  protectedPaths?: readonly string[];
  isProtectedPath?: (relativePath: string) => boolean;
  secretScanner?: (input: {
    diff: string;
    changedFiles: readonly string[];
  }) => boolean | string | undefined | Promise<boolean | string | undefined>;
  dryRun?: boolean;
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function globToRegExp(pattern: string): RegExp {
  let output = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        index += 1;
        if (pattern[index + 1] === "/") {
          index += 1;
          output += "(?:.*/)?";
        } else {
          output += ".*";
        }
      } else {
        output += "[^/]*";
      }
    } else if (char === "?") {
      output += "[^/]";
    } else {
      output += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`${output}$`, "s");
}

function validateProtectedPatterns(patterns: readonly string[] | undefined): RegExp[] {
  const values = patterns ?? [];
  if (!Array.isArray(values) || values.length > MAX_GITHUB_PROTECTED_PATHS) {
    throw new GitHubError("INVALID_GITHUB_POLICY", "Invalid protected path list");
  }
  const compiled: RegExp[] = [];
  for (const pattern of values) {
    if (
      typeof pattern !== "string" ||
      pattern.length === 0 ||
      pattern.length > 256 ||
      pattern.includes("\0") ||
      pattern.startsWith("/") ||
      pattern.split("/").includes("..")
    ) {
      throw new GitHubError("INVALID_GITHUB_POLICY", "Invalid protected path pattern");
    }
    compiled.push(globToRegExp(pattern));
  }
  return compiled;
}

const DEFAULT_SECRET_PATTERNS: readonly RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
];

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function checkSummary(
  checks: readonly { name: string; exitCode: number | null; timedOut: boolean }[],
) {
  return checks.slice(0, 16).map((check) => ({
    name: check.name,
    exitCode: check.exitCode,
    timedOut: check.timedOut,
  }));
}

function passedEvidence(
  workspace: WorkspaceState,
  checks: readonly { name: string; exitCode: number | null; timedOut: boolean }[],
): GitHubActionGateEvidence {
  return {
    gate: "passed",
    checks: checkSummary(checks),
    changedFileCount: workspace.changedFiles.length,
    workspaceDirty: workspace.dirty,
    diffSha256: sha256(workspace.diff),
    workspaceTruncated: workspace.truncated,
  };
}

function blockedEvidence(
  reason: string,
  checks?: readonly { name: string; exitCode: number | null; timedOut: boolean }[],
  workspace?: WorkspaceState,
): GitHubActionGateEvidence {
  return {
    gate: "blocked",
    reason,
    ...(checks === undefined ? {} : { checks: checkSummary(checks) }),
    ...(workspace === undefined
      ? {}
      : {
          changedFileCount: workspace.changedFiles.length,
          workspaceDirty: workspace.dirty,
          diffSha256: sha256(workspace.diff),
          workspaceTruncated: workspace.truncated,
        }),
  };
}

type CodeGateEvaluation =
  | { passed: true; workspace: WorkspaceState; evidence: GitHubActionGateEvidence }
  | { passed: false; reason: string; evidence: GitHubActionGateEvidence };

async function evaluateCodeGate(input: {
  environment: EnvironmentConfig | undefined;
  workspaceRoot: string | undefined;
  protectedPatterns: readonly RegExp[];
  isProtectedPath?: (relativePath: string) => boolean;
  secretScanner?: GitHubHostActionsOptions["secretScanner"];
}): Promise<CodeGateEvaluation> {
  let evaluation: Awaited<ReturnType<typeof evaluatePublishChecks>>;
  try {
    evaluation = await evaluatePublishChecks({
      ...(input.environment === undefined ? {} : { config: input.environment }),
      ...(input.workspaceRoot === undefined ? {} : { workspaceRoot: input.workspaceRoot }),
    });
  } catch {
    const reason = "CODE_GATE_CAPTURE_FAILED";
    return { passed: false, reason, evidence: blockedEvidence(reason) };
  }
  if (evaluation.status === "blocked") {
    const reason =
      evaluation.reason === "no_environment"
        ? "CODE_GATE_NO_ENVIRONMENT"
        : evaluation.reason === "no_checks"
          ? "CODE_GATE_NO_CHECKS"
          : evaluation.reason === "no_workspace"
            ? "CODE_GATE_NO_WORKSPACE"
            : "CODE_GATE_CAPTURE_FAILED";
    return {
      passed: false,
      reason,
      evidence: blockedEvidence(reason, evaluation.checks, evaluation.workspace),
    };
  }
  const checks = evaluation.checks;
  if (evaluation.status !== "ready") {
    const reason = "CODE_GATE_CHECKS_FAILED";
    return {
      passed: false,
      reason,
      evidence: blockedEvidence(reason, checks, evaluation.workspace),
    };
  }
  const workspace = evaluation.workspace;
  if (workspace.truncated) {
    const reason = "CODE_GATE_WORKSPACE_TRUNCATED";
    return { passed: false, reason, evidence: blockedEvidence(reason, checks, workspace) };
  }
  if (!workspace.dirty || workspace.changedFiles.length === 0) {
    const reason = "CODE_GATE_NO_CHANGES";
    return { passed: false, reason, evidence: blockedEvidence(reason, checks, workspace) };
  }
  if (workspace.changedFiles.some((file) => hasControlCharacters(file))) {
    const reason = "CODE_GATE_INVALID_PATH";
    return { passed: false, reason, evidence: blockedEvidence(reason, checks, workspace) };
  }
  let protectedBlocked = false;
  let protectedFailed = false;
  for (const file of workspace.changedFiles) {
    if (input.protectedPatterns.some((pattern) => pattern.test(file))) {
      protectedBlocked = true;
      break;
    }
    if (input.isProtectedPath !== undefined) {
      try {
        const protectedResult = input.isProtectedPath(file);
        if (typeof protectedResult !== "boolean") {
          protectedFailed = true;
          break;
        }
        if (protectedResult) {
          protectedBlocked = true;
          break;
        }
      } catch {
        protectedFailed = true;
        break;
      }
    }
  }
  if (protectedFailed) {
    const reason = "PROTECTED_PATH_CHECK_FAILED";
    return { passed: false, reason, evidence: blockedEvidence(reason, checks, workspace) };
  }
  if (protectedBlocked) {
    const reason = "PROTECTED_PATH_BLOCKED";
    return { passed: false, reason, evidence: blockedEvidence(reason, checks, workspace) };
  }
  if (DEFAULT_SECRET_PATTERNS.some((pattern) => pattern.test(workspace.diff))) {
    const reason = "SECRET_SCAN_BLOCKED";
    return { passed: false, reason, evidence: blockedEvidence(reason, checks, workspace) };
  }
  if (input.secretScanner !== undefined) {
    let scanResult: boolean | string | undefined;
    try {
      scanResult = await input.secretScanner({
        diff: workspace.diff,
        changedFiles: [...workspace.changedFiles],
      });
    } catch {
      const reason = "SECRET_SCAN_FAILED";
      return { passed: false, reason, evidence: blockedEvidence(reason, checks, workspace) };
    }
    if (scanResult === true) {
      const reason = "SECRET_SCAN_BLOCKED";
      return { passed: false, reason, evidence: blockedEvidence(reason, checks, workspace) };
    }
    if (typeof scanResult === "string") {
      const reason = normalizeHostActionReason(scanResult, "SECRET_SCAN_BLOCKED");
      return { passed: false, reason, evidence: blockedEvidence(reason, checks, workspace) };
    }
    if (scanResult !== undefined && scanResult !== false) {
      const reason = "SECRET_SCAN_FAILED";
      return { passed: false, reason, evidence: blockedEvidence(reason, checks, workspace) };
    }
  }
  return { passed: true, workspace, evidence: passedEvidence(workspace, checks) };
}

function validateHostActionsOptions(options: GitHubHostActionsOptions): {
  repositories: Set<string>;
  actors: Set<string> | undefined;
  actions: Set<GitHubActionName> | undefined;
  environment: EnvironmentConfig | undefined;
  protectedPatterns: RegExp[];
  dryRun: boolean;
} {
  if (
    typeof options !== "object" ||
    options === null ||
    typeof options.adapter !== "object" ||
    options.adapter === null ||
    typeof options.adapter.execute !== "function"
  ) {
    throw new GitHubError("INVALID_GITHUB_CONFIG", "GitHub action adapter is required");
  }
  const repos = GitHubRepositoryListSchema.safeParse(options.allowedRepositories ?? []);
  if (!repos.success) {
    throw new GitHubError("INVALID_GITHUB_POLICY", "Invalid GitHub action repository allowlist");
  }
  let actors: Set<string> | undefined;
  if (options.allowedActors !== undefined) {
    const parsedActors = GitHubActorListSchema.safeParse(options.allowedActors);
    if (!parsedActors.success) {
      throw new GitHubError("INVALID_GITHUB_POLICY", "Invalid GitHub action actor allowlist");
    }
    actors = new Set(parsedActors.data.map((actor) => actor.toLowerCase()));
  }
  let actions: Set<GitHubActionName> | undefined;
  if (options.allowedActions !== undefined) {
    const parsedActions = z
      .array(GitHubActionNameSchema)
      .max(GITHUB_ACTION_NAMES.length)
      .refine((values) => new Set(values).size === values.length)
      .safeParse(options.allowedActions);
    if (!parsedActions.success) {
      throw new GitHubError("INVALID_GITHUB_POLICY", "Invalid GitHub action allowlist");
    }
    actions = new Set(parsedActions.data);
  }
  if (options.authorize !== undefined && typeof options.authorize !== "function") {
    throw new GitHubError("INVALID_GITHUB_POLICY", "GitHub action authorizer must be a function");
  }
  if (options.isProtectedPath !== undefined && typeof options.isProtectedPath !== "function") {
    throw new GitHubError("INVALID_GITHUB_POLICY", "Protected path check must be a function");
  }
  if (options.secretScanner !== undefined && typeof options.secretScanner !== "function") {
    throw new GitHubError("INVALID_GITHUB_POLICY", "Secret scanner must be a function");
  }
  if (options.dryRun !== undefined && typeof options.dryRun !== "boolean") {
    throw new GitHubError("INVALID_GITHUB_CONFIG", "dryRun must be a boolean");
  }
  let environment: EnvironmentConfig | undefined;
  if (options.environment !== undefined) {
    try {
      environment = validateEnvironmentConfig(options.environment);
    } catch {
      throw new GitHubError("INVALID_GITHUB_CONFIG", "Invalid GitHub action environment config");
    }
  }
  const protectedPatterns = [
    ...DEFAULT_GITHUB_PROTECTED_PATHS.map((pattern) => globToRegExp(pattern)),
    ...validateProtectedPatterns(options.protectedPaths),
  ];
  return {
    repositories: new Set(repos.data),
    actors,
    actions,
    environment,
    protectedPatterns,
    dryRun: options.dryRun ?? true,
  };
}

async function authorizeGitHubAction(
  options: GitHubHostActionsOptions,
  validated: ReturnType<typeof validateHostActionsOptions>,
  context: HostActionPolicyContext,
): Promise<{ allowed: boolean; approvalRequired?: boolean; reason?: string }> {
  const action = GitHubActionNameSchema.safeParse(context.action);
  if (!action.success) {
    return { allowed: false, reason: "ACTION_NOT_ALLOWED" };
  }
  let payload: GitHubActionPayload;
  try {
    payload = parseGitHubActionPayload(action.data, context.payload);
  } catch {
    return { allowed: false, reason: "INVALID_GITHUB_PAYLOAD" };
  }
  if (!validated.repositories.has(payload.repository)) {
    return { allowed: false, reason: "REPOSITORY_NOT_ALLOWED" };
  }
  if (validated.actions !== undefined && !validated.actions.has(action.data)) {
    return { allowed: false, reason: "ACTION_NOT_ALLOWED" };
  }
  if (context.actor !== undefined) {
    const actor = context.actor.toLowerCase();
    if (validated.actors !== undefined) {
      if (!validated.actors.has(actor)) {
        return { allowed: false, reason: "ACTOR_NOT_ALLOWED" };
      }
    } else if (options.authorize === undefined) {
      return { allowed: false, reason: "ACTOR_NOT_ALLOWED" };
    }
  }
  if (options.authorize !== undefined) {
    let decision: boolean | GitHubActionAuthorization;
    try {
      decision = await options.authorize({
        sessionId: context.sessionId,
        localRepository: context.repository,
        repository: payload.repository,
        action: action.data,
        payload,
        summary: context.summary,
        ...(context.actor === undefined ? {} : { actor: context.actor }),
        ...(context.workspaceRoot === undefined ? {} : { workspaceRoot: context.workspaceRoot }),
      });
    } catch {
      return { allowed: false, reason: "AUTHORIZATION_ERROR" };
    }
    if (typeof decision === "boolean") {
      if (!decision) return { allowed: false, reason: "AUTHORIZATION_DENIED" };
    } else if (
      typeof decision === "object" &&
      decision !== null &&
      typeof decision.allowed === "boolean"
    ) {
      if (!decision.allowed) {
        return {
          allowed: false,
          reason: normalizeHostActionReason(decision.reason, "AUTHORIZATION_DENIED"),
        };
      }
    } else {
      return { allowed: false, reason: "AUTHORIZATION_ERROR" };
    }
  }
  return { allowed: true, approvalRequired: true };
}

function attachGateEvidence(
  result: HostActionAdapterResult,
  evidence: GitHubActionGateEvidence | undefined,
): HostActionAdapterResult {
  if (evidence === undefined) return result;
  const output = result.output;
  if (
    output !== undefined &&
    (typeof output !== "object" || output === null || Array.isArray(output))
  ) {
    return { status: "failed", reason: "INVALID_ADAPTER_OUTPUT", remoteAttempted: true };
  }
  return {
    ...result,
    output: {
      ...(output ?? {}),
      gate: evidence as unknown as HostActionPayload,
    } as HostActionAdapterResult["output"],
  };
}

/** Creates an approval-gated host action coordinator for validated GitHub writes. */
export function createGitHubHostActions(options: GitHubHostActionsOptions): HostActionCoordinator {
  const validated = validateHostActionsOptions(options);
  const adapter = {
    async execute(request: HostActionAdapterRequest): Promise<HostActionAdapterResult> {
      const action = GitHubActionNameSchema.safeParse(request.action);
      if (!action.success) {
        return { status: "failed", reason: "INVALID_GITHUB_ACTION", remoteAttempted: false };
      }
      let payload: GitHubActionPayload;
      try {
        payload = parseGitHubActionPayload(action.data, request.payload);
      } catch {
        return { status: "failed", reason: "INVALID_GITHUB_PAYLOAD", remoteAttempted: false };
      }
      if (!validated.repositories.has(payload.repository)) {
        return { status: "failed", reason: "REPOSITORY_NOT_ALLOWED", remoteAttempted: false };
      }
      let workspace: WorkspaceState | undefined;
      let evidence: GitHubActionGateEvidence | undefined;
      if (isCodeChangingGitHubAction(action.data, payload)) {
        let environment = validated.environment;
        if (environment === undefined && request.environmentConfig !== undefined) {
          try {
            environment = validateEnvironmentConfig(request.environmentConfig);
          } catch {
            return { status: "failed", reason: "CODE_GATE_NO_ENVIRONMENT", remoteAttempted: false };
          }
        }
        const gate = await evaluateCodeGate({
          environment,
          workspaceRoot: request.workspaceRoot,
          protectedPatterns: validated.protectedPatterns,
          ...(options.isProtectedPath === undefined
            ? {}
            : { isProtectedPath: options.isProtectedPath }),
          ...(options.secretScanner === undefined ? {} : { secretScanner: options.secretScanner }),
        });
        if (!gate.passed) {
          return {
            status: "failed",
            reason: gate.reason,
            output: { gate: gate.evidence as unknown as HostActionPayload },
            remoteAttempted: false,
          };
        }
        workspace = gate.workspace;
        evidence = gate.evidence;
      }
      let result: HostActionAdapterResult;
      try {
        result = await options.adapter.execute({
          sessionId: request.sessionId,
          action: action.data,
          payload,
          summary: request.summary,
          idempotencyKey: request.idempotencyKey,
          localRepository: request.repository,
          ...(request.workspaceRoot === undefined ? {} : { workspaceRoot: request.workspaceRoot }),
          ...(workspace === undefined ? {} : { workspace }),
          ...(evidence === undefined ? {} : { gate: evidence }),
          ...(request.actor === undefined ? {} : { actor: request.actor }),
        });
      } catch {
        return attachGateEvidence(
          { status: "failed", reason: "GITHUB_ADAPTER_FAILED", remoteAttempted: true },
          evidence,
        );
      }
      if (
        typeof result !== "object" ||
        result === null ||
        Array.isArray(result) ||
        (result.output !== undefined &&
          (typeof result.output !== "object" ||
            result.output === null ||
            Array.isArray(result.output)))
      ) {
        return attachGateEvidence(
          { status: "failed", reason: "INVALID_ADAPTER_OUTPUT", remoteAttempted: true },
          evidence,
        );
      }
      return attachGateEvidence(result, evidence);
    },
  };
  return new HostActionCoordinator({
    policy: {
      authorize: async (context) => authorizeGitHubAction(options, validated, context),
    },
    adapter,
    dryRun: validated.dryRun,
  });
}

/** Stub/fixture GitHub write adapter that records calls and returns bounded deterministic outputs. */
export class GitHubFixtureActionAdapter implements GitHubActionAdapter {
  readonly calls: GitHubActionAdapterInput[] = [];
  private readonly handler:
    | ((
        input: GitHubActionAdapterInput,
      ) => HostActionAdapterResult | Promise<HostActionAdapterResult>)
    | undefined;

  constructor(
    options: {
      handler?: (
        input: GitHubActionAdapterInput,
      ) => HostActionAdapterResult | Promise<HostActionAdapterResult>;
    } = {},
  ) {
    if (options.handler !== undefined && typeof options.handler !== "function") {
      throw new GitHubError("INVALID_GITHUB_CONFIG", "Invalid GitHub fixture action handler");
    }
    this.handler = options.handler;
  }

  /** Records one validated action call and returns its fixture result. */
  async execute(input: GitHubActionAdapterInput): Promise<HostActionAdapterResult> {
    this.calls.push(structuredClone(input));
    if (this.handler !== undefined) {
      return await this.handler(structuredClone(input));
    }
    const payload = input.payload;
    switch (input.action) {
      case "github.comment": {
        const p = payload as GitHubCommentActionPayload;
        return {
          status: "executed",
          remoteAttempted: true,
          output: {
            kind: "github_comment",
            repository: p.repository,
            number: p.number,
            commentId: `${1000 + this.calls.length}`,
          },
        };
      }
      case "github.create_draft_pr": {
        const p = payload as GitHubCreateDraftPrActionPayload;
        return {
          status: "executed",
          remoteAttempted: true,
          output: {
            kind: "github_draft_pr",
            repository: p.repository,
            number: 1,
            draft: true,
            headBranch: p.headBranch,
            baseBranch: p.baseBranch,
          },
        };
      }
      case "github.update_pr": {
        const p = payload as GitHubUpdatePrActionPayload;
        return {
          status: "executed",
          remoteAttempted: true,
          output: {
            kind: "github_pr_update",
            repository: p.repository,
            number: p.number,
            pushed: p.pushChanges === true,
          },
        };
      }
      case "github.create_split_issues": {
        const p = payload as GitHubCreateSplitIssuesActionPayload;
        return {
          status: "executed",
          remoteAttempted: true,
          output: {
            kind: "github_split_issues",
            repository: p.repository,
            numbers: p.items.map((_, index) => index + 1),
          },
        };
      }
      case "github.update_labels": {
        const p = payload as GitHubUpdateLabelsActionPayload;
        return {
          status: "executed",
          remoteAttempted: true,
          output: {
            kind: "github_labels",
            repository: p.repository,
            number: p.number,
            added: p.add ?? [],
            removed: p.remove ?? [],
          },
        };
      }
      case "github.update_status": {
        const p = payload as GitHubUpdateStatusActionPayload;
        return {
          status: "executed",
          remoteAttempted: true,
          output: {
            kind: "github_status",
            repository: p.repository,
            number: p.number,
            state: p.state,
          },
        };
      }
    }
  }
}

/** Public limits applied to validated and gated GitHub host actions. */
export const GITHUB_ACTION_LIMITS = {
  maxBodyChars: MAX_GITHUB_ACTION_BODY_CHARS,
  maxTitleChars: MAX_GITHUB_ACTION_TITLE_CHARS,
  maxCommitMessageChars: MAX_GITHUB_ACTION_COMMIT_MESSAGE_CHARS,
  maxLabels: MAX_GITHUB_ACTION_LABELS,
  maxLabelChars: MAX_GITHUB_ACTION_LABEL_CHARS,
  maxSplitItems: MAX_GITHUB_ACTION_SPLIT_ITEMS,
  maxChangedFiles: MAX_GITHUB_ACTION_CHANGED_FILES,
  maxFileBytes: MAX_GITHUB_ACTION_FILE_BYTES,
  maxTotalFileBytes: MAX_GITHUB_ACTION_TOTAL_FILE_BYTES,
  maxProtectedPaths: MAX_GITHUB_PROTECTED_PATHS,
  maxActionPayloadBytes: 8_192,
} as const;
