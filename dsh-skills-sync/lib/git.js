/**
 * Thin, dependency-free wrapper around the system `git`.
 *
 * Nothing here talks to GitHub directly: authentication, proxies and mirrors
 * are whatever the user's own git configuration already does, which is exactly
 * the behaviour they expect from a sync tool.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";

const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * Failures worth a second attempt.
 *
 * A GitHub mirror answers `429 Too Many Requests` when several syncs run close
 * together, and 5xx / dropped connections come and go. Both clear on their own
 * within seconds; an auth or not-found failure does not, so retrying those
 * would only delay the report.
 */
const RETRYABLE = /429|too many requests|502|503|504|connection (reset|timed out)|could not resolve host|server closed abruptly/i;

/**
 * Run git and never throw. Every caller needs the exit code and both streams to
 * report a failure the user can act on, so a rejection here would only cost us
 * that detail.
 *
 * @param {string[]} args
 * @param {{ cwd?: string, timeoutMs?: number, env?: Record<string,string> }} options
 * @returns {Promise<{ code: number, stdout: string, stderr: string, command: string }>}
 */
export function git(args, options = {}) {
  const cwd = options.cwd;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...(options.env ?? {}) },
      },
      (error, stdout, stderr) => {
        let code = 0;
        if (error) {
          // A killed process reports a signal with no exit code; treat it as a
          // failure rather than silently reporting success.
          code = typeof error.code === "number" ? error.code : 1;
        }
        resolve({
          code,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          command: `git ${args.join(" ")}`,
        });
      },
    );
  });
}

/** Run git and throw a readable error on a non-zero exit. */
export async function gitOrThrow(args, options = {}) {
  const result = await git(args, options);
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout || "").trim().split("\n").slice(0, 6).join("\n");
    throw new Error(`${result.command} failed (exit ${result.code}): ${detail}`);
  }
  return result;
}

/** True when `dir` is the root of a git working tree. */
export async function isRepo(dir) {
  const result = await git(["rev-parse", "--is-inside-work-tree"], { cwd: dir, timeoutMs: 15_000 });
  return result.code === 0 && result.stdout.trim() === "true";
}

/** The clone URL configured for `origin`, or "" when there is none. */
export async function originUrl(dir) {
  const result = await git(["remote", "get-url", "origin"], { cwd: dir, timeoutMs: 15_000 });
  return result.code === 0 ? result.stdout.trim() : "";
}

/** True when the repository has at least one commit on `ref`. */
export async function hasRef(dir, ref) {
  const result = await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
    cwd: dir,
    timeoutMs: 15_000,
  });
  return result.code === 0;
}

/**
 * Prepare the working clone: clone it on first use, otherwise re-point `origin`
 * at the configured URL and fetch.
 *
 * Resetting the worktree to `origin/<branch>` afterwards is deliberate: the
 * clone is a cache, and every comparison must see the remote tree as it is now.
 *
 * @returns {Promise<{ branch: string, empty: boolean, notes: string[] }>}
 */
/**
 * Fetch with one backoff retry for failures that are worth retrying.
 *
 * A GitHub mirror answers `429 Too Many Requests` when several syncs run close
 * together, and that clears on its own within seconds. The startup sync is a
 * single shot, so without this a rate limit would silently cost the whole run.
 */
async function fetchWithRetry(cwd, branch, attempts = 3) {
  let last = await git(["fetch", "--prune", "origin", branch], { cwd });
  for (let attempt = 1; attempt < attempts && last.code !== 0; attempt += 1) {
    if (!RETRYABLE.test(`${last.stderr}${last.stdout}`)) break;
    await new Promise((resolve) => setTimeout(resolve, attempt * 5_000));
    last = await git(["fetch", "--prune", "origin", branch], { cwd });
  }
  return last;
}

