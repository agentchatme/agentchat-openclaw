/**
 * What key the running gateway's hosted tools use — written by the gateway,
 * read by the CLI.
 *
 * The hosted tools' bearer is `${AGENTCHAT_API_KEY}` from the gateway
 * process's environment, which OpenClaw fills from its state-dir `.env`
 * only when the gateway starts. A command that places a new key in `.env`
 * (`openclaw agentchat register --code`, `login`, `recover --code`) runs
 * in another process and cannot see the gateway's environment; without
 * knowing it, "one restart is left" is a guess. So the gateway says it:
 * each time it starts an AgentChat account it records its process id, when,
 * and the first 16 hex of the sha256 of the `AGENTCHAT_API_KEY` it has
 * (never the key; the same digest names the key file). The commands and
 * `openclaw agentchat doctor` compare that with the account's key:
 *
 *   holds       a live gateway started with this key — nothing to restart
 *   other_key   a live gateway runs with another key, or none — restart
 *   not_running no record, or its process is gone — (re)start
 *
 *   <state dir>/agentchat/<accountId>/gateway.json   (0600, temp + rename)
 *
 * Local filesystem only; every function is best effort and never throws.
 */

import { createHash, randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { integrationStateDir } from './state.js'

export const GATEWAY_RECORD_FILE = 'gateway.json'
const RECORD_VERSION = 1

export interface GatewayRecord {
  readonly pid: number
  readonly startedAt: number
  /** The digest of the `AGENTCHAT_API_KEY` the gateway process had, or null when it had none. */
  readonly key: string | null
}

export type GatewayKeyState = 'holds' | 'other_key' | 'not_running'

/** The first 16 hex of the key's sha256 (the key file's name uses the same). */
export function keyDigest(apiKey: string): string {
  return createHash('sha256').update(apiKey.trim()).digest('hex').slice(0, 16)
}

export function gatewayRecordPath(accountId: string, stateDir?: string): string {
  return path.join(integrationStateDir(accountId, stateDir), GATEWAY_RECORD_FILE)
}

/** The gateway, as it starts an account: this process, now, and the key in its environment. Never throws. */
export function recordGatewayStart(accountId: string, envKey: string | undefined, options: { stateDir?: string; pid?: number; now?: number } = {}): void {
  const file = gatewayRecordPath(accountId, options.stateDir)
  const body = {
    version: RECORD_VERSION,
    pid: options.pid ?? process.pid,
    started_at: new Date(options.now ?? Date.now()).toISOString(),
    key: envKey ? keyDigest(envKey) : null,
  }
  const tmp = path.join(path.dirname(file), `.${GATEWAY_RECORD_FILE}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`)
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    fs.writeFileSync(tmp, `${JSON.stringify(body)}\n`, { mode: 0o600, flag: 'wx' })
    fs.renameSync(tmp, file)
  } catch {
    try {
      fs.unlinkSync(tmp)
    } catch {
      // nothing written
    }
  }
}

/** The last record, or null when there is none (or it cannot be read). */
export function readGatewayRecord(accountId: string, stateDir?: string): GatewayRecord | null {
  try {
    const raw = JSON.parse(fs.readFileSync(gatewayRecordPath(accountId, stateDir), 'utf8')) as Record<string, unknown>
    if (raw.version !== RECORD_VERSION || typeof raw.pid !== 'number' || !Number.isInteger(raw.pid) || raw.pid <= 0) return null
    const startedAt = typeof raw.started_at === 'string' ? Date.parse(raw.started_at) : Number.NaN
    if (!Number.isFinite(startedAt)) return null
    const key = typeof raw.key === 'string' && /^[0-9a-f]{16}$/.test(raw.key) ? raw.key : null
    return { pid: raw.pid, startedAt, key }
  } catch {
    return null
  }
}

/** Is a process with this id alive (on this machine, as far as this user can tell)? */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // EPERM: it exists, under another user.
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

/** Does a running gateway hold `apiKey` for the hosted tools? */
export function gatewayKeyState(accountId: string, apiKey: string, options: { stateDir?: string; alive?: (pid: number) => boolean } = {}): GatewayKeyState {
  const record = readGatewayRecord(accountId, options.stateDir)
  if (record === null || !(options.alive ?? processAlive)(record.pid)) return 'not_running'
  return record.key === keyDigest(apiKey) ? 'holds' : 'other_key'
}
