/**
 * dsh-skills-sync — keep local DeepSeek Harness user skills and a GitHub skills
 * repository in sync, from inside the conversation.
 *
 * Three tools:
 *   - `skills_sync_status`  read-only comparison of both sides
 *   - `skills_sync_push`    local skills → GitHub
 *   - `skills_sync_pull`    GitHub skills → local
 *
 * The plugin owns no service and no UI. It shells out to the user's own `git`,
 * so credentials, proxies and mirrors behave exactly as they do in a terminal.
 * A plain `apply` that never throws keeps a misconfigured row from taking the
 * profile's plugin tree down with it.
 */
import { normalizeConfig, pluginConfigOf, DEFAULT_REPO_URL } from "./lib/config.js";
import { diagnose, pull, push, status } from "./lib/sync.js";
import {
  pluginAutoSync,
  pluginDiagnose,
  pluginPush,
  pluginStatus,
} from "./lib/plugin-sync.js";

export const name = "dsh-skills-sync";

/**
 * `tools` is the only service this plugin needs, and every profile provides it,
 * so a hard dependency is safe here.
 */
export const inject = ["tools"];

const COMMON_NOTE =
  "Skills sync between the local DSH user skill directories and a GitHub repository. Local skills live one directory each (a `SKILL.md` inside); the repository holds the same layout at its root.";

const PLUGIN_NOTE =
  "One-way plugin publishing: local DSH plugin projects (`package.json` declaring `dsh.bundle.patch`) are uploaded to the MyPlugins repository. Nothing is ever pulled back, and nothing is deleted from the repository.";

/** How many times the startup run retries a temporarily failing repository. */
const STARTUP_RETRIES = 2;

/** Failures that clear on their own; anything else is reported immediately. */
const RETRYABLE_ERROR = /429|too many requests|502|503|504|connection (reset|timed out)|could not resolve host|server closed abruptly/i;

function text(value, fallback) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : fallback;
}

/**
 * Resolve the effective configuration once per call.
 *
 * The row config wins; the empty row falls back to the package defaults so a
 * profile that overrides only `repoUrl` still works.
 */
function configOf(rowConfig) {
  return normalizeConfig(rowConfig, { repoUrl: DEFAULT_REPO_URL, localRoots: ["~/.dsh/skills"] });
}

/** Turn an operation error into a result the model can act on. */
function failure(error) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    ok: false,
    report: [
      `Skills sync failed: ${message}`,
      "",
      "Common causes: the repository URL is wrong, the git credential helper for that host is not configured, or a mirror/proxy URL is unreachable.",
    ].join("\n"),
    counts: { push: 0, pull: 0, conflict: 0, inSync: 0, gone: 0 },
    skills: [],
    pushed: [],
    pulled: [],
    skipped: [],
  };
}

const reportOutput = (extra) => ({
  schema: {
    type: "object",
    additionalProperties: true,
    properties: {
      ok: { type: "boolean" },
      report: { type: "string" },
    },
    required: ["ok", "report"],
  },
  render(_args, value) {
    const report = typeof value?.report === "string" ? value.report : JSON.stringify(value, null, 2);
    return [{ type: "text", text: report }];
  },
  ...extra,
});

// The output schemas below stay permissive (`additionalProperties: true`) on
// purpose: the interesting content is the rendered report, and a schema that
// failed to validate would replace that report with a JSON parse error.
const statusDefinition = (getConfig) => ({
  name: "skills_sync_status",
  description:
    `${COMMON_NOTE} Reports, per skill, whether it is in sync, needs a push, needs a pull, or changed on both sides since the last sync. Read-only: it never writes to the repository or to the local skill directories. Run it before pushing or pulling.`,
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {},
  },
  output: reportOutput(),
  async execute() {
    try {
      const result = await status({ config: getConfig() });
      return { ok: true, ...result };
    } catch (error) {
      return failure(error);
    }
  },
});

