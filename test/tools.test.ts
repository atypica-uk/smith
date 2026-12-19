import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CapabilityError,
  type CapabilityAuditEvent,
  type CapabilityAuditHook,
  CapabilityScope,
  createBuiltinSkillRegistry,
  createBuiltinToolRegistry,
  defineTool,
  MAX_EDIT_TEXT_CHARS,
  MAX_READ_FILE_BYTES,
  MAX_READ_LINES,
  MAX_TOOLS,
  MAX_TOOL_INPUT_BYTES,
  MAX_TOOL_PROVIDERS,
  MAX_WRITE_CONTENT_CHARS,
  ToolRegistry,
  validateCapabilityPolicy,
} from "../src/index.js";

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(directory);
  return directory;
}

function workspace(files: Record<string, string> = {}): string {
  const root = tempDir("smith-workspace-");
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
  }
  return root;
}

function scope(
  workspaceRoot: string | undefined,
  options: {
    policy?: Record<string, unknown>;
    audit?: CapabilityAuditHook;
    tools?: ToolRegistry;
    sessionId?: string;
    turn?: number;
  } = {},
): CapabilityScope {
  return new CapabilityScope({
    skills: createBuiltinSkillRegistry(),
    tools: options.tools ?? createBuiltinToolRegistry(),
    ...(options.policy === undefined ? {} : { policy: options.policy as never }),
    ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
    ...(options.audit === undefined ? {} : { audit: options.audit }),
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    ...(options.turn === undefined ? {} : { turn: options.turn }),
  });
}

function expectCapabilityError(action: () => unknown, code: string): void {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(CapabilityError);
    expect((error as CapabilityError).code).toBe(code);
    return;
  }
  throw new Error(`Expected CapabilityError(${code})`);
}

