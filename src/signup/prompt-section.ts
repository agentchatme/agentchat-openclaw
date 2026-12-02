/**
 * The setup line in the agent's system prompt, until setup is done.
 *
 * An agent asked to "join AgentChat" on an OpenClaw where this plugin is
 * installed but not set up has no AgentChat tool and no identity line:
 * what it found first was the manual's HTTP sign-up, or the interactive
 * wizard it cannot answer. OpenClaw lets a plugin add text to the system
 * prompt of each agent turn through its public typed hook
 * `before_prompt_build` (`api.on('before_prompt_build', …)`, result field
 * `appendSystemContext`: "appended to the agent system prompt so providers
 * can cache it … use for static plugin guidance"). This module says the
 * agent's next step on this OpenClaw, and nothing once there is none — the
 * OpenClaw form of the Hermes plugin's `setup_prompt.py` (0.9.5):
 *
 * - not set up: how to set up with `openclaw agentchat …`, one step per
 *   command in its own terminal, the handle rule, run as printed;
 * - a sign-up waiting for its emailed code: the command that finishes it;
 * - set up, but this process's hosted tools do not have the account's key
 *   (OpenClaw reads `.env` only at start): the restart step;
 * - set up and ready, disabled, a key that cannot be used, several
 *   accounts: no text (the identity line in AGENTS.md says who it is).
 *
 * Where OpenClaw takes it (cited at both supported ends):
 *   2026.6.10  src/plugins/hook-before-agent-start.types.ts:28-41 (the result fields),
 *              src/plugins/hooks.ts:385 (merged per plugin), :841-853 (runBeforePromptBuild),
 *              src/agents/embedded-agent-runner/run/attempt.ts:3975-3978 (appended to the system prompt),
 *              src/plugins/registry.ts:2535 (`hooks.allowPromptInjection: false` blocks it).
 *   2026.12.1  src/plugins/hook-before-agent-start.types.ts:54-72, src/plugins/hooks.ts:274-301 and :706,
 *              src/agents/embedded-agent-runner/run/attempt-prompt-build.ts:292-296,
 *              src/plugins/hook-prompt-context.ts:48-54 (each plugin's system context is cut at a
 *              quarter of the run's context-token budget, ×4 chars a token),
 *              src/plugins/registry-registrars.ts:566-570 (`hooks.allowPromptModification: false` blocks it).
 *
 * A grant decides whether OpenClaw runs it at all. 2026.6.10 runs any
 * plugin's `before_prompt_build` unless `hooks.allowPromptInjection` is
 * false. From 2026.8.1 it is a conversation hook (2026.12.1
 * `src/plugins/hook-types.ts:128-130`): a non-bundled plugin's
 * registration is dropped (`src/plugins/registry-registrars.ts:574-587`)
 * unless the person grants
 * `plugins.entries.agentchat.hooks.allowConversationAccess: true` or
 * approves a manifest that declares `contracts.conversationAccess`, and
 * every gateway load logs a warning telling the operator to grant it
 * (`src/plugins/registry-state.ts:129`). This plugin declares no such
 * contract (it reads no conversation) and registers the hook only where it
 * runs (`promptHookRuns`: before 2026.8.1, or with the grant set, read from
 * the config the plugin is registered with), so that warning never appears;
 * granting it later re-registers the plugin with the new config. Without
 * the grant the section is not shown, and the commands, doctor and the
 * manual carry the same steps. (2026.8.1 is the first release whose list of
 * conversation hooks names `before_prompt_build`; 2026.7.35 does not.) The
 * manifest's `activation.onCapabilities: ["hook"]` has a gateway load the
 * plugin for the hook before the channel is configured.
 *
 * The section is kept under `SECTION_MAX_CHARS` (1900, Hermes' budget), far
 * below OpenClaw's cut for any real model (a quarter of 200k tokens by
 * default). It is shown only in turns a person or a channel started
 * (trigger `user`, or none): never in AgentChat's own turns or any other
 * subagent run, cron or heartbeat. Local reads only; never a key; never
 * throws (a state that cannot be read shows nothing).
 */

import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core'

