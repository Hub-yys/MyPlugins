/**
 * The three sync operations: inspect, push local → GitHub, pull GitHub → local.
 *
 * Every operation works on a real clone under `cacheDir/repo`, so what the user
 * sees is always the repository's own state rather than a re-implementation of
 * it. The clone is treated strictly as a cache: it is reset to
 * `origin/<branch>` at the start of each run.
 */
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import {
  commitAndPush,
  git,
  prepareClone,
  worktreeStatus,
} from "./git.js";
import {
  copySkillFiles,
  readState,
  removeTree,
  writeState,
} from "./config.js";
import { scanLocalRoots, scanRoot, sameContent } from "./skills.js";

/** How many names to spell out in one response before summarizing. */
const LIST_LIMIT = 12;

function excerpt(items, limit = LIST_LIMIT) {
  if (items.length <= limit) return items.join(", ");
  return `${items.slice(0, limit).join(", ")} …(+${items.length - limit} more)`;
}

/**
 * Compare local skills against the repository and against the previous sync
 * baseline, then classify every name into one action.
 *
 * The baseline is what makes a "both sides changed" case visible as a conflict
 * instead of silently picking a winner.
 */
export function classify({ localSkills, repoSkills, baseline }) {
  const names = new Set([...localSkills.keys(), ...repoSkills.keys(), ...Object.keys(baseline)]);
  const rows = [];
  for (const name of [...names].sort()) {
    const local = localSkills.get(name);
    const repo = repoSkills.get(name);
    const base = baseline[name];

    let action;
    if (local && repo) {
      if (sameContent(local, repo)) {
        action = "in-sync";
      } else if (base !== undefined && base === local.hash) {
        // Only the repository moved since the last sync.
        action = "pull";
      } else if (base !== undefined && base === repo.hash) {
        // Only this machine moved since the last sync.
        action = "push";
      } else {
        // Both moved, or the pair was never synced from this machine: there is
        // no safe automatic winner, so ask.
        action = "conflict";
      }
    } else if (local && !repo) {
      action = "push";
    } else if (!local && repo) {
      action = "pull";
    } else {
      action = "gone";
    }

    rows.push({
      name,
      action,
      localHash: local?.hash ?? null,
      repoHash: repo?.hash ?? null,
      localFiles: local?.fileCount ?? 0,
      repoFiles: repo?.fileCount ?? 0,
      nameMismatch: local?.nameMismatch ?? false,
      title: local?.title || repo?.title || "",
      description: (local?.description || repo?.description || "").slice(0, 160),
      localPath: local?.path ?? null,
      repoPath: repo?.path ?? null,
    });
  }
  return rows;
}

/** Human-readable one-liner for a single row. */
export function describeRow(row) {
  switch (row.action) {
    case "in-sync":
      return `${row.name}: in sync (${row.localFiles} files)`;
    case "push":
      return row.repoHash === null
        ? `${row.name}: local only, ${row.localFiles} files → will be uploaded`
        : `${row.name}: local changed, ${row.localFiles} files → will be updated on GitHub`;
    case "pull":
      return row.repoHash === null
        ? `${row.name}: removed locally → will be restored from GitHub`
        : row.localHash === null
          ? `${row.name}: missing locally, ${row.repoFiles} files → will be downloaded`
          : `${row.name}: GitHub changed, ${row.repoFiles} files → will be updated locally`;
    case "conflict":
      return row.localHash === null || row.repoHash === null
        ? `${row.name}: both sides present with different content and no sync baseline → conflict`
        : `${row.name}: changed on both sides since the last sync → conflict`;
    default:
      return `${row.name}: no longer on either side`;
  }
}

/** Load both sides. Throws when the repository cannot be reached. */
async function load({ config, dryRun }) {
  const clone = await prepareClone({
    cacheDir: config.repoDir,
    repoUrl: config.repoUrl,
    branch: config.branch,
  });
  const { skills: localSkills, perRoot } = scanLocalRoots(config.localRoots);
  const repoSkills = scanRoot(config.repoDir);
  const state = readState(config.statePath);
  const rows = classify({ localSkills, repoSkills, baseline: state.skills });
  return { clone, localSkills, repoSkills, state, rows, perRoot, dryRun };
}

/** Skills live at the repository root, one directory each. */
function repoSkillDir(config, name) {
  return join(config.repoDir, name);
}

function requireRepoUrl(config) {
  if (!config.repoUrl) {
    throw new Error(
      "No skills repository is configured. Set `repoUrl` on the `skills-sync` row in the profile patch, for example https://github.com/<you>/MySkills.git",
    );
  }
}

/* ── status ─────────────────────────────────────────────────────────────── */

