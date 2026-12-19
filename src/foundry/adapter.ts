import {
  createFoundry,
  defineModelPolicy,
  isFoundryError,
  type AgentDescriptor,
  type Budget,
  type FoundryConfig,
  type ModelPolicy,
  type ModelSets,
  type RunInput,
  type RunResult,
  type RuntimeOptions,
} from "@atypica/foundry";
import type { TurnCapabilities } from "../capabilities/policy.js";
import type { AgentRuntime, SessionTurnInput } from "../session/runtime.js";
import { TurnEnvelopeSchema } from "../session/schemas.js";
import { buildFoundryTurnConfig, MAX_FOUNDRY_OUTPUT_REPAIRS } from "./config.js";
import { FoundryAdapterError } from "./errors.js";
import {
  resolveFoundryBudget,
  resolveFoundryModelConfig,
  resolveFoundryModelSets,
} from "./model.js";

/** Narrow Foundry engine surface consumed by the Smith adapter. */
export interface FoundryEngine {
  run(agent: AgentDescriptor | string, input: RunInput): Promise<RunResult>;
  close(): Promise<void>;
}

/** Creates a Foundry engine for one turn's validated configuration. */
export type FoundryEngineFactory = (config: FoundryConfig) => Promise<FoundryEngine>;

/** Options for constructing Smith's Foundry runtime adapter. */
export interface FoundryAgentRuntimeOptions {
  env?: NodeJS.ProcessEnv;
  providerID?: string;
  modelID?: string;
  modelPolicy?: ModelPolicy;
  modelSets?: ModelSets;
  budget?: Budget;
  runtime?: RuntimeOptions;
  retry?: FoundryConfig["retry"];
  outputRepairs?: number;
  engineFactory?: FoundryEngineFactory;
}

const defaultEngineFactory: FoundryEngineFactory = async (config) => createFoundry(config);

/**
 * Real Foundry-backed Smith runtime adapter. Each turn builds a fresh
 * policy-scoped Foundry config/tool set, runs one structured-output agent turn
 * under a bounded budget, closes the engine and returns the validated turn
 * envelope. Tests inject a scripted Foundry engine factory at this boundary.
 */
export class FoundryAgentRuntime implements AgentRuntime {
  readonly modelPolicy: ModelPolicy;
  readonly budget: Budget;
  private readonly modelSets: ModelSets | undefined;
  private readonly runtime: RuntimeOptions | undefined;
  private readonly retry: FoundryConfig["retry"] | undefined;
  private readonly outputRepairs: number;
  private readonly engineFactory: FoundryEngineFactory;

  constructor(options: FoundryAgentRuntimeOptions = {}) {
    if (options.modelPolicy === undefined) {
      const resolved = resolveFoundryModelConfig({
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.providerID === undefined ? {} : { providerID: options.providerID }),
        ...(options.modelID === undefined ? {} : { modelID: options.modelID }),
      });
      this.modelPolicy = resolved.modelPolicy;
    } else {
      const modelEnv = options.env ?? process.env;
      if (
        options.providerID !== undefined ||
        options.modelID !== undefined ||
        modelEnv.SMITH_MODEL_PROVIDER !== undefined ||
        modelEnv.SMITH_MODEL_ID !== undefined
      ) {
        throw new FoundryAdapterError(
          "INVALID_MODEL_CONFIG",
          "modelPolicy cannot be combined with providerID/modelID or SMITH_MODEL_PROVIDER/SMITH_MODEL_ID",
        );
      }
      try {
        this.modelPolicy = defineModelPolicy(options.modelPolicy);
      } catch {
        throw new FoundryAdapterError("INVALID_MODEL_CONFIG", "Invalid Foundry model policy");
      }
    }
    this.modelSets = resolveFoundryModelSets(options.modelSets);
    this.budget = resolveFoundryBudget(
      options.budget === undefined
        ? { ...(options.env === undefined ? {} : { env: options.env }) }
        : { budget: options.budget },
    );
    const outputRepairs = options.outputRepairs ?? 1;
    if (
      !Number.isInteger(outputRepairs) ||
      outputRepairs < 0 ||
      outputRepairs > MAX_FOUNDRY_OUTPUT_REPAIRS
    ) {
      throw new FoundryAdapterError(
        "INVALID_FOUNDRY_OPTIONS",
        `outputRepairs must be an integer between 0 and ${MAX_FOUNDRY_OUTPUT_REPAIRS}`,
      );
    }
    this.outputRepairs = outputRepairs;
    this.runtime = options.runtime;
    this.retry = options.retry;
    this.engineFactory = options.engineFactory ?? defaultEngineFactory;
  }

  /** Runs one Smith session turn through Foundry and returns its validated envelope. */
  async runTurn(input: SessionTurnInput, capabilities?: TurnCapabilities): Promise<unknown> {
    if (capabilities === undefined) {
      throw new FoundryAdapterError(
        "MISSING_CAPABILITIES",
        "FoundryAgentRuntime requires Smith turn capabilities",
      );
    }
    const turn = buildFoundryTurnConfig(input, capabilities, {
      modelPolicy: this.modelPolicy,
      ...(this.modelSets === undefined ? {} : { modelSets: this.modelSets }),
      budget: this.budget,
      ...(this.runtime === undefined ? {} : { runtime: this.runtime }),
      ...(this.retry === undefined ? {} : { retry: this.retry }),
      outputRepairs: this.outputRepairs,
    });
    let engine: FoundryEngine;
    try {
      engine = await this.engineFactory(turn.config);
    } catch {
      throw new FoundryAdapterError("ENGINE_BOOT_FAILED", "Unable to start Foundry runtime");
    }
    let result: RunResult | undefined;
    let runError: unknown;
    try {
      result = await engine.run(turn.agent.id, turn.runInput);
    } catch (error) {
      runError = error;
    }
    let closeError: unknown;
    try {
      await engine.close();
    } catch (error) {
      closeError = error;
    }
    if (closeError !== undefined) {
      throw new FoundryAdapterError("ENGINE_CLOSE_FAILED", "Foundry runtime cleanup failed");
    }
    if (runError !== undefined || result === undefined) {
      const suffix = isFoundryError(runError) ? ` (${runError.code})` : "";
      throw new FoundryAdapterError("ENGINE_RUN_FAILED", `Foundry run failed${suffix}`);
    }
    if (result.status !== "completed") {
      const suffix = isFoundryError(result.error) ? ` (${result.error.code})` : "";
      throw new FoundryAdapterError(
        "ENGINE_RUN_FAILED",
        `Foundry run did not complete (${result.status})${suffix}`,
      );
    }
    const parsed = TurnEnvelopeSchema.safeParse(result.value);
    if (!parsed.success) {
      throw new FoundryAdapterError(
        "INVALID_FOUNDRY_OUTPUT",
        "Foundry run returned an invalid turn envelope",
      );
    }
    return parsed.data;
  }
}
