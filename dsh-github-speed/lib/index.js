/**
 * dsh-github-speed — Host half (Node / Cordis).
 *
 * WHY THIS EXISTS
 *
 * "GitHub is slow" is too coarse to act on. Measured on the machine this plugin
 * was written for (HEAD latency, 2026-10-27):
 *
 *   api.github.com                    154 ms   ← already fast
 *   github.com                        823 ms
 *   codeload.github.com              1205 ms
 *   raw.githubusercontent.com        8026 ms   ← the pain
 *   objects.githubusercontent.com    8018 ms   ← the pain
 *
 * A 20 KB raw file took 11.1 s direct versus 0.9–1.5 s through a mirror, and a
 * 1 MB release asset timed out direct but landed in 4.9 s through one.
 *
 * So the unit of decision is the GITHUB SERVICE, not the hostname "GitHub".
 * Proxying everything would drag the already-fast API and the git ref
 * advertisement through a relay that only helps two of the four.
 *
 * THE ONE INVARIANT
 *
 * Acceleration must never make a request slower or fail it. Every path here
 * falls back to the caller's own `fetch` untouched: an unusable mirror, a probe
 * that has not finished, an exception anywhere in the wrapper. A performance
 * optimisation that can break a request is a bug.
 *
 * @module dsh-github-speed
 */

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

// `@deepseek-ai/schemastery` is a peer dependency. It is imported through
// `createRequire` inside a guard purely so this module can also be loaded
// outside a DSH host (tests, plain Node). When present — the normal case — the
// settings card works exactly as usual.
const z = (() => {
  try {
    return createRequire(import.meta.url)('@deepseek-ai/schemastery')
  } catch {
    return undefined
  }
})()

/** Stable Cordis plugin name. */
export const name = 'dsh-github-speed'

/** Required services: none at mount time; `webServer` is injected optionally. */
export const inject = []

/** Route namespace. */
const ROUTE_PREFIX = '/plugins/dsh-github-speed'

const STATUS_ROUTE = `${ROUTE_PREFIX}/status`
const PROBE_ROUTE = `${ROUTE_PREFIX}/probe`
const RESOLVE_ROUTE = `${ROUTE_PREFIX}/resolve`
const ENABLED_ROUTE = `${ROUTE_PREFIX}/enabled`
const DIAGNOSE_ROUTE = `${ROUTE_PREFIX}/diagnose`

//#region service classes

/**
 * The four GitHub services, each with its own route order.
 *
 * `api` is deliberately absent from every mirror list: it measured 154 ms
 * direct, so a relay could only add latency and a failure mode.
 */
export const SERVICE_CLASSES = Object.freeze({
  RAW: 'raw',
  RELEASE: 'release',
  GIT: 'git',
  API: 'api',
})

/** Hosts that only ever serve one kind of content. */
const HOST_SERVICE = Object.freeze({
  'raw.githubusercontent.com': SERVICE_CLASSES.RAW,
  'objects.githubusercontent.com': SERVICE_CLASSES.RELEASE,
  'codeload.github.com': SERVICE_CLASSES.GIT,
  'api.github.com': SERVICE_CLASSES.API,
  'gist.githubusercontent.com': SERVICE_CLASSES.RAW,
})

/**
 * Classify a URL into a service class, or `undefined` for "not GitHub, leave it
 * alone".
 *
 * Path rules describe the URLs callers actually construct; the
 * objects.githubusercontent.com redirect is covered by the host table.
 *
 * @param {URL} url - parsed request URL.
 * @returns {string|undefined}
 */
export function classifyUrl(url) {
  if (!(url instanceof URL)) return undefined
  const host = url.hostname.toLowerCase()
  const byHost = HOST_SERVICE[host]
  if (byHost !== undefined) return byHost
  if (host !== 'github.com' && host !== 'www.github.com') return undefined
  const path = url.pathname
  if (path.includes('/releases/download/')) return SERVICE_CLASSES.RELEASE
  if (path.includes('/archive/') || path.endsWith('.git')) return SERVICE_CLASSES.GIT
  if (path.includes('/raw/')) return SERVICE_CLASSES.RAW
  return undefined
}

//#endregion

//#region mirrors

/**
 * Built-in mirrors, each measured before being listed.
 *
 * Only entries that answered 200 are here. Several widely-cited mirrors were
 * measured and are deliberately absent because they do not resolve or time out
 * on this network: `ghproxy.net`, `mirror.ghproxy.com`, `hub.fastgit.org`,
 * `ghp.ci`, `gh.llkk.cc`. Listing a dead mirror costs every request a timeout
 * before falling back — slower than not having the plugin at all.
 */
export const MIRRORS = Object.freeze([
  Object.freeze({
    id: 'ghfast',
    label: 'ghfast.top',
    prefix: 'https://ghfast.top/',
    services: Object.freeze([SERVICE_CLASSES.RAW, SERVICE_CLASSES.RELEASE, SERVICE_CLASSES.GIT]),
    // Measured: best large-file throughput (191–232 KB/s on a 1 MB asset).
    note: 'large files',
  }),
  Object.freeze({
    id: 'ghproxy',
    label: 'gh-proxy.com',
    prefix: 'https://gh-proxy.com/',
    services: Object.freeze([SERVICE_CLASSES.RAW, SERVICE_CLASSES.RELEASE, SERVICE_CLASSES.GIT]),
    // Measured: fastest small raw files (0.9 s) but slow on 1 MB (14 s).
    note: 'small files',
  }),
  Object.freeze({
    id: 'jsdelivr',
    label: 'jsdelivr',
    prefix: null,
    services: Object.freeze([SERVICE_CLASSES.RAW]),
    transform: 'jsdelivr',
    // Serves raw repo content only; cannot touch release assets.
    note: 'raw only, CDN-cached',
  }),
])

