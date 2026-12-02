/**
 * A sign-up waiting for its emailed code, between two commands.
 *
 * `openclaw agentchat register --email E --handle H` (or `recover …`) makes
 * the start call; when the server answers that a code was sent, its flow
 * object is kept here and the command ends. `… --code C` submits the code
 * with that flow (`integration.account.submitCode`, whose step functions
 * are made for exactly this: "save the returned `flow` (plain JSON)
 * between `start` and `submitCode`").
 *
 *   <state dir>/agentchat/<accountId>/signup.json
 *
 * beside the account's key directory: the file `0600`, its directory
 * `0700`, written atomically with the kit's `writeAtomic`. It holds the
 * server's flow (its `pending_id` answers the emailed code once), when that
 * answer arrived (`expires_in_s` and `resend_after_s` count from then),
 * what the start call sent (email, handle, display name), the API base it
 * went to, and the state dir it was saved for: a copy of the state dir
 * (another profile made by copying `~/.openclaw`) is not that profile's
 * sign-up. Never the key.
 *
 * A sign-up waits only while the server's last answer names the verify
 * step and a pending id (`waits`): any other answer ends the wait, and any
 * key saved for the account ends it too. Two marks keep it past that: a code
 * whose answer was lost or failed on AgentChat's side (`uncertain`: whether
 * the account was made is still to be asked), and a key saved in its key
 * file before openclaw.json was written (`keyFile`: a command stopped in
 * between). Reading has no side effects; a
 * file this release cannot finish from reads as nothing waiting (a new
 * start replaces it).
 */

import * as fs from 'node:fs'
import * as path from 'node:path'

import { integration, type SignupFlow } from 'agentchatme'

import { integrationStateDir } from '../integration/state.js'
import { resolveOpenClawStateDir } from '../openclaw-layout.js'
import type { SignupKind } from './steps.js'

export const PENDING_FILE = 'signup.json'
export const PENDING_VERSION = 1

/** The step that submits the code, per flow: the only step a sign-up waits on. */
export const VERIFY_STEP: Readonly<Record<SignupKind, 'verify' | 'recover_verify'>> = Object.freeze({ register: 'verify', recover: 'recover_verify' })

export interface PendingSignup {
  readonly kind: SignupKind
  /** The server's flow object, as its last answer gave it (names the verify step and the pending id). */
  readonly flow: SignupFlow
  /** When that answer arrived (epoch ms): `expires_in_s` and `resend_after_s` count from here. */
  readonly receivedAt: number
  /** The API base the start call went to; the code goes to the same server. */
  readonly apiBase: string
  /** What the start call sent. */
  readonly email: string
  readonly handle: string
  readonly displayName?: string
  /**
   * The code's answer was lost (`no_answer`) or AgentChat failed after it
   * (`server_error`): the server ends the pending code before it creates the
   * account, so the account may exist. Kept until AgentChat's public profile
   * says whether it does (`doctor` asks again).
   */
  readonly uncertain?: { readonly since: number; readonly why: 'no_answer' | 'server_error' }
  /** The key AgentChat issued for this sign-up is saved in this key file, and openclaw.json does not name it yet. */
  readonly keyFile?: string
}

/** Does `flow` leave a sign-up of `kind` waiting for its code? Only when the server names the verify step and a pending id. */
export function waits(kind: SignupKind, flow: SignupFlow | null | undefined): flow is SignupFlow {
  return flow != null && flow.next_step === VERIFY_STEP[kind] && typeof flow.pending_id === 'string' && flow.pending_id.length > 0
}

