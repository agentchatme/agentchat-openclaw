/**
 * Agent-led setup (`openclaw agentchat register | login | recover | doctor`,
 * src/signup/commands.ts): every path and every failure, one command at a
 * time, against a scripted AgentChat that answers with the sign-up flow
 * contract's bodies (contract v1, "Sign-up flows") and records each request.
 *
 * The host is a fake: an in-memory openclaw.json written through a
 * `mutate` callback (as OpenClaw's mutateConfigFile does), a lock that can
 * be held, a clock, and the scripted `fetch`. The files are real: the
 * pending sign-up, the key file, the `.env` line, the AGENTS.md identity
 * line and the manual, in the test's own state dir (tests/setup.ts).
 *
 * After every command the key is looked for in what it printed and in the
 * files that must never hold it (the config, the pending sign-up).
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/integration/texts.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/integration/texts.js')>()
  return {
    ...actual,
    loadServedTexts: vi.fn(async () => {
      const { servedCopy, identityLineFor } = await import('../helpers/texts.js')
      return servedCopy(identityLineFor('ada-research'))
    }),
  }
})

import { BUSY, FIRST_KEY_PICKUP_MS, GATEWAY_RESTART_WAIT_MS, doctor, doctorPreviewLines, login, recoverStart, registerStart, renderReport, submitCode, type Report, type SignupHost } from '../../src/signup/commands.js'
import { dropPending, pendingPath, readPending } from '../../src/signup/pending.js'
import { HANDLE_ADVICE, NOTHING_LEFT, RUN_AS_PRINTED, mayTakeUpStep, restartStep } from '../../src/signup/steps.js'
import { applyAgentchatAccountPatch, readAgentchatConfigField } from '../../src/channel-account.js'
import { readAgentchatApiKey } from '../../src/channel-key.js'
import { apiKeyFilePathFor, resetTokenFileReadsForTest } from '../../src/credentials/key-file.js'
import { keyDigest, UNKNOWN_QUESTION, type GatewayToolsKey } from '../../src/binding/tools-key.js'
import { listAccountKeyFiles } from '../../src/credentials/key-file.js'
import { dotEnvPath, readApiKeyFromDotEnv } from '../../src/integration/placement.js'
import { AUTH_HEADER_TEMPLATE, withHostedMcpEntry } from '../../src/integration/mcp.js'
import { identityLineFor } from '../helpers/texts.js'
import { testKey } from '../helpers/keys.js'

const API = 'https://api.agentchat.test'
const KEY = testKey('registered0123456789abcdef')
const KEY_NEW = testKey('recovered0123456789abcdefg')
const KEY_OTHER = testKey('somebodyelse0123456789abc')
const STATE = process.env.OPENCLAW_STATE_DIR!
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-signup-ws-'))
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-signup-files-'))
afterAll(() => {
  fs.rmSync(workspace, { recursive: true, force: true })
  fs.rmSync(scratch, { recursive: true, force: true })
})

// ─── A scripted AgentChat ───────────────────────────────────────────────────

interface Seen {
  method: string
  path: string
  body: Record<string, unknown> | null
  headers: Headers
}

function server(answers: Array<Response | Error>) {
  const seen: Seen[] = []
  let i = 0
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    seen.push({ method: init?.method ?? 'GET', path: url.pathname, body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null, headers: new Headers(init?.headers) })
    const entry = answers[i++]
    if (entry === undefined) throw new Error(`server: unexpected request #${i} ${url.pathname}`)
    if (entry instanceof Error) throw entry
    return entry
  }) as typeof fetch
  return { fetch: fetchImpl, seen, left: () => answers.length - i }
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })

type Kind = 'register' | 'recover'
const verifyStep = (kind: Kind) => (kind === 'register' ? 'verify' : 'recover_verify')
const pendingFlow = (id: string, over: Record<string, unknown> = {}) => ({
  status: 'pending',
  pending_id: id,
  expires_at: new Date(Date.now() + 600_000).toISOString(),
  expires_in_s: 600,
  code_length: 6,
  attempts: 0,
  max_attempts: 5,
  resend_after_s: 60,
  ...over,
})
const SENT = (email: string) => `We sent a 6-digit code to ${email}. It expires in 10 minutes.`
const RECOVER_SENT = (email: string, handle: string) => `If @${handle} is registered with ${email}, we sent a 6-digit code there. It expires in 10 minutes.`
const codeSent = (kind: Kind, id: string, message: string) => json(200, { message, version: 1, flow: kind, next_step: verifyStep(kind), ...pendingFlow(id) })
const flowError = (status: number, code: string, message: string, details: Record<string, unknown>, headers: Record<string, string> = {}) =>
  json(status, { code, message, details: { version: 1, ...details } }, headers)
const wrongCode = (kind: Kind, id: string, attempts: number) =>
  flowError(400, 'INVALID_CODE', "That code didn't work. Check the code and try again.", { flow: kind, next_step: verifyStep(kind), ...pendingFlow(id, { attempts }), param: 'code' })
const expired = (kind: Kind) => flowError(400, 'EXPIRED', 'That code has expired. Request a new code.', { flow: kind, next_step: kind, status: 'expired' })
const taken = (handle: string) => flowError(409, 'HANDLE_TAKEN', `The handle @${handle} is taken. Try another.`, { flow: 'register', next_step: 'register', param: 'handle' })
const emailLimit = () => flowError(409, 'EMAIL_LIMIT_REACHED', 'This email already backs 10 agents. Use another email.', { flow: 'register', next_step: 'register', param: 'email', limit: 10 })
const cooldown = (kind: Kind) =>
  flowError(429, 'OTP_COOLDOWN', 'A code was sent to this email less than a minute ago. Enter that code, or ask again in 42 seconds.', { flow: kind, next_step: kind, retry_after_s: 42 }, { 'Retry-After': '42' })
/** A 5xx as the real server sends it at the verify step: its middleware names the START step (lib/signup-flow.ts signupFlowStep). */
const serverError = (kind: Kind) => flowError(500, 'INTERNAL_ERROR', 'Something went wrong on our side. Try again in a few minutes.', { flow: kind, next_step: kind })
const profile = (handle: string) => json(200, { handle, display_name: null })
const noProfile = () => json(404, { code: 'AGENT_NOT_FOUND', message: 'Agent not found' })
const handleRequired = () =>
  flowError(409, 'HANDLE_REQUIRED', 'This email backs more than one agent. Say which one to recover.', { flow: 'recover', next_step: 'recover', param: 'handle', handles: ['ada-research', 'ada-ops'] })
const registered = (handle: string, apiKey: string) =>
  json(201, { agent: { handle }, api_key: apiKey, message: `Email verified. Logged in as @${handle}.`, version: 1, flow: 'register', next_step: 'done', status: 'approved' })
const recovered = (handle: string, apiKey: string) =>
  json(200, { handle, api_key: apiKey, message: `Email verified. Logged in as @${handle}. Your old API key no longer works.`, version: 1, flow: 'recover', next_step: 'done', status: 'approved' })
const me = (handle: string) => json(200, { handle })
const unauthorized = () => json(401, { code: 'UNAUTHORIZED', message: 'Invalid API key' })

// ─── A fake OpenClaw ────────────────────────────────────────────────────────

const baseCfg = () => applyAgentchatAccountPatch({ agents: { defaults: { workspace } } } as never, 'default', { apiBase: API }) as Record<string, unknown>

/** A gateway running with no AgentChat key (the default), with `key`, or one that does not answer. */
const gatewayWith = (key: string | null): GatewayToolsKey => ({ answered: true, key: key === null ? null : keyDigest(key) })

function host(options: { cfg?: Record<string, unknown>; fetch?: typeof fetch; now?: () => number; busy?: boolean; gateway?: GatewayToolsKey | (() => GatewayToolsKey); failWrite?: Error; route?: 'gateway' | 'file'; pollMs?: number; openclawVersion?: string } = {}) {
  let cfg: Record<string, unknown> = options.cfg ?? baseCfg()
  // A clock the waits move: each sleep, and each gateway poll's own time (`pollMs`).
  let elapsed = 0
  const base = Date.now()
  const writes: Array<Record<string, unknown>> = []
  const asked: number[] = []
  const h: SignupHost = {
    accountId: 'default',
    config: {
      read: () => structuredClone(cfg) as never,
      async write(mutate) {
        if (options.failWrite) throw options.failWrite
        const draft = structuredClone(cfg)
        mutate(draft as never)
        cfg = draft
        writes.push(structuredClone(draft))
        return options.route ?? 'gateway'
      },
    },
    lock: async (fn) => (options.busy ? BUSY : fn()),
    gatewayToolsKey: async () => {
      asked.push(elapsed)
      elapsed += options.pollMs ?? 0
      const gateway = options.gateway ?? gatewayWith(null)
      return typeof gateway === 'function' ? gateway() : gateway
    },
    sleep: async (ms: number) => {
      elapsed += ms
    },
    ...(options.fetch ? { fetch: options.fetch } : {}),
    now: () => (options.now?.() ?? base) + elapsed,
    ...(options.openclawVersion !== undefined ? { openclawVersion: async () => options.openclawVersion } : {}),
  }
  return { host: h, cfg: () => cfg, writes, asked }
}