const MIRROR_BY_ID = new Map(MIRRORS.map((mirror) => [mirror.id, mirror]))

/**
 * Rewrite one URL for one mirror, or `undefined` when that mirror cannot serve
 * this URL (e.g. jsdelivr and a release asset).
 *
 * @param {URL} url - the original GitHub URL.
 * @param {object} mirror - a MIRRORS entry.
 * @returns {string|undefined}
 */
export function rewriteForMirror(url, mirror) {
  if (mirror === undefined || mirror === null) return undefined
  if (!Array.isArray(mirror.services) || !mirror.services.includes(classifyUrl(url))) return undefined

  if (mirror.transform === 'jsdelivr') {
    // https://raw.githubusercontent.com/<o>/<r>/<ref>/<path>
    //   → https://cdn.jsdelivr.net/gh/<o>/<r>@<ref>/<path>
    if (url.hostname.toLowerCase() !== 'raw.githubusercontent.com') return undefined
    const parts = url.pathname.replace(/^\/+/, '').split('/')
    if (parts.length < 4) return undefined
    const [owner, repo, ref, ...rest] = parts
    if (owner === '' || repo === '' || ref === '') return undefined
    return `https://cdn.jsdelivr.net/gh/${owner}/${repo}@${ref}/${rest.join('/')}${url.search}`
  }

  if (typeof mirror.prefix !== 'string' || mirror.prefix === '') return undefined
  // The prefix style receives the complete destination URL in its path.
  return mirror.prefix + url.href
}

/**
 * Build the ordered candidate list for one URL.
 *
 * The result ALWAYS ends with the original URL (unless direct-first), so a
 * caller can iterate and be guaranteed a direct attempt exists.
 *
 * @param {URL} url - original URL.
 * @param {string[]} mirrorIds - ranked mirror ids for this service class.
 * @param {boolean} directFirst - `git` measured fastest direct.
 * @returns {{ chain: string[], mirrors: string[], directFirst: boolean }}
 */
export function buildChain(url, mirrorIds, directFirst) {
  const mirrors = []
  for (const id of mirrorIds) {
    const mirror = MIRROR_BY_ID.get(id)
    if (mirror === undefined) continue
    const rewritten = rewriteForMirror(url, mirror)
    if (rewritten === undefined) continue
    if (rewritten === url.href) continue
    mirrors.push({ mirror, url: rewritten })
  }
  const direct = { mirror: null, url: url.href }
  const ordered = directFirst === true ? [direct, ...mirrors] : [...mirrors, direct]
  return {
    chain: ordered.map((entry) => entry.url),
    mirrors: ordered.filter((entry) => entry.mirror !== null).map((entry) => entry.mirror.id),
    directFirst: directFirst === true,
  }
}

//#endregion

//#region probing and ranking

/**
 * Ranking cache: one record per service class.
 * `order` is mirror ids, fastest first; absent means "use the built-in order".
 */
const ranking = new Map()
/** Single in-flight probe, so a burst of requests cannot stampede it. */
let probeInflight = null

/** Order used before the first measurement completes. */
function builtInOrder(serviceClass) {
  switch (serviceClass) {
    case SERVICE_CLASSES.RAW:
      // Measured fastest first for small raw content.
      return ['ghproxy', 'jsdelivr', 'ghfast']
    case SERVICE_CLASSES.RELEASE:
      // Measured fastest first for large assets; jsdelivr cannot serve these.
      return ['ghfast', 'ghproxy']
    case SERVICE_CLASSES.GIT:
      // Direct measured fastest; mirrors are a fallback for large repos only.
      return ['ghproxy', 'ghfast']
    default:
      return []
  }
}

const PROBE_TIMEOUT_MS = 8000
/** How much of a probe response to read before declaring the mirror healthy. */
const PROBE_BYTES = 131072

/**
 * Probe targets per service class. A 404 here would mis-rank every mirror, so
 * both were verified present on 2026-10-27.
 */
const PROBE_TARGETS = Object.freeze({
  [SERVICE_CLASSES.RAW]: (mirror) => rewriteForMirror(
    new URL('https://raw.githubusercontent.com/github/gitignore/main/Node.gitignore'),
    mirror,
  ),
  [SERVICE_CLASSES.RELEASE]: (mirror) => rewriteForMirror(
    new URL('https://github.com/jqlang/jq/releases/download/jq-1.8.2/jq-win64.exe'),
    mirror,
  ),
})

/** Direct-visit probe targets, so the baseline is the same request shape. */
const DIRECT_PROBE_TARGETS = Object.freeze({
  [SERVICE_CLASSES.RAW]: 'https://raw.githubusercontent.com/github/gitignore/main/Node.gitignore',
  [SERVICE_CLASSES.RELEASE]: 'https://github.com/jqlang/jq/releases/download/jq-1.8.2/jq-win64.exe',
})

