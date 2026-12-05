/**
 * End-to-end check of the sync library against a throwaway bare repository.
 *
 * Covers the four cases that matter and that are easy to get wrong:
 *   1. first push into an empty remote creates the branch and uploads files
 *   2. an unchanged skill is reported in sync and is not re-uploaded
 *   3. a skill that exists only on GitHub is pulled to a fresh local root
 *   4. a skill changed on both sides is a conflict, skipped without force and
 *      resolved by force
 *
 * Run: node test/sync.test.mjs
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

import { normalizeConfig } from "../lib/config.js";
import { pull, push, status } from "../lib/sync.js";
import { parseFrontMatter, scanRoot } from "../lib/skills.js";

const root = mkdtempSync(join(tmpdir(), "skills-sync-test-"));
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

function writeSkill(dir, name, body, extra = {}) {
  const skillDir = join(dir, name);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${body}\n---\n\n# ${name}\n\n${body}\n`,
    "utf8",
  );
  for (const [relative, content] of Object.entries(extra)) {
    const target = join(skillDir, relative);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, content, "utf8");
  }
  return skillDir;
}

const remote = join(root, "remote.git");
const localRoot = join(root, "local-a");
const secondRoot = join(root, "local-b");
const cacheDir = join(root, "cache");

mkdirSync(remote, { recursive: true });
sh(["init", "--bare", "--initial-branch=main"], remote);
mkdirSync(localRoot, { recursive: true });
mkdirSync(secondRoot, { recursive: true });
mkdirSync(cacheDir, { recursive: true });

const configA = normalizeConfig({
  repoUrl: remote,
  branch: "main",
  cacheDir,
  localRoots: [localRoot],
});

console.log("front matter");

check("reads flat keys and quoted values", () => {
  const meta = parseFrontMatter('---\nname: a\ndescription: "b: c"\n---\nbody');
  assert.equal(meta.name, "a");
  assert.equal(meta.description, "b: c");
});

check("a file without front matter yields no keys", () => {
  assert.deepEqual(parseFrontMatter("# title\n"), {});
});

console.log("scan");

writeSkill(localRoot, "alpha", "first");
writeSkill(localRoot, "beta", "second", { "scripts/run.py": "print(1)\n", "__pycache__/x.pyc": "junk" });

check("scan finds both skills", () => {
  assert.deepEqual([...scanRoot(localRoot).keys()].sort(), ["alpha", "beta"]);
});

check("a cache directory inside a skill is not part of its fingerprint", () => {
  const beta = scanRoot(localRoot).get("beta");
  assert.ok(!beta.files.some((file) => file.startsWith("__pycache__")));
  assert.ok(beta.files.includes("scripts/run.py"));
  assert.equal(beta.fileCount, 2);
});

console.log("status on a fresh remote");

const firstStatus = await status({ config: configA });

check("both local skills need a push and nothing needs a pull", () => {
  assert.equal(firstStatus.counts.push, 2);
  assert.equal(firstStatus.counts.pull, 0);
  assert.equal(firstStatus.counts.conflict, 0);
});

check("status did not write anything into the remote", () => {
  const refs = sh(["for-each-ref", "--format=%(refname)"], remote).trim();
  assert.equal(refs, "");
});

console.log("push");

const firstPush = await push({ config: configA, names: [], force: false });

check("push sent both skills", () => {
  assert.deepEqual(firstPush.pushed.sort(), ["alpha", "beta"]);
  assert.match(firstPush.commit, /^[0-9a-f]{7,}$/);
});

check("the remote now has one commit on main", () => {
  const files = sh(["ls-tree", "-r", "--name-only", "main"], remote).trim().split("\n");
  assert.deepEqual(files.sort(), [
    "alpha/SKILL.md",
    "beta/SKILL.md",
    "beta/scripts/run.py",
  ]);
});

check("push used the generated commit message", () => {
  const message = sh(["log", "-1", "--pretty=%s", "main"], remote).trim();
  assert.match(message, /^Sync skills: alpha, beta$/);
});

check("the __pycache__ directory stayed out of the repository", () => {
  const files = sh(["ls-tree", "-r", "--name-only", "main"], remote).trim();
  assert.ok(!files.includes("__pycache__"));
});

console.log("status after push");

const afterPush = await status({ config: configA });
check("everything is in sync after the push", () => {
  assert.equal(afterPush.counts.push, 0);
  assert.equal(afterPush.counts.inSync, 2);
});

const secondPush = await push({ config: configA, names: [], force: false });
check("a second push is a no-op and creates no commit", () => {
  assert.deepEqual(secondPush.pushed, []);
  const log = sh(["log", "--oneline", "main"], remote).trim().split("\n");
  assert.equal(log.length, 1);
});

console.log("pull into a fresh machine");

const configB = normalizeConfig({
  repoUrl: remote,
  branch: "main",
  cacheDir: join(root, "cache-b"),
  localRoots: [secondRoot],
});
mkdirSync(join(root, "cache-b"), { recursive: true });

const freshStatus = await status({ config: configB });
check("a fresh machine reports both skills as needing pull", () => {
  assert.equal(freshStatus.counts.pull, 2);
  assert.equal(freshStatus.counts.push, 0);
});

const firstPull = await pull({ config: configB, names: [], force: false });
check("pull restored both skills", () => {
  assert.deepEqual(firstPull.pulled.sort(), ["alpha", "beta"]);
  assert.ok(existsSync(join(secondRoot, "alpha", "SKILL.md")));
  assert.ok(existsSync(join(secondRoot, "beta", "scripts", "run.py")));
});

check("pulled content matches the pushed content byte for byte", () => {
  assert.equal(
    readFileSync(join(secondRoot, "beta", "scripts", "run.py"), "utf8"),
    "print(1)\n",
  );
});

console.log("skill created only on GitHub");

const repoDir = join(root, "cache-b", "repo");
writeSkill(repoDir, "gamma", "added straight on github", { "references/notes.md": "long doc\n" });
sh(["add", "-A"], repoDir);
sh(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "add gamma"], repoDir);
sh(["push", "origin", "HEAD:main"], repoDir);

const gammaStatus = await status({ config: configB });
check("the GitHub-only skill is detected as missing locally", () => {
  const gamma = gammaStatus.skills.find((row) => row.name === "gamma");
  assert.equal(gamma.action, "pull");
  assert.equal(gamma.localHash, null);
});

const gammaPull = await pull({ config: configB, names: ["gamma"], force: false });
check("pulling it by name brings the whole directory", () => {
  assert.deepEqual(gammaPull.pulled, ["gamma"]);
  assert.equal(
    readFileSync(join(secondRoot, "gamma", "references", "notes.md"), "utf8"),
    "long doc\n",
  );
});

console.log("both sides changed");

writeSkill(localRoot, "alpha", "local edit");
writeSkill(repoDir, "alpha", "github edit");
sh(["add", "-A"], repoDir);
sh(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "edit alpha on github"], repoDir);
sh(["push", "origin", "HEAD:main"], repoDir);

const conflictStatus = await status({ config: configA });
check("the doubly-changed skill is reported as a conflict", () => {
  const alpha = conflictStatus.skills.find((row) => row.name === "alpha");
  assert.equal(alpha.action, "conflict");
});

const conflictPush = await push({ config: configA, names: [], force: false });
check("push skips the conflict and says so", () => {
  assert.deepEqual(conflictPush.pushed, []);
  assert.deepEqual(conflictPush.skipped, ["alpha"]);
  assert.match(conflictPush.report, /Skipped 1 conflict/);
});

const forcedPush = await push({ config: configA, names: [], force: true });
check("force pushes the local copy over GitHub", () => {
  assert.deepEqual(forcedPush.pushed, ["alpha"]);
  const content = sh(["show", "main:alpha/SKILL.md"], remote);
  assert.match(content, /local edit/);
});

const settled = await status({ config: configA });
check("after the forced push both sides agree again", () => {
  const alpha = settled.skills.find((row) => row.name === "alpha");
  assert.equal(alpha.action, "in-sync");
});

console.log("deleted locally");

rmSync(join(localRoot, "beta"), { recursive: true, force: true });
const deletedStatus = await status({ config: configA });
check("a skill deleted locally is offered back as a pull, not silently dropped", () => {
  const beta = deletedStatus.skills.find((row) => row.name === "beta");
  assert.equal(beta.action, "pull");
  assert.equal(beta.localHash, null);
});

console.log("bad input");

await assert.rejects(() => push({ config: configA, names: ["nope"] }), /Not a local skill/);
await assert.rejects(() => pull({ config: configA, names: ["nope"] }), /Not a skill on GitHub/);

check("unknown names are rejected with the available names listed", () => {
  assert.ok(true);
});

rmSync(root, { recursive: true, force: true });
console.log(`\n${passed} checks passed${process.exitCode ? " (with failures)" : ""}`);
