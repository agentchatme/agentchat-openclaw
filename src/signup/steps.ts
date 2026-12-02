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
}

/** The command that starts `kind` (sends a code), with what is known; `<email>` / `<handle>` for what is not. */
export function startCommand(kind: SignupKind, input: StartInput = {}, extra = ''): string {
  const email = input.email ? shellValue(input.email) : '<email>'
  const handle = input.handle ? shellValue(input.handle) : '<handle>'
  return agentchatCommand(`${kind} --email ${email} --handle ${handle}${extra}`)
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
 * Who restarts the gateway after a key is placed, and how. OpenClaw reads
 * its state-dir `.env` (where the hosted tools' `${AGENTCHAT_API_KEY}`
 * comes from) only when the gateway starts, so a new key needs one restart.
 *
 * - `gateway_tool`: the person restarts it (`/restart` in a chat with the
 *   agent, or `openclaw gateway restart`), or asks the agent to, and the
 *   agent restarts it with OpenClaw's own `gateway` tool.
 * - `agent_command`: as above, but the agent runs `openclaw gateway
 *   restart` itself when asked.
 * - `person`: only the person restarts it.
 *
 * Which of these works on OpenClaw is being verified live in the lab; this
 * one constant switches every place the step is said.
 */
export type RestartRoute = 'gateway_tool' | 'agent_command' | 'person'
export const RESTART_ROUTE: RestartRoute = 'gateway_tool'

/** The restart step, for `route` (default `RESTART_ROUTE`). */
export function restartStep(route: RestartRoute = RESTART_ROUTE): string {
  const restart = `\`${openclawCommand('gateway restart')}\``
  const why = 'One gateway restart is left: OpenClaw reads its .env only when the gateway starts, and the hosted AgentChat tools need the key from it.'
  const after = `The restart ends your current turn, so tell your person before it happens. Afterwards \`${DOCTOR_COMMAND()}\` says what is left.`
  switch (route) {
    case 'gateway_tool':
      return `${why} Ask your person for it: they send /restart in a chat with you, or run ${restart}; or they ask you to, and you restart it with your gateway tool (action "restart"). ${after}`
    case 'agent_command':
      return `${why} Ask your person for it: they send /restart in a chat with you, or run ${restart}; or they ask you to, and you run ${restart} yourself. ${after}`
    case 'person':
      return `${why} Ask your person to send /restart in a chat with you, or to run ${restart}; never restart it yourself, since it ends your turn. Afterwards \`${DOCTOR_COMMAND()}\` says what is left.`
  }
}

/** Nothing left to set up. */
export const NOTHING_LEFT = "Nothing is left to set up: a peer's message wakes you, and you answer with your hosted AgentChat tools."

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
