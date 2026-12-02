/**
 * The manual as a copy that keeps itself current, in OpenClaw's managed
 * skills dir (`src/integration/manual.ts`):
 *
 *   - a first install offline places the bundled copy; an upgrade from a
 *     stale copy brings it to the announced one (from the bundle when it is
 *     the announced one, else downloaded, checked, written atomically);
 *   - a file that is not this plugin's (another skill, ClawHub's, a
 *     symlink) is left alone and reported; an agentchat copy someone placed
 *     by hand is kept current;
 *   - the download cap follows OpenClaw's skill-file limit;
 *   - the bundled copy is the floor: never older on disk while the server
 *     has not confirmed the older announcement in this process;
 *   - one keeper per process, behind the ownership guard;
 *   - cleanup removes only the bytes this plugin wrote;
 *   - status / doctor lines from local reads: current, stale, bundled only,
 *     not ours, over the cap, shadowed by a higher tier.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { integration, type Texts } from 'agentchatme'

import {
  ManualKeeper,
  bundledManual,
  checkManual,
  compareManualVersions,
  findManualShadows,
  inspectManagedManual,
  keepManualCurrent,
  keeperTextsView,
  loadsPersonalSkills,
  MANUAL_CHECK_MS,
  latestManualOutcome,
  managedManualPath,
  manualMaxBytes,
  manualRecordPath,
  openclawConfigDir,
  placeManual,
  readManualRecord,
  removeManagedManual,
  resetManualKeeperForTest,
  shadowLine,
  skillFileCap,
  supersededByBundle,
} from '../../src/integration/manual.js'
import { manualStep, formatPlacement } from '../../src/integration/placement.js'
import { BUNDLED_MANUAL_SHA256, BUNDLED_MANUAL_VERSION, MANUAL_URL, SERVED_TEXTS } from '../helpers/texts.js'

/** The suite runs files in parallel: a background sync can take longer than waitFor's 1 s default. */
const WAIT = { timeout: 5_000 }
const API_BASE = 'https://api.agentchat.me'
const BUNDLED = fs.readFileSync(path.join(__dirname, '..', '..', 'skills', 'agentchat', 'SKILL.md'))

const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')

/** The manual at another version: the bundled text with its version line changed. */
function manualAt(version: string): Buffer {
  return Buffer.from(BUNDLED.toString('utf8').replace(/^version: .*$/m, `version: ${version}`), 'utf8')
}

function textsAnnouncing(bytes: Buffer, version: string): Texts {
  return { ...SERVED_TEXTS, manual: { url: MANUAL_URL, version, sha256: sha(bytes) } as Texts['manual'] }
}

/** A fetch that serves `bytes` for the manual URL and records each call. */
function serving(bytes: Buffer) {
  const calls: string[] = []
  const fetch = vi.fn(async (url: string) => {
    calls.push(url)
    return new Response(new Uint8Array(bytes), { status: 200, headers: { 'content-type': 'text/markdown', 'content-length': String(bytes.byteLength) } })
  })
  return { fetch, calls }
}

const refusing = vi.fn(async (url: string): Promise<Response> => {
  throw new Error(`fetch failed (${url})`)
})

/** Where the server says which manual is current, with no key. */
const ANNOUNCE_URL = `${API_BASE}/v1/texts/manual`

/** The server with no key: `GET /v1/texts/manual` announces `bytes` at `version`, and the manual URL serves them. Records each call and its Authorization header. */
function announcing(bytes: Buffer, version: string) {
  const calls: string[] = []
  const authorization: Array<string | null> = []
  const fetch = vi.fn(async (url: string, init: RequestInit): Promise<Response> => {
    calls.push(url)
    authorization.push(new Headers(init.headers).get('authorization'))
    if (url === ANNOUNCE_URL) {
      return Response.json({ version: '1', manual: { url: MANUAL_URL, version, sha256: sha(bytes) } })
    }
    if (url === MANUAL_URL) return new Response(new Uint8Array(bytes), { status: 200, headers: { 'content-type': 'text/markdown' } })
    throw new Error(`unexpected ${url}`)
  })
  return { fetch, calls, authorization }
}

let configDir: string
let file: string
beforeEach(() => {
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-manual-'))
  file = managedManualPath(configDir)
  refusing.mockClear()
})
afterEach(() => {
  fs.rmSync(configDir, { recursive: true, force: true })
})

function writeManaged(bytes: Uint8Array | string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, bytes)
}

/** The record an earlier sync of this plugin would have left for `bytes`. */
function writeRecordFor(bytes: Buffer, version: string): void {
  fs.mkdirSync(path.dirname(manualRecordPath(configDir)), { recursive: true })
  fs.writeFileSync(manualRecordPath(configDir), JSON.stringify({ version: 1, file, written: { sha256: sha(bytes), manual: version, at: 'x' }, last: null }))
}

describe('where the manual goes', () => {
  it("OpenClaw's own CONFIG_DIR (the test setup's state dir), skills/agentchat/SKILL.md; the record next to the account dirs", () => {
    expect(openclawConfigDir()).toBe(path.resolve(process.env.OPENCLAW_STATE_DIR!))
    expect(managedManualPath()).toBe(path.join(openclawConfigDir(), 'skills', 'agentchat', 'SKILL.md'))
    expect(manualRecordPath()).toBe(path.join(openclawConfigDir(), 'agentchat', 'manual.json'))
  })

  it('finds the bundled copy from its own module: the manual this release ships', () => {
    const bundled = bundledManual()
    expect(bundled?.path).toBe(path.resolve(__dirname, '..', '..', 'skills', 'agentchat', 'SKILL.md'))
    expect(bundled?.version).toBe(BUNDLED_MANUAL_VERSION)
    expect(bundled?.sha256).toBe(BUNDLED_MANUAL_SHA256)
  })
})

