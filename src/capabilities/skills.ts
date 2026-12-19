import {
  type Dirent,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { CapabilityError } from "./errors.js";

/** Maximum number of skills loaded into one registry. */
export const MAX_SKILLS = 16;

/** Maximum length of a skill display name. */
export const MAX_SKILL_NAME_CHARS = 80;

/** Maximum length of a skill description. */
export const MAX_SKILL_DESCRIPTION_CHARS = 280;

/** Maximum length of a skill guidance body. */
export const MAX_SKILL_CONTENT_CHARS = 16_000;

/** Maximum size of a skill SKILL.md file in bytes. */
export const MAX_SKILL_FILE_BYTES = 32_000;

/** Schema for stable skill identifiers derived from directory names. */
export const SkillIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);

/** Catalog metadata for one discoverable skill. */
export interface SkillCatalogEntry {
  id: string;
  name: string;
  description: string;
}

/** A loaded skill's catalog metadata plus its bounded guidance body. */
export interface SkillDocument extends SkillCatalogEntry {
  content: string;
}

/** Options for loading host-trusted skill directories into a registry. */
export interface SkillRegistryOptions {
  includeBuiltin?: boolean;
  roots?: readonly string[];
}

const nonBlank = (value: string): boolean => value.trim().length > 0;

const SkillNameSchema = z
  .string()
  .min(1)
  .max(MAX_SKILL_NAME_CHARS)
  .refine(nonBlank, { message: "Skill name must not be blank" });

const SkillDescriptionSchema = z
  .string()
  .min(1)
  .max(MAX_SKILL_DESCRIPTION_CHARS)
  .refine(nonBlank, { message: "Skill description must not be blank" });

function parseScalar(raw: string): string {
  const value = raw.trim();
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1);
    }
  }
  return value;
}

function parseSkillFile(filePath: string, id: string): SkillDocument {
  let stats: ReturnType<typeof lstatSync>;
  try {
    stats = lstatSync(filePath);
  } catch {
    throw new CapabilityError("INVALID_SKILL", `Skill ${id} has no readable SKILL.md`);
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new CapabilityError("INVALID_SKILL", `Skill ${id} SKILL.md must be a regular file`);
  }
  if (stats.size > MAX_SKILL_FILE_BYTES) {
    throw new CapabilityError("INVALID_SKILL", `Skill ${id} SKILL.md exceeds the size limit`);
  }
  let text: string;
  try {
    text = readFileSync(filePath, "utf8").replace(/\r\n/g, "\n");
  } catch {
    throw new CapabilityError("INVALID_SKILL", `Skill ${id} SKILL.md could not be read`);
  }
  if (text.includes("\0")) {
    throw new CapabilityError("INVALID_SKILL", `Skill ${id} SKILL.md contains binary data`);
  }
  const lines = text.split("\n");
  if (lines[0] !== "---") {
    throw new CapabilityError("INVALID_SKILL", `Skill ${id} SKILL.md must start with frontmatter`);
  }
  const closing = lines.indexOf("---", 1);
  if (closing === -1) {
    throw new CapabilityError("INVALID_SKILL", `Skill ${id} SKILL.md frontmatter is not closed`);
  }
  const fields = new Map<string, string>();
  for (const line of lines.slice(1, closing)) {
    if (line.trim() === "") continue;
    const colon = line.indexOf(":");
    if (colon <= 0) {
      throw new CapabilityError("INVALID_SKILL", `Skill ${id} has malformed frontmatter`);
    }
    const key = line.slice(0, colon).trim();
    if (key !== "name" && key !== "description") {
      throw new CapabilityError(
        "INVALID_SKILL",
        `Skill ${id} has unknown frontmatter field ${key}`,
      );
    }
    if (fields.has(key)) {
      throw new CapabilityError("INVALID_SKILL", `Skill ${id} repeats frontmatter field ${key}`);
    }
    fields.set(key, parseScalar(line.slice(colon + 1)));
  }
  const nameResult = SkillNameSchema.safeParse(fields.get("name") ?? "");
  if (!nameResult.success) {
    throw new CapabilityError("INVALID_SKILL", `Skill ${id} requires a valid name`);
  }
  const descriptionResult = SkillDescriptionSchema.safeParse(fields.get("description") ?? "");
  if (!descriptionResult.success) {
    throw new CapabilityError("INVALID_SKILL", `Skill ${id} requires a valid description`);
  }
  const content = lines
    .slice(closing + 1)
    .join("\n")
    .trim();
  if (content === "" || content.length > MAX_SKILL_CONTENT_CHARS) {
    throw new CapabilityError("INVALID_SKILL", `Skill ${id} body must be non-empty and bounded`);
  }
  return {
    id,
    name: nameResult.data,
    description: descriptionResult.data,
    content,
  };
}

