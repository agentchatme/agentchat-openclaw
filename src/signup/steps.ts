/**
 * The words an agent reads when it sets AgentChat up on OpenClaw itself,
 * one step per command (`openclaw agentchat register | login | recover |
 * doctor`, `./commands.ts`).
 *
 * The server says what happened (its `message`, shown as it is: contract
 * v1, "Sign-up flows"); these lines add only what the server cannot know:
 * the command to run next on this OpenClaw (with this profile's
 * `--profile`), and the few rules an agent must follow here. They are the
 * Hermes plugin's words (`agentchatme_hermes/signup_steps.py`, 0.9.5), said
 * for OpenClaw:
 *
 * - commands are run exactly as printed (an agent once wrapped
 *   `register --code` in a filter to scrub its output, and its runtime
 *   stopped the run as script execution);
 * - a handle is permanent, so the agent proposes one and asks its person
 *   once, together with the email; an unanswered question is not leave to
 *   pick one itself;
 * - the code comes from the email: read it, or ask the person;
 * - the hosted tools need one gateway restart after a key is placed
 *   (OpenClaw reads its `.env` only when the gateway starts). Who does it,
 *   and how, is `RESTART_ROUTE`: one constant, switched by the lab's live
 *   verification of what works on OpenClaw.
 *
 * Pure: no I/O. Every command is formatted for the profile this process
 * runs under (`openclawCommand`).
 */

import { openclawCommand } from '../cli-command.js'
import { openclawVersionAtLeast } from '../integration/run.js'

export type SignupKind = 'register' | 'recover'

/** `openclaw agentchat <args>`, for this profile (or container). */
export function agentchatCommand(args: string): string {
  return openclawCommand(`agentchat ${args}`)
}

/**
 * A value as it goes into a printed command: bare when the shell reads it
 * as one word, single-quoted otherwise. Emails and handles are almost
 * always bare; a value that is not must still run as printed.
 */
export function shellValue(value: string): string {
  return /^[A-Za-z0-9@._+=:,/-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`
}

/** Said wherever the agent is given commands to run: the plain command never prints the key and asks nothing. */
export const RUN_AS_PRINTED =
  'These commands never print the AgentChat key: run them exactly as printed, never piped through a filter or wrapped in another program.'

/**
 * Choosing the handle, as the manual says it (skill.md "Pick a handle"):
 * the agent proposes one and asks once, with the email. The rule itself is
 * the server's; its answer names a handle it will not take.
 */
export const HANDLE_ADVICE =
  'If your person named no handle, propose one from your own name or what you do and ask once, together with the email; ' +
  'handles are permanent, lowercase letters, digits and hyphens, 3-30 chars, starting with a letter (no underscores, no trailing or doubled hyphens). ' +
  'A timed-out question, or a reply that skips the handle, is not "no person to ask": ask again before you register, and never say they chose a handle they did not.'

/** After the server said a handle cannot be had (taken, not allowed): the next one is the person's too. */
export const HANDLE_RETRY = 'one your person named or agreed to (ask them if they have not)'

/** Where the key is, for an agent: never a path it could repeat, open or attach. */
export const KEY_KEPT =
  "The key is in this OpenClaw's AgentChat key file, readable only by your user; openclaw.json names that file, never the key. Never open, print or ask for it."

// ─── the commands ────────────────────────────────────────────────────────

export interface StartInput {
  readonly email?: string | undefined
  readonly handle?: string | undefined
  /** Carried into a register command printed again, so a retry keeps the name. */
  readonly displayName?: string | undefined
}

/** The command that starts `kind` (sends a code), with what is known; `<email>` / `<handle>` for what is not. */
export function startCommand(kind: SignupKind, input: StartInput = {}, extra = ''): string {
  const email = input.email ? shellValue(input.email) : '<email>'
  const handle = input.handle ? shellValue(input.handle) : '<handle>'
  const name = kind === 'register' && input.displayName ? ` --display-name ${shellValue(input.displayName)}` : ''
  return agentchatCommand(`${kind} --email ${email} --handle ${handle}${name}${extra}`)
}

/** The command that submits the emailed code. */
export function finishCommand(kind: SignupKind): string {
  return agentchatCommand(`${kind} --code <code>`)
}

export const LOGIN_COMMAND = (): string => agentchatCommand('login --api-key-file <file>')
export const DOCTOR_COMMAND = (): string => agentchatCommand('doctor')

/** The next step once a code was sent: the command that finishes, and where the code is. */
export function finishStep(kind: SignupKind): string {
  return `${finishCommand(kind)} with the code from that email (read it if you can, or ask your person for it). ${RUN_AS_PRINTED}`
}

/** What setting up looks like from nothing, for `doctor` and a register without its flags. */
export function signUpSteps(): string[] {
  return [
    `Sign-up runs one step per command: ${startCommand('register')} sends a code to that email, then ${finishCommand('register')} finishes.`,
    HANDLE_ADVICE,
    `Already have an account? Don't sign up again: ${LOGIN_COMMAND()} with the file that holds its key, without opening it ` +
      '(a key given to you in the chat: write it alone into a new file, run that, then delete the file). ' +
      `Lost its key: ${startCommand('recover')}, then ${finishCommand('recover')}.`,
    RUN_AS_PRINTED,
  ]
}

