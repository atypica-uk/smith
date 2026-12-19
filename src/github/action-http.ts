import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { HostActionAdapterResult } from "../actions/coordinator.js";
import { HostActionOutputSchema } from "../actions/schemas.js";
import { GitHubError } from "./errors.js";
import {
  MAX_GITHUB_ACTION_CHANGED_FILES,
  MAX_GITHUB_ACTION_FILE_BYTES,
  MAX_GITHUB_ACTION_TOTAL_FILE_BYTES,
  isCodeChangingGitHubAction,
  type GitHubActionAdapter,
  type GitHubActionAdapterInput,
  type GitHubActionPayload,
  GitHubActionNameSchema,
  type GitHubCommentActionPayload,
  type GitHubCreateDraftPrActionPayload,
  type GitHubCreateSplitIssuesActionPayload,
  type GitHubUpdateLabelsActionPayload,
  type GitHubUpdatePrActionPayload,
  type GitHubUpdateStatusActionPayload,
  parseGitHubActionPayload,
} from "./actions.js";
import {
  GitHubNumberSchema,
  GitHubRefSchema,
  GitHubRepositoryListSchema,
  GitHubRepositorySchema,
} from "./schemas.js";

/** Maximum raw HTTP response bytes accepted from the GitHub write API. */
export const MAX_GITHUB_WRITE_RESPONSE_BYTES = 524_288;

/** Timeout applied to one opt-in GitHub write HTTP request. */
export const GITHUB_WRITE_TIMEOUT_MS = 10_000;

/** Options for the opt-in host-held-token GitHub HTTP write adapter. */
export interface GitHubHttpActionAdapterOptions {
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  baseUrl?: string;
  token?: string | (() => string | undefined | Promise<string | undefined>);
  timeoutMs?: number;
  allowedRepositories?: readonly string[];
}

const ShaSchema = z.string().regex(/^[0-9a-fA-F]{7,64}$/);

const CreatedCommentSchema = z.object({
  id: z.union([z.number().int().positive(), z.string().min(1).max(128)]),
});

const LabelResponseSchema = z.array(z.object({ name: z.string().min(1).max(100) })).max(64);

const UpdatedIssueSchema = z.object({
  number: GitHubNumberSchema,
  state: z.enum(["open", "closed"]),
});

const CreatedIssueSchema = z.object({
  number: GitHubNumberSchema,
  html_url: z.string().max(2_000).optional(),
});

const GitRefSchema = z.object({ object: z.object({ sha: ShaSchema }) });
const GitCommitSchema = z.object({ tree: z.object({ sha: ShaSchema }) });
const GitObjectSchema = z.object({ sha: ShaSchema });
const UpdatedRefSchema = z.object({
  ref: z.string().min(1).max(300),
  object: z.object({ sha: ShaSchema }).optional(),
});
const CreatedPullSchema = z.object({
  number: GitHubNumberSchema,
  draft: z.boolean(),
  html_url: z.string().max(2_000).optional(),
});
const UpdatedPullSchema = z.object({ number: GitHubNumberSchema });
const PullHeadSchema = z.object({
  head: z.object({
    ref: z.string().min(1).max(200),
    repo: z.object({ full_name: GitHubRepositorySchema }).nullable().optional(),
  }),
  base: z.object({ ref: z.string().min(1).max(200) }),
});

