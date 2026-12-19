import { describe, expect, it } from 'vitest'
import { guideFindings } from '../src/renderer/src/lib/guide'
import type { Instance, Inventory, McpProfileResult } from '../src/shared/types'

const server = (hash: string, enabled = true): Instance => ({
  id: hash, name: hash, kind: 'mcp', enabled, mcpConfigHash: hash,
  locationId: '', path: '', realPath: '', linked: false, contentHash: ''
})
const inv: Inventory = {
  scannedAt: '', durationMs: 0, platform: 'win32', projects: [], locations: [], issues: [], drift: [],
  instances: [server('off', false), server('ok'), server('ok')],
  entities: [{ key: 'skill:a', name: 'a', status: 'linked', kind: 'skill', apps: [], instanceIds: [] }]
}
const profiles = new Map<string, McpProfileResult>(['ok', 'failed'].map((hash) => [hash, {
  configHash: hash, serverName: hash, ok: hash === 'ok', tools: [], durationMs: 0, profiledAt: '',
  total: { openai: 150, claude: 0, claudeExact: false }
}]))

describe('Guida di Poly', () => {
  it('non propone la guida per link, server spenti o configurazioni già misurate', () => {
    expect(guideFindings(inv, profiles, new Set())).toMatchObject({
      hasSkills: false, hasMcp: false, serverCount: 1, measured: 1, codexTokens: 150
    })
  })

  it('separa copie e varianti delle sole skill e conta gli MCP attivi una volta sola', () => {
    const item = inv.entities[0]
    expect(guideFindings({
      ...inv,
      entities: [{ ...item, status: 'duplicate' }, { ...item, name: 'b', status: 'divergent' }, { ...item, kind: 'plugin', status: 'duplicate' }],
      instances: [...inv.instances, server('wait'), server('wait'), server('busy'), server('failed')]
    }, profiles, new Set(['busy']))).toMatchObject({
      hasSkills: true, hasMcp: true, variants: ['b'], copies: ['a'], pending: ['wait'], failed: ['failed'], codexTokens: 150
    })
  })

  it('riconosce una raccomandazione di Poly anche senza duplicati o errori', () => {
    expect(guideFindings(inv, profiles, new Set(), {
      computedAt: '', items: 1, fresh: 1, level: 'low', reasons: [],
      guide: { skill: { id: 'user|skill:a|off', repo: '', name: 'a', action: 'off' } }
    })).toMatchObject({ hasSkills: true, hasMcp: false })
  })
})
