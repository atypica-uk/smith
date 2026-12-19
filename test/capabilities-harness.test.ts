import {
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type AgentRuntime,
  type CapabilityAuditEvent,
  CapabilityError,
  SessionHarness,
  SessionStore,
  ScriptedRuntime,
  type SessionTurnInput,
  type TurnCapabilities,
} from "../src/index.js";

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(directory);
  return directory;
}

function fixtureRepo(files: Record<string, string> = {}): string {
  const repo = tempDir("smith-repo-");
  const defaults: Record<string, string> = {
    "README.md": "# Fixture\n",
    "src/app.ts": "export const answer = 42;\n",
    ...files,
  };
  for (const [relative, content] of Object.entries(defaults)) {
    const target = path.join(repo, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
  }
  return repo;
}

class AdaptiveRuntime implements AgentRuntime {
  readonly observations: Array<{
    sessionId: string;
    userMessage: string;
    skills: string[];
    tools: string[];
    loadedSkills: string[];
    toolResults: string[];
  }> = [];

  async runTurn(input: SessionTurnInput, capabilities?: TurnCapabilities): Promise<unknown> {
    if (capabilities === undefined) throw new Error("capabilities missing");
    const loadedSkills: string[] = [];
    const toolResults: string[] = [];
    if (input.userMessage.includes("Investigate")) {
      const skill = capabilities.readSkill("investigate");
      loadedSkills.push(skill.id);
      const read = await capabilities.executeTool("read", { path: "src/app.ts" });
      const glob = await capabilities.executeTool("glob", { pattern: "src/*.ts" });
      const grep = await capabilities.executeTool("grep", { pattern: "answer", path: "src" });
      toolResults.push(read.content, glob.content, grep.content);
      this.observations.push({
        sessionId: input.sessionId,
        userMessage: input.userMessage,
        skills: input.skills.map((entry) => entry.id),
        tools: input.tools.map((entry) => entry.name),
        loadedSkills,
        toolResults,
      });
      return { message: `Investigated: ${read.content}` };
    }
    if (input.userMessage.includes("Change")) {
      const skill = capabilities.readSkill("change");
      loadedSkills.push(skill.id);
      const edit = await capabilities.executeTool("edit", {
        path: "src/app.ts",
        oldText: "42",
        newText: "43",
      });
      const write = await capabilities.executeTool("write", {
        path: "notes/change.md",
        content: "Updated answer to 43.\n",
      });
      toolResults.push(edit.content, write.content);
      this.observations.push({
        sessionId: input.sessionId,
        userMessage: input.userMessage,
        skills: input.skills.map((entry) => entry.id),
        tools: input.tools.map((entry) => entry.name),
        loadedSkills,
        toolResults,
      });
      return { message: "Changed src/app.ts and wrote notes/change.md." };
    }
    this.observations.push({
      sessionId: input.sessionId,
      userMessage: input.userMessage,
      skills: input.skills.map((entry) => entry.id),
      tools: input.tools.map((entry) => entry.name),
      loadedSkills,
      toolResults,
    });
    return { message: "Handled request." };
  }
}

class DeniedWriteRuntime implements AgentRuntime {
  seenTools: string[] = [];
  errorCode: string | undefined;

  async runTurn(input: SessionTurnInput, capabilities?: TurnCapabilities): Promise<unknown> {
    if (capabilities === undefined) throw new Error("capabilities missing");
    this.seenTools = input.tools.map((entry) => entry.name);
    capabilities.readSkill("investigate");
    try {
      await capabilities.executeTool("write", { path: "denied.txt", content: "never" });
    } catch (error) {
      this.errorCode = error instanceof CapabilityError ? error.code : "unexpected";
    }
    return { message: "Completed read-only investigation." };
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const directory = tempDirs.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

describe("session capabilities integration", () => {
  it("lets one harness choose skills and repo tools differently across task shapes", async () => {
    const repo = fixtureRepo({
      "src/util.ts": "export const helper = true;\n",
      "unused.md": "left untouched\n",
    });
    const workspaceRoot = tempDir("smith-workspace-");
    cpSync(repo, workspaceRoot, { recursive: true });
    const stateDir = tempDir("smith-state-");
    const events: CapabilityAuditEvent[] = [];
    const runtime = new AdaptiveRuntime();
    const harness = new SessionHarness({
      store: new SessionStore({ stateDir }),
      runtime,
      capabilities: {
        workspaceRoot,
        policy: { allowWrite: true },
        audit: (event) => events.push(event),
      },
    });

    const investigation = await harness.start({
      source: "local",
      repository: repo,
      text: "Investigate where the answer is defined.",
    });
    const change = await harness.start({
      source: "local",
      repository: repo,
      text: "Change the answer from 42 to 43 and note it.",
    });

    expect(investigation.status).toBe("done");
    expect(change.status).toBe("done");
    expect(runtime.observations).toHaveLength(2);
    const [investigationObs, changeObs] = runtime.observations;
    expect(investigationObs.skills).toEqual(["change", "investigate", "respond", "split"]);
    expect(changeObs.skills).toEqual(["change", "investigate", "respond", "split"]);
    expect(investigationObs.tools).toEqual(["edit", "glob", "grep", "read", "write"]);
    expect(changeObs.tools).toEqual(["edit", "glob", "grep", "read", "write"]);
    expect(investigationObs.loadedSkills).toEqual(["investigate"]);
    expect(changeObs.loadedSkills).toEqual(["change"]);
    expect(investigationObs.toolResults.join("\n")).toContain("answer = 42");
    expect(changeObs.toolResults).toEqual(["Edited src/app.ts", "Wrote notes/change.md"]);

    expect(readFileSync(path.join(workspaceRoot, "src/app.ts"), "utf8")).toContain("answer = 43");
    expect(readFileSync(path.join(workspaceRoot, "notes/change.md"), "utf8")).toBe(
      "Updated answer to 43.\n",
    );
    expect(readFileSync(path.join(repo, "src/app.ts"), "utf8")).toBe("export const answer = 42;\n");
    expect(existsSync(path.join(repo, "notes/change.md"))).toBe(false);
    expect(harness.list()).toHaveLength(2);

    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "skill_read",
          name: "investigate",
          status: "ok",
          sessionId: investigation.id,
          turn: 1,
        }),
        expect.objectContaining({
          kind: "skill_read",
          name: "change",
          status: "ok",
          sessionId: change.id,
          turn: 1,
        }),
        expect.objectContaining({
          kind: "tool_call",
          name: "read",
          status: "ok",
          sessionId: investigation.id,
        }),
        expect.objectContaining({
          kind: "tool_call",
          name: "edit",
          status: "ok",
          sessionId: change.id,
        }),
      ]),
    );
    expect(events.some((event) => event.name === "shell")).toBe(false);
  });

  it("exposes policy-filtered skill and tool catalogs to the scripted runtime double", async () => {
    const repo = fixtureRepo();
    const workspaceRoot = tempDir("smith-workspace-");
    cpSync(repo, workspaceRoot, { recursive: true });
    const runtime = new ScriptedRuntime([{ message: "Scripted response." }]);
    const harness = new SessionHarness({
      store: new SessionStore({ stateDir: tempDir("smith-state-") }),
      runtime,
      capabilities: { workspaceRoot },
    });
    const session = await harness.start({
      source: "local",
      repository: repo,
      text: "Free-form request for the scripted double.",
    });
    expect(session.status).toBe("done");
    expect(runtime.calls[0].skills.map((entry) => entry.id)).toEqual([
      "change",
      "investigate",
      "respond",
      "split",
    ]);
    expect(runtime.calls[0].tools.map((entry) => entry.name)).toEqual(["glob", "grep", "read"]);
  });

  it("switches loaded skill and tool usage across turns of one session", async () => {
    const repo = fixtureRepo();
    const workspaceRoot = tempDir("smith-workspace-");
    cpSync(repo, workspaceRoot, { recursive: true });
    const stateDir = tempDir("smith-state-");
    const events: CapabilityAuditEvent[] = [];
    const turns: Array<{ turn: number; loaded: string; edited: boolean }> = [];
    const runtime: AgentRuntime = {
      async runTurn(input: SessionTurnInput, capabilities?: TurnCapabilities) {
        if (capabilities === undefined) throw new Error("capabilities missing");
        if (input.turn === 1) {
          capabilities.readSkill("investigate");
          await capabilities.executeTool("read", { path: "src/app.ts" });
          turns.push({ turn: input.turn, loaded: "investigate", edited: false });
          return {
            message: "I inspected the code and need approval to change it.",
            question: { text: "Should I change the answer?" },
          };
        }
        capabilities.readSkill("change");
        await capabilities.executeTool("edit", {
          path: "src/app.ts",
          oldText: "42",
          newText: "43",
        });
        turns.push({ turn: input.turn, loaded: "change", edited: true });
        return { message: "Changed the answer to 43." };
      },
    };
    const harness = new SessionHarness({
      store: new SessionStore({ stateDir }),
      runtime,
      capabilities: {
        workspaceRoot,
        policy: { allowWrite: true },
        audit: (event) => events.push(event),
      },
    });
    const started = await harness.start({
      source: "local",
      repository: repo,
      text: "Investigate the answer before changing anything.",
    });
    expect(started.status).toBe("waiting_for_answer");
    const resumed = await harness.respond(started.id, "Yes, change it to 43.");
    expect(resumed.id).toBe(started.id);
    expect(resumed.status).toBe("done");
    expect(turns).toEqual([
      { turn: 1, loaded: "investigate", edited: false },
      { turn: 2, loaded: "change", edited: true },
    ]);
    expect(readFileSync(path.join(workspaceRoot, "src/app.ts"), "utf8")).toContain("answer = 43");
    expect(readFileSync(path.join(repo, "src/app.ts"), "utf8")).toContain("answer = 42");
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "skill_read", name: "investigate", turn: 1 }),
        expect.objectContaining({ kind: "skill_read", name: "change", turn: 2 }),
        expect.objectContaining({ kind: "tool_call", name: "edit", status: "ok", turn: 2 }),
      ]),
    );
  });

  it("denies write tools for a read-only session policy and audits the attempt", async () => {
    const repo = fixtureRepo();
    const workspaceRoot = tempDir("smith-workspace-");
    cpSync(repo, workspaceRoot, { recursive: true });
    const stateDir = tempDir("smith-state-");
    const events: CapabilityAuditEvent[] = [];
    const runtime = new DeniedWriteRuntime();
    const harness = new SessionHarness({
      store: new SessionStore({ stateDir }),
      runtime,
      capabilities: {
        workspaceRoot,
        audit: (event) => events.push(event),
      },
    });
    const session = await harness.start({
      source: "local",
      repository: repo,
      text: "Investigate without changing files.",
    });
    expect(session.status).toBe("done");
    expect(runtime.seenTools).toEqual(["glob", "grep", "read"]);
    expect(runtime.errorCode).toBe("CAPABILITY_DENIED");
    expect(existsSync(path.join(workspaceRoot, "denied.txt"))).toBe(false);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "tool_call",
          name: "write",
          status: "denied",
          errorCode: "CAPABILITY_DENIED",
          sessionId: session.id,
        }),
      ]),
    );
  });
});