interface PreparedFile {
  path: string;
  content?: Buffer;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function includesToken(value: string | undefined, token: string | undefined): boolean {
  return token !== undefined && (value?.toLowerCase().includes(token.toLowerCase()) ?? false);
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function redactString(value: string, token: string | undefined): string {
  if (token === undefined || token.length === 0) return value;
  return value.replace(new RegExp(escapeRegExp(token), "gi"), "[REDACTED]");
}

function redactJson(value: unknown, token: string | undefined): unknown {
  if (typeof value === "string") return redactString(value, token);
  if (Array.isArray(value)) return value.map((item) => redactJson(item, token));
  if (typeof value === "object" && value !== null) {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      output[redactString(key, token)] = redactJson(entry, token);
    }
    return output;
  }
  return value;
}

function safeOutput(output: Record<string, unknown>, token: string | undefined) {
  const parsed = HostActionOutputSchema.safeParse(redactJson(output, token));
  if (!parsed.success) {
    return undefined;
  }
  return parsed.data;
}

function failed(reason: string, remoteAttempted: boolean): HostActionAdapterResult {
  return { status: "failed", reason, remoteAttempted };
}

function executed(
  output: Record<string, unknown>,
  token: string | undefined,
): HostActionAdapterResult {
  const sanitized = safeOutput(output, token);
  if (sanitized === undefined) {
    return failed("INVALID_ADAPTER_OUTPUT", true);
  }
  return { status: "executed", output: sanitized, remoteAttempted: true };
}

function encodeRepository(repository: string): string {
  const [owner = "", name = ""] = repository.split("/");
  return `${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

function encodeRefPath(ref: string): string {
  return ref.split("/").map(encodeURIComponent).join("/");
}

function isInsideDirectory(parentReal: string, targetReal: string): boolean {
  const relative = path.relative(parentReal, targetReal);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function collectWorkspaceChanges(
  input: GitHubActionAdapterInput,
): { ok: true; files: PreparedFile[] } | { ok: false; reason: string } {
  const workspace = input.workspace;
  const workspaceRoot = input.workspaceRoot;
  if (workspace === undefined || workspaceRoot === undefined) {
    return { ok: false, reason: "CODE_GATE_NO_WORKSPACE" };
  }
  if (workspace.truncated) {
    return { ok: false, reason: "CODE_GATE_WORKSPACE_TRUNCATED" };
  }
  if (!workspace.dirty || workspace.changedFiles.length === 0) {
    return { ok: false, reason: "CODE_GATE_NO_CHANGES" };
  }
  if (workspace.changedFiles.length > MAX_GITHUB_ACTION_CHANGED_FILES) {
    return { ok: false, reason: "WORKSPACE_TOO_MANY_FILES" };
  }
  let rootReal: string;
  try {
    if (!statSync(workspaceRoot).isDirectory()) {
      return { ok: false, reason: "CODE_GATE_NO_WORKSPACE" };
    }
    rootReal = realpathSync(workspaceRoot);
  } catch {
    return { ok: false, reason: "CODE_GATE_NO_WORKSPACE" };
  }
  const files: PreparedFile[] = [];
  let totalBytes = 0;
  for (const relative of workspace.changedFiles) {
    if (
      typeof relative !== "string" ||
      relative.length === 0 ||
      relative.length > 1_024 ||
      hasControlCharacters(relative) ||
      relative.includes("\\") ||
      path.isAbsolute(relative) ||
      /^[A-Za-z]:/.test(relative) ||
      relative
        .split("/")
        .some((part) => part === "" || part === "." || part === ".." || part === ".git")
    ) {
      return { ok: false, reason: "WORKSPACE_INVALID_PATH" };
    }
    const absolute = path.resolve(rootReal, relative);
    if (!isInsideDirectory(rootReal, absolute)) {
      return { ok: false, reason: "WORKSPACE_INVALID_PATH" };
    }
    let stats: ReturnType<typeof lstatSync>;
    try {
      stats = lstatSync(absolute);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        files.push({ path: relative });
        continue;
      }
      return { ok: false, reason: "WORKSPACE_READ_FAILED" };
    }
    if (stats.isSymbolicLink() || !stats.isFile()) {
      return { ok: false, reason: "WORKSPACE_INVALID_FILE" };
    }
    try {
      const targetReal = realpathSync(absolute);
      if (!isInsideDirectory(rootReal, targetReal)) {
        return { ok: false, reason: "WORKSPACE_INVALID_PATH" };
      }
    } catch {
      return { ok: false, reason: "WORKSPACE_READ_FAILED" };
    }
    if (stats.size > MAX_GITHUB_ACTION_FILE_BYTES) {
      return { ok: false, reason: "WORKSPACE_FILE_TOO_LARGE" };
    }
    totalBytes += stats.size;
    if (totalBytes > MAX_GITHUB_ACTION_TOTAL_FILE_BYTES) {
      return { ok: false, reason: "WORKSPACE_CHANGES_TOO_LARGE" };
    }
    try {
      files.push({ path: relative, content: readFileSync(absolute) });
    } catch {
      return { ok: false, reason: "WORKSPACE_READ_FAILED" };
    }
  }
  return { ok: true, files };
}

/** Opt-in host-held-token GitHub HTTP write adapter with bounded requests/responses. */
export class GitHubHttpActionAdapter implements GitHubActionAdapter {
  private readonly fetchImpl: (input: string, init: RequestInit) => Promise<Response>;
  private readonly baseUrl: string;
  private readonly tokenSource: GitHubHttpActionAdapterOptions["token"];
  private readonly timeoutMs: number;
  private readonly allowedRepositories: Set<string> | undefined;

  constructor(options: GitHubHttpActionAdapterOptions = {}) {
    if (options.fetch !== undefined && typeof options.fetch !== "function") {
      throw new GitHubError("INVALID_GITHUB_CONFIG", "Invalid GitHub HTTP fetch implementation");
    }
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    const baseUrl = options.baseUrl ?? "https://api.github.com";
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(baseUrl);
    } catch {
      throw new GitHubError("INVALID_GITHUB_CONFIG", "Invalid GitHub HTTP base URL");
    }
    if (parsedUrl.protocol !== "https:") {
      throw new GitHubError("INVALID_GITHUB_CONFIG", "GitHub HTTP base URL must use https");
    }
    if (parsedUrl.username !== "" || parsedUrl.password !== "" || parsedUrl.search !== "") {
      throw new GitHubError("INVALID_GITHUB_CONFIG", "GitHub HTTP base URL must not carry secrets");
    }
    this.baseUrl = parsedUrl.toString().replace(/\/+$/, "");
    const token = options.token;
    if (token !== undefined && typeof token !== "string" && typeof token !== "function") {
      throw new GitHubError("INVALID_GITHUB_CONFIG", "Invalid GitHub token source");
    }
    if (
      typeof token === "string" &&
      (token.length === 0 || token.length > 512 || /[\s\0]/.test(token))
    ) {
      throw new GitHubError("INVALID_GITHUB_CONFIG", "Invalid GitHub token value");
    }
    this.tokenSource = token;
    const timeoutMs = options.timeoutMs ?? GITHUB_WRITE_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60_000) {
      throw new GitHubError("INVALID_GITHUB_CONFIG", "Invalid GitHub HTTP timeout");
    }
    this.timeoutMs = timeoutMs;
    if (options.allowedRepositories !== undefined) {
      const parsed = GitHubRepositoryListSchema.safeParse(options.allowedRepositories);
      if (!parsed.success) {
        throw new GitHubError("INVALID_GITHUB_CONFIG", "Invalid GitHub repository allowlist");
      }
      this.allowedRepositories = new Set(parsed.data);
    }
  }

  /** Executes one validated GitHub write action through bounded HTTP calls. */
  async execute(input: GitHubActionAdapterInput): Promise<HostActionAdapterResult> {
    const actionParsed = GitHubActionNameSchema.safeParse(input.action);
    if (!actionParsed.success) {
      return failed("INVALID_GITHUB_ACTION", false);
    }
    let payload: GitHubActionPayload;
    try {
      payload = parseGitHubActionPayload(actionParsed.data, input.payload);
    } catch {
      return failed("INVALID_GITHUB_PAYLOAD", false);
    }
    if (
      typeof payload.repository !== "string" ||
      !GitHubRepositorySchema.safeParse(payload.repository).success
    ) {
      return failed("INVALID_GITHUB_PAYLOAD", false);
    }
    if (
      this.allowedRepositories !== undefined &&
      !this.allowedRepositories.has(payload.repository)
    ) {
      return failed("REPOSITORY_NOT_ALLOWED", false);
    }
    if (isCodeChangingGitHubAction(actionParsed.data, payload)) {
      const gate = input.gate;
      const workspace = input.workspace;
      if (
        gate === undefined ||
        gate.gate !== "passed" ||
        gate.reason !== undefined ||
        !Array.isArray(gate.checks) ||
        gate.checks.length === 0 ||
        typeof gate.diffSha256 !== "string" ||
        !/^[0-9a-f]{64}$/.test(gate.diffSha256) ||
        !Number.isInteger(gate.changedFileCount) ||
        (gate.changedFileCount ?? 0) < 1 ||
        gate.workspaceDirty !== true ||
        gate.workspaceTruncated !== false ||
        input.workspaceRoot === undefined ||
        workspace === undefined ||
        workspace.truncated ||
        !workspace.dirty ||
        workspace.changedFiles.length === 0 ||
        sha256(workspace.diff) !== gate.diffSha256 ||
        workspace.changedFiles.length !== gate.changedFileCount ||
        workspace.dirty !== gate.workspaceDirty ||
        workspace.truncated !== gate.workspaceTruncated
      ) {
        return failed("CODE_GATE_REQUIRED", false);
      }
    }
    const tokenResult = await this.resolveToken();
    if (!tokenResult.ok) return tokenResult.result;
    const token = tokenResult.token;
    switch (actionParsed.data) {
      case "github.comment":
        return await this.comment(payload as GitHubCommentActionPayload, token);
      case "github.create_draft_pr":
        return await this.createDraftPr(input, payload as GitHubCreateDraftPrActionPayload, token);
      case "github.update_pr":
        return await this.updatePr(input, payload as GitHubUpdatePrActionPayload, token);
      case "github.create_split_issues":
        return await this.createSplitIssues(payload as GitHubCreateSplitIssuesActionPayload, token);
      case "github.update_labels":
        return await this.updateLabels(payload as GitHubUpdateLabelsActionPayload, token);
      case "github.update_status":
        return await this.updateStatus(payload as GitHubUpdateStatusActionPayload, token);
    }
  }

  private async resolveToken(): Promise<
    { ok: true; token: string } | { ok: false; result: HostActionAdapterResult }
  > {
    let token: string | undefined;
    try {
      token = typeof this.tokenSource === "function" ? await this.tokenSource() : this.tokenSource;
    } catch {
      return { ok: false, result: failed("GITHUB_AUTH_UNAVAILABLE", false) };
    }
    if (
      typeof token !== "string" ||
      token.length === 0 ||
      token.length > 512 ||
      /[\s\0]/.test(token)
    ) {
      return { ok: false, result: failed("GITHUB_AUTH_UNAVAILABLE", false) };
    }
    return { ok: true, token };
  }

  private async send<T>(
    token: string | undefined,
    method: "GET" | "POST" | "PATCH" | "DELETE",
    requestPath: string,
    body: unknown,
    schema: z.ZodType<T>,
  ): Promise<{ ok: true; value: T } | { ok: false; result: HostActionAdapterResult }> {
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "smith",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (token !== undefined) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${requestPath}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      return { ok: false, result: failed("GITHUB_REQUEST_FAILED", true) };
    }
    if (!response.ok) {
      if (response.status === 429) {
        return { ok: false, result: failed("GITHUB_RATE_LIMITED", true) };
      }
      if (response.status === 403) {
        const remaining = response.headers.get("x-ratelimit-remaining");
        return {
          ok: false,
          result: failed(
            remaining === "0" ? "GITHUB_RATE_LIMITED" : "GITHUB_PERMISSION_DENIED",
            true,
          ),
        };
      }
      if (response.status === 401) {
        return { ok: false, result: failed("GITHUB_PERMISSION_DENIED", true) };
      }
      if (response.status === 404) {
        return { ok: false, result: failed("GITHUB_NOT_FOUND", true) };
      }
      if (response.status === 422) {
        return { ok: false, result: failed("GITHUB_REJECTED", true) };
      }
      return { ok: false, result: failed("GITHUB_HTTP_ERROR", true) };
    }
    const text = await this.readBoundedText(response);
    if (!text.ok) return text;
    let raw: unknown;
    try {
      raw = JSON.parse(text.text) as unknown;
    } catch {
      return { ok: false, result: failed("GITHUB_INVALID_RESPONSE", true) };
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, result: failed("GITHUB_INVALID_RESPONSE", true) };
    }
    return { ok: true, value: parsed.data };
  }

  private async readBoundedText(
    response: Response,
  ): Promise<{ ok: true; text: string } | { ok: false; result: HostActionAdapterResult }> {
    const contentLength = response.headers.get("content-length");
    if (contentLength !== null) {
      const declared = Number(contentLength);
      if (Number.isFinite(declared) && declared > MAX_GITHUB_WRITE_RESPONSE_BYTES) {
        return { ok: false, result: failed("GITHUB_RESPONSE_TOO_LARGE", true) };
      }
    }
    if (response.body === null) return { ok: true, text: "" };
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value !== undefined) {
          total += value.byteLength;
          if (total > MAX_GITHUB_WRITE_RESPONSE_BYTES) {
            try {
              await reader.cancel();
            } catch {
              return { ok: false, result: failed("GITHUB_RESPONSE_TOO_LARGE", true) };
            }
            return { ok: false, result: failed("GITHUB_RESPONSE_TOO_LARGE", true) };
          }
          chunks.push(value);
        }
      }
    } catch {
      return { ok: false, result: failed("GITHUB_REQUEST_FAILED", true) };
    }
    try {
      return {
        ok: true,
        text: new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
      };
    } catch {
      return { ok: false, result: failed("GITHUB_INVALID_RESPONSE", true) };
    }
  }

  private async comment(
    payload: GitHubCommentActionPayload,
    token: string | undefined,
  ): Promise<HostActionAdapterResult> {
    const response = await this.send(
      token,
      "POST",
      `/repos/${encodeRepository(payload.repository)}/issues/${payload.number}/comments`,
      { body: payload.body },
      CreatedCommentSchema,
    );
    if (!response.ok) return response.result;
    const id = redactString(String(response.value.id), token).slice(0, 128);
    return executed(
      {
        kind: "github_comment",
        repository: payload.repository,
        number: payload.number,
        commentId: id,
      },
      token,
    );
  }

  private async updateLabels(
    payload: GitHubUpdateLabelsActionPayload,
    token: string | undefined,
  ): Promise<HostActionAdapterResult> {
    const repo = encodeRepository(payload.repository);
    for (const label of payload.remove ?? []) {
      const response = await this.send(
        token,
        "DELETE",
        `/repos/${repo}/issues/${payload.number}/labels/${encodeURIComponent(label)}`,
        undefined,
        LabelResponseSchema,
      );
      if (!response.ok) return response.result;
    }
    if (payload.add !== undefined) {
      const response = await this.send(
        token,
        "POST",
        `/repos/${repo}/issues/${payload.number}/labels`,
        { labels: payload.add },
        LabelResponseSchema,
      );
      if (!response.ok) return response.result;
    }
    return executed(
      {
        kind: "github_labels",
        repository: payload.repository,
        number: payload.number,
        added: payload.add ?? [],
        removed: payload.remove ?? [],
      },
      token,
    );
  }

  private async updateStatus(
    payload: GitHubUpdateStatusActionPayload,
    token: string | undefined,
  ): Promise<HostActionAdapterResult> {
    const response = await this.send(
      token,
      "PATCH",
      `/repos/${encodeRepository(payload.repository)}/issues/${payload.number}`,
      { state: payload.state },
      UpdatedIssueSchema,
    );
    if (!response.ok) return response.result;
    if (response.value.number !== payload.number || response.value.state !== payload.state) {
      return failed("GITHUB_INVALID_RESPONSE", true);
    }
    return executed(
      {
        kind: "github_status",
        repository: payload.repository,
        number: payload.number,
        state: payload.state,
      },
      token,
    );
  }

  private async createSplitIssues(
    payload: GitHubCreateSplitIssuesActionPayload,
    token: string | undefined,
  ): Promise<HostActionAdapterResult> {
    const repo = encodeRepository(payload.repository);
    const numbers: number[] = [];
    for (const item of payload.items) {
      const response = await this.send(
        token,
        "POST",
        `/repos/${repo}/issues`,
        {
          title: item.title,
          body: item.body,
          ...(item.labels === undefined ? {} : { labels: item.labels }),
        },
        CreatedIssueSchema,
      );
      if (!response.ok) {
        if (numbers.length === 0) return response.result;
        const partial = safeOutput(
          {
            kind: "github_split_issues_partial",
            repository: payload.repository,
            numbers,
          },
          token,
        );
        return {
          ...response.result,
          ...(partial === undefined ? {} : { output: partial }),
        };
      }
      numbers.push(response.value.number);
    }
    return executed(
      {
        kind: "github_split_issues",
        repository: payload.repository,
        numbers,
      },
      token,
    );
  }

  private async pushWorkspace(
    token: string | undefined,
    repository: string,
    branch: string,
    parentSha: string,
    baseTreeSha: string,
    message: string,
    files: readonly PreparedFile[],
    createBranch: boolean,
  ): Promise<{ ok: true; commitSha: string } | { ok: false; result: HostActionAdapterResult }> {
    const repo = encodeRepository(repository);
    const treeEntries: Array<{
      path: string;
      mode: string;
      type: string;
      sha: string | null;
    }> = [];
    for (const file of files) {
      if (file.content === undefined) {
        treeEntries.push({ path: file.path, mode: "100644", type: "blob", sha: null });
        continue;
      }
      const blob = await this.send(
        token,
        "POST",
        `/repos/${repo}/git/blobs`,
        { content: file.content.toString("base64"), encoding: "base64" },
        GitObjectSchema,
      );
      if (!blob.ok) return blob;
      if (includesToken(blob.value.sha, token)) {
        return { ok: false, result: failed("GITHUB_INVALID_RESPONSE", true) };
      }
      treeEntries.push({
        path: file.path,
        mode: "100644",
        type: "blob",
        sha: blob.value.sha.toLowerCase(),
      });
    }
    const tree = await this.send(
      token,
      "POST",
      `/repos/${repo}/git/trees`,
      { base_tree: baseTreeSha, tree: treeEntries },
      GitObjectSchema,
    );
    if (!tree.ok) return tree;
    if (includesToken(tree.value.sha, token)) {
      return { ok: false, result: failed("GITHUB_INVALID_RESPONSE", true) };
    }
    const commit = await this.send(
      token,
      "POST",
      `/repos/${repo}/git/commits`,
      { message, tree: tree.value.sha.toLowerCase(), parents: [parentSha] },
      GitObjectSchema,
    );
    if (!commit.ok) return commit;
    if (includesToken(commit.value.sha, token)) {
      return { ok: false, result: failed("GITHUB_INVALID_RESPONSE", true) };
    }
    const commitSha = commit.value.sha.toLowerCase();
    if (createBranch) {
      const created = await this.send(
        token,
        "POST",
        `/repos/${repo}/git/refs`,
        { ref: `refs/heads/${branch}`, sha: commitSha },
        UpdatedRefSchema,
      );
      if (!created.ok) return created;
      if (
        includesToken(created.value.ref, token) ||
        includesToken(created.value.object?.sha, token)
      ) {
        return { ok: false, result: failed("GITHUB_INVALID_RESPONSE", true) };
      }
    } else {
      const updated = await this.send(
        token,
        "PATCH",
        `/repos/${repo}/git/refs/heads/${encodeRefPath(branch)}`,
        { sha: commitSha, force: false },
        UpdatedRefSchema,
      );
      if (!updated.ok) return updated;
      if (
        includesToken(updated.value.ref, token) ||
        includesToken(updated.value.object?.sha, token)
      ) {
        return { ok: false, result: failed("GITHUB_INVALID_RESPONSE", true) };
      }
    }
    return { ok: true, commitSha };
  }

  private async fetchBranchParent(
    token: string | undefined,
    repository: string,
    branch: string,
  ): Promise<
    | { ok: true; parentSha: string; treeSha: string }
    | { ok: false; result: HostActionAdapterResult }
  > {
    const repo = encodeRepository(repository);
    const ref = await this.send(
      token,
      "GET",
      `/repos/${repo}/git/ref/heads/${encodeRefPath(branch)}`,
      undefined,
      GitRefSchema,
    );
    if (!ref.ok) return ref;
    if (includesToken(ref.value.object.sha, token)) {
      return { ok: false, result: failed("GITHUB_INVALID_RESPONSE", true) };
    }
    const parentSha = ref.value.object.sha.toLowerCase();
    const commit = await this.send(
      token,
      "GET",
      `/repos/${repo}/git/commits/${parentSha}`,
      undefined,
      GitCommitSchema,
    );
    if (!commit.ok) return commit;
    if (includesToken(commit.value.tree.sha, token)) {
      return { ok: false, result: failed("GITHUB_INVALID_RESPONSE", true) };
    }
    return { ok: true, parentSha, treeSha: commit.value.tree.sha.toLowerCase() };
  }

  private async createDraftPr(
    input: GitHubActionAdapterInput,
    payload: GitHubCreateDraftPrActionPayload,
    token: string | undefined,
  ): Promise<HostActionAdapterResult> {
    const changes = collectWorkspaceChanges(input);
    if (!changes.ok) return failed(changes.reason, false);
    const parent = await this.fetchBranchParent(token, payload.repository, payload.baseBranch);
    if (!parent.ok) return parent.result;
    const pushed = await this.pushWorkspace(
      token,
      payload.repository,
      payload.headBranch,
      parent.parentSha,
      parent.treeSha,
      payload.commitMessage,
      changes.files,
      true,
    );
    if (!pushed.ok) return pushed.result;
    const created = await this.send(
      token,
      "POST",
      `/repos/${encodeRepository(payload.repository)}/pulls`,
      {
        title: payload.title,
        body: payload.body ?? "",
        head: payload.headBranch,
        base: payload.baseBranch,
        draft: true,
      },
      CreatedPullSchema,
    );
    if (!created.ok) return created.result;
    if (created.value.draft !== true) {
      return failed("GITHUB_INVALID_RESPONSE", true);
    }
    return executed(
      {
        kind: "github_draft_pr",
        repository: payload.repository,
        number: created.value.number,
        draft: true,
        headBranch: payload.headBranch,
        baseBranch: payload.baseBranch,
        ...(created.value.html_url === undefined ? {} : { url: created.value.html_url }),
      },
      token,
    );
  }

  private async updatePr(
    input: GitHubActionAdapterInput,
    payload: GitHubUpdatePrActionPayload,
    token: string | undefined,
  ): Promise<HostActionAdapterResult> {
    let changes: PreparedFile[] | undefined;
    if (payload.pushChanges === true) {
      const collected = collectWorkspaceChanges(input);
      if (!collected.ok) return failed(collected.reason, false);
      changes = collected.files;
    }
    let pushed = false;
    if (payload.pushChanges === true) {
      const pull = await this.send(
        token,
        "GET",
        `/repos/${encodeRepository(payload.repository)}/pulls/${payload.number}`,
        undefined,
        PullHeadSchema,
      );
      if (!pull.ok) return pull.result;
      if (includesToken(pull.value.head.ref, token) || includesToken(pull.value.base.ref, token)) {
        return failed("GITHUB_INVALID_RESPONSE", true);
      }
      if (!GitHubRefSchema.safeParse(pull.value.head.ref).success) {
        return failed("GITHUB_INVALID_RESPONSE", true);
      }
      if (
        pull.value.head.repo === undefined ||
        pull.value.head.repo === null ||
        pull.value.head.repo.full_name !== payload.repository
      ) {
        return failed("GITHUB_UNSUPPORTED_FORK", true);
      }
      if (pull.value.head.ref === pull.value.base.ref) {
        return failed("GITHUB_INVALID_RESPONSE", true);
      }
      const parent = await this.fetchBranchParent(token, payload.repository, pull.value.head.ref);
      if (!parent.ok) return parent.result;
      if (changes === undefined || changes.length === 0) {
        return failed("CODE_GATE_NO_CHANGES", true);
      }
      const commit = await this.pushWorkspace(
        token,
        payload.repository,
        pull.value.head.ref,
        parent.parentSha,
        parent.treeSha,
        payload.commitMessage ?? "Update pull request",
        changes,
        false,
      );
      if (!commit.ok) return commit.result;
      pushed = true;
    }
    if (payload.title !== undefined || payload.body !== undefined) {
      const updated = await this.send(
        token,
        "PATCH",
        `/repos/${encodeRepository(payload.repository)}/pulls/${payload.number}`,
        {
          ...(payload.title === undefined ? {} : { title: payload.title }),
          ...(payload.body === undefined ? {} : { body: payload.body }),
        },
        UpdatedPullSchema,
      );
      if (!updated.ok) return updated.result;
      if (updated.value.number !== payload.number) {
        return failed("GITHUB_INVALID_RESPONSE", true);
      }
    }
    return executed(
      {
        kind: "github_pr_update",
        repository: payload.repository,
        number: payload.number,
        pushed,
        titleUpdated: payload.title !== undefined,
        bodyUpdated: payload.body !== undefined,
      },
      token,
    );
  }
}

/** Public limits applied to the opt-in GitHub HTTP write adapter. */
export const GITHUB_HTTP_ACTION_LIMITS = {
  maxResponseBytes: MAX_GITHUB_WRITE_RESPONSE_BYTES,
  timeoutMs: GITHUB_WRITE_TIMEOUT_MS,
} as const;
