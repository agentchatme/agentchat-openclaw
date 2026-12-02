/**
 * The gateway adapter: what `startAccount` does before any socket opens, and
 * how the SDK socket's events map onto OpenClaw's status snapshot.
 *
 *   - more than one configured account → the integration refuses to start
 *     (one error line, status says so), nothing is registered;
 *   - AGENTCHAT_WAKE=off (or the old AGENTCHAT_DOORBELL=off) → nothing is
 *     registered, status says so;
 *   - otherwise one integration is registered for the account, after the
 *     served texts were fetched;
 *   - a rejected key is ONE error line and ONE steady `blocked` status until
 *     a HELLO is accepted again, whatever the SDK reports meanwhile.
 *
 * The registry and the SDK client are mocked; the abort signal is
 * pre-aborted so `startAccount` returns at once.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

vi.mock('../../src/binding/runtime-registry.js', () => ({
  registerIntegration: vi.fn(async () => ({})),
  unregisterIntegration: vi.fn(async () => undefined),
  getIntegration: vi.fn(() => undefined),
}))

vi.mock('../../src/binding/sdk-client.js', async () => {
  const { SERVED_TEXTS } = await import('../helpers/texts.js')
  const client = {
    texts: { get: vi.fn(async () => SERVED_TEXTS) },
    listGroupInvites: vi.fn(async () => []),
    inbox: { tray: vi.fn() },
    decisions: { record: vi.fn() },
  }
  return { getClient: () => client, createSdkClient: () => client }
})

import { agentchatGatewayAdapter, resetHostedMcpUpdateWarningsForTest, statusStateFor, updateHostedMcpEntry, waitUntilAbort } from '../../src/binding/gateway.js'
import { resetPluginRuntimeForTest, setPluginRuntime } from '../../src/integration/runtime-holder.js'
import { hostedMcpServerEntry } from '../../src/integration/mcp.js'
import { registerIntegration } from '../../src/binding/runtime-registry.js'
import { writeAgentsAnchor } from '../../src/binding/agents-anchor.js'
import { parseChannelConfig } from '../../src/config-schema.js'
import { IntegrationSocket } from '../../src/integration/socket.js'
import { silentLogger } from '../helpers/logger.js'
import { MockWebSocket, MockWebSocketCtor, messageNew } from '../helpers/mock-websocket.js'

/** What `build` receives: a socket binding; `realtime: null` builds the loop with no socket (wakes only through `wake()`). */
const NO_SOCKET = { realtime: null } as never

async function disposeBuilt(result: { loop: { stop(): Promise<void> } | null; textsCache?: { stop(): void } | null }): Promise<void> {
  await result.loop?.stop()
  result.textsCache?.stop()
}
import { IDENTITY_LINE } from '../helpers/texts.js'

const KEY = ['ac', 'g'.repeat(24)].join('_')

function config(observability: { logLevel: 'trace' | 'debug' | 'info' | 'warn' | 'error'; redactKeys: string[] } = { logLevel: 'info', redactKeys: [] }) {
  return {
    apiKey: KEY,
    apiBase: 'https://api.agentchat.me',
    agentHandle: 'alice',
    reconnect: { initialBackoffMs: 1000, maxBackoffMs: 30000, jitterRatio: 0.2 },
    ping: { intervalMs: 45000, timeoutMs: 30000 },
    outbound: { maxInFlight: 256, sendTimeoutMs: 15000 },
    observability,
  }
}

function ctxFor(cfg: object, accountId = 'default', observability?: Parameters<typeof config>[0]) {
  const aborted = new AbortController()
  aborted.abort()
  let status: Record<string, unknown> = { accountId }
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  return {
    ctx: {
      cfg,
      accountId,
      account: { accountId, enabled: true, configured: true, parseError: null, config: config(observability) },
      runtime: {},
      abortSignal: aborted.signal,
      log,
      getStatus: () => status,
      setStatus: (next: Record<string, unknown>) => {
        status = next
      },
      channelRuntime: undefined,
    },
    log,
    status: () => status,
  }
}

const ENV_KEYS = ['AGENTCHAT_WAKE', 'AGENTCHAT_DOORBELL', 'AGENTCHAT_REPLY_GATE_FAIL_OPEN'] as const
const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}

