/**
 * The pieces under the setup commands: the words (src/signup/steps.ts), the
 * sign-up waiting for its code (src/signup/pending.ts) and the gateway's
 * record of the key its hosted tools use (src/integration/gateway-record.ts).
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'

import { codeExpiresAt, codeMayWork, dropPending, pendingPath, readPending, resendLeftS, sameStart, savePending, waits, type PendingSignup } from '../../src/signup/pending.js'
import { RESTART_ROUTE, restartStep, shellValue, startCommand } from '../../src/signup/steps.js'
import { gatewayKeyState, gatewayRecordPath, keyDigest, readGatewayRecord, recordGatewayStart } from '../../src/integration/gateway-record.js'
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
  it('the restart step is switched by one constant: every route names the person’s two ways and doctor', () => {
    expect(RESTART_ROUTE).toBe('gateway_tool')
    for (const route of ['gateway_tool', 'agent_command', 'person'] as const) {
      const text = restartStep(route)
      expect(text).toMatch(/^One gateway restart is left: OpenClaw reads its \.env only when the gateway starts/)
      expect(text).toContain('/restart in a chat with you')
      expect(text).toContain('`openclaw gateway restart`')
      expect(text).toContain('`openclaw agentchat doctor` says what is left')
    }
    expect(restartStep('gateway_tool')).toContain('you restart it with your gateway tool (action "restart")')
    expect(restartStep('agent_command')).toContain('you run `openclaw gateway restart` yourself')
    expect(restartStep('person')).toContain('never restart it yourself')
    expect(restartStep()).toBe(restartStep(RESTART_ROUTE))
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

describe('the gateway’s record of the key its hosted tools use', () => {
  const KEY = testKey('gatewaykey0123456789abcdef')

  it('holds the digest, never the key; a live gateway with the key holds it, another key or none does not', () => {
    recordGatewayStart('default', KEY, { pid: 4242, now: NOW })
    const raw = fs.readFileSync(gatewayRecordPath('default'), 'utf8')
    expect(raw).not.toContain(KEY)
    expect(readGatewayRecord('default')).toEqual({ pid: 4242, startedAt: NOW, key: keyDigest(KEY) })
    if (process.platform !== 'win32') expect(fs.statSync(gatewayRecordPath('default')).mode & 0o777).toBe(0o600)
    expect(gatewayKeyState('default', KEY, { alive: () => true })).toBe('holds')
    expect(gatewayKeyState('default', testKey('another0123456789abcdefgh'), { alive: () => true })).toBe('other_key')
    expect(gatewayKeyState('default', KEY, { alive: () => false })).toBe('not_running')
    recordGatewayStart('default', undefined)
    expect(readGatewayRecord('default')).toMatchObject({ pid: process.pid, key: null })
    expect(gatewayKeyState('default', KEY)).toBe('other_key')
  })

  it('no record, or one that cannot be read, is not running', () => {
    expect(gatewayKeyState('default', KEY)).toBe('not_running')
    fs.mkdirSync(path.dirname(gatewayRecordPath('default')), { recursive: true })
    fs.writeFileSync(gatewayRecordPath('default'), '{"version":1,"pid":"x"}')
    expect(readGatewayRecord('default')).toBeNull()
  })
})
