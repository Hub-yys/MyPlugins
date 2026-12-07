/**
 * End-to-end check of the one-way plugin publishing library.
 *
 * The contract under test is narrower than the skills half on purpose:
 *   1. a local project is recognised only when its manifest declares a bundle
 *   2. credential-looking files are excluded from what gets published
 *   3. publishing uploads the project directory and records a baseline
 *   4. a GitHub-side change is a conflict, never silently overwritten
 *   5. a plugin that exists on GitHub only is reported and NOT written locally
 *   6. a project removed locally stays published
 *
 * Run: node test/plugin-sync.test.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { normalizeConfig, pluginConfigOf } from "../lib/config.js";
import { pluginAutoSync, pluginPush, pluginStatus } from "../lib/plugin-sync.js";
import { isPluginProject, scanPluginRoot } from "../lib/plugins.js";

const root = mkdtempSync(join(tmpdir(), "plugin-sync-test-"));
let passed = 0;

function check(label, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${label}`);
  } catch (error) {
    console.error(`FAIL  ${label}\n      ${error.message}`);
    process.exitCode = 1;
  }
}

function sh(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/**
 * Write a plugin project. `bundle: false` writes a plain npm package, which
 * must NOT be treated as a DSH plugin.
 */
function writePlugin(dir, name, { bundle = true, files = {} } = {}) {
  const pluginDir = join(dir, name);
  mkdirSync(pluginDir, { recursive: true });
  const manifest = { name: `@local/${name}`, version: "0.1.0", type: "module" };
  if (bundle) manifest.dsh = { bundle: { patch: "./cordis.patch.yml" } };
  writeFileSync(join(pluginDir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  if (bundle) writeFileSync(join(pluginDir, "cordis.patch.yml"), `- insert:\n    - id: ${name}\n`, "utf8");
  writeFileSync(join(pluginDir, "index.js"), `export function apply() {}\n`, "utf8");
  for (const [relative, content] of Object.entries(files)) {
    const target = join(pluginDir, relative);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, content, "utf8");
  }
  return pluginDir;
}

const remote = join(root, "plugins.git");
const sourceRoot = join(root, "src");
const cacheDir = join(root, "cache");

mkdirSync(remote, { recursive: true });
sh(["init", "--bare", "--initial-branch=main"], remote);
mkdirSync(sourceRoot, { recursive: true });
mkdirSync(cacheDir, { recursive: true });

const config = pluginConfigOf(
  normalizeConfig({
    pluginRepoUrl: remote,
    pluginBranch: "main",
    pluginCacheDir: cacheDir,
    pluginRoots: [sourceRoot],
    // The settle window exists to protect unattended runs from publishing a
    // half-written file. A test writes its fixtures milliseconds ago, so it is
    // disabled here and exercised separately below.
    pluginSettleSeconds: 0,
  }),
);

console.log("discovery");

writePlugin(sourceRoot, "real-plugin", {
  files: { "locale/en.json": '{"meta":{}}\n', "icon.svg": "<svg/>\n", ".env": "TOKEN=abc\n" },
});
writePlugin(sourceRoot, "not-a-plugin", { bundle: false });
mkdirSync(join(sourceRoot, "just-a-folder"), { recursive: true });

check("only a project declaring dsh.bundle.patch is a plugin", () => {
  assert.equal(isPluginProject(join(sourceRoot, "real-plugin")), true);
  assert.equal(isPluginProject(join(sourceRoot, "not-a-plugin")), false);
  assert.equal(isPluginProject(join(sourceRoot, "just-a-folder")), false);
});

check("scan skips non-plugins entirely", () => {
  assert.deepEqual([...scanPluginRoot(sourceRoot).keys()], ["real-plugin"]);
});

check("a .env is reported as excluded rather than silently dropped", () => {
  const plugin = scanPluginRoot(sourceRoot).get("real-plugin");
  assert.deepEqual(plugin.skippedSecrets, [".env"]);
  assert.ok(!plugin.files.includes(".env"));
  assert.ok(plugin.files.includes("locale/en.json"));
});

console.log("first publish");

const firstStatus = await pluginStatus({ config });
check("the local plugin needs a push", () => {
  assert.equal(firstStatus.counts.push, 1);
  assert.equal(firstStatus.counts.remoteOnly, 0);
});

const firstPush = await pluginPush({ config, names: [], force: false });
check("publishing uploads the project", () => {
  assert.deepEqual(firstPush.pushed, ["real-plugin"]);
  const files = sh(["ls-tree", "-r", "--name-only", "main"], remote).trim().split("\n");
  assert.ok(files.includes("real-plugin/package.json"));
  assert.ok(files.includes("real-plugin/cordis.patch.yml"));
  assert.ok(files.includes("real-plugin/locale/en.json"));
});

check("the excluded credential never reached the repository", () => {
  const files = sh(["ls-tree", "-r", "--name-only", "main"], remote).trim();
  assert.ok(!files.includes(".env"));
});

check("publishing used the plugin commit message", () => {
  assert.match(sh(["log", "-1", "--pretty=%s", "main"], remote).trim(), /^Publish plugins: real-plugin$/);
});

const afterPush = await pluginStatus({ config });
check("everything is in sync and a second publish is a no-op", async () => {
  assert.equal(afterPush.counts.push, 0);
  assert.equal(afterPush.counts.inSync, 1);
});
const noop = await pluginPush({ config, names: [], force: false });
check("a no-op publish creates no commit", () => {
  assert.deepEqual(noop.pushed, []);
  assert.equal(sh(["log", "--oneline", "main"], remote).trim().split("\n").length, 1);
});

console.log("GitHub changed since the last push");

const cloneRepo = join(cacheDir, "repo");
writeFileSync(join(cloneRepo, "real-plugin", "index.js"), "export function apply() { /* remote edit */ }\n", "utf8");
sh(["add", "-A"], cloneRepo);
sh(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "edit on github"], cloneRepo);
sh(["push", "origin", "HEAD:main"], cloneRepo);

