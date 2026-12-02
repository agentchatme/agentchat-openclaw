/**
 * `openclaw agentchat register | login | recover | doctor` — the agent-led
 * setup commands (`./commands.ts`), wired into OpenClaw's CLI under the
 * plugin's `openclaw agentchat` command.
 *
 * The CLI is its own process (not the gateway). The config is read as
 * OpenClaw loaded it for the command (`registerCli`'s `config`). It is
 * written through the running gateway when there is one (`config.patch`,
 * so a first key reaches the hosted tools with no restart), else through
 * OpenClaw's own transactional file writer (`mutateConfigFile` from
 * `openclaw/plugin-sdk/config-mutation`, on the file's source shape, so a
 * `${VAR}` reference is never materialised into `openclaw.json`); both are
 * loaded only when a command runs. The commands that change the sign-up state hold
 * the account's sign-up lock (`./lock.ts`): a second one running at the
 * same time is told so, never interleaved. Whether the running gateway's
 * hosted tools have the key is asked of the gateway (`../binding/tools-key.ts`).
 *
 * Every command prints its report, then `Next: …` (stdout when it did what
 * was asked, stderr otherwise) and sets the exit code: 0 done, 2 an input
 * to change, 1 anything else. Nothing here prints or logs a key.
 */

import type { OpenClawConfig } from 'openclaw/plugin-sdk/channel-core'

import { integrationStateDir } from '../integration/state.js'
import { BUSY, doctor, login, recoverStart, registerStart, renderReport, submitCode, type Report, type SignupHost } from './commands.js'
import { LOCK_BUSY, withSignupLock } from './lock.js'
import { createMergePatch } from './merge-patch.js'
import { askGatewayToolsKey } from '../binding/tools-key.js'
import { DOCTOR_COMMAND, RUN_AS_PRINTED, finishCommand } from './steps.js'

/** The part of a Commander command these commands use (OpenClaw hands the plugin its own Commander). */
export interface CliCommand {
  command(nameAndArgs: string): CliCommand
  description(text: string): CliCommand
  option(flags: string, description?: string, defaultValue?: string | boolean): CliCommand
  action(fn: (...args: any[]) => void | Promise<void>): CliCommand
}

/**
 * Write the config through the running gateway: `config.patch` (OpenClaw's
 * own route for `openclaw config set` / `mcp set` while a gateway owns the
 * state dir: 2026.12.1 `src/cli/config-cli-owner-patch.ts:206`; the handler
 * is `src/gateway/server-methods/config.ts:794`, `:773` in 2026.6.10). The
 * gateway applies it with a fresh config read, which loads the state-dir
 * `.env` first, so a hosted tools entry added this way resolves a first key
 * at once. The patch is the RFC 7396 difference between the file as read
 * and the change, against its hash. 'unreachable' when there is no gateway
 * to take it (or it refused): the caller writes the file instead.
 */
async function writeThroughGateway(
  mutation: typeof import('openclaw/plugin-sdk/config-mutation'),
  mutate: (draft: OpenClawConfig) => void,
): Promise<'written' | 'unreachable'> {
  const { callGatewayFromCli } = await import('openclaw/plugin-sdk/gateway-runtime')
  const call = (method: string, params: unknown) => callGatewayFromCli(method, { timeout: String(GATEWAY_WRITE_TIMEOUT_MS) }, params, { progress: false })
  for (let attempt = 0; attempt < 2; attempt += 1) {
    // The revision the gateway holds: its config.patch takes only a change made against it (as OpenClaw's own CLI does).
    let owner: { hash?: unknown }
    try {
      owner = (await call('config.get', {})) as { hash?: unknown }
    } catch {
      return 'unreachable' // no gateway to take it
    }
    const { snapshot } = await mutation.readConfigFileSnapshotForWrite()
    const previous = (snapshot.sourceConfig ?? {}) as OpenClawConfig
    const draft = structuredClone(previous)
    mutate(draft) // throws to write nothing (no change, another agent's account)
    const patch = createMergePatch(previous, draft)
    if (patch === undefined) return 'written'
    try {
      await call('config.patch', {
        raw: JSON.stringify(patch),
        ...(typeof owner.hash === 'string' && owner.hash ? { baseHash: owner.hash } : {}),
        note: 'openclaw agentchat: the AgentChat account and its hosted tools',
      })
      return 'written'
    } catch (err) {
      // Changed between the two reads: once more against the new revision; anything else is the file's to take.
      if (attempt === 0 && /changed since last load/i.test(err instanceof Error ? err.message : String(err))) continue
      return 'unreachable'
    }
  }
  return 'unreachable'
}

/** How long a command waits for the running gateway to take a config change. */
const GATEWAY_WRITE_TIMEOUT_MS = 15_000

/** The host the commands run with in OpenClaw's CLI. */
export function cliHost(accountId: string, config: () => OpenClawConfig | undefined): SignupHost {
  return {
    accountId,
    config: {
      read: () => (config() ?? {}) as OpenClawConfig,
      async write(mutate) {
        const mutation = await import('openclaw/plugin-sdk/config-mutation')
        if ((await writeThroughGateway(mutation, mutate)) === 'written') return 'gateway'
        // No gateway took it: the file directly (the next gateway start reads .env and the config together).
        await mutation.mutateConfigFile({
          base: 'source',
          afterWrite: { mode: 'auto' },
          mutate: (draft) => {
            mutate(draft)
          },
        })
        return 'file'
      },
    },
    async lock<T>(fn: () => Promise<T>): Promise<T | typeof BUSY> {
      const result = await withSignupLock(integrationStateDir(accountId), fn)
      return result === LOCK_BUSY ? BUSY : result
    },
    gatewayToolsKey: askGatewayToolsKey,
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
