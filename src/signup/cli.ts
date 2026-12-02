/**
 * `openclaw agentchat register | login | recover | doctor` — the agent-led
 * setup commands (`./commands.ts`), wired into OpenClaw's CLI under the
 * plugin's `openclaw agentchat` command.
 *
 * The CLI is its own process (not the gateway). The config is read as
 * OpenClaw loaded it for the command (`registerCli`'s `config`) and written
 * with OpenClaw's own transactional file writer (`mutateConfigFile` from
 * `openclaw/plugin-sdk/config-mutation`, on the file's source shape, so a
 * `${VAR}` reference is never materialised into `openclaw.json`). A running
 * gateway takes the change up from the file (its config watcher).
 *
 * The gateway is only ever asked to read, with `operator.read` (see
 * `../binding/tools-key.ts`): never `config.patch`, which needs
 * `operator.admin`. A CLI device is often paired for reading only (a silent
 * local pairing grants what its first call asked), the plugin SDK offers no
 * way to know its scopes before a call, and asking for more leaves a pending
 * scope upgrade in `openclaw devices list`. Instead, right before the write,
 * the command reads the config through the gateway (`config.get`): it
 * proves the gateway runs this config file (path and hash, as OpenClaw's
 * own CLI checks before it routes a change: 2026.12.1
 * `src/cli/config-cli-owner-patch.ts:183-191`), and the gateway's config
 * read loads the state-dir `.env` into its environment without overriding
 * a variable it has (2026.12.1 `src/config/io.snapshot.ts:101`,
 * `src/infra/dotenv.ts`). A first key's `.env` line, written before, is then
 * in the gateway's environment when its watcher applies the new
 * `mcp.servers.agentchat`, so the hosted tools resolve it with no restart
 * (2026.12.1 applies it in place; 2026.6.10 restarts itself for a `channels`
 * change and reads `.env` as it starts). Either way the command then asks
 * the gateway which key its tools send, and says what it answered.
 *
 * The commands that change the sign-up state hold the account's sign-up
 * lock (`./lock.ts`): a second one running at the same time is told so,
 * never interleaved.
 *
 * Every command prints its report, then `Next: …` (stdout when it did what
 * was asked, stderr otherwise) and sets the exit code: 0 done, 2 an input
 * to change, 1 anything else. Nothing here prints or logs a key.
 */

import fs from 'node:fs'
import path from 'node:path'

import type { OpenClawConfig } from 'openclaw/plugin-sdk/channel-core'

import { integrationStateDir } from '../integration/state.js'
import { BUSY, doctor, login, recoverStart, registerStart, renderReport, submitCode, type Report, type SignupHost } from './commands.js'
import { LOCK_BUSY, withSignupLock } from './lock.js'
import { askGatewayToolsKey, callGatewayRead, gatewayFailure, type GatewayRetry, type GatewayToolsKey } from '../binding/tools-key.js'
import { DOCTOR_COMMAND, RUN_AS_PRINTED, finishCommand } from './steps.js'

/** The part of a Commander command these commands use (OpenClaw hands the plugin its own Commander). */
export interface CliCommand {
  command(nameAndArgs: string): CliCommand
  description(text: string): CliCommand
  option(flags: string, description?: string, defaultValue?: string | boolean): CliCommand
  action(fn: (...args: any[]) => void | Promise<void>): CliCommand
}

/** One file, however it is spelled (a symlinked state dir, a relative path). */
function samePath(a: string, b: string): boolean {
  const real = (file: string) => {
    try {
      return fs.realpathSync.native(file)
    } catch {
      return path.resolve(file)
    }
  }
  return real(a) === real(b)
}

/** A plain sha256 of the file (2026.6.10 on both sides); 2026.12.1's gateway answers a keyed digest instead, which only it can make. */
const PLAIN_HASH = /^[0-9a-f]{64}$/i

/**
 * Does the gateway that answered run this command's config? Its `config.get`
 * names the file it read, which must be this command's (OpenClaw's own CLI
 * compares the same before it routes a change to the gateway: 2026.12.1
 * `src/cli/config-cli-owner-patch.ts:183-191`); where both sides give the
 * file's plain hash, that must match too. Another profile's gateway on the
 * port is not this config's: what it says about its tools is not about this
 * account.
 */
export function gatewayRunsConfig(remote: unknown, local: { readonly path: string; readonly hash?: string | undefined }): boolean {
  const answer = (remote ?? {}) as { path?: unknown; hash?: unknown }
  if (typeof answer.path !== 'string' || !samePath(answer.path, local.path)) return false
  if (typeof answer.hash === 'string' && typeof local.hash === 'string' && PLAIN_HASH.test(answer.hash) && PLAIN_HASH.test(local.hash)) return answer.hash === local.hash
  return true
}

