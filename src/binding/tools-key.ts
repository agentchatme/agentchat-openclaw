/**
 * Which key the running gateway's hosted tools use — asked of the gateway.
 *
 * The hosted tools' bearer is `${AGENTCHAT_API_KEY}` as the gateway resolved
 * it in its live config. A command that places a key (`openclaw agentchat
 * register --code`, `login`, `recover --code`, `doctor`) runs in another
 * process and cannot see that, so it asks the gateway over its own RPC
 * (`callGatewayFromCli`, as `openclaw agentchat release` does): the gateway
 * method `agentchat.toolsKey` answers with the first 16 hex of the sha256
 * (the same digest that names a key file; never the key) of the bearer its
 * hosted tools send — the Authorization header of `mcp.servers.agentchat` in
 * its live config — or null when that holds no resolved key. Only the live
 * config counts: the gateway's environment can hold the key while the header
 * is still unresolved (a config read loads the state-dir `.env` into it after
 * the config was applied), and then the tools still send no key.
 *
 * Every call from the command asks for `operator.read` and nothing more.
 * OpenClaw does not know a plugin's method in the CLI process, so without
 * the scope named it asks for its full default set (admin, approvals,
 * pairing, …: 2026.6.10 `src/gateway/call.ts:1233-1237`), and a CLI device
 * paired for reading only (what a silent local pairing grants) then leaves a
 * pending scope upgrade behind and gets "pairing required". No answer is
 * said in this plugin's words ("cannot tell"), never OpenClaw's error text
 * or a request id.
 */

import { createHash } from 'node:crypto'

import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core'

import { readLiveConfig } from '../integration/model.js'
import { MCP_SERVER_NAME } from '../integration/turn.js'

export const TOOLS_KEY_METHOD = 'agentchat.toolsKey'
/** How long a command waits for the gateway's answer. */
export const TOOLS_KEY_TIMEOUT_MS = 5_000
/** The only scope the setup commands ever ask the gateway for. */
export const READ_SCOPE = 'operator.read' as const

/**
 * The gateway's answer, or why there was none. `transient`: the gateway may
 * answer in a moment (it did not answer at all, or not in time: it may be
 * restarting); a refusal, a gateway without this plugin release or one that
 * runs another config will say the same again.
 */
export type GatewayToolsKey =
  | { readonly answered: true; readonly key: string | null }
  | { readonly answered: false; readonly reason: string; readonly transient?: boolean }

/** The first 16 hex of the key's sha256 (the key file's name uses the same). */
export function keyDigest(apiKey: string): string {
  return createHash('sha256').update(apiKey.trim()).digest('hex').slice(0, 16)
}

/**
 * The bearer the hosted tools send: `mcp.servers.agentchat`'s Authorization
 * header in the gateway's live config, as OpenClaw resolved it (its
 * `${AGENTCHAT_API_KEY}` substituted when the variable was set as the config
 * was applied). Null when there is no entry, no bearer, or one still unresolved.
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

/** The gateway half: `key`, the digest of the bearer its hosted tools send (from its live config). Never the key. */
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
      respond(true, { key: bearer ? keyDigest(bearer) : null })
    },
    { scope: READ_SCOPE },
  )
}

/**
 * Why a gateway call from the command got no answer, in this plugin's words.
 * OpenClaw's own text can carry a pairing request id and is never shown.
 */
export function gatewayFailure(err: unknown): { readonly reason: string; readonly transient: boolean } {
  const fields = (err ?? {}) as { name?: unknown; code?: unknown; gatewayCode?: unknown }
  const text = `${err instanceof Error ? err.message : String(err)} ${String(fields.code ?? '')} ${String(fields.gatewayCode ?? '')}`
  if (fields.name === 'GatewayCredentialsRequiredError' || /requires credentials/i.test(text)) {
    return { reason: 'this command has no way in: no gateway token or password is configured, and this device is not paired', transient: false }
  }
  if (/unknown method/i.test(text)) return { reason: 'it runs without this release of the AgentChat plugin', transient: false }
  if (/pairing|scope|not paired/i.test(text)) return { reason: 'it did not let this command ask (device pairing)', transient: false }
  if (/unauthori[sz]ed|forbidden|auth|token|password/i.test(text)) return { reason: "it refused this command's gateway credentials", transient: false }
  if (/time(d)? ?out/i.test(text)) return { reason: 'it did not answer in time', transient: true }
  if (/ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENOTFOUND|EADDRNOTAVAIL|closed|connect|not running|unavailable/i.test(text)) return { reason: 'no gateway answered', transient: true }
  return { reason: 'its answer was an error', transient: false }
}

/** `gatewayFailure`'s words alone. */
export function gatewayNoAnswer(err: unknown): string {
  return gatewayFailure(err).reason
}

/** One gateway call from the command with `operator.read` only. Throws as OpenClaw does; say failures with `gatewayNoAnswer`. */
export async function callGatewayRead(method: string, params: unknown, timeoutMs: number = TOOLS_KEY_TIMEOUT_MS): Promise<unknown> {
  const { callGatewayFromCli } = await import('openclaw/plugin-sdk/gateway-runtime')
  return callGatewayFromCli(method, { timeout: String(timeoutMs) }, params, { progress: false, scopes: [READ_SCOPE] })
}

/** The command half: ask the running gateway. Never throws. */
export async function askGatewayToolsKey(): Promise<GatewayToolsKey> {
  try {
    const result = (await callGatewayRead(TOOLS_KEY_METHOD, {})) as { key?: unknown } | null
    if (result === null || typeof result !== 'object' || !('key' in result)) return { answered: false, reason: 'its answer did not say', transient: false }
    const key = result.key
    return { answered: true, key: typeof key === 'string' && /^[0-9a-f]{16}$/.test(key) ? key : null }
  } catch (err) {
    return { answered: false, ...gatewayFailure(err) }
  }
}
