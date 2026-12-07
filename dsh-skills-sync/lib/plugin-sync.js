/**
 * One-way plugin sync: local plugin projects → the MyPlugins repository.
 *
 * This direction is deliberately one-way. The repository is a published
 * collection, not a source of truth this machine depends on, so a plugin that
 * exists only on GitHub is reported and left alone rather than materialised
 * locally. Nothing here ever writes into a local plugin project.
 */
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { commitAndPush, prepareClone } from "./git.js";
import { copySkillFiles, readState, removeTree, writeState } from "./config.js";
import { samePluginContent, scanPluginSources } from "./plugins.js";

const LIST_LIMIT = 12;

function excerpt(items, limit = LIST_LIMIT) {
  if (items.length <= limit) return items.join(", ");
  return `${items.slice(0, limit).join(", ")} …(+${items.length - limit} more)`;
}

/**
 * Classify every plugin into the one action it needs.
 *
 * Publishing is one-way, so the local copy is authoritative: a project that
 * differs from GitHub with no recorded baseline is simply being published for
 * the first time. A baseline is what makes a later divergence meaningful — if
 * GitHub moved since this machine last pushed, that is someone else's edit and
 * it is surfaced as a conflict instead of being overwritten.
 *
 * A project whose files changed within `settleMs` is treated as still being
 * written and waits for the next run. Without that, a project under active
 * development — or one a running plugin rewrites on its own — is republished on
 * every tick and never reaches a settled state.
 */
export function classifyPlugins({ localPlugins, remotePlugins, baseline, settleMs = 0, now = Date.now() }) {
  const names = new Set([...localPlugins.keys(), ...remotePlugins.keys()]);
  const rows = [];
  for (const name of [...names].sort()) {
    const local = localPlugins.get(name);
    const remote = remotePlugins.get(name);
    const base = baseline[name];
    const ageMs = local ? now - (local.mtimeMs ?? 0) : Number.POSITIVE_INFINITY;
    const settling = settleMs > 0 && ageMs < settleMs;

    let action;
    let firstPublish = false;
    if (local && remote) {
      // Identity is checked before the settle guard: a project that already
      // matches GitHub has nothing to publish, so its freshness is irrelevant.
      if (samePluginContent(local, remote)) {
        action = "in-sync";
      } else if (settling) {
        action = "settling";
      } else if (base === undefined) {
        // Never published from this machine: local wins, it is the source.
        action = "push";
        firstPublish = true;
      } else if (base === remote.hash) {
        // GitHub still matches the last push, so only the local side moved.
        action = "push";
      } else {
        // GitHub changed since the last push: a human has to choose.
        action = "conflict";
      }
    } else if (local && !remote) {
      if (settling) {
        action = "settling";
      } else {
        action = "push";
        firstPublish = true;
      }
    } else {
      // Present on GitHub, absent here: report only. Pulling would put code the
      // user deleted back on their disk, which this direction promises not to do.
      action = "remote-only";
    }

    rows.push({
      name,
      action,
      firstPublish,
      settledInMs: settling ? Math.max(0, Math.round(settleMs - ageMs)) : 0,
      localHash: local?.hash ?? null,
      remoteHash: remote?.hash ?? null,
      localFiles: local?.fileCount ?? 0,
      remoteFiles: remote?.fileCount ?? 0,
      packageName: local?.packageName ?? remote?.packageName ?? "",
      version: local?.version ?? remote?.version ?? "",
      description: local?.description ?? remote?.description ?? "",
      localPath: local?.path ?? null,
      skippedSecrets: local?.skippedSecrets ?? [],
      malformed: local?.malformed === true,
    });
  }
  return rows;
}

export function describePluginRow(row) {
  switch (row.action) {
    case "in-sync":
      return `${row.name}: in sync (${row.localFiles} files, v${row.version || "?"})`;
    case "push":
      return row.firstPublish
        ? `${row.name}: not yet published, ${row.localFiles} files → will be published`
        : `${row.name}: local changed, ${row.localFiles} files → will be updated on GitHub`;
    case "settling":
      return `${row.name}: files changed ${row.settledInMs > 0 ? `${Math.ceil(row.settledInMs / 1000)}s ago` : "moments ago"} → waits for the next run`;
    case "conflict":
      return row.localHash === null || row.localHash === ""
        ? `${row.name}: cannot be read locally (malformed package.json) → skipped`
        : `${row.name}: GitHub copy changed since the last push → conflict`;
    case "remote-only":
      return `${row.name}: on GitHub only, ${row.remoteFiles} files → left alone (this direction never writes locally)`;
    default:
      return `${row.name}: unknown state`;
  }
}