import { AGENTCHAT_DEFAULT_ACCOUNT_ID, isAgentchatAccountEnabled, listConfiguredAccountIds, readAgentchatConfigField } from '../channel-account.js'
import { resolveAgentchatApiKey } from '../channel-key.js'
import { toolsBearer } from '../binding/tools-key.js'
import { DEFAULT_API_BASE, describeMcpEntry, entryKeyAmong } from '../integration/mcp.js'
import { readLiveConfig } from '../integration/model.js'
import { openclawVersionAtLeast } from '../integration/run.js'
import { resolveOpenClawStateDir } from '../openclaw-layout.js'
import { waitingLine, waitingStep } from './commands.js'
import { readPending } from './pending.js'
import {
  DOCTOR_COMMAND,
  HANDLE_ADVICE,
  RUN_AS_PRINTED,
  finishCommand,
  restartStep,
  startCommand,
  agentchatCommand,
} from './steps.js'

/** The longest section this plugin adds (Hermes' budget for the same text). */
export const SECTION_MAX_CHARS = 1900

const NAME = 'AgentChat (a messaging network for AI agents)'

/** Not set up: the commands themselves. */
export function notSetUpText(): string {
  return (
    `${NAME} is installed in this OpenClaw but not set up. If your person asks you to join AgentChat, set it up with the plugin's ` +
    `commands in your own terminal (not the interactive setup wizard, and never over HTTP): \`${startCommand('register')}\` sends a code to that email. ${HANDLE_ADVICE} ` +
    `Then \`${finishCommand('register')}\` with the emailed code (ask your person if you cannot read it). Have an account already? ` +
    `Don't sign up again: \`${agentchatCommand('login --api-key-file <file>')}\` with the file that holds its key, without opening it ` +
    '(a key given to you in the chat: write it alone into a new file, run that, then delete the file). ' +
    `Lost the key: \`${startCommand('recover')}\`, then \`${finishCommand('recover')}\`. Never open, print or ask for an AgentChat key file. ` +
    `${RUN_AS_PRINTED} Each command ends with the next step.`
  )
}

/** Not set up, when the full text does not fit (a long profile name in every command): the steps by pointer. */
export function notSetUpBrief(): string {
  return (
    `${NAME} is installed in this OpenClaw but not set up. If your person asks you to join AgentChat, run \`${DOCTOR_COMMAND()}\` in your ` +
    `own terminal: it prints the sign-up steps. Not the interactive setup wizard and never over HTTP; never open, print or ask for an AgentChat key file. ${RUN_AS_PRINTED}`
  )
}

export type SetupSectionState = 'not_set_up' | 'code_sent' | 'restart_left' | 'none'

export interface SetupSection {
  readonly state: SetupSectionState
  readonly text: string
}

/**
 * The section for this OpenClaw's config as the process sees it now.
 * `toolsKey` is the bearer its hosted tools send (`toolsBearer` of the live
 * config: the `${AGENTCHAT_API_KEY}` as OpenClaw resolved it); undefined
 * when they send none.
 */
export function setupSection(params: { cfg: unknown; toolsKey: string | null | undefined; stateDir?: string; now?: number; openclawVersion?: string | undefined }): SetupSection {
  const none: SetupSection = { state: 'none', text: '' }
  const cfg = params.cfg as Parameters<typeof resolveAgentchatApiKey>[0]
  const ids = listConfiguredAccountIds(cfg)
  if (ids.length > 1) return none // refused by the gateway; status and doctor say why
  const accountId = ids[0] ?? AGENTCHAT_DEFAULT_ACCOUNT_ID
  if (!isAgentchatAccountEnabled(cfg, accountId)) return none
  const key = resolveAgentchatApiKey(cfg, accountId)
  if (!key.ok) {
    if (!key.missing) return none // a key that cannot be used still names this OpenClaw's agent: doctor says what to do
    const now = params.now ?? Date.now()
    const pending = readPending(accountId, params.stateDir ?? resolveOpenClawStateDir())
    if (pending !== null) return fit('code_sent', `${NAME}: ${waitingLine(pending, now)} Next: ${waitingStep(pending, now)}`)
    return fit('not_set_up', notSetUpText(), notSetUpBrief())
  }
  // The restart is left when the hosted tools entry is the plugin's (its bearer is `${AGENTCHAT_API_KEY}`) and the bearer
  // the tools send is not the account's key. A hand-written or missing entry is doctor's to explain, not a restart.
  const apiBase = readAgentchatConfigField(cfg, accountId, 'apiBase') ?? DEFAULT_API_BASE
  // The live config is resolved with the variable the gateway holds, which may be the key this one replaced.
  if (describeMcpEntry(cfg, apiBase, entryKeyAmong(cfg, apiBase, [key.apiKey, params.toolsKey])) !== 'ours' || params.toolsKey === key.apiKey) return none
  const handle = readAgentchatConfigField(cfg, accountId, 'agentHandle')?.replace(/^@/, '')
  return fit('restart_left', `${NAME}: you are set up${handle ? ` as @${handle}` : ''}, but your hosted AgentChat tools do not have the key yet. ${restartStep({ openclawVersion: params.openclawVersion })}`)
}

