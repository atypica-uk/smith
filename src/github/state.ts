import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { z } from "zod";
import { SessionIdSchema } from "../session/schemas.js";
import { GitHubError } from "./errors.js";
import { GitHubNumberSchema, GitHubRepositorySchema, MAX_GITHUB_ROUTE_ENTRIES } from "./schemas.js";

const STATE_VERSION = 1;
const LOCK_STALE_MS = 30_000;
const MAX_STATE_BYTES = 1_000_000;

const DeliveryOutcomeSchema = z.enum(["started", "responded", "steered", "continued"]);
const DeliveryRecordSchema = z
  .strictObject({
    deliveryHash: z.string().regex(/^[0-9a-f]{64}$/),
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    threadHash: z.string().regex(/^[0-9a-f]{64}$/),
    status: z.enum(["in_progress", "completed", "failed"]),
    outcome: DeliveryOutcomeSchema.optional(),
    sessionId: SessionIdSchema.optional(),
    reason: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[A-Z0-9_]+$/)
      .optional(),
    updatedAt: z.iso.datetime(),
  })
  .strict()
  .superRefine((record, ctx) => {
    if (
      record.status === "completed" &&
      (record.sessionId === undefined || record.outcome === undefined)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["sessionId"],
        message: "Completed deliveries require a sessionId and outcome",
      });
    }
    if (record.status === "failed" && record.reason === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["reason"],
        message: "Failed deliveries require a reason",
      });
    }
  });

const ThreadRecordSchema = z
  .strictObject({
    threadHash: z.string().regex(/^[0-9a-f]{64}$/),
    repository: GitHubRepositorySchema,
    threadKind: z.enum(["issue", "pull_request"]),
    number: GitHubNumberSchema,
    sessionId: SessionIdSchema,
    updatedAt: z.iso.datetime(),
  })
  .strict();

const RouteStateSchema = z
  .strictObject({
    version: z.literal(STATE_VERSION),
    deliveries: z.array(DeliveryRecordSchema).max(MAX_GITHUB_ROUTE_ENTRIES),
    threads: z.array(ThreadRecordSchema).max(MAX_GITHUB_ROUTE_ENTRIES),
  })
  .strict();

type GitHubDeliveryRecord = z.infer<typeof DeliveryRecordSchema>;
type GitHubThreadRecord = z.infer<typeof ThreadRecordSchema>;
type GitHubRouteState = z.infer<typeof RouteStateSchema>;

interface LockHandle {
  release(): void;
}

function isProcessAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ESRCH";
  }
}

function lockIsStale(lockPath: string): boolean {
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(lockPath);
  } catch {
    return true;
  }
  let raw: string;
  try {
    raw = readFileSync(lockPath, "utf8");
  } catch {
    return false;
  }
  try {
    const parsed = JSON.parse(raw) as { pid?: unknown };
    if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      return !isProcessAlive(parsed.pid);
    }
  } catch {
    return Date.now() - stats.mtimeMs > LOCK_STALE_MS;
  }
  return Date.now() - stats.mtimeMs > LOCK_STALE_MS;
}

function tryRecoverLock(lockPath: string): boolean {
  const recoverPath = `${lockPath}.recover`;
  let fd: number | undefined;
  try {
    fd = openSync(recoverPath, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST" && lockIsStale(recoverPath)) {
      try {
        unlinkSync(recoverPath);
      } catch {
        return false;
      }
      try {
        fd = openSync(recoverPath, "wx", 0o600);
      } catch {
        return false;
      }
    } else {
      return false;
    }
  }
  if (fd === undefined) return false;
  try {
    writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
    if (!lockIsStale(lockPath)) return false;
    try {
      unlinkSync(lockPath);
    } catch {
      return false;
    }
    return true;
  } catch {
    return false;
  } finally {
    try {
      closeSync(fd);
    } catch {
      fd = undefined;
    }
    try {
      unlinkSync(recoverPath);
    } catch {
      fd = undefined;
    }
  }
}