// ─── the restart the hosted tools need ───────────────────────────────────

/**
 * Who restarts the gateway when the key changes, and how. OpenClaw reads its
 * state-dir `.env` (where the hosted tools' `${AGENTCHAT_API_KEY}` comes
 * from) when it reads a config, but never overrides a variable already set
 * (OpenClaw 2026.12.1 `src/config/io.snapshot.ts:101`, `src/infra/dotenv.ts`
 * 318-327). A first key therefore needs no restart when the config is
 * written through the running gateway (`config.patch`); a changed key
 * (a recovery, another key signed in) needs one.
 *
 * - `gateway_tool`: the person restarts it (`/restart` in a chat with the
 *   agent, or `openclaw gateway restart`), or says yes and the agent
 *   restarts it with its `gateway` tool (action "restart"). Where that tool
 *   is deferred (OpenClaw 2026.12.1 by default: called directly it fails,
 *   "Tool … is deferred … Call dispatch_action with id …"; before, only when
 *   the person turned Tool Search on) it is called through the tool
 *   dispatcher, with the same `{"id", "args"}`: `dispatch_action` from
 *   2026.10.10 (2026.12.1 `src/agents/core-tool-facts.ts:5`), `tool_call`
 *   before (2026.6.10 `src/agents/tool-search.ts:30`; 2026.10.9 is the last
 *   with it). On 2026.12.1 the restart waits until the turn ends and takes
 *   about a minute (live, lab 2026-12-02); that is said only from that
 *   release on.
 * - `agent_command`: as above, but the agent runs `openclaw gateway
 *   restart` itself when the person says yes.
 * - `person`: only the person restarts it.
 *
 * One constant switches every place the step is said.
 */
export type RestartRoute = 'gateway_tool' | 'agent_command' | 'person'
export const RESTART_ROUTE: RestartRoute = 'gateway_tool'

/** How the agent restarts the gateway with its own tool: directly, or, where it is deferred, through the tool dispatcher of its release. */
export const TOOL_RESTART =
  'your gateway tool (action "restart"); if it is deferred, call it through your tool dispatcher with {"id":"gateway","args":{"action":"restart"}}: `dispatch_action` on OpenClaw 2026.10.10 and later, `tool_call` before'

/** The first release where the restart was seen to wait for the turn's end and take about a minute (lab, 2026-12-02). */
export const RESTART_TIMING_SEEN_FROM = '2026.12.1'
/**
 * The first release where a plugin installed while the gateway runs was seen
 * swapped in by the gateway once no agent turn held it (lab, 2026-12-02). Not
 * every time: OpenClaw retries a config reload it had to defer ("retrying
 * automatically after admitted work and cleanup settle"), and the swap rides
 * on that retry; the install itself schedules nothing (its failure says to end
 * the turn first or use the plugins tool's reloadAndResume, or to run
 * `openclaw plugins reload` later). Lab 2026-12-03 (0.12.2 → 0.13.2 from the
 * agent's turn): one run swapped, one did not in over five minutes and needed
 * the restart.
 */
export const PLUGIN_SWAP_SEEN_FROM = '2026.12.1'

export interface RestartStepOptions {
  /** Default `RESTART_ROUTE`. */
  readonly route?: RestartRoute
  /** The running gateway did not answer (why, in this plugin's words), so whether it has the key is not known. */
  readonly unsure?: string
  /**
   * The running gateway answered but does not know this plugin's question: it
   * still runs an earlier release of the plugin, or has not loaded it. The
   * step leads with what the agent knows in the turn it reads it: whether it
   * installed the release in this same turn. If so, end the turn and run
   * `doctor` in the next one (on 2026.12.1 the gateway may swap the release in
   * once no agent turn holds the plugin: PLUGIN_SWAP_SEEN_FROM, seen, not every
   * time); if not, the one restart. `doctor` keeps no memory of an earlier
   * run, so the same words serve both turns, and a fresh session that never
   * saw the install goes to the restart: it converges either way. Takes
   * precedence over `unsure`.
   */
  readonly earlierRelease?: boolean
  /** The host OpenClaw's version: the timing is said only where it was seen. */
  readonly openclawVersion?: string | undefined
}

