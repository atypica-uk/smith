import http from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createFoundry, type Foundry } from "@atypica/foundry";
import { describe, expect, it } from "vitest";
import {
  buildFoundryTurnConfig,
  createBuiltinSkillRegistry,
  createBuiltinToolRegistry,
  resolveFoundryModelConfig,
  type SessionTurnInput,
  type TurnCapabilities,
} from "../src/index.js";

interface CapturedRequest {
  body: {
    stream?: boolean;
    messages?: Array<{ role?: string; content?: unknown }>;
    tools?: Array<{ function?: { name?: string }; name?: string; type?: string }>;
  };
}

const MOCK_PROVIDER_ID = "smithmock";
const MOCK_MODEL_ID = "mock-model";
const MOCK_API_KEY_ENV = "SMITH_EMBEDDED_TEST_API_KEY";

function completionChunk(content?: string, toolCalls?: unknown[]): Record<string, unknown> {
  return {
    id: "chatcmpl-embedded-test",
    object: "chat.completion.chunk",
    created: 1,
    model: MOCK_MODEL_ID,
    choices: [
      {
        index: 0,
        delta: {
          role: "assistant",
          ...(content === undefined ? {} : { content }),
          ...(toolCalls === undefined ? {} : { tool_calls: toolCalls }),
        },
        finish_reason: null,
      },
    ],
  };
}

function sendCompletion(
  res: http.ServerResponse,
  body: CapturedRequest["body"],
  content?: string,
  toolCalls?: unknown[],
): void {
  if (body.stream) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const streamedToolCalls = toolCalls?.map((call, index) => ({
      index,
      ...(call as Record<string, unknown>),
    }));
    res.write(`data: ${JSON.stringify(completionChunk(content, streamedToolCalls))}\n\n`);
    res.write(
      `data: ${JSON.stringify({
        ...completionChunk(),
        choices: [
          {
            index: 0,
            delta: {},
            finish_reason: toolCalls === undefined ? "stop" : "tool_calls",
          },
        ],
      })}\n\n`,
    );
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      id: "chatcmpl-embedded-test",
      object: "chat.completion",
      created: 1,
      model: MOCK_MODEL_ID,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            ...(content === undefined ? {} : { content }),
            ...(toolCalls === undefined ? {} : { tool_calls: toolCalls }),
          },
          finish_reason: toolCalls === undefined ? "stop" : "tool_calls",
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
  );
}

function systemTextOf(request: CapturedRequest): string {
  for (const message of request.body.messages ?? []) {
    if (typeof message.content === "string" && message.content.includes("You are Smith")) {
      return message.content;
    }
  }
  return "";
}

function modelToolNames(request: CapturedRequest): string[] {
  return (request.body.tools ?? [])
    .map((tool) => tool.function?.name ?? tool.name ?? tool.type)
    .filter((name): name is string => typeof name === "string");
}

function catalogToolNames(system: string): string[] {
  return Array.from(system.matchAll(/^\s*- tools\.([a-z0-9_.-]+)/gm), (match) => match[1] ?? "");
}

