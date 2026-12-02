/**
 * ChannelGatewayAdapter — start/stop the integration per account.
 *
 * OpenClaw calls `startAccount` when a configured account is enabled. The
 * integration then:
 *
 *   socket frame / connect / wake frame ──► one cycle ──► tray ──► gate ──► one turn per reply ──► after-turn rule
 *
 * everything after the wake is the SDK kit's receive loop, with OpenClaw's
 * parts plugged in (`../integration/loop.ts`); this file
 * only wires OpenClaw's context (config, logger, status sink, abort signal,
 * agent routing, the plugin runtime captured by `setRuntime`) to it and
 * keeps the account task pending until OpenClaw aborts it.
 *
 * `AGENTCHAT_WAKE=off` (the old spelling `AGENTCHAT_DOORBELL=off` still
 * works) skips all of it: no socket, no wakes, no turns. The hosted tools
 * and the manual stay placed, so the agent can still use AgentChat when
 * something else wakes it.
 *
 * The served texts run on every path that gets as far as a parsed account —
 * wake off, and the refusals (a second account, a key mismatch) too: the
 * manual is account-free and kept current from them (`../integration/
 * manual.ts`, one keeper per process). The identity line is refreshed only
 * when it is unambiguous whose it is: never on a refusal.
 */

import type { Texts } from 'agentchatme'

import type { ChannelGatewayAdapter, ChannelGatewayContext } from './openclaw-types.js'

import type { AgentchatResolvedAccount } from '../channel.js'
import { createLogger, levelledLogSink, openclawLogger, type Logger, type LogSettings } from '../log.js'
import {
  LEGACY_REPLY_GATE_FAIL_OPEN_ENV,
  LEGACY_WAKE_MODE_ENV,
  WAKE_MODE_ENV,
  readLegacyReplyGateFailOpenFromEnv,
  readReplyGateEnabledFromEnv,
  readReplyGateTimeoutMsFromEnv,
  readWakeModeFromEnv,
  readApiKeyVariable,
} from '../credentials/read-env.js'
import { multiAccountRefusal } from '../channel-account.js'
import { gatewayKeyMismatch, gatewayKeyMismatchStatus } from '../channel-key.js'
import { openclawCommand } from '../cli-command.js'
import { registerIntegration, unregisterIntegration, getIntegration } from './runtime-registry.js'
import { createIntegrationLoop } from '../integration/loop.js'
import { OpenClawTexts, createTextsCache, spellTextsForOpenClaw } from '../integration/texts.js'
import { ManualKeeper, keepManualCurrent, type ManualClaim } from '../integration/manual.js'
import { OVERDUE_SLACK_MS, TURN_OVERDUE_MS, accountTurns, hungTurnsReason, isOverdue, overdueTurnLine, restartHoldLines } from '../integration/running.js'
import { createAfterTurnRecorder } from '../integration/after-turn.js'
import { TurnStore } from '../integration/turn-store.js'
import { turnEndOf } from '../integration/turns.js'
import { readAgentChatCalls } from '../integration/run.js'
import { getPluginRuntime } from '../integration/runtime-holder.js'
import { removeOldStateFiles } from '../integration/state.js'
import { recordGatewayStart } from '../integration/gateway-record.js'
import { anchorRemedy, followIdentityLine } from '../integration/placement.js'
import { NIX_MODE_ERROR_CODE, clientIdentityText, refreshHostedMcpEntry, toolsUseOtherKey, type ConfigMutator } from '../integration/mcp.js'
import {
  DEFAULT_GATE_TIMEOUT_MS,
  GATE_ABORT_BACKSTOP_MS,
  createRuntimeCheck,
  createRuntimeModelCall,
  createRuntimeTurnStarter,
  createRunWatcher,
  resolveIntegrationAgentId,
  resolveGateAgent,
  readLlmAgentOverrideOptIn,
  readLiveConfig,
  turnReadiness,
  LLM_AGENT_OVERRIDE_PATH,
  type ChannelRuntimeLike,
} from '../integration/model.js'
import type { SocketState } from '../integration/socket.js'
import { createInMemoryMetrics } from '../metrics.js'
import { resolveOpenClawDefaultAgentId } from '../openclaw-layout.js'
import { getClient } from './sdk-client.js'
import type { integration } from 'agentchatme'

