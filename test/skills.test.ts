import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CapabilityError,
  createBuiltinSkillRegistry,
  MAX_SKILLS,
  SkillRegistry,
} from "../src/index.js";

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(directory);
  return directory;
}

function writeSkill(
  root: string,
  id: string,
  contents = "---\nname: Sample\ndescription: Sample guidance.\n---\n\n# Sample\n\nGuidance.\n",
): string {
  const directory = path.join(root, id);
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "SKILL.md"), contents);
  return directory;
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

afterEach(() => {
  while (tempDirs.length > 0) {
    const directory = tempDirs.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

describe("SkillRegistry", () => {
  it("loads the built-in markdown skills with stable ids and descriptions", () => {
    const registry = createBuiltinSkillRegistry();
    const catalog = registry.catalog();
    expect(catalog.map((entry) => entry.id)).toEqual(["change", "investigate", "respond", "split"]);
    for (const entry of catalog) {
      expect(entry.name.length).toBeGreaterThan(0);
      expect(entry.description.length).toBeGreaterThan(0);
      expect(registry.has(entry.id)).toBe(true);
      const document = registry.read(entry.id);
      expect(document.id).toBe(entry.id);
      expect(document.name).toBe(entry.name);
      expect(document.description).toBe(entry.description);
      expect(document.content).toContain("# ");
      expect(document.content).not.toContain("---");
      expect(document.content.length).toBeLessThanOrEqual(16_000);
    }
    expect(registry.catalog()[0]).not.toBe(registry.catalog()[0]);
    expectCapabilityError(() => registry.read("missing"), "SKILL_NOT_FOUND");
    expectCapabilityError(() => registry.read("Not Valid"), "SKILL_NOT_FOUND");
    expect(registry.has("missing")).toBe(false);
  });

  it("loads custom host skill roots with quoted frontmatter and optional builtin exclusion", () => {
    const root = tempDir("smith-skills-");
    writeSkill(
      root,
      "custom-skill",
      '---\r\nname: "Custom Skill"\r\ndescription: "Quoted description: with colon"\r\n---\r\n\r\n# Custom\r\n\r\nUse the custom guidance.\r\n',
    );
    const customOnly = new SkillRegistry({ includeBuiltin: false, roots: [root] });
    expect(customOnly.catalog()).toEqual([
      {
        id: "custom-skill",
        name: "Custom Skill",
        description: "Quoted description: with colon",
      },
    ]);
    expect(customOnly.read("custom-skill").content).toBe("# Custom\n\nUse the custom guidance.");

    const withBuiltin = new SkillRegistry({ roots: [root] });
    expect(withBuiltin.catalog().map((entry) => entry.id)).toEqual([
      "change",
      "custom-skill",
      "investigate",
      "respond",
      "split",
    ]);
  });

  it("rejects duplicate ids, invalid directories, missing files and malformed skills", () => {
    const rootA = tempDir("smith-skills-a-");
    const rootB = tempDir("smith-skills-b-");
    writeSkill(rootA, "duplicate-skill");
    writeSkill(rootB, "duplicate-skill");
    expectCapabilityError(
      () => new SkillRegistry({ includeBuiltin: false, roots: [rootA, rootB] }),
      "DUPLICATE_SKILL",
    );

    const invalidIdRoot = tempDir("smith-skills-invalid-id-");
    mkdirSync(path.join(invalidIdRoot, "Bad_ID"));
    writeFileSync(
      path.join(invalidIdRoot, "Bad_ID", "SKILL.md"),
      "---\nname: Bad\ndescription: Bad.\n---\n\nBody\n",
    );
    expectCapabilityError(
      () => new SkillRegistry({ includeBuiltin: false, roots: [invalidIdRoot] }),
      "INVALID_SKILL",
    );

    const fileRoot = tempDir("smith-skills-file-");
    writeFileSync(path.join(fileRoot, "README.md"), "not a skill");
    expectCapabilityError(
      () => new SkillRegistry({ includeBuiltin: false, roots: [fileRoot] }),
      "INVALID_SKILL",
    );

    const missingFileRoot = tempDir("smith-skills-missing-");
    mkdirSync(path.join(missingFileRoot, "missing-skill"));
    expectCapabilityError(
      () => new SkillRegistry({ includeBuiltin: false, roots: [missingFileRoot] }),
      "INVALID_SKILL",
    );

    const malformedBodies = [
      "no frontmatter",
      "---\nname: x\ndescription: y\n",
      "---\nname: x\nunknown: y\ndescription: z\n---\n\nBody\n",
      "---\nname: x\nname: y\ndescription: z\n---\n\nBody\n",
      "---\nname: x\nname2: y\n---\n\nBody\n",
      "---\nname: x\ndescription: z\n---\n\n   \n",
      `---\nname: x\ndescription: z\n---\n\n${"a".repeat(16_001)}\n`,
    ];
    for (const [index, contents] of malformedBodies.entries()) {
      const root = tempDir(`smith-skills-malformed-${index}-`);
      writeSkill(root, "bad-skill", contents);
      expectCapabilityError(
        () => new SkillRegistry({ includeBuiltin: false, roots: [root] }),
        "INVALID_SKILL",
      );
    }

    const oversizedRoot = tempDir("smith-skills-oversized-");
    const skillDir = writeSkill(oversizedRoot, "large-skill");
    writeFileSync(
      path.join(skillDir, "SKILL.md"),
      `---\nname: large\ndescription: Large.\n---\n\n${"x".repeat(40_000)}`,
    );
    expectCapabilityError(
      () => new SkillRegistry({ includeBuiltin: false, roots: [oversizedRoot] }),
      "INVALID_SKILL",
    );

    const symlinkRoot = tempDir("smith-skills-symlink-");
    const target = path.join(tempDir("smith-skills-target-"), "SKILL.md");
    writeFileSync(target, "---\nname: linked\ndescription: Linked.\n---\n\nBody\n");
    const linkedDir = path.join(symlinkRoot, "linked-skill");
    mkdirSync(linkedDir);
    symlinkSync(target, path.join(linkedDir, "SKILL.md"));
    expectCapabilityError(
      () => new SkillRegistry({ includeBuiltin: false, roots: [symlinkRoot] }),
      "INVALID_SKILL",
    );
  });

  it("rejects invalid roots and registries over the skill limit", () => {
    const missingRoot = path.join(tempDir("smith-skills-root-"), "missing");
    expectCapabilityError(
      () => new SkillRegistry({ includeBuiltin: false, roots: [missingRoot] }),
      "INVALID_SKILLS_DIR",
    );
    const fileRoot = path.join(tempDir("smith-skills-root-"), "file");
    writeFileSync(fileRoot, "not a dir");
    expectCapabilityError(
      () => new SkillRegistry({ includeBuiltin: false, roots: [fileRoot] }),
      "INVALID_SKILLS_DIR",
    );
    expectCapabilityError(
      () => new SkillRegistry({ includeBuiltin: false, roots: [""] }),
      "INVALID_SKILLS_DIR",
    );

    const crowdedRoot = tempDir("smith-skills-crowded-");
    for (let index = 0; index <= MAX_SKILLS; index += 1) {
      writeSkill(
        crowdedRoot,
        `skill-${String(index).padStart(2, "0")}`,
        `---\nname: skill-${index}\ndescription: Skill ${index}.\n---\n\nBody ${index}\n`,
      );
    }
    expectCapabilityError(
      () => new SkillRegistry({ includeBuiltin: false, roots: [crowdedRoot] }),
      "INVALID_SKILLS_DIR",
    );
    expect(readFileSync(path.join(crowdedRoot, "skill-00", "SKILL.md"), "utf8")).toContain(
      "Body 0",
    );
  });
});
