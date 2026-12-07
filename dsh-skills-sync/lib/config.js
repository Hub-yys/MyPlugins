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

  // Plugins live in a different repository, so they get their own clone and
  // their own baseline; sharing either would make the two halves fight.
  const pluginRepoUrl = String(
    raw.pluginRepoUrl ?? defaults.pluginRepoUrl ?? raw.repoUrl ?? DEFAULT_REPO_URL,
  ).trim();
  const pluginCacheDir = expandPath(
    raw.pluginCacheDir ?? defaults.pluginCacheDir ?? join(cacheDir, "plugins-repo"),
  );
  const pluginRoots = (
    Array.isArray(raw.pluginRoots) ? raw.pluginRoots : defaults.pluginRoots ?? []
  )
    .map(expandPath)
    .filter(Boolean);
  const pluginPaths = (Array.isArray(raw.pluginPaths) ? raw.pluginPaths : defaults.pluginPaths ?? [])
    .map(expandPath)
    .filter(Boolean);

  const autoRaw = raw.autoSync ?? defaults.autoSync ?? {};
  const autoSync = {
    // On by default: one sync per startup is the whole point of the setting,
    // and a row that omits `autoSync` should still get it. Set
    // `autoSync.enabled: false` to opt out.
    enabled: autoRaw.enabled !== false,
    // Pushing is the only automatic write. Pulling on a timer would undo
    // deliberate local edits while the user is not looking.
    plugins: autoRaw.plugins !== false,
    skills: autoRaw.skills === true,
    /**
     * How long to wait before the startup run. Activating a plugin must not
     * start network work while the window is still painting, so the first sync
     * is deferred by a moment rather than fired inline.
     */
    startupDelaySeconds: (() => {
      const seconds = Number(autoRaw.startupDelaySeconds ?? defaults.startupDelaySeconds ?? 20);
      return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds) : 20;
    })(),
  };

  return {
    repoUrl: String(raw.repoUrl ?? defaults.repoUrl ?? DEFAULT_REPO_URL).trim(),
    branch: String(raw.branch ?? defaults.branch ?? "main").trim() || "main",
    localRoots: localRoots.length > 0 ? localRoots : [join(dshHome(), "skills")],
    cacheDir,
    repoDir: join(cacheDir, "repo"),
    statePath: join(cacheDir, "state.json"),
    messageTemplate: String(raw.commitMessage ?? defaults.commitMessage ?? "Sync skills: {summary}").trim(),

    pluginRepoUrl,
    pluginBranch: String(raw.pluginBranch ?? defaults.pluginBranch ?? raw.branch ?? "main").trim() || "main",
    pluginRoots,
    pluginPaths,
    pluginCacheDir,
    pluginRepoDir: join(pluginCacheDir, "repo"),
    pluginStatePath: join(pluginCacheDir, "state.json"),
    pluginMessageTemplate: String(
      raw.pluginCommitMessage ?? defaults.pluginCommitMessage ?? "Publish plugins: {summary}",
    ).trim(),
    /**
     * A project whose files changed more recently than this is not published
     * yet. It keeps an editor's half-finished save, or a plugin rewriting its
     * own files, from turning every run into a commit.
     *
     * Kept short on purpose: the startup sync runs once per process, so a
     * project skipped here is not retried until the next start.
     */
    pluginSettleMs: (() => {
      const seconds = Number(raw.pluginSettleSeconds ?? defaults.pluginSettleSeconds ?? 30);
      return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : 30_000;
    })(),

    autoSync,
  };
}

/**
 * The plugin half reuses the skills clone helpers, so it needs the same field
 * names. This projection keeps `prepareClone` and `commitAndPush` call sites
 * readable without duplicating every field in the config shape.
 */
export function pluginConfigOf(config) {
  return {
    ...config,
    repoUrl: config.pluginRepoUrl,
    branch: config.pluginBranch,
    repoDir: config.pluginRepoDir,
    statePath: config.pluginStatePath,
    messageTemplate: config.pluginMessageTemplate,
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