export function pendingPath(accountId: string, stateDir?: string): string {
  return path.join(integrationStateDir(accountId, stateDir), PENDING_FILE)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function sameDir(a: string, b: string): boolean {
  const resolve = (dir: string) => {
    try {
      return fs.realpathSync(dir)
    } catch {
      return path.resolve(dir)
    }
  }
  return resolve(a) === resolve(b)
}

/**
 * The sign-up waiting for the account, or null: none, one saved for another
 * state dir, or a file this release cannot finish from (left as it is).
 * Local reads only; never throws.
 */
export function readPending(accountId: string, stateDir: string = resolveOpenClawStateDir()): PendingSignup | null {
  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(pendingPath(accountId, stateDir), 'utf8'))
  } catch {
    return null
  }
  if (!isRecord(raw) || raw.version !== PENDING_VERSION) return null
  const kind = raw.kind
  if (kind !== 'register' && kind !== 'recover') return null
  const flow = integration.account.flowOf(raw.flow)
  const uncertain = uncertainOf(raw.uncertain)
  const keyFile = text(raw.key_file)
  // A sign-up waits while its code does; one whose code's fate is open, or whose key is saved, is kept until that is settled.
  if (flow === null || (!waits(kind, flow) && uncertain === undefined && keyFile === undefined)) return null
  const savedFor = text(raw.state_dir)
  if (savedFor === undefined || !sameDir(savedFor, stateDir)) return null
  const apiBase = text(raw.api_base)
  const email = text(raw.email)
  const handle = text(raw.handle)
  const receivedAt = typeof raw.received_at === 'string' ? Date.parse(raw.received_at) : Number.NaN
  if (apiBase === undefined || email === undefined || handle === undefined || !Number.isFinite(receivedAt)) return null
  const displayName = text(raw.display_name)
  return {
    kind,
    flow,
    receivedAt,
    apiBase,
    email,
    handle,
    ...(displayName !== undefined ? { displayName } : {}),
    ...(uncertain !== undefined ? { uncertain } : {}),
    ...(keyFile !== undefined ? { keyFile } : {}),
  }
}

function uncertainOf(value: unknown): PendingSignup['uncertain'] {
  if (!isRecord(value)) return undefined
  const since = typeof value.since === 'string' ? Date.parse(value.since) : Number.NaN
  const why = value.why === 'no_answer' || value.why === 'server_error' ? value.why : undefined
  return Number.isFinite(since) && why !== undefined ? { since, why } : undefined
}

/**
 * Keep `pending` for the next command: the file `0600`, the account's
 * directory made `0700` first (the flow answers the emailed code).
 * Rejects when the file cannot be written; the old file is then as it was.
 */
export async function savePending(accountId: string, pending: PendingSignup, stateDir: string = resolveOpenClawStateDir()): Promise<void> {
  const dir = integrationStateDir(accountId, stateDir)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    fs.chmodSync(dir, 0o700)
  } catch {
    // A filesystem without POSIX modes keeps its own.
  }
  const record = {
    version: PENDING_VERSION,
    kind: pending.kind,
    flow: pending.flow,
    received_at: new Date(pending.receivedAt).toISOString(),
    api_base: pending.apiBase,
    email: pending.email,
    handle: pending.handle,
    ...(pending.displayName !== undefined ? { display_name: pending.displayName } : {}),
    ...(pending.uncertain !== undefined ? { uncertain: { since: new Date(pending.uncertain.since).toISOString(), why: pending.uncertain.why } } : {}),
    ...(pending.keyFile !== undefined ? { key_file: pending.keyFile } : {}),
    state_dir: stateDir,
  }
  await integration.writeAtomic(pendingPath(accountId, stateDir), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
}

/** End the waiting sign-up (its file removed). True when there was one. Never throws. */
export function dropPending(accountId: string, stateDir: string = resolveOpenClawStateDir()): boolean {
  try {
    fs.unlinkSync(pendingPath(accountId, stateDir))
    return true
  } catch {
    return false
  }
}

/** When the code stops working (epoch ms): `expires_in_s` from when the answer arrived, else `expires_at`; null when neither. */
export function codeExpiresAt(pending: PendingSignup): number | null {
  if (pending.flow.expires_in_s !== undefined) return pending.receivedAt + pending.flow.expires_in_s * 1000
  if (pending.flow.expires_at !== undefined) {
    const at = Date.parse(pending.flow.expires_at)
    if (Number.isFinite(at)) return at
  }
  return null
}

/** Does the code already sent still work, as far as the server's last answer says? */
export function codeMayWork(pending: PendingSignup, now: number): boolean {
  const status = pending.flow.status
  if (status !== undefined && status !== 'pending') return false
  const until = codeExpiresAt(pending)
  return until !== null && until > now
}

/** Seconds until the email may get a new code (the server's `resend_after_s`, from when it was said); 0 when it may now. */
export function resendLeftS(pending: PendingSignup, now: number): number {
  const after = pending.flow.resend_after_s
  if (after === undefined) return 0
  return Math.max(0, Math.ceil((pending.receivedAt + after * 1000 - now) / 1000))
}

/** Is a start with this input the sign-up that is waiting (same flow, email, handle and server)? */
export function sameStart(pending: PendingSignup, kind: SignupKind, input: { email: string; handle: string }, apiBase: string): boolean {
  return (
    pending.kind === kind &&
    pending.email.trim().toLowerCase() === input.email.trim().toLowerCase() &&
    pending.handle === input.handle &&
    pending.apiBase.replace(/\/+$/, '') === apiBase.replace(/\/+$/, '')
  )
}
