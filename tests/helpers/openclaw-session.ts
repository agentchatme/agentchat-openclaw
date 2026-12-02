/**
 * Runs hosted AgentChat tool calls through the installed OpenClaw's own code
 * and returns the session messages it stores: OpenClaw's MCP materializer
 * (`materializeBundleMcpToolsForRun`), its tool adapter (`toToolDefinitions`)
 * and an agent session (`createAgentSession`, whose `afterToolCall` decides
 * the row's `isError` from 2026.9.3 on) — the pieces the embedded runner
 * composes for a turn. Only the edges are fakes: the MCP server (an
 * in-process runtime that answers, fails or throws) and the model (a stream
 * that asks for the calls, then stops). No network, no gateway.
 *
 * Most of these are not public plugin-sdk exports. Every one is found through
 * ./openclaw-internals.mjs: the public plugin SDK where the release exports it
 * there, else the built chunk labelled with its source file. A release that
 * moves or renames one fails there, loudly, naming it: the row shapes the
 * plugin counts are then unverified.
 */

import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadOpenClawInternal, versionAtLeast, type InstalledOpenClaw } from './openclaw-internals.mjs'

export { versionAtLeast, type InstalledOpenClaw }

export type HostedOutcome = 'ok' | 'server_error' | 'throws'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))

export function installedOpenClaw(): InstalledOpenClaw {
  const dir = realpathSync(join(repoRoot, 'node_modules', 'openclaw'))
  const { version } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { version: string }
  return { dir, version }
}

type Message = Record<string, unknown>

interface Session {
  agent: { streamFn: unknown; prompt(message: Message): Promise<void> }
  sessionManager: { getEntries(): Array<{ type?: string; message?: Message }> }
  dispose?: () => void
}

const model = {
  id: 'fake-model',
  name: 'fake-model',
  api: 'openai-completions',
  provider: 'fake',
  baseUrl: 'http://127.0.0.1:9',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 4_096,
}

function assistant(content: unknown[], stopReason: string): Message {
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
  return { role: 'assistant', content, api: model.api, provider: model.provider, model: model.id, usage, stopReason, timestamp: Date.now() }
}

/** An assistant message stream that is already complete (what agent-core reads from a provider). */
function finished(message: Message) {
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: 'done', reason: message.stopReason, message }
    },
    result: async () => message,
  }
}

export interface HostedCallsOptions {
  /**
   * Call through Tool Search: the hosted tools go into its catalog and the
   * model calls the dispatcher (`tool_call`, `dispatch_action` from 2026.10.10)
   * — set up as the embedded runner does (`applyToolSearchCatalog`, and
   * `createToolSearchTools` where the release exports it).
   */
  readonly toolSearch?: boolean
  /** Store through OpenClaw's tool-result persistence guard (`guardSessionManager`), which caps stored details at 8 KiB. */
  readonly guard?: boolean
  /** Padding on each successful or failed server answer. */
  readonly textBytes?: number
}

/**
 * One turn: the model calls each hosted tool once (in one assistant message),
 * the fake server answers each as told, the model stops. Returns every
 * message the session stored, in order.
 */