/**
 * One timed probe: fetch `url` and read a bounded prefix.
 *
 * Reading a bounded prefix rather than the whole body is what makes this
 * affordable: a 1 MB asset is sampled at 128 KB, enough to tell 200 KB/s from
 * 60 KB/s without paying for the full download.
 *
 * @returns {Promise<{ ok: boolean, ms: number, bytes: number, status?: number, error?: string }>}
 */
async function timedProbe(url) {
  const started = Date.now()
  let response
  try {
    response = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      headers: { accept: '*/*' },
    })
  } catch (error) {
    return { ok: false, ms: Date.now() - started, bytes: 0, error: error?.name ?? 'fetch-failed' }
  }
  if (!response.ok) {
    try { await response.body?.cancel() } catch { /* nothing to release */ }
    return { ok: false, ms: Date.now() - started, bytes: 0, status: response.status, error: `http-${response.status}` }
  }
  let bytes = 0
  try {
    if (response.body !== null) {
      const reader = response.body.getReader()
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done === true) break
        bytes += chunk.value?.byteLength ?? 0
        if (bytes >= PROBE_BYTES) {
          try { await reader.cancel() } catch { /* already closed */ }
          break
        }
      }
    }
  } catch { /* a truncated body still proves reachability; keep the count */ }
  const ms = Date.now() - started
  return { ok: bytes > 0, ms, bytes, error: bytes > 0 ? undefined : 'empty-body' }
}

/**
 * Measure every mirror, per service class.
 *
 * Ranking rule: throughput (`bytes / ms`), not latency. The measured spread
 * between two healthy mirrors was 60–232 KB/s while their latency differed by
 * only ~300 ms, so throughput is the property that predicts a download.
 *
 * @param {object} config - live config.
 * @returns {Promise<Map<string, object>>}
 */
async function probeAll(config) {
  const results = new Map()
  const overrides = config.mirrorOrder ?? {}

  for (const serviceClass of [SERVICE_CLASSES.RAW, SERVICE_CLASSES.RELEASE, SERVICE_CLASSES.GIT]) {
    const candidates = MIRRORS.filter((mirror) => mirror.services.includes(serviceClass))

    // A user-supplied order wins outright: they may know a mirror this process
    // cannot reach (corporate proxy, different region).
    const override = Array.isArray(overrides[serviceClass]) ? overrides[serviceClass] : []
    if (override.length > 0) {
      results.set(serviceClass, {
        order: override.filter((id) => MIRROR_BY_ID.has(id)),
        atMs: Date.now(),
        measured: false,
        source: 'override',
      })
      continue
    }

    // `git` is not probed: its cheapest healthy path is direct, and probing
    // would spend a clone's worth of metadata for a ranking that never
    // reorders ahead of direct anyway.
    if (serviceClass === SERVICE_CLASSES.GIT || candidates.length === 0) {
      results.set(serviceClass, {
        order: builtInOrder(serviceClass),
        atMs: Date.now(),
        measured: false,
        source: 'builtin',
      })
      continue
    }

    const probe = PROBE_TARGETS[serviceClass]
    const samples = await Promise.all(candidates.map(async (mirror) => {
      const url = typeof probe === 'function' ? probe(mirror) : undefined
      if (typeof url !== 'string') {
        return { id: mirror.id, ok: false, throughput: 0, ms: 0, bytes: 0, error: 'unsupported-by-mirror' }
      }
      const measured = await timedProbe(url)
      const throughput = measured.ok ? measured.bytes / Math.max(1, measured.ms) : 0
      return {
        id: mirror.id,
        ok: measured.ok,
        throughput,
        ms: measured.ms,
        bytes: measured.bytes,
        ...measured.error === undefined ? {} : { error: measured.error },
      }
    }))

    // Rank by the metric that actually predicts this service's cost.
    //
    // Measured lesson: raw files in the wild are small (the candidates tried
    // were 0.9–43 KB). For those, the whole body arrives within one round trip,
    // so `bytes / ms` ranks the mirrors by NOISE — the first live run reported
    // every raw mirror at "2 KB/s" and ordered them by chance. Latency is the
    // meaningful property for a small object; throughput only starts to matter
    // once the body is large enough to require multiple round trips, which is
    // the release case (a 1 MB asset, measured 111–232 KB/s).
    //
    // So: release sorts by throughput, raw sorts by latency. Both keep healthy
    // mirrors ahead of failing ones.
    const healthy = samples
      .filter((sample) => sample.ok)
      .sort((a, b) => (serviceClass === SERVICE_CLASSES.RELEASE
        ? b.throughput - a.throughput
        : a.ms - b.ms))
    const fallen = samples.filter((sample) => !sample.ok)
    const order = [...healthy, ...fallen].map((sample) => sample.id)

    // A direct baseline so the UI can say something honest about the gain.
    let baseline = null
    const directTarget = DIRECT_PROBE_TARGETS[serviceClass]
    if (typeof directTarget === 'string') {
      const measured = await timedProbe(directTarget)
      baseline = measured.ok
        ? { ok: true, ms: measured.ms, bytes: measured.bytes, throughput: measured.bytes / Math.max(1, measured.ms) }
        : { ok: false, ms: measured.ms, bytes: measured.bytes, error: measured.error }
    }

    results.set(serviceClass, { order, atMs: Date.now(), measured: true, samples, baseline, source: 'probe' })
  }

  for (const [serviceClass, record] of results) ranking.set(serviceClass, record)
  return results
}

