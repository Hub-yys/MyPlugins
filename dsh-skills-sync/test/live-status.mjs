/**
 * Read-only dry run against the real skills repository.
 *
 * Prints what `skills_sync_status` would report for this machine without
 * touching GitHub or the local skill directories.
 *
 * Run: node test/live-status.mjs [repoUrl]
 */
import { normalizeConfig } from "../lib/config.js";
import { status } from "../lib/sync.js";

const repoUrl = process.argv[2] ?? "https://gh-proxy.com/https://github.com/Hub-yys/MySkills.git";
const config = normalizeConfig({ repoUrl, branch: "main" });
const result = await status({ config });
console.log(result.report);
console.log("\ncounts:", JSON.stringify(result.counts));
