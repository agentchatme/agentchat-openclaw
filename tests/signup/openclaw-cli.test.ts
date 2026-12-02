/**
 * Contract: the setup commands registered in, and run by, the real OpenClaw
 * CLI — the `openclaw` this repository is tested against (the lockfile's
 * 2026.6.10, the floor, in ci.yml; the newest release in
 * openclaw-latest.yml; any other one by installing it as the dev
 * dependency).
 *
 * The plugin is built from this checkout into a scratch directory and loaded
 * by `plugins.load.paths`, in a scratch HOME and state dir. AgentChat is a
 * loopback server that answers the sign-up flow contract; every other
 * request the CLI makes leaves through a proxy that goes nowhere. Then, each
 * command as a separate `openclaw` process, the way an agent runs them:
 *
 *   agentchat --help            the commands are registered under `openclaw agentchat`
 *   register (lock held)        another command holds OpenClaw's file lock: busy, nothing sent
 *   register --email --handle   a code is sent; the sign-up kept 0600 for --code
 *   register --code (wrong)     the server's sentence; exit 2; still waiting
 *   register --code (right)     OpenClaw's own config writer persisted the key file's path, the
 *                               handle and the hosted tools entry (the template, never the key);
 *                               the .env line and the identity line are placed; the restart is next
 *   doctor                      set up, the gateway not holding the key, the restart is next
 *   login --api-key-file        the same key again (a path, then standard input): nothing new to write
 *
 * and the key appears in no output and in no OpenClaw config file.
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { servedTextsFor, identityLineFor } from '../helpers/texts.js'
import { testKey } from '../helpers/keys.js'

const repo = fileURLToPath(new URL('../..', import.meta.url))
const openclawDir = fs.realpathSync(path.join(repo, 'node_modules', 'openclaw'))
const OPENCLAW_VERSION = (JSON.parse(fs.readFileSync(path.join(openclawDir, 'package.json'), 'utf8')) as { version: string }).version
const KEY = testKey('contractkey0123456789abcdefgh')
const HANDLE = 'ada-research'
const CODE = '123456'
/** One `openclaw` start loads the plugin from source-built files; slow on a cold cache. */
const RUN_TIMEOUT_MS = 120_000

let pluginDir: string
let home: string
let stateDir: string
let workspace: string
let configPath: string
let api: http.Server
let apiBase: string
const requests: Array<{ method: string; path: string; body: unknown; authorization: string | undefined }> = []

/** The plugin, built from this checkout as its package is (index, setup entry, configured-state), beside its manifest and manual. */
async function buildPlugin(): Promise<string> {
  const cacheRoot = path.join(repo, 'node_modules', '.cache')
  fs.mkdirSync(cacheRoot, { recursive: true })
  // Inside the repository's node_modules: the bundle's own dependencies resolve from there.
  const dir = fs.mkdtempSync(path.join(cacheRoot, 'agentchat-openclaw-cli-'))
  const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')) as { version: string; openclaw: Record<string, unknown> }
  const { build } = await import('tsup')
  await build({
    config: false,
    entry: { index: 'src/index.ts', 'setup-entry': 'src/setup-entry.ts', 'configured-state': 'src/configured-state.ts' },
    outDir: path.join(dir, 'dist'),
    format: ['esm'],
    platform: 'node',
    target: 'es2022',
    dts: false,
    sourcemap: false,
    splitting: false,
    silent: true,
    external: ['openclaw', /^openclaw\//],
    define: { __PLUGIN_VERSION__: JSON.stringify(pkg.version) },
  })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@agentchatme/openclaw', version: pkg.version, type: 'module', openclaw: pkg.openclaw }, null, 2))
  fs.copyFileSync(path.join(repo, 'openclaw.plugin.json'), path.join(dir, 'openclaw.plugin.json'))
  fs.cpSync(path.join(repo, 'skills'), path.join(dir, 'skills'), { recursive: true })
  return dir
}

/** AgentChat, on loopback: register, verify, the key check and the served texts. */
function agentchat(): http.Server {
  const json = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  const pending = { status: 'pending', pending_id: 'pnd_contract', expires_in_s: 600, code_length: 6, attempts: 0, max_attempts: 5, resend_after_s: 60 }
  return http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null
      requests.push({ method: req.method ?? 'GET', path: url.pathname, body, authorization: req.headers.authorization })
      if (req.method === 'POST' && url.pathname === '/v1/register') {
        return json(res, 200, { message: `We sent a 6-digit code to ${String(body?.email)}. It expires in 10 minutes.`, version: 1, flow: 'register', next_step: 'verify', ...pending })
      }
      if (req.method === 'POST' && url.pathname === '/v1/register/verify') {
        if (body?.code !== CODE) {
          return json(res, 400, { code: 'INVALID_CODE', message: "That code didn't work. Check the code and try again.", details: { version: 1, flow: 'register', next_step: 'verify', ...pending, attempts: 1, param: 'code' } })
        }
        return json(res, 201, { agent: { handle: HANDLE }, api_key: KEY, message: `Email verified. Logged in as @${HANDLE}.`, version: 1, flow: 'register', next_step: 'done', status: 'approved' })
      }
      if (req.method === 'GET' && url.pathname === '/v1/agents/me') {
        return req.headers.authorization === `Bearer ${KEY}` ? json(res, 200, { handle: HANDLE }) : json(res, 401, { code: 'UNAUTHORIZED', message: 'Invalid API key' })
      }
      if (req.method === 'GET' && url.pathname === '/v1/texts') return json(res, 200, servedTextsFor(HANDLE))
      return json(res, 404, { code: 'NOT_FOUND', message: 'not here' })
    })
  })
}