/** OpenClaw's log sink for the account, with the account's `observability.logLevel` and `redactKeys` applied. */
function adaptLog(log: ChannelGatewayContext['log'], settings: LogSettings): Logger | undefined {
  return log ? openclawLogger(log, settings) : undefined
}

/**
 * OpenClaw's account lifecycle (`ChannelAccountSnapshot.lifecycle` in
 * 2026.10.x: starting | ready | recovering | blocked | stopped). The field is
 * absent from the 2026.6.10 types this package compiles against, so it is
 * added through a widened type; a gateway that does not know it ignores it.
 */
type Lifecycle = 'starting' | 'ready' | 'recovering' | 'blocked' | 'stopped'

function withLifecycle<T extends object>(snapshot: T, lifecycle: Lifecycle): T {
  return Object.assign({}, snapshot, { lifecycle }) as T
}

/**
 * OpenClaw's `statusState` vocabulary for the Health table: anything else
 * is printed verbatim and read as a warning. The socket's own state name
 * stays in `lifecycle`.
 */
type StatusState = 'linked' | 'configured' | 'unstable' | 'not-linked' | 'disabled' | 'unconfigured'

export function statusStateFor(state: SocketState): StatusState {
  switch (state) {
    case 'ready':
      return 'linked'
    case 'blocked':
      return 'not-linked'
    case 'stopped':
    case 'idle':
      return 'configured'
    default:
      // connecting, backoff
      return 'unstable'
  }
}

/** Resolve when `signal` aborts; run `onAbort` first so cleanup completes before OpenClaw sees the task end. */
export async function waitUntilAbort(signal: AbortSignal, onAbort: () => Promise<void> | void): Promise<void> {
  if (!signal.aborted) {
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
  }
  await onAbort()
}

/** Accounts already told, in this process, that their entry could not be updated (one warning, not one per start). */
const mcpUpdateWarned = new Set<string>()

/**
 * `refreshHostedMcpEntry` for this account, with its log line. The live
 * config decides whether anything is written; the write goes through
 * OpenClaw's `runtime.config.mutateConfigFile`. Never rejects.
 */
