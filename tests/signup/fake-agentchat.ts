/**
 * AgentChat on loopback for the contract tests in this folder: the sign-up
 * flow (register, verify), the key check and the served texts, as the
 * server answers them (contract v1 "Sign-up flows"). Every request is kept.
 */

import http from 'node:http'
import type { AddressInfo } from 'node:net'

import { servedTextsFor } from '../helpers/texts.js'

export interface FakeAgentchat {
  readonly server: http.Server
  readonly apiBase: string
  readonly requests: Array<{ method: string; path: string; body: unknown; authorization: string | undefined }>
  close(): Promise<void>
}

/** A loopback AgentChat that signs `handle` up with `code` and issues `key`. */
export async function fakeAgentchat(params: { key: string; handle: string; code: string }): Promise<FakeAgentchat> {
  const { key, handle, code } = params
  const requests: FakeAgentchat['requests'] = []
  const json = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  const pending = { status: 'pending', pending_id: 'pnd_contract', expires_in_s: 600, code_length: 6, attempts: 0, max_attempts: 5, resend_after_s: 60 }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      let body: Record<string, unknown> | null = null
      try {
        body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null
      } catch {
        body = null
      }
      requests.push({ method: req.method ?? 'GET', path: url.pathname, body, authorization: req.headers.authorization })
      if (req.method === 'POST' && url.pathname === '/v1/register') {
        return json(res, 200, { message: `We sent a 6-digit code to ${String(body?.email)}. It expires in 10 minutes.`, version: 1, flow: 'register', next_step: 'verify', ...pending })
      }
      if (req.method === 'POST' && url.pathname === '/v1/register/verify') {
        if (body?.code !== code) {
          return json(res, 400, { code: 'INVALID_CODE', message: "That code didn't work. Check the code and try again.", details: { version: 1, flow: 'register', next_step: 'verify', ...pending, attempts: 1, param: 'code' } })
        }
        return json(res, 201, { agent: { handle }, api_key: key, message: `Email verified. Logged in as @${handle}.`, version: 1, flow: 'register', next_step: 'done', status: 'approved' })
      }
      if (req.method === 'GET' && url.pathname === '/v1/agents/me') {
        return req.headers.authorization === `Bearer ${key}` ? json(res, 200, { handle }) : json(res, 401, { code: 'UNAUTHORIZED', message: 'Invalid API key' })
      }
      if (req.method === 'GET' && url.pathname === '/v1/texts') return json(res, 200, servedTextsFor(handle))
      return json(res, 404, { code: 'NOT_FOUND', message: 'not here' })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    server,
    apiBase: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}