function loadSkillRoot(root: string, loaded: Map<string, SkillDocument>): void {
  if (typeof root !== "string" || root.trim() === "") {
    throw new CapabilityError("INVALID_SKILLS_DIR", "Skill root must be a non-empty path");
  }
  let rootReal: string;
  try {
    if (!statSync(root).isDirectory()) {
      throw new CapabilityError("INVALID_SKILLS_DIR", "Skill root is not a directory");
    }
    rootReal = realpathSync(root);
  } catch (error) {
    if (error instanceof CapabilityError) throw error;
    throw new CapabilityError("INVALID_SKILLS_DIR", "Skill root is not an existing directory");
  }
  let entries: Dirent[];
  try {
    entries = readdirSync(rootReal, { withFileTypes: true });
  } catch {
    throw new CapabilityError("INVALID_SKILLS_DIR", "Skill root is not readable");
  }
  const sorted = [...entries].sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of sorted) {
    if (entry.name.startsWith(".")) continue;
    if (!entry.isDirectory()) {
      throw new CapabilityError("INVALID_SKILL", "Skill roots may contain only skill directories");
    }
    const idResult = SkillIdSchema.safeParse(entry.name);
    if (!idResult.success) {
      throw new CapabilityError("INVALID_SKILL", `Invalid skill directory name: ${entry.name}`);
    }
    const id = idResult.data;
    if (loaded.has(id)) {
      throw new CapabilityError("DUPLICATE_SKILL", `Duplicate skill id: ${id}`);
    }
    const skillDir = path.join(rootReal, id);
    const dirStats = lstatSync(skillDir);
    if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) {
      throw new CapabilityError("INVALID_SKILL", `Skill ${id} must be a regular directory`);
    }
    loaded.set(id, parseSkillFile(path.join(skillDir, "SKILL.md"), id));
    if (loaded.size > MAX_SKILLS) {
      throw new CapabilityError(
        "INVALID_SKILLS_DIR",
        `Skill registry exceeds ${MAX_SKILLS} entries`,
      );
    }
  }
}

function looksLikeSkillsRoot(candidate: string): boolean {
  if (!existsSync(candidate)) return false;
  try {
    if (!statSync(candidate).isDirectory()) return false;
    return readdirSync(candidate, { withFileTypes: true }).some(
      (entry) => entry.isDirectory() && existsSync(path.join(candidate, entry.name, "SKILL.md")),
    );
  } catch {
    return false;
  }
}

function resolveBuiltinSkillsRoot(): string {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(directory, "../skills"),
    path.resolve(directory, "../../skills"),
    path.resolve(directory, "../../../skills"),
  ];
  for (const candidate of candidates) {
    if (looksLikeSkillsRoot(candidate)) return candidate;
  }
  throw new CapabilityError("INVALID_SKILLS_DIR", "Built-in skills directory not found");
}

/** Host-owned registry of markdown skills loaded from trusted directories. */
export class SkillRegistry {
  private readonly entries = new Map<string, SkillDocument>();

  constructor(options: SkillRegistryOptions = {}) {
    if (options.includeBuiltin !== false) {
      loadSkillRoot(resolveBuiltinSkillsRoot(), this.entries);
    }
    for (const root of options.roots ?? []) {
      loadSkillRoot(root, this.entries);
    }
  }

  /** Returns catalog metadata for all registered skills, sorted by id. */
  catalog(): SkillCatalogEntry[] {
    return [...this.entries.values()]
      .map(({ id, name, description }) => ({ id, name, description }))
      .sort((left, right) => left.id.localeCompare(right.id));
  }

  /** Reads one skill's bounded guidance body by id. */
  read(id: string): SkillDocument {
    if (!SkillIdSchema.safeParse(id).success) {
      throw new CapabilityError("SKILL_NOT_FOUND", "Skill not found");
    }
    const entry = this.entries.get(id);
    if (entry === undefined) {
      throw new CapabilityError("SKILL_NOT_FOUND", `Skill not found: ${id}`);
    }
    return { ...entry };
  }

  /** Reports whether a skill id is registered. */
  has(id: string): boolean {
    return SkillIdSchema.safeParse(id).success && this.entries.has(id);
  }
}

/** Creates a registry preloaded with Smith's built-in markdown skills. */
export function createBuiltinSkillRegistry(): SkillRegistry {
  return new SkillRegistry();
}
