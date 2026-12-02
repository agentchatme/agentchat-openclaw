/**
 * The plugin's runtime dependencies are exactly the ones it needs.
 *
 * Every runtime dependency is installed into the user's OpenClaw, and
 * OpenClaw 2026.12.1 scans each installed package's files at install
 * (`src/plugins/install-security-scan.runtime.ts` `warnPluginRuntimeCompatibility`)
 * and prints a "Plugin runtime compatibility" line per flagged spot. An
 * agent that installs the plugin by itself reads those lines. pino (a
 * fallback logger OpenClaw never used) and @sinclair/typebox (imported by
 * nothing) cost 37 of the 48 lines and were removed; zod's 11 remain, as
 * the config schema needs zod and OpenClaw has offered no zod to plugins
 * since 2026.6.x (`openclaw/plugin-sdk/zod`). A new runtime dependency is
 * added here on purpose, after counting what it adds to that install
 * output (RUNBOOK.md, "Install output").
 */

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  bundleDependencies?: unknown
  bundledDependencies?: unknown
}

describe('runtime dependencies', () => {
  it('are the SDK, its socket and the config schema library — nothing else is installed into OpenClaw', () => {
    expect(Object.keys(pkg.dependencies ?? {}).sort()).toEqual(['agentchatme', 'ws', 'zod'])
    expect(pkg.optionalDependencies ?? {}).toEqual({})
    expect(pkg.bundleDependencies ?? pkg.bundledDependencies).toBeUndefined()
  })
})
