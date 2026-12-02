/**
 * The pieces under the setup commands: the words (src/signup/steps.ts), the
 * sign-up waiting for its code (src/signup/pending.ts), the sign-up lock
 * (src/signup/lock.ts) and the gateway method that says which key its
 * hosted tools have (src/binding/tools-key.ts).
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'

import { codeExpiresAt, codeMayWork, dropPending, pendingPath, readPending, resendLeftS, sameStart, savePending, waits, type PendingSignup } from '../../src/signup/pending.js'
import { RESTART_ROUTE, restartStep, shellValue, startCommand } from '../../src/signup/steps.js'
import { LOCK_BUSY, LOCK_FILE, STALE_AFTER_MS, acquireSignupLock, releaseSignupLock, withSignupLock } from '../../src/signup/lock.js'
import { TOOLS_KEY_METHOD, keyDigest, registerToolsKeyMethod, toolsBearer } from '../../src/binding/tools-key.js'
import { testKey } from '../helpers/keys.js'

const STATE = process.env.OPENCLAW_STATE_DIR!
const other = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-signup-other-state-'))
afterAll(() => fs.rmSync(other, { recursive: true, force: true }))
beforeEach(() => fs.rmSync(path.join(STATE, 'agentchat'), { recursive: true, force: true }))

const NOW = Date.parse('2026-12-01T10:00:00.000Z')
const pending = (over: Partial<PendingSignup> = {}): PendingSignup => ({
  kind: 'register',
  flow: { version: 1, flow: 'register', next_step: 'verify', status: 'pending', pending_id: 'pnd_1', expires_in_s: 600, resend_after_s: 60 },
  receivedAt: NOW,
  apiBase: 'https://api.agentchat.test',
  email: 'ada@example.com',
  handle: 'ada-research',
  ...over,
})

describe('the words', () => {
  it('the restart step is switched by one constant: every route names the person’s two ways, the timing and doctor', () => {
    expect(RESTART_ROUTE).toBe('gateway_tool')
    for (const route of ['gateway_tool', 'agent_command', 'person'] as const) {
      const text = restartStep(route)
      expect(text).toMatch(/^One gateway restart is left: /)
      expect(text).toContain('/restart in a chat with you')
      expect(text).toContain('`openclaw gateway restart`')
      expect(text).toContain('The restart waits until your current turn ends and takes about a minute')
      expect(text).toContain('`openclaw agentchat doctor` says what is left')
    }
    // OpenClaw 2026.12.1 defers the gateway tool: the agent reaches it only through dispatch_action.
    expect(restartStep('gateway_tool')).toContain('with their yes, you restart it yourself with `dispatch_action` with {"id":"gateway","args":{"action":"restart"}}')
    expect(restartStep('agent_command')).toContain('you run `openclaw gateway restart` yourself')
    expect(restartStep('person')).toContain('never restart it yourself')
    expect(restartStep()).toBe(restartStep(RESTART_ROUTE))
    expect(restartStep(undefined, 'connect ECONNREFUSED')).toMatch(/^Whether the running gateway's hosted AgentChat tools have the key cannot be told \(the gateway did not answer: connect ECONNREFUSED\)\./)
  })

  it('values go into printed commands so they run as printed', () => {
    expect(shellValue('ada+lab@example.com')).toBe('ada+lab@example.com')
    expect(shellValue("o'neil @ home")).toBe(`'o'\\''neil @ home'`)
    expect(startCommand('recover', { email: 'a b@example.com' })).toBe(`openclaw agentchat recover --email 'a b@example.com' --handle <handle>`)
  })
})

describe('the sign-up waiting for its code', () => {
  it('is kept 0600 in a 0700 directory and read back; it never holds anything but the flow and what was sent', async () => {
    await savePending('default', pending({ displayName: 'Ada' }))
    expect(readPending('default')).toEqual(pending({ displayName: 'Ada' }))
    if (process.platform !== 'win32') {
      expect(fs.statSync(pendingPath('default')).mode & 0o777).toBe(0o600)
      expect(fs.statSync(path.dirname(pendingPath('default'))).mode & 0o777).toBe(0o700)
    }
    expect(Object.keys(JSON.parse(fs.readFileSync(pendingPath('default'), 'utf8'))).sort()).toEqual(
      ['api_base', 'display_name', 'email', 'flow', 'handle', 'kind', 'received_at', 'state_dir', 'version'].sort(),
    )
    expect(dropPending('default')).toBe(true)
    expect(readPending('default')).toBeNull()
    expect(dropPending('default')).toBe(false)
  })

  it('a copy in another state dir, another version, or a flow that is not waiting reads as nothing', async () => {
    await savePending('default', pending())
    fs.mkdirSync(path.join(other, 'agentchat', 'default'), { recursive: true })
    fs.copyFileSync(pendingPath('default'), pendingPath('default', other))
    expect(readPending('default', other)).toBeNull()
    const write = (record: unknown) => fs.writeFileSync(pendingPath('default'), JSON.stringify(record))
    const base = JSON.parse(fs.readFileSync(pendingPath('default'), 'utf8')) as Record<string, unknown>
    write({ ...base, version: 2 })
    expect(readPending('default')).toBeNull()
    write({ ...base, flow: { version: 1, flow: 'register', next_step: 'register', status: 'expired' } })
    expect(readPending('default')).toBeNull()
    write({ ...base, kind: 'recover' })
    expect(readPending('default')).toBeNull() // a recovery waits on recover_verify, not verify
    fs.writeFileSync(pendingPath('default'), '{not json')
    expect(readPending('default')).toBeNull()
  })

  it('waits only on the verify step with a pending id; the code works until expires_in_s from its answer', () => {
    expect(waits('register', pending().flow)).toBe(true)
    expect(waits('recover', pending().flow)).toBe(false)
    expect(waits('register', { ...pending().flow, pending_id: undefined } as never)).toBe(false)
    expect(codeExpiresAt(pending())).toBe(NOW + 600_000)
    expect(codeMayWork(pending(), NOW + 599_000)).toBe(true)
    expect(codeMayWork(pending(), NOW + 600_000)).toBe(false)
    expect(codeMayWork(pending({ flow: { ...pending().flow, status: 'max_attempts_reached' } }), NOW)).toBe(false)
    expect(resendLeftS(pending(), NOW + 15_000)).toBe(45)
    expect(resendLeftS(pending(), NOW + 61_000)).toBe(0)
    expect(sameStart(pending(), 'register', { email: 'ADA@example.com ', handle: 'ada-research' }, 'https://api.agentchat.test/')).toBe(true)
    expect(sameStart(pending(), 'register', { email: 'ada@example.com', handle: 'ada-ops' }, 'https://api.agentchat.test')).toBe(false)
    expect(sameStart(pending(), 'recover', { email: 'ada@example.com', handle: 'ada-research' }, 'https://api.agentchat.test')).toBe(false)
  })
})

describe('the sign-up lock', () => {
  const dir = () => path.join(STATE, 'agentchat', 'default')
  const lockFile = () => path.join(dir(), LOCK_FILE)

  it('one holder at a time: a live holder makes the next one busy; release frees it, only for its own token', async () => {
    const first = acquireSignupLock(dir())
    expect(first).not.toBe(LOCK_BUSY)
    if (process.platform !== 'win32') expect(fs.statSync(lockFile()).mode & 0o777).toBe(0o600)
    expect(JSON.parse(fs.readFileSync(lockFile(), 'utf8'))).toMatchObject({ pid: process.pid })
    expect(acquireSignupLock(dir())).toBe(LOCK_BUSY)
    releaseSignupLock(dir(), 'not-the-token')
    expect(fs.existsSync(lockFile())).toBe(true)
    releaseSignupLock(dir(), first as string)
    expect(fs.existsSync(lockFile())).toBe(false)
    // withSignupLock: busy while held, the callback's value otherwise, released after a throw.
    const held = acquireSignupLock(dir()) as string
    expect(await withSignupLock(dir(), async () => 'ran')).toBe(LOCK_BUSY)
    releaseSignupLock(dir(), held)
    expect(await withSignupLock(dir(), async () => 'ran')).toBe('ran')
    await expect(withSignupLock(dir(), async () => { throw new Error('boom') })).rejects.toThrow('boom')
    expect(fs.existsSync(lockFile())).toBe(false)
  })

  it('a lock whose process is gone, or older than any command runs, is taken over', () => {
    acquireSignupLock(dir(), { pid: 999_999 })
    expect(acquireSignupLock(dir(), { alive: () => true })).toBe(LOCK_BUSY)
    const takenOver = acquireSignupLock(dir(), { alive: (pid) => pid !== 999_999 })
    expect(takenOver).not.toBe(LOCK_BUSY)
    expect(JSON.parse(fs.readFileSync(lockFile(), 'utf8')).pid).toBe(process.pid)
    releaseSignupLock(dir(), takenOver as string)
    // Alive by its id (a reused pid, say) but older than any command: stale.
    acquireSignupLock(dir(), { now: () => Date.now() - STALE_AFTER_MS - 1 })
    expect(acquireSignupLock(dir(), { alive: () => true })).not.toBe(LOCK_BUSY)
    fs.rmSync(lockFile(), { force: true })
    // A lock file that cannot be read is held until it is old.
    fs.writeFileSync(lockFile(), 'garbage')
    expect(acquireSignupLock(dir(), { alive: () => true })).toBe(LOCK_BUSY)
    expect(acquireSignupLock(dir(), { now: () => Date.now() + STALE_AFTER_MS + 1_000 })).not.toBe(LOCK_BUSY)
  })
})

describe('the gateway method that says which key its hosted tools have', () => {
  const KEY = testKey('gatewaykey0123456789abcdef')

  it('the bearer the hosted tools send, as the live config resolved it; an unresolved template is no key', () => {
    const entry = (authorization: string) => ({ mcp: { servers: { agentchat: { url: 'https://api.agentchat.test/mcp', headers: { authorization } } } } })
    expect(toolsBearer(entry(`Bearer ${KEY}`))).toBe(KEY)
    expect(toolsBearer(entry('Bearer ${AGENTCHAT_API_KEY}'))).toBeNull()
    expect(toolsBearer(entry('Bearer '))).toBeNull()
    expect(toolsBearer({})).toBeNull()
  })

  it('answers with digests (never the key): the tools’ bearer from the live config, and the environment’s variable; read scope', () => {
    let registered: { method: string; handler: (o: never) => void; opts: unknown } | null = null
    let liveConfig: unknown = { mcp: { servers: { agentchat: { headers: { Authorization: `Bearer ${KEY}` } } } } }
    registerToolsKeyMethod({
      registerGatewayMethod: ((method: string, handler: never, opts: unknown) => (registered = { method, handler, opts })) as never,
      get config() {
        return liveConfig as never
      },
    })
    expect(registered!.method).toBe(TOOLS_KEY_METHOD)
    expect(registered!.opts).toEqual({ scope: 'operator.read' })
    const answers: unknown[][] = []
    const saved = process.env.AGENTCHAT_API_KEY
    try {
      process.env.AGENTCHAT_API_KEY = KEY
      registered!.handler({ respond: (...args: unknown[]) => answers.push(args) } as never)
      delete process.env.AGENTCHAT_API_KEY
      liveConfig = { mcp: { servers: { agentchat: { headers: { Authorization: 'Bearer ${AGENTCHAT_API_KEY}' } } } } }
      registered!.handler({ respond: (...args: unknown[]) => answers.push(args) } as never)
    } finally {
      if (saved === undefined) delete process.env.AGENTCHAT_API_KEY
      else process.env.AGENTCHAT_API_KEY = saved
    }
    expect(answers).toEqual([
      [true, { key: keyDigest(KEY), env: keyDigest(KEY) }],
      [true, { key: null, env: null }],
    ])
    expect(JSON.stringify(answers)).not.toContain(KEY)
  })
})