/** Load both sides. The clone is a cache, reset to `origin/<branch>` each run. */
async function load({ config }) {
  const clone = await prepareClone({
    cacheDir: config.repoDir,
    repoUrl: config.repoUrl,
    branch: config.branch,
  });
  const { plugins: localPlugins, perRoot } = scanPluginSources(
    config.pluginRoots,
    config.pluginPaths,
  );
  const { plugins: remotePlugins } = scanPluginSources([config.repoDir], []);
  const state = readState(config.statePath);
  const rows = classifyPlugins({
    localPlugins,
    remotePlugins,
    baseline: state.skills,
    settleMs: config.pluginSettleMs,
  });
  return { clone, localPlugins, remotePlugins, state, rows, perRoot };
}

function requireRepoUrl(config) {
  if (!config.repoUrl) {
    throw new Error(
      "No plugins repository is configured. Set `repoUrl` on the `skills-sync` row in the profile patch, for example https://github.com/<you>/MyPlugins.git",
    );
  }
}

/**
 * Serializes every operation that touches the plugin clone.
 *
 * The clone is a single shared working tree: a startup sync firing while a
 * manual push is in flight would have both resetting it to `origin/<branch>`
 * underneath each other, which risks a lost commit or a rejected push. Both
 * paths go through this lock, so they queue instead.
 */
let cloneQueue = Promise.resolve();