function saveEnv(name: string): string | undefined {
  return process.env[name];
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

describe("Foundry embedded host tool policy", () => {
  it("exposes only execute and the policy-filtered Smith Code Mode catalog", async () => {
    const requests: CapturedRequest[] = [];
    let toolCallRemaining = false;
    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => {
        raw += String(chunk);
      });
      req.on("end", () => {
        let body: CapturedRequest["body"] = {};
        try {
          body = JSON.parse(raw) as CapturedRequest["body"];
        } catch {
          body = {};
        }
        const request: CapturedRequest = { body };
        requests.push(request);
        const system = systemTextOf(request);
        if (system !== "" && toolCallRemaining) {
          toolCallRemaining = false;
          sendCompletion(res, body, undefined, [
            {
              id: "call_1",
              type: "function",
              function: {
                name: "execute",
                arguments: JSON.stringify({
                  code: "return await tools.smith_read({ path: 'README.md' })",
                }),
              },
            },
          ]);
          return;
        }
        const content = system === "" ? "Fixture title" : JSON.stringify({ message: "ok" });
        sendCompletion(res, body, content);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Mock provider did not bind a TCP port");
    }
    const port = address.port;

    const root = mkdtempSync(path.join(tmpdir(), "smith-embedded-host-"));
    const repo = path.join(root, "repo");
    mkdirSync(path.join(repo, ".opencode"), { recursive: true });
    writeFileSync(path.join(repo, "README.md"), "# fixture\n");
    writeFileSync(
      path.join(repo, ".opencode", "opencode.json"),
      JSON.stringify({
        provider: {
          [MOCK_PROVIDER_ID]: {
            npm: "@ai-sdk/openai-compatible",
            name: "Smith Embedded Test",
            api: `http://127.0.0.1:${port}/v1`,
            env: [MOCK_API_KEY_ENV],
            models: {
              [MOCK_MODEL_ID]: { name: "Mock Model", tool_call: true },
            },
          },
        },
      }),
    );

    const envNames = [
      "HOME",
      "XDG_CONFIG_HOME",
      "OPENCODE_CONFIG",
      "OPENCODE_CONFIG_CONTENT",
      MOCK_API_KEY_ENV,
    ];
    const savedEnv = new Map(envNames.map((name) => [name, saveEnv(name)]));
    const savedCwd = process.cwd();
    let foundry: Foundry | undefined;
    try {
      process.env.HOME = path.join(root, "home");
      process.env.XDG_CONFIG_HOME = path.join(root, "home", ".config");
      delete process.env.OPENCODE_CONFIG;
      delete process.env.OPENCODE_CONFIG_CONTENT;
      process.env[MOCK_API_KEY_ENV] = "embedded-test-key";
      process.chdir(repo);

      const modelPolicy = resolveFoundryModelConfig({
        env: {},
        providerID: MOCK_PROVIDER_ID,
        modelID: MOCK_MODEL_ID,
      }).modelPolicy;
      const allTools = createBuiltinToolRegistry().catalog();
      const skills = createBuiltinSkillRegistry().catalog();

      const runCase = async (
        input: SessionTurnInput,
        options: { invokeRead?: boolean } = {},
      ): Promise<{ system: string; directTools: string[]; events: string[] }> => {
        const events: string[] = [];
        const capabilities: TurnCapabilities = {
          readSkill() {
            return { id: "investigate", name: "investigate", description: "d", content: "# d" };
          },
          async executeTool(name) {
            events.push(name);
            return { content: `ran ${name}` };
          },
        };
        const built = buildFoundryTurnConfig(input, capabilities, {
          modelPolicy,
          budget: { maxTurns: 4 },
        });
        requests.length = 0;
        toolCallRemaining = options.invokeRead === true;
        foundry = await createFoundry({ ...built.config, validateModels: false });
        try {
          const result = await foundry.run(built.agent.id, built.runInput);
          expect(result.status).toBe("completed");
        } finally {
          await foundry.close();
          foundry = undefined;
        }
        const smithRequest = requests.find((request) => systemTextOf(request) !== "");
        if (smithRequest === undefined) {
          throw new Error("Embedded host sent no Smith model request");
        }
        return {
          system: systemTextOf(smithRequest),
          directTools: modelToolNames(smithRequest),
          events,
        };
      };

      const baseInput: SessionTurnInput = {
        sessionId: "ses_00000000-0000-4000-8000-000000000001",
        repository: repo,
        workspaceRoot: repo,
        turn: 1,
        source: "local",
        history: [],
        userMessage: "Inspect the fixture.",
        skills,
        tools: allTools,
      };

      const full = await runCase(baseInput, { invokeRead: true });
      expect(full.directTools).toEqual(["execute"]);
      expect([...catalogToolNames(full.system)].sort()).toEqual([
        "skill_read",
        "smith_edit",
        "smith_glob",
        "smith_grep",
        "smith_read",
        "smith_write",
      ]);
      expect(full.system).not.toContain("## Namespaces");
      expect(full.events).toEqual(["read"]);

      const filtered = await runCase({
        ...baseInput,
        tools: allTools.filter((tool) => ["glob", "grep", "read"].includes(tool.name)),
      });
      expect(filtered.directTools).toEqual(["execute"]);
      expect([...catalogToolNames(filtered.system)].sort()).toEqual([
        "skill_read",
        "smith_glob",
        "smith_grep",
        "smith_read",
      ]);
      expect(filtered.system).not.toContain("smith_edit");
      expect(filtered.system).not.toContain("smith_write");
      expect(filtered.system).not.toContain("## Namespaces");
    } finally {
      if (foundry !== undefined) await foundry.close();
      process.chdir(savedCwd);
      for (const [name, value] of savedEnv) restoreEnv(name, value);
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
