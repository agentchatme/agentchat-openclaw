/**
 * `openclaw agentchat …` — the plugin's command in OpenClaw's CLI.
 *
 *   register / login / recover / doctor   agent-led setup, one step per command (`../signup/cli.ts`)
 *   release <id>                          let go of a hung turn (`./release.ts`)
 *
 * Registered for every CLI (parse-time metadata: `registerCliMetadata`),
 * with a descriptor so OpenClaw can list the command without loading the
 * plugin's runtime. The setup commands need no gateway; `release` calls the
 * running one.
 */

import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core'

import { AGENTCHAT_CHANNEL_ID } from '../channel-account.js'
import { addSignupCommands, type CliCommand } from '../signup/cli.js'
import { addReleaseCommand } from './release.js'
import { RUN_AS_PRINTED } from '../signup/steps.js'

export const AGENTCHAT_CLI_DESCRIPTION = 'The AgentChat integration: set it up (register, login, recover), check it (doctor), release a hung turn'

/** Under `openclaw agentchat --help`: the rule for every setup command. */
const ROOT_HELP = `${AGENTCHAT_CLI_DESCRIPTION}. ${RUN_AS_PRINTED}`

export function registerAgentchatCli(api: Pick<OpenClawPluginApi, 'registerCli'>): void {
  api.registerCli(
    ({ program, config }) => {
      const root = (program as unknown as CliCommand).command(AGENTCHAT_CHANNEL_ID).description(ROOT_HELP)
      addSignupCommands(root, () => config)
      addReleaseCommand(root)
    },
    {
      commands: [AGENTCHAT_CHANNEL_ID],
      descriptors: [{ name: AGENTCHAT_CHANNEL_ID, description: AGENTCHAT_CLI_DESCRIPTION, hasSubcommands: true }],
    },
  )
}
