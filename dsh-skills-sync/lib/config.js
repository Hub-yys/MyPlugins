/**
 * Configuration, state and filesystem helpers shared by the sync operations.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** `$DSH_HOME`, else `~/.dsh`. */
export function dshHome() {
  const fromEnvironment = String(process.env.DSH_HOME ?? "").trim();
  return fromEnvironment === "" ? join(homedir(), ".dsh") : fromEnvironment;
}

/** Expand `~`, `%VAR%` and environment forms, then make the path absolute. */
export function expandPath(input) {
  let value = String(input ?? "").trim();
  if (value === "") return "";
  if (value === "~") value = homedir();
  else if (value.startsWith("~/") || value.startsWith("~\\")) value = join(homedir(), value.slice(2));
  value = value.replace(/%([^%]+)%/g, (whole, name) => process.env[name] ?? whole);
  value = value.replace(/\$\{([^}]+)\}/g, (whole, name) => process.env[name] ?? whole);
  return resolve(value);
}

export const DEFAULT_REPO_URL = "";

/**
 * Normalize the row's config into the shape the operations use.
 *
 * Everything is optional so a row with an empty `config` still activates and
 * reports a readable "not configured" message instead of failing the profile.
 */
export function normalizeConfig(config, defaults = {}) {
  const raw = config ?? {};
  const cacheDir = expandPath(
    raw.cacheDir ?? defaults.cacheDir ?? join(dshHome(), "skills-sync"),
  );
  const localRoots = (Array.isArray(raw.localRoots) ? raw.localRoots : defaults.localRoots ?? ["~/.dsh/skills"])
    .map(expandPath)
    .filter(Boolean);
  return {
    repoUrl: String(raw.repoUrl ?? defaults.repoUrl ?? DEFAULT_REPO_URL).trim(),
    branch: String(raw.branch ?? defaults.branch ?? "main").trim() || "main",
    localRoots: localRoots.length > 0 ? localRoots : [join(dshHome(), "skills")],
    cacheDir,
    repoDir: join(cacheDir, "repo"),
    statePath: join(cacheDir, "state.json"),
    messageTemplate: String(raw.commitMessage ?? defaults.commitMessage ?? "Sync skills: {summary}").trim(),
  };
}

/** The baseline of the last successful sync: name → content hash. */
export function readState(statePath) {
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf8"));
    if (parsed !== null && typeof parsed === "object" && parsed.skills !== null && typeof parsed.skills === "object") {
      return { skills: parsed.skills, lastSyncAt: parsed.lastSyncAt ?? null };
    }
  } catch {
    /* a missing or corrupt baseline only costs a re-conflict, never data */
  }
  return { skills: {}, lastSyncAt: null };
}

export function writeState(statePath, state) {
  mkdirSync(join(statePath, ".."), { recursive: true });
  writeFileSync(
    statePath,
    `${JSON.stringify({ version: 1, lastSyncAt: state.lastSyncAt, skills: state.skills }, null, 2)}\n`,
    "utf8",
  );
}

/**
 * Copy exactly the files a skill consists of.
 *
 * Copying the listed files rather than the directory keeps `.git`, caches and
 * virtualenvs out of the repository even when they sit inside a skill folder.
 */
export function copySkillFiles(fromDir, toDir, files) {
  mkdirSync(toDir, { recursive: true });
  let copied = 0;
  for (const file of files) {
    const source = join(fromDir, ...file.split("/"));
    if (!existsSync(source)) continue;
    const target = join(toDir, ...file.split("/"));
    mkdirSync(join(target, ".."), { recursive: true });
    cpSync(source, target);
    copied += 1;
  }
  return copied;
}

/** Remove a directory tree, ignoring a tree that is already gone. */
export function removeTree(dir) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best effort: a locked file must not abort the whole operation */
  }
}

/** Immediate subdirectory names of `dir`. */
export function subdirectories(dir) {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}