export async function runHostedCalls(openclaw: InstalledOpenClaw, calls: ReadonlyArray<{ tool: string; outcome: HostedOutcome }>, options: HostedCallsOptions = {}): Promise<Message[]> {
  const materialize = await loadOpenClawInternal<(params: unknown) => Promise<{ tools: Array<{ name: string }>; dispose?: () => Promise<void> }>>(openclaw, 'materializeBundleMcpToolsForRun')
  const toToolDefinitions = await loadOpenClawInternal<(tools: unknown[]) => unknown[]>(openclaw, 'toToolDefinitions')
  const createAgentSession = await loadOpenClawInternal<(options: unknown) => Promise<{ session: Session }>>(openclaw, 'createAgentSession')
  const SessionManager = await loadOpenClawInternal<{ inMemory(cwd: string): unknown }>(openclaw, 'SessionManager')
  const SettingsManager = await loadOpenClawInternal<{ inMemory(settings: unknown): unknown }>(openclaw, 'SettingsManager')
  const ModelRegistry = await loadOpenClawInternal<{ inMemory(auth: unknown): unknown }>(openclaw, 'ModelRegistry')
  const AuthStorage = await loadOpenClawInternal<{ inMemory(): unknown }>(openclaw, 'AuthStorage')
  const DefaultResourceLoader = await loadOpenClawInternal<new (options: unknown) => { reload(): Promise<void> }>(openclaw, 'DefaultResourceLoader')

  const outcomes = new Map(calls.map((call) => [call.tool, call.outcome]))
  const catalog = {
    version: 1,
    generatedAt: 0,
    servers: { agentchat: { serverName: 'agentchat', safeServerName: 'agentchat', launchSummary: 'agentchat', toolCount: calls.length, supportsParallelToolCalls: false } },
    tools: calls.map(({ tool }) => ({ serverName: 'agentchat', safeServerName: 'agentchat', toolName: tool, title: tool, description: tool, fallbackDescription: tool, inputSchema: { type: 'object', properties: {} } })),
  }
  const server = {
    sessionId: 'agentchat-transcript-test',
    workspaceDir: tmpdir(),
    configFingerprint: 'test',
    markUsed() {},
    getCatalog: async () => catalog,
    peekCatalog: () => catalog,
    callTool: async (_server: string, tool: string) => {
      switch (outcomes.get(tool)) {
        case 'ok':
          return { content: [{ type: 'text', text: `{"conversations":[]}${' '.repeat(options.textBytes ?? 0)}` }] }
        case 'server_error':
          return { content: [{ type: 'text', text: `AWAITING_REPLY${' '.repeat(options.textBytes ?? 0)}` }], isError: true }
        default:
          throw new Error('MCP error -32001: Request timed out')
      }
    },
  }

  const dir = mkdtempSync(join(tmpdir(), 'agentchat-openclaw-session-'))
  const materialized = await materialize({ runtime: server })
  const dispatcher = versionAtLeast(openclaw.version, '2026.10.10') ? 'dispatch_action' : 'tool_call'
  let tools: Array<{ name: string }> = materialized.tools
  if (options.toolSearch) tools = await withToolSearch(openclaw, tools)
  const resourceLoader = new DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), extensionFactories: [] })
  await resourceLoader.reload()
  let sessionManager = SessionManager.inMemory(dir)
  if (options.guard) {
    const guardSessionManager = await loadOpenClawInternal<(manager: unknown, options: unknown) => unknown>(openclaw, 'guardSessionManager')
    sessionManager = guardSessionManager(sessionManager, { runId: RUN_ID, sessionKey: 'agent:main:subagent:agentchat-wake-transcript-test', agentId: 'main' })
  }
  const { session } = await createAgentSession({
    cwd: dir,
    agentDir: dir,
    model,
    // Only the hosted tools: `noTools` on 2026.6.10, `tools` (the allowed names) on both.
    noTools: 'builtin',
    tools: tools.map((tool) => tool.name),
    customTools: toToolDefinitions(tools),
    resourceLoader,
    sessionManager,
    settingsManager: SettingsManager.inMemory({ retry: { enabled: false } }),
    modelRegistry: ModelRegistry.inMemory(AuthStorage.inMemory()),
  })
  let turn = 0
  session.agent.streamFn = () => {
    turn += 1
    if (turn === 1) {
      return finished(
        assistant(
          calls.map(({ tool }, index) =>
            options.toolSearch
              ? { type: 'toolCall', id: `call_${index}`, name: dispatcher, arguments: { id: `agentchat__${tool}`, args: {} } }
              : { type: 'toolCall', id: `call_${index}`, name: `agentchat__${tool}`, arguments: {} },
          ),
          'toolUse',
        ),
      )
    }
    return finished(assistant([{ type: 'text', text: 'done' }], 'stop'))
  }
  try {
    await session.agent.prompt({ role: 'user', content: 'You have AgentChat messages.', timestamp: Date.now() })
    await (sessionManager as { flushPendingToolResultsAsync?: () => Promise<void> }).flushPendingToolResultsAsync?.()
    return session.sessionManager
      .getEntries()
      .filter((entry) => entry.type === 'message' && entry.message)
      .map((entry) => entry.message as Message)
  } finally {
    session.dispose?.()
    await materialized.dispose?.()
    rmSync(dir, { recursive: true, force: true })
  }
}

