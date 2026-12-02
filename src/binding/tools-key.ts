/**
 * Which key the running gateway's hosted tools use — asked of the gateway.
 *
 * The hosted tools' bearer is `${AGENTCHAT_API_KEY}` from the gateway
 * process's environment. A command that places a key (`openclaw agentchat
 * register --code`, `login`, `recover --code`, `doctor`) runs in another
 * process and cannot see that environment, so it asks the gateway over its
 * own RPC (`callGatewayFromCli`, as `openclaw agentchat release` does): the
 * gateway method `agentchat.toolsKey` answers with the first 16 hex of the
 * sha256 (the same digest that names a key file; never the key) of the
 * bearer its hosted tools send — the Authorization header of
 * `mcp.servers.agentchat` in its live config, as OpenClaw resolved it — or
 * null when that holds no key. (Its environment can hold the key while the
 * header still does not: OpenClaw resolves `${VAR}` when it applies a config,
 * and a config written straight to the file is applied without the `.env`
 * read that a write through the gateway makes.) No answer — no gateway running,
 * one that has not loaded this release, auth refused, a container whose
 * gateway the command cannot reach — is said as such: "cannot tell".
 */

import { createHash } from 'node:crypto'

import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core'

import { readApiKeyVariable } from '../credentials/read-env.js'
import { readLiveConfig } from '../integration/model.js'
import { MCP_SERVER_NAME } from '../integration/turn.js'

export const TOOLS_KEY_METHOD = 'agentchat.toolsKey'
/** How long a command waits for the gateway's answer. */
export const TOOLS_KEY_TIMEOUT_MS = 5_000

export type GatewayToolsKey = { readonly answered: true; readonly key: string | null } | { readonly answered: false; readonly reason: string }

/** The first 16 hex of the key's sha256 (the key file's name uses the same). */
export function keyDigest(apiKey: string): string {
  return createHash('sha256').update(apiKey.trim()).digest('hex').slice(0, 16)
}

/**
 * The bearer the hosted tools send: `mcp.servers.agentchat`'s Authorization
 * header in the gateway's live config, as OpenClaw resolved it (its
 * `${AGENTCHAT_API_KEY}` substituted when the variable was set as the config
 * was read). Null when there is no entry, no bearer, or one still unresolved.
 */
export function toolsBearer(liveCfg: unknown): string | null {
  const entry = (liveCfg as { mcp?: { servers?: Record<string, unknown> } } | undefined)?.mcp?.servers?.[MCP_SERVER_NAME]
  const headers = entry && typeof entry === 'object' ? (entry as { headers?: unknown }).headers : undefined
  if (!headers || typeof headers !== 'object') return null
  const value = Object.entries(headers as Record<string, unknown>).find(([name]) => name.toLowerCase() === 'authorization')?.[1]
  if (typeof value !== 'string') return null
  const token = value.replace(/^Bearer\s+/i, '').trim()
  return token.length > 0 && !token.includes('${') ? token : null
}

/**
 * The gateway half: `key`, the digest of the bearer its hosted tools send
 * (from its live config); `env`, the digest of the `AGENTCHAT_API_KEY` in
 * its environment. Never the key.
 */
export function registerToolsKeyMethod(api: Pick<OpenClawPluginApi, 'registerGatewayMethod' | 'config'>): void {
  api.registerGatewayMethod(
    TOOLS_KEY_METHOD,
    ({ respond }) => {
      let bearer: string | null = null
      try {
        bearer = toolsBearer(readLiveConfig(api.config).cfg)
      } catch {
        bearer = null
      }
      const envKey = readApiKeyVariable()
      respond(true, { key: bearer ? keyDigest(bearer) : null, env: envKey ? keyDigest(envKey) : null })
    },
    { scope: 'operator.read' },
  )
}

/** The command half: ask the running gateway. Never throws. */
export async function askGatewayToolsKey(): Promise<GatewayToolsKey> {
  try {
    const { callGatewayFromCli } = await import('openclaw/plugin-sdk/gateway-runtime')
    const result = (await callGatewayFromCli(TOOLS_KEY_METHOD, { timeout: String(TOOLS_KEY_TIMEOUT_MS) }, {}, { progress: false })) as { key?: unknown; env?: unknown } | null
    const digest = (value: unknown) => (typeof value === 'string' && /^[0-9a-f]{16}$/.test(value) ? value : null)
    if (result === null || typeof result !== 'object' || !('key' in result)) return { answered: false, reason: 'its answer did not say' }
    // The bearer the tools send, as the live config resolved it; else the variable the gateway would resolve it from.
    return { answered: true, key: digest(result.key) ?? digest(result.env) }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { answered: false, reason: message.split('\n')[0]!.slice(0, 200) }
  }
}
