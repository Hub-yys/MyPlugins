/**
 * Reading skills off disk and reducing each one to a comparable fingerprint.
 *
 * A skill is a directory holding a `SKILL.md`. Its fingerprint covers the whole
 * directory (paths + bytes), so a change to a reference document or a script is
 * as visible as an edit to the skill body itself.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

/** Entries that are never part of a skill's identity. */
const IGNORED_DIRECTORIES = new Set([
  "__pycache__",
  "node_modules",
  ".git",
  ".venv",
  "venv",
  ".idea",
  ".vscode",
]);

const IGNORED_FILES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

/** Guard against a runaway tree turning a status call into a full disk read. */
const MAX_FILES_PER_SKILL = 2_000;

/**
 * Parse the YAML front matter of a SKILL.md.
 *
 * Only the flat `key: value` subset that skill front matter actually uses is
 * read; anything else is left to the caller. A file without front matter still
 * counts as a skill, because the directory name is authoritative.
 */
export function parseFrontMatter(text) {
  const meta = {};
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return meta;
  for (const rawLine of match[1].split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const separator = line.indexOf(":");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    meta[key] = value;
  }
  return meta;
}

/** Every file under `dir`, as POSIX-style paths relative to it. */
export function listFiles(dir) {
  const files = [];
  const walk = (current) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= MAX_FILES_PER_SKILL) return;
      const absolute = join(current, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRECTORIES.has(entry.name)) continue;
        walk(absolute);
      } else if (entry.isFile()) {
        if (IGNORED_FILES.has(entry.name)) continue;
        files.push(relative(dir, absolute).split(sep).join("/"));
      }
    }
  };
  walk(dir);
  return files.sort();
}

/**
 * Fingerprint one skill directory: a content hash over every file plus the
 * metadata a human needs to decide whether to sync it.
 */
export function readSkill(dir, name) {
  const skillFile = join(dir, "SKILL.md");
  let text = "";
  try {
    text = readFileSync(skillFile, "utf8");
  } catch {
    return null;
  }
  const meta = parseFrontMatter(text);
  const files = listFiles(dir);
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(file);
    hash.update("\0");
    try {
      hash.update(readFileSync(join(dir, ...file.split("/"))));
    } catch {
      hash.update("<unreadable>");
    }
    hash.update("\0");
  }
  return {
    name,
    path: dir,
    files,
    fileCount: files.length,
    hash: hash.digest("hex").slice(0, 16),
    title: meta.name ?? "",
    description: meta.description ?? "",
    whenToUse: meta.whenToUse ?? "",
    // A declaration that disagrees with the directory name is the single most
    // common reason DSH declines to load a skill, so surface it once here.
    nameMismatch: meta.name !== undefined && meta.name !== "" && meta.name !== name,
  };
}

/**
 * Every skill directly under `root` (one directory level, the layout DSH reads).
 *
 * @returns {Map<string, ReturnType<typeof readSkill>>}
 */
export function scanRoot(root) {
  const skills = new Map();
  if (!root || !existsSync(root)) return skills;
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return skills;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (IGNORED_DIRECTORIES.has(entry.name)) continue;
    const dir = join(root, entry.name);
    if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    const skill = readSkill(dir, entry.name);
    if (skill !== null) skills.set(entry.name, skill);
  }
  return skills;
}

/**
 * Merge the configured local roots into one name → skill map.
 *
 * Earlier roots win, mirroring how DSH resolves a duplicate skill name by the
 * nearest layer.
 */
export function scanLocalRoots(roots) {
  const merged = new Map();
  const perRoot = [];
  for (const root of roots) {
    const scan = scanRoot(root);
    perRoot.push({ root, count: scan.size });
    for (const [name, skill] of scan) {
      if (!merged.has(name)) merged.set(name, skill);
    }
  }
  return { skills: merged, perRoot };
}

/** Structural comparison of two skills: same files, same bytes. */
export function sameContent(a, b) {
  return a.hash === b.hash && a.fileCount === b.fileCount;
}