export async function status({ config }) {
  requireRepoUrl(config);
  const { rows, state, perRoot } = await load({ config, dryRun: true });

  const groups = { push: [], pull: [], conflict: [], inSync: [], gone: [] };
  for (const row of rows) {
    if (row.action === "push") groups.push.push(row);
    else if (row.action === "pull") groups.pull.push(row);
    else if (row.action === "conflict") groups.conflict.push(row);
    else if (row.action === "in-sync") groups.inSync.push(row);
    else groups.gone.push(row);
  }

  const lines = [];
  lines.push(`Repository: ${config.repoUrl}#${config.branch}`);
  lines.push(`Local roots: ${perRoot.map((entry) => `${entry.root} (${entry.count})`).join(", ")}`);
  lines.push(`Cache clone: ${config.repoDir}`);
  lines.push(`Last sync: ${state.lastSyncAt ?? "never"}`);
  lines.push("");
  const section = (label, items, describe) => {
    if (items.length === 0) return;
    lines.push(`${label} (${items.length}):`);
    for (const row of items.slice(0, LIST_LIMIT)) lines.push(`  - ${describe(row)}`);
    if (items.length > LIST_LIMIT) lines.push(`  …and ${items.length - LIST_LIMIT} more`);
    lines.push("");
  };
  section("Needs push (local → GitHub)", groups.push, describeRow);
  section("Needs pull (GitHub → local)", groups.pull, describeRow);
  section("Conflicts (changed on both sides)", groups.conflict, describeRow);
  section("Removed on both sides", groups.gone, describeRow);
  section("In sync", groups.inSync, describeRow);

  if (groups.push.length + groups.pull.length + groups.conflict.length + groups.gone.length === 0) {
    lines.push("Everything is in sync.");
  }
  if (rows.some((row) => row.nameMismatch)) {
    lines.push(
      "Warning: some local skills declare a front-matter `name` that differs from their directory name; DSH may refuse to load those. They are still synced as-is.",
    );
  }

  return {
    report: lines.join("\n").trimEnd(),
    counts: {
      push: groups.push.length,
      pull: groups.pull.length,
      conflict: groups.conflict.length,
      inSync: groups.inSync.length,
      gone: groups.gone.length,
    },
    skills: rows,
  };
}

/* ── push ───────────────────────────────────────────────────────────────── */

/**
 * Copy selected local skills into the clone, commit and push.
 *
 * `names` limits the operation; `force` also pushes conflicting skills (the
 * local copy wins). Nothing is uploaded when no skill is selected.
 */
export async function push({ config, names, force = false, message }) {
  requireRepoUrl(config);
  const loaded = await load({ config, dryRun: false });
  const { rows, localSkills, state } = loaded;

  const wanted = Array.isArray(names) && names.length > 0 ? new Set(names) : null;
  const selected = rows.filter((row) => {
    if (wanted && !wanted.has(row.name)) return false;
    if (row.action === "push") return true;
    if (row.action === "conflict") return force;
    return false;
  });
  const skippedConflicts = rows.filter(
    (row) => row.action === "conflict" && (!wanted || wanted.has(row.name)) && !force,
  );

  const unknown = wanted ? [...wanted].filter((name) => !localSkills.has(name)) : [];
  if (unknown.length > 0) {
    throw new Error(
      `Not a local skill: ${excerpt(unknown)}. Available locally: ${excerpt([...localSkills.keys()])}`,
    );
  }

  const lines = [];
  if (selected.length === 0) {
    lines.push("Nothing to push: every local skill already matches GitHub.");
    if (skippedConflicts.length > 0) {
      lines.push(
        `Skipped ${skippedConflicts.length} conflict(s): ${excerpt(skippedConflicts.map((row) => row.name))}. Pass force=true to push the local copy over GitHub.`,
      );
    }
    return { report: lines.join("\n"), pushed: [], commit: "", skipped: skippedConflicts.map((r) => r.name) };
  }

  const pushed = [];
  for (const row of selected) {
    const local = localSkills.get(row.name);
    const target = repoSkillDir(config, row.name);
    removeTree(target);
    const copied = copySkillFiles(local.path, target, local.files);
    pushed.push({ name: row.name, files: copied, previous: row.repoHash });
    lines.push(`  + ${row.name} (${copied} files)`);
  }

  const date = new Date().toISOString().replace("T", " ").slice(0, 19);
  const summary = `${pushed.map((entry) => entry.name).join(", ")}`;
  const commitMessage = (message && String(message).trim()) ||
    String(config.messageTemplate).replace("{summary}", summary).replace("{date}", date);

  const result = await commitAndPush({
    cwd: config.repoDir,
    branch: config.branch,
    message: commitMessage,
    author: { name: "dsh-skills-sync", email: "skills-sync@localhost" },
  });

  const nextBaseline = { ...state.skills };
  for (const entry of pushed) {
    const local = localSkills.get(entry.name);
    nextBaseline[entry.name] = local.hash;
  }
  writeState(config.statePath, { skills: nextBaseline, lastSyncAt: new Date().toISOString() });

  const head = [
    `Pushed ${pushed.length} skill(s) to ${config.repoUrl} (${config.branch}) at ${result.commit}.`,
    ...lines,
  ];
  if (skippedConflicts.length > 0) {
    head.push(
      `Skipped ${skippedConflicts.length} conflict(s): ${excerpt(skippedConflicts.map((row) => row.name))}.`,
    );
  }
  return {
    report: head.join("\n"),
    pushed: pushed.map((entry) => entry.name),
    commit: result.commit,
    skipped: skippedConflicts.map((row) => row.name),
  };
}

