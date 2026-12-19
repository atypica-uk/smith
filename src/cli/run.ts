import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { HostActionCoordinator } from "../actions/coordinator.js";
import {
  loadEnvironmentConfig,
  MAX_COMMAND_CHARS,
  type EnvironmentConfig,
  validateEnvironmentConfig,
} from "../environment/config.js";
import { EnvironmentError } from "../environment/errors.js";
import { FoundryAgentRuntime, type FoundryEngineFactory } from "../foundry/adapter.js";
import { RuntimeAdapterError, SessionError } from "../session/errors.js";
import { SessionHarness, stopSession } from "../session/harness.js";
import { ScriptedRuntime, type AgentRuntime } from "../session/runtime.js";
import {
  MAX_REQUEST_CHARS,
  MAX_SCRIPT_FILE_BYTES,
  MAX_TURNS_LIMIT,
  type RequestRecord,
  type SessionRecord,
} from "../session/schemas.js";
import { resolveStateDir, SessionStore } from "../session/store.js";
import { VERSION } from "../version.js";

/** Output sinks used by the command-line entry point. */
export interface CliIO {
  stdout(text: string): void;
  stderr(text: string): void;
}

/** Host context overrides for resolving environment, home, state and runtime defaults. */
export interface CliContext {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  /** Optional Foundry engine factory override for live CLI tests or host injection. */
  engineFactory?: FoundryEngineFactory;
  /** Optional host-owned action coordinator for host_action approvals/tests. */
  hostActions?: HostActionCoordinator;
}

const HELP_TEXT = `Smith — engineering task agent built on Foundry

Usage:
  smith [options]
  smith run --repo <path> (--request <text> | --request-file <path>) (--script <file> | --live) [options]
  smith respond <session-id> --message <text> (--script <file> | --live) [options]
  smith approve <session-id> --approval-id <id> [--actor <id>] [options]
  smith deny <session-id> --approval-id <id> [--actor <id>] [options]
  smith steer <session-id> --message <text> [--script <file> | --live] [options]
  smith status <session-id> [options]
  smith list [options]
  smith stop <session-id> [options]

Commands:
  run       Start a local dry-run session from a free-form request
  respond   Answer a pending question in a waiting session
  approve   Approve a pending host action
  deny      Deny a pending host action
  steer     Queue or deliver steering to a session
  status    Show a session summary
  list      List sessions in the state directory
  stop      Stop a waiting or running session

Options:
  -h, --help              Show this help
  -v, --version           Show the Smith version
  --repo <path>           Local repository path (run)
  --request <text>        Free-form request text (run)
  --request-file <path>   Read free-form request text from a file (run)
  --message <text>        Follow-up answer or steering text (respond/steer)
  --approval-id <id>      Pending approval id (approve/deny)
  --actor <id>            Host actor identity for approval decisions (default host)
  --script <path>         JSON array of scripted turns (run/respond/steer/approve/deny)
  --live                  Use the real Foundry runtime (run/respond/steer/approve/deny)
  --env-config <path>     Host-supplied environment config for live runs/checks
  --workspace-parent <dir> Parent directory for disposable live workspaces (run)
  --model-provider <id>   Model provider override for live mode (also SMITH_MODEL_PROVIDER)
  --model-id <id>         Model id override for live mode (also SMITH_MODEL_ID)
  --allow-write           Allow scoped write/edit tools in live turns (default false)
  --source <value>        Request source: local or fixture (default local)
  --state-dir <dir>       State directory (default $SMITH_STATE_DIR or XDG state)
  --json                  Print the session record or list as JSON
`;

const defaultIO: CliIO = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

class CliUsageError extends Error {}

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | true>;
}

function parseArgv(
  argv: readonly string[],
  valueFlags: readonly string[],
  booleanFlags: readonly string[],
): ParsedArgs {
  const valueSet = new Set(valueFlags);
  const booleanSet = new Set(booleanFlags);
  const positionals: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      const name = equals === -1 ? arg : arg.slice(0, equals);
      if (booleanSet.has(name)) {
        if (equals !== -1) {
          throw new CliUsageError(`Option ${name} does not take a value`);
        }
        flags[name] = true;
        continue;
      }
      if (!valueSet.has(name)) {
        throw new CliUsageError(`Unknown option: ${name}`);
      }
      let value: string;
      if (equals !== -1) {
        value = arg.slice(equals + 1);
      } else {
        index += 1;
        if (index >= argv.length) {
          throw new CliUsageError(`Missing value for option: ${name}`);
        }
        value = argv[index];
      }
      if (name in flags) {
        throw new CliUsageError(`Duplicate option: ${name}`);
      }
      flags[name] = value;
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") {
      throw new CliUsageError(`Unknown option: ${arg}`);
    }
    positionals.push(arg);
  }
  return { positionals, flags };
}

