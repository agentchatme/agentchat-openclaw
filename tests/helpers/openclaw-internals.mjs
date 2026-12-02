// The OpenClaw code the transcript tests run, found in the installed release,
// and the one place that fails, loudly, when a release moves it.
//
// tests/integration/openclaw-transcript.test.ts and openclaw-agent-turn.test.ts
// check how OpenClaw itself stores hosted AgentChat calls: they run its MCP
// materializer, tool adapter, agent session, Tool Search, tool-result guard
// and the reader behind `sessions.get`. Most of that is not in OpenClaw's
// public plugin SDK. Each name below is looked up:
//
//   1. in the public plugin SDK, `openclaw/plugin-sdk/<subpath>` (through the
//      package's own `exports` map), when the installed release exports it there;
//   2. otherwise in OpenClaw's built chunks: the chunk whose source label names
//      the `src` file that defines it, under the name the chunk's final
//      `export { … }` gives it. A chunk exports what its own modules define, and
//      a re-export only while the defining module shares its chunk: 2026.11.10
//      moved src/agents/tool-search-catalog.ts out of the chunk of
//      src/agents/tool-search.ts, which re-exports createToolSearchCatalogRef.
//      The labels: `//#region src/x.ts` (up to 2026.11.9); `//!src/x.ts` from
//      2026.11.10, when OpenClaw's build turned on minified codegen and compact
//      module labels (openclaw/openclaw#197801: tsdown.config.ts and
//      scripts/lib/compact-module-labels.mts); and `//! src/x.ts` and
//      `// src/x.ts`, the other forms OpenClaw's own reader of its chunks accepts
//      (scripts/lib/bundled-module-regions.mjs).
//
// When neither finds a name, OpenClawInternalMissing says which name, which
// OpenClaw source file, what was tried and what it means: the test harness,
// not the plugin, lost track of OpenClaw, and how that release stores hosted
// calls is unverified until this file finds the code again.
// tests/integration/openclaw-internals.test.ts checks every name at once.
//
// Plain JavaScript: tests/helpers/openclaw-read-session.mjs imports it in a
// process of its own. Types: ./openclaw-internals.d.mts.

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Every OpenClaw internal the harness uses: the source files that define it
 * (newest first, when a release split it out), the plugin-sdk subpath to try
 * first, and the releases the harness needs it on (`from` inclusive, `before`
 * exclusive).
 */
export const OPENCLAW_INTERNALS = Object.freeze({
  // The hosted tools, as the embedded runner builds them for a run.
  materializeBundleMcpToolsForRun: { sources: ['src/agents/agent-bundle-mcp-materialize.ts'] },
  toToolDefinitions: { sources: ['src/agents/agent-tool-definition-adapter.ts'] },
  // The agent session that runs the calls and stores the rows.
  createAgentSession: { sources: ['src/agents/sessions/sdk.ts'], sdk: 'agent-sessions' },
  SessionManager: { sources: ['src/agents/sessions/session-manager.ts'], sdk: 'agent-sessions' },
  SettingsManager: { sources: ['src/agents/sessions/settings-manager.ts'], sdk: 'agent-sessions' },
  ModelRegistry: { sources: ['src/agents/sessions/model-registry.ts'], sdk: 'agent-sessions' },
  AuthStorage: { sources: ['src/agents/sessions/auth-storage.ts'], sdk: 'agent-sessions' },
  DefaultResourceLoader: { sources: ['src/agents/sessions/resource-loader.ts'], sdk: 'agent-sessions' },
  // The tool-result persistence guard (it caps stored details at 8 KiB).
  guardSessionManager: { sources: ['src/agents/session-tool-result-guard-wrapper.ts'] },
  // Tool Search: from 2026.10.10 its controls are built by createToolSearchTools;
  // before, the harness rebuilds the dispatcher around ToolSearchRuntime. Until
  // openclaw/openclaw#113296 (2026-07-24) split them out, all of it was defined
  // in src/agents/tool-search.ts (2026.6.10).
  createToolSearchCatalogRef: { sources: ['src/agents/tool-search-catalog.ts', 'src/agents/tool-search.ts'] },
  applyToolSearchCatalog: { sources: ['src/agents/tool-search.ts'] },
  createToolSearchTools: { sources: ['src/agents/tool-search.ts'], from: '2026.10.10' },
  ToolSearchRuntime: { sources: ['src/agents/tool-search-runtime.ts', 'src/agents/tool-search.ts'], before: '2026.10.10' },
  resolveToolSearchConfig: { sources: ['src/agents/tool-search-config.ts', 'src/agents/tool-search.ts'], before: '2026.10.10' },
  // The read behind `sessions.get` (src/gateway/server-methods/sessions-read-by-key.ts)
  // and the runtime config it reads; only the real agent turns use them (2026.9.3 on).
  setRuntimeConfigSnapshot: { sources: ['src/config/runtime-snapshot.ts'], sdk: 'runtime-config-snapshot', from: '2026.9.3' },
  readRecentSessionMessagesWithStatsAsync: { sources: ['src/gateway/session-transcript-readers.ts'], from: '2026.9.3' },
})

/** `a >= b` for OpenClaw's `YYYY.M.N` versions (a prerelease suffix is ignored). */
export function versionAtLeast(a, b) {
  const parse = (v) => (v.split('-')[0] ?? '').split('.').map((part) => Number(part))
  const [x, y] = [parse(a), parse(b)]
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    const d = (x[i] ?? 0) - (y[i] ?? 0)
    if (d !== 0) return d > 0
  }
  return true
}

