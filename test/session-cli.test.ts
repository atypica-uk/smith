import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/index.js";

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(directory);
  return directory;
}

function fixtureRepo(): string {
  const repo = tempDir("smith-cli-repo-");
  writeFileSync(path.join(repo, "README.md"), "# Fixture repo\n");
  return repo;
}

function scriptFile(turns: unknown[]): string {
  const file = path.join(tempDir("smith-cli-script-"), "turns.json");
  writeFileSync(file, JSON.stringify(turns));
  return file;
}

async function invoke(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(argv, {
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
  });
  return { code, stdout: stdout.join(""), stderr: stderr.join("") };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const directory = tempDirs.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

describe("session CLI", () => {
  it("starts a waiting session, reports status/list, resumes with a follow-up and stops", async () => {
    const repo = fixtureRepo();
    const readmeBefore = readFileSync(path.join(repo, "README.md"), "utf8");
    const stateDir = tempDir("smith-cli-state-");
    const script = scriptFile([
      { message: "I need one detail.", question: { text: "Which file?" } },
      { message: "Resolved using src/app.ts." },
    ]);

    const started = await invoke([
      "run",
      "--repo",
      repo,
      "--request",
      "Free-form request with\nmultiple lines and no template.",
      "--script",
      script,
      "--state-dir",
      stateDir,
      "--json",
    ]);
    expect(started.code).toBe(0);
    expect(started.stderr).toBe("");
    const waiting = JSON.parse(started.stdout) as {
      id: string;
      status: string;
      turnCount: number;
      messages: Array<{ text: string }>;
      pendingQuestion?: { text: string };
      source: string;
    };
    expect(waiting.status).toBe("waiting_for_answer");
    expect(waiting.turnCount).toBe(1);
    expect(waiting.source).toBe("local");
    expect(waiting.pendingQuestion?.text).toBe("Which file?");
    expect(waiting.messages[0].text).toBe(
      "Free-form request with\nmultiple lines and no template.",
    );

    const status = await invoke(["status", waiting.id, "--state-dir", stateDir]);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain(`Session: ${waiting.id}`);
    expect(status.stdout).toContain("Status: waiting_for_answer");
    expect(status.stdout).toContain("Question: Which file?");

    const list = await invoke(["list", "--state-dir", stateDir]);
    expect(list.code).toBe(0);
    expect(list.stdout).toContain(`${waiting.id} waiting_for_answer turns=1`);

    const responded = await invoke([
      "respond",
      waiting.id,
      "--message",
      "src/app.ts",
      "--script",
      script,
      "--state-dir",
      stateDir,
      "--json",
    ]);
    expect(responded.code).toBe(0);
    expect(responded.stderr).toBe("");
    const done = JSON.parse(responded.stdout) as {
      status: string;
      turnCount: number;
      messages: Array<{ kind: string; text: string }>;
      pendingQuestion?: unknown;
    };
    expect(done.status).toBe("done");
    expect(done.turnCount).toBe(2);
    expect(done.pendingQuestion).toBeUndefined();
    expect(done.messages.map((message) => message.kind)).toEqual([
      "request",
      "message",
      "follow_up",
      "message",
    ]);
    expect(done.messages[3].text).toBe("Resolved using src/app.ts.");

    const waitingAgain = await invoke([
      "run",
      "--repo",
      repo,
      "--request",
      "Wait before acting.",
      "--script",
      scriptFile([{ message: "Need permission.", question: { text: "Proceed?" } }]),
      "--state-dir",
      stateDir,
    ]);
    expect(waitingAgain.code).toBe(0);
    expect(waitingAgain.stdout).toContain("Status: waiting_for_answer");
    expect(waitingAgain.stdout).toContain("Question: Proceed?");
    const waitingId = /Session: (\S+)/.exec(waitingAgain.stdout)?.[1];
    expect(waitingId).toBeDefined();

    const stopped = await invoke(["stop", waitingId ?? "", "--state-dir", stateDir, "--json"]);
    expect(stopped.code).toBe(0);
    const stoppedRecord = JSON.parse(stopped.stdout) as {
      status: string;
      pendingQuestion?: unknown;
    };
    expect(stoppedRecord.status).toBe("stopped");
    expect(stoppedRecord.pendingQuestion).toBeUndefined();

    const afterStop = await invoke([
      "respond",
      waitingId ?? "",
      "--message",
      "Go ahead",
      "--script",
      script,
      "--state-dir",
      stateDir,
    ]);
    expect(afterStop.code).toBe(1);
    expect(afterStop.stderr).toContain("Error:");

    expect(readFileSync(path.join(repo, "README.md"), "utf8")).toBe(readmeBefore);
  });

  it("supports request files, fixture source, JSON list output and empty lists", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-cli-state-");
    const requestFile = path.join(tempDir("smith-cli-request-"), "request.txt");
    writeFileSync(requestFile, "Read the README and explain it.\n");
    const script = scriptFile([{ message: "The README describes a fixture repo." }]);

    const started = await invoke([
      "run",
      "--repo",
      repo,
      "--request-file",
      requestFile,
      "--source",
      "fixture",
      "--script",
      script,
      "--state-dir",
      stateDir,
      "--json",
    ]);
    expect(started.code).toBe(0);
    const session = JSON.parse(started.stdout) as {
      id: string;
      source: string;
      status: string;
      messages: Array<{ text: string }>;
    };
    expect(session.source).toBe("fixture");
    expect(session.status).toBe("done");
    expect(session.messages[0].text).toBe("Read the README and explain it.\n");

    const listedJson = await invoke(["list", "--state-dir", stateDir, "--json"]);
    expect(listedJson.code).toBe(0);
    expect(JSON.parse(listedJson.stdout)).toHaveLength(1);

    const emptyDir = tempDir("smith-cli-empty-");
    const emptyText = await invoke(["list", "--state-dir", emptyDir]);
    expect(emptyText.code).toBe(0);
    expect(emptyText.stdout).toBe("No sessions.\n");
    const emptyJson = await invoke(["list", "--state-dir", emptyDir, "--json"]);
    expect(emptyJson.code).toBe(0);
    expect(JSON.parse(emptyJson.stdout)).toEqual([]);
  });

  it("reports usage and session errors clearly", async () => {
    const repo = fixtureRepo();
    const stateDir = tempDir("smith-cli-state-");
    const script = scriptFile([{ message: "ok" }]);

    const missing = await invoke([
      "run",
      "--repo",
      repo,
      "--script",
      script,
      "--state-dir",
      stateDir,
    ]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("Specify exactly one of --request or --request-file");
    expect(missing.stderr).toContain('Run "smith --help" for usage.');

    const insideRepo = await invoke([
      "run",
      "--repo",
      repo,
      "--request",
      "x",
      "--script",
      script,
      "--state-dir",
      path.join(repo, "..state"),
    ]);
    expect(insideRepo.code).toBe(1);
    expect(insideRepo.stderr).toContain("State directory must be outside the repository");
    expect(existsSync(path.join(repo, "..state"))).toBe(false);

    const both = await invoke([
      "run",
      "--repo",
      repo,
      "--request",
      "x",
      "--request-file",
      "file.txt",
      "--script",
      script,
      "--state-dir",
      stateDir,
    ]);
    expect(both.code).toBe(1);
    expect(both.stderr).toContain("Specify exactly one of --request or --request-file");

    const badScript = path.join(tempDir("smith-cli-script-"), "bad.json");
    writeFileSync(badScript, "{not json");
    const invalidScript = await invoke([
      "run",
      "--repo",
      repo,
      "--request",
      "x",
      "--script",
      badScript,
      "--state-dir",
      stateDir,
    ]);
    expect(invalidScript.code).toBe(1);
    expect(invalidScript.stderr).toContain("Script file is not valid JSON");

    const malformedEnvelope = await invoke([
      "run",
      "--repo",
      repo,
      "--request",
      "x",
      "--script",
      scriptFile([{ message: "ok", extra: "not allowed" }]),
      "--state-dir",
      stateDir,
    ]);
    expect(malformedEnvelope.code).toBe(1);
    expect(malformedEnvelope.stderr).toContain("Error: Agent returned an invalid turn envelope");

    const missingSession = await invoke([
      "status",
      "ses_00000000-0000-4000-8000-000000000099",
      "--state-dir",
      stateDir,
    ]);
    expect(missingSession.code).toBe(1);
    expect(missingSession.stderr).toContain("Error: Session not found");
  });
});
