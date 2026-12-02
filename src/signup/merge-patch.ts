/**
 * A JSON merge patch (RFC 7396) from one config to another: what
 * `config.patch` on the running gateway takes (`raw`). Objects merge key by
 * key; a key gone is `null`; anything else (arrays, strings, numbers) is
 * replaced whole. Undefined when the two are the same.
 */

import { isDeepStrictEqual } from 'node:util'

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function createMergePatch(previous: unknown, next: unknown): unknown {
  if (isPlainObject(previous) && isPlainObject(next)) {
    const patch: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(next)) {
      if (value === undefined) continue
      if (!Object.hasOwn(previous, key) || previous[key] === undefined) {
        patch[key] = value
        continue
      }
      const nested = createMergePatch(previous[key], value)
      if (nested !== undefined) patch[key] = nested
    }
    for (const key of Object.keys(previous)) {
      if (previous[key] !== undefined && (!Object.hasOwn(next, key) || next[key] === undefined)) patch[key] = null
    }
    return Object.keys(patch).length > 0 ? patch : undefined
  }
  return isDeepStrictEqual(previous, next) ? undefined : next
}
