import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ignoredDirectories = new Set([".git", "node_modules", "dist", "coverage"]);
const markdownExtensions = new Set([".md", ".mdx"]);

function resolveRoot(argv) {
  if (argv.length === 0) return defaultRoot;
  if (argv.length === 2 && argv[0] === "--root" && argv[1] !== "") {
    return path.resolve(argv[1]);
  }
  throw new Error("Usage: check-docs.mjs [--root <directory>]");
}

function walk(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (ignoredDirectories.has(entry.name)) continue;
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...walk(fullPath));
    } else if (entry.isFile() && markdownExtensions.has(path.extname(entry.name))) {
      files.push(fullPath);
    }
  }
  return files;
}

function stripCodeFences(text) {
  const lines = text.split("\n");
  let inFence = false;
  let fence = "";
  return lines
    .map((line) => {
      const match = line.match(/^\s*(`{3,}|~{3,})/);
      if (match) {
        const marker = match[1];
        if (!inFence) {
          inFence = true;
          fence = marker;
        } else if (marker.startsWith(fence[0].repeat(fence.length))) {
          inFence = false;
          fence = "";
        }
        return "";
      }
      return inFence ? "" : line;
    })
    .join("\n");
}

function isExternalTarget(target) {
  return target.startsWith("//") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target);
}

function headingSlug(text) {
  return text
    .trim()
    .toLowerCase()
    .replace(/<[^>]*>/g, "")
    .replace(/[`*_~]/g, "")
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s+/g, "-");
}

function anchorSet(text) {
  const counts = new Map();
  const anchors = new Set();
  const pattern = /^(?: {0,3})#{1,6}\s+(.*?)\s*#*\s*$/gm;
  for (const match of text.matchAll(pattern)) {
    const base = headingSlug(match[1]);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    anchors.add(seen === 0 ? base : `${base}-${seen}`);
  }
  return anchors;
}

function decodePath(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

const failures = [];

try {
  const root = resolveRoot(process.argv.slice(2));
  const files = walk(root);
  const markdownCache = new Map();

  function readStripped(file) {
    if (!markdownCache.has(file)) {
      const stripped = stripCodeFences(readFileSync(file, "utf8"));
      markdownCache.set(file, { stripped, anchors: anchorSet(stripped) });
    }
    return markdownCache.get(file);
  }

  function checkTarget(sourceFile, rawTarget, kind) {
    const trimmed = rawTarget.trim();
    if (trimmed === "") return;
    if (isExternalTarget(trimmed)) return;
    const hashIndex = trimmed.indexOf("#");
    const pathAndQuery = hashIndex === -1 ? trimmed : trimmed.slice(0, hashIndex);
    const fragment = hashIndex === -1 ? "" : trimmed.slice(hashIndex + 1);
    const pathPart = pathAndQuery.split("?", 1)[0];
    const relativeSource = path.relative(root, sourceFile);

    let targetFile = sourceFile;
    if (pathPart !== "") {
      const decoded = decodePath(pathPart);
      if (decoded === null) {
        failures.push(`${relativeSource}: invalid ${kind} target: ${rawTarget}`);
        return;
      }
      targetFile = path.resolve(path.dirname(sourceFile), decoded);
      const relative = path.relative(root, targetFile);
      if (relative.startsWith("..") || path.isAbsolute(relative)) {
        failures.push(`${relativeSource}: ${kind} escapes repository: ${rawTarget}`);
        return;
      }
      try {
        statSync(targetFile);
      } catch {
        failures.push(`${relativeSource}: missing ${kind} target: ${rawTarget}`);
        return;
      }
      if (statSync(targetFile).isDirectory()) {
        if (fragment !== "") {
          failures.push(`${relativeSource}: anchor on directory target: ${rawTarget}`);
        }
        return;
      }
    }

    if (fragment !== "") {
      if (!markdownExtensions.has(path.extname(targetFile))) return;
      const decodedFragment = decodePath(fragment);
      if (decodedFragment === null) {
        failures.push(`${relativeSource}: invalid anchor target: ${rawTarget}`);
        return;
      }
      const anchors = readStripped(targetFile).anchors;
      if (!anchors.has(decodedFragment.toLowerCase())) {
        failures.push(`${relativeSource}: missing anchor target: ${rawTarget}`);
      }
    }
  }

  for (const file of files) {
    const relativeFile = path.relative(root, file);
    const { stripped } = readStripped(file);
    const definitions = new Map();
    const definitionPattern =
      /^[ \t]{0,3}\[([^\]]+)\]:[ \t]*(?:<([^>]*)>|(\S+))(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^)]*\)))?[ \t]*$/gm;
    for (const match of stripped.matchAll(definitionPattern)) {
      const label = match[1].trim().replace(/\s+/g, " ").toLowerCase();
      definitions.set(label, match[2] ?? match[3] ?? "");
      checkTarget(file, match[2] ?? match[3] ?? "", "reference link");
    }

    const inlinePattern =
      /!?\[[^\]]*\]\((?:<([^>]*)>|([^)\s]+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\)/g;
    for (const match of stripped.matchAll(inlinePattern)) {
      checkTarget(file, match[1] ?? match[2] ?? "", "link");
    }

    const referenceUsePattern = /!?\[([^\]]+)\]\[([^\]]*)\]/g;
    for (const match of stripped.matchAll(referenceUsePattern)) {
      const label = (match[2] || match[1]).trim().replace(/\s+/g, " ").toLowerCase();
      if (!definitions.has(label)) {
        failures.push(`${relativeFile}: missing reference definition: ${label}`);
      }
    }
  }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}

if (failures.length > 0) {
  for (const failure of failures) process.stderr.write(`${failure}\n`);
  process.exitCode = 1;
} else if (process.exitCode !== 1) {
  process.stdout.write("Documentation links OK\n");
}
