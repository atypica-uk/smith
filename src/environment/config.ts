import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { EnvironmentError } from "./errors.js";

/** Version of the repository environment config schema. */
export const ENVIRONMENT_SCHEMA_VERSION = 1;

/** Maximum environment config file size in bytes. */
export const MAX_ENVIRONMENT_CONFIG_BYTES = 64_000;

/** Maximum configured command entries across all named groups. */
export const MAX_ENVIRONMENT_COMMANDS = 16;

/** Maximum arguments accepted for one configured command. */
export const MAX_COMMAND_ARGS = 64;

/** Maximum length of one configured command argument. */
export const MAX_COMMAND_ARG_CHARS = 2_048;

/** Maximum length of a configured executable name. */
export const MAX_COMMAND_CHARS = 256;

/** Default timeout for one configured command in milliseconds. */
export const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;

/** Minimum configurable command timeout in milliseconds. */
export const MIN_COMMAND_TIMEOUT_MS = 100;

/** Maximum configurable command timeout in milliseconds. */
export const MAX_COMMAND_TIMEOUT_MS = 300_000;

/** Default captured output limit per command stream in bytes. */
export const DEFAULT_COMMAND_OUTPUT_BYTES = 16_384;

/** Minimum configurable command output limit per stream in bytes. */
export const MIN_COMMAND_OUTPUT_BYTES = 256;

/** Maximum configurable command output limit per stream in bytes. */
export const MAX_COMMAND_OUTPUT_BYTES = 65_536;

const nonBlank = (value: string): boolean => value.trim().length > 0;

const CommandNameSchema = z
  .string()
  .min(1)
  .max(32)
  .regex(/^[a-z][a-z0-9-]*$/);

const CommandSpecSchema = z
  .strictObject({
    command: z
      .string()
      .min(1)
      .max(MAX_COMMAND_CHARS)
      .refine((value) => nonBlank(value) && !value.includes("\0"), {
        message: "Command executable must be a non-empty string without NUL bytes",
      }),
    args: z.array(z.string().max(MAX_COMMAND_ARG_CHARS)).max(MAX_COMMAND_ARGS).optional(),
    cwd: z
      .string()
      .min(1)
      .max(512)
      .refine(
        (value) =>
          nonBlank(value) &&
          !value.includes("\0") &&
          !path.isAbsolute(value) &&
          !/^[A-Za-z]:/.test(value) &&
          !value.split(/[\\/]/).includes(".."),
        { message: "Command cwd must be a relative workspace path" },
      )
      .optional(),
    timeoutMs: z.number().int().min(MIN_COMMAND_TIMEOUT_MS).max(MAX_COMMAND_TIMEOUT_MS).optional(),
    maxOutputBytes: z
      .number()
      .int()
      .min(MIN_COMMAND_OUTPUT_BYTES)
      .max(MAX_COMMAND_OUTPUT_BYTES)
      .optional(),
  })
  .strict();

/** One argv command configured for a repository environment. */
export type CommandSpec = z.infer<typeof CommandSpecSchema>;

/** Versioned host-supplied environment config with named command arrays. */
export const EnvironmentConfigSchema = z
  .strictObject({
    version: z.literal(ENVIRONMENT_SCHEMA_VERSION),
    commands: z.record(CommandNameSchema, z.array(CommandSpecSchema).min(1).max(8)).refine(
      (commands) => {
        const names = Object.keys(commands);
        const total = Object.values(commands).reduce((sum, list) => sum + list.length, 0);
        return names.length >= 1 && names.length <= 8 && total <= MAX_ENVIRONMENT_COMMANDS;
      },
      {
        message: `Environment config must define 1-8 named command groups and at most ${MAX_ENVIRONMENT_COMMANDS} commands`,
      },
    ),
  })
  .strict();
/** Validated repository environment config. */
export type EnvironmentConfig = z.infer<typeof EnvironmentConfigSchema>;

function describeIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 3)
    .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "root"}: ${issue.message}`)
    .join("; ");
}

/** Validates a host-supplied environment config object. */
export function validateEnvironmentConfig(input: unknown): EnvironmentConfig {
  const parsed = EnvironmentConfigSchema.safeParse(input);
  if (!parsed.success) {
    throw new EnvironmentError(
      "INVALID_ENVIRONMENT_CONFIG",
      `Invalid environment config: ${describeIssues(parsed.error)}`,
    );
  }
  return parsed.data;
}

/**
 * Loads a versioned environment config from an explicit host-supplied JSON
 * path. Repository/PR files are never auto-discovered.
 */
export function loadEnvironmentConfig(filePath: string): EnvironmentConfig {
  if (typeof filePath !== "string" || filePath.trim() === "") {
    throw new EnvironmentError("INVALID_ENVIRONMENT_PATH", "Environment config path is empty");
  }
  const resolved = path.resolve(filePath);
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(resolved);
  } catch {
    throw new EnvironmentError(
      "ENVIRONMENT_CONFIG_NOT_FOUND",
      "Environment config file was not found",
    );
  }
  if (!stats.isFile()) {
    throw new EnvironmentError("INVALID_ENVIRONMENT_PATH", "Environment config path is not a file");
  }
  if (stats.size > MAX_ENVIRONMENT_CONFIG_BYTES) {
    throw new EnvironmentError(
      "ENVIRONMENT_CONFIG_TOO_LARGE",
      "Environment config file exceeds the size limit",
    );
  }
  let raw: string;
  try {
    raw = readFileSync(resolved, "utf8");
  } catch {
    throw new EnvironmentError(
      "ENVIRONMENT_CONFIG_NOT_FOUND",
      "Environment config file could not be read",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new EnvironmentError(
      "INVALID_ENVIRONMENT_CONFIG",
      "Environment config is not valid JSON",
    );
  }
  return validateEnvironmentConfig(parsed);
}