beforeEach(() => {
  vi.mocked(registerIntegration).mockClear()
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key]
    delete process.env[key]
  }
})
afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
})

describe('gateway.startAccount', () => {
  it('refuses to start when more than one account is configured: one error line, status not running, nothing registered', async () => {
    const cfg = { channels: { agentchat: { accounts: { a: { apiKey: KEY }, b: { apiKey: KEY } } } } }
    const { ctx, log, status } = ctxFor(cfg, 'a')
    await agentchatGatewayAdapter.startAccount!(ctx as never)
    expect(registerIntegration).not.toHaveBeenCalled()
    expect(log.error).toHaveBeenCalledTimes(1)
    expect(String(log.error.mock.calls[0]![0])).toMatch(/integration not started — 2 AgentChat accounts are configured \(a, b\); this release runs one account per gateway/)
    expect(status()).toMatchObject({ running: false, connected: false, lifecycle: 'blocked' })
    expect((status().lastDisconnect as { error: string }).error).toMatch(/one account per gateway/)
    // `lastError`: what `openclaw channels status` prints for a blocked account (the reason, not only "health:blocked").
    expect(status().lastError).toMatch(/2 AgentChat accounts are configured \(a, b\); this release runs one account per gateway/)
  })

  describe('AGENTCHAT_API_KEY in the gateway environment that is not the account key (T6-F10)', () => {
    const previous = process.env.AGENTCHAT_API_KEY
    afterEach(() => {
      if (previous === undefined) delete process.env.AGENTCHAT_API_KEY
      else process.env.AGENTCHAT_API_KEY = previous
    })

    it('another key exported in the shell that started the gateway: the integration refuses to start, plainly — no socket, no gate, no turn acting as another agent', async () => {
      const other = ['ac', 'o'.repeat(24)].join('_')
      process.env.AGENTCHAT_API_KEY = other
      const { ctx, log, status } = ctxFor({ channels: { agentchat: { apiKey: KEY, agentHandle: 'alice' } } })
      await agentchatGatewayAdapter.startAccount!(ctx as never)
      expect(registerIntegration).not.toHaveBeenCalled()
      expect(log.error).toHaveBeenCalledTimes(1)
      const line = String(log.error.mock.calls[0]![0])
      expect(line).toMatch(/integration not started — AGENTCHAT_API_KEY in the gateway's environment is not the key channels\.agentchat is configured with, so the hosted AgentChat tools in its turns would act as another agent/)
      expect(line).toContain('unset AGENTCHAT_API_KEY')
      expect(line).toContain('openclaw gateway restart')
      expect(line).not.toContain(other)
      expect(line).not.toContain(KEY)
      expect(status()).toMatchObject({ running: false, connected: false, statusState: 'not-linked', lifecycle: 'blocked' })
      expect((status().lastDisconnect as { error: string }).error).toMatch(/is not the key channels\.agentchat is configured with/)
      // One sentence there (OpenClaw prints it twice: on the account line and under Warnings); the log has the full text.
      expect(status().lastError).toBe(
        "AGENTCHAT_API_KEY in the gateway's environment is not the account's key, so the integration did not start (its turns would act as another agent): " +
          'unset it in the shell that started the gateway, or after a key change run `openclaw doctor --fix`; then restart the gateway (`openclaw gateway restart`). The gateway log says more.',
      )
    })

    it('the same key (OpenClaw loaded it from the state-dir .env) starts as usual', async () => {
      process.env.AGENTCHAT_API_KEY = KEY
      const { ctx, log } = ctxFor({ channels: { agentchat: { apiKey: KEY, agentHandle: 'alice' } } })
      await agentchatGatewayAdapter.startAccount!(ctx as never)
      expect(registerIntegration).toHaveBeenCalledTimes(1)
      expect(log.error).not.toHaveBeenCalled()
    })
  })

  it('a key kept in plain text in openclaw.json (an earlier release) still starts, with one line pointing at doctor --fix (T6-F09 migration)', async () => {
    const { ctx, log } = ctxFor({ channels: { agentchat: { apiKey: KEY, agentHandle: 'alice' } } })
    ;(ctx.account as { config: Record<string, unknown> }).config = { ...config(), apiKeySource: 'config' }
    await agentchatGatewayAdapter.startAccount!(ctx as never)
    expect(registerIntegration).toHaveBeenCalledTimes(1)
    expect(log.warn.mock.calls.map((c) => String(c[0]))).toContain(
      "[agentchat:default] the API key is in plain text in openclaw.json (channels.agentchat.apiKey), a file the agent's own file tools can read — run `openclaw doctor --fix` to move it to an owner-only key file",
    )
  })

  it('AGENTCHAT_WAKE=off: no socket, no wakes, no turns; tools and manual stay placed', async () => {
    process.env.AGENTCHAT_WAKE = 'off'
    const { ctx, log, status } = ctxFor({ channels: { agentchat: { apiKey: KEY } } })
    await agentchatGatewayAdapter.startAccount!(ctx as never)
    expect(registerIntegration).not.toHaveBeenCalled()
    expect(String(log.info.mock.calls[0]![0])).toMatch(/AGENTCHAT_WAKE=off — no socket, no wakes, no turns/)
    expect(status()).toMatchObject({ running: false, connected: false, linked: true, lifecycle: 'stopped' })
  })

  it('the old spelling AGENTCHAT_DOORBELL=off still switches it off and names the new variable', async () => {
    process.env.AGENTCHAT_DOORBELL = 'off'
    const { ctx, log, status } = ctxFor({ channels: { agentchat: { apiKey: KEY } } })
    await agentchatGatewayAdapter.startAccount!(ctx as never)
    expect(registerIntegration).not.toHaveBeenCalled()
    expect(String(log.info.mock.calls[0]![0])).toMatch(/AGENTCHAT_DOORBELL=off .*AGENTCHAT_DOORBELL is the old spelling; AGENTCHAT_WAKE is the new one/)
    expect(status().lifecycle).toBe('stopped')
  })

  it('the new variable wins over the old one', async () => {
    process.env.AGENTCHAT_DOORBELL = 'off'
    process.env.AGENTCHAT_WAKE = 'on'
    const { ctx } = ctxFor({ channels: { agentchat: { apiKey: KEY, agentHandle: 'alice' } } })
    await agentchatGatewayAdapter.startAccount!(ctx as never)
    expect(registerIntegration).toHaveBeenCalledTimes(1)
  })

  it('one configured account: fetches the texts, registers one integration for it and never touches process.env', async () => {
    const before = process.env.AGENTCHAT_API_KEY
    delete process.env.AGENTCHAT_API_KEY
    try {
      const { ctx, log } = ctxFor({ channels: { agentchat: { apiKey: KEY, agentHandle: 'alice' } } })
      await agentchatGatewayAdapter.startAccount!(ctx as never)
      expect(registerIntegration).toHaveBeenCalledTimes(1)
      expect(vi.mocked(registerIntegration).mock.calls[0]![0]).toMatchObject({ accountId: 'default' })
      expect(process.env.AGENTCHAT_API_KEY).toBeUndefined()
      expect(log.error).not.toHaveBeenCalled()
      expect(log.warn).not.toHaveBeenCalled()
    } finally {
      if (before !== undefined) process.env.AGENTCHAT_API_KEY = before
    }
  })

  it('the first served copy refreshes a placed identity line that differs (an install upgraded from a release that bundled the line)', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-gateway-ws-'))
    try {
      const cfg = { agents: { defaults: { workspace } }, channels: { agentchat: { apiKey: KEY, agentHandle: 'alice' } } }
      const bundled = 'I am @alice on AgentChat (api.agentchat.me). On any AgentChat wake I call agentchat_inbox first and decide per card.'
      await writeAgentsAnchor({ cfg: cfg as never, handle: 'alice', text: bundled })
      const { ctx, log } = ctxFor(cfg)
      await agentchatGatewayAdapter.startAccount!(ctx as never)
      const content = fs.readFileSync(path.join(workspace, 'AGENTS.md'), 'utf8')
      expect(content).toContain(IDENTITY_LINE)
      expect(content).not.toContain(bundled)
      expect(log.info.mock.calls.some((c) => /identity line refreshed from the served texts/.test(String(c[0])))).toBe(true)
      // A second start with the same served copy leaves the file alone.
      const before = fs.readFileSync(path.join(workspace, 'AGENTS.md'), 'utf8')
      await agentchatGatewayAdapter.startAccount!(ctxFor(cfg).ctx as never)
      expect(fs.readFileSync(path.join(workspace, 'AGENTS.md'), 'utf8')).toBe(before)
      for (const call of vi.mocked(registerIntegration).mock.calls) await disposeBuilt(call[0].build(NO_SOCKET))
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('AGENTCHAT_REPLY_GATE_FAIL_OPEN is no longer honoured: one warning, the integration still starts', async () => {
    process.env.AGENTCHAT_REPLY_GATE_FAIL_OPEN = '1'
    const { ctx, log } = ctxFor({ channels: { agentchat: { apiKey: KEY, agentHandle: 'alice' } } })
    await agentchatGatewayAdapter.startAccount!(ctx as never)
    expect(registerIntegration).toHaveBeenCalledTimes(1)
    expect(log.warn.mock.calls.map((c) => String(c[0]))).toEqual([expect.stringMatching(/AGENTCHAT_REPLY_GATE_FAIL_OPEN is set but no longer honoured/)])
  })

  it('skips disabled and unconfigured accounts', async () => {
    const { ctx } = ctxFor({ channels: { agentchat: { apiKey: KEY } } })
    await agentchatGatewayAdapter.startAccount!({ ...ctx, account: { ...ctx.account, enabled: false } } as never)
    await agentchatGatewayAdapter.startAccount!({ ...ctx, account: { ...ctx.account, configured: false, config: null } } as never)
    expect(registerIntegration).not.toHaveBeenCalled()
  })

  it('waitUntilAbort runs the cleanup before resolving', async () => {
    const controller = new AbortController()
    const order: string[] = []
    const waiting = waitUntilAbort(controller.signal, async () => {
      order.push('cleanup')
    }).then(() => order.push('resolved'))
    controller.abort()
    await waiting
    expect(order).toEqual(['cleanup', 'resolved'])
  })

  it("statusStateFor maps the SDK's states onto OpenClaw's vocabulary", async () => {
    expect(statusStateFor('ready')).toBe('linked')
    expect(statusStateFor('blocked')).toBe('not-linked')
    expect(statusStateFor('stopped')).toBe('configured')
    expect(statusStateFor('idle')).toBe('configured')
    expect(statusStateFor('connecting')).toBe('unstable')
    expect(statusStateFor('backoff')).toBe('unstable')
  })
})

describe("gateway.startAccount — the account's observability settings apply to OpenClaw's log", () => {
  const cfg = { channels: { agentchat: { apiKey: KEY, agentHandle: 'alice' } } }
  const servedLine = (log: ReturnType<typeof ctxFor>['log']) => log.info.mock.calls.map((call) => String(call[0])).find((line) => line.startsWith('served texts in hand'))

  it('logLevel: an entry below it never reaches OpenClaw (the default, info, lets info through)', async () => {
    const shown = ctxFor(cfg)
    await agentchatGatewayAdapter.startAccount!(shown.ctx as never)
    expect(servedLine(shown.log)).toMatch(/^served texts in hand version=/)

    const quiet = ctxFor(cfg, 'default', { logLevel: 'warn', redactKeys: [] })
    await agentchatGatewayAdapter.startAccount!(quiet.ctx as never)
    expect(servedLine(quiet.log)).toBeUndefined()
  })

  it('logLevel holds for the plain-text lines too: at error, a start writes no debug, info or warn line', async () => {
    const shown = ctxFor(cfg, 'default', { logLevel: 'debug', redactKeys: [] })
    await agentchatGatewayAdapter.startAccount!(shown.ctx as never)
    expect(shown.log.info.mock.calls.length + shown.log.warn.mock.calls.length).toBeGreaterThan(0)

    const quiet = ctxFor(cfg, 'default', { logLevel: 'error', redactKeys: [] })
    await agentchatGatewayAdapter.startAccount!(quiet.ctx as never)
    expect(quiet.log.debug).not.toHaveBeenCalled()
    expect(quiet.log.info).not.toHaveBeenCalled()
    expect(quiet.log.warn).not.toHaveBeenCalled()
  })

  it('a refused start still says so at the default level: an error line is never below it', async () => {
    const two = { channels: { agentchat: { accounts: { a: { apiKey: KEY }, b: { apiKey: KEY } } } } }
    const { ctx, log } = ctxFor(two, 'a', { logLevel: 'error', redactKeys: [] })
    await agentchatGatewayAdapter.startAccount!(ctx as never)
    expect(log.error).toHaveBeenCalledTimes(1)
    expect(String(log.error.mock.calls[0]![0])).toMatch(/integration not started — 2 AgentChat accounts are configured/)
  })

  it('redactKeys: a field with one of those names is written as [REDACTED] in OpenClaw\'s log', async () => {
    const { ctx, log } = ctxFor(cfg, 'default', { logLevel: 'info', redactKeys: ['Source'] })
    await agentchatGatewayAdapter.startAccount!(ctx as never)
    expect(servedLine(log)).toMatch(/ source=\[REDACTED\]$/)
  })
})

describe('gateway.startAccount — lifecycle and the gate agent', () => {
  async function built(cfg: object = { channels: { agentchat: { apiKey: KEY, agentHandle: 'alice' } } }, observability?: Parameters<typeof config>[0]) {
    const harness = ctxFor(cfg, 'default', observability)
    let setStatusCalls = 0
    const original = harness.ctx.setStatus
    harness.ctx.setStatus = (next: Record<string, unknown>) => {
      setStatusCalls += 1
      original(next)
    }
    await agentchatGatewayAdapter.startAccount!(harness.ctx as never)
    const build = vi.mocked(registerIntegration).mock.calls.at(-1)![0].build
    const result = build(NO_SOCKET)
    return { ...harness, h: result.handlers, dispose: () => disposeBuilt(result), setStatusCalls: () => setStatusCalls }
  }

  it("reports lifecycle starting → ready → recovering → ready → stopped from the SDK's states", async () => {
    const { h, status, dispose } = await built()
    expect(status().lifecycle).toBe('starting')
    h.onStateChanged!('connecting', 'idle')
    expect(status().lifecycle).toBe('starting')
    h.onStateChanged!('ready', 'connecting')
    h.onConnected!(123)
    expect(status()).toMatchObject({ running: true, connected: true, linked: true, statusState: 'linked', lifecycle: 'ready', lastConnectedAt: 123 })
    // The gateway does not read closes; the state the SDK moves to after one is what it reports.
    expect(h.onDisconnected).toBeUndefined()
    h.onStateChanged!('backoff', 'ready')
    expect(status()).toMatchObject({ running: true, connected: false, statusState: 'unstable', lifecycle: 'recovering' })
    h.onStateChanged!('connecting', 'backoff')
    expect(status().lifecycle).toBe('recovering')
    h.onStateChanged!('ready', 'connecting')
    h.onConnected!(456)
    expect(status().lifecycle).toBe('ready')
    h.onStateChanged!('stopped', 'ready')
    expect(status()).toMatchObject({ running: false, connected: false, lifecycle: 'stopped' })
    await dispose()
  })

  it("a rejected key is one error line and one steady blocked status across the SDK's 10–15 min retries; an accepted HELLO clears it", async () => {
    // At logLevel debug, so the retries' debug lines are written (at the default, info, they are not).
    const { h, log, status, dispose, setStatusCalls } = await built(undefined, { logLevel: 'debug', redactKeys: [] })
    const errorLines = () => log.error.mock.calls.map((c) => String(c[0]))
    const warnLines = () => log.warn.mock.calls.map((c) => String(c[0]))
    const debugLines = () => log.debug.mock.calls.map((c) => String(c[0]))

    // The SDK's order for a rejected key: the close (not read here), the state `blocked`, then `blocked` with the code, the reason and the delay.
    h.onStateChanged!('blocked', 'connecting')
    h.onBlocked!({ code: 1008, reason: 'Invalid token', retryInMs: 720_000 })
    expect(errorLines()).toHaveLength(1)
    expect(errorLines()[0]).toMatch(
      /key rejected \(close 1008 Invalid token\) — the server refused the key; the SDK retries a fresh HELLO every 10–15 min until it is accepted \(next HELLO in about 12 min\); store a new key with openclaw channels add --channel agentchat \(Recover by email code, or --token-file <path>\), then restart the gateway \(openclaw gateway restart\) so the hosted tools use it too/,
    )
    expect(status()).toMatchObject({ running: false, connected: false, statusState: 'not-linked', lifecycle: 'blocked' })
    expect((status().lastDisconnect as { error: string }).error).toBe('key rejected: close 1008 Invalid token')
    // The reason in the field `openclaw channels status` prints for a blocked account.
    expect(status().lastError).toBe(
      'the server refused the API key (close 1008 Invalid token); store a new key with openclaw channels add --channel agentchat, then restart the gateway (openclaw gateway restart)',
    )
    const after = setStatusCalls()

    // Two retries rejected again, then one that fails on the network instead: debug lines only, the status does not move.
    for (const retry of [1, 2]) {
      h.onStateChanged!('connecting', 'blocked')
      h.onStateChanged!('blocked', 'connecting')
      h.onBlocked!({ code: 1008, reason: 'Invalid token', retryInMs: 600_000 + retry })
    }
    h.onStateChanged!('connecting', 'blocked')
    h.onStateChanged!('backoff', 'connecting')
    h.onError!(new Error('WebSocket error'))
    expect(errorLines()).toHaveLength(1)
    expect(warnLines()).toHaveLength(0)
    expect(setStatusCalls()).toBe(after)
    expect(status().lifecycle).toBe('blocked')
    expect(debugLines().filter((l) => /still blocked \(close 1008 Invalid token; next HELLO in about 10 min\)/.test(l))).toHaveLength(2)
    expect(debugLines().some((l) => /socket in backoff while blocked/.test(l))).toBe(true)
    expect(debugLines().some((l) => /socket error: WebSocket error/.test(l))).toBe(true)

    // The key is accepted again (rotated back, or the account reinstated): ready, one info line, latch cleared.
    h.onStateChanged!('connecting', 'backoff')
    h.onStateChanged!('ready', 'connecting')
    h.onConnected!(5)
    expect(status()).toMatchObject({ running: true, connected: true, statusState: 'linked', lifecycle: 'ready', lastError: null })
    expect(log.info.mock.calls.some((c) => /key accepted again — blocked cleared/.test(String(c[0])))).toBe(true)
    h.onError!(new Error('handshake timeout: no hello.ok within 15000ms'))
    expect(warnLines()).toEqual([expect.stringMatching(/socket error: handshake timeout/)])

    // A rejection after that is a new situation: one more error line, one more blocked status.
    h.onStateChanged!('backoff', 'ready')
    expect(status().lifecycle).toBe('recovering')
    h.onStateChanged!('connecting', 'backoff')
    h.onStateChanged!('blocked', 'connecting')
    h.onBlocked!({ code: 4401, reason: '', retryInMs: 900_000 })
    expect(errorLines()).toHaveLength(2)
    expect(errorLines()[1]).toMatch(/key rejected \(close 4401\) — /)
    expect(status().lifecycle).toBe('blocked')

    h.onStateChanged!('stopped', 'blocked')
    expect(status()).toMatchObject({ running: false, connected: false, lifecycle: 'stopped' })
    await dispose()
  })

  it('wires one in-memory recorder into the socket binding: connects and wake frames by reason, closes by code/initiator, readable as the snapshot the status probe shows', async () => {
    vi.useFakeTimers()
    try {
      const { dispose } = await built()
      const params = vi.mocked(registerIntegration).mock.calls.at(-1)![0]
      const metrics = params.socketOptions?.metrics
      expect(metrics).toBeDefined()
      expect(metrics!.snapshot).toBeTypeOf('function')
      expect(metrics!.snapshot!()).toEqual({ state: 'idle', wakes: {}, disconnects: {}, errors: {} })

      // The recorder the gateway handed over, driven by the real socket binding over the SDK and a mock wire.
      MockWebSocket.reset()
      const socket = new IntegrationSocket({
        config: parseChannelConfig({ apiKey: KEY, apiBase: 'https://api.agentchat.me', agentHandle: 'alice', reconnect: { initialBackoffMs: 1000, maxBackoffMs: 30000, jitterRatio: 0.2 } }),
        logger: silentLogger,
        metrics: metrics!,
        webSocket: MockWebSocketCtor,
      })
      try {
        socket.bind()
        await socket.realtime.connect()
        MockWebSocket.latest().simulateReady(['ack', 'heartbeat', 'rewake'])
        MockWebSocket.latest().simulateMessage({ type: 'wake', payload: { reason: 'unanswered', conversation_ids: ['conv_1'], step: 1, at: '2026-11-08T00:00:00.000Z' } })
        expect(metrics!.snapshot!()).toMatchObject({ state: 'ready', wakes: { connect: 1, unanswered: 1 } })

        // A close from the wire.
        MockWebSocket.latest().simulateClose(1006, 'abnormal')
        expect(metrics!.snapshot!().disconnects).toEqual({ '1006/server': 1 })

        // The SDK's own handshake deadline on the reconnect: 4000/client, one transport notice.
        vi.advanceTimersByTime(1000) // > the first backoff step
        expect(MockWebSocket.instances).toHaveLength(2)
        vi.advanceTimersByTime(15_000)
        expect(metrics!.snapshot!()).toMatchObject({
          state: 'backoff',
          disconnects: { '1006/server': 1, '4000/client': 1 },
          errors: { transport: 1 },
        })
      } finally {
        socket.realtime.disconnect()
        socket.stopped()
      }
      expect(metrics!.snapshot!().state).toBe('stopped')
      await dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('refusal and off report lifecycle blocked / stopped', async () => {
    const two = ctxFor({ channels: { agentchat: { accounts: { a: { apiKey: KEY }, b: { apiKey: KEY } } } } }, 'a')
    await agentchatGatewayAdapter.startAccount!(two.ctx as never)
    expect(two.status().lifecycle).toBe('blocked')
    process.env.AGENTCHAT_WAKE = 'off'
    const off = ctxFor({ channels: { agentchat: { apiKey: KEY } } })
    await agentchatGatewayAdapter.startAccount!(off.ctx as never)
    expect(off.status().lifecycle).toBe('stopped')
  })

  it('warns when the account is bound to a non-default agent and the llm override opt-in is missing; silent otherwise', async () => {
    const bound = {
      channels: { agentchat: { apiKey: KEY, agentHandle: 'alice' } },
      agents: { entries: { main: { default: true }, ops: {} } },
      bindings: [{ agentId: 'ops', match: { channel: 'agentchat' } }],
    }
    const h = ctxFor(bound)
    h.ctx.channelRuntime = { routing: { resolveAgentRoute: () => ({ agentId: 'ops', sessionKey: 'agent:ops:agentchat:direct:wake' }) } } as never
    await agentchatGatewayAdapter.startAccount!(h.ctx as never)
    expect(h.log.warn.mock.calls.some((c) => String(c[0]).includes('plugins.entries.agentchat.llm.allowAgentIdOverride'))).toBe(true)

    const optedIn = ctxFor({ ...bound, plugins: { entries: { agentchat: { llm: { allowAgentIdOverride: true } } } } })
    optedIn.ctx.channelRuntime = h.ctx.channelRuntime
    await agentchatGatewayAdapter.startAccount!(optedIn.ctx as never)
    expect(optedIn.log.warn.mock.calls.some((c) => String(c[0]).includes('allowAgentIdOverride'))).toBe(false)

    const plain = ctxFor({ channels: { agentchat: { apiKey: KEY, agentHandle: 'alice' } } })
    await agentchatGatewayAdapter.startAccount!(plain.ctx as never)
    expect(plain.log.warn.mock.calls.length).toBe(0)
  })
})

describe('gateway start — the hosted-tools entry names this client', () => {
  const OLD_ENTRY = { url: 'https://api.agentchat.me/mcp', transport: 'streamable-http', headers: { Authorization: 'Bearer ${AGENTCHAT_API_KEY}' } }

  beforeEach(() => resetHostedMcpUpdateWarningsForTest())
  afterEach(() => resetPluginRuntimeForTest())

  /** A runtime whose mutateConfigFile behaves as OpenClaw's: the callback's draft is committed unless it throws. */
  function fakeRuntime(file: { mcp?: unknown }, options: { mutate?: boolean; fail?: Error } = {}) {
    const writes: unknown[] = []
    const mutateConfigFile = vi.fn(async (params: { afterWrite: unknown; mutate: (draft: never) => unknown }) => {
      if (options.fail) throw options.fail
      const draft = structuredClone(file)
      await params.mutate(draft as never)
      Object.assign(file, draft)
      writes.push(params.afterWrite)
      return { result: undefined }
    })
    const runtime = { config: { current: () => structuredClone(file), ...(options.mutate === false ? {} : { mutateConfigFile }) } }
    return { runtime, writes, mutateConfigFile }
  }

  function harness(file: { mcp?: unknown }, options: { mutate?: boolean; fail?: Error } = {}) {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
    const { runtime, writes } = fakeRuntime(file, options)
    return { log, writes, run: () => updateHostedMcpEntry({ accountId: 'default', cfg: {} as never, log: log as never }, 'https://api.agentchat.me', KEY, () => runtime as never) }
  }

  it('brings an entry an earlier release wrote up to date at start, once, and says so', async () => {
    const file = { mcp: { servers: { agentchat: { ...OLD_ENTRY } } } }
    const h = harness(file)
    await h.run()
    expect(h.writes).toEqual([{ mode: 'auto' }])
    expect(file.mcp.servers.agentchat).toEqual(hostedMcpServerEntry())
    expect(String(h.log.info.mock.calls[0]![0])).toMatch(/^\[agentchat:default\] mcp\.servers\.agentchat now names this client to the hosted tools \(X-AgentChat-Client: openclaw\); under the default reload mode OpenClaw applies it without a restart$/)
    await h.run()
    expect(h.writes).toHaveLength(1)
  })

  it('writes nothing for a current, missing or hand-written entry', async () => {
    for (const file of [{ mcp: { servers: { agentchat: hostedMcpServerEntry() } } }, {}, { mcp: { servers: { agentchat: { url: 'https://proxy/mcp', transport: 'streamable-http' } } } }]) {
      const h = harness(file as { mcp?: unknown })
      await h.run()
      expect(h.writes).toHaveLength(0)
      expect(h.log.info).not.toHaveBeenCalled()
      expect(h.log.warn).not.toHaveBeenCalled()
    }
  })

  it('a runtime that cannot write is one warning naming doctor --fix — never a failed start, and not repeated on the next start', async () => {
    const readOnly = harness({ mcp: { servers: { agentchat: { ...OLD_ENTRY } } } }, { mutate: false })
    await expect(readOnly.run()).resolves.toBeUndefined()
    expect(String(readOnly.log.warn.mock.calls[0]![0])).toMatch(/does not name this client \(X-AgentChat-Client: openclaw\) and this OpenClaw cannot update its config from a plugin — run `openclaw doctor --fix`/)
    await readOnly.run()
    expect(readOnly.log.warn).toHaveBeenCalledTimes(1)
  })

  it('a failed write is one warning with the reason; in Nix mode it says to add the headers in the Nix-managed config', async () => {
    const failing = harness({ mcp: { servers: { agentchat: { ...OLD_ENTRY } } } }, { fail: new Error('config is locked') })
    await expect(failing.run()).resolves.toBeUndefined()
    expect(String(failing.log.warn.mock.calls[0]![0])).toMatch(/could not be updated to name this client \(config is locked\) — run `openclaw doctor --fix`/)
    resetHostedMcpUpdateWarningsForTest()
    const nix = harness({ mcp: { servers: { agentchat: { ...OLD_ENTRY } } } }, { fail: Object.assign(new Error('immutable'), { code: 'OPENCLAW_NIX_MODE_CONFIG_IMMUTABLE' }) })
    await nix.run()
    const line = String(nix.log.warn.mock.calls[0]![0])
    expect(line).toMatch(/read-only here \(Nix mode\) — add X-AgentChat-Client: openclaw to its headers in the Nix-managed config/)
    expect(line).not.toContain('doctor --fix')
  })

  it('startAccount runs it: the live config of the plugin runtime shows an old entry, and the start writes the update', async () => {
    process.env.AGENTCHAT_WAKE = 'off'
    const file = { mcp: { servers: { agentchat: { ...OLD_ENTRY } } } }
    const { runtime, mutateConfigFile } = fakeRuntime(file)
    setPluginRuntime(runtime as never)
    const { ctx, log } = ctxFor({ channels: { agentchat: { apiKey: KEY } } })
    await agentchatGatewayAdapter.startAccount!(ctx as never)
    await vi.waitFor(() => expect(mutateConfigFile).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(log.info.mock.calls.some((c) => String(c[0]).includes('now names this client'))).toBe(true))
    expect(file.mcp.servers.agentchat).toEqual(hostedMcpServerEntry())
  })
})
