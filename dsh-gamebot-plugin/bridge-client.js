/**
 * Managed child process speaking newline-delimited JSON with `gamebot bridge`.
 *
 * One long-lived process serves every tool call, so the bot's human-likeness
 * model keeps its RNG, fatigue clock and cursor history across calls. A process
 * per call would make every gesture identical and reset the safety budget - the
 * two things that make the bot useful as a tester.
 *
 * ## Failure containment
 *
 * This module runs **inside the Harness Host process**. An unhandled `'error'`
 * event from `child_process.spawn` is an `uncaughtException`, which terminates
 * the whole Host - every open Session, not just the failing tool call. Three
 * rules follow and are not optional:
 *
 * 1. every child gets an `'error'` listener before anything else is attached;
 * 2. a listener that survives a failed start is removed again, so a later
 *    `exit` does not double-settle the same promises;
 * 3. `ensure()` never throws synchronously - it rejects, and callers turn that
 *    into a normal tool error the model can read and retry.
 *
 * @module @local/dsh-gamebot/bridge-client
 */

import { spawn, execFileSync } from 'node:child_process'
import { createInterface } from 'node:readline'

/** Raised when the bridge cannot serve a request. */
export class BridgeError extends Error {}

/** Interpreters to try, in order, when `python` config is empty. */
const PYTHON_CANDIDATES = ['python', 'py', 'python3']

/**
 * Resolve one interpreter that actually runs **and** can import the bot.
 *
 * Two traps on Windows make "just use `python`" wrong:
 *
 * 1. `WindowsApps\python.exe` is a zero-byte Store stub that fails with ENOENT,
 *    so a working `python` command does not imply a working Python;
 * 2. an unrelated Python on PATH usually lacks numpy/Pillow, so the bridge
 *    starts and then dies with `ModuleNotFoundError` on the first import.
 *
 * The probe therefore checks the *capability the bridge needs* - importing both
 * packages and `gamebot` itself - rather than a version banner, and reports every
 * candidate it rejected so the user can fix `python` in the plugin settings
 * instead of guessing.
 *
 * @param preferred - explicit interpreter from config, probed first.
 * @param cwd - directory the bridge will run in; `gamebot` must be importable.
 * @returns `{ command, banner, tried }` for the first working interpreter.
 * @throws BridgeError naming each rejected candidate and why.
 */
function probePython(preferred, cwd) {
  const tried = []
  const candidates = [...(preferred ? [preferred] : []), ...PYTHON_CANDIDATES]
  const probe = 'import numpy, PIL, gamebot; print(gamebot.__version__)'
  for (const candidate of candidates) {
    try {
      const out = execFileSync(candidate, ['-c', probe], {
        encoding: 'utf8', timeout: 20_000, windowsHide: true, cwd: cwd || process.cwd(),
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim()
      return { command: candidate, banner: `gamebot ${out}`, tried }
    } catch (error) {
      const reason = (error.stderr ? String(error.stderr).trim().split('\n').pop() : '')
        || error.code || error.message
      tried.push(`${candidate} -> ${reason}`)
    }
  }
  throw new BridgeError(
    'no Python interpreter can run the gamebot bridge. Set the "python" plugin '
    + 'option to an absolute python.exe that has numpy and Pillow installed, and '
    + `point "cwd" at the gamebot package. Tried: ${tried.join('; ')}`,
  )
}

export class BridgeProcess {
  #child = null
  #pending = new Map()
  #nextId = 1
  #log
  #python = null
  #starting = null

  constructor(options, log) {
    this.options = options
    this.#log = log
  }

  /** Start the process if it is not already running. Rejects rather than throwing. */
  async ensure() {
    if (this.#child && this.#child.exitCode === null) return
    // Concurrent tool calls share one start; without this, two calls could spawn
    // two bridges and the second would silently orphan the first.
    if (this.#starting) return this.#starting
    this.#starting = this.#start().finally(() => { this.#starting = null })
    return this.#starting
  }

  async #start() {
    const { python, cwd, dryRun } = this.options
    if (!this.#python) {
      this.#python = probePython(python, cwd)
      this.#log(`using ${this.#python.banner} from ${this.#python.command}`)
      for (const rejection of this.#python.tried) this.#log(`  skipped ${rejection}`)
    }
    const args = ['-m', 'gamebot', 'bridge']
    if (dryRun) args.push('--dry-run')
    this.#log(`starting ${this.#python.command} ${args.join(' ')} in ${cwd || process.cwd()}`)

    const child = spawn(this.#python.command, args, {
      cwd: cwd || process.cwd(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
    })
    this.#child = child

    // The listener that keeps a failed spawn from killing the Host. Registered
    // before any other work so a same-tick ENOENT cannot escape.
    child.on('error', (error) => {
      this.#log(`bridge spawn failed: ${error.code ?? error.message}`)
      this.#fail(error)
    })
    child.stderr.on('error', () => {})   // a closed stderr must not crash us
    child.stdin.on('error', () => {})    // writing to a dead process likewise

    const lines = createInterface({ input: child.stdout })
    lines.on('line', (line) => this.#onLine(line))
    child.stderr.on('data', (buf) => {
      for (const line of String(buf).split('\n')) {
        if (line.trim()) this.#log(`[bridge] ${line.trim()}`)
      }
    })
    child.on('exit', (code, signal) => {
      this.#log(`bridge exited (code ${code}${signal ? `, ${signal}` : ''})`)
      this.#fail(new BridgeError(
        `gamebot bridge exited (code ${code}${signal ? `, ${signal}` : ''})`,
      ))
    })

    try {
      const pong = await this.request({ cmd: 'ping' }, 30_000)
      this.#log(`bridge ready (pid ${pong.pid})`)
    } catch (error) {
      // The process is unusable; drop it so the next call starts a fresh one and
      // this failure stays with this call only.
      this.#fail(error)
      throw error
    }
  }

  /** Settle every in-flight request with `failure` and forget the child. */
  #fail(failure) {
    for (const [, entry] of this.#pending) entry.reject(failure)
    this.#pending.clear()
    if (this.#child) {
      this.#child.removeAllListeners('exit')
      this.#child = null
    }
  }

  #onLine(line) {
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      this.#log(`[bridge] unparsable line: ${line.slice(0, 200)}`)
      return
    }
    const entry = this.#pending.get(msg.id)
    if (!entry) return
    this.#pending.delete(msg.id)
    if (msg.ok) entry.resolve(msg.result)
    else entry.reject(new BridgeError(msg.error || 'bridge request failed'))
  }

  /** Send one request and await its reply. */
  request(payload, timeoutMs = 120_000) {
    const child = this.#child
    if (!child || child.exitCode !== null) {
      return Promise.reject(new BridgeError('bridge is not running'))
    }
    const id = this.#nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        reject(new BridgeError(`bridge request timed out after ${timeoutMs} ms`))
      }, timeoutMs)
      this.#pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value) },
        reject: (error) => { clearTimeout(timer); reject(error) },
      })
      try {
        child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`)
      } catch (error) {
        this.#pending.delete(id)
        clearTimeout(timer)
        reject(new BridgeError(`bridge write failed: ${error.message}`))
      }
    })
  }

  /** Stop the bot and the process. Safe to call repeatedly, never throws. */
  async dispose() {
    const child = this.#child
    if (!child || child.exitCode !== null) return
    try {
      await this.request({ cmd: 'quit' }, 5_000)
    } catch {
      // quitting is best effort: the process may already be gone
    }
    try {
      child.kill()
    } catch {
      // already dead
    }
    this.#fail(new BridgeError('bridge disposed'))
  }
}