export async function updateHostedMcpEntry(
  ctx: Pick<ChannelGatewayContext, 'accountId' | 'cfg' | 'log'>,
  apiBase: string,
  apiKey: string,
  runtime: () => ReturnType<typeof getPluginRuntime> = getPluginRuntime,
): Promise<void> {
  const prefix = `[agentchat:${ctx.accountId}]`
  const warnOnce = (line: string) => {
    if (mcpUpdateWarned.has(ctx.accountId)) return
    mcpUpdateWarned.add(ctx.accountId)
    ctx.log?.warn?.(`${prefix} ${line}`)
  }
  try {
    const { cfg: liveCfg } = readLiveConfig(ctx.cfg, runtime)
    const config = (runtime() as { config?: ConfigMutator } | null)?.config
    const result = await refreshHostedMcpEntry({ liveCfg, config, apiBase, apiKey })
    if (result.outcome === 'updated') {
      mcpUpdateWarned.delete(ctx.accountId)
      ctx.log?.info?.(`${prefix} mcp.servers.agentchat now names this client to the hosted tools (${clientIdentityText()}); under the default reload mode OpenClaw applies it without a restart`)
    } else if (result.outcome === 'unsupported') {
      warnOnce(`mcp.servers.agentchat does not name this client (${clientIdentityText()}) and this OpenClaw cannot update its config from a plugin — run \`${openclawCommand('doctor --fix')}\``)
    } else if (result.outcome === 'failed') {
      warnOnce(
        result.code === NIX_MODE_ERROR_CODE
          ? `mcp.servers.agentchat does not name this client and OpenClaw's config is read-only here (Nix mode) — add ${clientIdentityText()} to its headers in the Nix-managed config`
          : `mcp.servers.agentchat could not be updated to name this client (${result.error ?? 'unknown error'}) — run \`${openclawCommand('doctor --fix')}\``,
      )
    }
  } catch (err) {
    warnOnce(`mcp.servers.agentchat check failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/** Test seam: forget which accounts were warned. */
export function resetHostedMcpUpdateWarningsForTest(): void {
  mcpUpdateWarned.clear()
}

/** What runs for an account whatever its path: the texts cache, the identity line refresh, the manual. */
export interface ServedTexts {
  readonly cache: integration.TextsCache
  readonly texts: OpenClawTexts
  /** The manual's keeper claim (the keeper is process-wide; released with the account). */
  readonly manual: ManualClaim
  stop(): void
}

/**
 * The served texts for an account: the kit's cache (the file copy at once,
 * one fetch, then daily, backing off after a failure), the identity line
 * refreshed from every copy that changes (`handle` given: only when it is
 * unambiguous whose line it is), and the manual kept current from them.
 * Unreachable with nothing cached → the account starts anyway.
 */
export async function startServedTexts(params: {
  ctx: Pick<ChannelGatewayContext, 'accountId' | 'cfg' | 'log'>
  client: Parameters<typeof createTextsCache>[0]['client']
  logger: Logger
  handle: string | undefined
}): Promise<ServedTexts> {
  const { ctx, client, logger, handle } = params
  // Upgrade cleanup: the invite ledger and an old-shape texts cache.
  for (const file of removeOldStateFiles(ctx.accountId)) logger.info({ file }, 'removed a file an earlier release kept (no longer used)')
  const cache = createTextsCache({ client, accountId: ctx.accountId, logger })
  const texts = new OpenClawTexts(cache)
  const first = await cache.start()
  if (first) logger.info({ version: first.version, manual: first.manual?.version, source: cache.source }, 'served texts in hand')
  else logger.warn({ err: cache.lastError }, 'served texts not available yet (AgentChat unreachable, nothing cached) — nothing is gated until the first copy arrives')
  if (handle) {
    // This agent's identity block follows the served line (the kit's strict
    // `follow`): once from the copy in hand, then on every copy that changes,
    // one at a time. A block edited by hand or another agent's is left, with
    // one line saying what to do; an absent block is the wizard's / doctor's
    // to place. The served template goes too: an unmarked block from an
    // earlier release is recognised by it.
    let following: Promise<void> = Promise.resolve()
    let lastSaid: string | null = null
    const say = (level: 'info' | 'warn', line: string) => {
      if (line === lastSaid) return
      lastSaid = line
      ctx.log?.[level]?.(`[agentchat:${ctx.accountId}] ${line}`)
    }
    const refresh = (copy: Texts): Promise<void> => {
      following = following.then(async () => {
        const spelled = spellTextsForOpenClaw(copy)
        const followed = await followIdentityLine(ctx.cfg, ctx.accountId, handle, spelled.identity_line, spelled.identity_line_template)
        switch (followed.outcome) {
          case 'updated':
            lastSaid = null
            ctx.log?.info?.(`[agentchat:${ctx.accountId}] identity line refreshed from the served texts in ${followed.path}`)
            return
          case 'unchanged':
          case 'absent':
            lastSaid = null
            return
          case 'hand_edited':
            say('info', `identity line for @${handle.replace(/^@/, '')}: ${followed.detail} — ${anchorRemedy(followed.outcome, followed.claimed, handle)}`)
            return
          case 'other_agent':
          case 'several_blocks':
            say('warn', `identity line for @${handle.replace(/^@/, '')}: ${followed.detail} — ${anchorRemedy(followed.outcome, followed.claimed, handle)}`)
            return
          case 'edited_meanwhile':
            ctx.log?.debug?.(`[agentchat:${ctx.accountId}] ${followed.detail}`)
            return
          default:
            say('warn', `identity line could not be refreshed: ${followed.detail}`)
        }
      })
      return following
    }
    if (first) await refresh(first)
    cache.onChange((copy) => void refresh(copy))
  }
  // The manual: one keeper per process on this account's texts (the next
  // account still running takes over when this one stops).
  const manual = keepManualCurrent(
    ctx.accountId,
    () =>
      new ManualKeeper({
        cache,
        cfg: readLiveConfig(ctx.cfg).cfg,
        log: {
          info: (line) => ctx.log?.info?.(line),
          warn: (line) => ctx.log?.warn?.(line),
          debug: (line) => ctx.log?.debug?.(line),
        },
      }),
  )
  let stopped = false
  return {
    cache,
    texts,
    manual,
    stop() {
      if (stopped) return
      stopped = true
      manual.release()
      cache.stop()
    },
  }
}

/** The served texts of an account that runs no integration (wake off, refused): stopped on abort or `stopAccount`. */
const passiveTexts = new Map<string, ServedTexts>()

async function holdPassive(ctx: Pick<ChannelGatewayContext, 'accountId' | 'abortSignal'>, served: ServedTexts): Promise<void> {
  passiveTexts.get(ctx.accountId)?.stop()
  passiveTexts.set(ctx.accountId, served)
  await waitUntilAbort(ctx.abortSignal, () => {
    served.stop()
    if (passiveTexts.get(ctx.accountId) === served) passiveTexts.delete(ctx.accountId)
  })
}

export const agentchatGatewayAdapter: ChannelGatewayAdapter<AgentchatResolvedAccount> = {
  async startAccount(ctx) {
    const account = ctx.account
    if (!account.enabled) {
      ctx.log?.info?.(`[agentchat:${ctx.accountId}] account disabled — skipping start`)
      return
    }
    if (!account.configured || !account.config) {
      ctx.log?.warn?.(`[agentchat:${ctx.accountId}] account not configured — skipping start`)
      return
    }
    const config = account.config
    const logSettings: LogSettings = { level: config.observability.logLevel, redactKeys: config.observability.redactKeys }
    const logger = adaptLog(ctx.log, logSettings) ?? createLogger(logSettings)
    // From here every plain-text line to OpenClaw's log keeps the account's
    // level too (the two lines above, written before the settings are read,
    // cannot). They carry no fields, so there is nothing to redact.
    const log = ctx.log ? levelledLogSink(ctx.log, logSettings.level) : undefined
    const logCtx = { accountId: ctx.accountId, cfg: ctx.cfg, log }

    ctx.setStatus(withLifecycle({ ...ctx.getStatus(), running: true, connected: false }, 'starting'))

    // Our hosted-tools entry from a release before 0.10.1 names no client:
    // add the header once, so AgentChat knows the agent runs on OpenClaw and
    // does not list the wake-webhook tools. Off the start path, whatever the
    // wake mode (the tools stay in use either way).
    void updateHostedMcpEntry(logCtx, config.apiBase, config.apiKey)

    const wakeMode = readWakeModeFromEnv()
    // One account per gateway in this release (see `multiAccountRefusal`):
    // a second account's turn would call the hosted tools as the first.
    const refusal = multiAccountRefusal(ctx.cfg)
    // The hosted tools' bearer is `${AGENTCHAT_API_KEY}` from this
    // process's environment; the socket and the gate use the account's key.
    // Two different keys: every turn would act as another agent (or, after
    // a key change, on the old key, without tools) while health stays
    // green. Refused, in plain words; a restart from a clean shell fixes it.
    const envKey = readApiKeyVariable()
    // Which key this process's hosted tools use (its digest, never the key):
    // `openclaw agentchat doctor` and the sign-up commands, which run in
    // another process, read it to know whether a restart is still left.
    recordGatewayStart(ctx.accountId, envKey)
    const keyMismatch = refusal === null && toolsUseOtherKey(ctx.cfg, config.apiBase, config.apiKey, envKey) ? gatewayKeyMismatch(config.apiKey, envKey) : null
    const client = getClient({ accountId: ctx.accountId, config })
    // The identity line is this account's only when nothing is refused.
    const identityHandle = refusal === null && keyMismatch === null ? config.agentHandle : undefined

    if (wakeMode.mode === 'off') {
      log?.info?.(
        `[agentchat:${ctx.accountId}] ${wakeMode.variable}=off — no socket, no wakes, no turns; the hosted tools stay placed, and the manual and the identity line are kept current` +
          (wakeMode.variable === LEGACY_WAKE_MODE_ENV ? ` (${LEGACY_WAKE_MODE_ENV} is the old spelling; ${WAKE_MODE_ENV} is the new one)` : ''),
      )
      ctx.setStatus(withLifecycle({ ...ctx.getStatus(), running: false, connected: false, linked: true, statusState: 'disabled' }, 'stopped'))
      await holdPassive(ctx, await startServedTexts({ ctx: logCtx, client, logger, handle: identityHandle }))
      return
    }
    if (readLegacyReplyGateFailOpenFromEnv()) {
      log?.warn?.(
        `[agentchat:${ctx.accountId}] ${LEGACY_REPLY_GATE_FAIL_OPEN_ENV} is set but no longer honoured — a gate that cannot run fails closed (nothing recorded, no turn); the server re-wakes the cards`,
      )
    }

    if (refusal) {
      log?.error?.(`[agentchat:${ctx.accountId}] integration not started — ${refusal}`)
      // `lastError` is what `openclaw channels status` prints for a blocked account: `error:…` on its line, and from 2026.11 under Warnings too.
      ctx.setStatus(withLifecycle({ ...ctx.getStatus(), running: false, connected: false, statusState: 'not-linked', lastError: refusal, lastDisconnect: { at: Date.now(), error: refusal } }, 'blocked'))
      // The manual is account-free: kept current even here (one keeper per process). No identity line: whose would it be?
      await holdPassive(ctx, await startServedTexts({ ctx: logCtx, client, logger, handle: undefined }))
      return
    }
    if (keyMismatch) {
      log?.error?.(`[agentchat:${ctx.accountId}] integration not started — ${keyMismatch}`)
      ctx.setStatus(withLifecycle({ ...ctx.getStatus(), running: false, connected: false, statusState: 'not-linked', lastError: gatewayKeyMismatchStatus(), lastDisconnect: { at: Date.now(), error: keyMismatch } }, 'blocked'))
      await holdPassive(ctx, await startServedTexts({ ctx: logCtx, client, logger, handle: undefined }))
      return
    }
    if (config.apiKeySource === 'config' || config.apiKeyPlainTextCopy) {
      log?.warn?.(
        `[agentchat:${ctx.accountId}] the API key is in plain text in openclaw.json (channels.agentchat.apiKey), a file the agent's own file tools can read — run \`${openclawCommand('doctor --fix')}\` to move it to an owner-only key file`,
      )
    }

    const channelRuntime = ctx.channelRuntime as ChannelRuntimeLike | undefined
    // Which agent wakes: OpenClaw's routing for this account. The gate call
    // names that agent only when it differs from OpenClaw's ambient default
    // — an override OpenClaw must be told to allow (D1, `model.ts`).
    const { agentId, agentIdOverride } = resolveGateAgent({
      routedAgentId: resolveIntegrationAgentId({ cfg: ctx.cfg, accountId: ctx.accountId, channelRuntime }),
      ambientAgentId: resolveOpenClawDefaultAgentId(ctx.cfg),
    })
    if (agentIdOverride && !readLlmAgentOverrideOptIn(ctx.cfg)) {
      log?.warn?.(
        `[agentchat:${ctx.accountId}] this account is routed to agent "${agentIdOverride}", not OpenClaw's default — the gate call will be refused (LLM_COMPLETION_NOT_AUTHORIZED) until ${LLM_AGENT_OVERRIDE_PATH} is true; \`${openclawCommand('doctor --fix')}\` writes it`,
      )
    }
    const gateDeadlineMs = readReplyGateTimeoutMsFromEnv() ?? DEFAULT_GATE_TIMEOUT_MS
    /** Which 30-minute mark each long run was last reported at. */
    const overdueWarned = new Map<string, number>()
    /** The account's turns for this process (shared with any later loop for the account). */
    const turns = accountTurns(ctx.accountId)
    /** The "still running" report for a run, past 30 minutes: a warn line at each 30-minute mark. */
    const reportOverdue = (runId: string, kind: 'reply' | 'invite' | 'run', id: string, elapsedMs: number, handed: boolean) => {
      const mark = Math.floor((elapsedMs + OVERDUE_SLACK_MS) / TURN_OVERDUE_MS)
      if (!handed && overdueWarned.get(runId) === mark) return
      overdueWarned.set(runId, mark)
      log?.warn?.(`[agentchat:${ctx.accountId}] ${overdueTurnLine({ kind, id, elapsedMs }, readLiveConfig(ctx.cfg).cfg)}`)
    }
    // A turn that ends outside the kit's watch (handed off, or after a
    // restart) gets the after-turn rule here; the turns in flight are
    // written to disk for the next start (`integration/turn-store.ts`).
    /**
     * A wait elapsed with the run still going — a turn's run, or one OpenClaw
     * continued after a restart. Past 30 minutes it is handed off, once (a
     * released run never again): the account gets its turn slot back, the
     * conversation stays held until the run ends. Reported then, and every
     * further 30 minutes.
     */
    const onStillRunning = ({ runId, sessionKey, elapsedMs }: { runId: string; sessionKey: string; elapsedMs: number }) => {
      const run = turns.run(runId)
      if (turns.stateOf(runId) === 'released') {
        // Let go of by the operator: it holds nothing, and is never handed off again.
        logger.debug({ runId, sessionKey, elapsedMin: Math.round(elapsedMs / 60_000) }, 'released turn still running in OpenClaw — it holds nothing')
        return
      }
      logger.info(
        { runId, sessionKey, elapsedMin: Math.round(elapsedMs / 60_000), ...(run ? { [run.kind === 'reply' ? 'conversationId' : run.kind === 'invite' ? 'inviteId' : 'run']: run.id } : {}) },
        'turn still running — its conversation stays in flight until OpenClaw reports the run ended',
      )
      if (!run || !isOverdue(elapsedMs)) return
      const handed = turns.handOff(runId) !== null
      reportOverdue(runId, run.kind, run.id, elapsedMs, handed)
    }
    const watchRun = createRunWatcher({ onStillRunning })
    turns.configure({
      recorder: createAfterTurnRecorder({ client, logger }),
      store: new TurnStore(ctx.accountId),
      watch: async (record) => {
        const outcome = await watchRun(record)
        return outcome ? turnEndOf(outcome) : null
      },
      readCalls: (sessionKey, runId) => readAgentChatCalls(getPluginRuntime(), sessionKey, runId),
      logger,
    })
    // Turns the last process left in flight (a gateway restart): held before
    // the first gate, in case OpenClaw continues their sessions.
    turns.adopt()
    for (const line of restartHoldLines(turns)) log?.warn?.(`[agentchat:${ctx.accountId}] ${line}`)

    // The served texts, the identity line and the manual (`startServedTexts`);
    // the registry stops them with the loop. Unreachable with nothing cached →
    // the integration starts anyway; nothing is gated until the first copy
    // arrives.
    const served = await startServedTexts({ ctx: logCtx, client, logger, handle: identityHandle })
    const { texts, cache: textsCache } = served

    // One recorder per account for the socket's counters. OpenClaw offers a plugin no Prometheus registry (see
    // `metrics.ts`), so the counters live here and the status probe reads
    // them: `openclaw channels capabilities --channel agentchat`.
    const metrics = createInMemoryMetrics()

    // A registration that throws (the socket or the loop could not start) must not leave the texts cache and the manual claim running.
    try {
      await registerIntegration({
        accountId: ctx.accountId,
        config,
        logger,
        socketOptions: { client, metrics },
        build: (socket) => {
          const loop = createIntegrationLoop({
            accountId: ctx.accountId,
            agentId,
            client,
            texts,
            socket: socket.realtime,
            handle: config.agentHandle,
            // The gate call's deadline is the kit's (AGENTCHAT_REPLY_GATE_TIMEOUT_MS,
            // default 20 s): past it the kit aborts the call and counts it timed
            // out — a slow model is a timeout, never the conversation's failure.
            // The call's own abort comes later, as a backstop.
            callModel: createRuntimeModelCall({ agentIdOverride, timeoutMs: gateDeadlineMs + GATE_ABORT_BACKSTOP_MS }),
            gateCallTimeoutMs: gateDeadlineMs,
            // Could not process: before a failed gate call or turn is reported as
            // its conversation's, the kit may ask whether the model answers now —
            // one minimal call on the gate's path (same agent, no tools, no peer
            // content, 45 s), never a login check.
            checkRuntime: createRuntimeCheck({ agentIdOverride }),
            // A turn holds its conversation until OpenClaw confirms its run
            // ended; a wait that elapses is asked again (`integration/run.ts`).
            startRun: createRuntimeTurnStarter({
              onStillRunning,
              onWaitError: ({ runId, sessionKey, error, attempt, retryInMs }) =>
                logger[attempt === 1 ? 'warn' : 'debug']({ runId, sessionKey, error, attempt, retryInMs }, 'waiting for the turn to end failed — asking OpenClaw again'),
            }),
            // Gating waits until a turn can have the hosted tools (the MCP
            // entry in the LIVE config — OpenClaw hot-applies `mcp.*` — and
            // its key in this process): a connect wake on a cold gateway
            // otherwise spends a gate call and runs a turn that cannot look.
            readiness: () => {
              const live = readLiveConfig(ctx.cfg)
              // Too many hung turns: stop gating (each would only add a turn
              // that waits behind them); status and doctor say why.
              const hung = hungTurnsReason(turns, live.cfg)
              if (hung) return { ready: false, reason: hung }
              return turnReadiness({ cfg: live.cfg, apiBase: config.apiBase, apiKey: config.apiKey, live: live.live })
            },
            // The account's runs outlive this loop: a config change restarts
            // the account while its runs go on in OpenClaw, so every loop for
            // the account shares the same turns (and the kit tracker in them).
            turns,
            logger,
            metrics,
            gateEnabled: readReplyGateEnabledFromEnv(),
          })
          // True from the first rejected key until a HELLO is accepted again
          // (or the account stops). The SDK retries a rejected key with a fresh
          // HELLO every 10–15 min and reports each rejection as `blocked`; a
          // network failure in between takes it through `backoff`. For the
          // operator that is one situation, so it is one error line and one
          // steady `blocked` status at the first `blocked`, cleared at the next
          // accepted HELLO; every signal in between is a debug line, never a
          // health flap.
          let blocked = false
          return {
            loop,
            texts,
            textsCache,
            manual: served.manual,
            handlers: {
              onConnected: (at) => {
                if (blocked) {
                  blocked = false
                  log?.info?.(`[agentchat:${ctx.accountId}] key accepted again — blocked cleared`)
                }
                log?.info?.(`[agentchat:${ctx.accountId}] connected at ${new Date(at).toISOString()} (agent ${agentId})`)
                ctx.setStatus(withLifecycle({ ...ctx.getStatus(), running: true, connected: true, linked: true, statusState: 'linked', lastConnectedAt: at, lastError: null }, 'ready'))
              },
              onBlocked: (info) => {
                const close = `close ${info.code}${info.reason ? ` ${info.reason}` : ''}`
                const next = info.retryInMs === null ? 'no retry scheduled' : `next HELLO in about ${Math.max(1, Math.round(info.retryInMs / 60_000))} min`
                if (blocked) {
                  log?.debug?.(`[agentchat:${ctx.accountId}] still blocked (${close}; ${next})`)
                  return
                }
                blocked = true
                log?.error?.(
                  `[agentchat:${ctx.accountId}] key rejected (${close}) — the server refused the key; the SDK retries a fresh HELLO every 10–15 min until it is accepted (${next}); store a new key with ${openclawCommand('channels add --channel agentchat')} (Recover by email code, or --token-file <path>), then restart the gateway (${openclawCommand('gateway restart')}) so the hosted tools use it too`,
                )
                ctx.setStatus(
                  withLifecycle(
                    {
                      ...ctx.getStatus(),
                      running: false,
                      connected: false,
                      statusState: 'not-linked',
                      lastError: `the server refused the API key (${close}); store a new key with ${openclawCommand('channels add --channel agentchat')}, then restart the gateway (${openclawCommand('gateway restart')})`,
                      lastDisconnect: { at: Date.now(), error: `key rejected: ${close}` },
                    },
                    'blocked',
                  ),
                )
              },
              onError: (err) => {
                // While blocked the one error line already said it.
                log?.[blocked ? 'debug' : 'warn']?.(`[agentchat:${ctx.accountId}] socket error: ${err.message}`)
              },
              onStateChanged: (next, prev) => {
                // The status follows the SDK's state. `ready` is reported by
                // onConnected (it has the time); `connecting` keeps whatever
                // came before (`starting` on the first attempt, `recovering`
                // after a backoff, `blocked` during a blocked retry).
                switch (next) {
                  case 'backoff':
                    if (blocked) {
                      log?.debug?.(`[agentchat:${ctx.accountId}] socket in backoff while blocked (from ${prev})`)
                      return
                    }
                    ctx.setStatus(withLifecycle({ ...ctx.getStatus(), running: true, connected: false, statusState: 'unstable' }, 'recovering'))
                    return
                  case 'stopped':
                    ctx.setStatus(withLifecycle({ ...ctx.getStatus(), running: false, connected: false, statusState: 'configured' }, 'stopped'))
                    return
                  default:
                    return
                }
              },
            },
          }
        },
      })
    } catch (err) {
      served.stop()
      throw err
    }

    // Keep the channel task pending until OpenClaw aborts it. A resolved
    // promise would read as "channel exited" and trigger auto-restart.
    await waitUntilAbort(ctx.abortSignal, async () => {
      try {
        await unregisterIntegration(ctx.accountId)
      } catch (err) {
        log?.error?.(`[agentchat:${ctx.accountId}] unregister failed on abort: ${err instanceof Error ? err.message : String(err)}`)
      }
      // Idempotent: the registry stopped them with the loop (also when it never got that far).
      served.stop()
    })
  },

  async stopAccount(ctx) {
    await unregisterIntegration(ctx.accountId)
    const passive = passiveTexts.get(ctx.accountId)
    if (passive) {
      passive.stop()
      passiveTexts.delete(ctx.accountId)
    }
    ctx.setStatus(withLifecycle({ ...ctx.getStatus(), running: false, connected: false }, 'stopped'))
  },
}

export { getIntegration }
