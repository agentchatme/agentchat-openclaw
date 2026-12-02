/**
 * The setup line in the agent's system prompt (src/signup/prompt-section.ts):
 * one short section per state — not set up, a code sent, a restart left —
 * and nothing once AgentChat is ready, disabled, or not this section's to
 * explain. Within the budget under any profile name; never a key; only in
 * turns a person or a channel started.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'

import { SECTION_MAX_CHARS, notSetUpBrief, promptHookRuns, registerSetupSection, sectionApplies, setupSection } from '../../src/signup/prompt-section.js'
import { savePending } from '../../src/signup/pending.js'
import { HANDLE_ADVICE, RUN_AS_PRINTED, restartStep } from '../../src/signup/steps.js'
import { applyAgentchatAccountPatch } from '../../src/channel-account.js'
import { withHostedMcpEntry } from '../../src/integration/mcp.js'
import { testKey } from '../helpers/keys.js'

const STATE = process.env.OPENCLAW_STATE_DIR!
const KEY = testKey('promptsection0123456789abc')
const API = 'https://api.agentchat.test'
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-prompt-section-'))
const keyFile = path.join(scratch, 'agentchat.key')
fs.writeFileSync(keyFile, `${KEY}\n`, { mode: 0o600 })
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }))
beforeEach(() => {
  fs.rmSync(path.join(STATE, 'agentchat'), { recursive: true, force: true })
  delete process.env.OPENCLAW_PROFILE
})
afterEach(() => {
  delete process.env.OPENCLAW_PROFILE
})

const notConfigured = () => applyAgentchatAccountPatch({} as never, 'default', { apiBase: API }) as Record<string, unknown>
/** Set up as the commands leave it: the key file, the handle, the plugin's hosted tools entry. */
const setUp = (patch: Record<string, unknown> = {}) =>
  withHostedMcpEntry(applyAgentchatAccountPatch({} as never, 'default', { apiBase: API, apiKeyFile: keyFile, agentHandle: 'ada-research', ...patch }), API, KEY).cfg

const NOW = Date.parse('2026-12-01T10:00:00.000Z')

