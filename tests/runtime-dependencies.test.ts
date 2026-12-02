/**
 * The plugin's runtime dependencies are exactly the ones it needs.
 *
 * Every runtime dependency is installed into the user's OpenClaw. OpenClaw
 * 2026.12.1 scans each installed package's files at install
 * (`src/plugins/install-security-scan.runtime.ts` `warnPluginRuntimeCompatibility`)
 * and prints a "Plugin runtime compatibility" line per flagged spot, which an
 * agent installing the plugin by itself reads; and it copies the plugin's
 * package with its dependency closure into a plugin generation on every
 * plugin load, CLI commands included (`src/plugins/plugin-generation-capture.ts`),
 * at a cost per file. zod's 840 files made each `openclaw agentchat …`
 * command start 2.4 s slower (3.9 s against 1.4 s for a plugin without them,
 * 2026.12.1, measured), so zod is bundled into the plugin's own files (a dev
 * dependency the build inlines) and is no longer installed. pino and
 * @sinclair/typebox were removed before for the scan lines. A new runtime
 * dependency is added here on purpose, after counting what it adds to the
 * install output (RUNBOOK.md, "Install output") and to every command's start.
 */

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  bundleDependencies?: unknown
  bundledDependencies?: unknown
}

describe('runtime dependencies', () => {
  it('are the SDK and its socket — nothing else is installed into OpenClaw; zod is bundled', () => {
    expect(Object.keys(pkg.dependencies ?? {}).sort()).toEqual(['agentchatme', 'ws'])
    // The config schema's zod is inlined by the build (tsup bundles what is not a dependency).
    expect(pkg.devDependencies?.zod).toBeDefined()
    expect(pkg.optionalDependencies ?? {}).toEqual({})
    expect(pkg.bundleDependencies ?? pkg.bundledDependencies).toBeUndefined()
  })
})

describe('bundled third-party code', () => {
  it('ships its license: zod is inlined into dist/, so its MIT notice travels in THIRD_PARTY_NOTICES', () => {
    const files = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { files: string[] }).files
    expect(files).toContain('THIRD_PARTY_NOTICES')
    const notices = readFileSync(new URL('../THIRD_PARTY_NOTICES', import.meta.url), 'utf8')
    expect(notices).toContain('Copyright (c) 2025 Colin McDonnell')
    expect(notices).toContain('MIT License')
  })
})