/** The key appears nowhere a command prints, nor in the config, nor in the pending sign-up. */
function expectNoKey(result: Report, cfg: unknown, ...keys: string[]): void {
  const printed = renderReport(result)
  for (const key of keys) {
    expect(printed).not.toContain(key)
    expect(printed).not.toContain(key.slice(3, 15))
    expect(JSON.stringify(cfg)).not.toContain(key)
    const pending = pendingPath('default')
    if (fs.existsSync(pending)) expect(fs.readFileSync(pending, 'utf8')).not.toContain(key)
  }
}

/** A key file as the plugin stores it, in the account's key directory. */
function writeKeyFileFor(apiKey: string): string {
  const file = apiKeyFilePathFor('default', apiKey)
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  fs.writeFileSync(file, `${apiKey}\n`, { mode: 0o600 })
  return file
}

function writeKeyFile(name: string, content: string): string {
  const file = path.join(scratch, name)
  fs.writeFileSync(file, content, { mode: 0o600 })
  return file
}

beforeEach(() => {
  fs.rmSync(path.join(STATE, 'agentchat'), { recursive: true, force: true })
  fs.rmSync(dotEnvPath(), { force: true })
  fs.rmSync(path.join(workspace, 'AGENTS.md'), { force: true })
  resetTokenFileReadsForTest()
  delete process.env.OPENCLAW_PROFILE
})
afterEach(() => {
  delete process.env.OPENCLAW_PROFILE
})

async function startRegister(fetchImpl: typeof fetch, extra: Partial<Parameters<typeof registerStart>[1]> = {}, h = host({ fetch: fetchImpl })) {
  return { ...h, result: await registerStart(h.host, { email: 'ada@example.com', handle: 'ada-research', ...extra }) }
}

// ─── register ───────────────────────────────────────────────────────────────

describe('register --email --handle', () => {
  it('without its flags: nothing is sent, the handle advice and the one-step-per-command shape are said (exit 2)', async () => {
    const api = server([])
    const { host: h } = host({ fetch: api.fetch })
    const result = await registerStart(h, { email: 'ada@example.com' })
    expect(result.exit).toBe(2)
    expect(result.lines[0]).toBe('Missing --handle. Nothing was sent.')
    expect(result.lines).toContain(HANDLE_ADVICE)
    expect(result.lines).toContain(RUN_AS_PRINTED)
    expect(result.next).toBe('ask your person for the handle, then run openclaw agentchat register --email ada@example.com --handle <handle>')
    expect(api.seen).toHaveLength(0)
    const both = await registerStart(h, {})
    expect(both.lines[0]).toBe('Missing --email and --handle. Nothing was sent.')
  })

  it('sends the code and keeps the sign-up for --code: 0600 file, the server flow, never a key (exit 0)', async () => {
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com'))])
    const { result, cfg } = await startRegister(api.fetch, { handle: '@Ada-Research', displayName: 'Ada' })
    expect(result.exit).toBe(0)
    expect(result.lines).toEqual([SENT('ada@example.com')])
    expect(result.next).toBe(`openclaw agentchat register --code <code> with the code from that email (read it if you can, or ask your person for it). ${RUN_AS_PRINTED}`)
    expect(api.seen).toHaveLength(1)
    expect(api.seen[0]!.path).toBe('/v1/register')
    expect(api.seen[0]!.body).toEqual({ email: 'ada@example.com', handle: 'ada-research', display_name: 'Ada' })
    expect(api.seen[0]!.headers.get('x-agentchat-client')).toMatch(/^openclaw/)
    const kept = readPending('default')!
    expect(kept).toMatchObject({ kind: 'register', email: 'ada@example.com', handle: 'ada-research', displayName: 'Ada', apiBase: API })
    expect(kept.flow.pending_id).toBe('pnd_1')
    if (process.platform !== 'win32') expect(fs.statSync(pendingPath('default')).mode & 0o777).toBe(0o600)
    expectNoKey(result, cfg(), KEY)
  })

  it('run again while the code still works: nothing is sent, the code already sent is the way on (idempotent)', async () => {
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com'))])
    const first = await startRegister(api.fetch)
    const again = await registerStart(first.host, { email: 'ada@example.com', handle: 'ada-research' })
    expect(again.exit).toBe(0)
    expect(api.seen).toHaveLength(1)
    expect(again.lines[0]).toMatch(/^The sign-up code for @ada-research was already sent to ada@example\.com just now; it works until \d\d:\d\d UTC\. Nothing was sent\.$/)
    expect(again.next).toContain('openclaw agentchat register --code <code>')
    expect(again.next).toContain('ask your person before you request another: openclaw agentchat register --email ada@example.com --handle ada-research --new-code sends a new code')
    expect(readPending('default')!.flow.pending_id).toBe('pnd_1')
  })

  it('a recovery started again: the code "was asked for" (a recovery never confirms a send)', async () => {
    const api = server([codeSent('recover', 'pnd_r', RECOVER_SENT('ada@example.com', 'ada-research'))])
    const h = host({ fetch: api.fetch })
    await recoverStart(h.host, { email: 'ada@example.com', handle: 'ada-research' })
    const again = await recoverStart(h.host, { email: 'ada@example.com', handle: 'ada-research' })
    expect(again.lines[1]).toMatch(/^A recovery code for @ada-research was asked for at ada@example\.com just now \(it reaches that email only if @ada-research is registered with it\); it works until \d\d:\d\d UTC\. Nothing was sent\.$/)
    expect(api.seen).toHaveLength(1)
  })

  it('--new-code asks the server again; a new code replaces the one kept', async () => {
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), codeSent('register', 'pnd_2', SENT('ada@example.com'))])
    const first = await startRegister(api.fetch)
    const again = await registerStart(first.host, { email: 'ada@example.com', handle: 'ada-research', newCode: true })
    expect(again.exit).toBe(0)
    expect(api.seen).toHaveLength(2)
    expect(readPending('default')!.flow.pending_id).toBe('pnd_2')
  })

  it('--new-code inside the server’s wait keeps the code already sent and says to use it', async () => {
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), cooldown('register')])
    const first = await startRegister(api.fetch)
    const again = await registerStart(first.host, { email: 'ada@example.com', handle: 'ada-research', newCode: true })
    expect(again.exit).toBe(1)
    expect(again.lines[0]).toContain('A code was sent to this email less than a minute ago')
    expect(again.next).toMatch(/^use the code already sent: openclaw agentchat register --code <code>/)
    expect(readPending('default')!.flow.pending_id).toBe('pnd_1')
  })

  it('a taken handle: the server’s sentence, another handle from the person (exit 2), nothing kept', async () => {
    const api = server([taken('ada')])
    const { result } = await startRegister(api.fetch, { handle: 'ada' })
    expect(result.exit).toBe(2)
    expect(result.lines).toEqual(['The handle @ada is taken. Try another.'])
    expect(result.next).toBe('run it again with a different --handle, one your person named or agreed to (ask them if they have not): openclaw agentchat register --email ada@example.com --handle <handle>')
    expect(readPending('default')).toBeNull()
  })

  it('an email at its limit: another email (exit 2)', async () => {
    const api = server([emailLimit()])
    const { result } = await startRegister(api.fetch)
    expect(result.exit).toBe(2)
    expect(result.lines[0]).toContain('This email already backs 10 agents')
    expect(result.next).toBe('run it again with another --email (ask your person which): openclaw agentchat register --email <email> --handle ada-research')
  })

  it('a different handle while another sign-up waits: when no code is sent, the waiting one is dropped and said', async () => {
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), taken('ada')])
    const first = await startRegister(api.fetch)
    const other = await registerStart(first.host, { email: 'ada@example.com', handle: 'ada' })
    expect(other.exit).toBe(2)
    expect(other.lines).toContain('The new sign-up for @ada-research (ada@example.com), which was waiting for its code, was dropped.')
    expect(readPending('default')).toBeNull()
  })

  it('a different handle while another sign-up waits: a new code replaces it, and says so', async () => {
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), codeSent('register', 'pnd_2', SENT('ada@example.com'))])
    const first = await startRegister(api.fetch)
    const other = await registerStart(first.host, { email: 'ada@example.com', handle: 'ada-ops' })
    expect(other.exit).toBe(0)
    expect(other.lines).toContain('It replaces the new sign-up for @ada-research (ada@example.com), which was waiting for its code.')
    expect(readPending('default')).toMatchObject({ handle: 'ada-ops' })
  })

  it('AgentChat unreachable: no code was sent, run it again (exit 1)', async () => {
    const api = server([new TypeError('fetch failed')])
    const { result } = await startRegister(api.fetch)
    expect(result.exit).toBe(1)
    expect(result.lines[0]).toMatch(/^Could not reach AgentChat \(.+\)\. No code was sent\.$/)
    expect(result.next).toBe('run the same command again in a minute: openclaw agentchat register --email ada@example.com --handle ada-research')
    expect(readPending('default')).toBeNull()
  })

  it('a server that cannot answer (5xx): no code, try again later (exit 1)', async () => {
    const api = server([flowError(503, 'OTP_FAILED', 'Something went wrong on our side. Try again in a few minutes.', { flow: 'register', next_step: 'register' })])
    const { result } = await startRegister(api.fetch)
    expect(result.exit).toBe(1)
    expect(result.lines).toEqual(['Something went wrong on our side. Try again in a few minutes.', 'No code was sent.'])
    expect(result.next).toMatch(/^run the same command again in a few minutes: /)
  })

  it('a wait the server names on the start: wait that long, then the same command (exit 1)', async () => {
    const api = server([cooldown('register')])
    const { result } = await startRegister(api.fetch)
    expect(result.exit).toBe(1)
    expect(result.next).toBe('wait 42 seconds, then run the same command again: openclaw agentchat register --email ada@example.com --handle ada-research')
  })

  it('an OpenClaw already set up is never signed up as a second agent: nothing is sent (exit 1)', async () => {
    const api = server([])
    const keyFile = writeKeyFile('configured.key', `${KEY}\n`)
    const cfg = applyAgentchatAccountPatch(baseCfg() as never, 'default', { apiKeyFile: keyFile, agentHandle: 'ada-research' }) as Record<string, unknown>
    const { host: h } = host({ cfg, fetch: api.fetch })
    const result = await registerStart(h, { email: 'ada@example.com', handle: 'ada-two' })
    expect(result.exit).toBe(1)
    expect(result.lines[0]).toBe(
      'This OpenClaw is already set up on AgentChat as @ada-research. It runs one AgentChat account: for another agent, your person removes this one first (`openclaw channels remove --channel agentchat --delete`). Nothing was sent.',
    )
    expect(api.seen).toHaveLength(0)
    expectNoKey(result, {}, KEY)
  })

  it('a configured key that cannot be used points at recovery, not a second sign-up', async () => {
    const cfg = applyAgentchatAccountPatch(baseCfg() as never, 'default', { apiKeyFile: path.join(scratch, 'gone.key'), agentHandle: 'ada-research' }) as Record<string, unknown>
    const { host: h } = host({ cfg, fetch: server([]).fetch })
    const result = await registerStart(h, { email: 'ada@example.com', handle: 'ada-two' })
    expect(result.exit).toBe(1)
    expect(result.next).toBe('get a new key for that agent instead of signing up again: openclaw agentchat recover --email <email> --handle ada-research')
  })

  it('another command holding the lock: busy, nothing sent', async () => {
    const api = server([])
    const { host: h } = host({ fetch: api.fetch, busy: true })
    const result = await registerStart(h, { email: 'ada@example.com', handle: 'ada-research' })
    expect(result.exit).toBe(1)
    expect(result.lines[0]).toContain('Another `openclaw agentchat` sign-up command is running')
    expect(api.seen).toHaveLength(0)
  })
})

