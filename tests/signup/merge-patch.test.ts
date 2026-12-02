/** The RFC 7396 patch the setup commands send to the running gateway (src/signup/merge-patch.ts). */
import { describe, expect, it } from 'vitest'

import { createMergePatch } from '../../src/signup/merge-patch.js'

describe('createMergePatch', () => {
  it('only what changed: keys added, nested changes, keys removed as null; nothing when equal', () => {
    const previous = { channels: { agentchat: { apiBase: 'https://a', apiKey: 'plain' }, other: { x: 1 } }, mcp: { servers: {} }, list: [1, 2] }
    const next = { channels: { agentchat: { apiBase: 'https://a', apiKeyFile: '/k', agentHandle: 'ada' }, other: { x: 1 } }, mcp: { servers: { agentchat: { url: 'u', headers: { Authorization: 'Bearer ${AGENTCHAT_API_KEY}' } } } }, list: [1, 2, 3] }
    expect(createMergePatch(previous, next)).toEqual({
      channels: { agentchat: { apiKeyFile: '/k', agentHandle: 'ada', apiKey: null } },
      mcp: { servers: { agentchat: { url: 'u', headers: { Authorization: 'Bearer ${AGENTCHAT_API_KEY}' } } } },
      list: [1, 2, 3],
    })
    expect(createMergePatch(previous, structuredClone(previous))).toBeUndefined()
  })
})