/**
 * Start (or reuse) a background measurement. Never rejects: a failed probe
 * leaves the previous ranking in place and requests keep flowing.
 *
 * @returns {Promise<void>}
 */
function ensureProbe(config) {
  if (probeInflight !== null) return probeInflight
  probeInflight = probeAll(config)
    .catch(() => { /* keep the previous ranking */ })
    .finally(() => { probeInflight = null })
  return probeInflight
}

/**
 * Ranking for one service class, honouring the TTL.
 *
 * A cache miss or stale entry triggers a background refresh — but ONLY when the
 * user has left measurement enabled (`probeOnStart`). Treating a lazy refresh as
 * unconditional would silently override that setting: a user who turned
 * measurement off would still see probe traffic on their first request, which is
 * exactly what they asked not to happen. With measurement off, the built-in
 * order (and any manual override) is used for the life of the process.
 */
function rankingFor(serviceClass, config) {
  const cached = ranking.get(serviceClass)
  const ttl = refreshMsOf(config)
  if (cached !== undefined && Date.now() - cached.atMs < ttl) return cached
  // Stale or absent: refresh in the background, answer with what we have.
  if (config.probeOnStart !== false) void ensureProbe(config)
  return cached ?? { order: builtInOrder(serviceClass), atMs: 0, measured: false, source: 'builtin' }
}

//#endregion

//#region fetch rewriting

/**
 * Whether a request may be rewritten to a mirror.
 *
 * Deliberately narrow — anything that could change meaning is left alone:
 *
 * - GET/HEAD only: a mirror relays reads; replaying a write through it would
 *   be a correctness bug, not an optimisation;
 * - never with `Authorization` or `Cookie`: a mirror must not be handed a
 *   credential it cannot validate;
 * - never with `integrity`: a rewritten body would fail its own hash.
 *
 * A `Range` header IS allowed: mirrors answered 206 correctly in testing, and
 * refusing ranges would disable resumption for large files.
 *
 * @returns {boolean}
 */
function isRewritable(request) {
  const method = (request.method ?? 'GET').toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') return false
  const headers = request.headers
  if (headers !== undefined && headers !== null && typeof headers.has === 'function') {
    if (headers.has('authorization')) return false
    if (headers.has('cookie')) return false
    if (headers.has('integrity')) return false
  }
  return true
}

/** Build a usable URL from whatever the caller passed to fetch. */
function urlOf(input) {
  try {
    if (input instanceof URL) return new URL(input.href)
    if (typeof input === 'string') return new URL(input)
    if (input !== null && typeof input === 'object' && typeof input.url === 'string') {
      return new URL(input.url)
    }
  } catch { /* not a URL we can parse */ }
  return undefined
}

/**
 * Wrap `globalThis.fetch` so accelerated requests try mirrors first and the
 * original request last.
 *
 * THE CONTRACT: for every input, either the original `fetch` is called with the
 * original arguments (no rewrite, or every mirror failed), or a mirror response
 * is returned. It never throws where the original would not have thrown, and it
 * never returns a non-Response.
 *
 * @param {() => object} configAccessor - returns the live config.
 * @param {object} counters - mutable counters reported by /status.
 * @returns {{ dispose: () => void, installed: boolean }}
 */
function installFetchRewriter(configAccessor, counters) {
  const original = globalThis.fetch
  if (typeof original !== 'function') return { dispose: () => {}, installed: false }
  // Idempotent: never double-wrap if the plugin is reloaded.
  if (original.__dshGithubSpeed === true) return { dispose: () => {}, installed: true, alreadyWrapped: true }

  const wrapped = async function dshGithubSpeedFetch(input, init) {
    let request
    try {
      request = new Request(input, init)
    } catch {
      // Let the original produce its own error for malformed input.
      return original(input, init)
    }

    let config
    try {
      config = configAccessor()
    } catch {
      return original(input, init)
    }
    if (config.enabled === false) return original(input, init)

    const url = urlOf(request)
    if (url === undefined) return original(input, init)

    const serviceClass = classifyUrl(url)
    if (serviceClass === undefined) return original(input, init)
    // `api` is measured fast; a relay can only hurt it.
    if (serviceClass === SERVICE_CLASSES.API) return original(input, init)
    if (!isRewritable(request)) return original(input, init)

    const order = rankingFor(serviceClass, config).order
    const directFirst = serviceClass === SERVICE_CLASSES.GIT
    const { chain } = buildChain(url, order, directFirst)

    for (const target of chain) {
      const isDirect = target === url.href
      const started = Date.now()
      try {
        const attempt = new Request(target, request)
        const response = await original(attempt)
        if (response.ok) {
          if (!isDirect) {
            counters.mirrorHits += 1
            counters.byService[serviceClass] = (counters.byService[serviceClass] ?? 0) + 1
            counters.estimatedSavedMs += estimateSavedMs(serviceClass, Date.now() - started)
          }
          return response
        }
        if (isDirect) return response
        // A non-OK mirror answer is not authoritative: it may be rate-limited
        // or lack the object. Fall through to the next candidate.
        counters.mirrorRejects += 1
      } catch (error) {
        if (isDirect) throw error
        // Mirror transport failure: fall through. The chain's last step is
        // direct, so this can never become a request failure.
        counters.mirrorErrors += 1
      }
    }

    // Unreachable (the chain always ends direct), kept as a hard guarantee.
    return original(input, init)
  }

  wrapped.__dshGithubSpeed = true
  globalThis.fetch = wrapped
  counters.installed = true

  return {
    installed: true,
    dispose() {
      try {
        // Only restore if nobody replaced our wrapper in the meantime.
        if (globalThis.fetch === wrapped) globalThis.fetch = original
      } catch { /* a frozen global is not worth failing teardown over */ }
      counters.installed = false
    },
  }
}

