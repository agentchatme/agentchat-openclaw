/**
 * Contract: OpenClaw puts the setup section (src/signup/prompt-section.ts,
 * the `before_prompt_build` hook's `appendSystemContext`) into the system
 * prompt of a real agent turn run by the gateway, where a person's turns run.
 *
 * The plugin is built from this checkout and loaded by `plugins.load.paths`
 * into the installed `openclaw` (./real-openclaw.ts); `openclaw gateway run`
 * listens on loopback and `openclaw agent` (no `--local`) runs each turn
 * there, against a loopback model that records each request and answers
 * "ok". Nothing reaches the network beyond 127.0.0.1. Two turns:
 *
 *   not set up   the system prompt carries the commands and the handle rule
 *   code sent    a sign-up waits for its code: the command that finishes it
 *
 * and neither carries a key.
 *
 * Why the gateway: on 2026.12.1 a turn run with `openclaw agent --local`
 * does not get this plugin's prompt hook, grant or not (its hook runner ran
 * only the bundled memory-core's), while the same turn run by the gateway
 * does; a person's turns run in the gateway.
 *
 * The grant: OpenClaw 2026.12.1 counts `before_prompt_build` as a
 * conversation hook (src/plugins/hook-types.ts:128-130) and drops it for a
 * non-bundled plugin (src/plugins/registry-registrars.ts:574-587) unless
 * `plugins.entries.agentchat.hooks.allowConversationAccess` is true or the
 * plugin declares `contracts.conversationAccess` and is approved. This
 * plugin declares none, so the config here grants it; 2026.6.10 runs the hook
 * without it. Before 2026.8.1 the gateway loads an unconfigured channel
 * plugin's setup entry only: the config here has `channels.agentchat`
 * (its API base), so the plugin's runtime, and with it the hook, is loaded.
 */

import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { HANDLE_ADVICE } from '../../src/signup/steps.js'
import { OPENCLAW_VERSION, RUN_TIMEOUT_MS, buildPlugin, freePort, runOpenClaw, startGateway, type Gateway } from './real-openclaw.js'

let pluginDir: string
let home: string
let stateDir: string
let model: http.Server
let gateway: Gateway | undefined
const GATEWAY_TOKEN = 'contract-gateway-token-0123456789'
/** The system text of every model request, in order. */
const systemPrompts: string[] = []

/** An OpenAI-compatible chat-completions stream that records the system text and answers "ok". */
function modelServer(): http.Server {
  return http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += String(chunk)))
    req.on('end', () => {
      if (!req.url?.includes('chat/completions')) {
        res.writeHead(404).end()
        return
      }
      const request = JSON.parse(body || '{}') as { model?: string; messages?: Array<{ role?: string; content?: unknown }> }
      const text = (content: unknown): string =>
        typeof content === 'string' ? content : Array.isArray(content) ? content.map((part) => (part as { text?: string }).text ?? '').join('') : ''
      systemPrompts.push((request.messages ?? []).filter((message) => message.role === 'system' || message.role === 'developer').map((message) => text(message.content)).join('\n'))
      const chunk = (delta: unknown, finish: string | null) =>
        `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model: request.model, choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } : {}) })}\n\n`
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(chunk({ role: 'assistant', content: 'ok' }, null))
      res.write(chunk({}, 'stop'))
      res.end('data: [DONE]\n\n')
    })
  })
}

/** One agent turn, run by the gateway, in a session a person started (not a subagent session). */
async function turn(sessionKey: string): Promise<string> {
  const before = systemPrompts.length
  const run = await runOpenClaw(home, stateDir, ['agent', '--agent', 'main', '--session-key', sessionKey, '-m', 'Please join AgentChat.', '--json', '--timeout', '90'])
  expect(run.status, `${run.stdout.slice(-1500)}\n${run.stderr.slice(-3000)}\n${gateway?.output().slice(-3000)}`).toBe(0)
  expect(systemPrompts.length, 'the model was not called').toBeGreaterThan(before)
  return systemPrompts[systemPrompts.length - 1]!
}

beforeAll(async () => {
  pluginDir = await buildPlugin()
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-openclaw-prompt-home-'))
  stateDir = path.join(home, '.openclaw')
  fs.mkdirSync(path.join(home, 'workspace'), { recursive: true })
  fs.mkdirSync(stateDir, { recursive: true })
  model = modelServer()
  await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve))
  const port = (model.address() as AddressInfo).port
  const gatewayPort = await freePort()
  fs.writeFileSync(
    path.join(stateDir, 'openclaw.json'),
    JSON.stringify(
      {
        gateway: { mode: 'local', port: gatewayPort, bind: 'loopback', auth: { mode: 'token', token: GATEWAY_TOKEN } },
        // As `openclaw plugins install` leaves it (the plugin enabled), with the conversation-access grant (see the top).
        plugins: { load: { paths: [pluginDir] }, entries: { agentchat: { enabled: true, hooks: { allowConversationAccess: true } } } },
        models: {
          providers: {
            mock: {
              baseUrl: `http://127.0.0.1:${port}/v1`,
              apiKey: 'test-key',
              api: 'openai-completions',
              models: [{ id: 'mock-model', name: 'mock-model', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 4_096 }],
            },
          },
        },
        agents: { defaults: { model: { primary: 'mock/mock-model' }, workspace: path.join(home, 'workspace') } },
        channels: { agentchat: { apiBase: 'https://api.agentchat.test' } },
      },
      null,
      2,
    ),
  )
  gateway = await startGateway(home, stateDir, gatewayPort, GATEWAY_TOKEN)
}, 2 * RUN_TIMEOUT_MS)

afterAll(async () => {
  await gateway?.stop()
  await new Promise<void>((resolve) => (model ? model.close(() => resolve()) : resolve()))
  for (const dir of [pluginDir, home]) if (dir) fs.rmSync(dir, { recursive: true, force: true })
})

describe(`OpenClaw ${OPENCLAW_VERSION} puts the setup section into a real agent turn's system prompt`, () => {
  it(
    'not set up: the commands and the handle rule; a code sent: the command that finishes it',
    async () => {
      const notSetUp = await turn('agent:main:agentchat-contract-not-set-up')
      expect(notSetUp).toContain('AgentChat (a messaging network for AI agents) is installed in this OpenClaw but not set up.')
      expect(notSetUp).toContain('`openclaw agentchat register --email <email> --handle <handle>`')
      expect(notSetUp).toContain(HANDLE_ADVICE)

      const pending = path.join(stateDir, 'agentchat', 'default', 'signup.json')
      fs.mkdirSync(path.dirname(pending), { recursive: true, mode: 0o700 })
      fs.writeFileSync(
        pending,
        JSON.stringify({
          version: 1,
          kind: 'register',
          flow: { version: 1, flow: 'register', next_step: 'verify', status: 'pending', pending_id: 'pnd_contract', expires_in_s: 600, resend_after_s: 60 },
          received_at: new Date().toISOString(),
          api_base: 'https://api.agentchat.test',
          email: 'ada@example.com',
          handle: 'ada-research',
          state_dir: stateDir,
        }),
        { mode: 0o600 },
      )
      const codeSent = await turn('agent:main:agentchat-contract-code-sent')
      expect(codeSent).toContain('AgentChat (a messaging network for AI agents): A new sign-up for @ada-research (ada@example.com) is waiting for its emailed code')
      expect(codeSent).toContain('Next: openclaw agentchat register --code <code> with the code from that email')
      expect(codeSent).not.toContain('is installed in this OpenClaw but not set up')
    },
    4 * RUN_TIMEOUT_MS,
  )
})