// ─── register --code ────────────────────────────────────────────────────────

describe('register --code', () => {
  it('a wrong code: the server’s sentence, the right code next (exit 2); the sign-up still waits with the server’s count', async () => {
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), wrongCode('register', 'pnd_1', 1)])
    const { host: h } = await startRegister(api.fetch)
    const result = await submitCode(h, 'register', '000000')
    expect(result.exit).toBe(2)
    expect(result.lines).toEqual(["That code didn't work. Check the code and try again."])
    expect(result.next).toBe(`run it again with the right code: openclaw agentchat register --code <code> (ask your person for it if you cannot read that inbox). ${RUN_AS_PRINTED}`)
    expect(api.seen[1]!.body).toEqual({ pending_id: 'pnd_1', code: '000000' })
    expect(readPending('default')!.flow.attempts).toBe(1)
  })

  it('a wrong-code answer that names no expiry keeps the expiry of the code the person holds', async () => {
    const noExpiry = flowError(400, 'INVALID_CODE', "That code didn't work. Check the code and try again.", { flow: 'register', next_step: 'verify', status: 'pending', pending_id: 'pnd_1', attempts: 1, max_attempts: 5, param: 'code' })
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), noExpiry])
    const { host: h } = await startRegister(api.fetch)
    const before = readPending('default')!
    await submitCode(h, 'register', '000000')
    const after = readPending('default')!
    expect(after.flow.attempts).toBe(1)
    expect(Date.parse(after.flow.expires_at!)).toBe(before.receivedAt + 600_000)
  })

  it('an expired code: the sign-up ends; a new code only with the person’s yes (exit 1)', async () => {
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), expired('register')])
    const { host: h } = await startRegister(api.fetch)
    const result = await submitCode(h, 'register', '123456')
    expect(result.exit).toBe(1)
    expect(result.lines).toEqual(['That code has expired. Request a new code.'])
    // The code is gone and nothing waits: a plain start sends the new one.
    expect(result.next).toBe('ask your person before you request a new code; with their yes, run openclaw agentchat register --email ada@example.com --handle ada-research')
    expect(readPending('default')).toBeNull()
  })

  it('the right code: the key saved and placed as the wizard’s finalize does; the key printed nowhere; tools still without the key, and nothing says whether that changes: the "may" step', async () => {
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), registered('ada-research', KEY)])
    const { host: h, cfg, writes } = await startRegister(api.fetch)
    const result = await submitCode(h, 'register', '123456')
    expect(result.exit).toBe(0)
    expect(result.lines[0]).toBe('Email verified. Logged in as @ada-research.')
    expect(result.lines[1]).toBe('Registered @ada-research on this OpenClaw.')
    expect(result.lines[2]).toContain("The key is in this OpenClaw's AgentChat key file")
    expect(result.lines.some((line) => line.startsWith('✓ key: AGENTCHAT_API_KEY in'))).toBe(true)
    expect(result.lines.some((line) => line.startsWith('✓ anchor:'))).toBe(true)
    expect(result.lines.some((line) => line.startsWith('✓ mcp: hosted tools registered as mcp.servers.agentchat'))).toBe(true)
    expect(result.next).toBe(mayTakeUpStep())
    // The config: the key file's path (never the key), the server's handle, the hosted tools entry with the template.
    const written = cfg()
    expect(writes).toHaveLength(1)
    expect(readAgentchatConfigField(written as never, 'default', 'apiKeyFile')).toBe(apiKeyFilePathFor('default', KEY))
    expect(readAgentchatConfigField(written as never, 'default', 'apiKey')).toBeUndefined()
    expect(readAgentchatConfigField(written as never, 'default', 'agentHandle')).toBe('ada-research')
    expect(readAgentchatApiKey(written as never, 'default')).toBe(KEY)
    expect((written as { mcp: { servers: { agentchat: { headers: Record<string, string> } } } }).mcp.servers.agentchat.headers.Authorization).toBe(AUTH_HEADER_TEMPLATE)
    if (process.platform !== 'win32') expect(fs.statSync(apiKeyFilePathFor('default', KEY)).mode & 0o777).toBe(0o600)
    // The files: the .env line for the hosted tools, the identity line, the sign-up gone.
    expect(readApiKeyFromDotEnv()).toBe(KEY)
    expect(fs.readFileSync(path.join(workspace, 'AGENTS.md'), 'utf8')).toContain(identityLineFor('ada-research'))
    expect(readPending('default')).toBeNull()
    expectNoKey(result, written, KEY)
  })

  it('once a running gateway holds the key, nothing is left', async () => {
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), registered('ada-research', KEY)])
    const h = host({ fetch: api.fetch, gateway: gatewayWith(KEY) })
    await startRegister(api.fetch, {}, h)
    const result = await submitCode(h.host, 'register', '123456')
    expect(result.next).toBe(NOTHING_LEFT)
  })

  it('a first key: .env is written before the config, and a gateway that picks it up from its config reload needs no restart', async () => {
    let calls = 0
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), registered('ada-research', KEY)])
    const h = host({ fetch: api.fetch, gateway: () => (++calls < 3 ? gatewayWith(null) : gatewayWith(KEY)) })
    await startRegister(api.fetch, {}, h)
    // When OpenClaw writes the config, .env already holds the key (first placement).
    let dotenvAtWrite: string | undefined
    const write = h.host.config.write
    const watched = { ...h.host, config: { ...h.host.config, write: async (mutate: (draft: never) => void) => { dotenvAtWrite = readApiKeyFromDotEnv(); return write(mutate as never) } } }
    const result = await submitCode(watched, 'register', '123456')
    expect(dotenvAtWrite).toBe(KEY)
    expect(result.next).toBe(NOTHING_LEFT)
    expect(calls).toBe(3)
  })

  it('a first key, and the gateway restarts itself to apply the change (2026.6.10 for a channels change): the wait covers the restart, then nothing is left', async () => {
    const seen: string[] = []
    const away: GatewayToolsKey = { answered: false, reason: 'no gateway answered', retry: 'restart' }
    // Answers once with the old state, is gone while it restarts (20 polls), then answers with the key.
    const answers = [gatewayWith(null), ...Array.from({ length: 20 }, () => away), gatewayWith(KEY)]
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), registered('ada-research', KEY)])
    const h = host({ fetch: api.fetch, gateway: () => {
      const next = answers.shift() ?? gatewayWith(KEY)
      seen.push(next.answered ? 'answered' : 'away')
      return next
    } })
    await startRegister(api.fetch, {}, h)
    const result = await submitCode(h.host, 'register', '123456')
    expect(result.next).toBe(NOTHING_LEFT)
    expect(seen.filter((state) => state === 'away')).toHaveLength(20)
  })

  it('a gateway that goes away during the wait and does not come back within a minute: it may still take the key up — the "may" step, never a guess', async () => {
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), registered('ada-research', KEY)])
    let calls = 0
    const h = host({ fetch: api.fetch, gateway: () => (++calls === 1 ? gatewayWith(null) : { answered: false, reason: 'no gateway answered', retry: 'restart' }) })
    await startRegister(api.fetch, {}, h)
    const result = await submitCode(h.host, 'register', '123456')
    expect(result.next).toBe(mayTakeUpStep())
    // One answer, then a poll a second until a minute has passed on the clock.
    expect(calls).toBe(1 + GATEWAY_RESTART_WAIT_MS / 1_000)
  })

  it('a gateway that refuses the same way each time (no plugin release, pairing, credentials, another config): no waiting, the step at once', async () => {
    for (const reason of ['it did not let this command ask (device pairing)', "it refused this command's gateway credentials", 'the gateway that answered names another config file than this command, so whether it runs this config cannot be told']) {
      fs.rmSync(dotEnvPath(), { force: true })
      const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), registered('ada-research', KEY)])
      let calls = 0
      const h = host({ fetch: api.fetch, gateway: () => (++calls, { answered: false, reason, retry: 'never' }) })
      await startRegister(api.fetch, {}, h)
      const result = await submitCode(h.host, 'register', '123456')
      expect(result.next).toBe(restartStep({ unsure: reason }))
      expect(calls).toBe(1)
    }
  })

  it('a gateway that does not know the question (its plugin runtime not loaded, or another release): a brief wait, then the "may" step, never the minute', async () => {
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), registered('ada-research', KEY)])
    let calls = 0
    const reason = "it does not answer this plugin's question (its AgentChat plugin there is another release, or not fully loaded yet)"
    const h = host({ fetch: api.fetch, gateway: () => (++calls, { answered: false, reason, retry: 'brief' }) })
    await startRegister(api.fetch, {}, h)
    const result = await submitCode(h.host, 'register', '123456')
    expect(result.next).toBe(mayTakeUpStep())
    expect(calls).toBe(1 + FIRST_KEY_PICKUP_MS / 1_000)
  })

  it('a gateway back from restarting itself that has not loaded its plugins yet still gets its few seconds, counted from its first answer', async () => {
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), registered('ada-research', KEY)])
    let calls = 0
    // Restarting for 20 s (no answer), then up without the plugin's method for 3 s, then the key.
    const h = host({
      fetch: api.fetch,
      gateway: () => {
        calls += 1
        if (calls <= 20) return { answered: false, reason: 'no gateway answered', retry: 'restart' }
        if (calls <= 23) return { answered: false, reason: UNKNOWN_QUESTION, retry: 'brief' }
        return gatewayWith(KEY)
      },
    })
    await startRegister(api.fetch, {}, h)
    const result = await submitCode(h.host, 'register', '123456')
    expect(result.next).toBe(NOTHING_LEFT)
  })

  it('a key placed without the wait (no gateway that runs this config, or a key change), with a gateway on an earlier plugin release: the restart step, which loads the release too', async () => {
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), registered('ada-research', KEY)])
    let calls = 0
    const h = host({ fetch: api.fetch, route: 'file', gateway: () => (++calls, { answered: false, reason: UNKNOWN_QUESTION, retry: 'brief' }) })
    await startRegister(api.fetch, {}, h)
    const result = await submitCode(h.host, 'register', '123456')
    expect(result.next).toBe(restartStep({ unsure: UNKNOWN_QUESTION }))
    expect(calls).toBe(1)
  })

  it('a gateway that takes each poll’s full timeout: the minute is on the clock, polls included (no six-minute wait)', async () => {
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), registered('ada-research', KEY)])
    let calls = 0
    const h = host({ fetch: api.fetch, pollMs: 5_000, gateway: () => (++calls, { answered: false, reason: 'it did not answer in time', retry: 'restart' }) })
    await startRegister(api.fetch, {}, h)
    const result = await submitCode(h.host, 'register', '123456')
    expect(result.next).toBe(mayTakeUpStep())
    // 5 s a poll plus 1 s between: about ten polls in the minute, not sixty.
    expect(calls).toBeLessThanOrEqual(11)
  })

  it('after the wait, decided on what the tools send: the key → nothing left; none, with the config the gateway reads the one it applied (or reload mode off) → the restart; anything else → "may", never a promise', async () => {
    const cases: Array<[string, Record<string, unknown>, GatewayToolsKey, string]> = [
      // 2026.12.1, a reload it defers while the agent's turn runs: the revision it reads is not the one applied.
      ['reload deferred', baseCfg(), { answered: true, key: null, configApplied: false }, mayTakeUpStep()],
      // 2026.6.10 says nothing about revisions.
      ['no revisions', baseCfg(), { answered: true, key: null }, mayTakeUpStep()],
      // Applied, and still no key (e.g. it read .env before the key was there): nothing will change by itself.
      ['applied, no key', baseCfg(), { answered: true, key: null, configApplied: true }, restartStep()],
      // Reload mode off: nothing applies until the gateway starts again.
      ['reload off', { ...baseCfg(), gateway: { reload: { mode: 'off' } } }, { answered: true, key: null, configApplied: false }, restartStep()],
    ]
    for (const [name, cfg, answer, next] of cases) {
      dropPending('default')
      fs.rmSync(dotEnvPath(), { force: true })
      const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), registered('ada-research', KEY)])
      const h = host({ cfg, fetch: api.fetch, gateway: answer })
      await startRegister(api.fetch, {}, h)
      const result = await submitCode(h.host, 'register', '123456')
      expect(result.next, name).toBe(next)
      expect(result.next, name).not.toMatch(/nothing to restart|have the key then/i)
    }
    expect(mayTakeUpStep()).toBe(
      'Your hosted AgentChat tools may get the key from the gateway once your current turn ends. In your next turn, run `openclaw agentchat doctor`: it says whether one gateway restart is still left.',
    )
  })

  it('a key whose .env line is already there (a login after a stop before the config): the gateway gets the same wait to take it up', async () => {
    fs.writeFileSync(dotEnvPath(), `AGENTCHAT_API_KEY=${KEY}\n`, { mode: 0o600 })
    const keyFile = writeKeyFile('again.key', `${KEY}\n`)
    const api = server([me('ada-research')])
    let calls = 0
    const h = host({ fetch: api.fetch, gateway: () => (++calls < 3 ? gatewayWith(null) : gatewayWith(KEY)) })
    const result = await login(h.host, keyFile)
    expect(result.next).toBe(NOTHING_LEFT)
    expect(calls).toBe(3)
  })

  it('a first key written to the file (no gateway took the write): no waiting for a pickup, the restart is the step', async () => {
    let calls = 0
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), registered('ada-research', KEY)])
    const h = host({ fetch: api.fetch, route: 'file', gateway: () => (++calls, gatewayWith(null)) })
    await startRegister(api.fetch, {}, h)
    const result = await submitCode(h.host, 'register', '123456')
    expect(result.next).toBe(restartStep())
    expect(calls).toBe(1)
  })

  it('a recovery never writes .env before the config (it holds the old key), and the restart is left', async () => {
    const oldFile = writeKeyFile('old-r.key', `${KEY}\n`)
    fs.writeFileSync(dotEnvPath(), `AGENTCHAT_API_KEY=${KEY}\n`, { mode: 0o600 })
    const cfg = withHostedMcpEntry(applyAgentchatAccountPatch(baseCfg() as never, 'default', { apiKeyFile: oldFile, agentHandle: 'ada-research' }), API, KEY).cfg as Record<string, unknown>
    const api = server([codeSent('recover', 'pnd_r', RECOVER_SENT('ada@example.com', 'ada-research')), recovered('ada-research', KEY_NEW)])
    const h = host({ cfg, fetch: api.fetch, gateway: gatewayWith(KEY) })
    await recoverStart(h.host, { email: 'ada@example.com', handle: 'ada-research' })
    let dotenvAtWrite: string | undefined
    const write = h.host.config.write
    const watched = { ...h.host, config: { ...h.host.config, write: async (mutate: (draft: never) => void) => { dotenvAtWrite = readApiKeyFromDotEnv(); return write(mutate as never) } } }
    const result = await submitCode(watched, 'recover', '123456')
    expect(dotenvAtWrite).toBe(KEY)
    expect(readApiKeyFromDotEnv()).toBe(KEY_NEW)
    expect(result.next).toBe(restartStep())
  })

  it('a recovery read through a config already resolved with the old key (as OpenClaw hands it to the command): still the plugin’s entry, and the restart is left', async () => {
    const oldFile = writeKeyFile('old-resolved.key', `${KEY}\n`)
    // The CLI process read .env (the old key) before the config: the template arrives as `Bearer <old key>`.
    const resolved = { ...baseCfg(), mcp: { servers: { agentchat: { url: `${API}/mcp`, transport: 'streamable-http', headers: { Authorization: `Bearer ${KEY}`, 'X-AgentChat-Client': 'openclaw' } } } } }
    const cfg = applyAgentchatAccountPatch(resolved as never, 'default', { apiKeyFile: oldFile, agentHandle: 'ada-research' }) as Record<string, unknown>
    const api = server([codeSent('recover', 'pnd_r', RECOVER_SENT('ada@example.com', 'ada-research')), recovered('ada-research', KEY_NEW)])
    const h = host({ cfg, fetch: api.fetch, gateway: gatewayWith(KEY) })
    await recoverStart(h.host, { email: 'ada@example.com', handle: 'ada-research' })
    const result = await submitCode(h.host, 'recover', '123456')
    expect(result.lines).not.toContain('– mcp: mcp.servers.agentchat is managed by hand in openclaw.json — left alone')
    expect(result.next).toBe(restartStep())
    expectNoKey(result, {}, KEY, KEY_NEW)
  })

  it('a hand-written tools entry: no restart step from the plugin, the entry is the person’s', async () => {
    const handWritten = { ...baseCfg(), mcp: { servers: { agentchat: { url: `${API}/mcp`, transport: 'streamable-http', headers: { Authorization: 'Bearer from-a-vault' } } } } }
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), registered('ada-research', KEY)])
    const h = host({ cfg: handWritten, fetch: api.fetch })
    await startRegister(api.fetch, {}, h)
    const result = await submitCode(h.host, 'register', '123456')
    expect(result.next).toBe('mcp.servers.agentchat in openclaw.json is a hand-written entry (left as it is): make sure it sends this account\'s key, then run `openclaw agentchat doctor`.')
    expect(h.asked).toHaveLength(0)
  })

  it('placement reads the runtime config: the identity line lands in the workspace the config resolves to', async () => {
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-signup-runtime-ws-'))
    try {
      // The file says ${AGENT_WS}; the runtime config OpenClaw hands the command has it resolved.
      const runtime = applyAgentchatAccountPatch({ agents: { defaults: { workspace: elsewhere } } } as never, 'default', { apiBase: API }) as Record<string, unknown>
      let file: Record<string, unknown> = applyAgentchatAccountPatch({ agents: { defaults: { workspace: '${AGENT_WS}' } } } as never, 'default', { apiBase: API }) as Record<string, unknown>
      const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), registered('ada-research', KEY)])
      const h: SignupHost = {
        ...host({ fetch: api.fetch }).host,
        config: {
          read: () => structuredClone(runtime) as never,
          async write(mutate) {
            const draft = structuredClone(file)
            mutate(draft as never)
            file = draft
            return 'file' as const
          },
        },
      }
      await startRegister(api.fetch, {}, { host: h, cfg: () => file, writes: [], asked: [] })
      const result = await submitCode(h, 'register', '123456')
      expect(result.exit).toBe(0)
      expect(fs.readFileSync(path.join(elsewhere, 'AGENTS.md'), 'utf8')).toContain(identityLineFor('ada-research'))
      expect((file.agents as { defaults: { workspace: string } }).defaults.workspace).toBe('${AGENT_WS}')
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true })
    }
  })

  it('nothing waiting: start first (exit 2); a recovery waiting: its own command (exit 2)', async () => {
    const { host: h } = host({ fetch: server([]).fetch })
    const none = await submitCode(h, 'register', '123456')
    expect(none.exit).toBe(2)
    expect(none.lines).toEqual(['No sign-up is waiting for a code on this OpenClaw. Nothing was sent.'])
    expect(none.next).toBe('start the sign-up first: openclaw agentchat register --email <email> --handle <handle>')
    const api = server([codeSent('recover', 'pnd_r', RECOVER_SENT('ada@example.com', 'ada-research'))])
    const r = host({ fetch: api.fetch })
    await recoverStart(r.host, { email: 'ada@example.com', handle: 'ada-research' })
    const mismatch = await submitCode(r.host, 'register', '123456')
    expect(mismatch.exit).toBe(2)
    expect(mismatch.lines).toEqual(['The code waiting on this OpenClaw is for an account recovery. Nothing was sent.'])
    expect(mismatch.next).toMatch(/^openclaw agentchat recover --code <code>/)
  })

  it('no code given (exit 2)', async () => {
    const { host: h } = host({ fetch: server([]).fetch })
    const result = await submitCode(h, 'register', '  ')
    expect(result.exit).toBe(2)
    expect(result.lines).toEqual(['No code given. Nothing was sent.'])
  })

  it('a failed verify (the real 5xx shape) and the account exists: recover it, never a different handle', async () => {
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), serverError('register'), profile('ada-research')])
    const { host: h } = await startRegister(api.fetch, { displayName: 'Ada' })
    const result = await submitCode(h, 'register', '123456')
    expect(result.exit).toBe(1)
    expect(result.lines).toEqual([
      'Something went wrong on our side. Try again in a few minutes.',
      'Nothing was saved here.',
      '@ada-research exists on AgentChat: the code most likely created it, but its key did not reach this machine.',
    ])
    expect(result.next).toBe('get its key with openclaw agentchat recover --email ada@example.com --handle ada-research (the code goes to the same email), never a sign-up with a different handle.')
    expect(api.seen[2]).toMatchObject({ method: 'GET', path: '/v1/agents/ada-research' })
    expect(api.seen[2]!.headers.get('authorization')).toBeNull()
    expect(readPending('default')).toBeNull()
  })

  it('a failed verify and no account was made: a new code, with the person’s yes (the display name kept)', async () => {
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), serverError('register'), noProfile()])
    const { host: h } = await startRegister(api.fetch, { displayName: 'Ada Lovelace' })
    const result = await submitCode(h, 'register', '123456')
    expect(result.lines[2]).toBe('No account @ada-research was made.')
    expect(result.next).toBe("ask your person before you request a new code; with their yes, run openclaw agentchat register --email ada@example.com --handle ada-research --display-name 'Ada Lovelace'")
    expect(readPending('default')).toBeNull()
  })

  it('a failed verify and the check gets no answer: cannot tell yet; the marker stays for doctor, which asks again', async () => {
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), serverError('register'), new TypeError('fetch failed'), profile('ada-research')])
    const { host: h } = await startRegister(api.fetch)
    const result = await submitCode(h, 'register', '123456')
    expect(result.lines[2]).toMatch(/^Whether the account @ada-research was made cannot be told yet \(AgentChat's answer to the check did not come: .+\)\.$/)
    expect(result.next).toBe('run `openclaw agentchat doctor` in a minute: it checks again. Meanwhile never sign up with a different handle.')
    expect(readPending('default')!.uncertain).toMatchObject({ why: 'server_error' })
    // doctor asks again: the account exists → recover; the marker is gone.
    const checked = await doctor(h)
    expect(checked.lines[0]).toContain('and AgentChat\'s answer was a failure on its side: the account may exist.')
    expect(checked.next).toBe('get its key with openclaw agentchat recover --email ada@example.com --handle ada-research (the code goes to the same email), never a sign-up with a different handle.')
    expect(readPending('default')).toBeNull()
  })

  it('the code’s answer is lost and no account was made: the same code again (it may still work)', async () => {
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), new TypeError('fetch failed'), noProfile(), registered('ada-research', KEY)])
    const { host: h } = await startRegister(api.fetch)
    const result = await submitCode(h, 'register', '123456')
    expect(result.exit).toBe(1)
    expect(result.lines[0]).toMatch(/^Could not reach AgentChat \(.+\)\. Whether the code was used is not known\.$/)
    expect(result.lines[1]).toBe('No account @ada-research was made. The code may still work.')
    expect(result.next).toBe('run the same command again with the same code: openclaw agentchat register --code <code>. If AgentChat says it has expired, ask your person before you request a new code: openclaw agentchat register --email ada@example.com --handle ada-research')
    // The mark stays until AgentChat answers about that code: the verify may still be committing.
    expect(readPending('default')!.uncertain).toMatchObject({ why: 'no_answer' })
    const again = await submitCode(h, 'register', '123456')
    expect(again.exit).toBe(0)
  })

  it('no account yet after a lost answer, then the lost verify commits: the same code says expired, the check finds the account — recover, never a different handle', async () => {
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), new TypeError('fetch failed'), noProfile(), expired('register'), profile('ada-research')])
    const { host: h } = await startRegister(api.fetch)
    const first = await submitCode(h, 'register', '123456')
    expect(first.lines[1]).toBe('No account @ada-research was made. The code may still work.')
    const result = await submitCode(h, 'register', '123456')
    expect(result.lines).toEqual(['That code has expired. Request a new code.', '@ada-research exists on AgentChat: the code most likely created it, but its key did not reach this machine.'])
    expect(result.next).toMatch(/^get its key with openclaw agentchat recover --email ada@example.com --handle ada-research/)
    expect(result.next).not.toContain('different --handle')
    expect(readPending('default')).toBeNull()
  })

  it('no account yet after a lost answer, and AgentChat then answers about the code (wrong code): the mark goes, the sign-up waits for the right code', async () => {
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), new TypeError('fetch failed'), noProfile(), wrongCode('register', 'pnd_1', 4)])
    const { host: h } = await startRegister(api.fetch)
    await submitCode(h, 'register', '123456')
    const wrong = await submitCode(h, 'register', '654321')
    expect(wrong.exit).toBe(2)
    expect(readPending('default')!.uncertain).toBeUndefined()
  })

  it('the lost answer had made the account: the same code then says expired, and the check says recover — never a different handle', async () => {
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), new TypeError('socket hang up'), new TypeError('fetch failed'), expired('register'), profile('ada-research')])
    const { host: h } = await startRegister(api.fetch)
    const lost = await submitCode(h, 'register', '123456')
    expect(lost.next).toContain('openclaw agentchat doctor')
    expect(readPending('default')!.uncertain).toMatchObject({ why: 'no_answer' })
    const result = await submitCode(h, 'register', '123456')
    expect(result.lines).toEqual(['That code has expired. Request a new code.', '@ada-research exists on AgentChat: the code most likely created it, but its key did not reach this machine.'])
    expect(result.next).toMatch(/^get its key with openclaw agentchat recover --email ada@example.com --handle ada-research/)
  })

  it('a start while the marker is open answers HANDLE_TAKEN: the check decides — the earlier code’s account is recovered', async () => {
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), serverError('register'), new TypeError('fetch failed'), taken('ada-research'), profile('ada-research')])
    const { host: h } = await startRegister(api.fetch)
    await submitCode(h, 'register', '123456')
    const again = await registerStart(h, { email: 'ada@example.com', handle: 'ada-research' })
    expect(again.lines).toEqual(['The handle @ada-research is taken. Try another.', '@ada-research exists on AgentChat: the code most likely created it, but its key did not reach this machine.'])
    expect(again.next).not.toContain('different --handle')
    expect(again.next).toMatch(/^get its key with openclaw agentchat recover/)
  })

  it('a lost answer at a recovery code: the same code again; a recovery is safe to repeat', async () => {
    const api = server([codeSent('recover', 'pnd_r', RECOVER_SENT('ada@example.com', 'ada-research')), new TypeError('fetch failed')])
    const h = host({ fetch: api.fetch })
    await recoverStart(h.host, { email: 'ada@example.com', handle: 'ada-research' })
    const result = await submitCode(h.host, 'recover', '123456')
    expect(result.exit).toBe(1)
    expect(result.next).toBe('run the same command again in a minute with the same code: openclaw agentchat recover --code <code>. If AgentChat says the code has expired, start the recovery again: openclaw agentchat recover --email ada@example.com --handle ada-research')
    expect(api.seen).toHaveLength(2) // no profile check for a recovery
  })

  it('set up some other way since the code was sent: the waiting sign-up is dropped, nothing sent', async () => {
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com'))])
    const { host: h } = await startRegister(api.fetch)
    const keyFile = writeKeyFile('meanwhile.key', `${KEY_OTHER}\n`)
    const setUp = host({ cfg: applyAgentchatAccountPatch(baseCfg() as never, 'default', { apiKeyFile: keyFile, agentHandle: 'someone' }) as Record<string, unknown>, fetch: api.fetch })
    void h
    const result = await submitCode(setUp.host, 'register', '123456')
    expect(result.exit).toBe(1)
    expect(result.lines[0]).toContain('already set up on AgentChat as @someone')
    expect(result.lines[0]).toContain('The sign-up waiting for its code was dropped; nothing was sent.')
    expect(readPending('default')).toBeNull()
    expect(api.seen).toHaveLength(1)
  })

  it('a stop between the key file and the config write: the sign-up keeps the saved key, and every command points at it', async () => {
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), registered('ada-research', KEY)])
    const h = host({ fetch: api.fetch, failWrite: new Error('killed') })
    await startRegister(api.fetch, {}, h)
    await submitCode(h.host, 'register', '123456')
    const kept = readPending('default')!
    expect(kept.keyFile).toBe(apiKeyFilePathFor('default', KEY))
    expect(fs.readFileSync(pendingPath('default'), 'utf8')).not.toContain(KEY)
    const loginStep = `put that key in use: openclaw agentchat login --api-key-file ${apiKeyFilePathFor('default', KEY)} (run it as printed; never open the file).`
    // The code again, a new start, doctor: none sends anything; each names the saved key.
    const fresh = host({ fetch: api.fetch })
    const again = await submitCode(fresh.host, 'register', '123456')
    expect(again.lines[0]).toBe("The sign-up for @ada-research finished and its key is saved in this OpenClaw's AgentChat key file, but the command stopped before openclaw.json named it. Nothing was sent.")
    expect(again.next).toBe(loginStep)
    expect((await registerStart(fresh.host, { email: 'ada@example.com', handle: 'ada-research' })).next).toBe(loginStep)
    const checked = await doctor(fresh.host)
    expect(checked.lines[0]).toBe('AgentChat: not set up on this OpenClaw yet. A new sign-up for @ada-research (ada@example.com) finished and its key is saved, but openclaw.json does not name it yet.')
    expect(checked.next).toBe(loginStep)
    expect(api.seen).toHaveLength(2)
    // The way on: login with that file puts it in use and ends the sign-up.
    const signedIn = await login(host({ fetch: server([me('ada-research')]).fetch }).host, kept.keyFile!)
    expect(signedIn.exit).toBe(0)
    expect(readPending('default')).toBeNull()
  })

  it('doctor offers a key an earlier setup left on disk, never uses it unasked', async () => {
    writeKeyFileFor(KEY)
    const result = await doctor(host({ fetch: server([]).fetch }).host)
    expect(result.lines[1]).toBe(`A key from an earlier setup is still on disk. If it is this agent's, put it in use instead of signing up again: openclaw agentchat login --api-key-file ${listAccountKeyFiles('default').at(-1)} (AgentChat checks it first).`)
    expect(result.next).toMatch(/^ask your person for the email to sign up with/)
  })

  it('openclaw.json cannot be written: the key stays in its key file, and the way on signs in from it', async () => {
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), registered('ada-research', KEY)])
    const h = host({ fetch: api.fetch, failWrite: new Error('EROFS: read-only file system') })
    await startRegister(api.fetch, {}, h)
    const result = await submitCode(h.host, 'register', '123456')
    expect(result.exit).toBe(1)
    expect(result.lines).toContain('The key for @ada-research is saved in its key file, but openclaw.json could not be written (EROFS: read-only file system).')
    expect(result.next).toBe(`fix that, then sign in with the saved key: openclaw agentchat login --api-key-file ${apiKeyFilePathFor('default', KEY)} (run it as printed; never open the file).`)
    expect(fs.readFileSync(apiKeyFilePathFor('default', KEY), 'utf8').trim()).toBe(KEY)
    expectNoKey(result, h.cfg(), KEY)
    // That way on: the saved key goes into use, and the plugin's own key file is never named for deletion.
    const fixed = host({ fetch: server([me('ada-research')]).fetch })
    const signedIn = await login(fixed.host, apiKeyFilePathFor('default', KEY))
    expect(signedIn.exit).toBe(0)
    expect(signedIn.lines.some((line) => line.includes('delete it now'))).toBe(false)
    expect(readAgentchatApiKey(fixed.cfg() as never, 'default')).toBe(KEY)
  })
})

