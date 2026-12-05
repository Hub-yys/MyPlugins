/**
 * GameBot host plugin: lets the agent see and operate a real game window.
 *
 * The plugin is deliberately a thin bridge. All perception, human-likeness and
 * safety logic stays in the Python package (`gamebot`), which owns the Win32
 * bindings, the Fitts-law motion model and the guard rails; this file only
 * registers tools and forwards requests. Two consequences matter:
 *
 * - the same bot can be driven by the CLI, a test script, or this plugin, and
 *   behaves identically in all three;
 * - a model-driven agent gets exactly the abilities a human has - look, move,
 *   click, type, wait - and no way to read game memory or inject values.
 *
 * Tools register as **plain definitions** through `ctx.tools.register` rather
 * than through `defineTool`: a profile-installed bundle must not import
 * `@deepseek-ai/*` runtime values other than the schema engine, because they are
 * not resolvable from the profile and change without notice. The trade-off is
 * that only `output.schema` is validated by the registry, so each tool validates
 * its own arguments - see `assertKnownKeys`.
 *
 * Every call runs through one long-lived Python process, so the human-likeness
 * model keeps its state. `dryRun` is on by default: installing the plugin must
 * never start moving a real mouse.
 *
 * @module @local/dsh-gamebot
 */

import z from '@deepseek-ai/schemastery'
import { BridgeProcess } from './bridge-client.js'
import { array, bool, choose, int, num, object, req, str } from './schema.js'

/** Stable Loader identity. */
export const name = 'gamebot'

/** Services used by the tools. */
export const inject = ['tools']

const HUMAN_PROFILES = ['casual', 'fast', 'careful']

/**
 * Configuration schema.
 *
 * Must be a real schemastery schema, not a plain object: the Loader recognises a
 * plugin's `Config` by the schemastery marker symbol (`Symbol.for('schemastery')`),
 * projects it into the settings page, and validates the row's `config` against
 * it. A plain object is accepted at import time and then reported as
 * `unsupported`, with the plugin never activating.
 *
 * `@deepseek-ai/schemastery` is the schema engine both sides use, so the marker
 * symbol and class identity line up; it is vendored under this bundle's
 * `node_modules` because a `link:`-installed bundle gets no dependency tree of
 * its own.
 */
export const Config = z.object({
  /** Python executable that has the `gamebot` package importable. */
  python: z.string().default(''),
  /** Working directory containing the `gamebot` package; empty uses the plugin's own. */
  cwd: z.string().default(''),
  /** Log input instead of sending it. Keep this on until a human is watching. */
  dryRun: z.boolean().default(true),
  /** Human-likeness profile: casual, fast or careful. */
  human: z.union(HUMAN_PROFILES).default('casual'),
  /** Hard ceiling on injected actions for the lifetime of one bridge process. */
  maxActions: z.number().default(2000),
})

/** Reject arguments the tool does not declare, naming the offending key. */
function assertKnownKeys(args, known, toolName) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error(`${toolName}: arguments must be an object`)
  }
  const unknown = Object.keys(args).filter((key) => !known.includes(key))
  if (unknown.length > 0) {
    throw new Error(`${toolName}: unknown ${unknown.length === 1 ? 'argument' : 'arguments'} `
      + `${unknown.map((k) => JSON.stringify(k)).join(', ')}; accepted: ${known.join(', ')}`)
  }
}