async function expectAsyncCapabilityError(
  action: Promise<unknown>,
  code: string,
): Promise<CapabilityError> {
  try {
    await action;
  } catch (error) {
    expect(error).toBeInstanceOf(CapabilityError);
    expect((error as CapabilityError).code).toBe(code);
    return error as CapabilityError;
  }
  throw new Error(`Expected CapabilityError(${code})`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const directory = tempDirs.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

describe("ToolRegistry", () => {
  const inputSchema = z.strictObject({ value: z.string().min(1) });

  function customTool(name: string, execute?: (input: unknown) => unknown) {
    return defineTool({
      name,
      description: `Custom tool ${name}.`,
      scope: "read",
      inputSchema,
      execute(input) {
        if (execute !== undefined) return execute(input) as never;
        const args = input as { value: string };
        return { content: `custom:${args.value}` };
      },
    });
  }

  it("registers providers, exposes JSON Schema catalogs and accepts later providers", () => {
    const registry = new ToolRegistry([
      { id: "context-provider", tools: [customTool("context_lookup")] },
    ]);
    registry.registerProvider({ id: "notes", tools: [customTool("notes_search")] });
    expect(registry.catalog().map((entry) => entry.name)).toEqual([
      "context_lookup",
      "notes_search",
    ]);
    expect(registry.catalog()[0]).toMatchObject({
      name: "context_lookup",
      provider: "context-provider",
      scope: "read",
      description: "Custom tool context_lookup.",
      inputSchema: { type: "object", additionalProperties: false },
    });
    expect(registry.has("context_lookup")).toBe(true);
    expect(registry.get("context_lookup")?.name).toBe("context_lookup");
    expect(registry.get("missing")).toBeUndefined();
  });

  it("validates definitions and providers atomically", () => {
    const base = {
      name: "valid_tool",
      description: "A valid tool.",
      scope: "read" as const,
      inputSchema,
      execute: () => ({ content: "ok" }),
    };
    for (const invalid of [
      { ...base, name: "Bad Name" },
      { ...base, description: "   " },
      { ...base, scope: "admin" },
      { ...base, inputSchema: z.string() },
      { ...base, inputSchema: {} },
      { ...base, execute: "not a function" },
      { ...base, extra: true },
    ]) {
      expectCapabilityError(() => defineTool(invalid as never), "INVALID_TOOL");
    }

    const registry = new ToolRegistry();
    const first = customTool("first_tool");
    registry.registerProvider({ id: "first-provider", tools: [first] });
    expectCapabilityError(
      () => registry.registerProvider({ id: "first-provider", tools: [customTool("other")] }),
      "DUPLICATE_TOOL_PROVIDER",
    );
    expectCapabilityError(
      () =>
        registry.registerProvider({
          id: "Bad Provider",
          tools: [customTool("other")],
        }),
      "INVALID_TOOL_PROVIDER",
    );
    expectCapabilityError(
      () => registry.registerProvider({ id: "empty", tools: [] }),
      "INVALID_TOOL_PROVIDER",
    );
    expectCapabilityError(
      () =>
        registry.registerProvider({
          id: "second-provider",
          tools: [customTool("would_be_valid"), first],
        } as never),
      "DUPLICATE_TOOL",
    );
    expect(registry.has("would_be_valid")).toBe(false);
    expect(registry.has("first_tool")).toBe(true);
  });

  it("enforces provider/tool count limits and input size limits", async () => {
    const providerLimited = new ToolRegistry();
    for (let index = 0; index < MAX_TOOL_PROVIDERS; index += 1) {
      providerLimited.registerProvider({
        id: `provider-${index}`,
        tools: [customTool(`provider_tool_${index}`)],
      });
    }
    expectCapabilityError(
      () =>
        providerLimited.registerProvider({
          id: "provider-overflow",
          tools: [customTool("overflow_tool")],
        }),
      "INVALID_TOOL_PROVIDER",
    );

    const toolLimited = new ToolRegistry([
      {
        id: "bulk",
        tools: Array.from({ length: MAX_TOOLS }, (_, index) => customTool(`bulk_tool_${index}`)),
      },
    ]);
    expectCapabilityError(
      () =>
        toolLimited.registerProvider({
          id: "overflow",
          tools: [customTool("bulk_tool_overflow")],
        }),
      "INVALID_TOOL_PROVIDER",
    );

    const active = scope(workspace({ "small.txt": "ok\n" }), {
      policy: { allowWrite: true },
    });
    const events: CapabilityAuditEvent[] = [];
    const audited = scope(workspace({ "small.txt": "ok\n" }), {
      audit: (event) => events.push(event),
    });
    await expectAsyncCapabilityError(
      audited.executeTool("read", { path: "x".repeat(MAX_TOOL_INPUT_BYTES + 1) }),
      "INVALID_TOOL_INPUT",
    );
    expect(events).toEqual([
      expect.objectContaining({
        kind: "tool_call",
        name: "read",
        status: "error",
        errorCode: "INVALID_TOOL_INPUT",
        inputBytes: expect.any(Number),
      }),
    ]);
    expect(events[0].inputBytes ?? 0).toBeGreaterThan(MAX_TOOL_INPUT_BYTES);
    await expectAsyncCapabilityError(
      active.executeTool("read", { path: "small.txt", limit: MAX_READ_LINES + 1 }),
      "INVALID_TOOL_INPUT",
    );
    await expectAsyncCapabilityError(
      active.executeTool("write", {
        path: "small.txt",
        content: "x".repeat(MAX_WRITE_CONTENT_CHARS + 1),
      }),
      "INVALID_TOOL_INPUT",
    );
    await expectAsyncCapabilityError(
      active.executeTool("edit", {
        path: "small.txt",
        oldText: "x".repeat(MAX_EDIT_TEXT_CHARS + 1),
        newText: "y",
      }),
      "INVALID_TOOL_INPUT",
    );
  });
});

describe("built-in repo tools", () => {
  it("reads, globs, greps, edits and writes inside the workspace", async () => {
    const root = workspace({
      "README.md": "# Fixture\n",
      "src/app.ts": "const answer = 42;\nconst other = answer;\n",
      "src/util.ts": "export const util = true;\n",
      "notes.txt": "line one\nline two\nline three\nline four\n",
    });
    const active = scope(root, { policy: { allowWrite: true } });
    expect(active.toolCatalog().map((entry) => entry.name)).toEqual([
      "edit",
      "glob",
      "grep",
      "read",
      "write",
    ]);
    expect(active.toolCatalog().some((entry) => entry.name === "shell")).toBe(false);

    const read = await active.executeTool("read", { path: "src/app.ts" });
    expect(read.content).toContain("1: const answer = 42;");
    expect(read.content).toContain("2: const other = answer;");
    expect(read.truncated).toBeUndefined();

    const ranged = await active.executeTool("read", {
      path: "notes.txt",
      offset: 2,
      limit: 2,
    });
    expect(ranged.content).toBe("2: line two\n3: line three");
    expect(ranged.truncated).toBe(true);

    const rangedTail = await active.executeTool("read", {
      path: "notes.txt",
      offset: 3,
      limit: 2,
    });
    expect(rangedTail.content).toBe("3: line three\n4: line four");
    expect(rangedTail.truncated).toBeUndefined();

    const glob = await active.executeTool("glob", { pattern: "**/*.ts" });
    expect(glob.content).toBe("src/app.ts\nsrc/util.ts");
    const limitedGlob = await active.executeTool("glob", { pattern: "**/*.ts", limit: 1 });
    expect(limitedGlob.content).toBe("src/app.ts");
    expect(limitedGlob.truncated).toBe(true);

    const grep = await active.executeTool("grep", { pattern: "answer", path: "src" });
    expect(grep.content).toContain("src/app.ts:1: const answer = 42;");
    expect(grep.content).toContain("src/app.ts:2: const other = answer;");
    const limitedGrep = await active.executeTool("grep", {
      pattern: "answer",
      path: "src",
      maxMatches: 1,
    });
    expect(limitedGrep.truncated).toBe(true);
    await expectAsyncCapabilityError(
      active.executeTool("grep", { pattern: "[" }),
      "INVALID_TOOL_INPUT",
    );

    expect(await active.executeTool("write", { path: "docs/new.md", content: "hello\n" })).toEqual({
      content: "Wrote docs/new.md",
    });
    expect((await active.executeTool("read", { path: "docs/new.md" })).content).toBe("1: hello");
    expect(await active.executeTool("write", { path: "notes.txt", content: "old answer" })).toEqual(
      {
        content: "Wrote notes.txt",
      },
    );
    expect(
      await active.executeTool("edit", {
        path: "notes.txt",
        oldText: "old answer",
        newText: "new-$&",
      }),
    ).toEqual({ content: "Edited notes.txt" });
    expect((await active.executeTool("read", { path: "notes.txt" })).content).toBe("1: new-$&");

    expect(await active.executeTool("write", { path: "multi.txt", content: "same same" })).toEqual({
      content: "Wrote multi.txt",
    });
    await expectAsyncCapabilityError(
      active.executeTool("edit", { path: "multi.txt", oldText: "same", newText: "diff" }),
      "TOOL_EXECUTION_FAILED",
    );
    expect(
      await active.executeTool("edit", {
        path: "multi.txt",
        oldText: "same",
        newText: "diff",
        replaceAll: true,
      }),
    ).toEqual({ content: "Edited multi.txt" });
    expect((await active.executeTool("read", { path: "multi.txt" })).content).toBe("1: diff diff");
    await expectAsyncCapabilityError(
      active.executeTool("edit", { path: "multi.txt", oldText: "absent", newText: "x" }),
      "TOOL_EXECUTION_FAILED",
    );
    await expectAsyncCapabilityError(
      active.executeTool("edit", { path: "missing.txt", oldText: "a", newText: "b" }),
      "TOOL_EXECUTION_FAILED",
    );
  });

  it("confines paths and rejects symlink escapes", async () => {
    const root = workspace({
      "inside.txt": "inside\n",
      "dir/file.txt": "file\n",
      ".git/config": "[core]\n",
    });
    const outside = tempDir("smith-outside-");
    writeFileSync(path.join(outside, "outside.txt"), "outside\n");
    symlinkSync(path.join(outside, "outside.txt"), path.join(root, "link-file"));
    symlinkSync(outside, path.join(root, "link-dir"));
    const active = scope(root, { policy: { allowWrite: true } });

    for (const action of [
      active.executeTool("read", { path: "../outside.txt" }),
      active.executeTool("read", { path: "/etc/passwd" }),
      active.executeTool("read", { path: "link-file" }),
      active.executeTool("read", { path: "link-dir/outside.txt" }),
      active.executeTool("read", { path: "." }),
      active.executeTool("write", { path: "link-file", content: "changed" }),
      active.executeTool("write", { path: "link-dir/created.txt", content: "changed" }),
      active.executeTool("glob", { pattern: "../*" }),
      active.executeTool("glob", { pattern: "/tmp/*" }),
      active.executeTool("grep", { pattern: "outside", path: "link-dir" }),
      active.executeTool("read", { path: ".git/config" }),
      active.executeTool("edit", { path: ".git/config", oldText: "core", newText: "x" }),
      active.executeTool("write", { path: ".git/new", content: "x" }),
    ]) {
      await expectAsyncCapabilityError(action, "PATH_DENIED");
    }
    expect((await active.executeTool("glob", { pattern: "**/*" })).content).not.toContain(".git/");
    expect((await active.executeTool("grep", { pattern: "core" })).content).not.toContain(".git/");
    expect(readFileSync(path.join(outside, "outside.txt"), "utf8")).toBe("outside\n");
    expect(existsSync(path.join(outside, "created.txt"))).toBe(false);
    await expectAsyncCapabilityError(
      active.executeTool("read", { path: "missing.txt" }),
      "TOOL_EXECUTION_FAILED",
    );
    writeFileSync(path.join(root, "binary.bin"), Buffer.from([0, 1, 2]));
    await expectAsyncCapabilityError(
      active.executeTool("read", { path: "binary.bin" }),
      "TOOL_EXECUTION_FAILED",
    );
    await expectAsyncCapabilityError(
      active.executeTool("read", { path: 42 }),
      "INVALID_TOOL_INPUT",
    );
    await expectAsyncCapabilityError(active.executeTool("missing_tool", {}), "TOOL_NOT_FOUND");
  });

  it("handles UTF-8 read truncation boundaries and bounded grep traversal", async () => {
    const root = workspace({
      "boundary.txt": `${"a".repeat(MAX_READ_FILE_BYTES - 2)}\né\n`,
    });
    const active = scope(root);
    const boundary = await active.executeTool("read", {
      path: "boundary.txt",
      offset: 2,
      limit: 1,
    });
    expect(boundary.truncated).toBe(true);
    expect(boundary.content).toBe("");
    expect(boundary.content).not.toContain("\uFFFD");

    const many = workspace();
    for (let index = 0; index < 2_001; index += 1) {
      writeFileSync(
        path.join(many, `file-${String(index).padStart(5, "0")}.txt`),
        "match\n",
        "utf8",
      );
    }
    const grep = await scope(many).executeTool("grep", { pattern: "match", maxMatches: 5 });
    expect(grep.truncated).toBe(true);
    expect(grep.content.split("\n")).toHaveLength(5);
  });

  it("requires a configured workspace root", async () => {
    const noWorkspace = scope(undefined);
    await expectAsyncCapabilityError(
      noWorkspace.executeTool("read", { path: "README.md" }),
      "INVALID_CAPABILITY_CONTEXT",
    );
    expectCapabilityError(
      () => scope(path.join(tempDir("smith-missing-root-"), "missing")),
      "INVALID_CAPABILITY_CONTEXT",
    );
  });
});

describe("CapabilityPolicy and CapabilityScope", () => {
  it("filters tools by allow/deny lists and write policy and validates policies", async () => {
    const root = workspace({ "file.txt": "content\n" });
    const readOnly = scope(root);
    expect(readOnly.toolCatalog().map((entry) => entry.name)).toEqual(["glob", "grep", "read"]);
    await expectAsyncCapabilityError(
      readOnly.executeTool("write", { path: "new.txt", content: "nope" }),
      "CAPABILITY_DENIED",
    );
    expect(existsSync(path.join(root, "new.txt"))).toBe(false);

    const allowList = scope(root, { policy: { allowedTools: ["read", "write"] } });
    expect(allowList.toolCatalog().map((entry) => entry.name)).toEqual(["read"]);
    const denyList = scope(root, {
      policy: { allowedTools: ["read", "grep"], deniedTools: ["grep"] },
    });
    expect(denyList.toolCatalog().map((entry) => entry.name)).toEqual(["read"]);
    const writeOnly = scope(root, {
      policy: { allowWrite: true, allowedTools: ["write"], deniedTools: ["write"] },
    });
    expect(writeOnly.toolCatalog()).toEqual([]);

    for (const invalid of [
      { allowedTools: ["read", "read"] },
      { allowedTools: ["Bad Name"] },
      { allowWrite: "yes" },
      { maxOutputBytes: 10 },
      { maxOutputBytes: 100_000 },
      { unknown: true },
    ]) {
      expectCapabilityError(() => validateCapabilityPolicy(invalid), "INVALID_CAPABILITY_POLICY");
      expectCapabilityError(() => scope(root, { policy: invalid }), "INVALID_CAPABILITY_POLICY");
    }
  });

  it("bounds, truncates and audits results without recording payloads", async () => {
    const root = workspace({ "large.txt": "é".repeat(500), "small.txt": "ok\n" });
    const events: CapabilityAuditEvent[] = [];
    const audit: CapabilityAuditHook = (event) => events.push(event);
    const bounded = scope(root, {
      policy: { allowWrite: true, maxOutputBytes: 256 },
      audit,
      sessionId: "ses_00000000-0000-4000-8000-000000000001",
      turn: 1,
    });
    const large = await bounded.executeTool("read", { path: "large.txt" });
    expect(large.truncated).toBe(true);
    expect(Buffer.byteLength(large.content, "utf8")).toBeLessThanOrEqual(256);
    expect(large.content.endsWith("\n[truncated]")).toBe(true);
    expect(large.content).not.toContain("\uFFFD");

    const secret = "secret-write-payload-123";
    await expectAsyncCapabilityError(
      scope(root, { audit: (event) => events.push(event) }).executeTool("write", {
        path: "blocked.txt",
        content: secret,
      }),
      "CAPABILITY_DENIED",
    );
    const auditText = JSON.stringify(events);
    expect(auditText).not.toContain(secret);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "tool_call",
          name: "read",
          status: "ok",
          truncated: true,
          outputBytes: expect.any(Number),
          sessionId: "ses_00000000-0000-4000-8000-000000000001",
          turn: 1,
        }),
        expect.objectContaining({
          kind: "tool_call",
          name: "write",
          status: "denied",
          errorCode: "CAPABILITY_DENIED",
          inputBytes: expect.any(Number),
        }),
      ]),
    );

    const skillEvents: CapabilityAuditEvent[] = [];
    const skillScope = scope(root, { audit: (event) => skillEvents.push(event), turn: 2 });
    expect(skillScope.readSkill("investigate").id).toBe("investigate");
    expectCapabilityError(() => skillScope.readSkill("unknown"), "SKILL_NOT_FOUND");
    expect(skillEvents).toEqual([
      expect.objectContaining({
        kind: "skill_read",
        name: "investigate",
        status: "ok",
        turn: 2,
      }),
      expect.objectContaining({
        kind: "skill_read",
        name: "unknown",
        status: "error",
        errorCode: "SKILL_NOT_FOUND",
      }),
    ]);

    const throwingAudit = scope(root, {
      audit: () => {
        throw new Error("audit failure");
      },
    });
    expect((await throwingAudit.executeTool("read", { path: "small.txt" })).content).toBe("1: ok");
  });

  it("validates tool inputs/results and sanitizes execution failures", async () => {
    const root = workspace();
    const events: CapabilityAuditEvent[] = [];
    const schema = z.strictObject({ value: z.string() });
    const registry = new ToolRegistry([
      {
        id: "test-providers",
        tools: [
          defineTool({
            name: "throws_raw",
            description: "Throws a raw error.",
            scope: "read",
            inputSchema: schema,
            execute() {
              throw new Error("secret-token-in-error");
            },
          }),
          defineTool({
            name: "bad_result",
            description: "Returns an invalid result.",
            scope: "read",
            inputSchema: schema,
            execute() {
              return { content: 123 } as never;
            },
          }),
        ],
      },
    ]);
    const active = scope(root, { tools: registry, audit: (event) => events.push(event) });
    await expectAsyncCapabilityError(
      active.executeTool("throws_raw", { value: "x" }),
      "TOOL_EXECUTION_FAILED",
    );
    await expectAsyncCapabilityError(
      active.executeTool("bad_result", { value: "x" }),
      "TOOL_EXECUTION_FAILED",
    );
    const thrownInput = await expectAsyncCapabilityError(
      active.executeTool("throws_raw", { value: 42 }),
      "INVALID_TOOL_INPUT",
    );
    expect(thrownInput.message).toContain("Invalid input for tool throws_raw");
    const secretError = events.find(
      (event) => event.name === "throws_raw" && event.status === "error",
    );
    expect(secretError?.errorCode).toBe("TOOL_EXECUTION_FAILED");
    expect(JSON.stringify(events)).not.toContain("secret-token-in-error");
    expect(events.some((event) => event.name === "bad_result" && event.status === "error")).toBe(
      true,
    );
  });
});
