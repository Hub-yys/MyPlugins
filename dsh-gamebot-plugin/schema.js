/**
 * Standard JSON Schema builders.
 *
 * The Host validates every tool schema against a strict JSON Schema subset:
 * `type`, `oneOf`, `properties`, `required`, `additionalProperties`, `items`,
 * `enum`, `const`, plus annotations. In particular `required` is an **array of
 * property names on an object**, never a boolean on a property - the
 * `defineTool` helper accepts the shorthand, but a profile-installed bundle
 * cannot import that helper, so the expansion has to be explicit.
 *
 * This module exists so the schemas in `index.js` stay readable and cannot drift
 * back into the shorthand: `object({...})` collects the required names from the
 * `req()` wrapper.
 *
 * @module @local/dsh-gamebot/schema
 */

/** Marks a property as required; resolved into the parent's `required` array. */
const REQUIRED = Symbol('required')

/** Declare a property as required. */
export function req(schema) {
  return { [REQUIRED]: true, schema }
}

/**
 * Build an object schema, hoisting any `req()` wrappers into `required`.
 * @param properties - property name to schema (wrapped or plain).
 * @param options - `description` and `additionalProperties` overrides.
 * @returns a JSON Schema object node.
 */
export function object(properties, { description, additionalProperties = false } = {}) {
  const out = {}
  const required = []
  for (const [key, value] of Object.entries(properties)) {
    if (value !== null && typeof value === 'object' && value[REQUIRED]) {
      out[key] = value.schema
      required.push(key)
    } else {
      out[key] = value
    }
  }
  return {
    type: 'object',
    ...(description ? { description } : {}),
    properties: out,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties,
  }
}

/** An array of `item`. */
export function array(item, { description } = {}) {
  return { type: 'array', ...(description ? { description } : {}), items: item }
}

/** A string node. */
export function str(description) {
  return { type: 'string', ...(description ? { description } : {}) }
}

/** An integer node. */
export function int(description) {
  return { type: 'integer', ...(description ? { description } : {}) }
}

/** A number node. */
export function num(description) {
  return { type: 'number', ...(description ? { description } : {}) }
}

/** A boolean node. */
export function bool(description) {
  return { type: 'boolean', ...(description ? { description } : {}) }
}

/** A string node constrained to `values`. */
export function choose(values, description) {
  return { type: 'string', enum: values, ...(description ? { description } : {}) }
}
