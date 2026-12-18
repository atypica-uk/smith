import {
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_TURNS,
  MAX_HISTORY_MESSAGES,
  MAX_MESSAGE_CHARS,
  MAX_SESSION_FILE_BYTES,
  resolveStateDir,
  SessionError,
  SessionStore,
} from "../src/index.js";

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(directory);
  return directory;
}

function request(
  text = "Free-form request\nwith multiple lines and `markdown`.",
  repository = "/tmp/fixture-repo",
) {
  return {
    source: "local" as const,
    text,
    repository,
  };
}

function expectSessionError(action: () => unknown, code: string): void {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(SessionError);
    expect((error as SessionError).code).toBe(code);
    return;
  }
  throw new Error(`Expected SessionError(${code})`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const directory = tempDirs.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

describe("resolveStateDir", () => {
  it("prefers explicit path, then environment, then XDG/home defaults", () => {
    expect(
      resolveStateDir({
        stateDir: "/tmp/explicit-smith",
        env: { SMITH_STATE_DIR: "/tmp/env-smith" },
        homeDir: "/tmp/home",
      }),
    ).toBe(path.resolve("/tmp/explicit-smith"));
    expect(
      resolveStateDir({
        env: { SMITH_STATE_DIR: "/tmp/env-smith" },
        homeDir: "/tmp/home",
      }),
    ).toBe(path.resolve("/tmp/env-smith"));
    expect(
      resolveStateDir({
        env: { XDG_STATE_HOME: "/tmp/xdg" },
        homeDir: "/tmp/home",
      }),
    ).toBe(path.join("/tmp/xdg", "smith"));
    expect(
      resolveStateDir({
        env: { XDG_STATE_HOME: "relative-xdg" },
        homeDir: "/tmp/home",
      }),
    ).toBe(path.join("/tmp/home", ".local", "state", "smith"));
    expect(resolveStateDir({ env: {}, homeDir: "/tmp/home" })).toBe(
      path.join("/tmp/home", ".local", "state", "smith"),
    );
  });

  it("rejects an empty explicit state directory", () => {
    expectSessionError(() => resolveStateDir({ stateDir: "  " }), "STATE_DIR_INVALID");
  });
});

describe("SessionStore", () => {
  it("creates, loads, updates and lists bounded sessions per state directory", () => {
    const stateDir = tempDir("smith-store-");
    const clock = () => new Date("2026-12-18T10:00:00.000Z");
    const store = new SessionStore({
      stateDir,
      clock,
      idFactory: () => "ses_00000000-0000-4000-8000-000000000001",
    });
    const created = store.create(request());
    expect(created.status).toBe("running");
    expect(created.turnCount).toBe(1);
    expect(created.maxTurns).toBe(DEFAULT_MAX_TURNS);
    expect(created.version).toBe(1);
    expect(created.messages).toHaveLength(1);
    expect(created.messages[0]).toMatchObject({
      id: "msg_1_user",
      role: "user",
      kind: "request",
      turn: 1,
    });
    expect(created.messages[0].text).toBe(request().text);

    const loaded = store.load(created.id);
    expect(loaded).toEqual(created);
    expect(store.list()).toEqual([created]);

    const updated = store.update(created.id, (current) => ({
      ...current,
      status: "done",
      updatedAt: "2026-12-18T10:01:00.000Z",
    }));
    expect(updated.status).toBe("done");
    expect(store.load(created.id).status).toBe("done");
    expect(store.list()[0].updatedAt).toBe("2026-12-18T10:01:00.000Z");

    const sessionsDir = path.join(stateDir, "sessions");
    const file = path.join(sessionsDir, `${created.id}.json`);
    expect(statSync(sessionsDir).mode & 0o077).toBe(0);
    expect(statSync(file).mode & 0o077).toBe(0);
    expect(readdirSync(sessionsDir).filter((entry) => entry.endsWith(".tmp"))).toEqual([]);

    const otherStore = new SessionStore({ stateDir: tempDir("smith-store-other-") });
    expect(otherStore.list()).toEqual([]);
    expectSessionError(() => otherStore.load(created.id), "SESSION_NOT_FOUND");
  });

  it("rejects invalid requests, duplicate ids, invalid updates and bad ids", () => {
    const stateDir = tempDir("smith-store-");
    const store = new SessionStore({
      stateDir,
      idFactory: () => "ses_00000000-0000-4000-8000-000000000001",
    });
    expectSessionError(() => store.create(request("   ")), "INVALID_REQUEST");
    expectSessionError(() => store.create(request("x".repeat(16_001))), "INVALID_REQUEST");
    expectSessionError(
      () => store.create({ ...request(), extra: "nope" } as never),
      "INVALID_REQUEST",
    );
    const created = store.create(request());
    expectSessionError(() => store.create(request()), "SESSION_EXISTS");
    expectSessionError(
      () =>
        store.update(created.id, (current) => ({
          ...current,
          createdAt: "2020-01-01T00:00:00.000Z",
        })),
      "INVALID_SESSION_RECORD",
    );
    expectSessionError(
      () => store.update(created.id, (current) => ({ ...current, status: "waiting_for_answer" })),
      "INVALID_SESSION_RECORD",
    );
    expect(store.load(created.id)).toEqual(created);
    expectSessionError(() => store.load("not-an-id"), "INVALID_SESSION_ID");
    expectSessionError(() => store.load("../escape"), "INVALID_SESSION_ID");
    expectSessionError(() => store.load(`${created.id}/extra`), "INVALID_SESSION_ID");
    expectSessionError(() => store.load(""), "INVALID_SESSION_ID");
    expectSessionError(
      () => store.load("ses_00000000-0000-4000-8000-000000000099"),
      "SESSION_NOT_FOUND",
    );
    expectSessionError(() => store.create(request(), { maxTurns: 0 }), "INVALID_OPTIONS");
  });

  it("fails closed on corrupt and oversized session files", () => {
    const stateDir = tempDir("smith-store-");
    const store = new SessionStore({
      stateDir,
      idFactory: () => "ses_00000000-0000-4000-8000-000000000001",
    });
    const created = store.create(request());
    const sessionsDir = path.join(stateDir, "sessions");
    const sessionFile = path.join(sessionsDir, `${created.id}.json`);
    writeFileSync(sessionFile, "{not json");
    expectSessionError(() => store.load(created.id), "SESSION_CORRUPT");
    expectSessionError(() => store.list(), "SESSION_CORRUPT");
    writeFileSync(sessionFile, "x".repeat(MAX_SESSION_FILE_BYTES + 1));
    expectSessionError(() => store.load(created.id), "SESSION_OVERSIZED");
    expectSessionError(() => store.list(), "SESSION_OVERSIZED");

    writeFileSync(sessionFile, JSON.stringify({ ...created, status: "waiting_for_answer" }));
    expectSessionError(() => store.load(created.id), "SESSION_CORRUPT");

    const symlinkStore = new SessionStore({
      stateDir,
      idFactory: () => "ses_00000000-0000-4000-8000-000000000002",
    });
    const linked = symlinkStore.create(request());
    const linkedFile = path.join(sessionsDir, `${linked.id}.json`);
    unlinkSync(linkedFile);
    symlinkSync(sessionFile, linkedFile);
    expectSessionError(() => symlinkStore.load(linked.id), "SESSION_CORRUPT");
  });

  it("rejects oversized serialized updates without changing the stored session", () => {
    const stateDir = tempDir("smith-store-");
    const store = new SessionStore({
      stateDir,
      idFactory: () => "ses_00000000-0000-4000-8000-000000000001",
    });
    const created = store.create(request());
    expectSessionError(
      () =>
        store.update(created.id, (current) => ({
          ...current,
          messages: Array.from({ length: MAX_HISTORY_MESSAGES }, () => ({
            id: "msg_1_user",
            role: "user" as const,
            kind: "request" as const,
            text: "\u0000".repeat(MAX_MESSAGE_CHARS),
            turn: 1,
            createdAt: current.createdAt,
          })),
        })),
      "SESSION_OVERSIZED",
    );
    expect(store.load(created.id)).toEqual(created);
  });
});
