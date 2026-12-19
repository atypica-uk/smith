import { z } from "zod";
import { CapabilityError } from "./errors.js";

/** Maximum number of registered tools. */
export const MAX_TOOLS = 128;

/** Maximum number of registered tool providers. */
export const MAX_TOOL_PROVIDERS = 32;

/** Maximum length of a tool name. */
export const MAX_TOOL_NAME_CHARS = 64;

/** Maximum length of a tool description. */
export const MAX_TOOL_DESCRIPTION_CHARS = 500;

/** Maximum serialized tool input size in bytes. */
export const MAX_TOOL_INPUT_BYTES = 32_768;

/** Maximum raw content length accepted from a tool before policy truncation. */
export const MAX_TOOL_RAW_CONTENT_CHARS = 1_000_000;

/** Schema for model-visible tool names. */
export const ToolNameSchema = z
  .string()
  .min(1)
  .max(MAX_TOOL_NAME_CHARS)
  .regex(/^[a-z][a-z0-9_-]*$/);

/** Capability scope for a tool invocation. */
export const ToolScopeSchema = z.enum(["read", "write"]);
/** Whether a tool only reads or can cause writes. */
export type ToolScope = z.infer<typeof ToolScopeSchema>;

/** Host context supplied when a tool executes. */
export interface ToolExecutionContext {
  workspaceRoot?: string;
  sessionId?: string;
  turn?: number;
}

/** The bounded result returned by a tool. */
export interface ToolResult {
  content: string;
  isError?: boolean;
  truncated?: boolean;
}

/** Schema used to validate tool results at the host boundary. */
export const ToolResultSchema = z
  .strictObject({
    content: z.string().max(MAX_TOOL_RAW_CONTENT_CHARS),
    isError: z.boolean().optional(),
    truncated: z.boolean().optional(),
  })
  .strict();

/** A model-callable tool with a strict input schema and a host executor. */
export interface ToolDefinition {
  name: string;
  description: string;
  scope: ToolScope;
  inputSchema: z.ZodType;
  execute(input: unknown, context: ToolExecutionContext): Promise<ToolResult> | ToolResult;
}

/** A host-registered group of tools from one integration or capability source. */
export interface ToolProvider {
  id: string;
  tools: readonly ToolDefinition[];
}

/** Catalog metadata and JSON Schema exposed for one registered tool. */
export interface ToolCatalogEntry {
  name: string;
  description: string;
  scope: ToolScope;
  provider: string;
  inputSchema: Record<string, unknown>;
}

const ProviderIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9-]*$/);

const ToolDescriptionSchema = z
  .string()
  .min(1)
  .max(MAX_TOOL_DESCRIPTION_CHARS)
  .refine((value) => value.trim().length > 0, {
    message: "Tool description must not be blank",
  });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isZodSchema(value: unknown): value is z.ZodType {
  return isRecord(value) && typeof value.safeParse === "function";
}

function jsonSchemaFor(name: string, schema: z.ZodType): Record<string, unknown> {
  let converted: unknown;
  try {
    converted = z.toJSONSchema(schema, { io: "input" });
  } catch {
    throw new CapabilityError("INVALID_TOOL", `Tool ${name} input schema cannot be converted`);
  }
  if (!isRecord(converted) || converted.type !== "object") {
    throw new CapabilityError("INVALID_TOOL", `Tool ${name} input schema must describe an object`);
  }
  return converted as Record<string, unknown>;
}

/**
 * Validates and returns a tool definition for host provider registration.
 *
 * Throws `CapabilityError("INVALID_TOOL")` for malformed metadata, an invalid
 * Zod input schema, an unconvertible/non-object schema or a missing executor.
 */