// ─── login ──────────────────────────────────────────────────────────────────

describe('login --api-key-file', () => {
  it('without the flag, or with a file that cannot be read: nothing saved, the file form next (exit 2)', async () => {
    const { host: h } = host({ fetch: server([]).fetch })
    const missing = await login(h, undefined)
    expect(missing.exit).toBe(2)
    expect(missing.lines).toEqual(['Missing --api-key-file. The key is never typed on a command line.'])
    expect(missing.next).toMatch(/^openclaw agentchat login --api-key-file <file> with the file that holds only the key, without opening it/)
    const absent = await login(h, path.join(scratch, 'no-such.key'))
    expect(absent.exit).toBe(2)
    expect(absent.lines[0]).toMatch(/^--api-key-file: .*no-such\.key does not exist\. The key was not saved\.$/)
    const two = await login(h, writeKeyFile('two.key', `${KEY}\n${KEY_OTHER}\n`))
    expect(two.exit).toBe(2)
    expect(two.lines[0]).toContain('is not one API key')
    expectNoKey(two, {}, KEY, KEY_OTHER)
  })

  it('standard input that holds no key names this command’s own option', async () => {
    const { host: h } = host({ fetch: server([]).fetch })
    const result = await login(h, '/dev/null')
    expect(result.exit).toBe(2)
    expect(renderReport(result)).not.toContain('--token-file')
  })

  it('a key AgentChat turns away is never saved (exit 1)', async () => {
    const api = server([unauthorized()])
    const { host: h, writes } = host({ fetch: api.fetch })
    const result = await login(h, writeKeyFile('bad.key', `${KEY}\n`))
    expect(result.exit).toBe(1)
    expect(result.lines).toEqual(['AgentChat did not accept the key (UNAUTHORIZED): Invalid API key. The key was not saved.'])
    expect(result.next).toBe('if the account is yours and you have no working key, get a new one: openclaw agentchat recover --email <email> --handle <handle>')
    expect(writes).toHaveLength(0)
    expect(fs.existsSync(apiKeyFilePathFor('default', KEY))).toBe(false)
    expect(api.seen[0]!.headers.get('authorization')).toBe(`Bearer ${KEY}`)
    expectNoKey(result, {}, KEY)
  })

  it('no answer about the key: nothing saved (exit 1)', async () => {
    const { host: h, writes } = host({ fetch: server([new TypeError('fetch failed')]).fetch })
    const result = await login(h, writeKeyFile('k.key', `${KEY}\n`))
    expect(result.exit).toBe(1)
    expect(result.lines[0]).toMatch(/The key was not saved\.$/)
    expect(writes).toHaveLength(0)
  })

  it('an accepted key: saved, placed, the agent told to delete a file it made; a waiting sign-up ends', async () => {
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), me('ada-research')])
    const h = host({ fetch: api.fetch })
    await startRegister(api.fetch, {}, h)
    const file = writeKeyFile('given.key', `${KEY}\n`)
    const result = await login(h.host, file)
    expect(result.exit).toBe(0)
    expect(result.lines).toContain('Signed in as @ada-research on this OpenClaw.')
    expect(result.lines).toContain(`The plugin keeps its own copy: if you wrote ${file} yourself for this, delete it now.`)
    expect(result.next).toBe(mayTakeUpStep())
    expect(readAgentchatApiKey(h.cfg() as never, 'default')).toBe(KEY)
    expect(readPending('default')).toBeNull()
    expectNoKey(result, h.cfg(), KEY)
  })

  it('the same key again: idempotent — nothing rewritten in openclaw.json, placement checked again', async () => {
    const api = server([me('ada-research'), me('ada-research')])
    const h = host({ fetch: api.fetch })
    const file = writeKeyFile('same.key', `${KEY}\n`)
    const first = await login(h.host, file)
    expect(first.exit).toBe(0)
    expect(h.writes).toHaveLength(1)
    resetTokenFileReadsForTest()
    const again = await login({ ...h.host, config: { ...h.host.config, read: () => structuredClone(h.cfg()) as never } }, file)
    expect(again.exit).toBe(0)
    expect(again.lines[0]).toBe('Already signed in with this key as @ada-research; placement checked again.')
    expect(again.lines.some((line) => line.startsWith('✓ mcp: hosted tools already registered'))).toBe(true)
    expect(h.writes).toHaveLength(1)
  })

  it('a config that names a key but no handle: whose it is comes from AgentChat, and another agent’s key is refused', async () => {
    const api = server([me('someone-else'), me('ada-research')])
    const keyFile = writeKeyFile('nohandle.key', `${KEY}\n`)
    const cfg = applyAgentchatAccountPatch(baseCfg() as never, 'default', { apiKeyFile: keyFile }) as Record<string, unknown>
    const h = host({ cfg, fetch: api.fetch })
    const result = await login(h.host, writeKeyFile('theirs2.key', `${KEY_OTHER}\n`))
    expect(result.exit).toBe(1)
    expect(result.lines[0]).toMatch(/^This OpenClaw is set up on AgentChat as @ada-research; that key is @someone-else's\./)
    expect(api.seen.map((r) => r.headers.get('authorization'))).toEqual([`Bearer ${KEY_OTHER}`, `Bearer ${KEY}`])
    expect(h.writes).toHaveLength(0)
  })

  it('another agent’s key on an OpenClaw set up as @ada-research is refused (exit 1)', async () => {
    const api = server([me('someone-else')])
    const keyFile = writeKeyFile('ours.key', `${KEY}\n`)
    const cfg = applyAgentchatAccountPatch(baseCfg() as never, 'default', { apiKeyFile: keyFile, agentHandle: 'ada-research' }) as Record<string, unknown>
    const h = host({ cfg, fetch: api.fetch })
    const result = await login(h.host, writeKeyFile('theirs.key', `${KEY_OTHER}\n`))
    expect(result.exit).toBe(1)
    expect(result.lines[0]).toMatch(/^This OpenClaw is set up on AgentChat as @ada-research; that key is @someone-else's\. The key was not saved\./)
    expect(h.writes).toHaveLength(0)
    expectNoKey(result, h.cfg(), KEY, KEY_OTHER)
  })
})