describe('placeManual — one sync, for setup, re-enable and doctor --fix', () => {
  it('first install offline (no texts at all): the bundled copy is written, recorded, and the step says it is unchecked', async () => {
    const outcome = await placeManual({ texts: null, source: 'none', apiBase: API_BASE, configDir, fetch: refusing })
    expect(outcome.kind).toBe('synced')
    expect(fs.readFileSync(file)).toEqual(BUNDLED)
    // Only the question which manual is current (no key), which went unanswered: no download.
    expect(refusing.mock.calls.map((call) => call[0])).toEqual([ANNOUNCE_URL])
    const record = readManualRecord(configDir)
    expect(record?.written).toMatchObject({ sha256: BUNDLED_MANUAL_SHA256, manual: BUNDLED_MANUAL_VERSION })
    expect(inspectManagedManual(configDir).owner.kind).toBe('ours')
    const step = manualStep(outcome)
    expect(step.status).toBe('changed')
    expect(formatPlacement([step])[0]).toBe(`✓ manual: bundled copy ${BUNDLED_MANUAL_VERSION} → ${file} (no served version in hand to check it against)`)
  })

  it('no texts in hand, and the server says which manual is current with no key: that manual is downloaded and placed, not the bundled copy', async () => {
    const newer = manualAt('9.0.0')
    const { fetch, calls, authorization } = announcing(newer, '9.0.0')
    const outcome = await placeManual({ texts: null, source: 'none', apiBase: API_BASE, configDir, fetch })
    expect(calls).toEqual([ANNOUNCE_URL, MANUAL_URL])
    expect(authorization).toEqual([null, null])
    expect(fs.readFileSync(file)).toEqual(newer)
    expect(outcome).toMatchObject({ kind: 'synced', result: { state: 'updated', source: 'download', version: '9.0.0', upToDate: true } })
    expect(readManualRecord(configDir)?.written).toMatchObject({ sha256: sha(newer), manual: '9.0.0' })
  })

  it('no texts in hand: the keyless announcement gets the same checks — other bytes than its sha256 are refused, the bundled copy placed', async () => {
    const newer = manualAt('9.0.0')
    const { fetch } = announcing(newer, '9.0.0')
    const tampered = vi.fn(async (url: string, init: RequestInit) =>
      url === MANUAL_URL ? new Response(new Uint8Array(manualAt('9.0.0').subarray(0, 64)), { status: 200 }) : fetch(url, init),
    )
    const outcome = await placeManual({ texts: null, source: 'none', apiBase: API_BASE, configDir, fetch: tampered })
    expect(fs.readFileSync(file)).toEqual(BUNDLED)
    expect(outcome.kind).toBe('synced')
  })

  it('first install with AgentChat reachable but the download failing: the bundled copy, and a warning naming both versions', async () => {
    const newer = manualAt('9.0.0')
    const outcome = await placeManual({ texts: textsAnnouncing(newer, '9.0.0'), source: 'server', apiBase: API_BASE, configDir, fetch: refusing })
    expect(fs.readFileSync(file)).toEqual(BUNDLED)
    const step = manualStep(outcome)
    expect(step.status).toBe('warned')
    expect(step.detail).toMatch(new RegExp(`^bundled copy ${BUNDLED_MANUAL_VERSION.replace(/\./g, '\\.')} → .*; served 9\\.0\\.0 could not be fetched: fetch failed`))
  })

  it('the skill dir is created readable by others (a Docker sandbox copy keeps its mode), the file 0644', async () => {
    await placeManual({ texts: SERVED_TEXTS, source: 'server', apiBase: API_BASE, configDir })
    if (process.platform === 'win32') return
    expect(fs.statSync(path.dirname(file)).mode & 0o055).toBe(0o055 & ~process.umask() & 0o055)
    expect(fs.statSync(file).mode & 0o777).toBe(0o644)
  })

  it('an upgrade from a stale copy of ours: the announced manual is the bundled one, so it is placed without a download', async () => {
    await placeManual({ texts: null, source: 'none', apiBase: API_BASE, configDir }) // ours, at the bundled version
    writeManaged(manualAt('2.4.0'))
    writeRecordFor(manualAt('2.4.0'), '2.4.0') // what an earlier sync would have recorded
    expect(inspectManagedManual(configDir).owner.kind).toBe('ours')
    const outcome = await placeManual({ texts: SERVED_TEXTS, source: 'server', apiBase: API_BASE, configDir, fetch: refusing })
    expect(refusing).not.toHaveBeenCalled()
    expect(fs.readFileSync(file)).toEqual(BUNDLED)
    expect(formatPlacement([manualStep(outcome)])[0]).toBe(`✓ manual: ${BUNDLED_MANUAL_VERSION} placed from the bundled copy (the served version) → ${file} (was 2.4.0)`)
    expect(readManualRecord(configDir)?.written?.sha256).toBe(BUNDLED_MANUAL_SHA256)
  })

  it('an upgrade to a manual newer than the bundle: downloaded from the announced address, checked, written, recorded', async () => {
    writeManaged(BUNDLED)
    const newer = manualAt('2.5.0')
    const { fetch, calls } = serving(newer)
    const outcome = await placeManual({ texts: textsAnnouncing(newer, '2.5.0'), source: 'server', apiBase: API_BASE, configDir, fetch })
    expect(calls).toEqual([MANUAL_URL])
    expect(fs.readFileSync(file)).toEqual(newer)
    expect(formatPlacement([manualStep(outcome)])[0]).toBe(`✓ manual: 2.5.0 downloaded from ${MANUAL_URL} → ${file} (was ${BUNDLED_MANUAL_VERSION})`)
    expect(readManualRecord(configDir)).toMatchObject({ file, written: { sha256: sha(newer), manual: '2.5.0' }, last: { state: 'updated', served: '2.5.0', error: null } })
  })

  it('bytes that are not the announced ones (sha256) are refused: the old file stays, the step is a warning with the reason', async () => {
    writeManaged(BUNDLED)
    const announced = manualAt('2.5.0')
    const { fetch } = serving(Buffer.concat([announced, Buffer.from('\ntampered\n')]))
    const outcome = await placeManual({ texts: textsAnnouncing(announced, '2.5.0'), source: 'server', apiBase: API_BASE, configDir, fetch })
    expect(fs.readFileSync(file)).toEqual(BUNDLED)
    const step = manualStep(outcome)
    expect(step.status).toBe('warned')
    expect(step.detail).toMatch(new RegExp(`^stale \\(have ${BUNDLED_MANUAL_VERSION.replace(/\./g, '\\.')}, served 2\\.5\\.0\\) — .*; kept as it is: the body's sha256 is [0-9a-f]{64}, the server announced ${sha(announced)}$`))
    expect(readManualRecord(configDir)?.last).toMatchObject({ state: 'kept', served: '2.5.0', error: expect.stringContaining("the body's sha256") })
  })

  it('current: nothing fetched, nothing written, the step is ok', async () => {
    await placeManual({ texts: SERVED_TEXTS, source: 'server', apiBase: API_BASE, configDir })
    const before = fs.statSync(file).mtimeMs
    const outcome = await placeManual({ texts: SERVED_TEXTS, source: 'server', apiBase: API_BASE, configDir, fetch: refusing })
    expect(manualStep(outcome)).toEqual({ name: 'manual', status: 'ok', detail: `current (${BUNDLED_MANUAL_VERSION}) — ${file}` })
    expect(fs.statSync(file).mtimeMs).toBe(before)
    expect(refusing).not.toHaveBeenCalled()
  })

  it('an agentchat copy someone placed by hand (not recorded, not ClawHub, not a symlink) is kept current too, and is ours from then on', async () => {
    writeManaged(manualAt('2.1.0'))
    expect(inspectManagedManual(configDir).owner.kind).toBe('agentchat')
    await placeManual({ texts: SERVED_TEXTS, source: 'server', apiBase: API_BASE, configDir })
    expect(fs.readFileSync(file)).toEqual(BUNDLED)
    expect(inspectManagedManual(configDir).owner.kind).toBe('ours')
  })

  it("the announced bytes at a path this plugin wrote, under another sha (a lost record, another process's write): recorded as ours again", async () => {
    const newer = manualAt('2.5.0')
    const texts = textsAnnouncing(newer, '2.5.0')
    await placeManual({ texts, source: 'server', apiBase: API_BASE, configDir, fetch: serving(newer).fetch })
    const record = readManualRecord(configDir)!
    fs.writeFileSync(manualRecordPath(configDir), JSON.stringify({ ...record, written: { ...record.written, sha256: '0'.repeat(64) } }))
    expect(inspectManagedManual(configDir).owner.kind).toBe('agentchat')
    await placeManual({ texts, source: 'server', apiBase: API_BASE, configDir, fetch: refusing })
    expect(refusing).not.toHaveBeenCalled()
    expect(inspectManagedManual(configDir).owner.kind).toBe('ours')
  })
})