/** Coerce a model-supplied action object into the bridge's schema. */
function toAction(raw, toolName) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${toolName}: action must be an object`)
  }
  if (typeof raw.action !== 'string' || raw.action.length === 0) {
    throw new Error(`${toolName}: action.action must name one action`)
  }
  return raw
}

/** The five action shapes the bridge understands, as one descriptive string. */
const ACTION_SHAPES =
  'click {x,y} · double_click {x,y} · right_click {x,y} · move {x,y} · '
  + 'drag {x,y,to_x,to_y} · scroll {x,y,clicks} · key {keys} · hold {keys,seconds} · '
  + 'type {text} · wait {seconds}'

/**
 * Wrap a tool body so that no failure can escape as an uncaught exception.
 *
 * A tool body runs inside the Host process: an exception thrown outside the
 * returned promise, or a rejection the executor mishandles, can take down every
 * Session rather than failing one call. The executor does await `execute`, so a
 * plain rejection is safe - but an exception thrown while *building* the
 * arguments (argument validation, for example) happens before any await exists.
 * This wrapper makes that path a rejection too.
 */
function guarded(toolName, body) {
  return async function execute(args, exec) {
    try {
      return await body(args, exec)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`${toolName}: ${message}`)
    }
  }
}

/**
 * Register the GameBot tools.
 * @param ctx - the plugin's Cordis context.
 * @param config - validated plugin configuration.
 */
export function apply(ctx, config) {
  const log = (message) => {
    try {
      if (typeof ctx.logger?.info === 'function') ctx.logger.info(message)
      else console.error(`[gamebot] ${message}`)
    } catch {
      // logging must never be the reason a tool fails
    }
  }
  const bridge = new BridgeProcess({
    python: config.python,
    cwd: config.cwd,
    dryRun: config.dryRun,
  }, log)

  // One process per profile, disposed with the plugin: a stale bot must not keep
  // holding the mouse after the plugin is disabled.
  ctx.effect(() => () => { void bridge.dispose() })

  // ---------------------------------------------------------------- windows --
  ctx.tools.register({
    name: 'gamebot_windows',
    description:
      'List the desktop windows that can be targeted as a game, largest first. '
      + 'Use it to find the exact title to pass to gamebot_attach. '
      + 'Only visible windows are listed; system and background windows are filtered out.',
    parameters: object({}),
    output: {
      schema: object({
        windows: req(array(object({
          title: req(str('Window title.')),
          className: req(str('Win32 window class, useful when several windows share a title.')),
          width: req(int('Window width in pixels.')),
          height: req(int('Window height in pixels.')),
        }))),
      }),
      render: (_args, value) => [{
        type: 'text',
        text: value.windows.length === 0
          ? 'No targetable windows found.'
          : value.windows
            .map((w) => `- ${w.title} (${w.width}x${w.height}, class ${w.className})`)
            .join('\n'),
      }],
    },
    execute: guarded('gamebot_windows', async (args) => {
      assertKnownKeys(args ?? {}, [], 'gamebot_windows')
      await bridge.ensure()
      const { windows } = await bridge.request({ cmd: 'windows' })
      return {
        windows: windows.map((w) => ({
          title: w.title,
          className: w.class,
          width: w.rect.width,
          height: w.rect.height,
        })),
      }
    }),
  })

  // ----------------------------------------------------------------- attach --
  ctx.tools.register({
    name: 'gamebot_attach',
    description:
      'Attach the bot to one game window and return its geometry. '
      + 'Coordinates in every later call are pixels inside this window, origin top-left. '
      + 'Attaching again switches the target. '
      + 'The optional profile tells the reflex policy which colours mean "click me" and which '
      + 'mean "avoid"; without it gamebot_play can only click what it can identify by shape.',
    parameters: object({
      title: req(str('Window title substring, matched case-insensitively; the largest match wins.')),
      human: choose(HUMAN_PROFILES,
        'Human-likeness profile. fast is for throughput testing, careful reproduces a '
        + 'shaky-handed player.'),
      dryRun: bool('Log input instead of sending it. Set false only when a human is watching '
        + 'the screen.'),
      profile: object({
        name: str('Profile name, used to label reports.'),
        task: str('What the bot is trying to achieve, in one paragraph.'),
        controls: str('Control scheme description.'),
        hud: str('Where the important numbers are on screen.'),
        known_colors: object({
          goal: choose(['red', 'green', 'blue', 'yellow', 'cyan', 'magenta', 'white'],
            'Colour of things worth clicking.'),
          avoid: choose(['red', 'green', 'blue', 'yellow', 'cyan', 'magenta', 'white'],
            'Colour of things to keep away from.'),
        }),
        reflex: object({
          menu_buttons: array(object({
            label: req(str('Button name, for the log.')),
            x: req(num('Horizontal centre as a fraction of the client area, 0 to 1.')),
            y: req(num('Vertical centre as a fraction of the client area, 0 to 1.')),
          }), { description: 'Buttons to probe in order when no target colour is visible.' }),
        }),
      }, { description: 'Optional game profile; see docs/DETAIL.md for a full example.',
        additionalProperties: true }),
    }),
    output: {
      schema: object({
        title: req(str('Title of the attached window.')),
        width: req(int('Window width in pixels, including the title bar.')),
        height: req(int('Window height in pixels, including the title bar.')),
        clientWidth: req(int('Client-area width; game content is drawn inside this.')),
        clientHeight: req(int('Client-area height; game content is drawn inside this.')),
        dryRun: req(bool('Whether input is being logged rather than sent.')),
      }),
      render: (_args, value) => [{
        type: 'text',
        text: `Attached to "${value.title}" (${value.width}x${value.height} window, `
          + `${value.clientWidth}x${value.clientHeight} client area).`
          + (value.dryRun ? ' Dry-run: input is logged, not sent.' : ' Input is live.'),
      }],
    },
    execute: guarded('gamebot_attach', async (args) => {
      assertKnownKeys(args ?? {}, ['title', 'human', 'dryRun', 'profile'], 'gamebot_attach')
      if (typeof args?.title !== 'string' || args.title.trim() === '') {
        throw new Error('gamebot_attach: title must be a non-empty string')
      }
      if (args.human !== undefined && !HUMAN_PROFILES.includes(args.human)) {
        throw new Error(`gamebot_attach: human must be one of ${HUMAN_PROFILES.join(', ')}`)
      }
      await bridge.ensure()
      const res = await bridge.request({
        cmd: 'attach',
        title: args.title,
        human: args.human ?? config.human,
        dry_run: args.dryRun ?? config.dryRun,
        max_actions: config.maxActions,
        profile: args.profile,
      })
      return {
        title: res.title,
        width: res.rect.width,
        height: res.rect.height,
        clientWidth: res.client?.[0] ?? res.rect.width,
        clientHeight: res.client?.[1] ?? res.rect.height,
        dryRun: res.dry_run,
      }
    }),
  })

  // ---------------------------------------------------------------- observe --
  ctx.tools.register({
    name: 'gamebot_observe',
    description:
      'Screenshot the attached window and report what the bot can see: colour-keyed '
      + 'candidate targets with pixel coordinates, whether the frame is blank, and the '
      + 'dominant colours. Call it before acting and again after each action to verify the '
      + 'effect; pass a detection\'s x/y straight to gamebot_act.',
    parameters: object({
      save: bool('Write the screenshot to disk and report its path; defaults to true.'),
      tag: str('Filename stem for the saved screenshot; defaults to a timestamp.'),
    }),
    output: {
      schema: object({
        width: req(int('Frame width in pixels.')),
        height: req(int('Frame height in pixels.')),
        blank: req(bool('True when the frame is essentially one colour: wrong window, '
          + 'or an exclusive-fullscreen title that cannot be captured.')),
        screenshot: str('Path of the saved screenshot, when one was written.'),
        detections: req(array(object({
          label: req(str('What the bot thinks this is: goal, avoid, or button.')),
          color: req(str('The colour rule that matched.')),
          x: req(int('Centre x in window pixels; pass straight to gamebot_act.')),
          y: req(int('Centre y in window pixels; pass straight to gamebot_act.')),
          width: req(int('Bounding-box width in pixels.')),
          height: req(int('Bounding-box height in pixels.')),
        }))),
      }),
      render: (_args, value) => {
        const lines = [
          `Frame ${value.width}x${value.height}`
          + (value.blank ? ' (blank - wrong window, or an exclusive-fullscreen title?)' : '') + '.',
        ]
        if (value.detections.length === 0) {
          lines.push('No colour-keyed target detected; read the screenshot to find the UI.')
        } else {
          lines.push('Detected candidates:')
          for (const d of value.detections) {
            lines.push(`- ${d.label} (${d.color}) centred at (${d.x},${d.y}), ${d.width}x${d.height}px`)
          }
        }
        if (value.screenshot) lines.push(`Screenshot: ${value.screenshot}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    execute: guarded('gamebot_observe', async (args) => {
      assertKnownKeys(args ?? {}, ['save', 'tag'], 'gamebot_observe')
      await bridge.ensure()
      const res = await bridge.request({
        cmd: 'observe',
        save: args?.save ?? true,
        tag: args?.tag,
      })
      // Optional fields must be *absent*, not `undefined`: the Host validates the
      // returned value as lossless JSON, and `undefined` is not a JSON value.
      const value = {
        width: res.frame.width,
        height: res.frame.height,
        blank: res.blank,
        detections: res.detections.map((d) => ({
          label: d.label, color: d.color, x: d.x, y: d.y, width: d.w, height: d.h,
        })),
      }
      if (res.screenshot) value.screenshot = res.screenshot
      return value
    }),
  })

  // -------------------------------------------------------------------- act --
  ctx.tools.register({
    name: 'gamebot_act',
    description:
      'Perform one action in the attached window through the human-likeness model: the '
      + 'pointer travels a curved, eased path whose duration grows with distance and shrinks '
      + 'with target size (Fitts\' law), and every action carries a plausible reaction delay. '
      + 'The result reports how much of the screen changed, which is how you tell "the click '
      + 'worked" from "that control is dead". '
      + `Coordinates are pixels in the screenshot from gamebot_observe. Shapes: ${ACTION_SHAPES}.`,
    parameters: object({
      action: req(object({
        action: req(choose(['click', 'double_click', 'right_click', 'move', 'drag', 'scroll',
          'key', 'hold', 'type', 'wait'], 'What to do.')),
        x: int('Target x in window pixels.'),
        y: int('Target y in window pixels.'),
        to_x: int('Drag end x, for drag.'),
        to_y: int('Drag end y, for drag.'),
        keys: array(str(), { description: 'Key names for key/hold, e.g. ["ctrl","s"] or ["space"].' }),
        key: str('Single key name; a "ctrl+s" chord is split automatically.'),
        text: str('Text for type.'),
        seconds: num('Duration for wait/hold, 0 to 30.'),
        clicks: int('Wheel notches for scroll; positive scrolls down.'),
        note: str('One short sentence about what you see and why.'),
      }, { additionalProperties: true })),
    }),
    output: {
      schema: object({
        result: req(str('What happened, in words.')),
        changed: req(bool('Whether the screen visibly changed.')),
        changedPercent: num('Share of pixels that changed.'),
      }),
      render: (_args, value) => [{
        type: 'text',
        text: value.changedPercent === undefined
          ? value.result
          : `${value.result}; ${value.changedPercent}% of pixels changed`
            + (value.changed ? '' : ' (no visible effect - likely a dead control or missing feedback)'),
      }],
    },
    execute: guarded('gamebot_act', async (args) => {
      assertKnownKeys(args ?? {}, ['action'], 'gamebot_act')
      const action = toAction(args?.action, 'gamebot_act')
      await bridge.ensure()
      const res = await bridge.request({ cmd: 'act', action }, 180_000)
      if (res.ok === false) {
        return { result: res.result ?? 'action skipped; the window moved', changed: false }
      }
      const value = { result: res.result ?? 'done', changed: res.changed ?? false }
      // `undefined` is not a JSON value: omit the field instead of setting it.
      if (typeof res.changed_pct === 'number') value.changedPercent = res.changed_pct
      return value
    }),
  })

  // ------------------------------------------------------------------- play --
  ctx.tools.register({
    name: 'gamebot_play',
    description:
      'Let the deterministic reflex policy play several steps in the attached window and '
      + 'return what it did plus how the screen reacted each time. Use it to exercise a game '
      + 'quickly without spending a model call per action; use gamebot_observe and gamebot_act '
      + 'when you need judgement about what you are looking at.',
    parameters: object({
      steps: int('Maximum actions to perform, 1 to 200; defaults to 10.'),
      seconds: num('Wall-clock budget in seconds; defaults to 60.'),
    }),
    output: {
      schema: object({
        stepsRun: req(int('How many steps actually ran.')),
        actionsTotal: req(int('Actions performed since the window was attached.')),
        log: req(array(object({
          step: req(int('Step number.')),
          action: req(str('What was attempted.')),
          changedPercent: num('Share of pixels that changed afterwards.'),
        }))),
      }),
      render: (_args, value) => [{
        type: 'text',
        text: `Ran ${value.stepsRun} steps (${value.actionsTotal} actions total this session).\n`
          + value.log.map((entry) => `  ${entry.step}. ${entry.action}`
            + (entry.changedPercent === undefined ? '' : ` -> ${entry.changedPercent}% changed`))
            .join('\n'),
      }],
    },
    execute: guarded('gamebot_play', async (args) => {
      assertKnownKeys(args ?? {}, ['steps', 'seconds'], 'gamebot_play')
      await bridge.ensure()
      const res = await bridge.request({
        cmd: 'play',
        steps: args?.steps ?? 10,
        seconds: args?.seconds ?? 60,
      }, 600_000)
      return {
        stepsRun: res.steps_run,
        actionsTotal: res.actions_total,
        log: res.log.map((entry) => {
          const row = {
            step: entry.step,
            action: entry.error ?? String(entry.action?.action ?? entry.action ?? 'unknown'),
          }
          // same rule as above: omit rather than emit `undefined`
          if (typeof entry.changed_pct === 'number') row.changedPercent = entry.changed_pct
          return row
        }),
      }
    }),
  })
}