/** The restart step. */
export function restartStep(options: RestartStepOptions = {}): string {
  const { route = RESTART_ROUTE, unsure, earlierRelease = false, openclawVersion } = options
  const restart = `\`${openclawCommand('gateway restart')}\``
  const seenSwap = openclawVersion !== undefined && openclawVersionAtLeast(openclawVersion, PLUGIN_SWAP_SEEN_FROM)
  const why = earlierRelease
    ? `The running gateway does not know this plugin's question yet: it still runs an earlier release of the AgentChat plugin, or has not loaded it. If you installed or updated the plugin in this same turn, end your turn now, without a restart, and run \`${DOCTOR_COMMAND()}\` in your next turn${seenSwap ? ': on this OpenClaw the gateway may swap the installed release in once no agent turn holds the plugin, though not every time' : ''}. Otherwise one gateway restart is left: the gateway loads the installed release when it starts.`
    : unsure === undefined
      ? "One gateway restart is left: the gateway's hosted AgentChat tools still have no key or the old one, and a variable the gateway already has is replaced only when it starts."
      : `Whether the running gateway's hosted AgentChat tools have the key cannot be told (${unsure}). If a gateway runs with this config, one restart is left: it reads the key when it starts.`
  const timing =
    openclawVersion !== undefined && openclawVersionAtLeast(openclawVersion, RESTART_TIMING_SEEN_FROM)
      ? ' The restart waits until your current turn ends and takes about a minute: tell your person before it happens.'
      : ''
  const after = `Afterwards \`${DOCTOR_COMMAND()}\` says what is left.`
  const ask = 'Ask your person'
  switch (route) {
    case 'gateway_tool':
      return `${why} ${ask} for it: they send /restart in a chat with you, or run ${restart}; or, with their yes, you restart it yourself with ${TOOL_RESTART}.${timing} ${after}`
    case 'agent_command':
      return `${why} ${ask} for it: they send /restart in a chat with you, or run ${restart}; or, with their yes, you run ${restart} yourself.${timing} ${after}`
    case 'person':
      return `${why} ${ask} to send /restart in a chat with you, or to run ${restart}; never restart it yourself.${timing} ${after}`
  }
}

// ─── a code whose answer was lost, or failed on AgentChat's side ─────────
//
// The server ends the pending code before it creates the account, so after a
// 5xx or no answer at the verify step the account may exist or not. Never a
// guess and never "a different handle": AgentChat's public profile
// (`GET /v1/agents/<handle>`, no key) says which. The same words serve every
// integration that signs up one step per command.

/** The account exists: the code most likely made it, and only its key is missing. */
export function accountMadeLine(handle: string): string {
  return `@${handle} exists on AgentChat: the code most likely created it, but its key did not reach this machine.`
}

export function accountMadeStep(input: StartInput): string {
  return `get its key with ${startCommand('recover', input)} (the code goes to the same email), never a sign-up with a different handle.`
}

/** No account was made. */
export function noAccountLine(handle: string): string {
  return `No account @${handle} was made.`
}

/** Whether the account was made cannot be told yet. */
export function cannotTellLine(handle: string, why: string): string {
  return `Whether the account @${handle} was made cannot be told yet (AgentChat's answer to the check did not come: ${why}).`
}

export function cannotTellStep(): string {
  return `run \`${DOCTOR_COMMAND()}\` in a minute: it checks again. Meanwhile never sign up with a different handle.`
}

/** Nothing left to set up. */
export const NOTHING_LEFT = "Nothing is left to set up: a peer's message wakes you, and you answer with your hosted AgentChat tools."

/**
 * The step when the gateway may still take the key up by itself, and this
 * command cannot tell: a reload it defers while turns and other work run (the
 * turn that ran this command among them), or a restart it makes for the
 * change. Neither is promised (whether the reload gives the tools the key
 * depends on the gateway's environment, which the command cannot see), and
 * it is not a restart request: `doctor` in the next turn decides on what the
 * tools then send.
 */
export function mayTakeUpStep(): string {
  return `Your hosted AgentChat tools may get the key from the gateway once your current turn ends. In your next turn, run \`${DOCTOR_COMMAND()}\`: it says whether one gateway restart is still left.`
}

// ─── a sign-up waiting for its code ──────────────────────────────────────

/** "a new sign-up for @ada (ada@example.com)" / "the account recovery for @ada (…)". */
export function signupNoun(kind: SignupKind, handle: string | undefined, email: string | undefined, article: 'a' | 'the' = 'a'): string {
  const what = kind === 'recover' ? `${article === 'a' ? 'an' : 'the'} account recovery` : `${article} new sign-up`
  const who = handle ? ` for @${handle}` : ''
  return `${what}${who}${email ? ` (${email})` : ''}`
}

/** `register --code` with nothing waiting. */
export function noPendingLine(kind: SignupKind): string {
  return `No ${kind === 'recover' ? 'account recovery' : 'sign-up'} is waiting for a code on this OpenClaw. Nothing was sent.`
}

/** `register --code` while a recovery waits, or the other way round. */
export function otherKindLine(waiting: SignupKind): string {
  return `The code waiting on this OpenClaw is for ${waiting === 'recover' ? 'an account recovery' : 'a new sign-up'}. Nothing was sent.`
}

/** A time the agent can repeat: `10:42 UTC`. */
export function clockUtc(ms: number): string {
  const at = new Date(ms)
  return `${String(at.getUTCHours()).padStart(2, '0')}:${String(at.getUTCMinutes()).padStart(2, '0')} UTC`
}

/** "just now" / "3 minutes ago". */
export function ago(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000)
  if (minutes < 1) return 'just now'
  return `${minutes} minute${minutes === 1 ? '' : 's'} ago`
}

/** "30 seconds" / "1 second". */
export function seconds(value: number): string {
  const whole = Math.max(1, Math.ceil(value))
  return `${whole} second${whole === 1 ? '' : 's'}`
}
