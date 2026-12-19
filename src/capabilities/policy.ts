import { realpathSync, statSync } from "node:fs";
import { z } from "zod";
import { CapabilityError } from "./errors.js";
import type { SkillCatalogEntry, SkillDocument, SkillRegistry } from "./skills.js";
import {
  MAX_TOOL_INPUT_BYTES,
  ToolNameSchema,
  ToolResultSchema,
  type ToolCatalogEntry,
  type ToolExecutionContext,
  type ToolRegistry,
  type ToolResult,
  type ToolScope,
} from "./tools.js";

/** Default maximum bytes of a tool result returned to the model. */
export const DEFAULT_MAX_TOOL_OUTPUT_BYTES = 16_384;

/** Minimum configurable tool output limit in bytes. */
export const MIN_TOOL_OUTPUT_BYTES = 256;

/** Maximum configurable tool output limit in bytes. */
export const MAX_TOOL_OUTPUT_BYTES = 65_536;

const TOOL_POLICY_LIST_LIMIT = 64;

const PolicyToolListSchema = z
  .array(ToolNameSchema)
  .max(TOOL_POLICY_LIST_LIMIT)
  .refine((values) => new Set(values).size === values.length, {
    message: "Tool names must be unique",
  });

/** Per-session capability policy controlling tool visibility and write access. */
export const CapabilityPolicySchema = z
  .strictObject({
    allowedTools: PolicyToolListSchema.optional(),
    deniedTools: PolicyToolListSchema.optional(),
    allowWrite: z.boolean().optional(),
    maxOutputBytes: z
      .number()
      .int()
      .min(MIN_TOOL_OUTPUT_BYTES)
      .max(MAX_TOOL_OUTPUT_BYTES)
      .optional(),
  })
  .strict();
/** Validated per-session capability policy. */
export type CapabilityPolicy = z.infer<typeof CapabilityPolicySchema>;

/** Host-side audit event for one skill read or tool call (never contains payloads). */
export interface CapabilityAuditEvent {
  kind: "skill_read" | "tool_call";
  name: string;
  status: "ok" | "denied" | "error";
  durationMs: number;
  sessionId?: string;
  turn?: number;
  inputBytes?: number;
  outputBytes?: number;
  truncated?: boolean;
  errorCode?: string;
}

/** Best-effort host audit hook receiving bounded capability events. */
export type CapabilityAuditHook = (event: CapabilityAuditEvent) => void;

/** Host capabilities exposed to a runtime adapter during one turn. */
export interface TurnCapabilities {
  /** Reads bounded guidance body for one registered skill id. */
  readSkill(skillId: string): SkillDocument;
  /** Executes one policy-checked, input-validated, output-bounded tool call. */
  executeTool(name: string, input: unknown): Promise<ToolResult>;
}

/** Options for creating a per-turn policy-scoped capability view. */
export interface CapabilityScopeOptions {
  skills: SkillRegistry;
  tools: ToolRegistry;
  policy?: CapabilityPolicy;
  workspaceRoot?: string;
  sessionId?: string;
  turn?: number;
  audit?: CapabilityAuditHook;
}

function describeIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 3)
    .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "root"}: ${issue.message}`)
    .join("; ");
}

/** Validates a per-session capability policy, defaulting to least privilege. */
export function validateCapabilityPolicy(input: unknown = {}): CapabilityPolicy {
  const parsed = CapabilityPolicySchema.safeParse(input);
  if (!parsed.success) {
    throw new CapabilityError(
      "INVALID_CAPABILITY_POLICY",
      `Invalid capability policy: ${describeIssues(parsed.error)}`,
    );
  }
  return parsed.data;
}

function truncateUtf8(content: string, maxBytes: number): { content: string; truncated: boolean } {
  if (Buffer.byteLength(content, "utf8") <= maxBytes) {
    return { content, truncated: false };
  }
  const marker = "\n[truncated]";
  const markerBytes = Buffer.byteLength(marker, "utf8");
  const limit = Math.max(0, maxBytes - markerBytes);
  const buffer = Buffer.from(content, "utf8");
  let end = Math.min(limit, buffer.length);
  let prefix = "";
  while (end > 0) {
    try {
      prefix = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, end));
      break;
    } catch {
      end -= 1;
    }
  }
  return { content: `${prefix}${marker}`, truncated: true };
}

function configurableOptions(options: CapabilityScopeOptions): {
  sessionId?: string;
  turn?: number;
  workspaceRoot?: string;
} {
  const workspaceRoot =
    options.workspaceRoot === undefined
      ? undefined
      : (() => {
          if (typeof options.workspaceRoot !== "string" || options.workspaceRoot.trim() === "") {
            throw new CapabilityError(
              "INVALID_CAPABILITY_CONTEXT",
              "Workspace root must be a non-empty path",
            );
          }
          try {
            if (!statSync(options.workspaceRoot).isDirectory()) {
              throw new CapabilityError(
                "INVALID_CAPABILITY_CONTEXT",
                "Workspace root is not a directory",
              );
            }
            return realpathSync(options.workspaceRoot);
          } catch (error) {
            if (error instanceof CapabilityError) throw error;
            throw new CapabilityError(
              "INVALID_CAPABILITY_CONTEXT",
              "Workspace root is not an existing directory",
            );
          }
        })();
  return {
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    ...(options.turn === undefined ? {} : { turn: options.turn }),
    ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
  };
}

/** A per-turn policy-scoped view over host skill/tool registries with audit hooks. */
export class CapabilityScope implements TurnCapabilities {
  private readonly skills: SkillRegistry;
  private readonly tools: ToolRegistry;
  private readonly allowWrite: boolean;
  private readonly maxOutputBytes: number;
  private readonly allowedTools: Set<string> | undefined;
  private readonly deniedTools: Set<string>;
  private readonly workspaceRoot: string | undefined;
  private readonly sessionId: string | undefined;
  private readonly turn: number | undefined;
  private readonly audit: CapabilityAuditHook | undefined;

  constructor(options: CapabilityScopeOptions) {
    const policy = validateCapabilityPolicy(options.policy ?? {});
    const resolved = configurableOptions(options);
    this.skills = options.skills;
    this.tools = options.tools;
    this.allowWrite = policy.allowWrite === true;
    this.maxOutputBytes = policy.maxOutputBytes ?? DEFAULT_MAX_TOOL_OUTPUT_BYTES;
    this.allowedTools =
      policy.allowedTools === undefined ? undefined : new Set(policy.allowedTools);
    this.deniedTools = new Set(policy.deniedTools ?? []);
    this.workspaceRoot = resolved.workspaceRoot;
    this.sessionId = resolved.sessionId;
    this.turn = resolved.turn;
    this.audit = options.audit;
  }

  /** Returns skill catalog metadata available to the runtime. */
  skillCatalog(): SkillCatalogEntry[] {
    return this.skills.catalog();
  }

  /** Returns only tools permitted by this session's capability policy. */
  toolCatalog(): ToolCatalogEntry[] {
    return this.tools.catalog().filter((entry) => this.isAllowed(entry.name, entry.scope));
  }

  /** Reads one skill and records a bounded audit event. */
  readSkill(skillId: string): SkillDocument {
    const started = Date.now();
    try {
      const document = this.skills.read(skillId);
      this.emit({
        kind: "skill_read",
        name: this.safeName(skillId),
        status: "ok",
        durationMs: Date.now() - started,
        outputBytes: Buffer.byteLength(document.content, "utf8"),
      });
      return document;
    } catch (error) {
      const code = error instanceof CapabilityError ? error.code : "SKILL_READ_FAILED";
      this.emit({
        kind: "skill_read",
        name: this.safeName(skillId),
        status: "error",
        durationMs: Date.now() - started,
        errorCode: code,
      });
      if (error instanceof CapabilityError) throw error;
      throw new CapabilityError("SKILL_READ_FAILED", "Unable to read skill");
    }
  }

  /** Executes a policy-checked tool with bounded input, output and audit. */
  async executeTool(name: string, input: unknown): Promise<ToolResult> {
    const started = Date.now();
    const safeName = this.safeName(name);
    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(input);
    } catch {
      this.emitTool(safeName, "error", started, { errorCode: "INVALID_TOOL_INPUT" });
      throw new CapabilityError("INVALID_TOOL_INPUT", "Tool input must be JSON-serializable");
    }
    const inputBytes = serialized === undefined ? 0 : Buffer.byteLength(serialized, "utf8");
    if (inputBytes > MAX_TOOL_INPUT_BYTES) {
      this.emitTool(safeName, "error", started, {
        inputBytes,
        errorCode: "INVALID_TOOL_INPUT",
      });
      throw new CapabilityError("INVALID_TOOL_INPUT", "Tool input exceeds the size limit");
    }
    const definition = this.tools.get(name);
    if (definition === undefined) {
      this.emitTool(safeName, "error", started, { inputBytes, errorCode: "TOOL_NOT_FOUND" });
      throw new CapabilityError("TOOL_NOT_FOUND", `Tool not found: ${safeName}`);
    }
    if (!this.isAllowed(definition.name, definition.scope)) {
      this.emitTool(safeName, "denied", started, {
        inputBytes,
        errorCode: "CAPABILITY_DENIED",
      });
      throw new CapabilityError(
        "CAPABILITY_DENIED",
        `Tool ${definition.name} is not permitted by the session capability policy`,
      );
    }
    const parsedInput = definition.inputSchema.safeParse(input);
    if (!parsedInput.success) {
      this.emitTool(safeName, "error", started, {
        inputBytes,
        errorCode: "INVALID_TOOL_INPUT",
      });
      throw new CapabilityError(
        "INVALID_TOOL_INPUT",
        `Invalid input for tool ${definition.name}: ${describeIssues(parsedInput.error)}`,
      );
    }
    const context: ToolExecutionContext = {
      ...(this.workspaceRoot === undefined ? {} : { workspaceRoot: this.workspaceRoot }),
      ...(this.sessionId === undefined ? {} : { sessionId: this.sessionId }),
      ...(this.turn === undefined ? {} : { turn: this.turn }),
    };
    let raw: unknown;
    try {
      raw = await definition.execute(parsedInput.data, context);
    } catch (error) {
      if (error instanceof CapabilityError) {
        this.emitTool(safeName, "error", started, {
          inputBytes,
          errorCode: error.code,
        });
        throw error;
      }
      this.emitTool(safeName, "error", started, {
        inputBytes,
        errorCode: "TOOL_EXECUTION_FAILED",
      });
      throw new CapabilityError("TOOL_EXECUTION_FAILED", `Tool ${definition.name} failed`);
    }
    const parsedResult = ToolResultSchema.safeParse(raw);
    if (!parsedResult.success) {
      this.emitTool(safeName, "error", started, {
        inputBytes,
        errorCode: "TOOL_EXECUTION_FAILED",
      });
      throw new CapabilityError(
        "TOOL_EXECUTION_FAILED",
        `Tool ${definition.name} returned an invalid result`,
      );
    }
    const limited = truncateUtf8(parsedResult.data.content, this.maxOutputBytes);
    const truncated = parsedResult.data.truncated === true || limited.truncated;
    const finalResult: ToolResult = {
      content: limited.content,
      ...(parsedResult.data.isError === true ? { isError: true } : {}),
      ...(truncated ? { truncated: true } : {}),
    };
    this.emitTool(safeName, "ok", started, {
      inputBytes,
      outputBytes: Buffer.byteLength(finalResult.content, "utf8"),
      ...(truncated ? { truncated: true } : {}),
    });
    return finalResult;
  }

  private isAllowed(name: string, scope: ToolScope): boolean {
    if (this.deniedTools.has(name)) return false;
    if (this.allowedTools !== undefined && !this.allowedTools.has(name)) return false;
    if (scope === "write" && !this.allowWrite) return false;
    return true;
  }

  private safeName(name: string): string {
    return typeof name === "string" ? name.slice(0, 64) : "(invalid)";
  }

  private emitTool(
    name: string,
    status: "ok" | "denied" | "error",
    started: number,
    details: {
      inputBytes?: number;
      outputBytes?: number;
      truncated?: boolean;
      errorCode?: string;
    },
  ): void {
    this.emit({
      kind: "tool_call",
      name,
      status,
      durationMs: Date.now() - started,
      ...details,
    });
  }

  private emit(event: Omit<CapabilityAuditEvent, "sessionId" | "turn">): void {
    if (this.audit === undefined) return;
    try {
      this.audit({
        ...event,
        ...(this.sessionId === undefined ? {} : { sessionId: this.sessionId }),
        ...(this.turn === undefined ? {} : { turn: this.turn }),
      });
    } catch {
      return;
    }
  }
}
