/**
 * Offline contract checks for the GameBot bundle.
 *
 * These run without a desktop, a game, or the Harness: they verify the two
 * things that broke in practice and that a syntax check cannot see.
 *
 * 1. **Schemas** - the Host accepts only a strict JSON Schema subset. In
 *    particular `required` is an array on an object, never a boolean on a
 *    property. A violation makes the plugin fail to activate.
 * 2. **Lossless output** - every tool result must be JSON-serialisable. A single
 *    `undefined` field makes the Host reject the call with "value is not lossless
 *    JSON" *after* the action already ran, which is the worst possible time to
 *    discover it.
 *
 * Run: node tools/contract-check.mjs
 */

import { assert } from 'node:assert'

const SCHEMA_TYPES = ['string', 'number', 'integer', 'boolean', 'object', 'array', 'null']
const CONSTRAINT = new Set(['type', 'oneOf', 'properties', 'required',
  'additionalProperties', 'items', 'enum', 'const'])
const ANNOTATION = new Set(['description', 'title'])
const TYPE_LIMITS = {
  properties: ['object'],
  required: ['object'],
  additionalProperties: ['object'],
  items: ['array'],
  enum: ['string', 'number', 'integer', 'boolean', 'null'],
  const: ['string', 'number', 'integer', 'boolean', 'null'],
}

/** Collect every way `node` violates the Host's supported subset. */
function schemaViolations(node, path, out = []) {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    out.push(`${path}: not a schema object`)
    return out
  }
  for (const key of Object.keys(node)) {
    if (!CONSTRAINT.has(key) && !ANNOTATION.has(key)) {
      out.push(`${path}.${key}: unsupported keyword`)
    }
  }
  if (Object.hasOwn(node, 'oneOf')) {
    node.oneOf.forEach((child, i) => schemaViolations(child, `${path}.oneOf[${i}]`, out))
    return out
  }
  if (typeof node.type !== 'string' || !SCHEMA_TYPES.includes(node.type)) {
    out.push(`${path}.type: must be one of ${SCHEMA_TYPES.join('/')}`)
    return out
  }
  for (const [key, allowed] of Object.entries(TYPE_LIMITS)) {
    if (Object.hasOwn(node, key) && !allowed.includes(node.type)) {
      out.push(`${path}.${key}: not supported on "${node.type}"`)
    }
  }
  if (Object.hasOwn(node, 'required')) {
    if (!Array.isArray(node.required)) out.push(`${path}.required: must be an array`)
    else if (node.required.some((n) => typeof n !== 'string')) {
      out.push(`${path}.required: names must be strings`)
    }
  }
  if (node.properties) {
    for (const [key, child] of Object.entries(node.properties)) {
      schemaViolations(child, `${path}.properties.${key}`, out)
    }
  }
  if (node.items) schemaViolations(node.items, `${path}.items`, out)
  return out
}

/** True when `value` survives `JSON.parse(JSON.stringify(value))` unchanged. */
function isLosslessJson(value, path = 'value', out = []) {
  if (value === undefined) {
    out.push(`${path}: undefined is not a JSON value`)
    return out
  }
  if (typeof value === 'function') {
    out.push(`${path}: function is not a JSON value`)
    return out
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    out.push(`${path}: ${value} is not a JSON number`)
    return out
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => isLosslessJson(item, `${path}[${i}]`, out))
    return out
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      isLosslessJson(child, `${path}.${key}`, out)
    }
  }
  return out
}

/** Minimal Cordis-shaped context so `apply` can run without a Host. */
function fakeContext() {
  const tools = []
  const disposers = []
  return {
    tools,
    disposers,
    ctx: {
      tools: { register: (definition) => { tools.push(definition) } },
      effect: (fn) => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
      logger: { info: () => {} },
    },
  }
}

async function main() {
  const plugin = await import('../index.js')
  const { ctx, tools, disposers } = fakeContext()
  plugin.apply(ctx, {
    python: 'python', cwd: process.cwd(), dryRun: true, human: 'casual', maxActions: 10,
  })

  const failures = []

  // --- shape of the plugin itself -------------------------------------------
  assert.equal(plugin.name, 'gamebot', 'plugin name is its Loader identity')
  assert.ok(Array.isArray(plugin.inject) && plugin.inject.includes('tools'),
    'the plugin must inject the tools service')
  assert.equal(Reflect.get(plugin.Config, Symbol.for('schemastery')), true,
    'Config must be a schemastery schema: the Loader keys off its marker symbol')
  const resolved = plugin.Config({})
  assert.equal(resolved.dryRun, true, 'dryRun must default to true')

  // --- every tool -----------------------------------------------------------
  for (const tool of tools) {
    for (const [label, node] of [['parameters', tool.parameters],
      ['output.schema', tool.output.schema]]) {
      const violations = schemaViolations(node, `${tool.name}.${label}`)
      if (violations.length > 0) failures.push(...violations)
    }
    assert.equal(typeof tool.execute, 'function', `${tool.name} needs execute`)
    assert.equal(typeof tool.output.render, 'function', `${tool.name} needs output.render`)
    assert.ok(tool.description.length > 40,
      `${tool.name} needs a description a model can act on`)
  }

  // --- lossless output on real, reachable code paths ------------------------
  // Every call here fails on purpose (no window attached / no such window), which
  // is exactly the path that used to emit `undefined`. A rejection is fine; an
  // invalid *value* is not.
  const probes = {
    gamebot_windows: {},
    gamebot_attach: { title: 'no such window exists' },
    gamebot_observe: { save: false },
    gamebot_act: { action: { action: 'click', x: 1, y: 1 } },
    gamebot_play: { steps: 1, seconds: 5 },
  }
  for (const tool of tools) {
    try {
      const value = await tool.execute(probes[tool.name] ?? {}, {})
      const problems = isLosslessJson(value, tool.name)
      if (problems.length > 0) failures.push(...problems)
    } catch (error) {
      assert.ok(error instanceof Error, `${tool.name} must reject with an Error`)
      assert.ok(String(error.message).length > 0, `${tool.name} rejection needs a message`)
    }
  }

  for (const dispose of disposers) await dispose()

  if (failures.length > 0) {
    console.error('CONTRACT CHECK FAILED')
    for (const line of failures) console.error('  -', line)
    process.exit(1)
  }
  console.log(`contract check passed: ${tools.length} tools, ${tools.length} schemas`)
  process.exit(0)
}

main().catch((error) => {
  console.error('contract check crashed:', error)
  process.exit(1)
})
