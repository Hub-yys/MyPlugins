/**
 * Discovering local DSH plugin projects and fingerprinting them.
 *
 * A "local plugin project" is a directory whose `package.json` declares
 * `dsh.bundle.patch` — that is exactly what makes a directory installable as a
 * DSH bundle, so it is the one reliable signal. Anything else in the source
 * root (a skill, a scratch folder, a repo of something else) is ignored.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

/** Build output and dependency trees are never part of a plugin's identity. */
const IGNORED_DIRECTORIES = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".turbo",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  ".idea",
  ".vscode",
]);

const IGNORED_FILES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

/**
 * Files matching these are skipped even when a plugin author forgot a
 * `.gitignore`: publishing a credential to a public repository is not
 * recoverable, and an abandoned local plugin is exactly where one ends up.
 */
const SECRET_PATTERNS = [
  /^\.env$/i,
  /^\.env\..+$/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /\.pem$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.key$/i,
  /_rsa$/i,
];

const MAX_FILES_PER_PLUGIN = 5_000;

/** True when `file` looks like it could carry a credential. */
export function isSecretLike(file) {
  return SECRET_PATTERNS.some((pattern) => pattern.test(file));
}

/** Read and parse a plugin's `package.json`, or return null. */
export function readManifest(dir) {
  const file = join(dir, "package.json");
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (parsed === null || typeof parsed !== "object") return null;
    return parsed;
  } catch {
    // A malformed manifest is worth reporting, not worth crashing over.
    return { __malformed: true };
  }
}

/** True when this directory is an installable DSH bundle. */
export function isPluginProject(dir) {
  const manifest = readManifest(dir);
  if (manifest === null || manifest.__malformed) return false;
  const patch = manifest?.dsh?.bundle?.patch;
  if (typeof patch !== "string" || patch.trim() === "") return false;
  // The patch it points at must exist, otherwise the bundle cannot install.
  return existsSync(join(dir, ...patch.replace(/^\.\//, "").split("/")));
}

/** Every file under `dir`, POSIX-relative, excluding build and dependency trees. */
export function listPluginFiles(dir) {
  const files = [];
  const walk = (current) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= MAX_FILES_PER_PLUGIN) return;
      const absolute = join(current, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRECTORIES.has(entry.name)) continue;
        walk(absolute);
      } else if (entry.isFile()) {
        if (IGNORED_FILES.has(entry.name)) continue;
        if (isSecretLike(entry.name)) continue;
        files.push(relative(dir, absolute).split(sep).join("/"));
      }
    }
  };
  walk(dir);
  return files.sort();
}

/**
 * Fingerprint one plugin project.
 *
 * The hash covers the bytes that would be published, so a change anywhere a
 * user would see it — code, locale, icon, patch — moves the fingerprint.
 *
 * `mtimeMs` is the newest write time among those files. A caller uses it to
 * recognise a project that is still being written: republishing a project whose
 * files changed seconds ago would upload a half-finished state and, if some
 * other process keeps rewriting it, never reach a settled state at all.
 */
export function readPlugin(dir, name) {
  const manifest = readManifest(dir);
  if (manifest === null || manifest.__malformed) {
    return {
      name,
      path: dir,
      files: [],
      fileCount: 0,
      hash: "",
      mtimeMs: 0,
      packageName: "",
      version: "",
      description: "",
      malformed: true,
      skippedSecrets: [],
    };
  }
  const files = listPluginFiles(dir);
  const hash = createHash("sha256");
  let mtimeMs = 0;
  for (const file of files) {
    hash.update(file);
    hash.update("\0");
    const absolute = join(dir, ...file.split("/"));
    try {
      hash.update(readFileSync(absolute));
      const stat = statSync(absolute, { throwIfNoEntry: false });
      if (stat && stat.mtimeMs > mtimeMs) mtimeMs = stat.mtimeMs;
    } catch {
      hash.update("<unreadable>");
    }
    hash.update("\0");
  }
  // A file the author did leave in place is reported rather than silently
  // dropped, so the omission is never a surprise after a push.
  const skippedSecrets = [];
  const scanSecrets = (current, prefix) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        if (IGNORED_DIRECTORIES.has(entry.name)) continue;
        scanSecrets(join(current, entry.name), rel);
      } else if (entry.isFile() && isSecretLike(entry.name)) {
        skippedSecrets.push(rel);
      }
    }
  };
  scanSecrets(dir, "");

  return {
    name,
    path: dir,
    files,
    fileCount: files.length,
    hash: hash.digest("hex").slice(0, 16),
    mtimeMs,
    packageName: typeof manifest.name === "string" ? manifest.name : "",
    version: typeof manifest.version === "string" ? manifest.version : "",
    description: typeof manifest.description === "string" ? manifest.description.slice(0, 200) : "",
    malformed: false,
    skippedSecrets: skippedSecrets.sort(),
  };
}

/**
 * Every plugin project directly under `root`.
 *
 * @returns {Map<string, ReturnType<typeof readPlugin>>}
 */
export function scanPluginRoot(root) {
  const plugins = new Map();
  if (!root || !existsSync(root)) return plugins;
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return plugins;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (IGNORED_DIRECTORIES.has(entry.name)) continue;
    const dir = join(root, entry.name);
    if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    if (!isPluginProject(dir)) continue;
    plugins.set(entry.name, readPlugin(dir, entry.name));
  }
  return plugins;
}

/**
 * Merge several source roots, plus any explicitly named directories.
 *
 * An explicit `paths` entry may point at a plugin directory itself or at a
 * folder containing plugins, so one config field covers both habits.
 */
export function scanPluginSources(roots, explicitPaths = []) {
  const merged = new Map();
  const perRoot = [];
  const add = (root) => {
    const scan = scanPluginRoot(root);
    perRoot.push({ root, count: scan.size });
    for (const [name, plugin] of scan) {
      if (!merged.has(name)) merged.set(name, plugin);
    }
  };
  for (const root of roots) add(root);
  for (const path of explicitPaths) {
    // A path that is itself a plugin wins over a directory of plugins.
    if (isPluginProject(path)) {
      const name = path.split(/[\\/]/).pop() ?? path;
      if (!merged.has(name)) {
        merged.set(name, readPlugin(path, name));
        perRoot.push({ root: path, count: 1 });
      }
      continue;
    }
    add(path);
  }
  return { plugins: merged, perRoot };
}

/** Same files, same bytes. */
export function samePluginContent(a, b) {
  return a.hash === b.hash && a.fileCount === b.fileCount;
}