function requiredValue(flags: Record<string, string | true>, name: string): string {
  const value = flags[name];
  if (typeof value !== "string" || value.trim() === "") {
    throw new CliUsageError(`Missing required option: ${name}`);
  }
  return value;
}

function optionalValue(flags: Record<string, string | true>, name: string): string | undefined {
  const value = flags[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw new CliUsageError(`Missing value for option: ${name}`);
  }
  return value;
}

function booleanFlag(flags: Record<string, string | true>, name: string): boolean {
  return flags[name] === true;
}

function singlePositional(positionals: string[], label: string): string {
  if (positionals.length !== 1) {
    throw new CliUsageError(`Expected a single ${label}`);
  }
  return positionals[0];
}

function noPositionals(positionals: string[]): void {
  if (positionals.length > 0) {
    throw new CliUsageError(`Unexpected argument: ${positionals[0]}`);
  }
}

function readBoundedFile(filePath: string, maxBytes: number, label: string): string {
  const resolved = path.resolve(filePath);
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(resolved);
  } catch {
    throw new CliUsageError(`Unable to read ${label} file`);
  }
  if (!stats.isFile()) {
    throw new CliUsageError(`${label} path is not a file`);
  }
  if (stats.size > maxBytes) {
    throw new CliUsageError(`${label} file is too large`);
  }
  try {
    return readFileSync(resolved, "utf8");
  } catch {
    throw new CliUsageError(`Unable to read ${label} file`);
  }
}

const LIVE_ONLY_FLAGS = [
  "--env-config",
  "--workspace-parent",
  "--model-provider",
  "--model-id",
  "--allow-write",
] as const;

function selectRuntimeMode(flags: Record<string, string | true>): "live" | "script" {
  const live = booleanFlag(flags, "--live");
  const script = optionalValue(flags, "--script");
  if (live && script !== undefined) {
    throw new CliUsageError("Specify exactly one of --live or --script");
  }
  if (!live && script === undefined) {
    throw new CliUsageError("Missing required option: --script (or pass --live)");
  }
  if (!live) {
    const invalid = LIVE_ONLY_FLAGS.find((name) => flags[name] !== undefined);
    if (invalid !== undefined) {
      throw new CliUsageError(`Option ${invalid} requires --live`);
    }
    return "script";
  }
  return "live";
}

function defaultLiveEnvironmentConfig(): EnvironmentConfig {
  const command = process.execPath.length <= MAX_COMMAND_CHARS ? process.execPath : "node";
  return validateEnvironmentConfig({
    version: 1,
    commands: { setup: [{ command, args: ["-e", ""] }] },
  });
}

function liveEnvironmentConfig(flags: Record<string, string | true>): EnvironmentConfig {
  const configPath = optionalValue(flags, "--env-config");
  return configPath === undefined
    ? defaultLiveEnvironmentConfig()
    : loadEnvironmentConfig(configPath);
}

function loadLiveRuntime(
  flags: Record<string, string | true>,
  context: CliContext,
): FoundryAgentRuntime {
  const providerID = optionalValue(flags, "--model-provider");
  const modelID = optionalValue(flags, "--model-id");
  return new FoundryAgentRuntime({
    ...(context.env === undefined ? {} : { env: context.env }),
    ...(providerID === undefined ? {} : { providerID }),
    ...(modelID === undefined ? {} : { modelID }),
    ...(context.engineFactory === undefined ? {} : { engineFactory: context.engineFactory }),
  });
}

function hostActionOptions(context: CliContext): { hostActions?: HostActionCoordinator } {
  return context.hostActions === undefined ? {} : { hostActions: context.hostActions };
}

function liveHarnessOptions(flags: Record<string, string | true>): {
  environment: { config: EnvironmentConfig; workspaceParentDir?: string };
  capabilities: { policy: { allowWrite: boolean } };
} {
  const environmentConfig = liveEnvironmentConfig(flags);
  const workspaceParentDir = optionalValue(flags, "--workspace-parent");
  return {
    environment: {
      config: environmentConfig,
      ...(workspaceParentDir === undefined ? {} : { workspaceParentDir }),
    },
    capabilities: {
      policy: { allowWrite: booleanFlag(flags, "--allow-write") },
    },
  };
}

