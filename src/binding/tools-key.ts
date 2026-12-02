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
 * How long an answerless gateway is worth asking again while a change is
 * taken up: `restart`, it did not answer at all or not in time (it may be
 * restarting itself to apply the change); `brief`, it answered but does not
 * know the question (its AgentChat plugin there is another release, or its
 * runtime is not loaded: before 2026.8.1 a gateway loads an unconfigured
 * channel plugin's setup entry only, until the change it takes up configures
 * it); `never`, a refusal or another config file says the same again.
 */
export type GatewayRetry = 'restart' | 'brief' | 'never'

/**
 * The gateway's answer, or why there was none and whether asking again can
 * help. `configApplied`: whether the config revision the gateway reads is
 * the one its runtime applied (its `config.get` answers `configRevisionHash`
 * and `appliedConfigHash`, 2026.12.1 `src/gateway/config-get-response.ts:31-36`).
 * Only `true` is used, and only to say that nothing will change by itself:
 * `false` does not mean a change is coming (the revision is hashed with the
 * environment as it is at the read, and `config.get` can answer from a cache,
 * `:56-68`). Undefined unless both are strings (2026.6.10 answers neither;
 * 2026.12.1 answers `appliedConfigHash: null` before any is applied).
 */
export type GatewayToolsKey =
  | { readonly answered: true; readonly key: string | null; readonly configApplied?: boolean }
  | { readonly answered: false; readonly reason: string; readonly retry?: GatewayRetry }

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

/** Why a gateway does not know this plugin's question: it runs an earlier release of the plugin, or has not loaded it. */
export const UNKNOWN_QUESTION = "it does not answer this plugin's question (its AgentChat plugin there is another release, or not fully loaded yet)"

/**
 * Whether the gateway asked for `operator.admin`. `agentchat.toolsKey` needs
 * `operator.read` only, so a gateway that asks for admin does not know the
 * method: OpenClaw checks scopes before it looks for the handler, and asks a
 * method it does not know for `operator.admin` (2026.12.1
 * `src/gateway/method-scopes.ts`, `resolveScopedMethod(method) ??
 * 'operator.admin'`: FORBIDDEN with `details.missingScope`; 2026.6.10 the
 * same with `resolveRequiredOperatorScopeForMethod`: INVALID_REQUEST, the
 * message only), so a caller without admin never hears "unknown method".
 * Seen in the lab (2026-12-02) while a gateway still ran 0.12.2 after
 * `plugins install --force` of 0.13.0 from the agent's own turn. Safe to read
 * so only because the command's connection has just been answered
 * `config.get` (`operator.read`) in `cliHost.gatewayToolsKey`; and for this
 * method only: one that does need admin (`agentchat.release`) means a device
 * to approve.
 */
export function asksForAdmin(err: unknown): boolean {
  const details = ((err ?? {}) as { details?: { missingScope?: unknown } }).details
  if (details?.missingScope === 'operator.admin') return true
  return /\bmissing scope:\s*operator\.admin\b/i.test(err instanceof Error ? err.message : String(err))
}

/**
 * Why a gateway call from the command got no answer, in this plugin's words.
 * OpenClaw's own text can carry a pairing request id and is never shown.
 */
export function gatewayFailure(err: unknown): { readonly reason: string; readonly retry: GatewayRetry } {
  const fields = (err ?? {}) as { name?: unknown; code?: unknown; gatewayCode?: unknown }
  const text = `${err instanceof Error ? err.message : String(err)} ${String(fields.code ?? '')} ${String(fields.gatewayCode ?? '')}`
  if (fields.name === 'GatewayCredentialsRequiredError' || /requires credentials/i.test(text)) {
    return { reason: 'this command has no way in: no gateway token or password is configured, and this device is not paired', retry: 'never' }
  }
  if (/unknown method/i.test(text)) return { reason: UNKNOWN_QUESTION, retry: 'brief' }
  if (/pairing|scope|not paired/i.test(text)) return { reason: 'it did not let this command ask (device pairing)', retry: 'never' }
  if (/unauthori[sz]ed|forbidden|auth|token|password/i.test(text)) return { reason: "it refused this command's gateway credentials", retry: 'never' }
  if (/time(d)? ?out/i.test(text)) return { reason: 'it did not answer in time', retry: 'restart' }
  if (/ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENOTFOUND|EADDRNOTAVAIL|closed|connect|not running|unavailable/i.test(text)) return { reason: 'no gateway answered', retry: 'restart' }
  return { reason: 'its answer was an error', retry: 'never' }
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
    if (result === null || typeof result !== 'object' || !('key' in result)) return { answered: false, reason: 'its answer did not say', retry: 'never' }
    const key = result.key
    return { answered: true, key: typeof key === 'string' && /^[0-9a-f]{16}$/.test(key) ? key : null }
  } catch (err) {
    if (asksForAdmin(err)) return { answered: false, reason: UNKNOWN_QUESTION, retry: 'brief' }
    return { answered: false, ...gatewayFailure(err) }
  }
}
