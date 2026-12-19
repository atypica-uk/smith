import {
  closeSync,
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { z } from "zod";
import { CapabilityError } from "./errors.js";
import { defineTool, ToolRegistry, type ToolExecutionContext, type ToolProvider } from "./tools.js";

/** Default number of lines returned by the repo `read` tool. */
export const DEFAULT_READ_LINES = 200;

/** Maximum number of lines accepted by the repo `read` tool. */
export const MAX_READ_LINES = 1_000;

/** Maximum bytes read from one file by the repo `read` tool. */
export const MAX_READ_FILE_BYTES = 512_000;

/** Maximum content length accepted by the repo `write` tool. */
export const MAX_WRITE_CONTENT_CHARS = 256_000;

/** Maximum old/new text length accepted by the repo `edit` tool. */
export const MAX_EDIT_TEXT_CHARS = 64_000;

/** Maximum files visited by one repo `glob` traversal. */
export const MAX_GLOB_ENTRIES = 20_000;

/** Maximum files scanned by one repo `grep` call. */
export const MAX_GREP_FILES = 2_000;

/** Maximum file bytes read by one repo `grep` call. */
export const MAX_GREP_FILE_BYTES = 512_000;

const DEFAULT_GLOB_LIMIT = 200;
const MAX_GLOB_LIMIT = 1_000;
const DEFAULT_GREP_MATCHES = 100;
const MAX_GREP_MATCHES = 500;

const WorkspacePathSchema = z
  .string()
  .min(1)
  .max(1_024)
  .refine((value) => value.trim().length > 0, { message: "Path must not be blank" });

const ReadInputSchema = z
  .strictObject({
    path: WorkspacePathSchema,
    offset: z.number().int().min(1).optional(),
    limit: z.number().int().min(1).max(MAX_READ_LINES).optional(),
  })
  .strict();

const GlobInputSchema = z
  .strictObject({
    pattern: z
      .string()
      .min(1)
      .max(256)
      .refine((value) => value.trim().length > 0, { message: "Pattern must not be blank" }),
    limit: z.number().int().min(1).max(MAX_GLOB_LIMIT).optional(),
  })
  .strict();

const GrepInputSchema = z
  .strictObject({
    pattern: z
      .string()
      .min(1)
      .max(256)
      .refine((value) => value.trim().length > 0, { message: "Pattern must not be blank" }),
    path: WorkspacePathSchema.optional(),
    maxMatches: z.number().int().min(1).max(MAX_GREP_MATCHES).optional(),
  })
  .strict();

const EditInputSchema = z
  .strictObject({
    path: WorkspacePathSchema,
    oldText: z
      .string()
      .min(1)
      .max(MAX_EDIT_TEXT_CHARS)
      .refine((value) => value.length > 0, { message: "Old text must not be empty" }),
    newText: z.string().max(MAX_EDIT_TEXT_CHARS),
    replaceAll: z.boolean().optional(),
  })
  .strict();

const WriteInputSchema = z
  .strictObject({
    path: WorkspacePathSchema,
    content: z.string().max(MAX_WRITE_CONTENT_CHARS),
  })
  .strict();

function isInsideDirectory(parentReal: string, targetReal: string): boolean {
  const relative = path.relative(parentReal, targetReal);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function isInsideAllowed(input: string): boolean {
  if (input.includes("\0")) return false;
  if (path.isAbsolute(input) || /^[A-Za-z]:/.test(input)) return false;
  return !input.split(/[\\/]/).includes("..");
}

function workspaceRootFor(context: ToolExecutionContext): string {
  if (typeof context.workspaceRoot !== "string" || context.workspaceRoot.trim() === "") {
    throw new CapabilityError("INVALID_CAPABILITY_CONTEXT", "Workspace root is not configured");
  }
  try {
    if (!statSync(context.workspaceRoot).isDirectory()) {
      throw new CapabilityError("INVALID_CAPABILITY_CONTEXT", "Workspace root is not a directory");
    }
    return realpathSync(context.workspaceRoot);
  } catch (error) {
    if (error instanceof CapabilityError) throw error;
    throw new CapabilityError("INVALID_CAPABILITY_CONTEXT", "Workspace root is not accessible");
  }
}

function resolveConfinedPath(
  root: string,
  inputPath: string,
  options: { allowRoot?: boolean } = {},
): { absolute: string; relative: string } {
  if (!isInsideAllowed(inputPath)) {
    throw new CapabilityError("PATH_DENIED", "Path must be relative and stay inside the workspace");
  }
  if (inputPath.split(/[\\/]/).some((part) => part.toLowerCase() === ".git")) {
    throw new CapabilityError("PATH_DENIED", "Repository metadata is not accessible");
  }
  const candidate = path.resolve(root, inputPath);
  if (!isInsideDirectory(root, candidate)) {
    throw new CapabilityError("PATH_DENIED", "Path escapes the workspace");
  }
  if (candidate === root && !options.allowRoot) {
    throw new CapabilityError("PATH_DENIED", "Path must identify an entry inside the workspace");
  }
  let cursor = candidate;
  const tail: string[] = [];
  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(path.basename(cursor));
    cursor = parent;
  }
  let existingReal: string;
  try {
    existingReal = realpathSync(cursor);
  } catch {
    throw new CapabilityError("PATH_DENIED", "Path cannot be resolved inside the workspace");
  }
  if (!isInsideDirectory(root, existingReal)) {
    throw new CapabilityError("PATH_DENIED", "Path escapes the workspace");
  }
  const realCandidate = path.join(existingReal, ...tail);
  if (!isInsideDirectory(root, realCandidate)) {
    throw new CapabilityError("PATH_DENIED", "Path escapes the workspace");
  }
  try {
    const stats = lstatSync(candidate);
    if (stats.isSymbolicLink()) {
      throw new CapabilityError("PATH_DENIED", "Symbolic links are not allowed");
    }
  } catch (error) {
    if (error instanceof CapabilityError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      throw new CapabilityError("PATH_DENIED", "Path cannot be inspected");
    }
  }
  const relative = path.relative(root, candidate).split(path.sep).join("/");
  return { absolute: candidate, relative };
}

function displayRelative(root: string, absolute: string): string {
  return path.relative(root, absolute).split(path.sep).join("/");
}

function decodeTextPrefix(buffer: Buffer, truncated: boolean): string {
  if (!truncated) return buffer.toString("utf8");
  let end = buffer.length;
  while (end > 0) {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, end));
    } catch {
      end -= 1;
    }
  }
  return "";
}

