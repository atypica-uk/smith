import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { SessionError } from "./errors.js";
import {
  DEFAULT_MAX_TURNS,
  formatSchemaIssues,
  MAX_SESSION_FILE_BYTES,
  MAX_TURNS_LIMIT,
  RequestRecordSchema,
  SESSION_SCHEMA_VERSION,
  SessionIdSchema,
  SessionRecordSchema,
  type RequestRecord,
  type SessionRecord,
} from "./schemas.js";

/** Options for resolving the configurable Smith state directory. */
export interface StateDirOptions {
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

/**
 * Resolves the host state directory from an explicit path, `SMITH_STATE_DIR`,
 * or `$XDG_STATE_HOME/smith` (falling back to `~/.local/state/smith`).
 */
export function resolveStateDir(options: StateDirOptions = {}): string {
  if (options.stateDir !== undefined) {
    if (options.stateDir.trim() === "") {
      throw new SessionError("STATE_DIR_INVALID", "State directory must not be empty");
    }
    return path.resolve(options.stateDir);
  }
  const env = options.env ?? process.env;
  const fromEnv = env.SMITH_STATE_DIR?.trim();
  if (fromEnv !== undefined && fromEnv !== "") {
    return path.resolve(fromEnv);
  }
  const home = options.homeDir ?? homedir();
  const xdg = env.XDG_STATE_HOME?.trim();
  const base =
    xdg !== undefined && xdg !== "" && path.isAbsolute(xdg)
      ? xdg
      : path.join(home, ".local", "state");
  return path.join(base, "smith");
}

/** Options for constructing a filesystem session store. */
export interface SessionStoreOptions {
  stateDir: string;
  clock?: () => Date;
  idFactory?: () => string;
}

const SESSION_LOCK_STALE_MS = 30_000;

function realPathFor(target: string): string {
  let cursor = path.resolve(target);
  const tail: string[] = [];
  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(path.basename(cursor));
    cursor = parent;
  }
  try {
    return path.join(realpathSync(cursor), ...tail);
  } catch {
    return path.resolve(target);
  }
}