function loadOptionalRuntime(
  flags: Record<string, string | true>,
  context: CliContext,
): { runtime: AgentRuntime; liveOptions: Record<string, unknown>; configured: boolean } {
  const live = booleanFlag(flags, "--live");
  const script = optionalValue(flags, "--script");
  if (live && script !== undefined) {
    throw new CliUsageError("Specify at most one of --live or --script");
  }
  if (!live) {
    const invalid = ["--env-config", "--model-provider", "--model-id", "--allow-write"].find(
      (name) => flags[name] !== undefined,
    );
    if (invalid !== undefined) throw new CliUsageError(`Option ${invalid} requires --live`);
  }
  const runtime: AgentRuntime = live
    ? loadLiveRuntime(flags, context)
    : script !== undefined
      ? loadScriptedRuntime(script)
      : new ScriptedRuntime([]);
  return {
    runtime,
    liveOptions: live ? liveHarnessOptions(flags) : {},
    configured: live || script !== undefined,
  };
}

function loadScriptedRuntime(scriptPath: string): ScriptedRuntime {
  const raw = readBoundedFile(scriptPath, MAX_SCRIPT_FILE_BYTES, "Script");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CliUsageError("Script file is not valid JSON");
  }
  if (!Array.isArray(parsed)) {
    throw new CliUsageError("Script file must contain a JSON array of turn envelopes");
  }
  if (parsed.length > MAX_TURNS_LIMIT) {
    throw new CliUsageError(`Script file has too many turns (max ${MAX_TURNS_LIMIT})`);
  }
  return new ScriptedRuntime(parsed);
}

function loadRequestText(request: string | undefined, requestFile: string | undefined): string {
  if ((request === undefined) === (requestFile === undefined)) {
    throw new CliUsageError("Specify exactly one of --request or --request-file");
  }
  if (request !== undefined) return request;
  return readBoundedFile(requestFile ?? "", MAX_REQUEST_CHARS * 4, "Request");
}

function resolveStateDirFromCli(flags: Record<string, string | true>, context: CliContext): string {
  return resolveStateDir({
    stateDir: optionalValue(flags, "--state-dir"),
    env: context.env,
    homeDir: context.homeDir,
  });
}

function sessionSummary(session: SessionRecord): string {
  const lastAssistant = [...session.messages]
    .reverse()
    .find((message) => message.role === "assistant");
  const lines = [
    `Session: ${session.id}`,
    `Status: ${session.status}`,
    `Turn: ${session.turnCount}`,
    `Message: ${lastAssistant?.text ?? "(none)"}`,
  ];
  if (session.pendingQuestion !== undefined) {
    lines.push(`Question: ${session.pendingQuestion.text}`);
  }
  if (session.pendingApproval !== undefined) {
    lines.push(
      `Approval: ${session.pendingApproval.id} ${session.pendingApproval.action} - ${session.pendingApproval.summary}`,
    );
  }
  if (session.actionRequests.length > 0) {
    lines.push(`Actions: ${session.actionRequests.length}`);
  }
  if (session.actionResults.length > 0) {
    lines.push(
      `Action results: ${session.actionResults
        .map((result) =>
          result.kind === "publish_change" && result.status === "blocked" && result.reason
            ? `${result.kind}=${result.status}(${result.reason})`
            : `${result.kind}=${result.status}`,
        )
        .join(", ")}`,
    );
  }
  if (session.error !== undefined) {
    lines.push(`Error: ${session.error.code}: ${session.error.message}`);
  }
  return `${lines.join("\n")}\n`;
}

function printSession(io: CliIO, session: SessionRecord, json: boolean): void {
  io.stdout(json ? `${JSON.stringify(session, null, 2)}\n` : sessionSummary(session));
}

