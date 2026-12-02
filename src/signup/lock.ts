/**
 * One sign-up command at a time per account: `signup.lock` beside the
 * sign-up file.
 *
 * Taken by linking a fully written file into place (a hard link fails when
 * the name exists, as an exclusive create does): two commands can never both
 * hold it, and no command ever reads one half-written. It holds the holder's process id, when
 * that process started, when it took the lock, and a random token. A lock
 * whose process is gone is stale and is taken over; so is one older than
 * `STALE_AFTER_MS`, far longer than any sign-up command runs, which also
 * covers a process id reused by an unrelated process. A lock naming this
 * very process id is stale too: this process never takes the lock twice, so
 * it was left by an earlier process given the same id (a container's CLI
 * that runs every command as the same pid behind an init). Taking a stale
 * lock over re-reads it first and removes it only while it still holds the
 * token judged stale, so a command that took it over a moment earlier keeps
 * it. The holder removes it when done, only while it still holds its own
 * token.
 *
 * Local filesystem only. (OpenClaw's own file lock is a private SDK
 * subpath from 2026.12 on, so the plugin keeps this one.)
 */

import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

export const LOCK_FILE = 'signup.lock'
/** No sign-up command holds the lock this long: one AgentChat call, one config write, the placement. */
export const STALE_AFTER_MS = 10 * 60_000

export interface LockHolder {
  readonly pid: number
  /** When the holding process started (epoch ms). */
  readonly processStartedAt: number
  /** When it took the lock (epoch ms). */
  readonly takenAt: number
  readonly token: string
}

export interface LockOptions {
  readonly now?: () => number
  /** Whether a process id is alive (tests). */
  readonly alive?: (pid: number) => boolean
  readonly pid?: number
}

export const LOCK_BUSY: unique symbol = Symbol('lock busy')

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

function readHolder(file: string): LockHolder | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>
    const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null)
    const pid = num(raw.pid)
    const takenAt = num(raw.taken_at)
    if (pid === null || takenAt === null || typeof raw.token !== 'string') return null
    return { pid, processStartedAt: num(raw.process_started_at) ?? 0, takenAt, token: raw.token }
  } catch {
    return null
  }
}

/**
 * The lock in `file`, when no live command holds it: its token (null for an
 * unreadable one old enough, or one already gone); undefined when it is held.
 * An unreadable lock counts as held until it is stale by age.
 */
function staleToken(file: string, options: LockOptions): string | null | undefined {
  const now = options.now?.() ?? Date.now()
  const holder = readHolder(file)
  if (holder === null) {
    try {
      return now - fs.statSync(file).mtimeMs > STALE_AFTER_MS ? null : undefined
    } catch {
      return null
    }
  }
  const ownPid = options.pid ?? process.pid
  if (now - holder.takenAt > STALE_AFTER_MS || holder.pid === ownPid || !(options.alive ?? processAlive)(holder.pid)) return holder.token
  return undefined
}

/**
 * Put the lock in place: EEXIST when another one is there. A hard link a
 * filesystem refuses, whatever it calls it (EPERM, ENOTSUP, or EISDIR from
 * libuv on FAT, exFAT or SMB), falls back to the exclusive create, written at
 * once: the draft's write already showed the directory takes files.
 */
function placeLock(draft: string, file: string, body: string): void {
  try {
    fs.linkSync(draft, file)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') throw err
    const fd = fs.openSync(file, 'wx', 0o600)
    try {
      fs.writeSync(fd, body)
    } finally {
      fs.closeSync(fd)
    }
  }
}

/** Drafts a killed command left (`signup.lock.<token>.tmp`), once older than any command runs. Never throws. */
function removeStaleDrafts(dir: string, now: number): void {
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) {
    if (!name.startsWith(`${LOCK_FILE}.`) || !name.endsWith('.tmp')) continue
    const file = path.join(dir, name)
    try {
      if (now - fs.statSync(file).mtimeMs > STALE_AFTER_MS) fs.unlinkSync(file)
    } catch {
      // gone already, or not ours to remove
    }
  }
}

/** Take the lock: the token, or LOCK_BUSY when a live command holds it. Throws when the directory cannot be written. */
export function acquireSignupLock(dir: string, options: LockOptions = {}): string | typeof LOCK_BUSY {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, LOCK_FILE)
  const now = options.now?.() ?? Date.now()
  const pid = options.pid ?? process.pid
  const token = randomBytes(8).toString('hex')
  const body = `${JSON.stringify({ pid, process_started_at: Math.round(Date.now() - process.uptime() * 1000), taken_at: now, token })}\n`
  removeStaleDrafts(dir, now)
  // Written whole to a file of its own, then linked into place (a hard link fails when the lock exists, like O_EXCL):
  // the lock is never seen half-written, so an unreadable one is only ever a damaged one.
  const draft = path.join(dir, `${LOCK_FILE}.${token}.tmp`)
  fs.writeFileSync(draft, body, { mode: 0o600, flag: 'wx' })
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        placeLock(draft, file, body)
        return token
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err
        const stale = staleToken(file, options)
        if (stale === undefined) return LOCK_BUSY
        // Removed only while it is still the lock judged stale: another command may have taken it over meanwhile.
        const current = readHolder(file)
        if (stale === null ? current === null : current?.token === stale) {
          try {
            fs.unlinkSync(file)
          } catch {
            // already gone; the next try says
          }
        }
      }
    }
    return LOCK_BUSY
  } finally {
    try {
      fs.unlinkSync(draft)
    } catch {
      // the link keeps the lock; only the draft's name goes
    }
  }
}

/** Give the lock back, only while it is still ours. Never throws. */
export function releaseSignupLock(dir: string, token: string): void {
  const file = path.join(dir, LOCK_FILE)
  if (readHolder(file)?.token !== token) return
  try {
    fs.unlinkSync(file)
  } catch {
    // already gone
  }
}

/** Run `fn` holding the lock; LOCK_BUSY when another live command holds it. */
export async function withSignupLock<T>(dir: string, fn: () => Promise<T>, options: LockOptions = {}): Promise<T | typeof LOCK_BUSY> {
  const token = acquireSignupLock(dir, options)
  if (token === LOCK_BUSY) return LOCK_BUSY
  try {
    return await fn()
  } finally {
    releaseSignupLock(dir, token)
  }
}
