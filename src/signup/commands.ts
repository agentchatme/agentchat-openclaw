/**
 * Agent-led setup: `openclaw agentchat register | login | recover | doctor`,
 * one step per command, nothing asked.
 *
 * The interactive wizard (`channel.wizard.ts`) waits at prompts nobody
 * answers in an agent's terminal. These commands do the same setup the way
 * an agent can: each one makes at most one sign-up call, saves what the
 * next command needs, and ends with ONE next step (`Report.next`).
 *
 * The rules are the server's (contract v1, "Sign-up flows"). Every sentence
 * about a code, a handle or an email is the server's `message`, shown as it
 * is; what comes next is the kit's `actionOf`, read by its step functions
 * (`integration.account.start` / `submitCode`). This module keeps no
 * attempt count, code format, limit or wait of its own. What is OpenClaw's,
 * and lives here: when a command runs one step, where the flow waits
 * between two commands (`./pending.ts`), the command to run next, and the
 * placement — the same as the wizard's finalize: the key in its owner-only
 * key file (never on a command line, never printed), the config naming that
 * file with the handle the server returned, the hosted tools entry, the
 * `.env` line they read, the served identity line and the manual.
 *
 * States of one account (`doctor` reads them; the commands move between them):
 *
 *   not set up ──register|recover --email --handle──▶ code sent (signup.json)
 *   code sent  ──… --code (done)──────────────────▶ key saved (signup.json keyFile) ──config written──▶ set up
 *   code sent  ──… --code (wrong code / a wait)───▶ code sent (flow updated)
 *   code sent  ──… --code (code gone, input to change, stop)──▶ not set up
 *   code sent  ──register --code (5xx, no answer)─▶ uncertain ──profile check──▶ recover | new start | code again
 *   any        ──login --api-key-file (accepted)──▶ set up
 *   set up     ──recover … (same handle)───────────▶ code sent ──▶ set up (new key)
 *
 * The server ends a pending code before it creates the account, so after a
 * 5xx or no answer at `register --code` the account may exist or not:
 * AgentChat's public profile (`GET /v1/agents/<handle>`, no key) settles
 * it, never "a different handle".
 *
 * Idempotent: a start repeated while its code still works sends nothing
 * (the manual: "never request a new code your human did not ask for");
 * `--new-code` asks for another. A key saved again writes nothing. A sign-up
 * never replaces the agent this OpenClaw is set up as. The commands that
 * change the sign-up state hold one lock per account (`./lock.ts`).
 */

import * as fs from 'node:fs'
import * as path from 'node:path'

import { ConnectionError, integration, type SignupFlow } from 'agentchatme'
import type { OpenClawConfig } from 'openclaw/plugin-sdk/channel-core'

import {
  AGENTCHAT_DEFAULT_ACCOUNT_ID,
  MIN_API_KEY_LENGTH,
  agentchatReenableHint,
  applyAgentchatAccountPatch,
  isAgentchatAccountEnabled,
  listConfiguredAccountIds,
  readAgentchatConfigField,
} from '../channel-account.js'
import { readAgentchatApiKey, resolveAgentchatApiKey } from '../channel-key.js'
import { openclawCommand } from '../cli-command.js'
import { accountKeysDir, apiKeyFilePathFor, listAccountKeyFiles, readTokenFile } from '../credentials/key-file.js'
import { readApiKeyVariable } from '../credentials/read-env.js'
import { createSdkClient } from '../binding/sdk-client.js'
import { keyDigest, type GatewayToolsKey } from '../binding/tools-key.js'
import { placeManual } from '../integration/manual.js'
import { DEFAULT_API_BASE, clientIdentityHeaders, describeMcpEntry, entryKeyAmong, withHostedMcpEntry, type McpEntryOutcome } from '../integration/mcp.js'
import {
  applyIntegrationConfig,
  checkPlacement,
  describeMcpOutcome,
  formatPlacement,
  placeIntegration,
  readApiKeyFromDotEnv,
  withoutRestartClause,
  resolvePlacementAgentId,
  storeAccountKey,
  type PlacementStep,
} from '../integration/placement.js'
import { cachedIdentityLine, identityLineOf, identityTemplateOf, loadServedTexts } from '../integration/texts.js'
import { expandUserPath, resolveOpenClawStateDir } from '../openclaw-layout.js'
import { accountCallOptions, checkApiKey } from '../setup-client.js'
import {
  codeExpiresAt,
  codeMayWork,
  dropPending,
  readPending,
  resendLeftS,
  sameStart,
  savePending,
  waits,
  type PendingSignup,
} from './pending.js'
import {
  DOCTOR_COMMAND,
  HANDLE_ADVICE,
  HANDLE_RETRY,
  KEY_KEPT,
  LOGIN_COMMAND,
  NOTHING_LEFT,
  RUN_AS_PRINTED,
  accountMadeLine,
  accountMadeStep,
  ago,
  cannotTellLine,
  cannotTellStep,
  clockUtc,
  finishCommand,
  finishStep,
  noAccountLine,
  noPendingLine,
  otherKindLine,
  mayTakeUpStep,
  restartStep,
  seconds,
  shellValue,
  signUpSteps,
  signupNoun,
  startCommand,
  type SignupKind,
} from './steps.js'

type StepResult = integration.AccountStepResult

/** 0: done what was asked (a code sent, a key saved, a diagnosis). 2: an input to change (a flag, the code, the handle). 1: anything else. */
export type ExitCode = 0 | 1 | 2

/** What a command says: what happened, then the one thing to do next. Never a key. */
export interface Report {
  readonly exit: ExitCode
  readonly lines: readonly string[]
  readonly next: string
}

/** How the commands reach OpenClaw's config. */
export interface ConfigStore {
  /** The config as OpenClaw loaded it for this command (its runtime shape: `${VAR}` and `$include` resolved). */
  read(): OpenClawConfig
  /**
   * One transactional write of `openclaw.json`: `mutate` edits the draft (the
   * file's own shape) in place, or throws to write nothing. Resolves with
   * 'gateway' when a running gateway that runs this config read it (and the
   * state-dir `.env` with it) right before the write, so it may take a first
   * key up with no restart; 'file' when no such gateway answered.
   */
  write(mutate: (draft: OpenClawConfig) => void): Promise<'gateway' | 'file'>
}

export const BUSY: unique symbol = Symbol('busy')

export interface SignupHost {
  readonly accountId: string
  readonly config: ConfigStore
  /** Run `fn` holding the account's sign-up lock; BUSY when another command holds it. */
  lock<T>(fn: () => Promise<T>): Promise<T | typeof BUSY>
  /**
   * The running gateway's answer: the digest of the key its hosted tools
   * have, or why there was none. `expected`: the digest the caller hopes for;
   * when the tools send it, whether a config is still pending is not asked.
   */
  gatewayToolsKey(expected?: string): Promise<GatewayToolsKey>
  /** The host OpenClaw's version, when it can be read (what the restart step may promise depends on it). */
  openclawVersion?(): Promise<string | undefined>
  /** `fetch` for every AgentChat call (tests); the global one otherwise. */
  readonly fetch?: typeof fetch
  readonly now?: () => number
  readonly sleep?: (ms: number) => Promise<void>
  /** OpenClaw's state dir (tests); resolved as OpenClaw does otherwise. */
  readonly stateDir?: string
}

export interface StartOptions {
  readonly email?: string | undefined
  readonly handle?: string | undefined
  readonly displayName?: string | undefined
  /** Send a new code even though the one already sent still works (the person asked for it). */
  readonly newCode?: boolean | undefined
}