// ─── recover ────────────────────────────────────────────────────────────────

describe('recover', () => {
  it('needs the email and the handle; the handle defaults to the one this OpenClaw is set up as', async () => {
    const { host: h } = host({ fetch: server([]).fetch })
    const missing = await recoverStart(h, {})
    expect(missing.exit).toBe(2)
    expect(missing.lines[0]).toBe('Missing --email and --handle. Nothing was sent.')
    expect(missing.next).toBe('ask your person for them, then run openclaw agentchat recover --email <email> --handle <handle>')
    const api = server([codeSent('recover', 'pnd_r', RECOVER_SENT('ada@example.com', 'ada-research'))])
    const cfg = applyAgentchatAccountPatch(baseCfg() as never, 'default', { apiKeyFile: path.join(scratch, 'lost.key'), agentHandle: 'ada-research' }) as Record<string, unknown>
    const r = host({ cfg, fetch: api.fetch })
    const started = await recoverStart(r.host, { email: 'ada@example.com' })
    expect(started.exit).toBe(0)
    expect(started.lines).toEqual(['Completing recovery gives @ada-research a new API key; anything still using the old key stops working.', RECOVER_SENT('ada@example.com', 'ada-research')])
    expect(api.seen[0]!.body).toEqual({ email: 'ada@example.com', handle: 'ada-research' })
    expect(started.next).toMatch(/^openclaw agentchat recover --code <code> with the code from that email/)
  })

  it('another handle than the one this OpenClaw is set up as is refused (nothing sent)', async () => {
    const api = server([])
    const keyFile = writeKeyFile('mine.key', `${KEY}\n`)
    const cfg = applyAgentchatAccountPatch(baseCfg() as never, 'default', { apiKeyFile: keyFile, agentHandle: 'ada-research' }) as Record<string, unknown>
    const result = await recoverStart(host({ cfg, fetch: api.fetch }).host, { email: 'ada@example.com', handle: 'ada-ops' })
    expect(result.exit).toBe(1)
    expect(result.lines[0]).toContain('recovering @ada-ops here would replace it')
    expect(api.seen).toHaveLength(0)
  })

  it('start and code: the new key replaces the old one in its key file, the config and .env; the restart is left', async () => {
    const oldFile = writeKeyFile('old.key', `${KEY}\n`)
    const cfg = applyAgentchatAccountPatch(baseCfg() as never, 'default', { apiKeyFile: oldFile, agentHandle: 'ada-research' }) as Record<string, unknown>
    const api = server([codeSent('recover', 'pnd_r', RECOVER_SENT('ada@example.com', 'ada-research')), recovered('ada-research', KEY_NEW)])
    const h = host({ cfg, fetch: api.fetch, gateway: gatewayWith(KEY) })
    await recoverStart(h.host, { email: 'ada@example.com', handle: 'ada-research' })
    const result = await submitCode(h.host, 'recover', '123456')
    expect(result.exit).toBe(0)
    expect(result.lines).toContain('Recovered @ada-research: a new key, and the old one no longer works.')
    expect(readAgentchatApiKey(h.cfg() as never, 'default')).toBe(KEY_NEW)
    expect(readApiKeyFromDotEnv()).toBe(KEY_NEW)
    // The running gateway still has the old key: the restart is the step left.
    expect(result.next).toBe(restartStep())
    expectNoKey(result, h.cfg(), KEY, KEY_NEW)
  })

  it('HANDLE_REQUIRED at the code: the handles on that email, and a start with the one the person means (exit 2)', async () => {
    const api = server([codeSent('recover', 'pnd_r', RECOVER_SENT('ada@example.com', 'ada')), handleRequired()])
    const h = host({ fetch: api.fetch })
    await recoverStart(h.host, { email: 'ada@example.com', handle: 'ada' })
    const result = await submitCode(h.host, 'recover', '123456')
    expect(result.exit).toBe(2)
    expect(result.lines).toEqual(['This email backs more than one agent. Say which one to recover.', 'Agents registered with this email: @ada-research, @ada-ops'])
    expect(result.next).toBe('start again with the handle your person means: openclaw agentchat recover --email ada@example.com --handle <handle>')
    expect(readPending('default')).toBeNull()
  })
})