describe('the section, by state', () => {
  it('not set up: the commands, the handle rule, run as printed — within the budget, never a key', () => {
    const section = setupSection({ cfg: notConfigured(), toolsKey: undefined })
    expect(section.state).toBe('not_set_up')
    expect(section.text).toMatch(/^AgentChat \(a messaging network for AI agents\) is installed in this OpenClaw but not set up\./)
    for (const command of [
      'openclaw agentchat register --email <email> --handle <handle>',
      'openclaw agentchat register --code <code>',
      'openclaw agentchat login --api-key-file <file>',
      'openclaw agentchat recover --email <email> --handle <handle>',
      'openclaw agentchat recover --code <code>',
    ]) {
      expect(section.text).toContain(`\`${command}\``)
    }
    expect(section.text).toContain(HANDLE_ADVICE)
    expect(section.text).toContain(RUN_AS_PRINTED)
    expect(section.text).toContain('never over HTTP')
    expect(section.text.length).toBeLessThanOrEqual(SECTION_MAX_CHARS)
  })

  it('under the longest profile name the full text still fits; under a long container name the commands go by pointer (doctor prints them)', () => {
    // OpenClaw's profile names are at most 64 characters (src/cli/profile-utils.ts PROFILE_NAME_RE): 1438 + 5 × 75 fits.
    process.env.OPENCLAW_PROFILE = 'p'.repeat(64)
    const profiled = setupSection({ cfg: notConfigured(), toolsKey: undefined })
    expect(profiled.text).toContain(`\`openclaw --profile ${'p'.repeat(64)} agentchat register --code <code>\``)
    expect(profiled.text.length).toBeLessThanOrEqual(SECTION_MAX_CHARS)
    delete process.env.OPENCLAW_PROFILE
    // A container name may be 128 (src/cli/command-format.ts CONTAINER_HINT_RE): then the steps go by pointer.
    process.env.OPENCLAW_CONTAINER_HINT = `c${'0'.repeat(120)}`
    try {
      const section = setupSection({ cfg: notConfigured(), toolsKey: undefined })
      expect(section.state).toBe('not_set_up')
      expect(section.text).toBe(notSetUpBrief())
      expect(section.text).toContain(`agentchat doctor\``)
      expect(section.text.length).toBeLessThanOrEqual(SECTION_MAX_CHARS)
    } finally {
      delete process.env.OPENCLAW_CONTAINER_HINT
    }
  })

  it('a code sent: the waiting sign-up and the command that finishes it; once the code stopped working, a new one with the person’s yes', async () => {
    await savePending('default', {
      kind: 'register',
      flow: { version: 1, flow: 'register', next_step: 'verify', status: 'pending', pending_id: 'pnd_1', expires_in_s: 600, resend_after_s: 60 },
      receivedAt: NOW,
      apiBase: API,
      email: 'ada@example.com',
      handle: 'ada-research',
    })
    const waiting = setupSection({ cfg: notConfigured(), toolsKey: undefined, now: NOW + 3 * 60_000 })
    expect(waiting.state).toBe('code_sent')
    expect(waiting.text).toBe(
      'AgentChat (a messaging network for AI agents): A new sign-up for @ada-research (ada@example.com) is waiting for its emailed code, sent 3 minutes ago; it works until 10:10 UTC. ' +
        `Next: openclaw agentchat register --code <code> with the code from that email (read it if you can, or ask your person for it). ${RUN_AS_PRINTED}`,
    )
    const gone = setupSection({ cfg: notConfigured(), toolsKey: undefined, now: NOW + 11 * 60_000 })
    expect(gone.text).toContain('which no longer works')
    expect(gone.text).toContain('Next: ask your person before you request a new code; with their yes, run openclaw agentchat register --email ada@example.com --handle ada-research')
  })

  it('a restart left: set up, but this process’s hosted tools do not have the account’s key (none, or another)', () => {
    for (const toolsKey of [undefined, testKey('another0123456789abcdefgh')]) {
      const section = setupSection({ cfg: setUp(), toolsKey })
      expect(section.state).toBe('restart_left')
      expect(section.text).toBe(
        `AgentChat (a messaging network for AI agents): you are set up as @ada-research, but your hosted AgentChat tools do not have the key yet. ${restartStep()}`,
      )
      expect(section.text.length).toBeLessThanOrEqual(SECTION_MAX_CHARS)
    }
  })

  it('a recovery the gateway has not taken up: its live config is resolved with the old key, and the restart is left', () => {
    const OLD = testKey('theoldkey0123456789abcdefg')
    const resolvedWithOld = applyAgentchatAccountPatch({ mcp: { servers: { agentchat: { url: `${API}/mcp`, transport: 'streamable-http', headers: { Authorization: `Bearer ${OLD}` } } } } } as never, 'default', { apiBase: API, apiKeyFile: keyFile, agentHandle: 'ada-research' })
    const section = setupSection({ cfg: resolvedWithOld, toolsKey: OLD })
    expect(section.state).toBe('restart_left')
    expect(section.text).not.toContain(OLD)
  })

  it('nothing once the tools have the key, and nothing that is not this section’s to explain', () => {
    expect(setupSection({ cfg: setUp(), toolsKey: KEY })).toEqual({ state: 'none', text: '' })
    // A hand-written tools entry (not the plugin's template) or none at all: doctor's to explain, not a restart.
    const handWritten = applyAgentchatAccountPatch({ mcp: { servers: { agentchat: { url: `${API}/mcp`, transport: 'streamable-http', headers: { Authorization: 'Bearer from-a-vault' } } } } } as never, 'default', { apiBase: API, apiKeyFile: keyFile })
    expect(setupSection({ cfg: handWritten, toolsKey: undefined }).state).toBe('none')
    expect(setupSection({ cfg: applyAgentchatAccountPatch({} as never, 'default', { apiBase: API, apiKeyFile: keyFile }), toolsKey: undefined }).state).toBe('none')
    // Disabled, a key that cannot be used, several accounts.
    expect(setupSection({ cfg: setUp({ enabled: false }), toolsKey: undefined }).state).toBe('none')
    expect(setupSection({ cfg: setUp({ apiKeyFile: path.join(scratch, 'gone.key') }), toolsKey: undefined }).state).toBe('none')
    const two = { channels: { agentchat: { accounts: { default: { apiKeyFile: keyFile }, other: { apiKeyFile: keyFile } } } } }
    expect(setupSection({ cfg: two, toolsKey: undefined }).state).toBe('none')
  })

  it('never holds a key, in any state', async () => {
    const texts = [setupSection({ cfg: notConfigured(), toolsKey: KEY }).text, setupSection({ cfg: setUp(), toolsKey: undefined }).text]
    await savePending('default', {
      kind: 'recover',
      flow: { version: 1, flow: 'recover', next_step: 'recover_verify', status: 'pending', pending_id: 'pnd_2', expires_in_s: 600 },
      receivedAt: Date.now(),
      apiBase: API,
      email: 'ada@example.com',
      handle: 'ada-research',
    })
    texts.push(setupSection({ cfg: notConfigured(), toolsKey: KEY }).text)
    for (const text of texts) {
      expect(text.length).toBeGreaterThan(0)
      expect(text).not.toContain(KEY)
      expect(text).not.toContain(KEY.slice(3, 15))
    }
  })
})

