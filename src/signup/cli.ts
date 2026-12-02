/**
 * `openclaw agentchat register | login | recover | doctor` — the agent-led
 * setup commands (`./commands.ts`), wired into OpenClaw's CLI under the
 * plugin's `openclaw agentchat` command.
 *
 * The CLI is its own process (not the gateway). The config is read as
 * OpenClaw loaded it for the command (`registerCli`'s `config`) and written
 * through OpenClaw's own transactional writer (`mutateConfigFile` from
 * `openclaw/plugin-sdk/config-mutation`, on the file's source shape, so a
 * `${VAR}` reference is never materialised into `openclaw.json`). The
 * commands that change the sign-up state hold OpenClaw's file lock on the
 * account's sign-up file (`openclaw/plugin-sdk/file-lock`): a second one
 * running at the same time is told so, never interleaved. Both modules are
 * loaded only when a command runs.
 *
 * Every command prints its report, then `Next: …` (stdout when it did what
 * was asked, stderr otherwise) and sets the exit code: 0 done, 2 an input
 * to change, 1 anything else. Nothing here prints or logs a key.
 */

import * as fs from 'node:fs'

import type { OpenClawConfig } from 'openclaw/plugin-sdk/channel-core'

import { integrationStateDir } from '../integration/state.js'
import { BUSY, doctor, login, recoverStart, registerStart, renderReport, submitCode, type Report, type SignupHost } from './commands.js'
import { pendingPath } from './pending.js'
import { DOCTOR_COMMAND, RUN_AS_PRINTED, finishCommand } from './steps.js'

/** The part of a Commander command these commands use (OpenClaw hands the plugin its own Commander). */
export interface CliCommand {
  command(nameAndArgs: string): CliCommand
  description(text: string): CliCommand
  option(flags: string, description?: string, defaultValue?: string | boolean): CliCommand
  action(fn: (...args: any[]) => void | Promise<void>): CliCommand
}

/** How long a lock left by a command that died is honoured before OpenClaw's lock reclaims it. */
const LOCK_STALE_MS = 120_000

/** The host the commands run with in OpenClaw's CLI. */
export function cliHost(accountId: string, config: () => OpenClawConfig | undefined): SignupHost {
  return {
    accountId,
    config: {
      read: () => (config() ?? {}) as OpenClawConfig,
      async write(mutate) {
        const { mutateConfigFile } = await import('openclaw/plugin-sdk/config-mutation')
        const result = await mutateConfigFile({
          base: 'source',
          afterWrite: { mode: 'auto' },
          mutate: (draft) => {
            mutate(draft)
          },
        })
        return result.nextConfig
      },
    },
    async lock<T>(fn: () => Promise<T>): Promise<T | typeof BUSY> {
      const { withFileLock } = await import('openclaw/plugin-sdk/file-lock')
      fs.mkdirSync(integrationStateDir(accountId), { recursive: true, mode: 0o700 })
      try {
        return await withFileLock(pendingPath(accountId), { retries: { retries: 0, factor: 1, minTimeout: 1, maxTimeout: 1 }, stale: LOCK_STALE_MS }, fn)
      } catch (err) {
        if ((err as { code?: unknown } | null)?.code === 'file_lock_timeout') return BUSY
        throw err
      }
    },
  }
}

/** Print a report and set the exit code. */
function emit(result: Report): void {
  const text = `${renderReport(result)}\n`
  if (result.exit === 0) process.stdout.write(text)
  else process.stderr.write(text)
  process.exitCode = result.exit
}

/** Run a command; anything thrown is said in one line (never a stack, never a key) with exit 1. */
async function run(command: () => Promise<Report>): Promise<void> {
  try {
    emit(await command())
  } catch (err) {
    emit({ exit: 1, lines: [`The command stopped: ${err instanceof Error ? err.message : String(err)}.`], next: `run \`${DOCTOR_COMMAND()}\` to see where things stand.` })
  }
}

function usage(text: string, next: string): Report {
  return { exit: 2, lines: [`${text} Nothing was sent.`], next }
}

type StartFlags = { email?: string; handle?: string; displayName?: string; code?: string; newCode?: boolean; account?: string }

function startOrFinish(kind: 'register' | 'recover', opts: StartFlags, host: (accountId: string) => SignupHost): Promise<void> {
  return run(async () => {
    const h = host(opts.account ?? 'default')
    if (opts.code !== undefined) {
      if (opts.email !== undefined || opts.handle !== undefined || opts.displayName !== undefined || opts.newCode) {
        return usage('--code finishes the sign-up the earlier command started: pass it alone.', finishCommand(kind))
      }
      return submitCode(h, kind, opts.code)
    }
    const input = { email: opts.email, handle: opts.handle, displayName: opts.displayName, newCode: opts.newCode }
    return kind === 'register' ? registerStart(h, input) : recoverStart(h, input)
  })
}

/** Add the setup commands to `openclaw agentchat`. */
export function addSignupCommands(root: CliCommand, config: () => OpenClawConfig | undefined): void {
  const host = (accountId: string) => cliHost(accountId, config)

  root
    .command('register')
    .description(
      `Sign this OpenClaw's agent up on AgentChat, one step per command: --email and --handle send a code to that email; --code finishes and sets AgentChat up (the key is saved, never printed). ${RUN_AS_PRINTED}`,
    )
    .option('--email <email>', 'the email the code is sent to')
    .option('--handle <handle>', 'the @handle to register (permanent: agree it with your person)')
    .option('--display-name <name>', 'the name shown next to the @handle')
    .option('--code <code>', 'the code from that email: finishes the sign-up')
    .option('--new-code', 'send a new code although the one already sent still works (only when your person asks)')
    .option('--account <accountId>', 'the AgentChat account', 'default')
    .action((opts: StartFlags) => startOrFinish('register', opts, host))

  root
    .command('login')
    .description("Set AgentChat up with an account's key that is already in a file: the key is checked with AgentChat, saved, and never printed.")
    .option('--api-key-file <path>', 'a file that holds only the key (- reads standard input); never open or print it')
    .option('--account <accountId>', 'the AgentChat account', 'default')
    .action((opts: { apiKeyFile?: string; account?: string }) => run(() => login(host(opts.account ?? 'default'), opts.apiKeyFile)))

  root
    .command('recover')
    .description(
      'Get a new key for an agent whose key is lost, one step per command: --email and --handle send a code to the email it registered with; --code finishes (the old key stops working).',
    )
    .option('--email <email>', 'the email the agent registered with')
    .option('--handle <handle>', 'the @handle to recover (default: the one this OpenClaw is set up as)')
    .option('--code <code>', 'the code from that email: finishes the recovery')
    .option('--new-code', 'send a new code although the one already sent still works (only when your person asks)')
    .option('--account <accountId>', 'the AgentChat account', 'default')
    .action((opts: StartFlags) => startOrFinish('recover', opts, host))

  root
    .command('doctor')
    .description('Where AgentChat stands on this OpenClaw — a sign-up waiting for its code, the key, the placement, the gateway — and the one step left.')
    .option('--offline', 'do not ask AgentChat whether it accepts the key')
    .option('--account <accountId>', 'the AgentChat account', 'default')
    .action((opts: { offline?: boolean; account?: string }) => run(() => doctor(host(opts.account ?? 'default'), { live: opts.offline !== true })))
}