function isInsideDirectory(parentReal: string, targetReal: string): boolean {
  const relative = path.relative(parentReal, targetReal);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

/**
 * Rejects a state directory or its sessions subdirectory located inside the
 * target repository.
 *
 * Throws `SessionError("STATE_DIR_INVALID")` when resolved state storage is the
 * repository itself or one of its descendants.
 */
export function assertStateDirOutsideRepository(stateDir: string, repository: string): void {
  let repoReal: string;
  try {
    repoReal = realpathSync(repository);
  } catch {
    throw new SessionError("REPOSITORY_NOT_FOUND", "Repository path is not an existing directory");
  }
  const candidates = [stateDir, path.join(stateDir, "sessions")];
  for (const candidate of candidates) {
    if (isInsideDirectory(repoReal, realPathFor(candidate))) {
      throw new SessionError("STATE_DIR_INVALID", "State directory must be outside the repository");
    }
  }
}

/**
 * Filesystem-backed session store with atomic writes, bounded records and
 * strict schema validation.
 */
export class SessionStore {
  readonly stateDir: string;
  private readonly sessionsDir: string;
  private readonly clock: () => Date;
  private readonly idFactory: () => string;

  constructor(options: SessionStoreOptions) {
    if (typeof options.stateDir !== "string" || options.stateDir.trim() === "") {
      throw new SessionError("STATE_DIR_INVALID", "State directory must not be empty");
    }
    this.stateDir = path.resolve(options.stateDir);
    this.sessionsDir = path.join(this.stateDir, "sessions");
    this.clock = options.clock ?? (() => new Date());
    this.idFactory = options.idFactory ?? (() => `ses_${randomUUID()}`);
  }

  /** Creates a new running session from a validated free-form request and options. */
  create(
    request: RequestRecord,
    options: { maxTurns?: number; workspacePath?: string } = {},
  ): SessionRecord {
    const parsedRequest = RequestRecordSchema.safeParse(request);
    if (!parsedRequest.success) {
      throw new SessionError(
        "INVALID_REQUEST",
        `Invalid request: ${formatSchemaIssues(parsedRequest.error)}`,
      );
    }
    const now = this.clock().toISOString();
    const maxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS;
    if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > MAX_TURNS_LIMIT) {
      throw new SessionError(
        "INVALID_OPTIONS",
        `maxTurns must be an integer between 1 and ${MAX_TURNS_LIMIT}`,
      );
    }
    if (
      options.workspacePath !== undefined &&
      (typeof options.workspacePath !== "string" || options.workspacePath.trim() === "")
    ) {
      throw new SessionError("INVALID_OPTIONS", "workspacePath must be a non-empty path");
    }
    const id = this.idFactory();
    if (!SessionIdSchema.safeParse(id).success) {
      throw new SessionError("INVALID_SESSION_ID", "Session id generator returned an invalid id");
    }
    if (existsSync(this.sessionPath(id))) {
      throw new SessionError("SESSION_EXISTS", "Session already exists");
    }
    const release = this.lockSession(id);
    try {
      if (existsSync(this.sessionPath(id))) {
        throw new SessionError("SESSION_EXISTS", "Session already exists");
      }
      const record = SessionRecordSchema.parse({
        version: SESSION_SCHEMA_VERSION,
        id,
        status: "running",
        repository: parsedRequest.data.repository,
        source: parsedRequest.data.source,
        ...(parsedRequest.data.metadata === undefined
          ? {}
          : { metadata: parsedRequest.data.metadata }),
        ...(options.workspacePath === undefined ? {} : { workspacePath: options.workspacePath }),
        turnCount: 1,
        maxTurns,
        messages: [
          {
            id: "msg_1_user",
            role: "user",
            kind: "request",
            text: parsedRequest.data.text,
            turn: 1,
            createdAt: now,
          },
        ],
        actionRequests: [],
        actionResults: [],
        historyTruncated: false,
        createdAt: now,
        updatedAt: now,
      });
      this.writeAtomically(record);
      return record;
    } finally {
      release();
    }
  }

  /** Loads and strictly validates one session record by id. */
  load(id: string): SessionRecord {
    this.assertSessionId(id);
    const file = this.sessionPath(id);
    let stats: ReturnType<typeof lstatSync>;
    try {
      stats = lstatSync(file);
    } catch {
      throw new SessionError("SESSION_NOT_FOUND", "Session not found");
    }
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new SessionError("SESSION_CORRUPT", "Session record is not a regular file");
    }
    if (stats.size > MAX_SESSION_FILE_BYTES) {
      throw new SessionError("SESSION_OVERSIZED", "Session record exceeds the size limit");
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      throw new SessionError("SESSION_CORRUPT", "Session record is not valid JSON");
    }
    const parsed = SessionRecordSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new SessionError(
        "SESSION_CORRUPT",
        `Session record is invalid: ${formatSchemaIssues(parsed.error)}`,
      );
    }
    if (parsed.data.id !== id) {
      throw new SessionError("SESSION_CORRUPT", "Session record id does not match its file");
    }
    return parsed.data;
  }

  /** Atomically updates a session record via a pure mutator callback. */
  update(id: string, updater: (current: SessionRecord) => SessionRecord): SessionRecord {
    return this.commitUpdate(id, undefined, updater);
  }

  /** Updates a session only when its persisted optimistic revision matches. */
  updateIfRevision(
    id: string,
    expectedRevision: number,
    updater: (current: SessionRecord) => SessionRecord,
  ): SessionRecord {
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
      throw new SessionError("INVALID_OPTIONS", "expectedRevision must be a non-negative integer");
    }
    return this.commitUpdate(id, expectedRevision, updater);
  }

  private commitUpdate(
    id: string,
    expectedRevision: number | undefined,
    updater: (current: SessionRecord) => SessionRecord,
  ): SessionRecord {
    const release = this.lockSession(id);
    try {
      const current = this.load(id);
      if (expectedRevision !== undefined && current.revision !== expectedRevision) {
        throw new SessionError("STATE_CONFLICT", "Session changed concurrently");
      }
      const next = updater(structuredClone(current));
      const parsed = SessionRecordSchema.safeParse({
        ...next,
        revision: current.revision + 1,
      });
      if (!parsed.success) {
        throw new SessionError(
          "INVALID_SESSION_RECORD",
          `Updated session record is invalid: ${formatSchemaIssues(parsed.error)}`,
        );
      }
      if (parsed.data.id !== id) {
        throw new SessionError("INVALID_SESSION_RECORD", "Updated session id does not match");
      }
      if (parsed.data.createdAt !== current.createdAt) {
        throw new SessionError("INVALID_SESSION_RECORD", "Session creation time is immutable");
      }
      this.writeAtomically(parsed.data);
      return parsed.data;
    } finally {
      release();
    }
  }

  private isStaleLock(lockPath: string): boolean {
    let stats: ReturnType<typeof statSync>;
    try {
      stats = statSync(lockPath);
    } catch {
      return true;
    }
    let raw = "";
    try {
      raw = readFileSync(lockPath, "utf8");
    } catch {
      return false;
    }
    let pid: number | undefined;
    try {
      const parsed = JSON.parse(raw) as { pid?: unknown };
      if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
        pid = parsed.pid;
      }
    } catch {
      pid = undefined;
    }
    if (pid !== undefined) {
      if (pid === process.pid) return false;
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ESRCH";
      }
    }
    return Date.now() - stats.mtimeMs > SESSION_LOCK_STALE_MS;
  }

  private tryRecoverStaleLock(lockPath: string): boolean {
    const recoverPath = `${lockPath}.recover`;
    let recoverFd: number | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        recoverFd = openSync(recoverPath, "wx", 0o600);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw new SessionError("WRITE_FAILED", "Unable to write session record");
        }
        if (attempt === 0 && this.isStaleLock(recoverPath)) {
          try {
            unlinkSync(recoverPath);
          } catch {
            throw new SessionError("STATE_CONFLICT", "Session changed concurrently");
          }
          continue;
        }
        return false;
      }
    }
    if (recoverFd === undefined) return false;
    const lockedRecoverFd = recoverFd;
    try {
      writeFileSync(lockedRecoverFd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
    } catch {
      try {
        closeSync(lockedRecoverFd);
      } catch {
        unlinkSync(recoverPath);
        throw new SessionError("WRITE_FAILED", "Unable to write session record");
      }
      try {
        unlinkSync(recoverPath);
      } catch {
        throw new SessionError("WRITE_FAILED", "Unable to write session record");
      }
      throw new SessionError("WRITE_FAILED", "Unable to write session record");
    }
    try {
      if (!existsSync(lockPath)) return true;
      if (!this.isStaleLock(lockPath)) return false;
      try {
        unlinkSync(lockPath);
      } catch {
        return false;
      }
      return true;
    } finally {
      try {
        closeSync(lockedRecoverFd);
      } catch {
        lockedRecoverFd;
      }
      try {
        unlinkSync(recoverPath);
      } catch {
        lockedRecoverFd;
      }
    }
  }

  private lockSession(id: string): () => void {
    this.assertSessionId(id);
    this.ensureSessionsDir();
    const lockPath = path.join(this.sessionsDir, `.${id}.lock`);
    let fd: number | undefined;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        fd = openSync(lockPath, "wx", 0o600);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw new SessionError("WRITE_FAILED", "Unable to write session record");
        }
        if (attempt < 2 && this.tryRecoverStaleLock(lockPath)) {
          continue;
        }
        throw new SessionError("STATE_CONFLICT", "Session changed concurrently");
      }
    }
    if (fd === undefined) {
      throw new SessionError("STATE_CONFLICT", "Session changed concurrently");
    }
    const lockedFd = fd;
    try {
      writeFileSync(lockedFd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
    } catch {
      try {
        closeSync(lockedFd);
      } catch {
        fd = undefined;
      }
      try {
        unlinkSync(lockPath);
      } catch {
        fd = undefined;
      }
      throw new SessionError("WRITE_FAILED", "Unable to write session record");
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      try {
        closeSync(lockedFd);
      } catch {
        released = true;
      }
      try {
        unlinkSync(lockPath);
      } catch {
        released = true;
      }
    };
  }

  /** Lists all valid sessions in this state directory, newest update first. */
  list(): SessionRecord[] {
    let entries: string[];
    try {
      entries = readdirSync(this.sessionsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new SessionError("STATE_DIR_INVALID", "Unable to read state directory");
    }
    const sessions: SessionRecord[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".json") || entry.startsWith(".")) continue;
      sessions.push(this.load(entry.slice(0, -".json".length)));
    }
    sessions.sort((left, right) => {
      const byUpdate = right.updatedAt.localeCompare(left.updatedAt);
      return byUpdate !== 0 ? byUpdate : left.id.localeCompare(right.id);
    });
    return sessions;
  }

  private assertSessionId(id: string): void {
    if (!SessionIdSchema.safeParse(id).success) {
      throw new SessionError("INVALID_SESSION_ID", "Invalid session id");
    }
  }

  private sessionPath(id: string): string {
    this.assertSessionId(id);
    return path.join(this.sessionsDir, `${id}.json`);
  }

  private ensureSessionsDir(): void {
    try {
      mkdirSync(this.sessionsDir, { recursive: true, mode: 0o700 });
      if (statSync(this.sessionsDir).isDirectory()) chmodSync(this.sessionsDir, 0o700);
    } catch {
      throw new SessionError("STATE_DIR_INVALID", "Unable to create state directory");
    }
  }

  private writeAtomically(record: SessionRecord): void {
    const serialized = `${JSON.stringify(record, null, 2)}\n`;
    if (Buffer.byteLength(serialized, "utf8") > MAX_SESSION_FILE_BYTES) {
      throw new SessionError("SESSION_OVERSIZED", "Session record exceeds the size limit");
    }
    this.ensureSessionsDir();
    const target = this.sessionPath(record.id);
    const temp = path.join(
      this.sessionsDir,
      `.${record.id}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
    );
    let fd: number | undefined;
    try {
      fd = openSync(temp, "wx", 0o600);
      writeFileSync(fd, serialized, "utf8");
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(temp, target);
    } catch (error) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          fd = undefined;
        }
      }
      try {
        unlinkSync(temp);
      } catch {
        fd = undefined;
      }
      if (error instanceof SessionError) throw error;
      throw new SessionError("WRITE_FAILED", "Unable to write session record");
    }
  }
}