/** The names the harness uses on this release. */
export function openclawInternalsNeeded(version) {
  return Object.entries(OPENCLAW_INTERNALS)
    .filter(([, spec]) => (!spec.from || versionAtLeast(version, spec.from)) && (!spec.before || !versionAtLeast(version, spec.before)))
    .map(([name]) => name)
}

/** The label OpenClaw's build puts above each bundled module, in every form it has used. */
const SOURCE_LABEL = /^\/\/(?:#region |! ?| )(src\/\S+)$/gm

export class OpenClawInternalMissing extends Error {
  constructor(openclaw, name, spec, tried, labelledFiles, exporting, index) {
    const where = `OpenClaw ${openclaw.version} (${openclaw.dir})`
    const sources = spec.sources.join(' or ')
    let cause
    if (index.labelled === 0) {
      cause = `none of its ${index.files} dist files carries a source label this harness reads (//#region src/…, //!src/…): the release changed how its build labels modules`
    } else if (labelledFiles.length === 0) {
      cause = `no dist chunk is labelled ${sources}: the release moved or renamed that file`
    } else if (exporting.length > 1) {
      cause = `${exporting.length} chunks labelled ${sources} export ${name} (${exporting.join(', ')}): copies of one module, and the harness does not guess which one OpenClaw runs`
    } else {
      cause = `the chunks labelled ${sources} (${labelledFiles.join(', ')}) do not export ${name}: the release renamed it or moved it to another file`
    }
    super(
      [
        `${where}: the test harness cannot find OpenClaw's ${name} (${sources}).`,
        `Tried: ${[...tried, `the dist chunks by source label`].join('; ')}. Found: ${cause}.`,
        `This is the test harness, not the plugin. How this release stores hosted AgentChat calls is UNVERIFIED until tests/helpers/openclaw-internals.mjs finds ${name} again: look it up in github.com/openclaw/openclaw at tag v${openclaw.version}, then update OPENCLAW_INTERNALS (or the label pattern).`,
      ].join('\n'),
    )
    this.name = 'OpenClawInternalMissing'
    this.internal = name
    this.openclawVersion = openclaw.version
  }
}

/** Finds `name` (a key of OPENCLAW_INTERNALS) in the installed OpenClaw, or throws OpenClawInternalMissing. */
export async function loadOpenClawInternal(openclaw, name) {
  const spec = OPENCLAW_INTERNALS[name]
  if (!spec) throw new Error(`${name} is not listed in OPENCLAW_INTERNALS (tests/helpers/openclaw-internals.mjs)`)
  const tried = []
  if (spec.sdk) {
    const subpath = `openclaw/plugin-sdk/${spec.sdk}`
    const entry = sdkEntry(openclaw.dir, spec.sdk)
    if (entry) {
      const module = await import(pathToFileURL(join(openclaw.dir, entry)).href)
      if (module[name] !== undefined) return module[name]
      tried.push(`${subpath} (no ${name} export on this release)`)
    } else {
      tried.push(`${subpath} (not in this release)`)
    }
  }
  const dist = join(openclaw.dir, 'dist')
  const index = labelIndex(dist)
  const labelledFiles = [...new Set(spec.sources.flatMap((source) => index.bySource.get(source) ?? []))]
  // Exactly one chunk may export it. A bundle that inlines its own copy of a
  // module (a standalone entry) would hand back a separate instance, whose
  // state the code under test never sees: two candidates fail, never a guess.
  const exporting = labelledFiles.flatMap((file) => {
    const alias = exportedAs(readFileSync(join(dist, file), 'utf8'), name)
    return alias ? [{ file, alias }] : []
  })
  if (exporting.length === 1) {
    const [{ file, alias }] = exporting
    const module = await import(pathToFileURL(join(dist, file)).href)
    if (module[alias] !== undefined) return module[alias]
  }
  throw new OpenClawInternalMissing(openclaw, name, spec, tried, labelledFiles, exporting.map(({ file }) => file), index)
}

/** The file `openclaw/plugin-sdk/<subpath>` resolves to for `import`, from the package's `exports`. */
function sdkEntry(dir, subpath) {
  const { exports } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  let target = exports?.[`./plugin-sdk/${subpath}`]
  while (target && typeof target === 'object') target = target.import ?? target.default
  return typeof target === 'string' ? target : undefined
}

const indexes = new Map()

/** Which top-level dist files carry which source labels; read once per process. */
function labelIndex(dist) {
  let index = indexes.get(dist)
  if (index) return index
  const files = readdirSync(dist)
    .filter((file) => file.endsWith('.js') || file.endsWith('.mjs'))
    .sort()
  const bySource = new Map()
  let labelled = 0
  for (const file of files) {
    let any = false
    for (const [, source] of readFileSync(join(dist, file), 'utf8').matchAll(SOURCE_LABEL)) {
      any = true
      const list = bySource.get(source) ?? []
      if (!list.includes(file)) list.push(file)
      bySource.set(source, list)
    }
    if (any) labelled += 1
  }
  index = { files: files.length, labelled, bySource }
  indexes.set(dist, index)
  return index
}

/**
 * The name a chunk's final `export { local as alias, … }` gives `name`. Only
 * the binding by its own name: OpenClaw's build keeps top-level names
 * (`mangle: { toplevel: false, keepNames: true }`, tsdown.config.ts), and a
 * binding the bundler renamed apart (`name$1`) may be another module's.
 */
function exportedAs(source, name) {
  const statement = [...source.matchAll(/export\s*\{([^}]*)\}\s*;?\s*$/gm)].pop()
  if (!statement?.[1]) return undefined
  for (const part of statement[1].split(',')) {
    const [local, alias] = part.trim().split(/\s+as\s+/)
    if (local === name) return alias ?? local
  }
  return undefined
}
