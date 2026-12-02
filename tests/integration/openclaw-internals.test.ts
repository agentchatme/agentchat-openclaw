/**
 * The OpenClaw internals the transcript tests run (tests/helpers/openclaw-internals.mjs).
 *
 * First, against the installed release (ci.yml: the lockfile's 2026.6.10;
 * openclaw-latest.yml: the newest): every name the harness uses on it is
 * found. When a release moves one, this one test lists each missing name,
 * where it was and what is now unverified, before the row tests fail on the
 * same cause.
 *
 * Then the lookup itself, on small stand-in packages: each label form
 * OpenClaw's build has used, the public plugin SDK before the chunks, and
 * the message for each way a release can lose a name.
 */

import { afterAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { loadOpenClawInternal, OPENCLAW_INTERNALS, openclawInternalsNeeded, OpenClawInternalMissing } from '../helpers/openclaw-internals.mjs'
import { installedOpenClaw } from '../helpers/openclaw-session.js'

const openclaw = installedOpenClaw()

// The first lookup reads the whole installed dist (some 11,000 files from 2026.11); under a parallel suite that can pass vitest's 5 s default.
describe(`OpenClaw ${openclaw.version} (installed) — the internals the transcript tests run`, { timeout: 60_000 }, () => {
  it('every one the harness uses on this release is found', async () => {
    const missing: string[] = []
    for (const name of openclawInternalsNeeded(openclaw.version)) {
      try {
        expect(await loadOpenClawInternal(openclaw, name), name).toBeDefined()
      } catch (error) {
        if (!(error instanceof OpenClawInternalMissing)) throw error
        missing.push(error.message)
      }
    }
    expect(missing, `\n${missing.join('\n\n')}\n`).toEqual([])
  })
})

describe('finding an OpenClaw internal (stand-in packages)', () => {
  const root = mkdtempSync(join(tmpdir(), 'agentchat-openclaw-internals-'))
  afterAll(() => rmSync(root, { recursive: true, force: true }))
  let packages = 0

  /** A stand-in `openclaw` package: its version, plugin-sdk exports and dist files. */
  function stand(files: Record<string, string>, sdk: Record<string, string> = {}) {
    const dir = join(root, `openclaw-${(packages += 1)}`)
    const exports = Object.fromEntries(Object.entries(sdk).map(([subpath, file]) => [`./plugin-sdk/${subpath}`, { types: `./${file}.d.ts`, default: `./${file}` }]))
    for (const [file, text] of Object.entries({ 'package.json': JSON.stringify({ name: 'openclaw', version: '2026.12.1', exports }), ...files })) {
      mkdirSync(dirname(join(dir, file)), { recursive: true })
      writeFileSync(join(dir, file), text)
    }
    return { dir, version: '2026.12.1' }
  }

  const materialize = OPENCLAW_INTERNALS.materializeBundleMcpToolsForRun.sources[0]

  it.each([
    ['`//#region src/…` (up to 2026.11.9)', `//#region ${materialize}\nfunction materializeBundleMcpToolsForRun() { return 'found' }\n//#endregion\nexport { materializeBundleMcpToolsForRun as r };\n`],
    ['`//!src/…` (minified, from 2026.11.10)', `import"./unrelated-Zz99Yy88.mjs";\n//!${materialize}\nfunction materializeBundleMcpToolsForRun(){return\`found\`}export{materializeBundleMcpToolsForRun as r};`],
    ['`//! src/…`', `//! ${materialize}\nfunction materializeBundleMcpToolsForRun(){return 'found'}export{materializeBundleMcpToolsForRun as r};`],
    ['`// src/…`', `// ${materialize}\nfunction materializeBundleMcpToolsForRun(){return 'found'}export{materializeBundleMcpToolsForRun as r};`],
  ])('a chunk labelled %s', async (_form, chunk) => {
    const fake = stand({ 'dist/agent-bundle-mcp-materialize-Ab12Cd34.mjs': chunk, 'dist/unrelated-Zz99Yy88.mjs': '//!src/other.ts\nexport{};' })
    const found = await loadOpenClawInternal<() => string>(fake, 'materializeBundleMcpToolsForRun')
    expect(found()).toBe('found')
  })

  it('the public plugin SDK first, when the release exports the name there', async () => {
    const fake = stand(
      {
        'dist/plugin-sdk/agent-sessions.js': `export const SessionManager = 'from the plugin SDK';\n`,
        'dist/session-manager-Ab12Cd34.mjs': `//!src/agents/sessions/session-manager.ts\nconst SessionManager='from a chunk';export{SessionManager as t};`,
      },
      { 'agent-sessions': 'dist/plugin-sdk/agent-sessions.js' },
    )
    expect(await loadOpenClawInternal(fake, 'SessionManager')).toBe('from the plugin SDK')
  })

  it('the chunks, when the plugin SDK subpath no longer exports it', async () => {
    const fake = stand(
      {
        'dist/plugin-sdk/agent-sessions.js': `export const ModelRegistry = 1;\n`,
        'dist/sdk-Ab12Cd34.mjs': `//!src/agents/sessions/sdk.ts\nasync function createAgentSession(){return 'from a chunk'}export{createAgentSession as n};`,
      },
      { 'agent-sessions': 'dist/plugin-sdk/agent-sessions.js' },
    )
    const found = await loadOpenClawInternal<() => Promise<string>>(fake, 'createAgentSession')
    expect(await found()).toBe('from a chunk')
  })

  it('the chunk of the file that defines it, when the re-exporting file is bundled apart (2026.11.10 on)', async () => {
    const fake = stand({
      'dist/tool-search-Ab12Cd34.mjs': `import"./tool-contract-error-Ef56Gh78.mjs";\n//!src/agents/tool-search.ts\nfunction applyToolSearchCatalog(){}export{applyToolSearchCatalog as t};`,
      'dist/tool-contract-error-Ef56Gh78.mjs': `//!src/agents/tool-search-catalog.ts\nfunction createToolSearchCatalogRef(){return 'defined here'}\n//!src/agents/tool-contract-error.ts\nexport{createToolSearchCatalogRef as d};`,
    })
    const found = await loadOpenClawInternal<() => string>(fake, 'createToolSearchCatalogRef')
    expect(found()).toBe('defined here')
  })

  async function missing(fake: { dir: string; version: string }, name: Parameters<typeof loadOpenClawInternal>[1]): Promise<OpenClawInternalMissing> {
    const error = await loadOpenClawInternal(fake, name).then(
      () => undefined,
      (thrown: unknown) => thrown,
    )
    expect(error).toBeInstanceOf(OpenClawInternalMissing)
    return error as OpenClawInternalMissing
  }

  it('a release whose build labels modules some new way: says so, names the internal, and that the rows are unverified', async () => {
    const error = await missing(stand({ 'dist/agent-bundle-mcp-materialize-Ab12Cd34.mjs': `/* @module ${materialize} */function materializeBundleMcpToolsForRun(){}export{materializeBundleMcpToolsForRun as r};` }), 'materializeBundleMcpToolsForRun')
    expect(error.internal).toBe('materializeBundleMcpToolsForRun')
    expect(error.openclawVersion).toBe('2026.12.1')
    expect(error.message).toContain(`OpenClaw 2026.12.1`)
    expect(error.message).toContain(`cannot find OpenClaw's materializeBundleMcpToolsForRun (${materialize})`)
    expect(error.message).toContain('changed how its build labels modules')
    expect(error.message).toContain('This is the test harness, not the plugin')
    expect(error.message).toContain('UNVERIFIED')
    expect(error.message).toContain('tag v2026.12.1')
  })

  it('a release that moved the source file: no chunk is labelled with it', async () => {
    const error = await missing(stand({ 'dist/elsewhere-Ab12Cd34.mjs': `//!src/agents/mcp/materialize.ts\nfunction materializeBundleMcpToolsForRun(){}export{materializeBundleMcpToolsForRun as r};` }), 'materializeBundleMcpToolsForRun')
    expect(error.message).toContain(`no dist chunk is labelled ${materialize}: the release moved or renamed that file`)
  })

  it('a release that renamed the function: the labelled chunk does not export it', async () => {
    const error = await missing(stand({ 'dist/agent-bundle-mcp-materialize-Ab12Cd34.mjs': `//!${materialize}\nfunction materializeMcpTools(){}export{materializeMcpTools as r};` }), 'materializeBundleMcpToolsForRun')
    expect(error.message).toContain(`(agent-bundle-mcp-materialize-Ab12Cd34.mjs) do not export materializeBundleMcpToolsForRun: the release renamed it`)
  })

  it('two chunks that export it (a module copied into a standalone bundle): fails, never picks one', async () => {
    const chunk = `//!src/agents/session-tool-result-guard-wrapper.ts\nfunction guardSessionManager(){}export{guardSessionManager as t};`
    const error = await missing(stand({ 'dist/guard-Ab12Cd34.mjs': chunk, 'dist/managed-handoff-runtime.mjs': chunk }), 'guardSessionManager')
    expect(error.message).toContain('2 chunks labelled src/agents/session-tool-result-guard-wrapper.ts export guardSessionManager (guard-Ab12Cd34.mjs, managed-handoff-runtime.mjs)')
  })

  it('a binding the bundler renamed apart (`name$1`) is not taken for the name', async () => {
    const error = await missing(stand({ 'dist/agent-bundle-mcp-materialize-Ab12Cd34.mjs': `//!${materialize}\nfunction materializeBundleMcpToolsForRun$1(){}export{materializeBundleMcpToolsForRun$1 as r};` }), 'materializeBundleMcpToolsForRun')
    expect(error.message).toContain('do not export materializeBundleMcpToolsForRun')
  })

  it('a plugin SDK subpath the release does not have is named among what was tried', async () => {
    const error = await missing(stand({ 'dist/other-Ab12Cd34.mjs': '//!src/other.ts\nexport{};' }), 'setRuntimeConfigSnapshot')
    expect(error.message).toContain('Tried: openclaw/plugin-sdk/runtime-config-snapshot (not in this release); the dist chunks by source label.')
  })
})
