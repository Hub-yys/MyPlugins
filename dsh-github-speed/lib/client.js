/**
 * dsh-github-speed — browser half.
 *
 * Registers one settings card under Plugin configuration. It reports what the
 * host measured, which service classes are being relayed, and — on a machine
 * with a local accelerator — why "direct" is failing rather than slow.
 *
 * The panel is read-mostly by design: the only action it takes is "measure now"
 * and a runtime pause. Anything that changes the machine (hosts, certificates,
 * git config) is deliberately absent: this plugin coexists with whatever the
 * user already runs, it does not reconfigure it.
 */
window.__ModuleLoader__.load({
  id: 'dsh-github-speed',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    let react = require('react')
    let jsx = require('react/jsx-runtime')

    const NS = 'dsh-github-speed'
    const ROUTE = {
      status: '/plugins/dsh-github-speed/status',
      probe: '/plugins/dsh-github-speed/probe',
      diagnose: '/plugins/dsh-github-speed/diagnose',
      resolve: '/plugins/dsh-github-speed/resolve',
      enabled: '/plugins/dsh-github-speed/enabled',
    }
    const CARD_ID = 'dsh-github-speed-card'
    const STYLE_TAG_ID = 'dsh-github-speed/card.css'
    const POLL_MS = 15000

    //#region locale
    const DICT_ZH = {
      'card.title': 'GitHub 加速',
      'card.summary': '按服务类型分流加速 GitHub 流量',
      'state.enabled': '已启用',
      'state.disabled': '已暂停',
      'state.measuring': '测量中',
      'state.unmeasured': '未测量',
      'action.measure': '重新测量',
      'action.pause': '暂停',
      'action.resume': '恢复',
      'section.services': '分流策略',
      'section.diagnosis': '环境诊断',
      'section.probe': '镜像实测',
      'section.counters': '累计',
      'col.service': '服务',
      'col.order': '链路顺序',
      'col.status': '状态',
      'service.raw': 'raw 文件',
      'service.release': 'release 资源',
      'service.git': 'git / 归档',
      'service.api': 'API',
      'service.api.note': '本就快，永不改写',
      'badge.measured': '实测',
      'badge.builtin': '内置顺序',
      'badge.override': '手动指定',
      'badge.direct': '直连',
      'badge.intercepted': 'TLS 被拦截',
      'verdict.normal': '直连可用',
      'verdict.hosts-redirected': 'hosts 被改写',
      'verdict.tls-intercepted': 'TLS 被拦截',
      'verdict.local-interceptor-untrusted': '本机加速器拦截且证书不受信任',
      'verdict.github-unreachable': 'GitHub 不可达',
      'diag.hosts': 'hosts 劫持条目',
      'diag.direct': '直连探测',
      'diag.reachable': '可达',
      'diag.unreachable': '失败',
      'diag.explain.intercepted': '本机有加速器把 GitHub 域名指向本机并解密 TLS，但当前进程不信任它的证书，所以直连会直接失败。走镜像不经过该拦截，因此能正常下载——这不是「快一点」，是「从失败到可用」。',
      'diag.explain.normal': '直连可达。镜像只在实测更快时才使用。',
      'diag.explain.degraded': '直连不通或很慢，镜像是当前可用的路径。',
      'diag.none': '未检测到 hosts 改写',
      'counter.hits': '镜像命中',
      'counter.errors': '镜像失败',
      'counter.saved': '预估节省',
      'counter.saved.estimate': '（估算值，基于探测基线）',
      'probe.kbps': 'KB/s',
      'probe.failed': '失败',
      'probe.never': '尚未测量',
      'resolve.title': 'URL 诊断',
      'resolve.placeholder': '粘贴一个 GitHub URL',
      'resolve.button': '查看',
      'resolve.chain': '实际尝试顺序',
      'unit.ms': 'ms',
      'unit.s': '秒',
    }
    const DICT_EN = {
      'card.title': 'GitHub acceleration',
      'card.summary': 'Routes GitHub traffic by service type',
      'state.enabled': 'Enabled',
      'state.disabled': 'Paused',
      'state.measuring': 'Measuring',
      'state.unmeasured': 'Not measured',
      'action.measure': 'Measure now',
      'action.pause': 'Pause',
      'action.resume': 'Resume',
      'section.services': 'Routing',
      'section.diagnosis': 'Environment',
      'section.probe': 'Mirror measurements',
      'section.counters': 'Counters',
      'col.service': 'Service',
      'col.order': 'Chain order',
      'col.status': 'Status',
      'service.raw': 'raw files',
      'service.release': 'release assets',
      'service.git': 'git / archives',
      'service.api': 'API',
      'service.api.note': 'already fast, never rewritten',
      'badge.measured': 'measured',
      'badge.builtin': 'built-in order',
      'badge.override': 'manual',
      'badge.direct': 'direct',
      'badge.intercepted': 'TLS intercepted',
      'verdict.normal': 'Direct reachable',
      'verdict.hosts-redirected': 'hosts redirected',
      'verdict.tls-intercepted': 'TLS intercepted',
      'verdict.local-interceptor-untrusted': 'Local accelerator intercepts TLS, certificate untrusted',
      'verdict.github-unreachable': 'GitHub unreachable',
      'diag.hosts': 'hosts entries redirected',
      'diag.direct': 'direct probe',
      'diag.reachable': 'reachable',
      'diag.unreachable': 'failed',
      'diag.explain.intercepted': 'A local accelerator points GitHub domains at this machine and decrypts TLS, but this process does not trust its certificate, so direct requests fail outright. A mirror never passes through that interceptor, so it downloads normally — this is "from failing to working", not "a bit faster".',
      'diag.explain.normal': 'Direct GitHub is reachable. Mirrors are used only when they measure faster.',
      'diag.explain.degraded': 'Direct GitHub is unreachable or slow; mirrors are the working path.',
      'diag.none': 'No hosts redirection detected',
      'counter.hits': 'mirror hits',
      'counter.errors': 'mirror failures',
      'counter.saved': 'estimated saved',
      'counter.saved.estimate': '(estimate, from the probe baseline)',
      'probe.kbps': 'KB/s',
      'probe.failed': 'failed',
      'probe.never': 'not measured yet',
      'resolve.title': 'URL inspector',
      'resolve.placeholder': 'Paste a GitHub URL',
      'resolve.button': 'Inspect',
      'resolve.chain': 'Actual attempt order',
      'unit.ms': 'ms',
      'unit.s': 's',
    }
    //#endregion

    //#region helpers
    function isFiniteNumber(value) {
      return typeof value === 'number' && Number.isFinite(value)
    }

    function formatMs(value, tr) {
      if (!isFiniteNumber(value)) return '—'
      if (value < 1000) return Math.round(value) + ' ' + tr('unit.ms')
      return (value / 1000).toFixed(1) + ' ' + tr('unit.s')
    }

    /** Fetch JSON from one of this plugin's host routes. Never throws. */
    async function getJson(path, init) {
      try {
        const response = await fetch(path, {
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { accept: 'application/json' },
          ...init,
        })
        if (!response.ok) return { ok: false, error: 'http-' + response.status }
        return await response.json()
      } catch (error) {
        return { ok: false, error: String(error?.message ?? error) }
      }
    }
    //#endregion

    //#region styles
    function injectStyle() {
      try {
        if (typeof document === 'undefined') return
        if (document.querySelector('style[data-plugin-css="' + STYLE_TAG_ID + '"]') !== null) return
        const tag = document.createElement('style')
        tag.dataset.plugin = 'dsh-github-speed'
        tag.dataset.pluginCss = STYLE_TAG_ID
        tag.textContent = [
          '.dshgs-root{display:flex;flex-direction:column;gap:14px;font-size:var(--dsh-content-font-size-secondary,13px);color:var(--dsw-alias-label-secondary,currentColor)}',
          '.dshgs-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
          '.dshgs-title{font-weight:600;color:var(--dsw-alias-label-primary,currentColor)}',
          '.dshgs-pill{flex:none;padding:1px 7px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l2,currentColor);font-size:calc(var(--dsh-content-font-size-secondary,13px) - 2px);line-height:1.6}',
          '.dshgs-pill[data-on="true"]{color:var(--dsw-alias-label-success,currentColor)}',
          '.dshgs-pill[data-on="false"]{color:var(--dsw-alias-label-tertiary,currentColor)}',
          '.dshgs-actions{margin-left:auto;display:flex;gap:6px}',
          '.dshgs-btn{appearance:none;cursor:pointer;padding:2px 9px;border-radius:var(--dsw-radius-sm,4px);border:.5px solid var(--dsw-alias-border-l2,currentColor);background:var(--dsw-alias-bg-layer-2,transparent);color:inherit;font:inherit;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px)}',
          '.dshgs-btn:hover{background:var(--dsw-alias-bg-layer-3,rgba(127,127,127,.12))}',
          '.dshgs-btn:disabled{opacity:.5;cursor:default}',
          '.dshgs-section{display:flex;flex-direction:column;gap:6px}',
          '.dshgs-sec-title{font-weight:600;color:var(--dsw-alias-label-primary,currentColor);font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px)}',
          '.dshgs-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:3px 0}',
          '.dshgs-name{min-width:96px;color:var(--dsw-alias-label-primary,currentColor)}',
          '.dshgs-chain{display:flex;align-items:center;gap:4px;flex-wrap:wrap;font-variant-numeric:tabular-nums}',
          '.dshgs-hop{padding:0 5px;border-radius:3px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.10))}',
          '.dshgs-hop[data-direct="true"]{opacity:.75}',
          '.dshgs-arrow{opacity:.5}',
          '.dshgs-badge{font-size:calc(var(--dsh-content-font-size-secondary,13px) - 3px);padding:0 4px;border:.5px solid var(--dsw-alias-border-l2,currentColor);border-radius:3px;opacity:.85}',
          '.dshgs-warn{color:var(--dsw-alias-label-warning,currentColor)}',
          '.dshgs-note{color:var(--dsw-alias-label-tertiary,currentColor);line-height:1.6}',
          '.dshgs-mono{font-family:var(--dsh-font-mono,ui-monospace,monospace);font-size:calc(var(--dsh-content-font-size-secondary,13px) - 2px)}',
          '.dshgs-input{flex:1 1 220px;min-width:180px;padding:3px 7px;border-radius:var(--dsw-radius-sm,4px);border:.5px solid var(--dsw-alias-border-l2,currentColor);background:var(--dsw-alias-bg-layer-1,transparent);color:inherit;font:inherit}',
          '.dshgs-err{color:var(--dsw-alias-label-danger,currentColor)}',
          '@media (prefers-reduced-motion:reduce){.dshgs-root *{transition:none!important;animation:none!important}}',
        ].join('')
        document.head.appendChild(tag)
      } catch { /* styling is cosmetic; never break the card over it */ }
    }
    //#endregion

    //#region components
    /** One chain cell: mirror ids in order, with direct shown last or first. */
    function Chain({ order, directFirst, tr }) {
      const items = Array.isArray(order) ? order.slice() : []
      const nodes = []
      const push = (label, isDirect) => {
        nodes.push(jsx.jsx('span', { className: 'dshgs-hop', 'data-direct': isDirect === true ? 'true' : undefined, children: label }, 'hop-' + nodes.length))
      }
      if (directFirst) {
        push(tr('badge.direct'), true)
        for (const id of items) {
          nodes.push(jsx.jsx('span', { className: 'dshgs-arrow', children: '→' }, 'a-' + nodes.length))
          push(id, false)
        }
      } else {
        for (const id of items) {
          push(id, false)
          nodes.push(jsx.jsx('span', { className: 'dshgs-arrow', children: '→' }, 'a-' + nodes.length))
        }
        push(tr('badge.direct'), true)
      }
      return jsx.jsx('div', { className: 'dshgs-chain', children: nodes })
    }

    function ServiceRow({ serviceClass, info, tr }) {
      const isApi = serviceClass === 'api'
      const source = info?.source ?? 'builtin'
      const badgeKey = source === 'probe' ? 'badge.measured' : source === 'override' ? 'badge.override' : 'badge.builtin'
      const name = tr('service.' + serviceClass)
      return jsx.jsxs('div', { className: 'dshgs-row', children: [
        jsx.jsx('span', { className: 'dshgs-name', children: name }, 'n'),
        jsx.jsx(Chain, { order: info?.order ?? [], directFirst: serviceClass === 'git', tr }, 'c'),
        isApi
          ? jsx.jsx('span', { className: 'dshgs-badge', children: tr('service.api.note') }, 'b')
          : jsx.jsx('span', { className: 'dshgs-badge', children: tr(badgeKey) }, 'b'),
      ] }, serviceClass)
    }

    function Diagnosis({ diagnosis, tr }) {
      if (diagnosis === null || diagnosis === undefined) {
        return jsx.jsx('div', { className: 'dshgs-note', children: tr('state.unmeasured') })
      }
      const verdict = diagnosis.verdict ?? 'normal'
      const hijacked = diagnosis.hosts?.hijacked === true
      const entries = Array.isArray(diagnosis.hosts?.entries) ? diagnosis.hosts.entries : []
      const direct = diagnosis.direct ?? {}
      const isIntercepted = verdict === 'local-interceptor-untrusted' || verdict === 'tls-intercepted'
      const explainKey = isIntercepted
        ? 'diag.explain.intercepted'
        : verdict === 'normal' ? 'diag.explain.normal' : 'diag.explain.degraded'
      return jsx.jsxs('div', { className: 'dshgs-section', children: [
        jsx.jsx('div', { className: 'dshgs-row', children: [
          jsx.jsx('span', { className: 'dshgs-name', children: tr('section.diagnosis') }, 'n'),
          jsx.jsx('span', {
            className: 'dshgs-badge' + (isIntercepted ? ' dshgs-warn' : ''),
            children: tr('verdict.' + verdict),
          }, 'v'),
        ] }, 'head'),
        jsx.jsxs('div', { className: 'dshgs-row', children: [
          jsx.jsx('span', { className: 'dshgs-name', children: tr('diag.direct') }, 'n'),
          jsx.jsx('span', {
            className: direct.reachable === true ? '' : 'dshgs-warn',
            children: direct.reachable === true
              ? tr('diag.reachable') + (isFiniteNumber(direct.status) ? ' ' + direct.status : '')
              : tr('diag.unreachable') + (direct.code ? ' — ' : '') + (direct.code ?? ''),
          }, 'v'),
        ] }, 'direct'),
        jsx.jsxs('div', { className: 'dshgs-row', children: [
          jsx.jsx('span', { className: 'dshgs-name', children: tr('diag.hosts') }, 'n'),
          hijacked
            ? jsx.jsx('span', {
              className: 'dshgs-warn dshgs-mono',
              children: entries.length + ' × ' + (entries[0] ?? ''),
            }, 'v')
            : jsx.jsx('span', { className: 'dshgs-note', children: tr('diag.none') }, 'v'),
        ] }, 'hosts'),
        jsx.jsx('div', { className: 'dshgs-note', children: tr(explainKey) }, 'explain'),
      ] })
    }

    function ProbeList({ services, tr }) {
      const rows = []
      for (const serviceClass of ['raw', 'release']) {
        const probes = services?.[serviceClass]?.probes
        if (!Array.isArray(probes) || probes.length === 0) continue
        for (const probe of probes) {
          rows.push(jsx.jsxs('div', { className: 'dshgs-row', children: [
            jsx.jsx('span', { className: 'dshgs-name dshgs-mono', children: tr('service.' + serviceClass) + ' · ' + probe.id }, 'n'),
            jsx.jsx('span', {
              className: probe.ok === true ? '' : 'dshgs-warn',
              children: probe.ok === true
                ? formatMs(probe.ms, tr) + (isFiniteNumber(probe.throughputKbps) ? ' · ' + probe.throughputKbps + ' ' + tr('probe.kbps') : '')
                : tr('probe.failed') + (probe.error ? ' — ' + probe.error : ''),
            }, 'v'),
          ] }, serviceClass + '-' + probe.id))
        }
        const baseline = services?.[serviceClass]?.baselineMs
        if (isFiniteNumber(baseline)) {
          rows.push(jsx.jsxs('div', { className: 'dshgs-row', children: [
            jsx.jsx('span', { className: 'dshgs-name dshgs-mono', children: tr('badge.direct') }, 'n'),
            jsx.jsx('span', { className: 'dshgs-note', children: formatMs(baseline, tr) }, 'v'),
          ] }, serviceClass + '-baseline'))
        }
      }
      if (rows.length === 0) return jsx.jsx('div', { className: 'dshgs-note', children: tr('probe.never') })
      return jsx.jsxs('div', { className: 'dshgs-section', children: [
        jsx.jsx('div', { className: 'dshgs-sec-title', children: tr('section.probe') }, 't'),
        ...rows,
      ] })
    }

    function Counters({ counters, tr }) {
      if (counters === null || counters === undefined) return null
      const saved = isFiniteNumber(counters.estimatedSavedMs) ? counters.estimatedSavedMs : 0
      return jsx.jsxs('div', { className: 'dshgs-section', children: [
        jsx.jsx('div', { className: 'dshgs-sec-title', children: tr('section.counters') }, 't'),
        jsx.jsxs('div', { className: 'dshgs-row', children: [
          jsx.jsx('span', { className: 'dshgs-name', children: tr('counter.hits') }, 'n'),
          jsx.jsx('span', { children: String(counters.mirrorHits ?? 0) }, 'v'),
          jsx.jsx('span', { className: 'dshgs-badge', children: tr('counter.errors') + ': ' + String(counters.mirrorErrors ?? 0) }, 'e'),
        ] }, 'hits'),
        jsx.jsxs('div', { className: 'dshgs-row', children: [
          jsx.jsx('span', { className: 'dshgs-name', children: tr('counter.saved') }, 'n'),
          jsx.jsxs('span', { children: [
            formatMs(saved, tr),
            jsx.jsx('span', { className: 'dshgs-note', children: ' ' + tr('counter.saved.estimate') }, 'note'),
          ] }, 'v'),
        ] }, 'saved'),
      ] })
    }

    function ResolveBox({ tr }) {
      const [value, setValue] = react.useState('')
      const [result, setResult] = react.useState(null)
      const [busy, setBusy] = react.useState(false)
      const run = async () => {
        const raw = value.trim()
        if (raw === '' || busy) return
        setBusy(true)
        const answer = await getJson(ROUTE.resolve + '?url=' + encodeURIComponent(raw))
        setBusy(false)
        setResult(answer)
      }
      return jsx.jsxs('div', { className: 'dshgs-section', children: [
        jsx.jsx('div', { className: 'dshgs-sec-title', children: tr('resolve.title') }, 't'),
        jsx.jsxs('div', { className: 'dshgs-row', children: [
          jsx.jsx('input', {
            className: 'dshgs-input',
            value,
            placeholder: tr('resolve.placeholder'),
            onChange: (event) => setValue(event?.target?.value ?? ''),
            onKeyDown: (event) => { if (event?.key === 'Enter') run() },
          }, 'i'),
          jsx.jsx('button', { className: 'dshgs-btn', onClick: run, disabled: busy, children: tr('resolve.button') }, 'b'),
        ] }, 'input'),
        result === null
          ? null
          : result.ok === true
            ? jsx.jsxs('div', { className: 'dshgs-section', children: [
              jsx.jsx('div', { className: 'dshgs-note', children: (result.service ?? '—') + (result.reason ? ' · ' + result.reason : '') }, 'svc'),
              jsx.jsx('div', { className: 'dshgs-sec-title', children: tr('resolve.chain') }, 'h'),
              ...(Array.isArray(result.chain) ? result.chain : []).map((url, index) => (
                jsx.jsx('div', { className: 'dshgs-mono dshgs-note', children: (index + 1) + '. ' + url }, 'c' + index)
              )),
            ] })
            : jsx.jsx('div', { className: 'dshgs-err', children: String(result.error ?? 'failed') }),
      ] })
    }

    /** The card itself. */
    function GithubSpeedCard(props) {
      const tr = props?.t ?? ((key) => key)
      const [status, setStatus] = react.useState(null)
      const [diagnosis, setDiagnosis] = react.useState(null)
      const [busy, setBusy] = react.useState(false)
      const [error, setError] = react.useState(null)

      const load = react.useCallback(async () => {
        const [statusAnswer, diagnosisAnswer] = await Promise.all([
          getJson(ROUTE.status),
          getJson(ROUTE.diagnose),
        ])
        if (statusAnswer !== null && typeof statusAnswer === 'object' && statusAnswer.ok === true) {
          setStatus(statusAnswer)
          setError(null)
        } else {
          setError(String(statusAnswer?.error ?? 'status-unavailable'))
        }
        if (diagnosisAnswer !== null && typeof diagnosisAnswer === 'object' && diagnosisAnswer.ok === true) {
          setDiagnosis(diagnosisAnswer)
        }
      }, [])

      react.useEffect(() => {
        let alive = true
        const tick = () => { if (alive) void load() }
        tick()
        const timer = setInterval(tick, POLL_MS)
        return () => { alive = false; clearInterval(timer) }
      }, [load])

      const measure = async () => {
        if (busy) return
        setBusy(true)
        await getJson(ROUTE.probe, { method: 'POST' })
        // Give the detached measurement a moment, then refresh.
        setTimeout(() => { void load(); setBusy(false) }, 1200)
      }

      const toggle = async () => {
        if (busy) return
        setBusy(true)
        const next = status?.enabled !== false
        await getJson(ROUTE.enabled, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabled: !next }),
        })
        await load()
        setBusy(false)
      }

      if (status === null) {
        return jsx.jsx('div', { className: 'dshgs-root', children: jsx.jsx('div', { className: 'dshgs-note', children: error ?? tr('state.unmeasured') }) })
      }

      const enabled = status.enabled !== false
      const services = status.services ?? {}
      const stateLabel = enabled
        ? (services.raw?.measured === true ? tr('state.enabled') : tr('state.measuring'))
        : tr('state.disabled')

      return jsx.jsxs('div', { className: 'dshgs-root', children: [
        jsx.jsxs('div', { className: 'dshgs-head', children: [
          jsx.jsx('span', { className: 'dshgs-title', children: tr('card.title') }, 'title'),
          jsx.jsx('span', { className: 'dshgs-pill', 'data-on': enabled ? 'true' : 'false', children: stateLabel }, 'pill'),
          jsx.jsxs('span', { className: 'dshgs-actions', children: [
            jsx.jsx('button', { className: 'dshgs-btn', onClick: measure, disabled: busy, children: tr('action.measure') }, 'm'),
            jsx.jsx('button', { className: 'dshgs-btn', onClick: toggle, disabled: busy, children: enabled ? tr('action.pause') : tr('action.resume') }, 't'),
          ] }, 'actions'),
        ] }, 'head'),

        jsx.jsx(Diagnosis, { diagnosis, tr }, 'diag'),

        jsx.jsxs('div', { className: 'dshgs-section', children: [
          jsx.jsx('div', { className: 'dshgs-sec-title', children: tr('section.services') }, 't'),
          ...['raw', 'release', 'git', 'api'].map((serviceClass) => (
            jsx.jsx(ServiceRow, { serviceClass, info: services[serviceClass], tr }, serviceClass)
          )),
        ] }, 'services'),

        jsx.jsx(ProbeList, { services, tr }, 'probes'),
        jsx.jsx(Counters, { counters: status.counters, tr }, 'counters'),
        jsx.jsx(ResolveBox, { tr }, 'resolve'),

        error === null
          ? null
          : jsx.jsx('div', { className: 'dshgs-err', children: error }, 'err'),
      ] })
    }
    //#endregion

    //#region apply
    function apply(ctx) {
      try { injectStyle() } catch { /* cosmetic only */ }

      let bound
      try {
        ctx.effect(() => ctx.locale.register(NS, { zh: DICT_ZH, en: DICT_EN }), 'dsh-github-speed: dictionaries')
        bound = ctx.locale.bind(NS)
      } catch {
        bound = undefined
      }
      const t = typeof bound === 'function' ? bound : ((key) => key)

      // The settings card lives in the Plugins page's card ledger. Both names
      // are registered because the ledger that exists depends on the page
      // version; an unknown slot is a no-op, not an error.
      const slots = ['plugins.bundle.config', 'plugins.row.config', 'plugins.item']
      for (const slotName of slots) {
        try {
          ctx.slots.inject(slotName, () => ctx.slots.register({
            name: slotName,
            id: CARD_ID,
            key: 'dsh-github-speed',
            locale: NS,
            order: 30,
            inject: () => ({ t }),
          }, GithubSpeedCard))
        } catch { /* that ledger is not declared on this host */ }
      }
    }
    //#endregion

    exports.apply = apply
    exports.inject = ['slots', 'locale']
    exports.name = 'dsh-github-speed-client'
    exports.GithubSpeedCard = GithubSpeedCard
    return exports
  },
})