function withCloneLock(operation) {
  const run = cloneQueue.then(operation, operation);
  // Keep the chain alive even when this operation rejects, so one failure does
  // not wedge every later call.
  cloneQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** Read-only comparison, used by both the tool and the startup sync. */
export async function pluginStatus({ config }) {
  return withCloneLock(() => readPluginState({ config }));
}

/** Read-only comparison, used by both the tool and the startup sync. */
async function readPluginState({ config }) {
  requireRepoUrl(config);
  const { rows, state, perRoot } = await load({ config });

  const groups = { push: [], settling: [], conflict: [], inSync: [], remoteOnly: [] };
  for (const row of rows) {
    if (row.action === "push") groups.push.push(row);
    else if (row.action === "settling") groups.settling.push(row);
    else if (row.action === "conflict") groups.conflict.push(row);
    else if (row.action === "in-sync") groups.inSync.push(row);
    else groups.remoteOnly.push(row);
  }

  const lines = [];
  lines.push(`Repository: ${config.repoUrl}#${config.branch}`);
  lines.push(
    `Local plugin sources: ${
      perRoot.length === 0
        ? "(none configured)"
        : perRoot.map((entry) => `${entry.root} (${entry.count})`).join(", ")
    }`,
  );
  lines.push(`Last plugin push: ${state.lastSyncAt ?? "never"}`);
  lines.push("Direction: local → GitHub only. Nothing is ever pulled back.");
  lines.push("");
  const section = (label, items) => {
    if (items.length === 0) return;
    lines.push(`${label} (${items.length}):`);
    for (const row of items.slice(0, LIST_LIMIT)) lines.push(`  - ${describePluginRow(row)}`);
    if (items.length > LIST_LIMIT) lines.push(`  …and ${items.length - LIST_LIMIT} more`);
    lines.push("");
  };
  section("Needs push (local → GitHub)", groups.push);
  section("Waiting to settle (files just changed)", groups.settling);
  section("Conflicts (GitHub changed since the last push)", groups.conflict);
  section("On GitHub only (left alone)", groups.remoteOnly);
  section("In sync", groups.inSync);

  if (groups.push.length + groups.conflict.length === 0) {
    if (groups.settling.length > 0) {
      lines.push(
        `Nothing to do right now: ${groups.settling.length} project(s) changed recently and are waiting to settle.`,
      );
    } else {
      lines.push("Every local plugin is already published.");
    }
  }
  const withSecrets = rows.filter((row) => row.skippedSecrets.length > 0);
  if (withSecrets.length > 0) {
    lines.push("");
    lines.push("Credential-looking files excluded from publishing:");
    for (const row of withSecrets) lines.push(`  - ${row.name}: ${excerpt(row.skippedSecrets)}`);
  }
  const malformed = rows.filter((row) => row.malformed);
  if (malformed.length > 0) {
    lines.push("");
    lines.push(`Unreadable manifests (skipped): ${excerpt(malformed.map((row) => row.name))}`);
  }

  return {
    report: lines.join("\n").trimEnd(),
    counts: {
      push: groups.push.length,
      settling: groups.settling.length,
      conflict: groups.conflict.length,
      inSync: groups.inSync.length,
      remoteOnly: groups.remoteOnly.length,
    },
    plugins: rows,
  };
}

/**
 * Publish selected local plugin projects.
 *
 * `force` also publishes a plugin whose GitHub copy moved since the last push.
 * Nothing is deleted from the repository, so a plugin removed locally stays
 * published until it is removed on GitHub.
 */
export async function pluginPush({ config, names, force = false, message }) {
  return withCloneLock(() => runPluginPush({ config, names, force, message }));
}

async function runPluginPush({ config, names, force = false, message }) {
  requireRepoUrl(config);
  const { rows, localPlugins, state } = await load({ config });

  const wanted = Array.isArray(names) && names.length > 0 ? new Set(names) : null;
  const unknown = wanted ? [...wanted].filter((name) => !localPlugins.has(name)) : [];
  if (unknown.length > 0) {
    throw new Error(
      `Not a local plugin project: ${excerpt(unknown)}. Found locally: ${excerpt([...localPlugins.keys()])}`,
    );
  }

  const selected = rows.filter((row) => {
    if (wanted && !wanted.has(row.name)) return false;
    if (row.malformed) return false;
    // Naming a project explicitly is a human saying "publish it now", which
    // outranks the settle guard that protects unattended runs.
    if (row.action === "settling") return wanted !== null;
    if (row.action === "push") return true;
    if (row.action === "conflict") return force;
    return false;
  });
  const waiting = rows.filter(
    (row) => row.action === "settling" && wanted === null,
  );
  const skippedConflicts = rows.filter(
    (row) => row.action === "conflict" && !row.malformed && (!wanted || wanted.has(row.name)) && !force,
  );

  const lines = [];
  if (selected.length === 0) {
    lines.push("Nothing to publish: every local plugin already matches GitHub.");
    if (waiting.length > 0) {
      lines.push(
        `Waiting for ${waiting.length} project(s) whose files changed moments ago: ${excerpt(waiting.map((row) => row.name))}. Run again once the edits stop, or name them explicitly.`,
      );
    }
    if (skippedConflicts.length > 0) {
      lines.push(
        `Skipped ${skippedConflicts.length} conflict(s): ${excerpt(skippedConflicts.map((row) => row.name))}. Pass force=true to publish the local copy over GitHub.`,
      );
    }
    return { report: lines.join("\n"), pushed: [], commit: "", skipped: skippedConflicts.map((r) => r.name) };
  }

  const pushed = [];
  for (const row of selected) {
    const local = localPlugins.get(row.name);
    const target = join(config.repoDir, row.name);
    removeTree(target);
    mkdirSync(target, { recursive: true });
    const copied = copySkillFiles(local.path, target, local.files);
    pushed.push({ name: row.name, files: copied, version: local.version });
    lines.push(`  + ${row.name} (v${local.version || "?"}, ${copied} files)`);
  }

  const date = new Date().toISOString().replace("T", " ").slice(0, 19);
  const summary = pushed.map((entry) => entry.name).join(", ");
  const commitMessage =
    (message && String(message).trim()) ||
    String(config.messageTemplate)
      .replace("{summary}", summary)
      .replace("{date}", date);

  const result = await commitAndPush({
    cwd: config.repoDir,
    branch: config.branch,
    message: commitMessage,
    author: { name: "dsh-skills-sync", email: "skills-sync@localhost" },
  });

  const nextBaseline = { ...state.skills };
  for (const entry of pushed) nextBaseline[entry.name] = localPlugins.get(entry.name).hash;
  writeState(config.statePath, { skills: nextBaseline, lastSyncAt: new Date().toISOString() });

  const head = [
    `Published ${pushed.length} plugin(s) to ${config.repoUrl} (${config.branch}) at ${result.commit}.`,
    ...lines,
  ];
  if (waiting.length > 0) {
    head.push(
      `Waiting for ${waiting.length} project(s) still being written: ${excerpt(waiting.map((row) => row.name))}.`,
    );
  }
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

/**
 * The background tick: publish everything safe, touch nothing else.
 *
 * Returns null when there was nothing to do, so the caller can stay quiet. A
 * conflict is never forced here — an unattended timer must not overwrite a
 * human's edit.
 */
export async function pluginAutoSync({ config }) {
  // One lock for the whole check-then-publish sequence: taking it twice would
  // deadlock, and checking outside the lock would let a manual push land
  // between the status and the publish.
  return withCloneLock(async () => {
    const status = await readPluginState({ config });
    if (status.counts.push === 0) return null;
    const result = await runPluginPush({ config, names: [], force: false });
    return result.pushed.length > 0 ? result : null;
  });
}

/** Diagnostics for the plugin half. */
export function pluginDiagnose({ config }) {
  const lines = [];
  lines.push(`repository: ${config.repoUrl || "(not configured)"}#${config.branch}`);
  lines.push(`plugin sources: ${config.pluginRoots.concat(config.pluginPaths).join(", ") || "(none)"}`);
  for (const root of config.pluginRoots) {
    lines.push(`  ${root}: ${existsSync(root) ? "exists" : "MISSING"}`);
  }
  lines.push(
    config.autoSync.enabled
      ? `startup sync: on (runs once, ${config.autoSync.startupDelaySeconds}s after startup)`
      : "startup sync: off",
  );
  return { report: lines.join("\n") };
}