async function runStart(argv: readonly string[], io: CliIO, context: CliContext): Promise<number> {
  const parsed = parseArgv(
    argv,
    [
      "--repo",
      "--request",
      "--request-file",
      "--script",
      "--env-config",
      "--workspace-parent",
      "--model-provider",
      "--model-id",
      "--source",
      "--state-dir",
    ],
    ["--json", "--live", "--allow-write"],
  );
  noPositionals(parsed.positionals);
  const repository = requiredValue(parsed.flags, "--repo");
  const text = loadRequestText(
    optionalValue(parsed.flags, "--request"),
    optionalValue(parsed.flags, "--request-file"),
  );
  const runtimeMode = selectRuntimeMode(parsed.flags);
  const sourceValue = optionalValue(parsed.flags, "--source") ?? "local";
  if (sourceValue !== "local" && sourceValue !== "fixture") {
    throw new CliUsageError('Invalid --source: expected "local" or "fixture"');
  }
  const request: RequestRecord = {
    source: sourceValue,
    text,
    repository,
  };
  const store = new SessionStore({ stateDir: resolveStateDirFromCli(parsed.flags, context) });
  const runtime: AgentRuntime =
    runtimeMode === "live"
      ? loadLiveRuntime(parsed.flags, context)
      : loadScriptedRuntime(requiredValue(parsed.flags, "--script"));
  const liveOptions = runtimeMode === "live" ? liveHarnessOptions(parsed.flags) : {};
  const harness = new SessionHarness({
    store,
    runtime,
    ...liveOptions,
    ...hostActionOptions(context),
  });
  const session = await harness.start(request);
  printSession(io, session, booleanFlag(parsed.flags, "--json"));
  return 0;
}

async function runRespond(
  argv: readonly string[],
  io: CliIO,
  context: CliContext,
): Promise<number> {
  const parsed = parseArgv(
    argv,
    [
      "--message",
      "--script",
      "--env-config",
      "--workspace-parent",
      "--model-provider",
      "--model-id",
      "--state-dir",
    ],
    ["--json", "--live", "--allow-write"],
  );
  const sessionId = singlePositional(parsed.positionals, "session id");
  const message = requiredValue(parsed.flags, "--message");
  const runtimeMode = selectRuntimeMode(parsed.flags);
  if (optionalValue(parsed.flags, "--workspace-parent") !== undefined) {
    throw new CliUsageError("Option --workspace-parent is only valid for run");
  }
  const store = new SessionStore({ stateDir: resolveStateDirFromCli(parsed.flags, context) });
  const runtime: AgentRuntime =
    runtimeMode === "live"
      ? loadLiveRuntime(parsed.flags, context)
      : loadScriptedRuntime(requiredValue(parsed.flags, "--script"));
  const liveOptions = runtimeMode === "live" ? liveHarnessOptions(parsed.flags) : {};
  const harness = new SessionHarness({
    store,
    runtime,
    ...liveOptions,
    ...hostActionOptions(context),
  });
  const session = await harness.respond(sessionId, message);
  printSession(io, session, booleanFlag(parsed.flags, "--json"));
  return 0;
}

async function runApproval(
  argv: readonly string[],
  io: CliIO,
  context: CliContext,
  decision: "approved" | "denied",
): Promise<number> {
  const parsed = parseArgv(
    argv,
    [
      "--approval-id",
      "--actor",
      "--script",
      "--env-config",
      "--model-provider",
      "--model-id",
      "--state-dir",
    ],
    ["--json", "--live", "--allow-write"],
  );
  const sessionId = singlePositional(parsed.positionals, "session id");
  const approvalId = requiredValue(parsed.flags, "--approval-id");
  const actor = optionalValue(parsed.flags, "--actor");
  const selected = loadOptionalRuntime(parsed.flags, context);
  const store = new SessionStore({ stateDir: resolveStateDirFromCli(parsed.flags, context) });
  if (!selected.configured && store.load(sessionId).steeringQueue.length > 0) {
    throw new CliUsageError("Specify --live or --script to continue queued steering");
  }
  const harness = new SessionHarness({
    store,
    runtime: selected.runtime,
    ...selected.liveOptions,
    ...hostActionOptions(context),
  });
  const options = actor === undefined ? {} : { actor };
  const session =
    decision === "approved"
      ? await harness.approve(sessionId, approvalId, options)
      : await harness.deny(sessionId, approvalId, options);
  printSession(io, session, booleanFlag(parsed.flags, "--json"));
  return 0;
}

