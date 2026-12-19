import type { TurnCapabilities } from "../capabilities/policy.js";
import type { SkillCatalogEntry } from "../capabilities/skills.js";
import type { ToolCatalogEntry } from "../capabilities/tools.js";
import type { RequestMetadata, RequestSource, SessionMessage } from "./schemas.js";

/** Bounded context supplied to a runtime adapter for one session turn. */
export interface SessionTurnInput {
  sessionId: string;
  repository: string;
  workspaceRoot?: string;
  turn: number;
  source: RequestSource;
  metadata?: RequestMetadata;
  history: SessionMessage[];
  pendingQuestion?: string;
  userMessage: string;
  repairFeedback?: string;
  skills: readonly SkillCatalogEntry[];
  tools: readonly ToolCatalogEntry[];
}

/** Narrow runtime seam implemented by the scripted double and later Foundry. */
export interface AgentRuntime {
  runTurn(input: SessionTurnInput, capabilities?: TurnCapabilities): unknown | Promise<unknown>;
}

/** Deterministic offline runtime double that returns scripted turn envelopes. */
export class ScriptedRuntime implements AgentRuntime {
  readonly calls: SessionTurnInput[] = [];
  private readonly turns: readonly unknown[];

  constructor(turns: readonly unknown[]) {
    this.turns = [...turns];
  }

  async runTurn(input: SessionTurnInput): Promise<unknown> {
    this.calls.push(structuredClone(input));
    const entry = this.turns[input.turn - 1];
    if (entry === undefined) {
      throw new Error(`Scripted runtime has no turn for turn ${input.turn}`);
    }
    return structuredClone(entry);
  }
}
