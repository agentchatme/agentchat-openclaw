/**
 * What the commands ask a running gateway, and how (OpenClaw's gateway RPC
 * and config writer stand in as mocks; the real ones run in
 * ./openclaw-gateway.test.ts):
 *
 * - every setup call asks for `operator.read` only, so no pending scope
 *   upgrade is ever left behind; `config.patch` is never called;
 * - the config is read through the gateway right before the file write, and
 *   only a gateway that runs this config file (path and hash) is asked about
 *   its tools;
 * - the tools' key is the bearer from the live config, never a fallback to
 *   the gateway's environment;
 * - a failed call is said in this plugin's words: never OpenClaw's error
 *   text or a pairing request id;
 * - `release` asks for the one scope its method needs.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const calls: Array<{ method: string; params: unknown; extra: { scopes?: string[] } | undefined }> = []
let answer: (method: string) => unknown = () => ({})
vi.mock('openclaw/plugin-sdk/gateway-runtime', () => ({
  callGatewayFromCli: async (method: string, _opts: unknown, params: unknown, extra?: { scopes?: string[] }) => {
    calls.push({ method, params, extra })
    const result = answer(method)
    if (result instanceof Error) throw result
    return result
  },
}))

let configPath = ''
const writes: string[] = []
vi.mock('openclaw/plugin-sdk/config-mutation', () => ({
  readConfigFileSnapshotForWrite: async () => ({ snapshot: { path: configPath, hash: 'h-local', sourceConfig: {} } }),
  mutateConfigFile: async (params: { mutate: (draft: Record<string, unknown>) => void }) => {
    const draft: Record<string, unknown> = {}
    params.mutate(draft)
    writes.push(JSON.stringify(draft))
  },
}))

import { askGatewayToolsKey, gatewayNoAnswer, keyDigest, UNKNOWN_QUESTION } from '../../src/binding/tools-key.js'
import { addReleaseCommand, releaseFailure } from '../../src/binding/release.js'
import { cliHost, gatewayRunsConfig, type CliCommand } from '../../src/signup/cli.js'

/** What OpenClaw 2026.6.10 threw at the reviewer for a CLI device paired for reading only. */
const PAIRING_ERROR = Object.assign(new Error('gateway closed (1008): pairing required: scope upgrade pending approval (requestId 4f3c2b1a-9d8e-4c7b-a6f5-0e1d2c3b4a59)'), {
  gatewayCode: 'NOT_PAIRED',
})

/** A digest as the gateway answers it (made at run time: no literal looks like a secret to the scan). */
const DIGEST = keyDigest(`digest-of-${'x'.repeat(8)}`)