/**
 * Rough time a mirrored request saved, from the measured baseline.
 *
 * Reported as an ESTIMATE on purpose: it compares one request against a probe
 * sample of different bytes, so it is an order-of-magnitude figure, not a
 * measurement. The UI labels it as such.
 */
function estimateSavedMs(serviceClass, actualMs) {
  const baseline = ranking.get(serviceClass)?.baseline
  if (baseline === undefined || baseline === null || baseline.ok !== true) return 0
  return Math.max(0, Math.round(baseline.ms - actualMs))
}

//#endregion

//#region environment diagnosis

/**
 * Detect a local accelerator / hosts hijack that changes what "direct" means.
 *
 * WHY THIS EXISTS. Measured on the machine this plugin was written for: the
 * hosts file maps 30+ GitHub domains to 127.0.0.1, and 127.0.0.1:443 is a local
 * TLS-terminating accelerator (it answers with `server: github.com,WattToolkit`).
 *
 * The consequence is not "GitHub is slow" — it is that a plain `fetch` to
 * raw.githubusercontent.com FAILS with `UNABLE_TO_VERIFY_LEAF_SIGNATURE`,
 * because Node does not trust that locally minted certificate. A mirror request
 * never goes through the interceptor, so it SUCCEEDS.
 *
 * So on such a machine this plugin's primary value is "from failing to working",
 * not "from slow to fast", and saying which one applies is the difference
 * between a useful status panel and a misleading one.
 */
const HIJACK_HOSTS = Object.freeze([
  'github.com',
  'api.github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'codeload.github.com',
])

/** TLS error codes that mean "something on this machine is intercepting TLS". */
const TLS_INTERCEPT_CODES = Object.freeze([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_HAS_EXPIRED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
])

/** Cached diagnosis; re-read at most once a minute, since it touches the disk. */
const diagnosisCache = { atMs: 0, value: null }
const DIAGNOSIS_TTL_MS = 60000

/**
 * Read the hosts file and report GitHub entries pointing at loopback.
 *
 * Best-effort: an unreadable hosts file (permissions, non-Windows) yields
 * `{ readable: false }` rather than an error. Never throws.
 *
 * @returns {{ readable: boolean, entries: string[], hijacked: boolean, hostsPath?: string, error?: string }}
 */
function readHostsHijack() {
  const result = { readable: false, entries: [], hijacked: false }
  let hostsPath
  try {
    // `process.env.SystemRoot` on Windows; the POSIX path otherwise.
    hostsPath = process.platform === 'win32'
      ? `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\drivers\\etc\\hosts`
      : '/etc/hosts'
    result.hostsPath = hostsPath
    const text = readFileSync(hostsPath, 'utf8')
    result.readable = true
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (line === '' || line.startsWith('#')) continue
      // Strip an inline comment, then split address + names.
      const withoutComment = line.split('#')[0].trim()
      const parts = withoutComment.split(/\s+/)
      if (parts.length < 2) continue
      const address = parts[0]
      const isLoopback = address === '127.0.0.1' || address === '::1' || address === '0.0.0.0'
      if (!isLoopback) continue
      for (const name of parts.slice(1)) {
        const lower = name.toLowerCase()
        if (HIJACK_HOSTS.includes(lower) || lower.endsWith('.githubusercontent.com')) {
          result.entries.push(`${address} ${name}`)
        }
      }
    }
    result.hijacked = result.entries.length > 0
    return result
  } catch (error) {
    result.error = error?.code ?? 'unreadable'
    return result
  }
}

/**
 * Whether an error is a local TLS interception rather than a network failure.
 *
 * Node reports both as `TypeError: fetch failed`; the cause is what separates
 * "this machine is intercepting TLS and we do not trust the certificate" from
 * "the network is down". They call for different advice, so they get different
 * names in the status document.
 *
 * @param {unknown} error
 * @returns {string|undefined} the intercepting code, or undefined.
 */
export function tlsInterceptCodeOf(error) {
  try {
    const cause = error?.cause ?? error
    const code = cause?.code ?? cause?.errno
    if (typeof code === 'string' && TLS_INTERCEPT_CODES.includes(code)) return code
    const message = String(cause?.message ?? error?.message ?? '')
    for (const candidate of TLS_INTERCEPT_CODES) {
      if (message.includes(candidate)) return candidate
    }
    // Node sometimes nests the real cause one level deeper.
    const nested = cause?.cause
    const nestedCode = nested?.code
    if (typeof nestedCode === 'string' && TLS_INTERCEPT_CODES.includes(nestedCode)) return nestedCode
    return undefined
  } catch {
    return undefined
  }
}