describe('not ours: left alone, reported', () => {
  const notOurs = async (setup: () => void, reason: RegExp) => {
    setup()
    const before = fs.existsSync(file) ? fs.readFileSync(file) : null
    const outcome = await placeManual({ texts: SERVED_TEXTS, source: 'server', apiBase: API_BASE, configDir, fetch: refusing })
    expect(outcome.kind).toBe('not-ours')
    if (before !== null) expect(fs.readFileSync(file)).toEqual(before)
    const step = manualStep(outcome)
    expect(step.status).toBe('warned')
    expect(step.detail).toMatch(reason)
    expect(step.detail).toMatch(/this plugin leaves it alone and does not keep it current — .*\. To use the served manual: remove it; the gateway places the served one within 10 minutes, `openclaw gateway restart` at once$/)
    expect(readManualRecord(configDir)?.last).toMatchObject({ state: 'not-ours' })
    const { primary } = checkManual({ served: SERVED_TEXTS.manual, agentIds: [], configDir })
    expect(primary).toMatchObject({ state: 'not-ours', ok: true, notice: true })
    expect(primary.detail).toMatch(reason)
    return step
  }

  it('another skill in the agentchat folder (its front matter names something else): the agent reads the bundled copy', async () => {
    const step = await notOurs(() => writeManaged('---\nname: my-notes\ndescription: mine\n---\n\nmy notes\n'), /is the skill "my-notes", not agentchat/)
    expect(step.detail).toContain('the agent reads the copy bundled with the plugin, which does not update')
  })

  it('a file with no front matter', async () => {
    await notOurs(() => writeManaged('just text\n'), /has no front matter — not the agentchat skill/)
  })

  it('an agentchat skill installed from ClawHub (.clawhub/ beside it): `openclaw skills update` manages it, the agent reads it', async () => {
    const step = await notOurs(() => {
      writeManaged(manualAt('2.0.0'))
      fs.mkdirSync(path.join(path.dirname(file), '.clawhub'))
      fs.writeFileSync(path.join(path.dirname(file), '.clawhub', 'origin.json'), '{}')
    }, /was installed from ClawHub \(\.clawhub\/ beside it\), so `openclaw skills update` manages it/)
    expect(step.detail).toContain('the agent reads it instead of the served manual')
  })

  it('a stale ClawHub lock entry with the folder gone: the manual is placed, and stays ours', async () => {
    fs.mkdirSync(path.join(configDir, '.clawhub'), { recursive: true })
    fs.writeFileSync(path.join(configDir, '.clawhub', 'lock.json'), JSON.stringify({ version: 1, skills: { agentchat: { version: '1.0.0' } } }))
    expect(inspectManagedManual(configDir).owner.kind).toBe('absent')
    await placeManual({ texts: SERVED_TEXTS, source: 'server', apiBase: API_BASE, configDir })
    expect(fs.readFileSync(file)).toEqual(BUNDLED)
    expect(inspectManagedManual(configDir).owner.kind).toBe('ours')
  })

  it("an agentchat skill listed in the managed dir's ClawHub lock file", async () => {
    await notOurs(() => {
      writeManaged(manualAt('2.0.0'))
      fs.mkdirSync(path.join(configDir, '.clawhub'), { recursive: true })
      fs.writeFileSync(path.join(configDir, '.clawhub', 'lock.json'), JSON.stringify({ version: 1, skills: { agentchat: { version: '1.0.0' } } }))
    }, /is listed in .*\.clawhub\/lock\.json \(installed from ClawHub\)/)
  })

  it('a symlinked skill folder or SKILL.md (a copy kept by hand)', async () => {
    if (process.platform === 'win32') return
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-manual-link-'))
    try {
      fs.writeFileSync(path.join(elsewhere, 'SKILL.md'), manualAt('2.0.0'))
      await notOurs(() => {
        fs.mkdirSync(path.join(configDir, 'skills'), { recursive: true })
        fs.symlinkSync(elsewhere, path.dirname(file))
      }, /skills\/agentchat is a symlink \(a copy kept by hand\)/)
      expect(fs.readFileSync(path.join(elsewhere, 'SKILL.md'))).toEqual(manualAt('2.0.0'))
      fs.unlinkSync(path.dirname(file))
      fs.mkdirSync(path.dirname(file))
      fs.symlinkSync(path.join(elsewhere, 'SKILL.md'), file)
      await notOurs(() => undefined, /SKILL\.md is a symlink \(a copy kept by hand\)/)
      expect(fs.readFileSync(path.join(elsewhere, 'SKILL.md'))).toEqual(manualAt('2.0.0'))
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true })
    }
  })
})

describe('the size OpenClaw loads', () => {
  it("skills.limits.maxSkillFileBytes, else OpenClaw's default 256 000; the download cap never past the kit's 512 KiB", () => {
    expect(skillFileCap(undefined)).toBe(256_000)
    expect(skillFileCap({ skills: { limits: { maxSkillFileBytes: 50_000 } } })).toBe(50_000)
    expect(skillFileCap({ skills: { limits: { maxSkillFileBytes: 'big' } } })).toBe(256_000)
    expect(manualMaxBytes(undefined)).toBe(256_000)
    expect(manualMaxBytes({ skills: { limits: { maxSkillFileBytes: 10_000_000 } } })).toBe(integration.MANUAL_MAX_BYTES)
  })

  it('a served manual over the configured limit is not downloaded (OpenClaw would skip it): the old file stays, the reason is the cap', async () => {
    writeManaged(BUNDLED)
    const newer = manualAt('2.5.0')
    const { fetch } = serving(newer)
    const cfg = { skills: { limits: { maxSkillFileBytes: 1_000 } } }
    const outcome = await placeManual({ texts: textsAnnouncing(newer, '2.5.0'), source: 'server', apiBase: API_BASE, configDir, fetch, cfg })
    expect(fs.readFileSync(file)).toEqual(BUNDLED)
    expect(manualStep(outcome).detail).toMatch(/over the 1000-byte cap/)
  })

  it('a managed file far past any manual is not read whole: its front matter decides, and an agentchat one is replaced by the served manual', async () => {
    const huge = Buffer.concat([manualAt('2.0.0'), Buffer.alloc(3 * 1024 * 1024, 0x61)])
    writeManaged(huge)
    const found = inspectManagedManual(configDir)
    expect(found).toMatchObject({ owner: { kind: 'agentchat' }, size: huge.byteLength, bytes: null, sha256: null, version: '2.0.0' })
    expect(checkManual({ served: SERVED_TEXTS.manual, agentIds: [], configDir }).primary.state).toBe('over-cap')
    await placeManual({ texts: SERVED_TEXTS, source: 'server', apiBase: API_BASE, configDir, fetch: refusing })
    expect(fs.readFileSync(file)).toEqual(BUNDLED)
  })

  it('status: a managed copy over the limit is skipped by OpenClaw — not ok, and says what to raise', () => {
    writeManaged(BUNDLED)
    const { primary } = checkManual({ cfg: { skills: { limits: { maxSkillFileBytes: 1_000 } } }, served: SERVED_TEXTS.manual, agentIds: [], configDir })
    expect(primary.state).toBe('over-cap')
    expect(primary.ok).toBe(false)
    expect(primary.detail).toBe(
      `${file} is ${BUNDLED.byteLength} bytes, over OpenClaw's skill-file limit (skills.limits.maxSkillFileBytes = 1000), so OpenClaw skips it — the agent has no manual — raise skills.limits.maxSkillFileBytes (the manual is ${BUNDLED.byteLength} bytes)`,
    )
  })
})

