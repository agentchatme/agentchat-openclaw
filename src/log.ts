/**
 * Structured logger for the channel plugin.
 *
 * In OpenClaw the gateway hands every account its own log sink
 * (`ChannelGatewayContext.log`), and the plugin writes there
 * (`adaptLog`, src/binding/gateway.ts): lines in OpenClaw's log, through
 * the gateway's own levels and file. OpenClaw passes that sink on every
 * account start in every release the plugin supports (2026.6.10
 * `src/gateway/server-channels.ts` `startAccount({ …, log })`; 2026.12.1
 * `createAccountContext`), so the fallback below runs only where no sink
 * is given, such as a test harness.
 *
 * The fallback writes one line per entry to stdout: the time, the level,
 * then the message and its fields as the gateway path formats them
 * (`formatLogLine`). It keeps `observability.logLevel` and redacts every
 * field named in `observability.redactKeys` (`apiKey`, `authorization`,
 * `cookie`, `set-cookie` by default), in any case, at any depth, inside
 * Errors too.
 *
 * Never logs the API key. Never logs message bodies above `debug` level.
 */

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error'

export interface Logger {
  trace(obj: object, msg?: string): void
  debug(obj: object, msg?: string): void
  info(obj: object, msg?: string): void
  warn(obj: object, msg?: string): void
  error(obj: object, msg?: string): void
  child(bindings: Record<string, unknown>): Logger
}

export interface CreateLoggerOptions {
  level: LogLevel
  redactKeys: readonly string[]
  /** If provided, delegates to the gateway's logger instead of creating our own. */
  delegate?: Logger | undefined
  /** Where the fallback writes each line (stdout by default). */
  write?: ((line: string) => void) | undefined
}

const LEVELS: readonly LogLevel[] = ['trace', 'debug', 'info', 'warn', 'error']

const REDACTED = '[REDACTED]'

export function createLogger(options: CreateLoggerOptions): Logger {
  if (options.delegate) {
    return options.delegate
  }
  const threshold = LEVELS.indexOf(options.level)
  const redact = new Set(options.redactKeys)
  const write = options.write ?? ((line: string) => void process.stdout.write(`${line}\n`))
  const make = (bindings: Record<string, unknown>): Logger => {
    const at =
      (level: LogLevel) =>
      (obj: object, msg?: string): void => {
        if (LEVELS.indexOf(level) < threshold) return
        const fields = redactFields({ plugin: '@agentchatme/openclaw', ...bindings, ...obj }, redact)
        write(`${new Date().toISOString()} ${level.toUpperCase()} ${formatLogLine(fields, msg)}`)
      }
    return {
      trace: at('trace'),
      debug: at('debug'),
      info: at('info'),
      warn: at('warn'),
      error: at('error'),
      child: (more) => make({ ...bindings, ...more }),
    }
  }
  return make({})
}

/** `msg key=value …`: strings as they are, anything else as JSON. The gateway path's format (`adaptLog`). */
export function formatLogLine(obj: object, msg?: string): string {
  const head = msg ?? ''
  const keys = Object.keys(obj)
  if (keys.length === 0) return head
  const tail = keys
    .map((k) => {
      const val = (obj as Record<string, unknown>)[k]
      return `${k}=${typeof val === 'string' ? val : JSON.stringify(val)}`
    })
    .join(' ')
  return head ? `${head} ${tail}` : tail
}

/**
 * A JSON-safe copy with every property named in `keys` (any case) replaced,
 * at any depth: plain objects, arrays, and an Error's own fields (written as
 * its type and message, then those fields). A BigInt or a Date becomes a
 * string, so writing a line never throws.
 */
function redactFields(value: Record<string, unknown>, keys: ReadonlySet<string>): Record<string, unknown> {
  const redact = new Set([...keys].map((key) => key.toLowerCase()))
  const seen = new WeakSet<object>()
  const walk = (node: unknown): unknown => {
    if (typeof node === 'bigint') return node.toString()
    if (node === null || typeof node !== 'object') return node
    if (node instanceof Date) return Number.isNaN(node.getTime()) ? 'Invalid Date' : node.toISOString()
    if (seen.has(node)) return '[Circular]'
    seen.add(node)
    if (Array.isArray(node)) return node.map(walk)
    const out: Record<string, unknown> = node instanceof Error ? { type: node.name, message: node.message } : {}
    for (const [key, child] of Object.entries(node)) out[key] = redact.has(key.toLowerCase()) ? REDACTED : walk(child)
    return out
  }
  return walk(value) as Record<string, unknown>
}

/**
 * Redact a string for display in logs — shows first 8 and last 4 chars,
 * masks the middle. Useful for surfacing "which key" without leaking it.
 */
export function maskSecret(value: string): string {
  if (value.length <= 12) return '[REDACTED]'
  return `${value.slice(0, 8)}••••${value.slice(-4)}`
}