export type GatewayOwner = { readonly state: 'ours' } | { readonly state: 'none' | 'other'; readonly reason: string; readonly retry: GatewayRetry }

/** How long a command waits for the running gateway's config read. */
const OWNER_TIMEOUT_MS = 10_000

/**
 * Read the config through the gateway (`config.get`, `operator.read`) and
 * compare it with this command's file. A remote gateway (`gateway.mode:
 * remote`) never runs this machine's file: it is not asked.
 */
async function gatewayOwner(mutation: typeof import('openclaw/plugin-sdk/config-mutation'), cfg: OpenClawConfig): Promise<GatewayOwner> {
  if ((cfg as { gateway?: { mode?: unknown } }).gateway?.mode === 'remote') {
    return { state: 'other', reason: 'this OpenClaw talks to a remote gateway, which does not run this config file', retry: 'never' }
  }
  let remote: unknown
  try {
    remote = await callGatewayRead('config.get', {}, OWNER_TIMEOUT_MS)
  } catch (err) {
    return { state: 'none', ...gatewayFailure(err) }
  }
  const { snapshot } = await mutation.readConfigFileSnapshotForWrite()
  return gatewayRunsConfig(remote, { path: snapshot.path, hash: snapshot.hash })
    ? { state: 'ours' }
    : {
        state: 'other',
        // All that is known: it names another file (another profile, or this state dir mounted elsewhere in a container).
        reason: 'the gateway that answered names another config file than this command, so whether it runs this config cannot be told',
        retry: 'never',
      }
}

/**
 * Whether the config the gateway reads is the one its runtime applied: its
 * `config.get` answers both revisions (2026.12.1
 * `src/gateway/config-get-response.ts:31-36`). Undefined unless both are
 * non-empty strings (2026.6.10 answers neither; 2026.12.1 answers a null
 * applied revision before any) or when the gateway did not answer.
 */
async function gatewayConfigApplied(): Promise<boolean | undefined> {
  try {
    const answer = (await callGatewayRead('config.get', {}, OWNER_TIMEOUT_MS)) as { configRevisionHash?: unknown; appliedConfigHash?: unknown } | null
    const revision = answer?.configRevisionHash
    const applied = answer?.appliedConfigHash
    if (typeof revision !== 'string' || typeof applied !== 'string' || revision.length === 0 || applied.length === 0) return undefined
    return revision === applied
  } catch {
    return undefined
  }
}

/** The host the commands run with in OpenClaw's CLI. */
export function cliHost(accountId: string, config: () => OpenClawConfig | undefined): SignupHost {
  let owner: GatewayOwner | null = null
  return {
    accountId,
    config: {
      read: () => (config() ?? {}) as OpenClawConfig,
      async write(mutate) {
        const mutation = await import('openclaw/plugin-sdk/config-mutation')
        // Right before the write: a gateway that runs this config reads it (and the state-dir .env with it).
        owner = await gatewayOwner(mutation, (config() ?? {}) as OpenClawConfig)
        await mutation.mutateConfigFile({
          base: 'source',
          afterWrite: { mode: 'auto' },
          mutate: (draft) => {
            mutate(draft)
          },
        })
        return owner.state === 'ours' ? 'gateway' : 'file'
      },
    },
    async lock<T>(fn: () => Promise<T>): Promise<T | typeof BUSY> {
      const result = await withSignupLock(integrationStateDir(accountId), fn)
      return result === LOCK_BUSY ? BUSY : result
    },
    async gatewayToolsKey(expected?: string): Promise<GatewayToolsKey> {
      if (owner?.state !== 'ours') owner = await gatewayOwner(await import('openclaw/plugin-sdk/config-mutation'), (config() ?? {}) as OpenClawConfig)
      if (owner.state !== 'ours') return { answered: false, reason: owner.reason, retry: owner.retry }
      // The revisions first, then the tools: "applied" is never fresher than what the tools were seen to send, so a
      // reload landing between the two calls cannot turn into a restart step it made unneeded.
      const configApplied = await gatewayConfigApplied()
      const answer = await askGatewayToolsKey()
      if (!answer.answered || (expected !== undefined && answer.key === expected)) return answer
      return configApplied === undefined ? answer : { ...answer, configApplied }
    },
    // Loaded only for a restart step (the CLI runs plugin commands without the plugin runtime, which carries it).
    async openclawVersion() {
      try {
        return (await import('openclaw/plugin-sdk/agent-harness-runtime')).OPENCLAW_VERSION
      } catch {
        return undefined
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