export async function prepareClone({ cacheDir, repoUrl, branch }) {
  const notes = [];
  if (!(await isRepo(cacheDir))) {
    // A failed or interrupted clone leaves a non-repository directory behind;
    // git refuses to clone into it, so clear it before retrying.
    if (existsSync(cacheDir)) {
      rmSync(cacheDir, { recursive: true, force: true });
      notes.push("removed an incomplete cache directory");
    }
    mkdirSync(dirname(cacheDir), { recursive: true });
    // A first clone hits the same mirrors as a fetch, so it needs the same
    // backoff: one 429 here otherwise costs the whole run, and the startup sync
    // has no second chance.
    let clone = await git(["clone", "--no-tags", repoUrl, cacheDir], { timeoutMs: DEFAULT_TIMEOUT_MS });
    for (let attempt = 1; attempt < 3 && clone.code !== 0; attempt += 1) {
      if (!RETRYABLE.test(`${clone.stderr}${clone.stdout}`)) break;
      rmSync(cacheDir, { recursive: true, force: true });
      await new Promise((resolve) => setTimeout(resolve, attempt * 5_000));
      clone = await git(["clone", "--no-tags", repoUrl, cacheDir], { timeoutMs: DEFAULT_TIMEOUT_MS });
    }
    if (clone.code !== 0) {
      rmSync(cacheDir, { recursive: true, force: true });
      const detail = (clone.stderr || clone.stdout).trim().split("\n").slice(0, 6).join("\n");
      throw new Error(
        `Cannot clone ${repoUrl} into ${cacheDir}. Check the URL, the network, and the git credential helper.\n${detail}`,
      );
    }
    notes.push(`cloned ${repoUrl}`);
  } else {
    const current = await originUrl(cacheDir);
    if (current !== repoUrl) {
      await gitOrThrow(["remote", "set-url", "origin", repoUrl], { cwd: cacheDir });
      notes.push(`origin re-pointed at ${repoUrl}`);
    }
  }

  const fetch = await fetchWithRetry(cacheDir, branch);
  if (fetch.code !== 0) {
    const detail = (fetch.stderr || fetch.stdout).trim().split("\n").slice(0, 6).join("\n");
    const remoteEmpty = /couldn't find remote ref|no such remote ref|does not appear to be a git repository/i.test(detail);
    if (!remoteEmpty) {
      throw new Error(`Cannot fetch origin/${branch} in ${cacheDir}.\n${detail}`);
    }
    notes.push(`origin/${branch} does not exist yet; the first push creates it`);
  }

  if (!(await hasRef(cacheDir, `origin/${branch}`))) {
    // An empty repository: start from an orphan branch so the first push has
    // something well-formed to send.
    await gitOrThrow(["checkout", "--orphan", branch], { cwd: cacheDir });
    await git(["rm", "-rf", "--cached", "."], { cwd: cacheDir });
    return { branch, empty: true, notes };
  }

  await gitOrThrow(["checkout", "--force", "-B", branch, `origin/${branch}`], { cwd: cacheDir });
  await gitOrThrow(["reset", "--hard", `origin/${branch}`], { cwd: cacheDir });
  await gitOrThrow(["clean", "-fd"], { cwd: cacheDir });
  return { branch, empty: false, notes };
}

/** Working-tree status of the cache clone as `{ dirty, changed }`. */
export async function worktreeStatus(cwd) {
  const result = await git(["status", "--porcelain"], { cwd, timeoutMs: 30_000 });
  if (result.code !== 0) return { dirty: false, changed: [] };
  const changed = result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.replace(/^[A-Z?!]{1,2}\s+/, ""));
  return { dirty: changed.length > 0, changed };
}

/**
 * Commit everything staged and push it.
 *
 * `author` is applied per command rather than written into the clone's config,
 * so the cache never accumulates machine-specific state.
 */
export async function commitAndPush({ cwd, branch, message, author }) {
  await gitOrThrow(["add", "-A"], { cwd, timeoutMs: DEFAULT_TIMEOUT_MS });

  const identity = [
    ...(author?.name ? ["-c", `user.name=${author.name}`] : []),
    ...(author?.email ? ["-c", `user.email=${author.email}`] : []),
  ];
  const commit = await git([...identity, "commit", "-m", message], {
    cwd,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  });
  if (commit.code !== 0) {
    const detail = (commit.stderr || commit.stdout).trim().split("\n").slice(0, 6).join("\n");
    if (!/nothing to commit|no changes added to commit/i.test(detail)) {
      throw new Error(`git commit failed.\n${detail}`);
    }
  }

  const push = await git(["push", "origin", `HEAD:${branch}`], { cwd, timeoutMs: DEFAULT_TIMEOUT_MS });
  if (push.code !== 0) {
    const detail = (push.stderr || push.stdout).trim().split("\n").slice(0, 8).join("\n");
    throw new Error(`git push failed.\n${detail}`);
  }
  const head = await git(["rev-parse", "--short", "HEAD"], { cwd, timeoutMs: 15_000 });
  return { commit: head.code === 0 ? head.stdout.trim() : "", pushed: true };
}