export function defineTool(input: ToolDefinition): ToolDefinition {
  if (!isRecord(input)) {
    throw new CapabilityError("INVALID_TOOL", "Tool definition must be an object");
  }
  const allowedKeys = new Set(["name", "description", "scope", "inputSchema", "execute"]);
  for (const key of Object.keys(input)) {
    if (!allowedKeys.has(key)) {
      throw new CapabilityError("INVALID_TOOL", `Tool definition has unknown field: ${key}`);
    }
  }
  const name = ToolNameSchema.safeParse(input.name);
  if (!name.success) {
    throw new CapabilityError("INVALID_TOOL", "Tool name is invalid");
  }
  const description = ToolDescriptionSchema.safeParse(input.description);
  if (!description.success) {
    throw new CapabilityError("INVALID_TOOL", `Tool ${name.data} description is invalid`);
  }
  const scope = ToolScopeSchema.safeParse(input.scope);
  if (!scope.success) {
    throw new CapabilityError("INVALID_TOOL", `Tool ${name.data} scope is invalid`);
  }
  if (!isZodSchema(input.inputSchema)) {
    throw new CapabilityError("INVALID_TOOL", `Tool ${name.data} input schema is invalid`);
  }
  jsonSchemaFor(name.data, input.inputSchema);
  if (typeof input.execute !== "function") {
    throw new CapabilityError("INVALID_TOOL", `Tool ${name.data} executor must be a function`);
  }
  return {
    name: name.data,
    description: description.data,
    scope: scope.data,
    inputSchema: input.inputSchema,
    execute: input.execute,
  };
}

interface StoredTool {
  definition: ToolDefinition;
  provider: string;
  jsonSchema: Record<string, unknown>;
}

function validateProvider(provider: unknown): ToolProvider {
  if (!isRecord(provider)) {
    throw new CapabilityError("INVALID_TOOL_PROVIDER", "Tool provider must be an object");
  }
  const allowedKeys = new Set(["id", "tools"]);
  for (const key of Object.keys(provider)) {
    if (!allowedKeys.has(key)) {
      throw new CapabilityError("INVALID_TOOL_PROVIDER", "Tool provider has unknown field");
    }
  }
  const id = ProviderIdSchema.safeParse(provider.id);
  if (!id.success) {
    throw new CapabilityError("INVALID_TOOL_PROVIDER", "Tool provider id is invalid");
  }
  if (!Array.isArray(provider.tools) || provider.tools.length === 0) {
    throw new CapabilityError(
      "INVALID_TOOL_PROVIDER",
      `Tool provider ${id.data} must declare at least one tool`,
    );
  }
  return { id: id.data, tools: provider.tools as ToolDefinition[] };
}

/**
 * Host registry of tool providers. Providers register definitions and execute
 * only through a policy-scoped capability layer; repository/PR config never
 * loads providers or packages implicitly.
 */
export class ToolRegistry {
  private readonly tools = new Map<string, StoredTool>();
  private readonly providers = new Set<string>();

  constructor(providers: readonly ToolProvider[] = []) {
    for (const provider of providers) {
      this.registerProvider(provider);
    }
  }

  /** Registers one provider atomically, rejecting duplicates and invalid tools. */
  registerProvider(provider: ToolProvider): void {
    const checked = validateProvider(provider);
    if (this.providers.has(checked.id)) {
      throw new CapabilityError(
        "DUPLICATE_TOOL_PROVIDER",
        `Duplicate tool provider: ${checked.id}`,
      );
    }
    if (this.providers.size >= MAX_TOOL_PROVIDERS) {
      throw new CapabilityError(
        "INVALID_TOOL_PROVIDER",
        `Tool providers exceed ${MAX_TOOL_PROVIDERS}`,
      );
    }
    const additions = new Map<string, StoredTool>();
    for (const tool of checked.tools) {
      const definition = defineTool(tool);
      if (additions.has(definition.name) || this.tools.has(definition.name)) {
        throw new CapabilityError("DUPLICATE_TOOL", `Duplicate tool name: ${definition.name}`);
      }
      if (this.tools.size + additions.size >= MAX_TOOLS) {
        throw new CapabilityError(
          "INVALID_TOOL_PROVIDER",
          `Tool registry exceeds ${MAX_TOOLS} tools`,
        );
      }
      additions.set(definition.name, {
        definition,
        provider: checked.id,
        jsonSchema: jsonSchemaFor(definition.name, definition.inputSchema),
      });
    }
    this.providers.add(checked.id);
    for (const [name, stored] of additions) {
      this.tools.set(name, stored);
    }
  }

  /** Returns catalog metadata for all registered tools, sorted by name. */
  catalog(): ToolCatalogEntry[] {
    return [...this.tools.values()]
      .map(({ definition, provider, jsonSchema }) => ({
        name: definition.name,
        description: definition.description,
        scope: definition.scope,
        provider,
        inputSchema: structuredClone(jsonSchema),
      }))
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  /** Looks up one registered tool definition by name. */
  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name)?.definition;
  }

  /** Reports whether a tool name is registered. */
  has(name: string): boolean {
    return this.tools.has(name);
  }
}
