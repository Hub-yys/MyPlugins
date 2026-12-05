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
import { normalizeConfig, DEFAULT_REPO_URL } from "./lib/config.js";
import { diagnose, pull, push, status } from "./lib/sync.js";

export const name = "dsh-skills-sync";

/**
 * `tools` is the only service this plugin needs, and every profile provides it,
 * so a hard dependency is safe here.
 */
export const inject = ["tools"];

const COMMON_NOTE =
  "Skills sync between the local DSH user skill directories and a GitHub repository. Local skills live one directory each (a `SKILL.md` inside); the repository holds the same layout at its root.";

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
    "Diagnose the skills sync setup: git availability, the configured repository and branch, whether the cache clone and the local skill directories exist, and whether the cache clone has uncommitted leftovers. Use it when a push or pull failed for a reason the report did not explain.",
  parameters: { type: "object", additionalProperties: false, properties: {} },
  output: reportOutput(),
  async execute() {
    try {
      const { report } = await diagnose({ config: getConfig() });
      return { ok: true, report };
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
    for (const make of [statusDefinition, pushDefinition, pullDefinition, doctorDefinition]) {
      try {
        register(make(getConfig));
      } catch (error) {
        console.error(`[dsh-skills-sync] cannot register a tool: ${String(error)}`);
      }
    }
    return undefined;
  } catch (error) {
    console.error(`[dsh-skills-sync] activation failed: ${String(error)}`);
    return undefined;
  }
}

export default { name, inject, apply };