/* ── pull ───────────────────────────────────────────────────────────────── */

/**
 * Copy selected repository skills into the first local root.
 *
 * A previously synced skill that disappeared locally is treated as a pull, so
 * "check GitHub for skills I do not have locally" is the default behaviour.
 * `force` overwrites conflicting local copies; without it a conflict is left
 * untouched and reported.
 */
export async function pull({ config, names, force = false }) {
  requireRepoUrl(config);
  const loaded = await load({ config, dryRun: false });
  const { rows, repoSkills, state } = loaded;
  const destinationRoot = config.localRoots[0];

  const wanted = Array.isArray(names) && names.length > 0 ? new Set(names) : null;
  const unknown = wanted ? [...wanted].filter((name) => !repoSkills.has(name)) : [];
  if (unknown.length > 0) {
    throw new Error(
      `Not a skill on GitHub: ${excerpt(unknown)}. Available: ${excerpt([...repoSkills.keys()])}`,
    );
  }

  const selected = rows.filter((row) => {
    if (wanted && !wanted.has(row.name)) return false;
    if (row.action === "pull") return true;
    if (row.action === "conflict") return force;
    return false;
  });
  const skippedConflicts = rows.filter(
    (row) => row.action === "conflict" && (!wanted || wanted.has(row.name)) && !force,
  );

  const lines = [];
  if (selected.length === 0) {
    lines.push("Nothing to pull: every GitHub skill already matches this machine.");
    if (skippedConflicts.length > 0) {
      lines.push(
        `Skipped ${skippedConflicts.length} conflict(s): ${excerpt(skippedConflicts.map((row) => row.name))}. Pass force=true to overwrite the local copy.`,
      );
    }
    return { report: lines.join("\n"), pulled: [], skipped: skippedConflicts.map((r) => r.name) };
  }

  const pulled = [];
  for (const row of selected) {
    const repo = repoSkills.get(row.name);
    const target = join(destinationRoot, row.name);
    // Replace rather than merge: a merge would leave files that GitHub no
    // longer has, and the next status would then report a false conflict.
    removeTree(target);
    mkdirSync(destinationRoot, { recursive: true });
    const copied = copySkillFiles(repo.path, target, repo.files);
    pulled.push({ name: row.name, files: copied, overwritten: row.localHash !== null });
    lines.push(`  + ${row.name} (${copied} files) → ${target}`);
  }

  const nextBaseline = { ...state.skills };
  for (const entry of pulled) {
    const repo = repoSkills.get(entry.name);
    nextBaseline[entry.name] = repo.hash;
  }
  writeState(config.statePath, { skills: nextBaseline, lastSyncAt: new Date().toISOString() });

  const head = [`Pulled ${pulled.length} skill(s) from ${config.repoUrl} into ${destinationRoot}.`, ...lines];
  if (skippedConflicts.length > 0) {
    head.push(
      `Skipped ${skippedConflicts.length} conflict(s): ${excerpt(skippedConflicts.map((row) => row.name))}.`,
    );
  }
  head.push("A new session picks up pulled skills; an already-open session may need a restart to list them.");
  return {
    report: head.join("\n"),
    pulled: pulled.map((entry) => entry.name),
    skipped: skippedConflicts.map((row) => row.name),
  };
}

/* ── setup helper ───────────────────────────────────────────────────────── */

/**
 * Diagnostics for the common setup failures: no git, unreachable repository,
 * unreadable local root, dirty cache clone.
 */
export async function diagnose({ config }) {
  const lines = [];
  const version = await git(["--version"], { timeoutMs: 15_000 });
  lines.push(
    version.code === 0
      ? `git: ${version.stdout.trim()}`
      : `git: NOT AVAILABLE (${(version.stderr || version.stdout).trim() || "not found on PATH"})`,
  );
  lines.push(`repository: ${config.repoUrl || "(not configured)"}#${config.branch}`);
  lines.push(`cache clone: ${config.repoDir}${existsSync(config.repoDir) ? "" : " (not created yet)"}`);
  for (const root of config.localRoots) {
    lines.push(`local root: ${root}${existsSync(root) ? "" : " (missing; it is created on the first pull)"}`);
  }
  if (existsSync(config.repoDir)) {
    const dirty = await worktreeStatus(config.repoDir);
    if (dirty.dirty) {
      lines.push(`cache note: ${dirty.changed.length} uncommitted path(s) will be discarded on the next run`);
    }
  }
  return { report: lines.join("\n") };
}