const pushDefinition = (getConfig) => ({
  name: "skills_sync_push",
  description:
    `${COMMON_NOTE} Uploads local skills to the repository and commits them. Only skills that are new or changed locally are sent; skills that are already identical are left alone. A skill changed on both sides since the last sync is skipped unless force is true.`,
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      names: {
        type: "array",
        items: { type: "string" },
        description:
          "Skill directory names to push. Omit to push every skill that needs it. Names must exist locally.",
      },
      force: {
        type: "boolean",
        description:
          "Push skills whose local and GitHub copies both changed since the last sync, keeping the local version. Defaults to false, which skips and reports them.",
      },
      message: {
        type: "string",
        description: "Commit message. Defaults to a generated message naming the pushed skills.",
      },
    },
  },
  output: reportOutput(),
  async execute(args) {
    try {
      const result = await push({
        config: getConfig(),
        names: Array.isArray(args?.names) ? args.names.map(String) : [],
        force: args?.force === true,
        message: text(args?.message, ""),
      });
      return { ok: true, ...result };
    } catch (error) {
      return failure(error);
    }
  },
});

const pullDefinition = (getConfig) => ({
  name: "skills_sync_pull",
  description:
    `${COMMON_NOTE} Downloads skills from the repository into the first configured local skill directory, replacing any local copy. This is how to answer "does GitHub have a skill this machine does not": skills missing locally are pulled by default. A skill changed on both sides since the last sync is skipped unless force is true, and the local version is overwritten when forced.`,
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      names: {
        type: "array",
        items: { type: "string" },
        description:
          "Skill directory names to pull. Omit to pull every skill that is missing or newer on GitHub. Names must exist in the repository.",
      },
      force: {
        type: "boolean",
        description:
          "Overwrite local skills whose local and GitHub copies both changed since the last sync. Defaults to false, which skips and reports them.",
      },
    },
  },
  output: reportOutput(),
  async execute(args) {
    try {
      const result = await pull({
        config: getConfig(),
        names: Array.isArray(args?.names) ? args.names.map(String) : [],
        force: args?.force === true,
      });
      return { ok: true, ...result };
    } catch (error) {
      return failure(error);
    }
  },
});

const doctorDefinition = (getConfig) => ({
  name: "skills_sync_doctor",
  description:
    "Diagnose the skills and plugin sync setup: git availability, the configured repositories and branches, whether the cache clones and the local skill and plugin directories exist, and whether the auto-sync timer is running. Use it when a push or pull failed for a reason the report did not explain.",
  parameters: { type: "object", additionalProperties: false, properties: {} },
  output: reportOutput(),
  async execute() {
    try {
      const config = getConfig();
      const skills = await diagnose({ config });
      const plugins = pluginDiagnose({ config: pluginConfigOf(config) });
      return { ok: true, report: `${skills.report}\n\n--- plugins ---\n${plugins.report}` };
    } catch (error) {
      return failure(error);
    }
  },
});

/* ── plugin publishing tools ────────────────────────────────────────────── */

const pluginStatusDefinition = (getConfig) => ({
  name: "plugins_sync_status",
  description:
    `${PLUGIN_NOTE} Reports, per local plugin project, whether it is already published, needs publishing, or changed on GitHub since the last push. Plugins that exist on GitHub only are listed but never pulled. Read-only.`,
  parameters: { type: "object", additionalProperties: false, properties: {} },
  output: reportOutput(),
  async execute() {
    try {
      const result = await pluginStatus({ config: pluginConfigOf(getConfig()) });
      return { ok: true, ...result };
    } catch (error) {
      return failure(error);
    }
  },
});

const pluginPushDefinition = (getConfig) => ({
  name: "plugins_sync_push",
  description:
    `${PLUGIN_NOTE} Uploads local plugin projects and commits them. Only plugins that are new or changed locally are sent; unchanged and GitHub-only plugins are left alone. A plugin whose GitHub copy moved since the last push is skipped unless force is true.`,
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      names: {
        type: "array",
        items: { type: "string" },
        description:
          "Plugin directory names to publish. Omit to publish every plugin that needs it. Names must exist locally.",
      },
      force: {
        type: "boolean",
        description:
          "Publish plugins whose GitHub copy changed since the last push, keeping the local version. Defaults to false, which skips and reports them.",
      },
      message: {
        type: "string",
        description: "Commit message. Defaults to a generated message naming the published plugins.",
      },
    },
  },
  output: reportOutput(),
  async execute(args) {
    try {
      const result = await pluginPush({
        config: pluginConfigOf(getConfig()),
        names: Array.isArray(args?.names) ? args.names.map(String) : [],
        force: args?.force === true,
        message: text(args?.message, ""),
      });
      return { ok: true, ...result };
    } catch (error) {
      return failure(error);
    }
  },
});