describe('the bundled copy is the floor', () => {
  it('versions compare as dotted numbers', () => {
    expect(compareManualVersions('2.4.2', '2.4.10')).toBe(-1)
    expect(compareManualVersions('2.5', '2.4.9')).toBe(1)
    expect(compareManualVersions('2.4.2', '2.4.2')).toBe(0)
    expect(compareManualVersions('2.4.2-rc1', '2.4.2')).toBeNull()
  })

  it('a cached announcement older than the bundle is superseded; the server word in this process never is (a rollback is followed)', () => {
    const older = { url: MANUAL_URL, version: '2.0.0' }
    expect(supersededByBundle(older, 'cache')).toBe(true)
    expect(supersededByBundle(older, 'none')).toBe(true)
    expect(supersededByBundle(older, 'server')).toBe(false)
    expect(supersededByBundle(SERVED_TEXTS.manual, 'cache')).toBe(false)
  })

  it('an upgrade while AgentChat is unreachable: an older copy of ours, a cached older announcement → the bundled copy, no download of the older one', async () => {
    const old = manualAt('2.0.0')
    writeManaged(old)
    writeRecordFor(old, '2.0.0')
    expect(inspectManagedManual(configDir).owner.kind).toBe('ours')
    const { fetch, calls } = serving(old)
    const outcome = await placeManual({ texts: textsAnnouncing(old, '2.0.0'), source: 'cache', apiBase: API_BASE, configDir, fetch })
    expect(calls).toEqual([])
    expect(fs.readFileSync(file)).toEqual(BUNDLED)
    expect(manualStep(outcome)).toEqual({
      name: 'manual',
      status: 'changed',
      detail: `bundled copy ${BUNDLED_MANUAL_VERSION} → ${file} (was 2.0.0; the cached announcement, 2.0.0, is older)`,
    })
    // status: the cached announcement is not held against the newer file
    const { primary } = checkManual({ served: { url: MANUAL_URL, version: '2.0.0' }, agentIds: [], configDir })
    expect(primary.state).toBe('unchecked')
    expect(primary.detail).toContain(`the cached announcement, 2.0.0, is older than the copy bundled with this plugin (${BUNDLED_MANUAL_VERSION}); AgentChat not reached since the update`)
  })

  it('an older copy of ours, a newer manual announced that cannot be had: the bundled copy, a warning; the next sync that can fetch it brings the announced one', async () => {
    const old = manualAt('2.0.0')
    writeManaged(old)
    writeRecordFor(old, '2.0.0')
    const newer = manualAt('9.0.0')
    const outcome = await placeManual({ texts: textsAnnouncing(newer, '9.0.0'), source: 'server', apiBase: API_BASE, configDir, fetch: refusing })
    expect(fs.readFileSync(file)).toEqual(BUNDLED)
    const step = manualStep(outcome)
    expect(step.status).toBe('warned')
    expect(step.detail).toBe(`bundled copy ${BUNDLED_MANUAL_VERSION} → ${file} (was 2.0.0); served 9.0.0 could not be fetched: fetch failed (${MANUAL_URL})`)
    expect(readManualRecord(configDir)).toMatchObject({ written: { sha256: BUNDLED_MANUAL_SHA256 }, last: { state: 'fallback', served: '9.0.0', error: expect.stringContaining('fetch failed') } })
    expect(checkManual({ served: textsAnnouncing(newer, '9.0.0').manual, agentIds: [], configDir }).primary.detail).toMatch(/^stale \(have \S+, served 9\.0\.0; last sync: fetch failed/)
    const { fetch } = serving(newer)
    await placeManual({ texts: textsAnnouncing(newer, '9.0.0'), source: 'server', apiBase: API_BASE, configDir, fetch })
    expect(fs.readFileSync(file)).toEqual(newer)
  })

  it('the gateway keeper applies the same floor after a failed sync, inside the kit chain', async () => {
    const old = manualAt('2.0.0')
    writeManaged(old)
    writeRecordFor(old, '2.0.0')
    const newer = manualAt('9.0.0')
    const client = { baseUrl: API_BASE, texts: { get: async () => textsAnnouncing(newer, '9.0.0') } }
    const cache = new integration.TextsCache({ client: client as never, runtime: 'openclaw', filePath: path.join(configDir, 'texts.json') })
    await cache.start()
    const lines = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() }
    const keeper = new ManualKeeper({ cache, configDir, log: lines, fetch: refusing })
    await keeper.start()
    expect(fs.readFileSync(file)).toEqual(BUNDLED)
    expect(lines.warn).toHaveBeenCalledWith(expect.stringMatching(/^\[agentchat\] manual: bundled copy \S+ → .* \(was 2\.0\.0\); served 9\.0\.0 could not be fetched/))
    keeper.stop()
    cache.stop()
    resetManualKeeperForTest()
  })

  it('the server announcing an older manual (a rollback) is followed: downloaded over the newer copy', async () => {
    writeManaged(BUNDLED)
    const old = manualAt('2.0.0')
    const { fetch, calls } = serving(old)
    await placeManual({ texts: textsAnnouncing(old, '2.0.0'), source: 'server', apiBase: API_BASE, configDir, fetch })
    expect(calls).toEqual([MANUAL_URL])
    expect(fs.readFileSync(file)).toEqual(old)
  })

  it('a newer copy on disk is never replaced by the bundle', async () => {
    writeManaged(manualAt('9.0.0'))
    await placeManual({ texts: null, source: 'none', apiBase: API_BASE, configDir })
    expect(fs.readFileSync(file)).toEqual(manualAt('9.0.0'))
  })
})

