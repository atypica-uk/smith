import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FoundryAgentRuntime,
  resolveFoundryBudget,
  resolveFoundryModelConfig,
  SessionHarness,
  SessionStore,
  validateEnvironmentConfig,
} from "../dist/index.js";

if (process.env.SMITH_LIVE !== "1") {
  process.stdout.write(
    "Live smoke skipped: set SMITH_LIVE=1 (and provider credentials for non-local models) to run.\n",
  );
  process.exit(0);
}

const mode = process.env.SMITH_LIVE_MODE ?? "change";
const requests = {
  question:
    "What value does src/value.mjs export, and what does this fixture contain? Answer from the repository without modifying files or requesting any action.",
  investigation:
    "Investigate where the answer value is defined and report repository evidence. Do not modify files or request actions.",
  change:
    "Add a file named LIVE_SMOKE.txt at the repository root whose exact contents are `ready` (with no trailing newline), then request a publish_change action. Do not change src/value.mjs or README.md.",
};
if (!(mode in requests)) {
  process.stderr.write("SMITH_LIVE_MODE must be one of: question, investigation, change\n");
  process.exit(1);
}

const root = mkdtempSync(path.join(tmpdir(), "smith-live-"));
let harness;
let session;
try {
  const repo = path.join(root, "repo");
  const workspaceParent = path.join(root, "workspaces");
  const stateDir = path.join(root, "state");
  mkdirSync(path.join(repo, "src"), { recursive: true });
  mkdirSync(workspaceParent, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    path.join(repo, "README.md"),
    "# Smith live smoke fixture\n\nKeep src/value.mjs at answer = 42.\n",
  );
  writeFileSync(path.join(repo, "src", "value.mjs"), "export const answer = 42;\n");
  writeFileSync(
    path.join(repo, "check.mjs"),
    [
      'import { readFileSync } from "node:fs";',
      'const value = readFileSync(new URL("./src/value.mjs", import.meta.url), "utf8");',
      'if (!value.includes("answer = 42")) {',
      '  console.error("check failed: expected answer = 42 in src/value.mjs");',
      "  process.exit(1);",
      "}",
      'if (process.argv[2] === "require-live-file") {',
      '  const smoke = readFileSync(new URL("./LIVE_SMOKE.txt", import.meta.url), "utf8");',
      '  if (smoke !== "ready") {',
      '    console.error("check failed: LIVE_SMOKE.txt must contain exactly ready");',
      "    process.exit(1);",
      "  }",
      "}",
      'console.log("live fixture check passed");',
      "",
    ].join("\n"),
  );

  const config = validateEnvironmentConfig({
    version: 1,
    commands: {
      test: [
        {
          command: "node",
          args: ["check.mjs", ...(mode === "change" ? ["require-live-file"] : [])],
          timeoutMs: 30_000,
          maxOutputBytes: 8_192,
        },
      ],
    },
  });
  const model = resolveFoundryModelConfig({ env: process.env });
  const budget = resolveFoundryBudget({ env: process.env });
  const audit = [];
  const runtime = new FoundryAgentRuntime({ env: process.env, outputRepairs: 2 });
  harness = new SessionHarness({
    store: new SessionStore({ stateDir }),
    runtime,
    environment: { config, workspaceParentDir: workspaceParent },
    capabilities: {
      policy: { allowWrite: mode === "change" },
      audit: (event) => audit.push(event),
    },
  });
  session = await harness.start({
    source: "local",
    repository: repo,
    text: requests[mode],
  });
  const lastMessage = [...session.messages]
    .reverse()
    .find((message) => message.role === "assistant");
  const lastMessageText = lastMessage?.text ?? "";
  const grounded = lastMessageText.includes("42");
  const readEvidence = audit.some(
    (event) =>
      event.kind === "tool_call" &&
      event.status === "ok" &&
      (event.name === "read" || event.name === "glob" || event.name === "grep"),
  );
  const writeToolRan = audit.some(
    (event) => event.kind === "tool_call" && (event.name === "write" || event.name === "edit"),
  );
  const originalFixtureUnchanged =
    readFileSync(path.join(repo, "src", "value.mjs"), "utf8") === "export const answer = 42;\n" &&
    !existsSync(path.join(repo, "LIVE_SMOKE.txt"));
  const readOnlyPassed =
    session.status === "done" &&
    session.actionResults.length === 0 &&
    grounded &&
    readEvidence &&
    !writeToolRan &&
    originalFixtureUnchanged;
  const changePassed =
    session.status === "done" &&
    session.actionResults.some(
      (result) => result.kind === "publish_change" && result.status === "ready",
    ) &&
    writeToolRan &&
    originalFixtureUnchanged;
  const passed = mode === "change" ? changePassed : readOnlyPassed;
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: passed,
        mode,
        model: { providerID: model.providerID, modelID: model.modelID },
        budget,
        status: session.status,
        turnCount: session.turnCount,
        message: lastMessage?.text ?? null,
        pendingQuestion: session.pendingQuestion?.text ?? null,
        actionRequests: session.actionRequests,
        actionResults: session.actionResults,
        checks: {
          grounded: mode === "change" ? null : grounded,
          readEvidence: mode === "change" ? null : readEvidence,
          writeToolRan,
          originalFixtureUnchanged,
        },
        audit: audit.map((event) => ({
          kind: event.kind,
          name: event.name,
          status: event.status,
          ...(event.truncated ? { truncated: true } : {}),
          ...(event.errorCode === undefined ? {} : { errorCode: event.errorCode }),
        })),
      },
      null,
      2,
    )}\n`,
  );
  if (!passed) process.exitCode = 1;
} catch (error) {
  process.stderr.write(
    `Live smoke failed: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}\n`,
  );
  process.exitCode = 1;
} finally {
  if (harness !== undefined && session !== undefined) {
    try {
      harness.cleanupWorkspace(session.id);
    } catch {
      // Session may still be active or already cleaned.
    }
  }
  rmSync(root, { recursive: true, force: true });
}
