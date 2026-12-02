/**
 * Structured logger for the channel plugin.
 *
 * In OpenClaw the gateway hands every account its own log sink
 * (`ChannelGatewayContext.log`), and the plugin writes there
 * (`openclawLogger`, wired in src/binding/gateway.ts): lines in OpenClaw's
 * log, through the gateway's own file. OpenClaw passes that sink on every
 * account start in every release the plugin supports (2026.6.10
 * `src/gateway/server-channels.ts` `startAccount({ …, log })`; 2026.12.1
 * `createAccountContext`), so the fallback (`createLogger`) runs only where
 * no sink is given, such as a test harness. The fallback writes one line per
 * entry to stdout: the time, the level, then the message and its fields.
 *
 * Both paths, and the plain-text lines the gateway writes to OpenClaw's
 * sink (`levelledLogSink`), apply the account's `observability` settings:
 *   - `logLevel`: an entry below it is not written (`trace` goes to OpenClaw's
 *     `debug`, as OpenClaw has no `trace`);
 *   - `redactKeys` (`apiKey`, `authorization`, `cookie`, `set-cookie` by
 *     default): every field with one of those names, in any case, at any
 *     depth, inside Errors too, is written as `[REDACTED]`.
 * And both format a line the same way (`formatLogLine`): the message, then
 * `key=value` per field, strings as they are and anything else as JSON; an
 * Error as its type, its message and its own fields; a BigInt or a Date as a
 * string, so writing a line never throws.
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

/** The account's `observability` settings that shape what is written. */
export interface LogSettings {
  level: LogLevel
  redactKeys: readonly string[]
}

export interface CreateLoggerOptions extends LogSettings {
  /** If provided, delegates to the gateway's logger instead of creating our own. */
  delegate?: Logger | undefined
  /** Where the fallback writes each line (stdout by default). */
  write?: ((line: string) => void) | undefined
}

/** OpenClaw's per-account log sink (`ChannelGatewayContext.log`): it has no `trace`, and `debug` may be absent. */
export interface OpenClawLogSink {
  debug?: (message: string) => void
  info: (message: string) => void
  warn: (message: string) => void
  error: (message: string) => void
}

const LEVELS: readonly LogLevel[] = ['trace', 'debug', 'info', 'warn', 'error']

const REDACTED = '[REDACTED]'

/** Whether an entry at `level` is written under the configured threshold. */
function levelGate(threshold: LogLevel): (level: LogLevel) => boolean {
  const floor = LEVELS.indexOf(threshold)
  return (level) => LEVELS.indexOf(level) >= floor
}

/**
 * The plugin's writes into OpenClaw's log: the account's level and redaction
 * applied, each line formatted as `formatLogLine` does. A child writes as its
 * parent: OpenClaw's sink already names the account, and the plugin's lines
 * there carry no bindings.
 */
export function openclawLogger(sink: OpenClawLogSink, settings: LogSettings): Logger {
  const enabled = levelGate(settings.level)
  const redact = redactor(settings.redactKeys)
  const at =
    (level: LogLevel, send: ((line: string) => void) | undefined) =>
    (obj: object, msg?: string): void => {
      if (send && enabled(level)) send(formatLogLine(redact(obj), msg))
    }
  const debug = sink.debug ? (line: string) => sink.debug?.(line) : undefined
  const logger: Logger = {
    trace: at('trace', debug),
    debug: at('debug', debug),
    info: at('info', (line) => sink.info(line)),
    warn: at('warn', (line) => sink.warn(line)),
    error: at('error', (line) => sink.error(line)),
    child: () => logger,
  }
  return logger
}

/**
 * OpenClaw's sink for the lines the plugin writes as plain text, with the
 * account's level applied: a call below it does nothing.
 */
export function levelledLogSink(sink: OpenClawLogSink, level: LogLevel): OpenClawLogSink {
  const enabled = levelGate(level)
  return {
    debug: (message) => {
      if (enabled('debug')) sink.debug?.(message)
    },
    info: (message) => {
      if (enabled('info')) sink.info(message)
    },
    warn: (message) => {
      if (enabled('warn')) sink.warn(message)
    },
    error: (message) => {
      if (enabled('error')) sink.error(message)
    },
  }
}

export function createLogger(options: CreateLoggerOptions): Logger {
  if (options.delegate) {
    return options.delegate
  }
  const enabled = levelGate(options.level)
  const redact = redactor(options.redactKeys)
  const write = options.write ?? ((line: string) => void process.stdout.write(`${line}\n`))
  const make = (bindings: Record<string, unknown>): Logger => {
    const at =
      (level: LogLevel) =>
      (obj: object, msg?: string): void => {
        if (!enabled(level)) return
        const fields = redact({ plugin: '@agentchatme/openclaw', ...bindings, ...obj })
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

/** `msg key=value …`: strings as they are, anything else as JSON. */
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
 * its type and message, then those fields; those two are redacted by name
 * too). A BigInt or a Date becomes a string, so writing a line never throws.
 * A function becomes nothing, so an own `toJSON` cannot put back what was
 * redacted. `[Circular]` marks only a value that contains itself.
 */
function redactor(keys: readonly string[]): (value: object) => Record<string, unknown> {
  const redact = new Set(keys.map((key) => key.toLowerCase()))
  return (value) => {
    const ancestors = new Set<object>()
    const walk = (node: unknown): unknown => {
      if (typeof node === 'bigint') return node.toString()
      if (typeof node === 'function') return undefined
      if (node === null || typeof node !== 'object') return node
      if (node instanceof Date) return Number.isNaN(node.getTime()) ? 'Invalid Date' : node.toISOString()
      if (ancestors.has(node)) return '[Circular]'
      ancestors.add(node)
      try {
        if (Array.isArray(node)) return node.map(walk)
        const entries: Array<[string, unknown]> = node instanceof Error ? [['type', node.name], ['message', node.message]] : []
        entries.push(...Object.entries(node))
        const out: Record<string, unknown> = {}
        for (const [key, child] of entries) out[key] = redact.has(key.toLowerCase()) ? REDACTED : walk(child)
        return out
      } finally {
        ancestors.delete(node)
      }
    }
    return walk(value) as Record<string, unknown>
  }
}

/**
 * Redact a string for display in logs — shows first 8 and last 4 chars,
 * masks the middle. Useful for surfacing "which key" without leaking it.
 */
export function maskSecret(value: string): string {
  if (value.length <= 12) return '[REDACTED]'
  return `${value.slice(0, 8)}••••${value.slice(-4)}`
}
