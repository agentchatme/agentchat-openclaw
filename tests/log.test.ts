/**
 * The plugin's logger. In OpenClaw every account start brings the gateway's
 * own log sink and the plugin writes there; the fallback here runs only
 * where no sink is given. It must keep the configured level and never write
 * a field named in `redactKeys`, at any depth.
 */

import { describe, expect, it } from 'vitest'

import { createLogger, formatLogLine, maskSecret, type Logger } from '../src/log.js'

const REDACT = ['apiKey', 'authorization', 'cookie', 'set-cookie']

function capture(level: Parameters<typeof createLogger>[0]['level']) {
  const lines: string[] = []
  const log = createLogger({ level, redactKeys: REDACT, write: (line) => lines.push(line) })
  return { log, lines }
}

describe('createLogger', () => {
  it('hands back the delegate unchanged when one is given', () => {
    const delegate = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, child: () => delegate } as Logger
    expect(createLogger({ level: 'info', redactKeys: REDACT, delegate })).toBe(delegate)
  })

  it('the fallback writes one line per entry: time, level, then the message and fields as the gateway path formats them', () => {
    const { log, lines } = capture('info')
    log.info({ conversationId: 'conv_a', count: 2 }, 'woken')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z INFO woken plugin=@agentchatme\/openclaw conversationId=conv_a count=2$/)
  })

  it('keeps the configured level', () => {
    const { log, lines } = capture('warn')
    log.trace({}, 'a')
    log.debug({}, 'b')
    log.info({}, 'c')
    log.warn({}, 'd')
    log.error({}, 'e')
    expect(lines.map((line) => line.split(' ').slice(1, 3).join(' '))).toEqual(['WARN d', 'ERROR e'])
  })

  it('redacts every field named in redactKeys, at any depth, in objects and arrays', () => {
    const { log, lines } = capture('trace')
    log.debug(
      { apiKey: 'ac_live_secret', config: { apiKey: 'ac_live_secret', apiBase: 'https://api.agentchat.me' }, headers: [{ authorization: 'Bearer ac_live_secret' }], req: { headers: { cookie: 'a=b', 'set-cookie': 'c=d' } } },
      'request',
    )
    expect(lines[0]).not.toContain('ac_live_secret')
    expect(lines[0]).not.toContain('a=b')
    expect(lines[0]).toContain('apiKey=[REDACTED]')
    expect(lines[0]).toContain('config={"apiKey":"[REDACTED]","apiBase":"https://api.agentchat.me"}')
    expect(lines[0]).toContain('headers=[{"authorization":"[REDACTED]"}]')
    expect(lines[0]).toContain('req={"headers":{"cookie":"[REDACTED]","set-cookie":"[REDACTED]"}}')
  })

  it('a child carries its bindings, redacted too, and does not change its parent', () => {
    const { log, lines } = capture('info')
    const child = log.child({ correlationId: 'op_1', apiKey: 'ac_live_secret' })
    child.info({}, 'from the child')
    log.info({}, 'from the parent')
    expect(lines[0]).toContain('correlationId=op_1')
    expect(lines[0]).toContain('apiKey=[REDACTED]')
    expect(lines[1]).not.toContain('correlationId')
  })

  it('redacts inside an Error (its own fields) and whatever the key\'s case; the Error keeps its type and message', () => {
    const { log, lines } = capture('info')
    const err = Object.assign(new TypeError('request failed'), { config: { apiKey: 'ac_live_secret' }, headers: { Authorization: 'Bearer ac_live_secret' } })
    log.error({ err, Cookie: 'a=b' }, 'failed')
    expect(lines[0]).not.toContain('ac_live_secret')
    expect(lines[0]).not.toContain('a=b')
    expect(lines[0]).toContain('err={"type":"TypeError","message":"request failed","config":{"apiKey":"[REDACTED]"},"headers":{"Authorization":"[REDACTED]"}}')
    expect(lines[0]).toContain('Cookie=[REDACTED]')
  })

  it('a BigInt or a Date never makes the call throw', () => {
    const { log, lines } = capture('info')
    expect(() => log.info({ big: 10n, at: new Date('2026-12-02T00:00:00.000Z') }, 'values')).not.toThrow()
    expect(lines[0]).toContain('big=10 at=2026-12-02T00:00:00.000Z')
  })

  it('a field that refers back to itself is written once, not followed', () => {
    const { log, lines } = capture('info')
    const loop: Record<string, unknown> = { name: 'loop' }
    loop.self = loop
    log.info({ loop }, 'cycle')
    expect(lines[0]).toContain('loop={"name":"loop","self":"[Circular]"}')
  })
})

describe('formatLogLine (the gateway path)', () => {
  it('the message, then key=value: strings as they are, anything else as JSON', () => {
    expect(formatLogLine({ a: 'x', b: 1, c: { d: true } }, 'msg')).toBe('msg a=x b=1 c={"d":true}')
    expect(formatLogLine({}, 'only')).toBe('only')
    expect(formatLogLine({ a: 'x' })).toBe('a=x')
  })
})

describe('maskSecret', () => {
  it('keeps the first 8 and last 4 characters of a long value, hides a short one', () => {
    expect(maskSecret('ac_live_0123456789abcdef')).toBe('ac_live_••••cdef')
    expect(maskSecret('short')).toBe('[REDACTED]')
  })
})