function acquireLock(
  lockPath: string,
  busyCode: "EVENT_IN_PROGRESS" | "EVENT_STATE_UNAVAILABLE",
): LockHandle {
  mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  let fd: number | undefined;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      fd = openSync(lockPath, "wx", 0o600);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw new GitHubError("EVENT_STATE_UNAVAILABLE", "Unable to lock GitHub route state");
      }
      if (attempt < 2 && lockIsStale(lockPath) && tryRecoverLock(lockPath)) continue;
      throw new GitHubError(busyCode, "GitHub route state is busy or locked");
    }
  }
  if (fd === undefined) {
    throw new GitHubError(busyCode, "GitHub route state is busy or locked");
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
    throw new GitHubError("EVENT_STATE_UNAVAILABLE", "Unable to lock GitHub route state");
  }
  let released = false;
  return {
    release() {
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
    },
  };
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function emptyState(): GitHubRouteState {
  return { version: STATE_VERSION, deliveries: [], threads: [] };
}

function ensureStateDir(directory: string): void {
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stats = lstatSync(directory);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error("not a directory");
    }
  } catch {
    throw new GitHubError("EVENT_STATE_UNAVAILABLE", "Unable to prepare GitHub route state");
  }
}

function readState(statePath: string): GitHubRouteState {
  let stats: ReturnType<typeof lstatSync>;
  try {
    stats = lstatSync(statePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
    throw new GitHubError("EVENT_STATE_UNAVAILABLE", "Unable to read GitHub route state");
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new GitHubError("EVENT_STATE_CORRUPT", "GitHub route state is not a regular file");
  }
  if (stats.size > MAX_STATE_BYTES) {
    throw new GitHubError("EVENT_STATE_CORRUPT", "GitHub route state exceeds the size limit");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(statePath, "utf8")) as unknown;
  } catch {
    throw new GitHubError("EVENT_STATE_CORRUPT", "GitHub route state is not valid JSON");
  }
  const parsed = RouteStateSchema.safeParse(raw);
  if (!parsed.success) {
    throw new GitHubError("EVENT_STATE_CORRUPT", "GitHub route state is invalid");
  }
  return parsed.data;
}