export function apply(ctx, config) {
  // Never throw: a broken row must not fail the whole plugin tree.
  try {
    const getConfig = () => configOf(config);
    const register = (definition) => {
      const dispose = ctx.tools.register(definition);
      // `tools.register` hands back a bare disposer that is not owned by the
      // fiber; tying it to an effect is what removes the tool on unload.
      if (typeof ctx.effect === "function") ctx.effect(() => dispose, `dsh-skills-sync: ${definition.name}`);
    };
    const definitions = [
      statusDefinition,
      pushDefinition,
      pullDefinition,
      doctorDefinition,
      pluginStatusDefinition,
      pluginPushDefinition,
    ];
    for (const make of definitions) {
      try {
        register(make(getConfig));
      } catch (error) {
        console.error(`[dsh-skills-sync] cannot register a tool: ${String(error)}`);
      }
    }
    startStartupSync(ctx, getConfig);
    return undefined;
  } catch (error) {
    console.error(`[dsh-skills-sync] activation failed: ${String(error)}`);
    return undefined;
  }
}

/**
 * Publish once, shortly after startup.
 *
 * This runs once per activation and does not repeat. A repeating timer keeps
 * working in the background whether or not anything changed, which is noise for
 * a repository that only moves when the user edits something; the startup run
 * covers the real need — "the machine restarted, catch GitHub up".
 *
 * Only pushes are performed. A pull here would revert edits made while the
 * previous session was closed, and a force would overwrite someone else's
 * commit; both stay manual decisions.
 */
function startStartupSync(ctx, getConfig) {
  const auto = getConfig().autoSync;
  if (!auto.enabled) return;

  let stopped = false;
  let timer = null;

  const stop = () => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  const run = async (attempt = 1) => {
    timer = null;
    if (stopped) return;
    try {
      const config = getConfig();
      if (auto.plugins) {
        const result = await pluginAutoSync({ config: pluginConfigOf(config) });
        if (result !== null) {
          console.error(
            `[dsh-skills-sync] startup publish: ${result.pushed.join(", ")} (${result.commit})`,
          );
        }
      }
      if (auto.skills) {
        // Skills startup push is opt-in and never pulls, for the same reason.
        const result = await push({ config, names: [], force: false });
        if (result.pushed.length > 0) {
          console.error(`[dsh-skills-sync] startup skill push: ${result.pushed.join(", ")}`);
        }
      }
    } catch (error) {
      const message = String(error);
      // The startup run has no second chance, and a rate-limited mirror is the
      // most likely reason it fails. Retry once after a pause before giving up.
      if (attempt < STARTUP_RETRIES && RETRYABLE_ERROR.test(message)) {
        console.error(`[dsh-skills-sync] startup sync will retry: ${message}`);
        if (!stopped) {
          timer = setTimeout(() => void run(attempt + 1), 60_000);
          if (typeof timer.unref === "function") timer.unref();
        }
        return;
      }
      // A failed startup sync is a log line, never a crash and never a
      // user-facing interruption.
      console.error(`[dsh-skills-sync] startup sync skipped: ${message}`);
    }
  };

  timer = setTimeout(() => void run(), auto.startupDelaySeconds * 1000);
  // A pending timer must not keep the process alive on shutdown.
  if (typeof timer.unref === "function") timer.unref();

  if (typeof ctx.effect === "function") {
    ctx.effect(() => stop, "dsh-skills-sync: startup sync");
  }
}

export default { name, inject, apply };