/**
 * Probe what "direct" actually does on this machine, for one representative URL.
 *
 * A HEAD request is enough: it reaches the TLS handshake, which is where the
 * interceptor betrays itself, without transferring a body.
 *
 * @returns {Promise<{ reachable: boolean, status?: number, server?: string, code?: string }>}
 */
async function probeDirectReachability() {
  const target = 'https://api.github.com/'
  try {
    const response = await fetch(target, {
      method: 'HEAD',
      signal: AbortSignal.timeout(6000),
      redirect: 'follow',
    })
    const server = response.headers.get('server') ?? undefined
    return { reachable: true, status: response.status, ...server === undefined ? {} : { server } }
  } catch (error) {
    const code = tlsInterceptCodeOf(error)
    return { reachable: false, ...code === undefined ? { code: 'network-failed' } : { code } }
  }
}

/**
 * Build the environment diagnosis document.
 *
 * @returns {Promise<object>}
 */
async function diagnoseEnvironment() {
  if (diagnosisCache.value !== null && Date.now() - diagnosisCache.atMs < DIAGNOSIS_TTL_MS) {
    return diagnosisCache.value
  }
  const hosts = readHostsHijack()
  const direct = await probeDirectReachability()

  // What the user should actually understand from the two observations.
  let verdict
  if (hosts.hijacked && direct.code !== undefined && TLS_INTERCEPT_CODES.includes(direct.code)) {
    verdict = 'local-interceptor-untrusted'
  } else if (hosts.hijacked) {
    verdict = 'hosts-redirected'
  } else if (direct.code !== undefined && TLS_INTERCEPT_CODES.includes(direct.code)) {
    verdict = 'tls-intercepted'
  } else if (!direct.reachable) {
    verdict = 'github-unreachable'
  } else {
    verdict = 'normal'
  }

  const value = {
    verdict,
    hosts,
    direct,
    // The honest one-line answer to "why is this plugin useful here?".
    implication: verdict === 'local-interceptor-untrusted'
      ? 'A local accelerator redirects GitHub to this machine and intercepts TLS; this process does not trust its certificate, so direct downloads fail with a TLS error. Mirror requests bypass the interceptor and work.'
      : verdict === 'normal'
        ? 'Direct GitHub is reachable from this process; mirrors help only when they measure faster.'
        : 'Direct GitHub is degraded for this process; mirrors are the working path.',
    supported: ['mutual-exclusion-with-browser-accelerators'],
    atMs: Date.now(),
  }
  diagnosisCache.atMs = Date.now()
  diagnosisCache.value = value
  return value
}

//#endregion

//#region config

/** Bounds for the ranking TTL, in seconds. */
const MIN_REFRESH_SECONDS = 60
const MAX_REFRESH_SECONDS = 86400

/** Defaults, mirrored by a host that never runs the schema. */
const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  refreshSeconds: 600,
  probeOnStart: true,
  mirrorOrder: Object.freeze({}),
})

/** Schemastery wants a description string; keep the call sites short. */
const describe = (text) => text

/**
 * Settings card, rendered by the DSH settings service.
 *
 * `mirrorOrder` is a plain dict: schemastery validates the value shape, and the
 * knowledge of WHICH ids exist stays here.
 */
export const Config = z === undefined ? undefined : z.object({
  enabled: z.boolean().default(true)
    .description(describe('Enable GitHub acceleration. Off restores the original fetch immediately and stops all rewriting.')),
  refreshSeconds: z.number().step(1).min(MIN_REFRESH_SECONDS).max(MAX_REFRESH_SECONDS).default(600)
    .description(describe('How long a mirror measurement stays valid, in seconds. Refresh runs in the background and never blocks a request.')),
  probeOnStart: z.boolean().default(true)
    .description(describe('Measure mirrors automatically — once at mount and again when a measurement goes stale. Off means no probe traffic at all: the built-in order and any manual mirrorOrder are used, and measurement only happens when you press "measure" in the panel or POST to the probe route.')),
  mirrorOrder: z.dict(z.array(z.string())).default({})
    .description(describe('Manual per-service mirror order, e.g. {"raw":["ghfast","ghproxy"]}. Overrides measurement; unknown ids are ignored.')),
})

/** Live config, flattened (Cordis hands volatile fields as live references). */
function readConfig(ctx) {
  const merged = { ...DEFAULT_CONFIG, mirrorOrder: {} }
  let raw
  try {
    raw = typeof ctx?.config === 'object' && ctx.config !== null ? ctx.config : {}
  } catch {
    raw = {}
  }
  const read = (key) => {
    const value = raw[key]
    if (value === undefined || value === null) return undefined
    if (typeof value === 'object' && typeof value.get === 'function') {
      try { return value.get() } catch { return undefined }
    }
    return value
  }
  const enabled = read('enabled')
  if (typeof enabled === 'boolean') merged.enabled = enabled
  const refresh = Number(read('refreshSeconds'))
  if (Number.isFinite(refresh)) {
    merged.refreshSeconds = Math.min(MAX_REFRESH_SECONDS, Math.max(MIN_REFRESH_SECONDS, Math.trunc(refresh)))
  }
  const probeOnStart = read('probeOnStart')
  if (typeof probeOnStart === 'boolean') merged.probeOnStart = probeOnStart
  const order = read('mirrorOrder')
  if (order !== null && typeof order === 'object' && Array.isArray(order) === false) {
    const normalized = {}
    for (const [serviceClass, ids] of Object.entries(order)) {
      if (Array.isArray(ids)) normalized[serviceClass] = ids.filter((id) => typeof id === 'string')
    }
    merged.mirrorOrder = normalized
  }
  return merged
}