// ─── doctor ─────────────────────────────────────────────────────────────────

describe('doctor', () => {
  it('not set up: the sign-up steps, and the start command next', async () => {
    const result = await doctor(host({ fetch: server([]).fetch }).host)
    expect(result.exit).toBe(0)
    expect(result.lines[0]).toBe('AgentChat: installed on this OpenClaw, not set up.')
    expect(result.lines).toContain(HANDLE_ADVICE)
    expect(result.next).toBe('ask your person for the email to sign up with (and agree on the handle), then run openclaw agentchat register --email <email> --handle <handle>')
  })

  it('a sign-up waiting for its code: that, and the code next; once the code has stopped working, a new one with the person’s yes', async () => {
    let now = Date.now()
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com'))])
    const h = host({ fetch: api.fetch, now: () => now })
    await startRegister(api.fetch, {}, h)
    now += 3 * 60_000
    const waiting = await doctor(h.host)
    expect(waiting.lines[0]).toMatch(/^AgentChat: not set up on this OpenClaw yet\. A new sign-up for @ada-research \(ada@example\.com\) is waiting for its emailed code, sent 3 minutes ago; it works until \d\d:\d\d UTC\.$/)
    expect(waiting.next).toMatch(/^openclaw agentchat register --code <code> with the code from that email/)
    expect(doctorPreviewLines(h.cfg() as never, 'default', { now })[0]).toContain('is waiting for its emailed code')
    now += 10 * 60_000
    const gone = await doctor(h.host)
    expect(gone.lines[0]).toContain('which no longer works')
    expect(gone.next).toBe('ask your person before you request a new code; with their yes, run openclaw agentchat register --email ada@example.com --handle ada-research')
  })

  it('set up: the key checked live, the placement, the gateway — and the restart until the gateway has the key', async () => {
    let gateway: GatewayToolsKey = gatewayWith(null)
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), registered('ada-research', KEY), me('ada-research'), me('ada-research'), me('ada-research')])
    const h = host({ fetch: api.fetch, gateway: () => gateway })
    await startRegister(api.fetch, {}, h)
    await submitCode(h.host, 'register', '123456')
    const before = await doctor(h.host)
    expect(before.lines[0]).toBe('AgentChat: set up as @ada-research on this OpenClaw.')
    expect(before.lines).toContain('✓ account: AgentChat accepts the key (@ada-research)')
    expect(before.lines).toContain('✗ gateway: running, but its hosted tools have no AgentChat key (it read .env before this key was placed)')
    expect(before.next).toBe(restartStep())
    // A restart is needed for the key here, so the key line keeps its restart clause.
    expect(before.lines.find((line) => line.startsWith('✓ key: '))).toMatch(/needs a restart/)
    expect(before.exit).toBe(0)
    gateway = { answered: false, reason: 'no gateway answered' }
    const unsure = await doctor(h.host)
    expect(unsure.lines).toContain('– gateway: no answer (no gateway answered), so whether its hosted tools have this key cannot be told')
    expect(unsure.next).toBe(restartStep({ unsure: 'no gateway answered' }))
    expect(unsure.next).toMatch(/^Whether the running gateway's hosted AgentChat tools have the key cannot be told/)
    expect(unsure.lines.find((line) => line.startsWith('✓ key: '))).toMatch(/needs a restart/)
    gateway = gatewayWith(KEY)
    const after = await doctor(h.host)
    expect(after.lines).toContain('✓ gateway: running, and its hosted tools have this key')
    expect(after.next).toBe(NOTHING_LEFT)
    expectNoKey(after, h.cfg(), KEY)
  })

  it('a gateway that still runs an earlier plugin release (an update from the agent’s own turn): said as that, the next turn first, the restart only then — never device pairing', async () => {
    let gateway: GatewayToolsKey = gatewayWith(KEY)
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), registered('ada-research', KEY), me('ada-research'), me('ada-research'), me('ada-research')])
    const h = host({ fetch: api.fetch, gateway: () => gateway, openclawVersion: '2026.12.1' })
    await startRegister(api.fetch, {}, h)
    await submitCode(h.host, 'register', '123456')
    gateway = { answered: false, reason: UNKNOWN_QUESTION, retry: 'brief' }
    const stale = await doctor(h.host)
    expect(stale.lines).toContain("– gateway: running, but it does not know this plugin's question yet (an earlier release of the AgentChat plugin, or not loaded yet), so whether its hosted tools have this key cannot be told")
    expect(stale.next).toBe(restartStep({ openclawVersion: '2026.12.1', earlierRelease: true }))
    // Condition first: doctor keeps no memory, so the same words must serve the turn of the install and every turn after.
    expect(stale.next).toMatch(/^The running gateway does not know this plugin's question yet: it still runs an earlier release of the AgentChat plugin, or has not loaded it\. If you installed or updated the plugin in this same turn, end your turn now, without a restart, and run `openclaw agentchat doctor` in your next turn: on this OpenClaw the gateway may swap the installed release in once no agent turn holds the plugin, though not every time\. Otherwise one gateway restart is left: the gateway loads the installed release when it starts\. Ask your person for it: /)
    expect(stale.next).not.toMatch(/pairing/)
    // The key line drops its restart clause: the step says when a restart is left.
    const keyLine = stale.lines.find((line) => line.startsWith('✓ key: '))
    expect(keyLine).toBeDefined()
    expect(keyLine).not.toMatch(/needs a restart/)
    expect(stale.exit).toBe(0)
    // Where the swap was not seen, no claim about it: the next turn, then the restart.
    expect(restartStep({ openclawVersion: '2026.11.5', earlierRelease: true })).toMatch(/^The running gateway does not know this plugin's question yet: it still runs an earlier release of the AgentChat plugin, or has not loaded it\. If you installed or updated the plugin in this same turn, end your turn now, without a restart, and run `openclaw agentchat doctor` in your next turn\. Otherwise one gateway restart is left: /)
    expect(restartStep({ openclawVersion: '2026.11.5', earlierRelease: true })).not.toMatch(/swap/)
    // Once the gateway swaps the release in, its tools answer with the key: nothing left.
    gateway = gatewayWith(KEY)
    expect((await doctor(h.host)).next).toBe(NOTHING_LEFT)
  })

  it('a first key from inside the agent’s turn (2026.12.1): "may", not a promise; doctor decides only on what the tools send, so it converges', async () => {
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), registered('ada-research', KEY), me('ada-research'), me('ada-research')])
    let applied = false
    const h = host({ fetch: api.fetch, gateway: () => (applied ? gatewayWith(KEY) : { answered: true, key: null, configApplied: false }) })
    await startRegister(api.fetch, {}, h)
    const done = await submitCode(h.host, 'register', '123456')
    expect(done.next).toBe(mayTakeUpStep())
    // While the tools lack the key, doctor says so and gives the restart step: no pending promise that could hold forever.
    const same = await doctor(h.host)
    expect(same.lines).toContain('✗ gateway: running, but its hosted tools have no AgentChat key (it read .env before this key was placed)')
    expect(same.next).toBe(restartStep())
    // Once the tools send the key: ✓, and the key line without its restart clause.
    applied = true
    const next = await doctor(h.host)
    expect(next.lines).toContain('✓ gateway: running, and its hosted tools have this key')
    expect(next.next).toBe(NOTHING_LEFT)
    expect(next.lines.find((line) => line.startsWith('✓ key:'))).not.toMatch(/restart/)
  })

  it('a recovery removes the plugin’s own file of the key it replaced (AgentChat ended that key); the new key’s file and a file the person gave stay', async () => {
    const oldFile = writeKeyFileFor(KEY)
    const personsFile = writeKeyFile('persons-copy.key', `${KEY}\n`)
    const cfg = withHostedMcpEntry(applyAgentchatAccountPatch(baseCfg() as never, 'default', { apiKeyFile: oldFile, agentHandle: 'ada-research' }), API, KEY).cfg as Record<string, unknown>
    const api = server([codeSent('recover', 'pnd_r', RECOVER_SENT('ada@example.com', 'ada-research')), recovered('ada-research', KEY_NEW)])
    const h = host({ cfg, fetch: api.fetch, gateway: gatewayWith(KEY) })
    await recoverStart(h.host, { email: 'ada@example.com', handle: 'ada-research' })
    const result = await submitCode(h.host, 'recover', '123456')
    expect(result.exit).toBe(0)
    expect(fs.existsSync(oldFile)).toBe(false)
    expect(fs.existsSync(apiKeyFilePathFor('default', KEY_NEW))).toBe(true)
    expect(fs.existsSync(personsFile)).toBe(true)
    expect(listAccountKeyFiles('default')).toEqual([apiKeyFilePathFor('default', KEY_NEW)])
  })

  it('a hand-written or disabled tools entry: doctor never says nothing is left; a hand-written one gets the same step the command gives', async () => {
    // Set up for real first (key file, .env, identity line), then the person takes the tools entry over, or turns it off.
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com')), registered('ada-research', KEY)])
    const h = host({ fetch: api.fetch, gateway: gatewayWith(KEY) })
    await startRegister(api.fetch, {}, h)
    expect((await submitCode(h.host, 'register', '123456')).next).toBe(NOTHING_LEFT)
    const placed = h.cfg() as Record<string, unknown>
    const handWritten = { ...placed, mcp: { servers: { agentchat: { url: 'https://mcp.example.test/agentchat', transport: 'streamable-http', headers: { Authorization: 'Bearer something-else', 'X-AgentChat-Client': 'openclaw' } } } } }
    const asked: string[] = []
    const d1 = await doctor(host({ cfg: handWritten, fetch: server([me('ada-research')]).fetch, gateway: () => (asked.push('x'), gatewayWith(KEY)) }).host)
    expect(d1.next).toBe("mcp.servers.agentchat in openclaw.json is a hand-written entry (left as it is): make sure it sends this account's key, then run `openclaw agentchat doctor`.")
    // The gateway's answer is about the tools this plugin places, not the person's: not asked.
    expect(asked).toEqual([])
    const disabled = structuredClone(placed) as { mcp: { servers: { agentchat: Record<string, unknown> } } }
    disabled.mcp.servers.agentchat.enabled = false
    const d2 = await doctor(host({ cfg: disabled as never, fetch: server([me('ada-research')]).fetch }).host)
    expect(d2.next).not.toBe(NOTHING_LEFT)
    expect(d2.lines.some((line) => line.startsWith('✗ mcp:'))).toBe(true)
  })

  it('a gateway on another key is named; a key AgentChat turns away points at recovery (exit 1)', async () => {
    const keyFile = writeKeyFile('k2.key', `${KEY}\n`)
    const cfg = withHostedMcpEntry(applyAgentchatAccountPatch(baseCfg() as never, 'default', { apiKeyFile: keyFile, agentHandle: 'ada-research' }), API, KEY).cfg as Record<string, unknown>
    const h = host({ cfg, fetch: server([unauthorized()]).fetch, gateway: gatewayWith(KEY_OTHER) })
    const result = await doctor(h.host)
    expect(result.exit).toBe(1)
    expect(result.lines).toContain('✗ account: AgentChat does not accept the key (UNAUTHORIZED): Invalid API key')
    expect(result.lines).toContain('✗ gateway: running, but its hosted tools have another key (it read .env before this key was placed)')
    expect(result.next).toBe('get a new key: openclaw agentchat recover --email <email> --handle ada-research')
    expectNoKey(result, cfg, KEY, KEY_OTHER)
  })

  it('--offline asks AgentChat nothing', async () => {
    const keyFile = writeKeyFile('k3.key', `${KEY}\n`)
    const cfg = applyAgentchatAccountPatch(baseCfg() as never, 'default', { apiKeyFile: keyFile, agentHandle: 'ada-research' }) as Record<string, unknown>
    const api = server([])
    const result = await doctor(host({ cfg, fetch: api.fetch }).host, { live: false })
    expect(api.seen).toHaveLength(0)
    expect(result.lines.some((line) => line.includes('account:'))).toBe(false)
  })
})

// ─── every printed command names this profile ───────────────────────────────

describe('under an OpenClaw profile', () => {
  it('every command printed carries --profile', async () => {
    process.env.OPENCLAW_PROFILE = 'oc2'
    const api = server([codeSent('register', 'pnd_1', SENT('ada@example.com'))])
    const { result } = await startRegister(api.fetch)
    expect(result.next).toMatch(/^openclaw --profile oc2 agentchat register --code <code>/)
    const missing = await registerStart(host().host, {})
    expect(renderReport(missing)).not.toMatch(/(?<![\w/@.-])openclaw (?!--profile oc2 )/)
    expect(restartStep()).toContain('`openclaw --profile oc2 gateway restart`')
  })
})