async function runSteer(argv: readonly string[], io: CliIO, context: CliContext): Promise<number> {
  const parsed = parseArgv(
    argv,
    ["--message", "--script", "--env-config", "--model-provider", "--model-id", "--state-dir"],
    ["--json", "--live", "--allow-write"],
  );
  const sessionId = singlePositional(parsed.positionals, "session id");
  const message = requiredValue(parsed.flags, "--message");
  const selected = loadOptionalRuntime(parsed.flags, context);
  const store = new SessionStore({ stateDir: resolveStateDirFromCli(parsed.flags, context) });
  const current = store.load(sessionId);
  if (
    (current.status === "waiting_for_answer" ||
      current.status === "blocked" ||
      current.status === "done") &&
    !selected.configured
  ) {
    throw new CliUsageError("Specify --live or --script to resume steering for this session");
  }
  const harness = new SessionHarness({
    store,
    runtime: selected.runtime,
    ...selected.liveOptions,
    ...hostActionOptions(context),
  });
  const session = await harness.steer(sessionId, message);
  printSession(io, session, booleanFlag(parsed.flags, "--json"));
  return 0;
}

function runStatus(argv: readonly string[], io: CliIO, context: CliContext): number {
  const parsed = parseArgv(argv, ["--state-dir"], ["--json"]);
  const sessionId = singlePositional(parsed.positionals, "session id");
  const store = new SessionStore({ stateDir: resolveStateDirFromCli(parsed.flags, context) });
  printSession(io, store.load(sessionId), booleanFlag(parsed.flags, "--json"));
  return 0;
}

function runList(argv: readonly string[], io: CliIO, context: CliContext): number {
  const parsed = parseArgv(argv, ["--state-dir"], ["--json"]);
  noPositionals(parsed.positionals);
  const store = new SessionStore({ stateDir: resolveStateDirFromCli(parsed.flags, context) });
  const sessions = store.list();
  if (booleanFlag(parsed.flags, "--json")) {
    io.stdout(`${JSON.stringify(sessions, null, 2)}\n`);
  } else if (sessions.length === 0) {
    io.stdout("No sessions.\n");
  } else {
    io.stdout(
      `${sessions.map((session) => `${session.id} ${session.status} turns=${session.turnCount}`).join("\n")}\n`,
    );
  }
  return 0;
}

function runStop(argv: readonly string[], io: CliIO, context: CliContext): number {
  const parsed = parseArgv(argv, ["--state-dir"], ["--json"]);
  const sessionId = singlePositional(parsed.positionals, "session id");
  const store = new SessionStore({ stateDir: resolveStateDirFromCli(parsed.flags, context) });
  printSession(io, stopSession(store, sessionId), booleanFlag(parsed.flags, "--json"));
  return 0;
}

/**
 * Runs the Smith command-line interface and returns the process exit code.
 *
 * Supports local free-form dry-run sessions with either the deterministic
 * scripted runtime double or the live Foundry runtime, durable session state
 * and run/respond/status/list/stop commands.
 */
export async function runCli(
  argv: readonly string[],
  io: CliIO = defaultIO,
  context: CliContext = {},
): Promise<number> {
  if (argv.length === 0) {
    io.stdout(HELP_TEXT);
    return 0;
  }
  if (argv.length === 1 && (argv[0] === "-h" || argv[0] === "--help")) {
    io.stdout(HELP_TEXT);
    return 0;
  }
  if (argv.length === 1 && (argv[0] === "-v" || argv[0] === "--version")) {
    io.stdout(`${VERSION}\n`);
    return 0;
  }
  const command = argv[0];
  const rest = argv.slice(1);
  try {
    switch (command) {
      case "run":
        return await runStart(rest, io, context);
      case "respond":
        return await runRespond(rest, io, context);
      case "approve":
        return await runApproval(rest, io, context, "approved");
      case "deny":
        return await runApproval(rest, io, context, "denied");
      case "steer":
        return await runSteer(rest, io, context);
      case "status":
        return runStatus(rest, io, context);
      case "list":
        return runList(rest, io, context);
      case "stop":
        return runStop(rest, io, context);
      default:
        io.stderr(`Unknown command: ${argv.join(" ")}\nRun "smith --help" for usage.\n`);
        return 1;
    }
  } catch (error) {
    if (error instanceof CliUsageError) {
      io.stderr(`${error.message}\nRun "smith --help" for usage.\n`);
      return 1;
    }
    if (
      error instanceof SessionError ||
      error instanceof EnvironmentError ||
      error instanceof RuntimeAdapterError
    ) {
      io.stderr(`Error: ${error.message}\n`);
      return 1;
    }
    io.stderr("Error: command failed\n");
    return 1;
  }
}
