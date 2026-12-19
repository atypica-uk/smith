import type {
  AgentDescriptor,
  FoundryConfig,
  RunInput,
  RunResult,
  ToolContext,
  ToolDescriptor,
} from "@atypica/foundry";
import type { FoundryEngine, FoundryEngineFactory } from "../src/index.js";
import { TurnEnvelopeSchema } from "../src/index.js";

export interface ScriptedFoundryCall {
  index: number;
  config: FoundryConfig;
  agentID: string;
  agent: AgentDescriptor | undefined;
  runInput: RunInput;
  tools: Map<string, ToolDescriptor>;
  executeTool(name: string, input: unknown): Promise<{ content: string; isError?: boolean }>;
}

export interface ScriptedFoundryFactory {
  factory: FoundryEngineFactory;
  calls: ScriptedFoundryCall[];
  closeCount(): number;
}

export function createScriptedFoundryFactory(
  onRun: (call: ScriptedFoundryCall) => unknown | Promise<unknown>,
): ScriptedFoundryFactory {
  const calls: ScriptedFoundryCall[] = [];
  let closeCount = 0;
  const toolContext = (): ToolContext => ({
    signal: new AbortController().signal,
    progress: async () => {},
  });
  const factory: FoundryEngineFactory = async (config: FoundryConfig): Promise<FoundryEngine> => ({
    async run(agentID: AgentDescriptor | string, runInput: RunInput): Promise<RunResult> {
      const index = calls.length;
      const tools = new Map((config.tools ?? []).map((tool) => [tool.name, tool]));
      const agents = Array.isArray(config.agents) ? config.agents : [];
      const agent =
        typeof agentID === "string" ? agents.find((entry) => entry.id === agentID) : agentID;
      const call: ScriptedFoundryCall = {
        index,
        config,
        agentID: typeof agentID === "string" ? agentID : agentID.id,
        agent,
        runInput,
        tools,
        async executeTool(name, input) {
          const tool = tools.get(name);
          if (tool === undefined) return { content: `Unknown tool ${name}`, isError: true };
          return await tool.execute(input, toolContext());
        },
      };
      calls.push(call);
      const envelope = await onRun(call);
      const parsed = TurnEnvelopeSchema.safeParse(envelope);
      return {
        runID: `run_${index}`,
        sessionID: `ses_foundry_${index}`,
        output: parsed.success ? JSON.stringify(parsed.data) : String(envelope),
        status: "completed",
        ...(parsed.success ? { value: parsed.data } : {}),
        usage: {
          inputTokens: 10,
          outputTokens: 5,
          cost: 0,
          costSource: "estimated",
          reported: true,
        },
      };
    },
    async close() {
      closeCount += 1;
    },
  });
  return { factory, calls, closeCount: () => closeCount };
}