function writeState(statePath: string, state: GitHubRouteState): void {
  const parsed = RouteStateSchema.safeParse(state);
  if (!parsed.success) {
    throw new GitHubError("EVENT_STATE_CORRUPT", "GitHub route state is invalid");
  }
  const serialized = `${JSON.stringify(parsed.data, null, 2)}\n`;
  if (Buffer.byteLength(serialized, "utf8") > MAX_STATE_BYTES) {
    throw new GitHubError("EVENT_STATE_CORRUPT", "GitHub route state exceeds the size limit");
  }
  const temp = `${statePath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(temp, "wx", 0o600);
    writeFileSync(fd, serialized, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, statePath);
  } catch {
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
    throw new GitHubError("EVENT_STATE_UNAVAILABLE", "Unable to write GitHub route state");
  }
}

/** Durable bounded host state for GitHub event delivery deduplication and thread mapping. */
export class GitHubRouteStateStore {
  readonly stateDir: string;
  private readonly stateRoot: string;
  private readonly statePath: string;
  private readonly clock: () => Date;

  constructor(options: { stateDir: string; clock?: () => Date }) {
    if (typeof options.stateDir !== "string" || options.stateDir.trim() === "") {
      throw new GitHubError("INVALID_GITHUB_CONFIG", "GitHub route state directory is invalid");
    }
    this.stateDir = path.resolve(options.stateDir);
    this.stateRoot = path.join(this.stateDir, "github");
    this.statePath = path.join(this.stateRoot, "state.json");
    this.clock = options.clock ?? (() => new Date());
  }

  /** Returns the stable hash key for a GitHub delivery id. */
  static deliveryHash(deliveryId: string): string {
    return sha256(`delivery:${deliveryId}`);
  }

  /** Returns the stable hash key for one GitHub repo/thread continuation key. */
  static threadHash(threadKey: string): string {
    return sha256(`thread:${threadKey}`);
  }

  /** Reserves one delivery for processing or returns the existing bounded record. */
  reserve(input: { deliveryHash: string; fingerprint: string; threadHash: string }): {
    existing?: GitHubDeliveryRecord;
    thread?: GitHubThreadRecord;
  } {
    const lock = acquireLock(path.join(this.stateRoot, ".state.lock"), "EVENT_STATE_UNAVAILABLE");
    try {
      ensureStateDir(this.stateRoot);
      const state = readState(this.statePath);
      const existing = state.deliveries.find((entry) => entry.deliveryHash === input.deliveryHash);
      const thread = state.threads.find((entry) => entry.threadHash === input.threadHash);
      if (existing !== undefined) return { existing, ...(thread === undefined ? {} : { thread }) };
      if (state.deliveries.length >= MAX_GITHUB_ROUTE_ENTRIES) {
        throw new GitHubError("EVENT_STATE_FULL", "GitHub event delivery state is full");
      }
      if (thread === undefined && state.threads.length >= MAX_GITHUB_ROUTE_ENTRIES) {
        throw new GitHubError("EVENT_STATE_FULL", "GitHub event thread mapping state is full");
      }
      const record: GitHubDeliveryRecord = {
        deliveryHash: input.deliveryHash,
        fingerprint: input.fingerprint,
        threadHash: input.threadHash,
        status: "in_progress",
        updatedAt: this.clock().toISOString(),
      };
      state.deliveries.push(record);
      writeState(this.statePath, state);
      return thread === undefined ? {} : { thread };
    } finally {
      lock.release();
    }
  }

  /** Marks a reserved delivery complete and updates the repo/thread session mapping. */
  complete(input: {
    deliveryHash: string;
    threadHash: string;
    repository: string;
    threadKind: "issue" | "pull_request";
    number: number;
    sessionId: string;
    outcome: "started" | "responded" | "steered" | "continued";
    replaceThread: boolean;
  }): void {
    const lock = acquireLock(path.join(this.stateRoot, ".state.lock"), "EVENT_STATE_UNAVAILABLE");
    try {
      ensureStateDir(this.stateRoot);
      const state = readState(this.statePath);
      const index = state.deliveries.findIndex(
        (entry) => entry.deliveryHash === input.deliveryHash,
      );
      const existing = index === -1 ? undefined : state.deliveries[index];
      if (
        existing === undefined ||
        existing.status !== "in_progress" ||
        existing.threadHash !== input.threadHash
      ) {
        throw new GitHubError("EVENT_STATE_UNAVAILABLE", "GitHub delivery reservation is missing");
      }
      const updatedAt = this.clock().toISOString();
      state.deliveries[index] = {
        deliveryHash: existing.deliveryHash,
        fingerprint: existing.fingerprint,
        threadHash: existing.threadHash,
        status: "completed",
        outcome: input.outcome,
        sessionId: input.sessionId,
        updatedAt,
      };
      const threadIndex = state.threads.findIndex((entry) => entry.threadHash === input.threadHash);
      const thread: GitHubThreadRecord = {
        threadHash: input.threadHash,
        repository: input.repository,
        threadKind: input.threadKind,
        number: input.number,
        sessionId: input.sessionId,
        updatedAt,
      };
      if (threadIndex === -1) {
        if (state.threads.length >= MAX_GITHUB_ROUTE_ENTRIES) {
          throw new GitHubError("EVENT_STATE_FULL", "GitHub event thread mapping state is full");
        }
        state.threads.push(thread);
      } else if (input.replaceThread || state.threads[threadIndex]?.sessionId === input.sessionId) {
        state.threads[threadIndex] = thread;
      }
      writeState(this.statePath, state);
    } finally {
      lock.release();
    }
  }

  /** Marks a reserved delivery failed with a safe reason code. */
  fail(input: { deliveryHash: string; reason: string }): void {
    const lock = acquireLock(path.join(this.stateRoot, ".state.lock"), "EVENT_STATE_UNAVAILABLE");
    try {
      ensureStateDir(this.stateRoot);
      const state = readState(this.statePath);
      const index = state.deliveries.findIndex(
        (entry) => entry.deliveryHash === input.deliveryHash,
      );
      const existing = index === -1 ? undefined : state.deliveries[index];
      if (existing === undefined || existing.status !== "in_progress") return;
      const reason = /^[A-Z0-9_]{1,64}$/.test(input.reason)
        ? input.reason
        : "EVENT_PROCESSING_FAILED";
      state.deliveries[index] = {
        deliveryHash: existing.deliveryHash,
        fingerprint: existing.fingerprint,
        threadHash: existing.threadHash,
        status: "failed",
        reason,
        updatedAt: this.clock().toISOString(),
      };
      writeState(this.statePath, state);
    } finally {
      lock.release();
    }
  }

  /** Acquires a fail-closed per-thread lock for serializing events on one repo thread. */
  lockThread(threadHash: string): LockHandle {
    return acquireLock(
      path.join(this.stateRoot, "threads", `${threadHash}.lock`),
      "EVENT_IN_PROGRESS",
    );
  }
}