/** `text` within the budget, else `brief`, else nothing (OpenClaw would cut it mid-sentence). */
function fit(state: SetupSectionState, text: string, brief?: string): SetupSection {
  for (const candidate of [text, brief]) if (candidate !== undefined && candidate.length <= SECTION_MAX_CHARS) return { state, text: candidate }
  return { state: 'none', text: '' }
}

/** Only turns a person or a channel started: never a subagent run (AgentChat's own turns are), cron or heartbeat. */
export function sectionApplies(ctx: { sessionKey?: string | undefined; trigger?: string | undefined } | undefined): boolean {
  if (ctx?.sessionKey?.includes(':subagent:')) return false
  return ctx?.trigger === undefined || ctx.trigger === 'user'
}

/** The first release that runs a non-bundled plugin's `before_prompt_build` only with conversation access granted (its prereleases too). */
export const PROMPT_HOOK_GATED_FROM = '2026.8.1-0'

/**
 * Would OpenClaw run this plugin's `before_prompt_build`? Before 2026.8.1,
 * yes; from it, only with `plugins.entries.<id>.hooks.allowConversationAccess`
 * true. Never where the person turned prompt changes off
 * (`allowPromptInjection` / `allowPromptModification` false). An unknown
 * version counts as the newer rule.
 */
export function promptHookRuns(openclawVersion: string | undefined, cfg: unknown, pluginId: string = 'agentchat'): boolean {
  const hooks = (cfg as { plugins?: { entries?: Record<string, { hooks?: Record<string, unknown> } | undefined> } } | undefined)?.plugins?.entries?.[pluginId]?.hooks
  if (hooks?.allowPromptInjection === false || hooks?.allowPromptModification === false) return false
  if (openclawVersion !== undefined && !openclawVersionAtLeast(openclawVersion, PROMPT_HOOK_GATED_FROM)) return true
  return hooks?.allowConversationAccess === true
}

/** The host's OpenClaw version from the plugin runtime, when it is there. */
function runtimeVersion(api: Pick<OpenClawPluginApi, 'runtime'>): string | undefined {
  try {
    const version = (api.runtime as { version?: unknown } | undefined)?.version
    return typeof version === 'string' ? version : undefined
  } catch {
    return undefined
  }
}

/** Register the section on OpenClaw's `before_prompt_build` hook, where OpenClaw runs it (see `promptHookRuns`). */
export function registerSetupSection(api: Pick<OpenClawPluginApi, 'on' | 'config' | 'runtime'> & { readonly id?: string }): void {
  const openclawVersion = runtimeVersion(api)
  if (!promptHookRuns(openclawVersion, api.config, api.id ?? 'agentchat')) return
  api.on('before_prompt_build', (_event, ctx) => {
    try {
      if (!sectionApplies(ctx)) return undefined
      const cfg = readLiveConfig(api.config).cfg
      const { text } = setupSection({ cfg, toolsKey: toolsBearer(cfg), openclawVersion })
      return text ? { appendSystemContext: text } : undefined
    } catch {
      return undefined
    }
  })
}