function refreshMsOf(config) {
  const seconds = Number(config?.refreshSeconds)
  const bounded = Number.isFinite(seconds)
    ? Math.min(MAX_REFRESH_SECONDS, Math.max(MIN_REFRESH_SECONDS, seconds))
    : DEFAULT_CONFIG.refreshSeconds
  return bounded * 1000
}

//#endregion

//#region counters

/** Everything /status reports, kept in one mutable object. */
const counters = {
  installed: false,
  mirrorHits: 0,
  mirrorErrors: 0,
  mirrorRejects: 0,
  byService: Object.create(null),
  estimatedSavedMs: 0,
  startedAtMs: Date.now(),
}

/**
 * Runtime pause layered over the persisted setting.
 * `null` means "follow the config".
 */
let runtimeEnabled = null

//#endregion

//#region routes

/** Send a JSON response. */
function json(res, status, body) {
  try {
    const text = JSON.stringify(body)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': String(Buffer.byteLength(text)),
    })
    res.end(text)
  } catch {
    try { res.end() } catch { /* connection already gone */ }
  }
}

/** Reject a wrong method with JSON rather than falling through. */
function methodNotAllowed(res) {
  json(res, 405, { ok: false, error: 'method-not-allowed' })
}

/**
 * The loopback/same-origin gate every route here clears first.
 *
 * These routes can read the plugin's view of the network and trigger probes;
 * they are not a public API. `Origin` is compared because a browser sets it and
 * script cannot forge it, which keeps a hostile page from driving them.
 */
function trustedRequest(req) {
  try {
    const localAddress = req?.socket?.localAddress
    const isLoopback = localAddress === undefined
      || localAddress === null
      || localAddress === '127.0.0.1'
      || localAddress === '::1'
      || localAddress === '::ffff:127.0.0.1'
    if (!isLoopback) return false

    const host = req?.headers?.host
    if (typeof host === 'string' && host !== '') {
      const hostname = host.replace(/:\d+$/, '').toLowerCase()
      if (hostname !== '127.0.0.1' && hostname !== 'localhost' && hostname !== '[::1]') return false
    }

    const origin = req?.headers?.origin
    if (typeof origin === 'string' && origin !== '') {
      const normalized = origin.toLowerCase()
      const okOrigin = normalized.startsWith('http://127.0.0.1:')
        || normalized.startsWith('http://localhost:')
        || normalized === 'http://127.0.0.1'
        || normalized === 'http://localhost'
      if (!okOrigin) return false
    }
    return true
  } catch {
    return false
  }
}

/** Build the status document. */
function statusDocument(ctx) {
  const config = readConfig(ctx)
  const services = {}
  for (const serviceClass of [SERVICE_CLASSES.RAW, SERVICE_CLASSES.RELEASE, SERVICE_CLASSES.GIT, SERVICE_CLASSES.API]) {
    const record = ranking.get(serviceClass)
    services[serviceClass] = {
      order: serviceClass === SERVICE_CLASSES.API ? ['direct'] : (record?.order ?? builtInOrder(serviceClass)),
      measured: record?.measured === true,
      source: record?.source ?? 'builtin',
      atMs: record?.atMs ?? null,
      baselineMs: record?.baseline?.ok === true ? record.baseline.ms : null,
      probes: Array.isArray(record?.samples)
        ? record.samples.map((sample) => ({
          id: sample.id,
          ok: sample.ok === true,
          ms: sample.ms,
          bytes: sample.bytes,
          throughputKbps: sample.ok ? Math.round((sample.throughput * 1000) / 1024) : null,
          ...sample.error === undefined ? {} : { error: sample.error },
        }))
        : [],
    }
  }
  return {
    ok: true,
    plugin: name,
    enabled: config.enabled !== false,
    installed: counters.installed,
    fetchWrapped: globalThis.fetch?.__dshGithubSpeed === true,
    refreshSeconds: config.refreshSeconds,
    mirrors: MIRRORS.map((mirror) => ({
      id: mirror.id,
      label: mirror.label,
      services: [...mirror.services],
      note: mirror.note,
    })),
    services,
    counters: {
      mirrorHits: counters.mirrorHits,
      mirrorErrors: counters.mirrorErrors,
      mirrorRejects: counters.mirrorRejects,
      estimatedSavedMs: counters.estimatedSavedMs,
      // Explicit: a comparison against a probe sample, not a measurement.
      estimatedSavedIsEstimate: true,
      byService: { ...counters.byService },
      uptimeMs: Date.now() - counters.startedAtMs,
    },
    atMs: Date.now(),
  }
}

/**
 * Register every route. Called with a context that has `webServer`.
 * @returns {() => void} disposer for all of them.
 */