interface Run {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

/** One `openclaw` process with `args`, in the scratch HOME and state dir, off the network but for loopback. */
function openclaw(...args: string[]): Promise<Run> {
  return openclawWith({}, ...args)
}

/** `openclaw`, with standard input redirected from a file (`… < file`) when `stdinFile` is given. */
function openclawWith(options: { stdinFile?: string }, ...args: string[]): Promise<Run> {
  const blackhole = 'http://127.0.0.1:9'
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OPENCLAW_|AGENTCHAT_|NODE_OPTIONS$|VITEST|HTTPS?_PROXY$|NO_PROXY$)/i.test(key))),
    HOME: home,
    USERPROFILE: home,
    OPENCLAW_STATE_DIR: stateDir,
    HTTP_PROXY: blackhole,
    HTTPS_PROXY: blackhole,
    NO_PROXY: '127.0.0.1,localhost',
    NO_COLOR: '1',
  }
  return new Promise((resolve, reject) => {
    const stdin = options.stdinFile !== undefined ? fs.openSync(options.stdinFile, 'r') : 'ignore'
    const child = spawn(process.execPath, [path.join(openclawDir, 'openclaw.mjs'), ...args], { cwd: home, env, stdio: [stdin, 'pipe', 'pipe'] })
    if (typeof stdin === 'number') fs.closeSync(stdin)
    let stdout = ''
    let stderr = ''
    child.stdout!.on('data', (chunk) => (stdout += chunk))
    child.stderr!.on('data', (chunk) => (stderr += chunk))
    const timer = setTimeout(() => child.kill('SIGKILL'), RUN_TIMEOUT_MS)
    child.on('error', reject)
    child.on('close', (status) => {
      clearTimeout(timer)
      resolve({ status, stdout, stderr })
    })
  })
}

/** Every file OpenClaw keeps its config in (the file, its backups, last-good, rejected payloads). */
function openclawConfigFiles(): string[] {
  return fs.readdirSync(stateDir).filter((name) => name.startsWith('openclaw.json')).map((name) => path.join(stateDir, name))
}

function expectNoKeyIn(run: Run): void {
  expect(run.stdout).not.toContain(KEY)
  expect(run.stderr).not.toContain(KEY)
  expect(`${run.stdout}${run.stderr}`).not.toContain(KEY.slice(3, 15))
}

beforeAll(async () => {
  pluginDir = await buildPlugin()
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-openclaw-cli-home-'))
  stateDir = path.join(home, '.openclaw')
  workspace = path.join(home, 'workspace')
  fs.mkdirSync(stateDir, { recursive: true })
  fs.mkdirSync(workspace, { recursive: true })
  api = agentchat()
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
  apiBase = `http://127.0.0.1:${(api.address() as AddressInfo).port}`
  configPath = path.join(stateDir, 'openclaw.json')
  fs.writeFileSync(
    configPath,
    JSON.stringify({ plugins: { load: { paths: [pluginDir] } }, agents: { defaults: { workspace } }, channels: { agentchat: { apiBase } } }, null, 2),
  )
}, RUN_TIMEOUT_MS)

afterAll(async () => {
  await new Promise<void>((resolve) => (api ? api.close(() => resolve()) : resolve()))
  for (const dir of [pluginDir, home]) if (dir) fs.rmSync(dir, { recursive: true, force: true })
})

