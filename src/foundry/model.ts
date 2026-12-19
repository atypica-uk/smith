import {
  defineModelPolicy,
  defineModelSets,
  type Budget,
  type ModelPolicy,
  type ModelSets,
  validateBudget,
} from "@atypica/foundry";
import { FoundryAdapterError } from "./errors.js";

/** Default provider for the local Foundry model smoke configuration. */
export const DEFAULT_SMITH_MODEL_PROVIDER = "ollama";

/** Default local model id for the Foundry model policy. */
export const DEFAULT_SMITH_MODEL_ID = "qwen3-coder:latest";

/** Default per-run turn budget for Smith Foundry runs. */
export const DEFAULT_SMITH_MAX_TURNS = 8;

/** Maximum accepted SMITH_MAX_TURNS value. */
export const MAX_SMITH_MAX_TURNS = 64;

/** Maximum accepted SMITH_MAX_TOKENS value. */
export const MAX_SMITH_MAX_TOKENS = 10_000_000;

/** Maximum accepted SMITH_MAX_DURATION_MS value. */
export const MAX_SMITH_MAX_DURATION_MS = 3_600_000;

/** Maximum accepted SMITH_MAX_COST_USD value. */
export const MAX_SMITH_MAX_COST_USD = 1_000;

/** Options for resolving Smith's Foundry model policy from a host configuration. */
export interface FoundryModelOptions {
  env?: NodeJS.ProcessEnv;
  providerID?: string;
  modelID?: string;
}

/** Resolved provider/model pair and matching all-tier Foundry model policy. */
export interface ResolvedFoundryModelConfig {
  providerID: string;
  modelID: string;
  modelPolicy: ModelPolicy;
}

/** Options for resolving a bounded Foundry run budget. */
export interface FoundryBudgetOptions {
  env?: NodeJS.ProcessEnv;
  budget?: Budget;
}

function envString(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: string,
  explicit: string | undefined,
): string {
  if (explicit !== undefined) {
    if (explicit.trim() === "") {
      throw new FoundryAdapterError("INVALID_MODEL_CONFIG", `${name} must not be empty`);
    }
    return explicit.trim();
  }
  const value = env[name];
  if (value === undefined) return fallback;
  if (value.trim() === "") {
    throw new FoundryAdapterError("INVALID_MODEL_CONFIG", `${name} must not be empty`);
  }
  return value.trim();
}

function envNumber(
  env: NodeJS.ProcessEnv,
  name: string,
  options: { integer: boolean; min: number; max: number },
): number | undefined {
  const raw = env[name];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") {
    throw new FoundryAdapterError("INVALID_BUDGET", `${name} must not be empty`);
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value) || (options.integer && !Number.isInteger(value))) {
    throw new FoundryAdapterError(
      "INVALID_BUDGET",
      `${name} must be a ${options.integer ? "finite integer" : "finite number"}`,
    );
  }
  if (value < options.min || value > options.max) {
    throw new FoundryAdapterError(
      "INVALID_BUDGET",
      `${name} must be between ${options.min} and ${options.max}`,
    );
  }
  return value;
}

/**
 * Resolves an all-tier Foundry model policy from explicit values or
 * `SMITH_MODEL_PROVIDER` / `SMITH_MODEL_ID` (local Ollama defaults).
 */
export function resolveFoundryModelConfig(
  options: FoundryModelOptions = {},
): ResolvedFoundryModelConfig {
  const env = options.env ?? process.env;
  const providerID = envString(
    env,
    "SMITH_MODEL_PROVIDER",
    DEFAULT_SMITH_MODEL_PROVIDER,
    options.providerID,
  );
  const modelID = envString(env, "SMITH_MODEL_ID", DEFAULT_SMITH_MODEL_ID, options.modelID);
  const model = { providerID, modelID };
  try {
    const modelPolicy = defineModelPolicy({
      tiers: { fast: model, balanced: model, powerful: model },
      defaultTier: "balanced",
    });
    return { providerID, modelID, modelPolicy };
  } catch {
    throw new FoundryAdapterError("INVALID_MODEL_CONFIG", "Invalid Foundry model policy");
  }
}

/**
 * Resolves a bounded Foundry run budget from an explicit budget or
 * `SMITH_MAX_TURNS`, `SMITH_MAX_TOKENS`, `SMITH_MAX_COST_USD` and
 * `SMITH_MAX_DURATION_MS` environment values.
 */
export function resolveFoundryBudget(options: FoundryBudgetOptions = {}): Budget {
  if (options.budget !== undefined) {
    try {
      return validateBudget(options.budget);
    } catch {
      throw new FoundryAdapterError("INVALID_BUDGET", "Invalid Foundry run budget");
    }
  }
  const env = options.env ?? process.env;
  const maxTurns =
    envNumber(env, "SMITH_MAX_TURNS", {
      integer: true,
      min: 1,
      max: MAX_SMITH_MAX_TURNS,
    }) ?? DEFAULT_SMITH_MAX_TURNS;
  const maxTokens = envNumber(env, "SMITH_MAX_TOKENS", {
    integer: true,
    min: 1,
    max: MAX_SMITH_MAX_TOKENS,
  });
  const maxCost = envNumber(env, "SMITH_MAX_COST_USD", {
    integer: false,
    min: 0,
    max: MAX_SMITH_MAX_COST_USD,
  });
  const maxDurationMs = envNumber(env, "SMITH_MAX_DURATION_MS", {
    integer: true,
    min: 1,
    max: MAX_SMITH_MAX_DURATION_MS,
  });
  const budget: Budget = {
    maxTurns,
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(maxCost === undefined ? {} : { maxCost }),
    ...(maxDurationMs === undefined ? {} : { maxDurationMs }),
  };
  try {
    return validateBudget(budget);
  } catch {
    throw new FoundryAdapterError("INVALID_BUDGET", "Invalid Foundry run budget");
  }
}

/** Validates and returns optional named Foundry model sets. */
export function resolveFoundryModelSets(modelSets: ModelSets | undefined): ModelSets | undefined {
  if (modelSets === undefined) return undefined;
  try {
    return defineModelSets(modelSets);
  } catch {
    throw new FoundryAdapterError("INVALID_MODEL_CONFIG", "Invalid Foundry model sets");
  }
}
