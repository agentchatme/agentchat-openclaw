// Reads one stored session back the way the gateway's `sessions.get` does
// (`readRecentSessionMessagesWithStatsAsync`, src/gateway/session-transcript-readers.ts,
// with the limits src/gateway/server-methods/sessions-read-by-key.ts applies),
// from the installed OpenClaw, found through ./openclaw-internals.mjs. Run as
// its own process, with the turn's HOME / OPENCLAW_STATE_DIR. Prints the
// messages as one JSON array.
//
//   node openclaw-read-session.mjs <openclaw package dir> <session key> <session id> <store path> <limit>

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { loadOpenClawInternal, OpenClawInternalMissing } from './openclaw-internals.mjs'

const [dir, sessionKey, sessionId, storePath, limit] = process.argv.slice(2)
const openclaw = { dir, version: JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version }

try {
  // The reader runs on the gateway's runtime config; this process has none, so it is given the file's.
  const setRuntimeConfigSnapshot = await loadOpenClawInternal(openclaw, 'setRuntimeConfigSnapshot')
  const config = JSON.parse(readFileSync(process.env.OPENCLAW_CONFIG_PATH, 'utf8'))
  setRuntimeConfigSnapshot(config, config)
  const read = await loadOpenClawInternal(openclaw, 'readRecentSessionMessagesWithStatsAsync')
  const max = Number(limit)
  const { messages } = await read(
    { agentId: 'main', sessionEntry: { sessionId }, sessionId, sessionKey, storePath },
    { maxMessages: max, maxLines: max * 20 + 20, allowResetArchiveFallback: true },
  )
  process.stdout.write(JSON.stringify(messages))
  process.exit(0)
} catch (error) {
  // The message alone for a missing internal: the caller shows the tail of stderr, and a stack would push it out.
  process.stderr.write(error instanceof OpenClawInternalMissing ? `${error.message}\n` : `${error?.stack ?? error}\n`)
  process.exit(1)
}