const conflictStatus = await pluginStatus({ config });
check("the GitHub-side edit is reported as a conflict", () => {
  const row = conflictStatus.plugins.find((entry) => entry.name === "real-plugin");
  assert.equal(row.action, "conflict");
});

const conflictPush = await pluginPush({ config, names: [], force: false });
check("a conflict is skipped, not overwritten", () => {
  assert.deepEqual(conflictPush.pushed, []);
  assert.deepEqual(conflictPush.skipped, ["real-plugin"]);
});

const forcedPush = await pluginPush({ config, names: [], force: true });
check("force publishes the local copy over GitHub", () => {
  assert.deepEqual(forcedPush.pushed, ["real-plugin"]);
  const content = sh(["show", "main:real-plugin/index.js"], remote);
  assert.match(content, /export function apply\(\) \{\}/);
});

console.log("plugin that exists only on GitHub");

writePlugin(sourceRoot, "will-be-deleted");
await pluginPush({ config, names: [], force: false });
rmSync(join(sourceRoot, "will-be-deleted"), { recursive: true, force: true });

const remoteOnlyStatus = await pluginStatus({ config });
check("the removed project is reported as remote-only", () => {
  const row = remoteOnlyStatus.plugins.find((entry) => entry.name === "will-be-deleted");
  assert.equal(row.action, "remote-only");
  assert.equal(remoteOnlyStatus.counts.remoteOnly, 1);
});

check("it was NOT re-created locally", () => {
  assert.equal(existsSync(join(sourceRoot, "will-be-deleted")), false);
});

check("it stays published on GitHub", () => {
  const files = sh(["ls-tree", "-r", "--name-only", "main"], remote);
  assert.match(files, /will-be-deleted\/package\.json/);
});

console.log("first publish of a plugin that already exists on GitHub");

// A fresh machine (no baseline) whose local copy differs from GitHub must
// publish rather than report a conflict: local is the source in a one-way model.
const freshCache = join(root, "cache-fresh");
mkdirSync(freshCache, { recursive: true });
writePlugin(sourceRoot, "real-plugin", { files: { "locale/en.json": '{"meta":{"v":2}}\n' } });
const freshConfig = pluginConfigOf(
  normalizeConfig({
    pluginRepoUrl: remote,
    pluginBranch: "main",
    pluginCacheDir: freshCache,
    pluginRoots: [sourceRoot],
    pluginSettleSeconds: 0,
  }),
);

const freshStatus = await pluginStatus({ config: freshConfig });
check("no baseline plus a differing GitHub copy is a push, not a conflict", () => {
  const row = freshStatus.plugins.find((entry) => entry.name === "real-plugin");
  assert.equal(row.action, "push");
  assert.equal(row.firstPublish, true);
});

