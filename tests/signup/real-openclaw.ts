/**
 * The real OpenClaw, for the contract tests in this folder: the `openclaw`
 * this repository is tested against (the lockfile's 2026.6.10, the floor,
 * in ci.yml; the newest release in openclaw-latest.yml), and this checkout's
 * plugin built as its package is, for `plugins.load.paths`.
 *
 * Every `openclaw` process runs in a scratch HOME and state dir, without the
 * developer's or runner's OpenClaw / AgentChat settings, and off the network
 * but for loopback (a proxy that goes nowhere).
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const repo = fileURLToPath(new URL('../..', import.meta.url))
export const openclawDir = fs.realpathSync(path.join(repo, 'node_modules', 'openclaw'))
export const OPENCLAW_VERSION = (JSON.parse(fs.readFileSync(path.join(openclawDir, 'package.json'), 'utf8')) as { version: string }).version

/** One `openclaw` start loads the plugin from source-built files; slow on a cold cache. */
export const RUN_TIMEOUT_MS = 120_000

/** The plugin, built from this checkout as its package is (index, setup entry, configured-state), beside its manifest and manual. */
export async function buildPlugin(): Promise<string> {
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

export interface Run {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

/** The environment every `openclaw` process here runs with. */
function scratchEnv(home: string, stateDir: string): NodeJS.ProcessEnv {
  const blackhole = 'http://127.0.0.1:9'
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OPENCLAW_|AGENTCHAT_|NODE_OPTIONS$|NODE_ENV$|VITEST|HTTPS?_PROXY$|ALL_PROXY$|NO_PROXY$)/i.test(key))),
    HOME: home,
    USERPROFILE: home,
    OPENCLAW_STATE_DIR: stateDir,
    HTTP_PROXY: blackhole,
    HTTPS_PROXY: blackhole,
    ALL_PROXY: blackhole,
    NO_PROXY: '127.0.0.1,localhost',
    NO_COLOR: '1',
  }
}

/** One `openclaw` process with `args` in `home` (state dir `stateDir`); standard input from `stdinFile` when given (`… < file`). */
export function runOpenClaw(home: string, stateDir: string, args: readonly string[], options: { stdinFile?: string } = {}): Promise<Run> {
  const env = scratchEnv(home, stateDir)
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

/** A free loopback port. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.on('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo
      probe.close(() => resolve(port))
    })
  })
}

export interface Gateway {
  /** Everything the gateway printed so far. */
  output(): string
  stop(): Promise<void>
}

/**
 * `openclaw gateway run` on loopback `port` with token `token` (the config in
 * `stateDir` names the same, so `openclaw agent` reaches it), ready once its
 * `health` method answers.
 */
export async function startGateway(home: string, stateDir: string, port: number, token: string): Promise<Gateway> {
  const child = spawn(process.execPath, [path.join(openclawDir, 'openclaw.mjs'), 'gateway', 'run', '--port', String(port), '--bind', 'loopback', '--auth', 'token', '--token', token, '--allow-unconfigured'], {
    cwd: home,
    env: scratchEnv(home, stateDir),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout!.on('data', (chunk) => (output += chunk))
  child.stderr!.on('data', (chunk) => (output += chunk))
  let exited = false
  child.on('close', () => (exited = true))
  const stop = async () => {
    if (exited) return
    const closed = new Promise<void>((resolve) => child.on('close', () => resolve()))
    child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 5_000)
    await closed
    clearTimeout(timer)
  }
  const deadline = Date.now() + RUN_TIMEOUT_MS
  while (Date.now() < deadline && !exited) {
    const health = await runOpenClaw(home, stateDir, ['gateway', 'call', 'health', '--json'])
    if (health.status === 0) return { output: () => output, stop }
    await new Promise((resolve) => setTimeout(resolve, 1_000))
  }
  await stop()
  throw new Error(`the gateway did not start: ${output.slice(-3000)}`)
}