let dir: string
beforeEach(() => {
  calls.length = 0
  writes.length = 0
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-gateway-calls-'))
  configPath = path.join(dir, 'openclaw.json')
  fs.writeFileSync(configPath, '{}\n')
})
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('asking the gateway which key its tools send', () => {
  it('asks with operator.read only, and takes the live config’s bearer — never the environment’s variable', async () => {
    answer = () => ({ key: DIGEST })
    expect(await askGatewayToolsKey()).toEqual({ answered: true, key: DIGEST })
    expect(calls).toEqual([{ method: 'agentchat.toolsKey', params: {}, extra: { progress: false, scopes: ['operator.read'] } }])
    // A gateway of the earlier build of this branch also said its environment's digest: not the tools' key.
    answer = () => ({ key: null, env: DIGEST })
    expect(await askGatewayToolsKey()).toEqual({ answered: true, key: null })
  })

  it('a refusal is said in this plugin’s words: never OpenClaw’s text, never a request id', async () => {
    answer = () => PAIRING_ERROR
    const result = await askGatewayToolsKey()
    expect(result).toEqual({ answered: false, reason: 'it did not let this command ask (device pairing)', retry: 'never' })
    expect(JSON.stringify(result)).not.toMatch(/requestId|4f3c2b1a|pairing required|scope upgrade/)
  })

  it('a gateway that asks for operator.admin does not know the question (2026.12.1: an earlier plugin release still loaded), never device pairing', async () => {
    // What a 2026.12.1 gateway answered while it still ran 0.12.2, after `plugins install --force` of 0.13.0 from the agent's turn (lab, 2026-12-02).
    answer = () => Object.assign(new Error('missing scope: operator.admin'), { gatewayCode: 'FORBIDDEN' })
    expect(await askGatewayToolsKey()).toEqual({ answered: false, reason: UNKNOWN_QUESTION, retry: 'brief' })
    // The structured form OpenClaw's gateway protocol also carries.
    answer = () => Object.assign(new Error('forbidden'), { gatewayCode: 'FORBIDDEN', details: { code: 'MISSING_SCOPE', missingScope: 'operator.admin', requiredScopes: ['operator.admin'] } })
    expect(await askGatewayToolsKey()).toEqual({ answered: false, reason: UNKNOWN_QUESTION, retry: 'brief' })
    // 2026.6.10, the floor: the same refusal as INVALID_REQUEST, the message only.
    answer = () => Object.assign(new Error('missing scope: operator.admin'), { gatewayCode: 'INVALID_REQUEST' })
    expect(await askGatewayToolsKey()).toEqual({ answered: false, reason: UNKNOWN_QUESTION, retry: 'brief' })
    // With edge-auth headers configured, OpenClaw's CLI appends a pairing hint to the message: still the method, not pairing.
    answer = () => Object.assign(new Error('missing scope: operator.admin\nFix: this device is not paired with the gateway behind the edge proxy.'), { gatewayCode: 'FORBIDDEN' })
    expect(await askGatewayToolsKey()).toEqual({ answered: false, reason: UNKNOWN_QUESTION, retry: 'brief' })
    // The scope this method does need, refused: a device to approve, as before.
    answer = () => Object.assign(new Error('missing scope: operator.read'), { gatewayCode: 'FORBIDDEN' })
    expect(await askGatewayToolsKey()).toEqual({ answered: false, reason: 'it did not let this command ask (device pairing)', retry: 'never' })
    // `release` does need operator.admin: there the same answer still names the device to approve.
    expect(releaseFailure(Object.assign(new Error('missing scope: operator.admin'), { gatewayCode: 'FORBIDDEN' }))).toContain('It needs this device approved for operator.admin')
  })

  it('names the kind of failure, nothing more', () => {
    expect(gatewayNoAnswer(new Error('connect ECONNREFUSED 127.0.0.1:18789'))).toBe('no gateway answered')
    expect(gatewayNoAnswer(new Error('gateway closed (1006 abnormal closure): no close reason'))).toBe('no gateway answered')
    expect(gatewayNoAnswer(new Error('gateway timeout after 5000ms'))).toBe('it did not answer in time')
    // A gateway that does not know the question: another plugin release, or (before 2026.8.1) the plugin's runtime not loaded until set up.
    expect(gatewayNoAnswer(Object.assign(new Error('unknown method: agentchat.toolsKey'), { gatewayCode: 'INVALID_REQUEST' }))).toBe(UNKNOWN_QUESTION)
    expect(gatewayNoAnswer(new Error('unauthorized: gateway token mismatch'))).toBe("it refused this command's gateway credentials")
    // What OpenClaw throws before any connection when no gateway is set up here (no token, no paired device).
    const noCredentials = Object.assign(
      new Error('gateway agentchat.toolsKey requires credentials before opening a websocket\nFix: configure gateway.auth token/password, pair this device, or pass --token/--password.\nConfig: /home/a/.openclaw/openclaw.json'),
      { name: 'GatewayCredentialsRequiredError' },
    )
    expect(gatewayNoAnswer(noCredentials)).toBe('this command has no way in: no gateway token or password is configured, and this device is not paired')
    expect(gatewayNoAnswer(new Error('something else entirely'))).toBe('its answer was an error')
  })
})

