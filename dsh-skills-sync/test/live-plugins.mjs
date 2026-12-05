/**
 * Read-only dry run of plugin publishing against the real MyPlugins repository.
 *
 * Reports what `plugins_sync_status` would say without pushing anything.
 *
 * Run: node test/live-plugins.mjs
 */
import { normalizeConfig, pluginConfigOf } from "../lib/config.js";
import { pluginStatus } from "../lib/plugin-sync.js";

const config = pluginConfigOf(
  normalizeConfig({
    pluginRepoUrl: "https://gh-proxy.com/https://github.com/Hub-yys/MyPlugins.git",
    pluginBranch: "main",
    pluginRoots: ["D:\\DeepSeek Work", "D:\\DeepSeek Work\\MyPlugins"],
    pluginPaths: ["D:\\DeepSeek Work\\dsh-gamebot-plugin"],
  }),
);

const result = await pluginStatus({ config });
console.log(result.report);
console.log("\ncounts:", JSON.stringify(result.counts));