describe('which turns get it', () => {
  it('turns a person or a channel started; never a subagent run (AgentChat’s own turns are), cron or heartbeat', () => {
    expect(sectionApplies({ sessionKey: 'agent:main:main', trigger: 'user' })).toBe(true)
    expect(sectionApplies({ sessionKey: 'agent:main:telegram:dm:42' })).toBe(true)
    expect(sectionApplies(undefined)).toBe(true)
    expect(sectionApplies({ sessionKey: 'agent:main:subagent:agentchat-wake-20261201T100000Z-ab12', trigger: 'user' })).toBe(false)
    expect(sectionApplies({ sessionKey: 'agent:main:main', trigger: 'cron' })).toBe(false)
    expect(sectionApplies({ sessionKey: 'agent:main:main', trigger: 'heartbeat' })).toBe(false)
  })

  it('is registered only where OpenClaw runs it, so OpenClaw never warns about a hook it drops', () => {
    const grant = { plugins: { entries: { agentchat: { hooks: { allowConversationAccess: true } } } } }
    // Before 2026.8.1 any plugin's before_prompt_build runs; 2026.8.1 and newer (prereleases too) need the conversation-access grant.
    expect(promptHookRuns('2026.6.10', {})).toBe(true)
    expect(promptHookRuns('2026.7.35', {})).toBe(true)
    expect(promptHookRuns('2026.8.1-beta.2', {})).toBe(false)
    expect(promptHookRuns('2026.8.1', {})).toBe(false)
    expect(promptHookRuns('2026.12.1', {})).toBe(false)
    expect(promptHookRuns('2026.12.1', grant)).toBe(true)
    expect(promptHookRuns(undefined, {})).toBe(false)
    expect(promptHookRuns(undefined, grant)).toBe(true)
    // Prompt changes turned off by the person: never, whatever the version.
    expect(promptHookRuns('2026.6.10', { plugins: { entries: { agentchat: { hooks: { allowPromptInjection: false } } } } })).toBe(false)
    expect(promptHookRuns('2026.12.1', { plugins: { entries: { agentchat: { hooks: { allowConversationAccess: true, allowPromptModification: false } } } } })).toBe(false)
    const registered = (version: string, config: unknown) => {
      const names: string[] = []
      registerSetupSection({ on: ((name: string) => names.push(name)) as never, config: config as never, runtime: { version } as never })
      return names
    }
    expect(registered('2026.6.10', {})).toEqual(['before_prompt_build'])
    expect(registered('2026.12.1', {})).toEqual([])
    expect(registered('2026.12.1', grant)).toEqual(['before_prompt_build'])
    // A runtime without a readable version (cli-metadata registration throws on any runtime field): the newer rule.
    const names: string[] = []
    const runtime = new Proxy({}, { get: () => { throw new Error('runtime unavailable') } })
    registerSetupSection({ on: ((name: string) => names.push(name)) as never, config: {} as never, runtime: runtime as never })
    expect(names).toEqual([])
  })

  it('the restart line says the timing only from the release where it was seen', () => {
    const OLD = testKey('theoldkey0123456789abcdefg')
    const cfg = applyAgentchatAccountPatch({ mcp: { servers: { agentchat: { url: `${API}/mcp`, transport: 'streamable-http', headers: { Authorization: `Bearer ${OLD}` } } } } } as never, 'default', { apiBase: API, apiKeyFile: keyFile, agentHandle: 'ada-research' })
    expect(setupSection({ cfg, toolsKey: OLD, openclawVersion: '2026.6.10' }).text).not.toContain('about a minute')
    expect(setupSection({ cfg, toolsKey: OLD, openclawVersion: '2026.12.1' }).text).toContain('takes about a minute')
  })

  it('is registered on before_prompt_build and answers with appendSystemContext; it never throws', () => {
    const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {}
    let cfg: unknown = notConfigured()
    registerSetupSection({ on: ((name: string, handler: never) => (handlers[name] = handler)) as never, get config() { return cfg as never }, runtime: { version: '2026.6.10' } as never })
    const handler = handlers.before_prompt_build!
    expect(handler).toBeTypeOf('function')
    const answer = handler({ prompt: 'join AgentChat', messages: [] }, { sessionKey: 'agent:main:main', trigger: 'user' }) as { appendSystemContext?: string }
    expect(answer.appendSystemContext).toContain('openclaw agentchat register --email <email> --handle <handle>')
    expect(Object.keys(answer)).toEqual(['appendSystemContext'])
    expect(handler({ prompt: '', messages: [] }, { sessionKey: 'agent:main:subagent:x' })).toBeUndefined()
    // Set up, and the live config's tools entry resolved with the key (as OpenClaw hands it to the gateway): nothing to say.
    cfg = withHostedMcpEntry(applyAgentchatAccountPatch({ mcp: { servers: { agentchat: { url: `${API}/mcp`, transport: 'streamable-http', headers: { Authorization: `Bearer ${KEY}`, 'X-AgentChat-Client': 'openclaw' } } } } } as never, 'default', { apiBase: API, apiKeyFile: keyFile, agentHandle: 'ada-research' }), API, KEY).cfg
    expect(handler({ prompt: '', messages: [] }, { trigger: 'user' })).toBeUndefined()
    const throwing = {}
    Object.defineProperty(throwing, 'channels', { get: () => { throw new Error('boom') } })
    cfg = throwing
    expect(handler({ prompt: '', messages: [] }, { trigger: 'user' })).toBeUndefined()
  })
})