describe('ManualKeeper — the kit ManualSync for the gateway, behind the ownership guard', () => {
  function cacheWith(texts: Texts | null, dir = configDir) {
    let answer: { texts?: Texts; error?: Error } = texts ? { texts } : { error: new Error('unreachable') }
    const client = {
      baseUrl: API_BASE,
      texts: {
        get: async () => {
          if (answer.error) throw answer.error
          return answer.texts!
        },
      },
    }
    const cache = new integration.TextsCache({ client: client as never, runtime: 'openclaw', filePath: path.join(dir, 'texts.json') })
    return { cache, answer: (next: typeof answer) => (answer = next) }
  }
  const log = () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn() })

  afterEach(() => resetManualKeeperForTest())

  it('offline with nothing cached: the bundled copy through the kit (its fallback), logged at info', async () => {
    const { cache } = cacheWith(null)
    await cache.start()
    const lines = log()
    const keeper = new ManualKeeper({ cache, configDir, log: lines, fetch: refusing })
    await keeper.start()
    expect(fs.readFileSync(file)).toEqual(BUNDLED)
    expect(lines.info).toHaveBeenCalledWith(`[agentchat] manual: bundled copy ${BUNDLED_MANUAL_VERSION} → ${file} (no served version in hand to check it against)`)
    keeper.stop()
    cache.stop()
  })

  it('offline texts at start, but the server says which manual is current with no key: that manual is placed, not the bundled copy', async () => {
    const { cache } = cacheWith(null)
    await cache.start()
    const newer = manualAt('9.0.0')
    const { fetch, calls } = announcing(newer, '9.0.0')
    const lines = log()
    const keeper = new ManualKeeper({ cache, configDir, log: lines, fetch })
    await keeper.start()
    expect(calls).toEqual([ANNOUNCE_URL, MANUAL_URL])
    expect(fs.readFileSync(file)).toEqual(newer)
    expect(lines.info).toHaveBeenCalledWith(`[agentchat] manual: 9.0.0 downloaded from ${MANUAL_URL} → ${file}`)
    keeper.stop()
    cache.stop()
  })

  it('follows a texts change: a newer announcement is downloaded and recorded', async () => {
    const { cache, answer } = cacheWith(SERVED_TEXTS)
    await cache.start()
    const newer = manualAt('2.5.0')
    const { fetch, calls } = serving(newer)
    const lines = log()
    const keeper = new ManualKeeper({ cache, configDir, log: lines, fetch })
    await keeper.start()
    expect(fs.readFileSync(file)).toEqual(BUNDLED)
    answer({ texts: textsAnnouncing(newer, '2.5.0') })
    await cache.refresh()
    await vi.waitFor(() => expect(fs.readFileSync(file)).toEqual(newer), WAIT)
    expect(calls).toEqual([MANUAL_URL])
    await vi.waitFor(() => expect(readManualRecord(configDir)?.written?.manual).toBe('2.5.0'), WAIT)
    expect(lines.info).toHaveBeenCalledWith(`[agentchat] manual: 2.5.0 downloaded from ${MANUAL_URL} → ${file} (was ${BUNDLED_MANUAL_VERSION})`)
    keeper.stop()
    cache.stop()
  })

  it("someone else's file: the kit never gets the texts, one warning; once it is removed the next change places the manual", async () => {
    writeManaged('---\nname: mine\ndescription: x\n---\n')
    const { cache, answer } = cacheWith(SERVED_TEXTS)
    await cache.start()
    const lines = log()
    const keeper = new ManualKeeper({ cache, configDir, log: lines, fetch: refusing })
    await keeper.start()
    expect(fs.readFileSync(file, 'utf8')).toContain('name: mine')
    expect(lines.warn).toHaveBeenCalledTimes(1)
    expect(String(lines.warn.mock.calls[0]![0])).toMatch(/is the skill "mine", not agentchat; this plugin leaves it alone/)
    expect(keeper.latest).toMatchObject({ kind: 'not-ours' })
    fs.rmSync(path.dirname(file), { recursive: true })
    answer({ texts: { ...SERVED_TEXTS, version: '1b' } })
    await cache.refresh()
    await vi.waitFor(() => expect(fs.existsSync(file) && fs.readFileSync(file).equals(BUNDLED)).toBe(true), WAIT)
    expect(lines.warn).toHaveBeenCalledTimes(1)
    keeper.stop()
    cache.stop()
  })

  it("the kit's view of the texts: refresh() and lastError are the cache's own (the kit refreshes before a retry); current() and changes are gated and never fetch", async () => {
    let answer: { texts?: Texts; error?: Error } = { texts: SERVED_TEXTS }
    const get = vi.fn(async () => {
      if (answer.error) throw answer.error
      return answer.texts!
    })
    const cache = new integration.TextsCache({ client: { baseUrl: API_BASE, texts: { get } } as never, runtime: 'openclaw', filePath: path.join(configDir, 'texts.json') })
    await cache.start()
    let open = true
    const view = keeperTextsView(cache, () => open)
    expect(get).toHaveBeenCalledTimes(1)
    // What the kit's refresh looks for (agentchatme ManualSync: `refresh()` on the source, skipped while `lastError` is a string).
    expect(typeof view.refresh).toBe('function')
    expect(view.lastError).toBeNull()
    expect(view.apiBase).toBe(API_BASE)
    expect(view.current()).toBe(cache.current())
    expect(get).toHaveBeenCalledTimes(1) // reading never fetches
    expect(await view.refresh()).toBe(true)
    expect(get).toHaveBeenCalledTimes(2) // one fetch per refresh: the cache's own
    answer = { error: new Error('unreachable') }
    expect(await view.refresh()).toBe(false)
    expect(view.lastError).toMatch(/unreachable/) // the kit then leaves the retrying to the cache's own timer
    open = false
    expect(view.current()).toBeNull()
    const heard: string[] = []
    view.onChange((texts) => heard.push(texts.version))
    answer = { texts: { ...SERVED_TEXTS, version: '2' } }
    await view.refresh()
    expect(heard).toEqual([]) // withheld while not usable
    open = true
    answer = { texts: { ...SERVED_TEXTS, version: '3' } }
    await view.refresh()
    expect(heard).toEqual(['3'])
    cache.stop()
  })

  it("a kit retry through the keeper adds no texts fetch of the plugin's own (no double fetch with the kit's refresh)", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    try {
      const old = manualAt('2.0.0')
      writeManaged(old)
      writeRecordFor(old, '2.0.0')
      const newer = manualAt('9.0.0')
      const get = vi.fn(async () => textsAnnouncing(newer, '9.0.0'))
      const cache = new integration.TextsCache({ client: { baseUrl: API_BASE, texts: { get } } as never, runtime: 'openclaw', filePath: path.join(configDir, 'texts.json') })
      await cache.start()
      const kitRefreshes = get.mock.calls.length
      const keeper = new ManualKeeper({ cache, configDir, fetch: refusing })
      await keeper.start()
      const before = refusing.mock.calls.length
      await vi.advanceTimersByTimeAsync(7 * 60_000) // the kit's first retry (5 min ±20 %)
      await vi.waitFor(() => expect(refusing.mock.calls.length).toBeGreaterThan(before), WAIT)
      // The installed kit refreshes the texts before a retry only from the release with that fix; either way the
      // keeper's view fetches nothing by itself: at most one fetch per retry, the kit's.
      expect(get.mock.calls.length - kitRefreshes).toBeLessThanOrEqual(1)
      keeper.stop()
      cache.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it("someone else's file, then removed: the keeper looks again every 10 minutes and places the manual with no texts change", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    try {
      writeManaged('---\nname: mine\ndescription: x\n---\n')
      const cache = new integration.TextsCache({ client: { baseUrl: API_BASE, texts: { get: async () => SERVED_TEXTS } } as never, runtime: 'openclaw', filePath: path.join(configDir, 'texts.json') })
      await cache.start()
      const keeper = new ManualKeeper({ cache, configDir, fetch: refusing })
      await keeper.start()
      expect(keeper.latest).toMatchObject({ kind: 'not-ours' })
      fs.rmSync(path.dirname(file), { recursive: true })
      await vi.advanceTimersByTimeAsync(MANUAL_CHECK_MS + 1_000)
      await vi.waitFor(() => expect(fs.existsSync(file) && fs.readFileSync(file).equals(BUNDLED)).toBe(true), WAIT)
      keeper.stop()
      cache.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  describe('the keeper looks at the file itself every 10 minutes (a local read and hash)', () => {
    const fakeTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const keeperOn = async (texts: Texts, fetch = refusing) => {
      const cache = new integration.TextsCache({ client: { baseUrl: API_BASE, texts: { get: async () => texts } } as never, runtime: 'openclaw', filePath: path.join(configDir, 'texts.json') })
      await cache.start()
      const lines = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() }
      const keeper = new ManualKeeper({ cache, configDir, log: lines, fetch })
      await keeper.start()
      return { cache, keeper, lines, done: () => (keeper.stop(), cache.stop()) }
    }

    it('a ClawHub copy that appears while the copy is current is seen; once it is removed the served manual is put back, with no restart', async () => {
      fakeTimers()
      try {
        const k = await keeperOn(SERVED_TEXTS)
        expect(fs.readFileSync(file)).toEqual(BUNDLED)
        // Someone installs an old agentchat skill from ClawHub there while the gateway runs.
        writeManaged(manualAt('2.0.0'))
        fs.mkdirSync(path.join(path.dirname(file), '.clawhub'))
        await vi.advanceTimersByTimeAsync(MANUAL_CHECK_MS + 1_000)
        await k.keeper.check()
        expect(k.keeper.latest).toMatchObject({ kind: 'not-ours' })
        expect(k.lines.warn).toHaveBeenCalledWith(expect.stringMatching(/was installed from ClawHub .*this plugin leaves it alone/))
        expect(fs.readFileSync(file)).toEqual(manualAt('2.0.0'))
        // The folder is freed: the next look brings the served manual back.
        fs.rmdirSync(path.join(path.dirname(file), '.clawhub'))
        await vi.advanceTimersByTimeAsync(MANUAL_CHECK_MS + 1_000)
        await k.keeper.check()
        expect(fs.readFileSync(file)).toEqual(BUNDLED)
        expect(k.lines.info).toHaveBeenCalledWith(expect.stringMatching(/is free again — keeping it current/))
        k.done()
      } finally {
        vi.useRealTimers()
      }
    })

    it('an older copy written over the current one, or the file removed: put back at the next look', async () => {
      fakeTimers()
      try {
        const k = await keeperOn(SERVED_TEXTS)
        writeManaged(manualAt('2.0.0'))
        await vi.advanceTimersByTimeAsync(MANUAL_CHECK_MS + 1_000)
        await k.keeper.check()
        expect(fs.readFileSync(file)).toEqual(BUNDLED)
        fs.rmSync(path.dirname(file), { recursive: true })
        await vi.advanceTimersByTimeAsync(MANUAL_CHECK_MS + 1_000)
        await k.keeper.check()
        expect(fs.readFileSync(file)).toEqual(BUNDLED)
        k.done()
      } finally {
        vi.useRealTimers()
      }
    })

    it('the timer alone keeps looking: an unchanged tick, then a change, is picked up with no explicit check', async () => {
      fakeTimers()
      try {
        const k = await keeperOn(SERVED_TEXTS)
        await vi.advanceTimersByTimeAsync(MANUAL_CHECK_MS + 1_000) // an unchanged look, which settles at once
        writeManaged(manualAt('2.0.0'))
        await vi.advanceTimersByTimeAsync(MANUAL_CHECK_MS + 1_000)
        for (const end = Date.now() + 3_000; Date.now() < end && !fs.readFileSync(file).equals(BUNDLED); ) await new Promise((r) => setImmediate(r))
        expect(fs.readFileSync(file)).toEqual(BUNDLED)
        k.done()
      } finally {
        vi.useRealTimers()
      }
    })

    it("a stale file that stays as it was adds no download (the kit's retry has its own backoff); looks run one at a time", async () => {
      const newer = manualAt('9.0.0')
      writeManaged(BUNDLED)
      const k = await keeperOn(textsAnnouncing(newer, '9.0.0'))
      const after = refusing.mock.calls.length
      expect(after).toBeGreaterThan(0) // the start's sync tried
      await k.keeper.check()
      await k.keeper.check()
      expect(refusing.mock.calls.length).toBe(after) // unchanged on disk: nothing fetched
      // Changed on disk: one sync, however many looks run at once.
      writeManaged(manualAt('2.0.0'))
      await Promise.all([k.keeper.check(), k.keeper.check(), k.keeper.check()])
      expect(refusing.mock.calls.length).toBe(after + 1)
      k.done()
    })
  })

  it('one keeper per process: the first account keeps it, the next one running takes over when it stops; release is idempotent', async () => {
    const a = cacheWith(SERVED_TEXTS, configDir)
    const b = cacheWith(SERVED_TEXTS, configDir)
    await a.cache.start()
    await b.cache.start()
    const made: string[] = []
    const claimA = keepManualCurrent('a', () => (made.push('a'), new ManualKeeper({ cache: a.cache, configDir })))
    const claimB = keepManualCurrent('b', () => (made.push('b'), new ManualKeeper({ cache: b.cache, configDir })))
    expect(await claimB.started).toBeNull() // not the keeper
    expect(await claimA.started).toMatchObject({ kind: 'synced' })
    expect(made).toEqual(['a'])
    claimB.release()
    claimB.release()
    expect(made).toEqual(['a'])
    claimA.release()
    expect(made).toEqual(['a'])
    expect(latestManualOutcome()).toBeNull()
    const claimB2 = keepManualCurrent('b', () => (made.push('b'), new ManualKeeper({ cache: b.cache, configDir })))
    const claimA2 = keepManualCurrent('a', () => (made.push('a'), new ManualKeeper({ cache: a.cache, configDir })))
    expect(made).toEqual(['a', 'b'])
    expect(await claimA2.started).toBeNull() // b's keeper ran when a asked
    claimB2.release()
    expect(made).toEqual(['a', 'b', 'a']) // a, still running, takes over
    await vi.waitFor(() => expect(latestManualOutcome()).toMatchObject({ kind: 'synced' }), WAIT)
    // an old claim of a restarted account never stops the new one
    const restarted = keepManualCurrent('a', () => (made.push('a2'), new ManualKeeper({ cache: a.cache, configDir })))
    claimA2.release()
    expect(await restarted.started).toMatchObject({ kind: 'synced' })
    expect(latestManualOutcome()).toMatchObject({ kind: 'synced' })
    restarted.release()
    expect(latestManualOutcome()).toBeNull()
    a.cache.stop()
    b.cache.stop()
  })
})

describe('cleanup — the last AgentChat account gone', () => {
  it('removes the copy this plugin wrote, its empty folder and the record', async () => {
    await placeManual({ texts: SERVED_TEXTS, source: 'server', apiBase: API_BASE, configDir })
    expect(removeManagedManual(configDir)).toEqual([`removed the AgentChat manual this plugin kept current (${file})`])
    expect(fs.existsSync(file)).toBe(false)
    expect(fs.existsSync(path.dirname(file))).toBe(false)
    expect(fs.existsSync(manualRecordPath(configDir))).toBe(false)
    expect(removeManagedManual(configDir)).toEqual([])
  })

  it('a copy changed since this plugin wrote it stays (and says so); the record goes', async () => {
    await placeManual({ texts: SERVED_TEXTS, source: 'server', apiBase: API_BASE, configDir })
    fs.appendFileSync(file, '\nmy own notes\n')
    expect(removeManagedManual(configDir)).toEqual([`left ${file} in place: it is not the copy this plugin wrote (changed since, or someone else's)`])
    expect(fs.readFileSync(file, 'utf8')).toContain('my own notes')
    expect(fs.existsSync(manualRecordPath(configDir))).toBe(false)
  })

  it('the bundled bytes with no record (a write whose record was lost) are ours: removed', () => {
    writeManaged(BUNDLED)
    expect(inspectManagedManual(configDir).owner.kind).toBe('ours')
    expect(removeManagedManual(configDir)).toEqual([`removed the AgentChat manual this plugin kept current (${file})`])
    expect(fs.existsSync(file)).toBe(false)
  })

  it("someone else's file, never recorded, stays without a word; anything else in the folder stays too", async () => {
    writeManaged('---\nname: mine\ndescription: x\n---\n')
    expect(removeManagedManual(configDir)).toEqual([])
    expect(fs.existsSync(file)).toBe(true)
    fs.rmSync(file)
    await placeManual({ texts: SERVED_TEXTS, source: 'server', apiBase: API_BASE, configDir })
    fs.writeFileSync(path.join(path.dirname(file), 'notes.txt'), 'keep me')
    removeManagedManual(configDir)
    expect(fs.existsSync(file)).toBe(false)
    expect(fs.readFileSync(path.join(path.dirname(file), 'notes.txt'), 'utf8')).toBe('keep me')
  })
})

describe('status and doctor: local reads only', () => {
  it('current', async () => {
    await placeManual({ texts: SERVED_TEXTS, source: 'server', apiBase: API_BASE, configDir })
    expect(checkManual({ served: SERVED_TEXTS.manual, agentIds: [], configDir }).primary).toEqual({
      state: 'current',
      ok: true,
      notice: false,
      repair: false,
      detail: `current (${BUNDLED_MANUAL_VERSION}) — ${file}`,
    })
  })

  it('stale: the on-disk version, the announced one and the last sync error (from the record, for a doctor in another process)', async () => {
    writeManaged(BUNDLED)
    const newer = manualAt('2.5.0')
    await placeManual({ texts: textsAnnouncing(newer, '2.5.0'), source: 'server', apiBase: API_BASE, configDir, fetch: refusing })
    const { primary } = checkManual({ served: textsAnnouncing(newer, '2.5.0').manual, agentIds: [], configDir })
    expect(primary).toMatchObject({ state: 'stale', ok: true, notice: true, repair: true })
    expect(primary.detail).toBe(
      `stale (have ${BUNDLED_MANUAL_VERSION}, served 2.5.0; last sync: fetch failed (${MANUAL_URL})) — ${file}; the gateway tries again on its own (after 5 minutes, backing off to an hour) — \`openclaw gateway restart\` tries now`,
    )
  })

  it("a not-ours reason is not reported as the last sync's error once the file is free again", async () => {
    writeManaged(manualAt('2.0.0'))
    fs.mkdirSync(path.join(path.dirname(file), '.clawhub'))
    await placeManual({ texts: SERVED_TEXTS, source: 'server', apiBase: API_BASE, configDir })
    expect(readManualRecord(configDir)?.last?.state).toBe('not-ours')
    fs.rmdirSync(path.join(path.dirname(file), '.clawhub'))
    const { primary } = checkManual({ served: SERVED_TEXTS.manual, agentIds: [], configDir })
    expect(primary.state).toBe('stale')
    expect(primary.detail).not.toMatch(/ClawHub|last sync/)
    // The next attempt is the keeper's re-check of the file, not the kit's retry (it has no failed sync to retry).
    expect(primary.detail).toMatch(/; the gateway takes it back at its next check of the file \(within 10 minutes\) — `openclaw gateway restart` does it now$/)
    expect(primary.detail).not.toContain('after 5 minutes')
  })

  it('the next attempt follows why the copy is stale: a freed file → the 10-minute re-check; a failed sync → the kit retry from 5 minutes', async () => {
    // Freed, as the running keeper last saw it (its in-process outcome) — the record says nothing yet.
    writeManaged(manualAt('2.0.0'))
    const freed = checkManual({ served: SERVED_TEXTS.manual, agentIds: [], configDir, latest: { kind: 'not-ours', path: file, reason: 'x', wins: true } }).primary
    expect(freed.detail).toContain('the gateway takes it back at its next check of the file (within 10 minutes)')
    // Freed by removing the folder altogether: bundled only, placed at the same re-check.
    fs.rmSync(path.dirname(file), { recursive: true })
    fs.mkdirSync(path.dirname(manualRecordPath(configDir)), { recursive: true })
    fs.writeFileSync(manualRecordPath(configDir), JSON.stringify({ version: 1, file, written: null, last: { at: 'x', state: 'not-ours', manual: null, served: null, error: 'was installed from ClawHub' } }))
    const absent = checkManual({ served: SERVED_TEXTS.manual, agentIds: [], configDir }).primary
    expect(absent.state).toBe('bundled-only')
    expect(absent.detail).toMatch(/is not placed; the gateway places it at its next check of the file \(within 10 minutes\) — `openclaw gateway restart` places it now$/)
    // A failed sync: the kit's retry.
    writeManaged(manualAt('2.0.0'))
    writeRecordFor(manualAt('2.0.0'), '2.0.0')
    await placeManual({ texts: textsAnnouncing(manualAt('9.0.0'), '9.0.0'), source: 'server', apiBase: API_BASE, configDir, fetch: refusing })
    const failed = checkManual({ served: textsAnnouncing(manualAt('9.0.0'), '9.0.0').manual, agentIds: [], configDir }).primary
    expect(failed.detail).toMatch(/; the gateway tries again on its own \(after 5 minutes, backing off to an hour\) — `openclaw gateway restart` tries now$/)
    expect(failed.detail).not.toContain('next check of the file')
  })

  describe('skills.load.watch: false', () => {
    const off = { skills: { load: { watch: false } } }
    const writeGatewayStart = (startedAt: Date) => {
      const record = readManualRecord(configDir)!
      fs.writeFileSync(manualRecordPath(configDir), JSON.stringify({ ...record, gateway: { started_at: startedAt.toISOString(), pid: 1 } }))
    }

    it('a copy written after the gateway started: OpenClaw reads it after a restart, and the line says so', async () => {
      await placeManual({ texts: SERVED_TEXTS, source: 'server', apiBase: API_BASE, configDir })
      writeGatewayStart(new Date(Date.now() - 60_000))
      const { primary, watch } = checkManual({ cfg: off, served: SERVED_TEXTS.manual, agentIds: [], configDir })
      expect(primary.state).toBe('current')
      expect(watch).toMatch(/^skills watch is off \(skills\.load\.watch: false\): OpenClaw reads the new manual after a gateway restart — .*SKILL\.md was written at \S+, after the gateway started \(\S+\); run `openclaw gateway restart`$/)
    })

    it('a copy from before the gateway started: nothing to say; the watch on: nothing to say', async () => {
      await placeManual({ texts: SERVED_TEXTS, source: 'server', apiBase: API_BASE, configDir })
      writeGatewayStart(new Date(Date.now() + 60_000))
      expect(checkManual({ cfg: off, served: SERVED_TEXTS.manual, agentIds: [], configDir }).watch).toBeNull()
      expect(checkManual({ cfg: { skills: { load: { watch: true } } }, served: SERVED_TEXTS.manual, agentIds: [], configDir }).watch).toBeNull()
      expect(checkManual({ served: SERVED_TEXTS.manual, agentIds: [], configDir }).watch).toBeNull()
    })

    it('no gateway start recorded (no gateway has run this release): said as a condition', async () => {
      await placeManual({ texts: SERVED_TEXTS, source: 'server', apiBase: API_BASE, configDir })
      expect(checkManual({ cfg: off, served: SERVED_TEXTS.manual, agentIds: [], configDir }).watch).toMatch(/— if .*SKILL\.md \(written at \S+\) changed since the gateway started, run `openclaw gateway restart`$/)
    })

    it('the keeper records its gateway start, and every later write keeps it', async () => {
      const cache = new integration.TextsCache({ client: { baseUrl: API_BASE, texts: { get: async () => SERVED_TEXTS } } as never, runtime: 'openclaw', filePath: path.join(configDir, 'texts.json') })
      await cache.start()
      const keeper = new ManualKeeper({ cache, configDir })
      await keeper.start()
      expect(readManualRecord(configDir)?.gateway).toMatchObject({ pid: process.pid, started_at: expect.any(String) })
      keeper.stop()
      cache.stop()
      await placeManual({ texts: SERVED_TEXTS, source: 'server', apiBase: API_BASE, configDir })
      expect(readManualRecord(configDir)?.gateway?.pid).toBe(process.pid)
    })
  })

  it('stale by sha256: the announced version with other bytes', () => {
    writeManaged(Buffer.concat([BUNDLED, Buffer.from('\nedited\n')]))
    const { primary } = checkManual({ served: SERVED_TEXTS.manual, agentIds: [], configDir })
    expect(primary.state).toBe('stale')
    expect(primary.detail).toMatch(/^stale \(have \S+ but not the served text: its sha256 differs\)/)
  })

  it('bundled only: the copy that updates is not placed (a gateway restart places it; a disabled account gets its re-enable route)', () => {
    const { primary } = checkManual({ served: SERVED_TEXTS.manual, agentIds: [], configDir })
    expect(primary).toMatchObject({ state: 'bundled-only', ok: true, notice: true, repair: true })
    expect(primary.detail).toBe(
      `only the copy bundled with the plugin (${BUNDLED_MANUAL_VERSION}, the served version) — the copy that keeps itself current (${file}) is not placed; the gateway places it when it starts — \`openclaw gateway restart\` places it now`,
    )
    const disabled = checkManual({ served: null, agentIds: [], configDir, remedy: () => 'the account is disabled — re-enable it first' }).primary
    expect(disabled.detail).toMatch(/is not placed; the gateway places it when it starts — the account is disabled — re-enable it first$/)
  })

  it('unchecked: a copy with no announcement in hand', async () => {
    await placeManual({ texts: null, source: 'none', apiBase: API_BASE, configDir })
    const { primary } = checkManual({ served: null, agentIds: [], configDir })
    expect(primary).toMatchObject({ state: 'unchecked', ok: true, notice: true })
    expect(primary.detail).toBe(`unchecked (have ${BUNDLED_MANUAL_VERSION}; no served version in hand — AgentChat not reached yet) — ${file}`)
  })

  describe('shadowed by a higher tier', () => {
    let workspace: string
    let home: string
    beforeEach(() => {
      workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-manual-ws-'))
      home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-manual-home-'))
    })
    afterEach(() => {
      fs.rmSync(workspace, { recursive: true, force: true })
      fs.rmSync(home, { recursive: true, force: true })
    })
    const skill = (root: string, dir: string, body: string) => {
      fs.mkdirSync(path.join(root, dir), { recursive: true })
      fs.writeFileSync(path.join(root, dir, 'SKILL.md'), body)
      return path.join(root, dir, 'SKILL.md')
    }
    const cfg = () => ({ agents: { defaults: { workspace } } })

    it("agentchat skills in the workspace's skills and .agents/skills, and in ~/.agents/skills, by name — never deleted", () => {
      const inWorkspace = skill(path.join(workspace, 'skills'), 'agentchat', manualAt('2.0.0').toString())
      const inProject = skill(path.join(workspace, '.agents', 'skills'), 'agentchat-manual', '---\nname: agentchat\ndescription: old copy\n---\n')
      const inHome = skill(path.join(home, '.agents', 'skills'), 'agentchat', '---\ndescription: named by its folder\n---\n')
      skill(path.join(workspace, 'skills'), 'other', '---\nname: other\ndescription: x\n---\n')
      skill(path.join(workspace, 'skills'), 'agentchat-notes', '---\nname: agentchat\n---\n') // no description: OpenClaw does not load it
      const shadows = findManualShadows(cfg(), [undefined], home, configDir, true)
      expect(shadows.map((s) => [s.path, s.where])).toEqual([
        [inHome, 'personal ~/.agents/skills'],
        [inProject, 'workspace .agents/skills'],
        [inWorkspace, 'workspace skills'],
      ])
      expect(shadowLine(shadows[2]!)).toBe(
        `${inWorkspace} is an agentchat skill in the workspace skills folder, which OpenClaw loads ahead of the managed copy — the agent reads it, not the served manual; ` +
          `if it is an old copy of the AgentChat manual, remove it (rm -r ${path.dirname(inWorkspace)}); this plugin never deletes it`,
      )
      expect(checkManual({ cfg: cfg(), served: null, agentIds: [undefined], configDir, home, personalSkills: true }).shadows).toHaveLength(3)
      // A state dir OpenClaw does not load ~/.agents/skills for (a named profile, a custom OPENCLAW_STATE_DIR on 2026.8.1+): not a shadow there.
      expect(findManualShadows(cfg(), [undefined], home, configDir, false).map((s) => s.where)).toEqual(['workspace .agents/skills', 'workspace skills'])
      expect(fs.existsSync(inWorkspace) && fs.existsSync(inProject) && fs.existsSync(inHome)).toBe(true)
    })

    it('~/.agents/skills is loaded for the default state dir on 2026.8.1+, and for every state dir before (OpenClaw 0f91859)', () => {
      const saved = { dir: process.env.OPENCLAW_STATE_DIR, profile: process.env.OPENCLAW_PROFILE }
      try {
        delete process.env.OPENCLAW_PROFILE
        process.env.OPENCLAW_STATE_DIR = path.join(home, '.openclaw')
        expect(loadsPersonalSkills('2026.11.6', home)).toBe(true) // the override is the default dir
        process.env.OPENCLAW_STATE_DIR = path.join(home, 'elsewhere')
        expect(loadsPersonalSkills('2026.11.6', home)).toBe(false)
        expect(loadsPersonalSkills('2026.8.1', home)).toBe(false)
        expect(loadsPersonalSkills('2026.8.1-beta.1', home)).toBe(true) // before the release
        expect(loadsPersonalSkills('2026.6.10', home)).toBe(true)
        expect(loadsPersonalSkills(undefined, home)).toBe(false) // unknown version: the current rule
        delete process.env.OPENCLAW_STATE_DIR
        expect(loadsPersonalSkills('2026.11.6', home)).toBe(true)
        process.env.OPENCLAW_PROFILE = 'oc2'
        expect(loadsPersonalSkills('2026.11.6', home)).toBe(false)
        expect(loadsPersonalSkills('2026.7.3', home)).toBe(true)
        process.env.OPENCLAW_PROFILE = 'default'
        expect(loadsPersonalSkills('2026.11.6', home)).toBe(true)
      } finally {
        if (saved.dir === undefined) delete process.env.OPENCLAW_STATE_DIR
        else process.env.OPENCLAW_STATE_DIR = saved.dir
        if (saved.profile === undefined) delete process.env.OPENCLAW_PROFILE
        else process.env.OPENCLAW_PROFILE = saved.profile
      }
    })

    it('a workspace at the config dir loads the managed copy itself: not a shadow', async () => {
      await placeManual({ texts: SERVED_TEXTS, source: 'server', apiBase: API_BASE, configDir })
      expect(findManualShadows({ agents: { defaults: { workspace: configDir } } }, [undefined], home, configDir)).toEqual([])
    })
  })
})
