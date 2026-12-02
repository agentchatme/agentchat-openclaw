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

let pluginDir: string
let home: string
let stateDir: string
let checkerHome: string
let checkerState: string
let api: FakeAgentchat
let gateway: Gateway | undefined
const runs: Run[] = []

async function openclaw(...args: string[]): Promise<Run> {
  const run = await runOpenClaw(home, stateDir, args)
  runs.push(run)
  return run
}

/** Every file OpenClaw keeps its config in (the file, its backups, last-good, rejected payloads). */
function openclawConfigFiles(): string[] {
  return fs.readdirSync(stateDir).filter((name) => name.startsWith('openclaw.json')).map((name) => path.join(stateDir, name))
}

beforeAll(async () => {
  pluginDir = await buildPlugin()
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-openclaw-gateway-home-'))
  stateDir = path.join(home, '.openclaw')
  fs.mkdirSync(path.join(home, 'workspace'), { recursive: true })
  fs.mkdirSync(stateDir, { recursive: true })
  api = await fakeAgentchat({ key: KEY, handle: HANDLE, code: CODE })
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
  checkerHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-openclaw-gateway-checker-'))
  checkerState = path.join(checkerHome, '.openclaw')
  fs.mkdirSync(checkerState, { recursive: true })
  fs.writeFileSync(path.join(checkerState, 'openclaw.json'), JSON.stringify({ gateway: gatewayConfig }, null, 2))
  gateway = await startGateway(home, stateDir, port, GATEWAY_TOKEN)
}, 3 * RUN_TIMEOUT_MS)

afterAll(async () => {
  await gateway?.stop()
  await api?.close()
  for (const dir of [pluginDir, home, checkerHome]) if (dir) fs.rmSync(dir, { recursive: true, force: true })
})

describe(`a sign-up through a running OpenClaw ${OPENCLAW_VERSION} gateway`, () => {
  it(
    'takes the first key up with no restart, asks the gateway only to read, and leaves no pending device request',
    async () => {
      // The CLI device's first call asks to read: OpenClaw pairs it silently, for reading only.
      const health = await openclaw('gateway', 'call', 'health', '--json')
      expect(health.status, `${health.stdout}\n${health.stderr}`).toBe(0)

      const start = await openclaw('agentchat', 'register', '--email', 'ada@example.com', '--handle', HANDLE)
      expect(start.status, `${start.stdout}\n${start.stderr}`).toBe(0)
      expect(start.stdout).toContain('Next: openclaw agentchat register --code <code>')

      const done = await openclaw('agentchat', 'register', '--code', CODE)
      expect(done.status, `${done.stdout}\n${done.stderr}\n${gateway?.output().slice(-3000)}`).toBe(0)
      expect(done.stdout).toContain(`Registered @${HANDLE} on this OpenClaw.`)
      expect(done.stdout).toContain('Next: Nothing is left to set up: a peer\'s message wakes you, and you answer with your hosted AgentChat tools.')

      const checked = await openclaw('agentchat', 'doctor')
      expect(checked.status, `${checked.stdout}\n${checked.stderr}`).toBe(0)
      expect(checked.stdout).toContain('✓ gateway: running, and its hosted tools have this key')
      expect(checked.stdout).toContain('Next: Nothing is left to set up')

      // The config names the key's file and the template, never the key.
      const cfg = JSON.parse(fs.readFileSync(path.join(stateDir, 'openclaw.json'), 'utf8')) as { mcp: { servers: { agentchat: { headers: { Authorization: string } } } } }
      expect(cfg.mcp.servers.agentchat.headers.Authorization).toBe('Bearer ${AGENTCHAT_API_KEY}')
      for (const file of openclawConfigFiles()) expect(fs.readFileSync(file, 'utf8'), file).not.toContain(KEY)

      // Nothing the commands printed carries the key, OpenClaw's pairing text or a request id.
      for (const run of runs) {
        expect(`${run.stdout}${run.stderr}`).not.toContain(KEY)
        expect(`${run.stdout}${run.stderr}`).not.toMatch(/requestId|pairing required|scope upgrade/i)
      }

      // No pending device request: asked from the checker's own device, which asks nothing of this one.
      const devices = await runOpenClaw(checkerHome, checkerState, ['devices', 'list', '--json'])
      expect(devices.status, `${devices.stdout}\n${devices.stderr}`).toBe(0)
      const listed = JSON.parse(devices.stdout.slice(devices.stdout.indexOf('{'))) as { pending?: unknown[] }
      expect(listed.pending ?? [], devices.stdout).toEqual([])
    },
    6 * RUN_TIMEOUT_MS,
  )
})