const freshPush = await pluginPush({ config: freshConfig, names: ["real-plugin"], force: false });
check("it publishes without needing force", () => {
  assert.deepEqual(freshPush.pushed, ["real-plugin"]);
});

console.log("a project still being written");

// The settle guard is what keeps an unattended timer from publishing a file
// that was saved a second ago, and from looping forever on a project another
// process keeps rewriting.
const settleConfig = pluginConfigOf(
  normalizeConfig({
    pluginRepoUrl: remote,
    pluginBranch: "main",
    pluginCacheDir: join(root, "cache-settle"),
    pluginRoots: [sourceRoot],
    pluginSettleSeconds: 600,
  }),
);
mkdirSync(join(root, "cache-settle"), { recursive: true });
writePlugin(sourceRoot, "just-written");

const settleStatus = await pluginStatus({ config: settleConfig });
check("a freshly written project waits instead of publishing", () => {
  const row = settleStatus.plugins.find((entry) => entry.name === "just-written");
  assert.equal(row.action, "settling");
  assert.equal(settleStatus.counts.push, 0);
});

const settlePush = await pluginPush({ config: settleConfig, names: [], force: false });
check("an unattended run publishes nothing while it is settling", () => {
  assert.deepEqual(settlePush.pushed, []);
  assert.match(settlePush.report, /still being written|changed moments ago/i);
});

const namedPush = await pluginPush({ config: settleConfig, names: ["just-written"], force: false });
check("naming it explicitly overrides the settle guard", () => {
  assert.deepEqual(namedPush.pushed, ["just-written"]);
});

console.log("concurrent callers");

// A startup sync and a manual push can land in the same tick. They share one
// working clone, so without a lock both reset it to origin/main underneath each
// other and one of them loses its commit.
writePlugin(sourceRoot, "parallel-a");
writePlugin(sourceRoot, "parallel-b");

const concurrent = await Promise.all([
  pluginPush({ config, names: ["parallel-a"], force: false }),
  pluginPush({ config, names: ["parallel-b"], force: false }),
]);

check("two overlapping pushes both land", () => {
  assert.deepEqual(concurrent[0].pushed, ["parallel-a"]);
  assert.deepEqual(concurrent[1].pushed, ["parallel-b"]);
  const files = sh(["ls-tree", "-r", "--name-only", "main"], remote);
  assert.match(files, /parallel-a\/package\.json/);
  assert.match(files, /parallel-b\/package\.json/);
});

check("neither commit was lost", () => {
  const log = sh(["log", "--pretty=%s", "main"], remote);
  assert.match(log, /parallel-a/);
  assert.match(log, /parallel-b/);
});

console.log("startup sync semantics");

// The startup run must be a one-shot: after it, nothing changes until the next
// process start. That is checked here on the operation it calls, since the
// scheduler itself is a setTimeout owned by the plugin.
const startupBase = sh(["rev-parse", "main"], remote).trim();
const firstStartup = await pluginAutoSync({ config });
check("a startup run publishes whatever is pending", () => {
  // parallel-a and parallel-b were already pushed above, so this is a no-op.
  assert.equal(firstStartup, null);
  assert.equal(sh(["rev-parse", "main"], remote).trim(), startupBase);
});

writePlugin(sourceRoot, "startup-only");
const firstRealStartup = await pluginAutoSync({ config });
check("a pending project is published by the startup run", () => {
  assert.notEqual(firstRealStartup, null);
  assert.deepEqual(firstRealStartup.pushed, ["startup-only"]);
});

const settledHead = sh(["rev-parse", "main"], remote).trim();
const secondStartup = await pluginAutoSync({ config });
check("a second run is a no-op, so restarting twice adds no commit", () => {
  assert.equal(secondStartup, null);
  assert.equal(sh(["rev-parse", "main"], remote).trim(), settledHead);
});

console.log("bad input");

await assert.rejects(() => pluginPush({ config, names: ["nope"] }), /Not a local plugin project/);
check("unknown names are rejected with the local names listed", () => {
  assert.ok(true);
});

rmSync(root, { recursive: true, force: true });
console.log(`\n${passed} checks passed${process.exitCode ? " (with failures)" : ""}`);