describe('the config write', () => {
  it('reads the config through the gateway (read scope) right before the file write; never config.patch', async () => {
    answer = (method) => (method === 'config.get' ? { path: configPath, hash: 'h-local' } : { key: null })
    const host = cliHost('default', () => ({}))
    const route = await host.config.write((draft) => {
      ;(draft as Record<string, unknown>).marker = 1
    })
    expect(route).toBe('gateway')
    expect(writes).toEqual(['{"marker":1}'])
    expect(calls.map((call) => call.method)).toEqual(['config.get'])
    expect(calls.every((call) => JSON.stringify(call.extra?.scopes) === '["operator.read"]')).toBe(true)
    // Asked about its tools afterwards: the same gateway, read scope; the revisions read before the tools' answer.
    await host.gatewayToolsKey()
    expect(calls.map((call) => call.method)).toEqual(['config.get', 'config.get', 'agentchat.toolsKey'])
    expect(calls.some((call) => call.method === 'config.patch')).toBe(false)
  })

  it('says whether the config the gateway reads is the one it applied (2026.12.1 config.get), only when both revisions are strings', async () => {
    const host = () => cliHost('default', () => ({}))
    let revision: Record<string, unknown> = { configRevisionHash: 'rev-2', appliedConfigHash: 'rev-1' }
    answer = (method) => (method === 'config.get' ? { path: configPath, hash: 'h-local', ...revision } : { key: null })
    expect(await host().gatewayToolsKey()).toEqual({ answered: true, key: null, configApplied: false })
    revision = { configRevisionHash: 'rev-2', appliedConfigHash: 'rev-2' }
    expect(await host().gatewayToolsKey()).toEqual({ answered: true, key: null, configApplied: true })
    // The tools already send the key the caller hopes for: nothing more to ask.
    calls.length = 0
    answer = (method) => (method === 'config.get' ? { path: configPath, hash: 'h-local', configRevisionHash: 'rev-2', appliedConfigHash: 'rev-2' } : { key: DIGEST })
    expect(await host().gatewayToolsKey(DIGEST)).toEqual({ answered: true, key: DIGEST })
    // Ownership, then the revisions, then the tools: the revisions are never read after the tools' answer.
    expect(calls.map((call) => call.method)).toEqual(['config.get', 'config.get', 'agentchat.toolsKey'])
    answer = (method) => (method === 'config.get' ? { path: configPath, hash: 'h-local', ...revision } : { key: null })
    // 2026.12.1 before any config is applied: a null applied revision is no claim.
    revision = { configRevisionHash: 'rev-2', appliedConfigHash: null }
    expect(await host().gatewayToolsKey()).toEqual({ answered: true, key: null })
    // 2026.6.10 answers neither field: no claim either way.
    revision = {}
    expect(await host().gatewayToolsKey()).toEqual({ answered: true, key: null })
    expect(calls.every((call) => JSON.stringify(call.extra?.scopes) === '["operator.read"]')).toBe(true)
  })

  it('no gateway: the file is written, and whether one runs cannot be told', async () => {
    answer = () => new Error('connect ECONNREFUSED 127.0.0.1:18789')
    const host = cliHost('default', () => ({}))
    expect(await host.config.write(() => undefined)).toBe('file')
    expect(writes).toHaveLength(1)
    expect(await host.gatewayToolsKey()).toEqual({ answered: false, reason: 'no gateway answered', retry: 'restart' })
  })

  it('a remote gateway is never asked: it does not run this machine’s file', async () => {
    answer = () => ({ path: configPath, hash: 'h-local' })
    const host = cliHost('default', () => ({ gateway: { mode: 'remote' } }) as never)
    expect(await host.config.write(() => undefined)).toBe('file')
    expect(await host.gatewayToolsKey()).toMatchObject({ answered: false })
    expect(calls).toEqual([])
  })

  it('a gateway that runs another config file (another profile on the port) is not asked about its tools', async () => {
    answer = (method) => (method === 'config.get' ? { path: path.join(dir, 'other.json'), hash: 'h-local' } : { key: DIGEST })
    const host = cliHost('default', () => ({}))
    expect(await host.config.write(() => undefined)).toBe('file')
    const asked = await host.gatewayToolsKey()
    expect(asked).toMatchObject({ answered: false })
    expect(asked).toEqual({ answered: false, reason: 'the gateway that answered names another config file than this command, so whether it runs this config cannot be told', retry: 'never' })
    expect(calls.some((call) => call.method === 'agentchat.toolsKey')).toBe(false)
  })

  it('the same file is the same path however it is spelled, with the same hash', () => {
    const link = path.join(dir, 'link')
    fs.symlinkSync(dir, link)
    const h1 = 'a'.repeat(64)
    const h2 = 'b'.repeat(64)
    expect(gatewayRunsConfig({ path: path.join(link, 'openclaw.json'), hash: h1 }, { path: configPath, hash: h1 })).toBe(true)
    expect(gatewayRunsConfig({ path: configPath, hash: h2 }, { path: configPath, hash: h1 })).toBe(false)
    expect(gatewayRunsConfig({ path: configPath }, { path: configPath, hash: h1 })).toBe(true)
    // 2026.12.1's gateway answers a keyed digest only it can make: the path decides.
    expect(gatewayRunsConfig({ path: configPath, hash: 'hmac-sha256:v1:wEEuOqPArty2Za' }, { path: configPath, hash: h1 })).toBe(true)
    expect(gatewayRunsConfig({ path: path.join(dir, 'other.json'), hash: h1 }, { path: configPath, hash: h1 })).toBe(false)
    expect(gatewayRunsConfig({}, { path: configPath })).toBe(false)
    expect(gatewayRunsConfig(null, { path: configPath })).toBe(false)
  })
})

describe('openclaw agentchat release', () => {
  function releaseAction(): (id: string, opts: Record<string, unknown>) => Promise<void> {
    let action: ((id: string, opts: Record<string, unknown>) => Promise<void>) | null = null
    const cmd: CliCommand = {
      command: () => cmd,
      description: () => cmd,
      option: () => cmd,
      action: (fn) => ((action = fn as never), cmd),
    }
    addReleaseCommand(cmd)
    return action!
  }

  it('asks for operator.admin only (the method’s scope), not OpenClaw’s default set', async () => {
    answer = () => ({ released: false, reason: 'no turn holds conv_a' })
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      await releaseAction()('conv_a', { account: 'default' })
    } finally {
      out.mockRestore()
    }
    expect(calls).toEqual([{ method: 'agentchat.release', params: { id: 'conv_a', accountId: 'default' }, extra: { scopes: ['operator.admin'] } }])
  })

  it('a refusal is one line in this plugin’s words, exit 1: never OpenClaw’s text or a request id', async () => {
    answer = () => PAIRING_ERROR
    const written: string[] = []
    const err = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => (written.push(String(chunk)), true))
    const exitCode = process.exitCode
    try {
      await releaseAction()('conv_a', { account: 'default' })
      expect(process.exitCode).toBe(1)
    } finally {
      err.mockRestore()
      process.exitCode = exitCode
    }
    expect(written.join('')).toBe(`${releaseFailure(PAIRING_ERROR)}\n`)
    expect(written.join('')).toContain('nothing released: the gateway did not take it (it did not let this command ask (device pairing)). It needs this device approved for operator.admin')
    expect(written.join('')).not.toMatch(/requestId|4f3c2b1a|scope upgrade/)
  })
})
