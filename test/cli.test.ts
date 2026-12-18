import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { runCli, VERSION } from "../src/index.js";

function capture(): {
  io: { stdout(text: string): void; stderr(text: string): void };
  stdout: string[];
  stderr: string[];
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
    },
    stdout,
    stderr,
  };
}

describe("CLI scaffold", () => {
  it("prints help for no arguments, -h and --help", async () => {
    for (const argv of [[], ["-h"], ["--help"]]) {
      const result = capture();
      expect(await runCli(argv, result.io)).toBe(0);
      expect(result.stdout.join("")).toContain("Usage:");
      expect(result.stdout.join("")).toContain("smith [options]");
      expect(result.stderr).toEqual([]);
    }
  });

  it("prints the version for -v and --version", async () => {
    for (const argv of [["-v"], ["--version"]]) {
      const result = capture();
      expect(await runCli(argv, result.io)).toBe(0);
      expect(result.stdout.join("")).toBe(`${VERSION}\n`);
      expect(result.stderr).toEqual([]);
    }
  });

  it("matches package.json version", () => {
    const packageJson = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version: string };
    expect(VERSION).toBe(packageJson.version);
  });

  it("rejects unknown commands and extra arguments", async () => {
    for (const argv of [["frobnicate"], ["--version", "extra"]]) {
      const result = capture();
      expect(await runCli(argv, result.io)).toBe(1);
      expect(result.stdout).toEqual([]);
      expect(result.stderr.join("")).toContain("Unknown command:");
      expect(result.stderr.join("")).toContain('Run "smith --help" for usage.');
    }
  });
});