function readTextBounded(absolute: string, maxBytes: number): { text: string; truncated: boolean } {
  const stats = lstatSync(absolute);
  if (!stats.isFile()) {
    throw new CapabilityError("TOOL_EXECUTION_FAILED", "Path is not a regular file");
  }
  const length = Math.min(stats.size, maxBytes);
  const buffer = Buffer.alloc(length);
  let fd: number | undefined;
  try {
    fd = openSync(absolute, "r");
    let bytesRead = 0;
    while (bytesRead < length) {
      const chunk = readSync(fd, buffer, bytesRead, length - bytesRead, bytesRead);
      if (chunk === 0) break;
      bytesRead += chunk;
    }
    closeSync(fd);
    fd = undefined;
    const truncated = stats.size > maxBytes;
    const text = decodeTextPrefix(buffer.subarray(0, bytesRead), truncated);
    if (text.includes("\0")) {
      throw new CapabilityError("TOOL_EXECUTION_FAILED", "File appears to be binary");
    }
    return { text, truncated };
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        fd = undefined;
      }
    }
    if (error instanceof CapabilityError) throw error;
    throw new CapabilityError("TOOL_EXECUTION_FAILED", "File could not be read");
  }
}

function globToRegExp(pattern: string): RegExp {
  let output = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        index += 1;
        if (pattern[index + 1] === "/") {
          index += 1;
          output += "(?:.*/)?";
        } else {
          output += ".*";
        }
      } else {
        output += "[^/]*";
      }
    } else if (char === "?") {
      output += "[^/]";
    } else {
      output += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`${output}$`);
}

function walkWorkspaceFiles(
  root: string,
  options: {
    maxEntries: number;
    limitMatches?: number;
    onFile: (file: { absolute: string; relative: string }) => boolean;
  },
): { truncated: boolean } {
  let visited = 0;
  let truncated = false;
  const stack: Array<{ absolute: string; relative: string }> = [{ absolute: root, relative: "" }];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) break;
    let entries: Dirent[];
    try {
      entries = readdirSync(current.absolute, { withFileTypes: true });
    } catch {
      continue;
    }
    const sorted = [...entries].sort((left, right) => right.name.localeCompare(left.name));
    for (const entry of sorted) {
      if (entry.name === ".git") continue;
      visited += 1;
      if (visited > options.maxEntries) {
        truncated = true;
        break;
      }
      const absolute = path.join(current.absolute, entry.name);
      const relative = current.relative === "" ? entry.name : `${current.relative}/${entry.name}`;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push({ absolute, relative });
        continue;
      }
      if (!entry.isFile()) continue;
      if (!options.onFile({ absolute, relative })) {
        truncated = true;
        return { truncated };
      }
    }
    if (truncated) break;
  }
  return { truncated };
}