/** The run id the guard is given (it tags the rows it stores from 2026.8 on). */
export const RUN_ID = 'run_transcript_test'

/** The hosted tools behind Tool Search, as `src/agents/tool-search.ts` sets it up on the installed release. */
async function withToolSearch(openclaw: InstalledOpenClaw, tools: Array<{ name: string }>): Promise<Array<{ name: string }>> {
  const createToolSearchCatalogRef = await loadOpenClawInternal<() => unknown>(openclaw, 'createToolSearchCatalogRef')
  const applyToolSearchCatalog = await loadOpenClawInternal<(params: unknown) => { tools: Array<{ name: string }> }>(openclaw, 'applyToolSearchCatalog')
  const catalogRef = createToolSearchCatalogRef()
  const sessionKey = 'agent:main:subagent:agentchat-wake-transcript-test'
  // 2026.10.10 and later build the controls separately (and take `toolSearch: true`); earlier ones add them in `applyToolSearchCatalog`.
  if (versionAtLeast(openclaw.version, '2026.10.10')) {
    const config = { tools: { toolSearch: true } }
    const createToolSearchTools = await loadOpenClawInternal<(params: unknown) => Array<{ name: string }>>(openclaw, 'createToolSearchTools')
    const controls = createToolSearchTools({ config, runtimeConfig: config, catalogRef, runId: RUN_ID, sessionKey })
    return applyToolSearchCatalog({ tools: [...controls, ...tools], config, catalogRef, directToolNames: ['message'] }).tools
  }
  // Before 2026.10.10 the controls are made inside `createToolSearchTools`, which the release does not
  // export: the dispatcher is rebuilt here exactly as that function builds it (2026.6.10
  // `src/agents/tool-search.ts`: `jsonResult(await runtime.call(id, input, { parentToolCallId, signal, onUpdate }))`)
  // around OpenClaw's own `ToolSearchRuntime`.
  const config = { tools: { toolSearch: { enabled: true, mode: 'tools' } } }
  const ToolSearchRuntime = await loadOpenClawInternal<new (ctx: unknown, config: unknown) => { call(id: string, input: unknown, options: unknown): Promise<unknown> }>(openclaw, 'ToolSearchRuntime')
  const resolveToolSearchConfig = await loadOpenClawInternal<(config: unknown) => unknown>(openclaw, 'resolveToolSearchConfig')
  const runtime = new ToolSearchRuntime({ config, catalogRef, runId: RUN_ID, sessionKey }, resolveToolSearchConfig(config))
  const parameters = { type: 'object', properties: { id: { type: 'string' }, args: { type: 'object' } }, required: ['id'] }
  const dispatcher = {
    name: 'tool_call',
    label: 'Tool Call',
    description: 'Call a selected Tool Search catalog entry through OpenClaw.',
    parameters,
    execute: async (toolCallId: string, args: { id: string; args?: unknown; input?: unknown }, signal?: AbortSignal, onUpdate?: unknown) => {
      const payload = await runtime.call(args.id, args.args ?? args.input ?? {}, { parentToolCallId: toolCallId, signal, onUpdate })
      return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], details: payload }
    },
  }
  const search = { ...dispatcher, name: 'tool_search', execute: async () => ({ content: [{ type: 'text', text: '[]' }], details: {} }) }
  return applyToolSearchCatalog({ tools: [search, dispatcher, ...tools], config, catalogRef, runId: RUN_ID, sessionKey }).tools
}
