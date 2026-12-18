import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ignoredDirectories = new Set([".git", "node_modules", "dist", "coverage"]);
const markdownExtensions = new Set([".md", ".mdx"]);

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
  return (
    target.startsWith("#") || target.startsWith("//") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)
  );
}

const failures = [];

for (const file of walk(root)) {
  const relativeFile = path.relative(root, file);
  const text = stripCodeFences(readFileSync(file, "utf8"));
  const linkPattern = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g;
  for (const match of text.matchAll(linkPattern)) {
    const rawTarget = match[1].replace(/^<|>$/g, "");
    if (isExternalTarget(rawTarget)) continue;
    const target = rawTarget.split(/[?#]/, 1)[0];
    if (target === "") continue;
    const decoded = decodeURIComponent(target);
    const resolved = path.resolve(path.dirname(file), decoded);
    const relative = path.relative(root, resolved);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      failures.push(`${relativeFile}: link escapes repository: ${rawTarget}`);
      continue;
    }
    try {
      statSync(resolved);
    } catch {
      failures.push(`${relativeFile}: missing link target: ${rawTarget}`);
    }
  }
}

if (failures.length > 0) {
  for (const failure of failures) process.stderr.write(`${failure}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("Documentation links OK\n");
}