/**
 * Creates the built-in read-only/write repo tool provider operating on a
 * host-owned workspace root supplied in execution context.
 */
export function createRepoToolProvider(): ToolProvider {
  return {
    id: "repo",
    tools: [
      defineTool({
        name: "read",
        description:
          "Read a bounded range of numbered lines from a UTF-8 file inside the workspace.",
        scope: "read",
        inputSchema: ReadInputSchema,
        execute(input, context) {
          const args = input as z.infer<typeof ReadInputSchema>;
          const root = workspaceRootFor(context);
          const target = resolveConfinedPath(root, args.path);
          const { text, truncated: fileTruncated } = readTextBounded(
            target.absolute,
            MAX_READ_FILE_BYTES,
          );
          const lines = text === "" ? [] : text.split("\n").map((line) => line.replace(/\r$/, ""));
          if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
          const offset = args.offset ?? 1;
          const limit = args.limit ?? DEFAULT_READ_LINES;
          const selected = lines.slice(offset - 1, offset - 1 + limit);
          const content = selected.map((line, index) => `${offset + index}: ${line}`).join("\n");
          const truncated = fileTruncated || offset - 1 + limit < lines.length;
          return truncated ? { content, truncated: true } : { content };
        },
      }),
      defineTool({
        name: "glob",
        description: "List files matching a workspace-relative glob pattern, sorted by path.",
        scope: "read",
        inputSchema: GlobInputSchema,
        execute(input, context) {
          const args = input as z.infer<typeof GlobInputSchema>;
          const root = workspaceRootFor(context);
          const rawPattern = args.pattern.replace(/\\/g, "/");
          if (
            rawPattern.includes("\0") ||
            rawPattern.startsWith("/") ||
            rawPattern.split("/").includes("..")
          ) {
            throw new CapabilityError("PATH_DENIED", "Glob pattern must stay inside the workspace");
          }
          const matcher = globToRegExp(rawPattern);
          const limit = args.limit ?? DEFAULT_GLOB_LIMIT;
          const matches: string[] = [];
          const walk = walkWorkspaceFiles(root, {
            maxEntries: MAX_GLOB_ENTRIES,
            onFile({ relative }) {
              if (matcher.test(relative)) matches.push(relative);
              return true;
            },
          });
          matches.sort((left, right) => left.localeCompare(right));
          const truncated = walk.truncated || matches.length > limit;
          const content = matches.slice(0, limit).join("\n");
          return truncated ? { content, truncated: true } : { content };
        },
      }),
      defineTool({
        name: "grep",
        description:
          "Search workspace files with a regular expression and return bounded path:line matches.",
        scope: "read",
        inputSchema: GrepInputSchema,
        execute(input, context) {
          const args = input as z.infer<typeof GrepInputSchema>;
          const root = workspaceRootFor(context);
          let matcher: RegExp;
          try {
            matcher = new RegExp(args.pattern);
          } catch {
            throw new CapabilityError("INVALID_TOOL_INPUT", "Invalid grep regular expression");
          }
          const target = resolveConfinedPath(root, args.path ?? ".", { allowRoot: true });
          const maxMatches = args.maxMatches ?? DEFAULT_GREP_MATCHES;
          const files: Array<{ absolute: string; relative: string }> = [];
          const targetStats = lstatSync(target.absolute);
          let traversalTruncated = false;
          if (targetStats.isFile()) {
            files.push(target);
          } else if (targetStats.isDirectory()) {
            let tooManyFiles = false;
            const walk = walkWorkspaceFiles(target.absolute, {
              maxEntries: MAX_GLOB_ENTRIES,
              onFile(file) {
                if (files.length >= MAX_GREP_FILES) {
                  tooManyFiles = true;
                  return false;
                }
                files.push({
                  absolute: file.absolute,
                  relative: displayRelative(root, file.absolute),
                });
                return true;
              },
            });
            if (tooManyFiles || walk.truncated) {
              traversalTruncated = true;
            }
          } else {
            throw new CapabilityError(
              "TOOL_EXECUTION_FAILED",
              "Grep path is not a file or directory",
            );
          }
          const matches: string[] = [];
          let matchLimitReached = false;
          for (const file of files) {
            let stats: ReturnType<typeof lstatSync>;
            try {
              stats = lstatSync(file.absolute);
            } catch {
              continue;
            }
            if (!stats.isFile()) continue;
            if (stats.size > MAX_GREP_FILE_BYTES) continue;
            let text: string;
            try {
              text = readFileSync(file.absolute, "utf8");
            } catch {
              continue;
            }
            if (text.includes("\0")) continue;
            const lines = text.split("\n");
            for (let index = 0; index < lines.length; index += 1) {
              const line = lines[index].replace(/\r$/, "");
              if (!matcher.test(line)) continue;
              if (matches.length >= maxMatches) {
                matchLimitReached = true;
                break;
              }
              matches.push(`${file.relative}:${index + 1}: ${line}`);
            }
            if (matchLimitReached) break;
          }
          const truncated = traversalTruncated || matchLimitReached;
          return truncated
            ? { content: matches.join("\n"), truncated: true }
            : { content: matches.join("\n") };
        },
      }),
      defineTool({
        name: "edit",
        description:
          "Replace exact text in an existing workspace file; rejects ambiguous matches unless replaceAll is true.",
        scope: "write",
        inputSchema: EditInputSchema,
        execute(input, context) {
          const args = input as z.infer<typeof EditInputSchema>;
          const root = workspaceRootFor(context);
          const target = resolveConfinedPath(root, args.path);
          let stats: ReturnType<typeof lstatSync>;
          try {
            stats = lstatSync(target.absolute);
          } catch {
            throw new CapabilityError("TOOL_EXECUTION_FAILED", "File not found");
          }
          if (!stats.isFile()) {
            throw new CapabilityError("TOOL_EXECUTION_FAILED", "Path is not a regular file");
          }
          if (stats.size > MAX_READ_FILE_BYTES) {
            throw new CapabilityError(
              "TOOL_EXECUTION_FAILED",
              "File exceeds the maximum edit size",
            );
          }
          let text: string;
          try {
            text = readFileSync(target.absolute, "utf8");
          } catch {
            throw new CapabilityError("TOOL_EXECUTION_FAILED", "File could not be read");
          }
          const occurrences = text.split(args.oldText).length - 1;
          if (occurrences === 0) {
            throw new CapabilityError(
              "TOOL_EXECUTION_FAILED",
              "Old text was not found in the file",
            );
          }
          if (occurrences > 1 && !args.replaceAll) {
            throw new CapabilityError(
              "TOOL_EXECUTION_FAILED",
              "Old text matches multiple locations; provide more context or set replaceAll",
            );
          }
          const updated = args.replaceAll
            ? text.split(args.oldText).join(args.newText)
            : text.replace(args.oldText, () => args.newText);
          if (updated.length > MAX_WRITE_CONTENT_CHARS) {
            throw new CapabilityError(
              "TOOL_OUTPUT_TOO_LARGE",
              "Edited file exceeds the maximum size",
            );
          }
          writeFileSync(target.absolute, updated, "utf8");
          return { content: `Edited ${target.relative}` };
        },
      }),
      defineTool({
        name: "write",
        description:
          "Write UTF-8 content to a workspace-relative file path, creating parent folders.",
        scope: "write",
        inputSchema: WriteInputSchema,
        execute(input, context) {
          const args = input as z.infer<typeof WriteInputSchema>;
          const root = workspaceRootFor(context);
          const target = resolveConfinedPath(root, args.path);
          if (existsSync(target.absolute)) {
            const stats = lstatSync(target.absolute);
            if (!stats.isFile()) {
              throw new CapabilityError("TOOL_EXECUTION_FAILED", "Path is not a regular file");
            }
          }
          mkdirSync(path.dirname(target.absolute), { recursive: true });
          writeFileSync(target.absolute, args.content, "utf8");
          return { content: `Wrote ${target.relative}` };
        },
      }),
    ],
  };
}

/** Creates a tool registry containing Smith's built-in repository tools. */
export function createBuiltinToolRegistry(): ToolRegistry {
  return new ToolRegistry([createRepoToolProvider()]);
}
