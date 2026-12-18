import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const scriptPath = fileURLToPath(new URL("../scripts/check-docs.mjs", import.meta.url));
const tempDirs: string[] = [];

function fixture(files: Record<string, string>): string {
  const directory = mkdtempSync(path.join(tmpdir(), "smith-docs-"));
  tempDirs.push(directory);
  for (const [relative, contents] of Object.entries(files)) {
    const target = path.join(directory, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, contents);
  }
  return directory;
}

function runCheck(root: string, extraArgs: string[] = []) {
  return spawnSync(process.execPath, [scriptPath, "--root", root, ...extraArgs], {
    encoding: "utf8",
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const directory = tempDirs.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

describe("check-docs script", () => {
  it("accepts valid inline, angle-bracket, reference and anchor links", () => {
    const root = fixture({
      "README.md": "# Heading One\n\n## Repeated\n\n## Repeated\n",
      "file with space.md": "# Space\n",
      "docs/guide.md": [
        "# Guide",
        "",
        "[inline](../README.md)",
        "[space](<../file with space.md>)",
        "[anchor](../README.md#heading-one)",
        "[repeat](../README.md#repeated-1)",
        "[ref][target]",
        "[self](#guide)",
        "[external](https://example.com/missing)",
        "",
        "```md",
        "[ignored](missing.md)",
        "```",
        "",
        "[target]: ../README.md",
        "",
      ].join("\n"),
    });

    const result = runCheck(root);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Documentation links OK");
    expect(result.stderr).toBe("");
  });

  it("reports missing links, anchors, definitions and escaping targets", () => {
    const root = fixture({
      "README.md": "# One\n",
      "docs/bad.md": [
        "[missing](../nope.md)",
        "[bad anchor](../README.md#nope)",
        "[missing ref][unknown]",
        "[escape](../../outside.md)",
        "",
        "[gone]: ./missing.md",
        "",
      ].join("\n"),
    });

    const result = runCheck(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("missing link target: ../nope.md");
    expect(result.stderr).toContain("missing anchor target: ../README.md#nope");
    expect(result.stderr).toContain("missing reference definition: unknown");
    expect(result.stderr).toContain("link escapes repository: ../../outside.md");
    expect(result.stderr).toContain("missing reference link target: ./missing.md");
  });

  it("rejects unexpected arguments", () => {
    const result = runCheck(fixture({}), ["extra"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Usage: check-docs.mjs");
  });
});