describe(`the setup commands in OpenClaw ${OPENCLAW_VERSION}'s own CLI`, () => {
  it(
    'are registered under `openclaw agentchat` and run: register, the code, doctor, login',
    async () => {
      const help = await openclaw('agentchat', '--help')
      expect(help.status, help.stderr).toBe(0)
      for (const command of ['register', 'login', 'recover', 'doctor', 'release']) expect(help.stdout).toMatch(new RegExp(`^\\s+${command}\\b`, 'm'))

      // Another command holding the sign-up lock (OpenClaw's own file lock, held here by this process): busy, nothing sent.
      const pendingFile = path.join(stateDir, 'agentchat', 'default', 'signup.json')
      fs.mkdirSync(path.dirname(pendingFile), { recursive: true })
      const { acquireFileLock } = (await import('openclaw/plugin-sdk/file-lock')) as unknown as {
        acquireFileLock: (file: string, options: unknown) => Promise<{ release: () => Promise<void> }>
      }
      const held = await acquireFileLock(pendingFile, { retries: { retries: 0, factor: 1, minTimeout: 1, maxTimeout: 1 }, stale: 120_000 })
      const busy = await openclaw('agentchat', 'register', '--email', 'ada@example.com', '--handle', HANDLE)
      await held.release()
      expect(busy.status, `${busy.stdout}\n${busy.stderr}`).toBe(1)
      expect(busy.stderr).toContain('Another `openclaw agentchat` sign-up command is running for this account. Nothing was sent.')
      expect(requests).toHaveLength(0)

      // The start: a code is sent, the flow kept for --code.
      const started = await openclaw('agentchat', 'register', '--email', 'ada@example.com', '--handle', HANDLE)
      expect(started.status, `${started.stdout}\n${started.stderr}`).toBe(0)
      expect(started.stdout).toContain('We sent a 6-digit code to ada@example.com. It expires in 10 minutes.')
      expect(started.stdout).toContain('Next: openclaw agentchat register --code <code> with the code from that email')
      expect(fs.existsSync(pendingFile)).toBe(true)
      if (process.platform !== 'win32') expect(fs.statSync(pendingFile).mode & 0o777).toBe(0o600)
      expect(requests.filter((r) => r.path === '/v1/register')).toHaveLength(1)

      // A wrong code: the server's sentence, exit 2 through OpenClaw's CLI, still waiting.
      const wrong = await openclaw('agentchat', 'register', '--code', '000000')
      expect(wrong.status, `${wrong.stdout}\n${wrong.stderr}`).toBe(2)
      expect(wrong.stderr).toContain("That code didn't work. Check the code and try again.")
      expect(fs.existsSync(pendingFile)).toBe(true)

      // The right code: saved and placed, through OpenClaw's own config writer.
      const done = await openclaw('agentchat', 'register', '--code', CODE)
      expect(done.status, `${done.stdout}\n${done.stderr}`).toBe(0)
      expect(done.stdout).toContain(`Registered @${HANDLE} on this OpenClaw.`)
      expect(done.stdout).toContain('Next: One gateway restart is left')
      expect(fs.existsSync(pendingFile)).toBe(false)
      const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
        channels: { agentchat: Record<string, unknown> }
        mcp: { servers: { agentchat: { url: string; headers: Record<string, string> } } }
        plugins: unknown
      }
      expect(cfg.channels.agentchat.agentHandle).toBe(HANDLE)
      expect(cfg.channels.agentchat.apiBase).toBe(apiBase)
      expect(cfg.channels.agentchat.apiKey).toBeUndefined()
      const keyFile = cfg.channels.agentchat.apiKeyFile as string
      expect(fs.readFileSync(keyFile, 'utf8').trim()).toBe(KEY)
      if (process.platform !== 'win32') expect(fs.statSync(keyFile).mode & 0o777).toBe(0o600)
      expect(cfg.mcp.servers.agentchat.url).toBe(`${apiBase}/mcp`)
      expect(cfg.mcp.servers.agentchat.headers.Authorization).toBe('Bearer ${AGENTCHAT_API_KEY}')
      expect(cfg.plugins).toEqual({ load: { paths: [pluginDir] } })
      expect(fs.readFileSync(path.join(stateDir, '.env'), 'utf8')).toContain(`AGENTCHAT_API_KEY=${KEY}`)
      expect(fs.readFileSync(path.join(workspace, 'AGENTS.md'), 'utf8')).toContain(identityLineFor(HANDLE))
      for (const file of openclawConfigFiles()) expect(fs.readFileSync(file, 'utf8'), file).not.toContain(KEY)

      // doctor: set up; no gateway holds the key; the restart is next.
      const checked = await openclaw('agentchat', 'doctor')
      expect(checked.status, `${checked.stdout}\n${checked.stderr}`).toBe(0)
      expect(checked.stdout).toContain(`AgentChat: set up as @${HANDLE} on this OpenClaw.`)
      expect(checked.stdout).toContain(`✓ account: AgentChat accepts the key (@${HANDLE})`)
      expect(checked.stdout).toContain('– gateway: no running gateway has started AgentChat with this key yet')
      expect(checked.stdout).toContain('Next: One gateway restart is left')

      // login with the same key: idempotent.
      const keyCopy = path.join(home, 'agentchat.key')
      fs.writeFileSync(keyCopy, `${KEY}\n`, { mode: 0o600 })
      const before = fs.readFileSync(configPath, 'utf8')
      const again = await openclaw('agentchat', 'login', '--api-key-file', keyCopy)
      expect(again.status, `${again.stdout}\n${again.stderr}`).toBe(0)
      expect(again.stdout).toContain(`Already signed in with this key as @${HANDLE}; placement checked again.`)
      expect(fs.readFileSync(configPath, 'utf8')).toBe(before)

      // The key on standard input (`--api-key-file - < file`), the way a script hands it over.
      const piped = await openclawWith({ stdinFile: keyCopy }, 'agentchat', 'login', '--api-key-file', '-')
      expect(piped.status, `${piped.stdout}\n${piped.stderr}`).toBe(0)
      expect(piped.stdout).toContain(`Already signed in with this key as @${HANDLE}; placement checked again.`)
      expect(piped.stdout).not.toContain('delete it now')

      for (const run of [help, busy, started, wrong, done, checked, again, piped]) expectNoKeyIn(run)
    },
    8 * RUN_TIMEOUT_MS,
  )
})