function report(exit: ExitCode, lines: ReadonlyArray<string | null | undefined | false>, next: string): Report {
  return { exit, lines: lines.filter((line): line is string => typeof line === 'string' && line.length > 0), next }
}

/** What a command prints: its lines, then `Next: …`. */
export function renderReport(result: Report): string {
  return [...result.lines, `Next: ${result.next}`].join('\n')
}

function capitalize(text: string): string {
  return text.length > 0 ? `${text[0]!.toUpperCase()}${text.slice(1)}` : text
}

/** A sentence ends with a stop: a server message that has none gets one before the next sentence. */
function sentence(text: string): string {
  return /[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** A handle as people type it: without the `@` the output shows, in lower case. The server judges the rest. */
export function normalizeHandle(value: string | undefined): string | undefined {
  const bare = (value ?? '').trim().replace(/^@/, '').toLowerCase()
  return bare.length > 0 ? bare : undefined
}

function normalizeEmail(value: string | undefined): string | undefined {
  const trimmed = (value ?? '').trim()
  return trimmed.length > 0 ? trimmed : undefined
}

// ─── the account as it stands ────────────────────────────────────────────

type Account =
  | { readonly state: 'none'; readonly handle?: string | undefined }
  | { readonly state: 'key'; readonly apiKey: string; readonly handle?: string | undefined }
  /** The config names a key that cannot be used (a key file gone, unreadable, two keys); it still names this OpenClaw's agent. */
  | { readonly state: 'unusable'; readonly reason: string; readonly handle?: string | undefined }

function accountOf(cfg: OpenClawConfig, accountId: string): Account {
  const handle = readAgentchatConfigField(cfg, accountId, 'agentHandle')?.replace(/^@/, '')
  const key = resolveAgentchatApiKey(cfg, accountId)
  if (key.ok) return { state: 'key', apiKey: key.apiKey, handle }
  return key.missing ? { state: 'none', handle } : { state: 'unusable', reason: key.reason, handle }
}

function apiBaseOf(cfg: OpenClawConfig, accountId: string): string {
  return (readAgentchatConfigField(cfg, accountId, 'apiBase') ?? DEFAULT_API_BASE).replace(/\/+$/, '')
}

/**
 * Whose agent this OpenClaw is set up as: the configured handle, else (a
 * config written before the handle was learnt) the one AgentChat says the
 * configured key belongs to. Undefined when neither is known.
 */
async function configuredHandle(host: SignupHost, account: Account, apiBase: string): Promise<string | undefined> {
  if (account.handle || account.state !== 'key') return account.handle
  try {
    const check = await checkApiKey(account.apiKey, { apiBase, ...(host.fetch ? { fetch: host.fetch } : {}) })
    return check.ok ? check.handle : undefined
  } catch {
    return undefined
  }
}

/** Other AgentChat accounts in this config: this release runs one per gateway. */
function otherAccounts(cfg: OpenClawConfig, accountId: string): string[] {
  return listConfiguredAccountIds(cfg).filter((id) => id !== accountId)
}

const REMOVE_FIRST = `It runs one AgentChat account: for another agent, your person removes this one first (\`${openclawCommand('channels remove --channel agentchat --delete')}\`).`

function setUpAlready(handle: string | undefined): string {
  return `This OpenClaw is already set up on AgentChat${handle ? ` as @${handle}` : ''}. ${REMOVE_FIRST}`
}

function oneAccountOnly(others: readonly string[]): Report {
  return report(
    1,
    [`AgentChat account${others.length === 1 ? '' : 's'} ${others.join(', ')} ${others.length === 1 ? 'is' : 'are'} already configured here, and this release runs one AgentChat account per gateway. Nothing was sent.`],
    `ask your person which account to keep; \`${DOCTOR_COMMAND()}\` shows this one.`,
  )
}

function busyReport(): Report {
  return report(1, ['Another `openclaw agentchat` sign-up command is running for this account. Nothing was sent.'], `let it end, then run \`${DOCTOR_COMMAND()}\`.`)
}

function lockOrBusy(host: SignupHost, fn: () => Promise<Report>): Promise<Report> {
  return host.lock(fn).then((result) => (result === BUSY ? busyReport() : result))
}

function nowOf(host: SignupHost): number {
  return host.now?.() ?? Date.now()
}

function stateDirOf(host: SignupHost): string {
  return host.stateDir ?? resolveOpenClawStateDir()
}

/** The server's sentence, or its code when it sent none. */
function said(result: StepResult): string {
  return result.message.length > 0 ? result.message : `AgentChat answered ${result.code ?? `HTTP ${result.httpStatus}`}.`
}

function handlesLine(result: StepResult): string | null {
  const handles = (result.handles ?? []).filter((handle) => handle.length > 0)
  return handles.length > 0 ? `Agents registered with this email: ${handles.map((handle) => `@${handle}`).join(', ')}` : null
}

function agentchatLoginCommand(keyFile: string): string {
  return openclawCommand(`agentchat login --api-key-file ${shellValue(keyFile.trim())}`)
}

// ─── a key saved before openclaw.json was written ───────────────────────

/** A sign-up whose key is saved and not in use yet (the command stopped between the two): sign in with that file. */
function keySavedReport(pending: PendingSignup, keyFile: string): Report {
  return report(
    1,
    [
      `The ${pending.kind === 'recover' ? 'recovery' : 'sign-up'} for @${pending.handle} finished and its key is saved in this OpenClaw's AgentChat key file, ` +
        'but the command stopped before openclaw.json named it. Nothing was sent.',
    ],
    `put that key in use: ${agentchatLoginCommand(keyFile)} (run it as printed; never open the file).`,
  )
}

// ─── did a lost or failed code make the account? ─────────────────────────

/** AgentChat's public profile (`GET /v1/agents/<handle>`, no key): true when the account exists, false when not, null when there was no answer. */
export async function accountExists(host: SignupHost, apiBase: string, handle: string): Promise<{ exists: true } | { exists: false } | { exists: null; why: string }> {
  const send = host.fetch ?? ((input: Parameters<typeof fetch>[0], init?: RequestInit) => globalThis.fetch(input, init))
  try {
    const response = await send(`${apiBase.replace(/\/+$/, '')}/v1/agents/${encodeURIComponent(handle)}`, {
      method: 'GET',
      headers: { Accept: 'application/json', ...clientIdentityHeaders() },
      signal: AbortSignal.timeout(10_000),
    })
    if (response.status === 200) return { exists: true }
    if (response.status === 404) return { exists: false }
    return { exists: null, why: `HTTP ${response.status}` }
  } catch (err) {
    return { exists: null, why: errorText(err) }
  }
}

/**
 * After a 5xx or no answer at `register --code` (or a code that then turned
 * out gone): ask whether the account was made, and say the one step that
 * follows from the answer. The marker stays in signup.json only while the
 * answer is open, so doctor can ask again.
 */
async function settleUncertain(host: SignupHost, pending: PendingSignup, lines: ReadonlyArray<string | null>): Promise<Report> {
  const stateDir = stateDirOf(host)
  const check = await accountExists(host, pending.apiBase, pending.handle)
  if (check.exists === true) {
    dropPending(host.accountId, stateDir)
    return report(1, [...lines, accountMadeLine(pending.handle)], accountMadeStep(pending))
  }
  if (check.exists === false) {
    // A lost answer to a code that may still work: the same code first (no new email); otherwise a new start, asked first.
    // The mark stays until AgentChat answers about that code: its verify may still be committing, so a later
    // "expired" or "handle taken" is checked against the profile again, never read as "pick another handle".
    if (pending.uncertain?.why === 'no_answer' && waits('register', pending.flow) && codeMayWork(pending, nowOf(host))) {
      await savePending(host.accountId, pending, stateDir).catch(() => undefined)
      return report(
        1,
        [...lines, `${noAccountLine(pending.handle)} The code may still work.`],
        `run the same command again with the same code: ${finishCommand('register')}. If AgentChat says it has expired, ask your person before you request a new code: ${startCommand('register', pending)}`,
      )
    }
    dropPending(host.accountId, stateDir)
    return report(1, [...lines, noAccountLine(pending.handle)], `ask your person before you request a new code; with their yes, run ${startCommand('register', pending)}`)
  }
  await savePending(host.accountId, { ...pending, uncertain: pending.uncertain ?? { since: nowOf(host), why: 'no_answer' } }, stateDir).catch(() => undefined)
  return report(1, [...lines, cannotTellLine(pending.handle, check.why)], cannotTellStep())
}

// ─── register / recover: the start call ──────────────────────────────────

/** `register --email E --handle H [--display-name N] [--new-code]`. */
export async function registerStart(host: SignupHost, options: StartOptions): Promise<Report> {
  const email = normalizeEmail(options.email)
  const handle = normalizeHandle(options.handle)
  const displayName = options.displayName?.trim() ? options.displayName.trim() : undefined
  const missing = [...(email ? [] : ['--email']), ...(handle ? [] : ['--handle'])]
  if (missing.length > 0) {
    return report(
      2,
      [`Missing ${missing.join(' and ')}. Nothing was sent.`, ...(handle ? [] : [HANDLE_ADVICE]), ...signUpSteps().filter((line) => line !== HANDLE_ADVICE)],
      `ask your person for ${email ? 'the handle' : handle ? 'the email to sign up with' : 'the email to sign up with and the handle'}, then run ${startCommand('register', { email, handle, displayName })}`,
    )
  }
  const cfg = host.config.read()
  const account = accountOf(cfg, host.accountId)
  if (account.state === 'key') return report(1, [`${setUpAlready(account.handle)} Nothing was sent.`], `run \`${DOCTOR_COMMAND()}\` to see what is left.`)
  if (account.state === 'unusable') {
    return report(
      1,
      [`This OpenClaw is set up on AgentChat${account.handle ? ` as @${account.handle}` : ''}, but its key cannot be used: ${account.reason}. Nothing was sent.`],
      `get a new key for that agent instead of signing up again: ${startCommand('recover', { handle: account.handle })}`,
    )
  }
  const others = otherAccounts(cfg, host.accountId)
  if (others.length > 0) return oneAccountOnly(others)
  return lockOrBusy(host, () =>
    startStep(host, 'register', { email: email!, handle: handle!, ...(displayName !== undefined ? { displayName } : {}) }, apiBaseOf(cfg, host.accountId), options.newCode === true, []),
  )
}

/** `recover --email E [--handle H] [--new-code]`; the handle defaults to the one this OpenClaw is set up as. */
export async function recoverStart(host: SignupHost, options: StartOptions): Promise<Report> {
  const cfg = host.config.read()
  const account = accountOf(cfg, host.accountId)
  const email = normalizeEmail(options.email)
  const handle = normalizeHandle(options.handle) ?? account.handle
  const missing = [...(email ? [] : ['--email']), ...(handle ? [] : ['--handle'])]
  if (missing.length > 0) {
    return report(
      2,
      [
        `Missing ${missing.join(' and ')}. Nothing was sent.`,
        'Recovery needs the email the agent registered with and its @handle (one email can back several agents). It gives the agent a new key; the old one stops working.',
      ],
      `ask your person for ${missing.length === 2 ? 'them' : missing[0] === '--email' ? 'the email the agent registered with' : 'the handle'}, then run ${startCommand('recover', { email, handle })}`,
    )
  }
  const current = await configuredHandle(host, account, apiBaseOf(cfg, host.accountId))
  if (account.state !== 'none' && current && current !== handle) {
    return report(1, [`This OpenClaw is set up on AgentChat as @${current}; recovering @${handle} here would replace it. Nothing was sent. ${REMOVE_FIRST}`], `ask your person which agent this OpenClaw should be; \`${DOCTOR_COMMAND()}\` shows this one.`)
  }
  if (account.state === 'none') {
    const others = otherAccounts(cfg, host.accountId)
    if (others.length > 0) return oneAccountOnly(others)
  }
  return lockOrBusy(host, () =>
    startStep(host, 'recover', { email: email!, handle: handle! }, apiBaseOf(cfg, host.accountId), options.newCode === true, [
      `Completing recovery gives @${handle} a new API key; anything still using the old key stops working.`,
    ]),
  )
}

async function startStep(
  host: SignupHost,
  kind: SignupKind,
  input: { email: string; handle: string; displayName?: string },
  apiBase: string,
  newCode: boolean,
  before: string[],
): Promise<Report> {
  const stateDir = stateDirOf(host)
  const now = nowOf(host)
  const found = readPending(host.accountId, stateDir)
  if (found?.keyFile !== undefined) {
    // A key issued before is saved and waits to be put in use: that comes first, whatever is started now —
    // unless the config already names a key (the stop came after the write): then nothing waits.
    if (accountOf(host.config.read(), host.accountId).state !== 'key') return keySavedReport(found, found.keyFile)
    dropPending(host.accountId, stateDir)
  }
  const held = found?.keyFile !== undefined ? null : found
  const same = held !== null && sameStart(held, kind, input, apiBase)
  const heldUncertain = same && held.uncertain !== undefined
  const heldWorks = same && !heldUncertain && waits(kind, held.flow) && codeMayWork(held, now)
  if (heldWorks && !newCode) {
    // The same start again while its code still works: nothing is sent (a new code would end the one the person may be reading).
    const until = codeExpiresAt(held)!
    const wait = resendLeftS(held, now)
    const asked =
      kind === 'recover'
        ? `A recovery code for @${held.handle} was asked for at ${held.email} ${ago(now - held.receivedAt)} (it reaches that email only if @${held.handle} is registered with it); it works until ${clockUtc(until)}. Nothing was sent.`
        : `The sign-up code for @${held.handle} was already sent to ${held.email} ${ago(now - held.receivedAt)}; it works until ${clockUtc(until)}. Nothing was sent.`
    return report(
      0,
      [...before, asked],
      `${finishStep(kind)} If that email never came, ask your person before you request another: ${startCommand(kind, input, ' --new-code')} sends a new code${wait > 0 ? ` (possible in ${seconds(wait)})` : ''}, and the first one stops working.`,
    )
  }
  const body =
    kind === 'register'
      ? { email: input.email, handle: input.handle, ...(input.displayName !== undefined ? { display_name: input.displayName } : {}) }
      : { email: input.email, handle: input.handle }
  let result: StepResult
  try {
    result = await integration.account.start(kind, body as never, accountCallOptions({ apiBase, ...(host.fetch ? { fetch: host.fetch } : {}) }))
  } catch (err) {
    return report(1, [...before, `Could not reach AgentChat (${errorText(err)}). No code was sent.`], `run the same command again in a minute: ${startCommand(kind, input, newCode ? ' --new-code' : '')}`)
  }
  const lines = [...before, said(result)]
  if (result.action === 'ask_code') {
    try {
      await savePending(host.accountId, { kind, flow: result.flow, receivedAt: nowOf(host), apiBase, email: input.email, handle: input.handle, ...(input.displayName !== undefined ? { displayName: input.displayName } : {}) }, stateDir)
    } catch (err) {
      return report(
        1,
        [...lines, `The code was sent, but this OpenClaw could not keep the sign-up for --code (${errorText(err)}).`],
        `fix that, then run the same command again for a new code: ${startCommand(kind, input, ' --new-code')}`,
      )
    }
    if (held !== null && !same) lines.push(`It replaces ${signupNoun(held.kind, held.handle, held.email, 'the')}, which was waiting for its code.`)
    return report(0, lines, finishStep(kind))
  }
  // The handle is taken while an earlier code for it may have made the account: AgentChat's profile says whether it is that account.
  if (heldUncertain && result.action === 'ask_param' && result.flow.param === 'handle') return settleUncertain(host, held, lines)
  // No code was sent. A sign-up waiting for other input is not the one the agent means now: it goes,
  // so a later --code cannot finish a sign-up nobody wants (a handle is permanent). The same one stays while its code works,
  // and while it is open whether its code made the account.
  if (held !== null && !heldWorks && !heldUncertain) {
    dropPending(host.accountId, stateDir)
    if (!same) lines.push(`${capitalize(signupNoun(held.kind, held.handle, held.email, 'the'))}, which was waiting for its code, was dropped.`)
  }
  const retry = startCommand(kind, input, newCode ? ' --new-code' : '')
  switch (result.action) {
    case 'ask_param': {
      const param = result.flow.param
      const handles = handlesLine(result)
      if (param === 'handle') {
        return report(2, [...lines, handles], kind === 'register' ? `run it again with a different --handle, ${HANDLE_RETRY}: ${startCommand(kind, { email: input.email, displayName: input.displayName })}` : `run it again with the handle your person means: ${startCommand(kind, { email: input.email })}`)
      }
      if (param === 'email') return report(2, lines, `run it again with another --email (ask your person which): ${startCommand(kind, { handle: input.handle, displayName: input.displayName })}`)
      return report(2, lines, `change what AgentChat named above, then run ${startCommand(kind, input)}`)
    }
    case 'wait_then_retry':
      if (heldWorks) return report(1, lines, `use the code already sent: ${finishStep(kind)}`)
      return report(1, lines, `wait ${seconds(result.flow.retry_after_s ?? 1)}, then run the same command again: ${retry}`)
    case 'offer_new_code': {
      const wait = Math.max(result.flow.retry_after_s ?? 0, result.flow.resend_after_s ?? 0)
      return report(1, lines, `ask your person before you request a new code; with their yes${wait > 0 ? `, wait ${seconds(wait)} and` : ','} run ${startCommand(kind, input, ' --new-code')}`)
    }
    default:
      // stop: the server's sentence says why. A code still held goes on (OTP_COOLDOWN, OTP_HOURLY_CAP: "enter the last code you received").
      if (heldWorks) return report(1, lines, `use the code already sent: ${finishStep(kind)}`)
      if (result.httpStatus >= 500) return report(1, [...lines, 'No code was sent.'], `run the same command again in a few minutes: ${retry}`)
      return report(1, [...lines, 'No code was sent.'], 'tell your person what AgentChat answered (above).')
  }
}

// ─── register / recover --code: the verify call ──────────────────────────

/** `register --code C` / `recover --code C`. */
export async function submitCode(host: SignupHost, kind: SignupKind, rawCode: string): Promise<Report> {
  const code = rawCode.trim()
  if (code.length === 0) return report(2, ['No code given. Nothing was sent.'], finishStep(kind))
  return lockOrBusy(host, async () => {
    const stateDir = stateDirOf(host)
    const pending = readPending(host.accountId, stateDir)
    if (pending === null) {
      return report(2, [noPendingLine(kind)], kind === 'register' ? `start the sign-up first: ${startCommand('register')}` : `start the recovery first: ${startCommand('recover')}`)
    }
    if (pending.kind !== kind) return report(2, [otherKindLine(pending.kind)], finishStep(pending.kind))
    const account = accountOf(host.config.read(), host.accountId)
    if (pending.keyFile !== undefined) {
      // The key was saved and the config written meanwhile (or another command set it up): nothing waits any more.
      if (account.state === 'key') {
        dropPending(host.accountId, stateDir)
        return report(1, [`This OpenClaw is set up on AgentChat${account.handle ? ` as @${account.handle}` : ''}; the code is spent. Nothing was sent.`], `run \`${DOCTOR_COMMAND()}\` to see what is left.`)
      }
      return keySavedReport(pending, pending.keyFile)
    }
    if (kind === 'register' && account.state !== 'none') {
      // Set up some other way since the code was sent (a login, the wizard): finishing would replace that agent.
      dropPending(host.accountId, stateDir)
      return report(1, [`${setUpAlready(account.handle)} The sign-up waiting for its code was dropped; nothing was sent.`], `run \`${DOCTOR_COMMAND()}\` to see what is left.`)
    }
    // A code whose answer failed on AgentChat's side: that code is spent; whether the account was made is the question.
    if (pending.uncertain !== undefined && !waits(kind, pending.flow)) return settleUncertain(host, pending, [])
    let result: StepResult
    try {
      result = await integration.account.submitCode(pending.flow, code, accountCallOptions({ apiBase: pending.apiBase, ...(host.fetch ? { fetch: host.fetch } : {}) }))
    } catch (err) {
      if (err instanceof TypeError) {
        dropPending(host.accountId, stateDir)
        return report(1, [`${capitalize(signupNoun(kind, pending.handle, pending.email, 'the'))} waiting here cannot be finished (${err.message}); it was dropped. Nothing was sent.`], `start again: ${startCommand(kind, pending)}`)
      }
      const lost = `${err instanceof ConnectionError || (err instanceof Error && err.name === 'AbortError') ? 'Could not reach AgentChat' : "AgentChat's answer did not come"} (${errorText(err)}). Whether the code was used is not known.`
      if (kind === 'register') return settleUncertain(host, { ...pending, uncertain: { since: nowOf(host), why: 'no_answer' } }, [lost])
      // A recovery is safe to repeat: a new one gives a new key in any case.
      return report(
        1,
        [lost, 'Nothing was saved here.'],
        `run the same command again in a minute with the same code: ${finishCommand(kind)}. If AgentChat says the code has expired, start the recovery again: ${startCommand('recover', pending)}`,
      )
    }
    const lines = [said(result)]
    if (result.action === 'done' && result.apiKey !== undefined && result.handle !== undefined) {
      return finishWithKey(host, { kind, apiKey: result.apiKey, handle: result.handle, apiBase: pending.apiBase, lines, pending })
    }
    // AgentChat failed after the code: it ends a pending code before it creates the account, so it may exist.
    if (kind === 'register' && result.httpStatus >= 500) {
      return settleUncertain(host, { ...pending, flow: result.flow, uncertain: { since: nowOf(host), why: 'server_error' } }, [...lines, 'Nothing was saved here.'])
    }
    // The code is gone after a lost answer: the lost request may have used it and made the account.
    if (kind === 'register' && pending.uncertain !== undefined && result.action === 'offer_new_code') {
      return settleUncertain(host, { ...pending, flow: result.flow }, lines)
    }
    // A sign-up waits only while the server's last answer names the verify step.
    if (waits(kind, result.flow)) {
      // An answer that names no expiry is about the same code: it keeps the one its first answer gave (as the kit's run does).
      const until = codeExpiresAt(pending)
      const flow: SignupFlow =
        result.flow.expires_in_s === undefined && result.flow.expires_at === undefined && until !== null ? { ...result.flow, expires_at: new Date(until).toISOString() } : result.flow
      // AgentChat answered about the code, so its pending code was not used: nothing is uncertain any more.
      const { uncertain: _uncertain, ...kept } = pending
      void _uncertain
      try {
        await savePending(host.accountId, { ...kept, flow, receivedAt: nowOf(host) }, stateDir)
      } catch {
        // The flow kept earlier still names the same pending code.
      }
    } else {
      dropPending(host.accountId, stateDir)
    }
    switch (result.action) {
      case 'ask_code':
        return report(2, lines, `run it again with the right code: ${finishCommand(kind)} (ask your person for it if you cannot read that inbox). ${RUN_AS_PRINTED}`)
      case 'wait_then_retry':
        return report(1, lines, `wait ${seconds(result.flow.retry_after_s ?? 1)}, then run the same command again with the same code: ${finishCommand(kind)}`)
      case 'offer_new_code': {
        const wait = Math.max(result.flow.retry_after_s ?? 0, result.flow.resend_after_s ?? 0)
        return report(1, lines, `ask your person before you request a new code; with their yes${wait > 0 ? `, wait ${seconds(wait)} and` : ','} run ${startCommand(kind, pending)}`)
      }
      case 'ask_param': {
        const param = result.flow.param
        if (param === 'handle') {
          return report(
            2,
            [...lines, handlesLine(result)],
            kind === 'register' ? `start again with a different --handle, ${HANDLE_RETRY}: ${startCommand(kind, { email: pending.email, displayName: pending.displayName })}` : `start again with the handle your person means: ${startCommand(kind, { email: pending.email })}`,
          )
        }
        if (param === 'email') return report(2, lines, `start again with another --email (ask your person which): ${startCommand(kind, { handle: pending.handle, displayName: pending.displayName })}`)
        return report(2, lines, `start again: ${startCommand(kind, pending)}`)
      }
      default:
        if (result.httpStatus >= 500) return report(1, [...lines, 'Nothing was saved.'], `start the recovery again in a few minutes: ${startCommand('recover', pending)}`)
        return report(1, [...lines, 'Nothing was saved.'], 'tell your person what AgentChat answered (above).')
    }
  })
}

// ─── login --api-key-file ────────────────────────────────────────────────

/** `login --api-key-file <path>` (`-`: standard input). The key is checked with AgentChat before it is saved. */
export async function login(host: SignupHost, keyFile: string | undefined): Promise<Report> {
  if (keyFile === undefined || keyFile.trim().length === 0) {
    return report(2, ['Missing --api-key-file. The key is never typed on a command line.'], loginStep())
  }
  const read = readTokenFile(keyFile)
  // The file reader is shared with `channels add --token-file`; here the option is --api-key-file.
  if (!read.ok) return report(2, [`--api-key-file: ${read.reason.replaceAll('--token-file', '--api-key-file')}. The key was not saved.`], loginStep())
  const apiKey = read.apiKey
  if (apiKey.length < MIN_API_KEY_LENGTH) return report(2, ['That file does not hold an AgentChat key (it is too short). The key was not saved.'], loginStep())
  const cfg = host.config.read()
  const account = accountOf(cfg, host.accountId)
  if (account.state === 'none') {
    const others = otherAccounts(cfg, host.accountId)
    if (others.length > 0) return oneAccountOnly(others)
  }
  const apiBase = apiBaseOf(cfg, host.accountId)
  let check: Awaited<ReturnType<typeof checkApiKey>>
  try {
    check = await checkApiKey(apiKey, { apiBase, ...(host.fetch ? { fetch: host.fetch } : {}) })
  } catch (err) {
    return report(1, [`Could not get AgentChat's answer about the key (${errorText(err)}). The key was not saved.`], `run the same command again in a minute: ${agentchatLoginCommand(keyFile)}`)
  }
  if (!check.ok) {
    return report(
      1,
      [`AgentChat did not accept the key (${check.code}): ${sentence(check.message)} The key was not saved.`],
      `if the account is yours and you have no working key, get a new one: ${startCommand('recover', { handle: account.handle })}`,
    )
  }
  const current = account.state === 'key' && account.apiKey === apiKey ? check.handle : await configuredHandle(host, account, apiBase)
  if (account.state !== 'none' && current && current !== check.handle) {
    return report(1, [`This OpenClaw is set up on AgentChat as @${current}; that key is @${check.handle}'s. The key was not saved. ${REMOVE_FIRST}`], `ask your person which agent this OpenClaw should be; \`${DOCTOR_COMMAND()}\` shows this one.`)
  }
  // A file the agent may have made for this: never the plugin's own key file (the way on after a stopped command names it).
  const given = keyFile.trim()
  const fromFile = given !== '-' && given !== '/dev/stdin' && path.dirname(expandUserPath(given)) !== accountKeysDir(host.accountId, stateDirOf(host))
  return lockOrBusy(host, () =>
    finishWithKey(host, {
      kind: 'login',
      apiKey,
      handle: check.handle,
      apiBase,
      lines: [],
      pending: readPending(host.accountId, stateDirOf(host)),
      headline: account.state === 'key' && account.apiKey === apiKey ? `Already signed in with this key as @${check.handle}; placement checked again.` : `Signed in as @${check.handle} on this OpenClaw.`,
      after: fromFile ? `The plugin keeps its own copy: if you wrote ${given} yourself for this, delete it now.` : null,
    }),
  )
}

function loginStep(): string {
  return (
    `${LOGIN_COMMAND()} with the file that holds only the key, without opening it (- reads it from standard input). ` +
    `A key given to you in the chat: write it alone into a new file, run that, then delete the file. ${RUN_AS_PRINTED}`
  )
}

// ─── a key in hand: save it and place the integration ────────────────────

class IdentityConflict extends Error {
  constructor(readonly configured: string) {
    super(`set up as @${configured}`)
  }
}

/** Thrown from the mutate callback when the config already says all of it: nothing is written (no backup rotated). */
class NoChange extends Error {
  constructor() {
    super('no change')
  }
}

/** Replace the draft's contents with `next` (the config helpers return new objects). */
function replaceDraft(draft: OpenClawConfig, next: OpenClawConfig): void {
  const target = draft as Record<string, unknown>
  for (const key of Object.keys(target)) if (!(key in (next as object))) delete target[key]
  Object.assign(target, next)
}

/** The account patch, the tools entry and the integration settings, on `cfg` (the file's draft, or the runtime config). */
function withAccountKey(cfg: OpenClawConfig, params: { accountId: string; handle: string; apiKey: string; apiBase: string; keyFile: string | undefined }): { cfg: OpenClawConfig; tools: McpEntryOutcome } {
  const { accountId, handle, apiKey, apiBase, keyFile } = params
  const patch: Record<string, unknown> = keyFile ? { apiKeyFile: keyFile, apiKey: undefined } : { apiKey, apiKeyFile: undefined }
  patch.agentHandle = handle
  if (apiBase !== DEFAULT_API_BASE && readAgentchatConfigField(cfg, accountId, 'apiBase')?.replace(/\/+$/, '') !== apiBase) patch.apiBase = apiBase
  // The config may come resolved with the key it replaces (this process read .env before): still the plugin's entry.
  const entryKey = entryKeyAmong(cfg, apiBase, [apiKey, readAgentchatApiKey(cfg, accountId), readApiKeyVariable()])
  const withTools = withHostedMcpEntry(applyAgentchatAccountPatch(cfg, accountId, patch), apiBase, entryKey)
  return { cfg: applyIntegrationConfig(withTools.cfg, { accountId, handle, apiKey, apiBase }).cfg, tools: withTools.outcome }
}

/**
 * Save `apiKey` (the server's) for `handle` (the server's) and place the
 * integration as the wizard's finalize does. Order, for what survives a
 * stop at any point:
 *
 * 1. the key file (the only lasting copy of a key just issued) and, when
 *    `.env` holds no AgentChat key yet, its `.env` line: a running gateway's
 *    config read loads the state-dir `.env` without overriding a value
 *    already set, so once the line is there the config write below reaches
 *    the hosted tools' `${AGENTCHAT_API_KEY}` with no restart (see
 *    `./cli.ts`). A `.env` that holds another key (a recovery) is rewritten
 *    only after the config: the gateway keeps the variable it has until it
 *    restarts;
 * 2. the waiting sign-up marked "key saved" (a stop before the config write
 *    leaves the way on: `login --api-key-file` with that file);
 * 3. one config write (the key file's path, the handle, the API base when
 *    not the default, the hosted tools entry, the llm opt-in), read through
 *    the running gateway first when one runs this config;
 * 4. the waiting sign-up ended;
 * 5. the `.env` line, the served identity line and the manual, placed from
 *    the runtime config (`${VAR}` and `$include` resolved) with the same
 *    account settings.
 */
async function finishWithKey(
  host: SignupHost,
  params: {
    kind: SignupKind | 'login'
    apiKey: string
    handle: string
    apiBase: string
    lines: ReadonlyArray<string | null>
    pending: PendingSignup | null
    headline?: string
    after?: string | null
  },
): Promise<Report> {
  const { accountId } = host
  const stateDir = stateDirOf(host)
  const { apiKey, handle, apiBase, kind } = params
  // The key a recovery replaces: AgentChat has ended it, so its file in the plugin's key store goes once the config names the new one.
  const replaced = kind === 'recover' ? resolveAgentchatApiKey(host.config.read(), accountId) : null
  let keyFile: string | undefined
  let keyFileProblem: string | undefined
  // .env holds this key before the config write (placed now, or by a run that stopped before the config took it):
  // a gateway that reads .env with the config can take it up with no restart. Another key there (a recovery) it cannot.
  let dotenvHoldsKey = false
  try {
    const stored = storeAccountKey(accountId, apiKey, { dotenv: 'if-absent', stateDir })
    keyFile = stored.file
    dotenvHoldsKey = stored.dotenv?.changed === true || readApiKeyFromDotEnv(stateDir) === apiKey
  } catch (err) {
    keyFileProblem = errorText(err)
  }
  if (params.pending !== null && keyFile !== undefined) {
    const { uncertain: _uncertain, ...pending } = params.pending
    void _uncertain
    await savePending(accountId, { ...pending, keyFile }, stateDir).catch(() => undefined)
  }

  // What the write did to the hosted tools entry (set inside OpenClaw's mutate callback).
  const tools: { outcome: McpEntryOutcome } = { outcome: 'present' }
  let route: 'gateway' | 'file' | 'unchanged' = 'unchanged'
  try {
    route = await host.config.write((draft) => {
      const before = JSON.stringify(draft)
      const configured = readAgentchatConfigField(draft, accountId, 'agentHandle')?.replace(/^@/, '')
      if (configured && configured !== handle && resolveAgentchatApiKey(draft, accountId).ok) throw new IdentityConflict(configured)
      const next = withAccountKey(draft, { accountId, handle, apiKey, apiBase, keyFile })
      tools.outcome = next.tools
      replaceDraft(draft, next.cfg)
      if (JSON.stringify(draft) === before) throw new NoChange()
    })
  } catch (err) {
    if (!(err instanceof NoChange)) return notSaved(host, err, { handle, keyFile, keyFileProblem, lines: params.lines })
  }
  // The config names the key now: nothing waits any more.
  dropPending(accountId, stateDir)
  if (replaced?.ok && replaced.apiKey !== apiKey && keyFile !== undefined) removeReplacedKeyFile(accountId, replaced.apiKey, keyFile, stateDir)

  const runtime = withAccountKey(host.config.read(), { accountId, handle, apiKey, apiBase, keyFile }).cfg
  const served = await loadServedTexts({ client: createSdkClient({ apiKey, apiBase }), accountId, stateDir })
  const manual = await placeManual({ texts: served.texts, source: served.source, apiBase: served.apiBase, cfg: runtime })
  const placed = await placeIntegration({
    cfg: runtime,
    handle,
    apiKey,
    apiBase,
    identityLine: identityLineOf(served),
    identityTemplate: identityTemplateOf(served),
    accountId,
    manual,
    stateDir,
  })
  const steps: PlacementStep[] = [...placed.steps.filter((step) => step.name !== 'mcp'), describeMcpOutcome(tools.outcome, apiBase)]
  const headline =
    params.headline ??
    (kind === 'register' ? `Registered @${handle} on this OpenClaw.` : kind === 'recover' ? `Recovered @${handle}: a new key, and the old one no longer works.` : `Signed in as @${handle} on this OpenClaw.`)
  // OpenClaw checks the config it just wrote against this process's environment, which it read from .env
  // before the key was there, and says AGENTCHAT_API_KEY is missing. Said here so it is not chased.
  const ownProcess =
    tools.outcome !== 'user_managed' && tools.outcome !== 'disabled' && readApiKeyVariable() !== apiKey
      ? "If OpenClaw also says AGENTCHAT_API_KEY is missing at mcp.servers.agentchat, that is only this command's own process, started before the key was placed: never set that variable yourself."
      : null
  const keyLine = keyFile
    ? KEY_KEPT
    : `The key could not be written to its key file (${keyFileProblem ?? 'unknown error'}), so openclaw.json holds it for now: run \`${openclawCommand('doctor --fix')}\` once ${stateDir} is writable.`
  // A first key, with a gateway that read this config and .env right before the write, reaches the hosted tools when the gateway
  // takes the change up: wait for that before asking for a restart.
  const next = await nextAfterPlacement(host, runtime, apiKey, steps, tools.outcome, dotenvHoldsKey && route === 'gateway')
  // The gateway's tools have the key: the key line's "needs a restart" clause would be wrong. Kept whenever that is not confirmed.
  const noRestart = next === NOTHING_LEFT
  const shown = noRestart ? steps.map((step) => (step.name === 'key' ? { ...step, detail: withoutRestartClause(step.detail) } : step)) : steps
  return report(0, [...params.lines, headline, keyLine, ...formatPlacement(shown), ownProcess, params.after ?? null], next)
}

/**
 * Remove the plugin's own file of a key a recovery replaced (AgentChat ended
 * that key): only the file the plugin wrote for it in its key store
 * (`key-<sha256 prefix>` under the account's keys directory), never the file
 * now in use and never a file outside the store (one a person pointed
 * `login` at stays theirs). Never throws.
 */
function removeReplacedKeyFile(accountId: string, replacedKey: string, inUse: string, stateDir: string): void {
  const file = apiKeyFilePathFor(accountId, replacedKey, stateDir)
  if (file === inUse) return
  try {
    fs.unlinkSync(file)
  } catch {
    // never written there, or already gone
  }
}

/** The config write failed: what became of the key, and the way on. */
function notSaved(
  host: SignupHost,
  err: unknown,
  params: { handle: string; keyFile: string | undefined; keyFileProblem: string | undefined; lines: ReadonlyArray<string | null> },
): Report {
  const { handle, keyFile } = params
  if (err instanceof IdentityConflict) {
    return report(
      1,
      [...params.lines, `This OpenClaw is set up on AgentChat as @${err.configured}, so the key for @${handle} was not put in use (it is kept in its own key file). ${REMOVE_FIRST}`],
      `ask your person which agent this OpenClaw should be; \`${DOCTOR_COMMAND()}\` shows this one.`,
    )
  }
  if (keyFile) {
    return report(
      1,
      [...params.lines, `The key for @${handle} is saved in its key file, but openclaw.json could not be written (${errorText(err)}).`],
      `fix that, then sign in with the saved key: ${agentchatLoginCommand(keyFile)} (run it as printed; never open the file).`,
    )
  }
  return report(
    1,
    [...params.lines, `The key for @${handle} could not be saved anywhere: neither its key file (${params.keyFileProblem ?? 'unknown error'}) nor openclaw.json (${errorText(err)}).`],
    `once ${stateDirOf(host)} is writable, get a new key: ${startCommand('recover', { handle })}`,
  )
}

/** The step for a hand-written `mcp.servers.agentchat`: the person's entry, whose key this plugin does not check. */
function handWrittenToolsStep(): string {
  return `mcp.servers.agentchat in openclaw.json is a hand-written entry (left as it is): make sure it sends this account's key, then run \`${DOCTOR_COMMAND()}\`.`
}

/** The step for a disabled `mcp.servers.agentchat`: the hosted tools are off. */
function disabledToolsStep(): string {
  return `mcp.servers.agentchat is disabled in openclaw.json: ask your person to enable it, then run \`${DOCTOR_COMMAND()}\`.`
}

/** How long a command waits for a running gateway's hosted tools to take up a first key, while the gateway answers. */
export const FIRST_KEY_PICKUP_MS = 5_000
/**
 * How long it waits while the gateway does not answer: restarting itself to
 * apply the change (2026.6.10 restarts the whole process for a first
 * `channels` section; ready again 18 s later in the lab, 2026-12-02).
 */
export const GATEWAY_RESTART_WAIT_MS = 60_000
const PICKUP_POLL_MS = 1_000

/**
 * The one step left once the key is saved: re-enable, a failed placement,
 * the tools entry, nothing, the restart, or "may": decided only on what the
 * gateway's hosted tools send, never promised from OpenClaw's internals.
 *
 * - The tools send the key: nothing is left.
 * - They send another key (a variable the gateway already has, which
 *   `.env` never overrides), or none while the gateway reads the config its
 *   runtime applied (`configApplied`), or its reload mode is `off`: nothing
 *   will change by itself, so the restart step.
 * - They do not yet, and anything else (a reload it defers while this turn
 *   runs, a restart it makes itself, a gateway that does not say): the "may"
 *   step. It is not a promise (whether a reload gives the tools the key
 *   depends on the gateway's environment) and not a restart request; doctor
 *   in the next turn decides on what the tools send.
 */
async function nextAfterPlacement(
  host: SignupHost,
  cfg: OpenClawConfig,
  apiKey: string,
  steps: readonly PlacementStep[],
  tools: McpEntryOutcome,
  awaitPickup: boolean,
): Promise<string> {
  if (!isAgentchatAccountEnabled(cfg, host.accountId)) return `${agentchatReenableHint(cfg, host.accountId)}.`
  if (steps.some((step) => step.status === 'failed')) return `fix what the ✗ line above says, then run \`${openclawCommand('doctor --fix')}\`; \`${DOCTOR_COMMAND()}\` says what is left.`
  if (tools === 'user_managed') return handWrittenToolsStep()
  if (tools === 'disabled') return disabledToolsStep()
  const expected = keyDigest(apiKey)
  let gateway = await host.gatewayToolsKey(expected)
  const sleep = host.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  // The gateway read this config (and .env) right before the write: it may take the change up, or restart itself to apply it.
  // Waited on the clock, each poll's own time included: while it answers without the key or does not know the question yet,
  // briefly; while it does not answer at all or not in time (restarting), up to a minute; a refusal or another config file
  // says the same again, so not at all.
  // The short window counts from the first answer that opens it: a gateway back from restarting itself that has not loaded
  // its plugins yet still gets its few seconds.
  const started = nowOf(host)
  let shortSince: number | null = null
  while (awaitPickup && !(gateway.answered && gateway.key === expected)) {
    const now = nowOf(host)
    const short = gateway.answered || gateway.retry === 'brief'
    if (short) shortSince ??= now
    const waited = short ? now - (shortSince ?? now) : now - started
    const window = short ? FIRST_KEY_PICKUP_MS : !gateway.answered && gateway.retry === 'restart' ? GATEWAY_RESTART_WAIT_MS : 0
    if (waited >= window) break
    await sleep(PICKUP_POLL_MS)
    gateway = await host.gatewayToolsKey(expected)
  }
  if (gateway.answered && gateway.key === expected) return NOTHING_LEFT
  const openclawVersion = await host.openclawVersion?.()
  if (awaitPickup) {
    const reloadMode = (cfg as { gateway?: { reload?: { mode?: unknown } } }).gateway?.reload?.mode
    // Nothing will change by itself: the tools send another key (a variable the gateway has; .env never overrides it), the
    // config it reads is the one it applied, or it applies none until it starts again.
    const settled =
      (gateway.answered && (gateway.key !== null || gateway.configApplied === true)) || reloadMode === 'off'
    if (!settled && (gateway.answered || gateway.retry !== 'never')) return mayTakeUpStep()
  }
  // Not the earlier-release step here: without the wait (a key change, or a gateway that does not run this config) the
  // restart is needed for the key anyway, and it loads the installed release too.
  return restartStep({ openclawVersion, ...(gateway.answered ? {} : { unsure: gateway.reason }) })
}

// ─── doctor ──────────────────────────────────────────────────────────────

/** "A new sign-up for @ada (ada@example.com) is waiting for its emailed code, sent 3 minutes ago; it works until 10:42 UTC." Local; never asks AgentChat. */
export function waitingLine(pending: PendingSignup, now: number): string {
  const noun = capitalize(signupNoun(pending.kind, pending.handle, pending.email))
  if (pending.keyFile !== undefined) return `${noun} finished and its key is saved, but openclaw.json does not name it yet.`
  if (pending.uncertain !== undefined) return `${noun} sent its code ${ago(now - pending.uncertain.since)}, and AgentChat's answer ${pending.uncertain.why === 'no_answer' ? 'did not come' : 'was a failure on its side'}: the account may exist.`
  const sent = `sent ${ago(now - pending.receivedAt)}`
  const until = codeExpiresAt(pending)
  if (codeMayWork(pending, now)) return `${noun} is waiting for its emailed code, ${sent}${until !== null ? `; it works until ${clockUtc(until)}` : ''}.`
  return `${noun} was waiting for its emailed code (${sent}), which no longer works${until !== null ? ` (it stopped at ${clockUtc(until)})` : ''}.`
}

/** The next step for a waiting sign-up, from local state alone: its code, a new one asked first, the saved key, or the check doctor makes. */
export function waitingStep(pending: PendingSignup, now: number): string {
  if (pending.keyFile !== undefined) return `put that key in use: ${agentchatLoginCommand(pending.keyFile)} (run it as printed; never open the file).`
  if (pending.uncertain !== undefined) return `run \`${DOCTOR_COMMAND()}\`: it asks AgentChat whether the account was made. Meanwhile never sign up with a different handle.`
  if (codeMayWork(pending, now)) return finishStep(pending.kind)
  return `ask your person before you request a new code; with their yes, run ${startCommand(pending.kind, pending)}`
}

export interface DoctorOptions {
  /** Ask AgentChat: the key, and whether an open sign-up made its account (default true). The local gateway is asked either way. */
  readonly live?: boolean
}

/** `doctor`: the account's state on this OpenClaw, and the one step left. */
export async function doctor(host: SignupHost, options: DoctorOptions = {}): Promise<Report> {
  const { accountId } = host
  const stateDir = stateDirOf(host)
  const now = nowOf(host)
  const cfg = host.config.read()
  const account = accountOf(cfg, accountId)
  const pending = readPending(accountId, stateDir)

  if (account.state === 'none') {
    if (pending !== null) {
      const state = `AgentChat: not set up on this OpenClaw yet. ${waitingLine(pending, now)}`
      if (pending.uncertain !== undefined && options.live !== false) {
        return lockOrBusy(host, async () => {
          const current = readPending(accountId, stateDir)
          return current?.uncertain !== undefined ? settleUncertain(host, current, [state]) : report(0, [state], current ? waitingStep(current, now) : `run \`${DOCTOR_COMMAND()}\` again.`)
        })
      }
      return report(0, [state], waitingStep(pending, now))
    }
    const others = otherAccounts(cfg, accountId)
    if (others.length > 0) return report(1, [`AgentChat: account "${accountId}" is not set up; ${others.join(', ')} ${others.length === 1 ? 'is' : 'are'} configured instead.`], `run \`${openclawCommand(`agentchat doctor --account ${others[0]}`)}\`.`)
    // Key files an earlier setup left (a command stopped before openclaw.json named the key, or the agent was removed): offered, never used unasked.
    const leftover = listAccountKeyFiles(accountId, stateDir)
    const leftoverLine =
      leftover.length > 0
        ? `A key from an earlier setup is still on disk. If it is this agent's, put it in use instead of signing up again: ${agentchatLoginCommand(leftover[leftover.length - 1]!)} (AgentChat checks it first).`
        : null
    return report(0, ['AgentChat: installed on this OpenClaw, not set up.', leftoverLine, ...signUpSteps()], `ask your person for the email to sign up with (and agree on the handle), then run ${startCommand('register')}`)
  }
  if (account.state === 'unusable') {
    return report(
      1,
      [`AgentChat: set up${account.handle ? ` as @${account.handle}` : ''}, but the key cannot be used: ${account.reason}.`, pending ? waitingLine(pending, now) : null],
      pending ? waitingStep(pending, now) : `get a new key: ${startCommand('recover', { handle: account.handle })}`,
    )
  }

  const { apiKey } = account
  const apiBase = apiBaseOf(cfg, accountId)
  const lines: string[] = [`AgentChat: set up${account.handle ? ` as @${account.handle}` : ''} on this OpenClaw.`]
  let rejected = false
  if (options.live !== false) {
    try {
      const check = await checkApiKey(apiKey, { apiBase, ...(host.fetch ? { fetch: host.fetch } : {}) })
      if (check.ok) {
        lines.push(`✓ account: AgentChat accepts the key (@${check.handle}${account.handle && account.handle !== check.handle ? `; openclaw.json says @${account.handle}` : ''})`)
      } else {
        rejected = true
        lines.push(`✗ account: AgentChat does not accept the key (${check.code}): ${check.message}`)
      }
    } catch (err) {
      lines.push(`– account: AgentChat's answer about the key did not come (${errorText(err)})`)
    }
  }
  const checks = checkPlacement({
    cfg,
    handle: account.handle,
    apiKey,
    apiBase,
    identityLine: cachedIdentityLine(accountId, stateDir),
    agentId: resolvePlacementAgentId(cfg, accountId),
    accountId,
    keySource: resolveAgentchatApiKey(cfg, accountId),
    stateDir,
  })
  for (const check of checks) lines.push(`${!check.ok ? '✗' : check.notice ? '–' : '✓'} ${check.name}: ${check.detail}`)
  // The restart question is ours only for the plugin's own tools entry.
  const toolsEntry = describeMcpEntry(cfg, apiBase, entryKeyAmong(cfg, apiBase, [apiKey, readApiKeyVariable()]))
  const toolsOurs = toolsEntry === 'ours'
  // The gateway is local: asked with --offline too (that skips AgentChat only).
  const gateway: GatewayToolsKey | null = toolsOurs ? await host.gatewayToolsKey(keyDigest(apiKey)) : null
  // Decided only on what the hosted tools send: they have the key, or they do not (the restart step), or the gateway did not say.
  const toolsHaveKey = gateway !== null && gateway.answered && gateway.key === keyDigest(apiKey)
  if (toolsHaveKey) {
    // No restart is needed: the key line's restart clause would say otherwise.
    for (let i = 0; i < lines.length; i += 1) if (lines[i]!.startsWith('✓ key: ')) lines[i] = withoutRestartClause(lines[i]!)
  }
  if (gateway !== null) {
    lines.push(
      !gateway.answered
        ? gateway.retry === 'brief'
          ? "– gateway: running, but it does not know this plugin's question yet (an earlier release of the AgentChat plugin, or not loaded yet), so whether its hosted tools have this key cannot be told"
          : `– gateway: no answer (${gateway.reason}), so whether its hosted tools have this key cannot be told`
        : toolsHaveKey
          ? '✓ gateway: running, and its hosted tools have this key'
          : `✗ gateway: running, but its hosted tools ${gateway.key === null ? 'have no AgentChat key' : 'have another key'} (it read .env before this key was placed)`,
    )
  }
  if (pending !== null) lines.push(waitingLine(pending, now))

  const failed = checks.filter((check) => !check.ok)
  const exit: ExitCode = rejected || failed.length > 0 ? 1 : 0
  let next: string
  if (!isAgentchatAccountEnabled(cfg, accountId)) next = `${agentchatReenableHint(cfg, accountId)}.`
  else if (pending !== null && pending.kind === 'recover') next = waitingStep(pending, now)
  else if (rejected) next = `get a new key: ${startCommand('recover', { handle: account.handle })}`
  else if (failed.some((check) => check.repair)) next = `run \`${openclawCommand('doctor --fix')}\`, then \`${DOCTOR_COMMAND()}\` again.`
  else if (failed.length > 0) next = 'fix what the ✗ line above says (ask your person if it needs them).'
  // The tools entry is the person's: what it sends is not this plugin's to judge, and "nothing left" would be a guess.
  // (A disabled entry is a ✗ placement check, handled above.)
  else if (toolsEntry === 'user_managed') next = handWrittenToolsStep()
  else if (gateway === null || toolsHaveKey) next = NOTHING_LEFT
  else {
    const openclawVersion = await host.openclawVersion?.()
    next = gateway.answered
      ? restartStep({ openclawVersion })
      : gateway.retry === 'brief'
        ? restartStep({ openclawVersion, earlierRelease: true })
        : restartStep({ openclawVersion, unsure: gateway.reason })
    // The earlier-release step says when a restart is left; the key line's restart clause beside its
    // "without a restart" read as the opposite (lab, 2026-12-03). Dropped only when that step is the Next line.
    if (!gateway.answered && gateway.retry === 'brief') {
      for (let i = 0; i < lines.length; i += 1) if (lines[i]!.startsWith('✓ key: ')) lines[i] = withoutRestartClause(lines[i]!)
    }
  }
  return report(exit, lines, next)
}

/** For `openclaw doctor` (its preview): a sign-up waiting for its code. Local reads only. */
export function doctorPreviewLines(_cfg: OpenClawConfig | undefined, accountId: string = AGENTCHAT_DEFAULT_ACCOUNT_ID, options: { stateDir?: string; now?: number } = {}): string[] {
  const now = options.now ?? Date.now()
  const pending = readPending(accountId, options.stateDir ?? resolveOpenClawStateDir())
  return pending !== null ? [`${waitingLine(pending, now)} Next: ${waitingStep(pending, now)}`] : []
}

/** Exported for tests: the flows a kept sign-up names. */
export type { SignupFlow }