function registerRoutes(webCtx, pluginCtx) {
  const disposers = []

  disposers.push(webCtx.webServer.register({
    kind: 'exact',
    path: STATUS_ROUTE,
    handler: (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res)
      if (!trustedRequest(req)) return json(res, 403, { ok: false, error: 'host-not-trusted' })
      json(res, 200, statusDocument(pluginCtx))
    },
  }))

  disposers.push(webCtx.webServer.register({
    kind: 'exact',
    path: PROBE_ROUTE,
    handler: (req, res) => {
      if (req.method !== 'POST') return methodNotAllowed(res)
      if (!trustedRequest(req)) return json(res, 403, { ok: false, error: 'host-not-trusted' })
      // Answer immediately; the measurement continues in the background so a
      // slow mirror cannot hold this request open for its timeout.
      void ensureProbe(readConfig(pluginCtx))
      json(res, 202, { ok: true, started: true })
    },
  }))

  disposers.push(webCtx.webServer.register({
    kind: 'exact',
    path: RESOLVE_ROUTE,
    handler: (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res)
      if (!trustedRequest(req)) return json(res, 403, { ok: false, error: 'host-not-trusted' })
      const config = readConfig(pluginCtx)
      let url
      try {
        const parsed = new URL(req.url ?? '', 'http://127.0.0.1')
        url = new URL(parsed.searchParams.get('url') ?? '')
      } catch {
        return json(res, 400, { ok: false, error: 'url-required' })
      }
      const serviceClass = classifyUrl(url)
      if (serviceClass === undefined) {
        return json(res, 200, {
          ok: true, url: url.href, service: null, reason: 'not-github-or-unclassified', chain: [url.href],
        })
      }
      if (serviceClass === SERVICE_CLASSES.API) {
        return json(res, 200, {
          ok: true, url: url.href, service: serviceClass, reason: 'api-is-fast-direct', chain: [url.href],
        })
      }
      const record = rankingFor(serviceClass, config)
      const built = buildChain(url, record.order, serviceClass === SERVICE_CLASSES.GIT)
      json(res, 200, {
        ok: true,
        url: url.href,
        service: serviceClass,
        measured: record.measured === true,
        order: record.order,
        chain: built.chain,
        mirrors: built.mirrors,
        directFirst: built.directFirst,
      })
    },
  }))

  disposers.push(webCtx.webServer.register({
    kind: 'exact',
    path: ENABLED_ROUTE,
    handler: (req, res) => {
      if (req.method !== 'POST') return methodNotAllowed(res)
      if (!trustedRequest(req)) return json(res, 403, { ok: false, error: 'host-not-trusted' })
      // Runtime-only toggle: persisting would mean writing the profile's
      // settings document, which is the user's to edit. This governs the
      // current process, which is exactly what "pause acceleration" means.
      let body = ''
      req.on('data', (chunk) => { if (body.length < 4096) body += chunk })
      req.on('end', () => {
        let enabled
        try {
          enabled = JSON.parse(body === '' ? '{}' : body).enabled
        } catch {
          return json(res, 400, { ok: false, error: 'invalid-json' })
        }
        if (typeof enabled !== 'boolean') return json(res, 400, { ok: false, error: 'enabled-must-be-boolean' })
        runtimeEnabled = enabled
        json(res, 200, { ok: true, enabled: runtimeEnabled })
      })
      req.on('error', () => { try { json(res, 400, { ok: false, error: 'request-error' }) } catch { /* closed */ } })
    },
  }))

  disposers.push(webCtx.webServer.register({
    kind: 'exact',
    path: DIAGNOSE_ROUTE,
    handler: (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res)
      if (!trustedRequest(req)) return json(res, 403, { ok: false, error: 'host-not-trusted' })
      // Async: reads the hosts file and makes one HEAD request to see what
      // "direct" really does here. Cached for a minute, so polling is cheap.
      diagnoseEnvironment()
        .then((diagnosis) => json(res, 200, { ok: true, ...diagnosis }))
        .catch((error) => json(res, 200, { ok: false, error: String(error?.message ?? error) }))
    },
  }))

  return () => {
    for (const dispose of disposers) {
      try { if (typeof dispose === 'function') dispose() } catch { /* already gone */ }
    }
  }
}

//#endregion

//#region plugin

/**
 * Mount the plugin.
 *
 * The fetch wrapper is installed synchronously so the very next outbound GitHub
 * request benefits; probing starts after, so it can never delay mounting.
 */
export function apply(ctx) {
  const config = () => {
    const base = readConfig(ctx)
    if (runtimeEnabled !== null) base.enabled = runtimeEnabled
    return base
  }

  // --- the rewriter -------------------------------------------------------
  let rewriter = { dispose: () => {}, installed: false }
  try {
    rewriter = installFetchRewriter(config, counters)
  } catch {
    // A host that froze globalThis.fetch simply gets no acceleration.
    counters.installed = false
  }
  try {
    ctx?.effect?.(() => () => {
      try { rewriter.dispose() } catch { /* teardown must not throw */ }
    }, 'dsh-github-speed: restore fetch')
  } catch { /* no effect support: the wrapper lives with the process */ }

  // --- routes -------------------------------------------------------------
  try {
    ctx.inject(['webServer'], (webCtx) => {
      webCtx.effect(() => registerRoutes(webCtx, ctx), 'dsh-github-speed: web routes')
    })
  } catch { /* no webServer on this host: acceleration still works */ }

  // --- initial measurement ------------------------------------------------
  if (config().probeOnStart !== false) {
    // Detached: a probe can take seconds and must not delay plugin mount.
    setTimeout(() => { void ensureProbe(config()) }, 0)
  }
}

//#endregion
