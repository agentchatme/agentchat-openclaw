/**
 * Contract: a sign-up through a running gateway, in the real OpenClaw (the
 * lockfile's 2026.6.10 in ci.yml; the newest release in openclaw-latest.yml).
 *
 * `openclaw gateway run` listens on loopback with the plugin built from this
 * checkout; AgentChat is a loopback server (./fake-agentchat.ts). The CLI's
 * device is first paired the way most are: silently, by a first call that
 * asks to read (`gateway call health`), so it may read and nothing more.
 * Then, each command a separate `openclaw` process, as an agent runs them:
 *
 *   register --email --handle   the code is sent
 *   register --code             the config written; the running gateway takes the first key up
 *                               with no restart: `Next: Nothing is left to set up`
 *   doctor                      `✓ gateway: running, and its hosted tools have this key`
 *
 * and: the key is in no output and no `openclaw.json*`; no command leaves a
 * pending device request (`openclaw devices list`, asked from another
 * device so the check itself asks nothing of this one); no output carries
 * OpenClaw's pairing text or a request id.
 *
 * Then the same with a warm gateway: one `gateway call config.get` before the
 * sign-up, standing in for any earlier reader (the Control UI, `openclaw
 * config get`, the agent's gateway tool). OpenClaw 2026.12.1 then answers the
 * command's own config read from its cache, so the gateway never loads the
 * new `.env` line and its tools stay without the key. Whatever the release
 * does, the command never says the key is there unless the tools send it,
 * never promises it, and `doctor` converges on what the tools send.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { testKey } from '../helpers/keys.js'
import { fakeAgentchat, type FakeAgentchat } from './fake-agentchat.js'
import { OPENCLAW_VERSION, RUN_TIMEOUT_MS, buildPlugin, freePort, runOpenClaw, startGateway, type Gateway, type Run } from './real-openclaw.js'

const KEY = testKey('gatewaykey0123456789abcdefghi')
const HANDLE = 'ada-research'
const CODE = '123456'
const GATEWAY_TOKEN = 'contract-gateway-token-0123456789'

interface Setup {
  readonly home: string
  readonly stateDir: string
  readonly checkerHome: string
  readonly checkerState: string
  readonly api: FakeAgentchat
  readonly gateway: Gateway
  readonly runs: Run[]
  openclaw(...args: string[]): Promise<Run>
  configFiles(): string[]
  close(): Promise<void>
}

/** A scratch HOME with the plugin, a loopback AgentChat, its gateway running, and a checker device for the same gateway. */
async function setUp(pluginDir: string): Promise<Setup> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-openclaw-gateway-home-'))
  const stateDir = path.join(home, '.openclaw')
  fs.mkdirSync(path.join(home, 'workspace'), { recursive: true })
  fs.mkdirSync(stateDir, { recursive: true })
  const api = await fakeAgentchat({ key: KEY, handle: HANDLE, code: CODE })
  const port = await freePort()
  const gatewayConfig = { mode: 'local', port, bind: 'loopback', auth: { mode: 'token', token: GATEWAY_TOKEN } }
  fs.writeFileSync(
    path.join(stateDir, 'openclaw.json'),
    JSON.stringify(
      {
        gateway: gatewayConfig,
        // As `openclaw plugins install` leaves it: the plugin enabled.
        plugins: { load: { paths: [pluginDir] }, entries: { agentchat: { enabled: true } } },
        agents: { defaults: { workspace: path.join(home, 'workspace') } },
        channels: { agentchat: { apiBase: api.apiBase } },
      },
      null,
      2,
    ),
  )
  // The checker: another state dir (so another device) that reaches the same gateway.
  const checkerHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-openclaw-gateway-checker-'))
  const checkerState = path.join(checkerHome, '.openclaw')
  fs.mkdirSync(checkerState, { recursive: true })
  fs.writeFileSync(path.join(checkerState, 'openclaw.json'), JSON.stringify({ gateway: gatewayConfig }, null, 2))
  const gateway = await startGateway(home, stateDir, port, GATEWAY_TOKEN)
  const runs: Run[] = []
  return {
    home,
    stateDir,
    checkerHome,
    checkerState,
    api,
    gateway,
    runs,
    async openclaw(...args: string[]) {
      const run = await runOpenClaw(home, stateDir, args)
      runs.push(run)
      return run
    },
    configFiles: () => fs.readdirSync(stateDir).filter((name) => name.startsWith('openclaw.json')).map((name) => path.join(stateDir, name)),
    async close() {
      await gateway.stop()
      await api.close()
      for (const dir of [home, checkerHome]) fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** The checks every run ends with: no key anywhere, no pairing text, no pending device request. */
async function expectCleanRuns(setup: Setup): Promise<void> {
  const cfg = JSON.parse(fs.readFileSync(path.join(setup.stateDir, 'openclaw.json'), 'utf8')) as { mcp: { servers: { agentchat: { headers: { Authorization: string } } } } }
  expect(cfg.mcp.servers.agentchat.headers.Authorization).toBe('Bearer ${AGENTCHAT_API_KEY}')
  for (const file of setup.configFiles()) expect(fs.readFileSync(file, 'utf8'), file).not.toContain(KEY)
  for (const run of setup.runs) {
    expect(`${run.stdout}${run.stderr}`).not.toContain(KEY)
    expect(`${run.stdout}${run.stderr}`).not.toMatch(/requestId|pairing required|scope upgrade/i)
  }
  // Asked from the checker's own device, which asks nothing of this one.
  const devices = await runOpenClaw(setup.checkerHome, setup.checkerState, ['devices', 'list', '--json'])
  expect(devices.status, `${devices.stdout}\n${devices.stderr}`).toBe(0)
  const listed = JSON.parse(devices.stdout.slice(devices.stdout.indexOf('{'))) as { pending?: unknown[] }
  expect(listed.pending ?? [], devices.stdout).toEqual([])
}

let pluginDir: string
beforeAll(async () => {
  pluginDir = await buildPlugin()
}, RUN_TIMEOUT_MS)
afterAll(() => {
  if (pluginDir) fs.rmSync(pluginDir, { recursive: true, force: true })
})

describe(`a sign-up through a running OpenClaw ${OPENCLAW_VERSION} gateway`, () => {
  let setup: Setup
  beforeAll(async () => {
    setup = await setUp(pluginDir)
  }, 3 * RUN_TIMEOUT_MS)
  afterAll(async () => {
    await setup?.close()
  })

  it(
    'takes the first key up with no restart, asks the gateway only to read, and leaves no pending device request',
    async () => {
      // The CLI device's first call asks to read: OpenClaw pairs it silently, for reading only.
      const health = await setup.openclaw('gateway', 'call', 'health', '--json')
      expect(health.status, `${health.stdout}\n${health.stderr}`).toBe(0)

      const start = await setup.openclaw('agentchat', 'register', '--email', 'ada@example.com', '--handle', HANDLE)
      expect(start.status, `${start.stdout}\n${start.stderr}`).toBe(0)
      expect(start.stdout).toContain('Next: openclaw agentchat register --code <code>')

      const done = await setup.openclaw('agentchat', 'register', '--code', CODE)
      expect(done.status, `${done.stdout}\n${done.stderr}\n${setup.gateway.output().slice(-3000)}`).toBe(0)
      expect(done.stdout).toContain(`Registered @${HANDLE} on this OpenClaw.`)
      expect(done.stdout).toContain("Next: Nothing is left to set up: a peer's message wakes you, and you answer with your hosted AgentChat tools.")

      const checked = await setup.openclaw('agentchat', 'doctor')
      expect(checked.status, `${checked.stdout}\n${checked.stderr}`).toBe(0)
      expect(checked.stdout).toContain('✓ gateway: running, and its hosted tools have this key')
      expect(checked.stdout).toContain('Next: Nothing is left to set up')
      await expectCleanRuns(setup)
    },
    6 * RUN_TIMEOUT_MS,
  )
})

describe(`a sign-up through a warm OpenClaw ${OPENCLAW_VERSION} gateway (a config.get before it)`, () => {
  let setup: Setup
  beforeAll(async () => {
    setup = await setUp(pluginDir)
  }, 3 * RUN_TIMEOUT_MS)
  afterAll(async () => {
    await setup?.close()
  })

  it(
    'never says the key is there unless the tools send it, never promises it, and doctor converges on what they send',
    async () => {
      // An earlier reader warms the gateway's config.get (read scope; it also pairs this device for reading).
      const warm = await setup.openclaw('gateway', 'call', 'config.get', '--json')
      expect(warm.status, `${warm.stdout}\n${warm.stderr}`).toBe(0)

      const start = await setup.openclaw('agentchat', 'register', '--email', 'ada@example.com', '--handle', HANDLE)
      expect(start.status, `${start.stdout}\n${start.stderr}`).toBe(0)
      const done = await setup.openclaw('agentchat', 'register', '--code', CODE)
      expect(done.status, `${done.stdout}\n${done.stderr}\n${setup.gateway.output().slice(-3000)}`).toBe(0)
      expect(done.stdout).not.toMatch(/nothing to restart|have the key then/i)

      // doctor, twice: the same verdict, and the one the tools justify.
      const first = await setup.openclaw('agentchat', 'doctor')
      const second = await setup.openclaw('agentchat', 'doctor')
      const verdict = (run: Run) => (run.stdout.includes('✓ gateway: running, and its hosted tools have this key') ? 'key' : run.stdout.includes('✗ gateway: running, but its hosted tools') ? 'no key' : 'other')
      expect(verdict(first), first.stdout).not.toBe('other')
      expect(verdict(second)).toBe(verdict(first))
      if (verdict(first) === 'key') {
        expect(first.stdout).toContain('Next: Nothing is left to set up')
      } else {
        // The tools lack the key: the register step did not claim otherwise, and doctor asks for the one restart.
        expect(done.stdout).not.toContain('Next: Nothing is left to set up')
        expect(first.stdout).toContain('Next: One gateway restart is left')
        expect(second.stdout).toContain('Next: One gateway restart is left')
      }
      expect(`${first.stdout}${second.stdout}`).not.toMatch(/nothing to restart|applies it once/i)
      await expectCleanRuns(setup)
    },
    6 * RUN_TIMEOUT_MS,
  )
})
