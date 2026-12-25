import { describe, expect, it } from 'vitest'
import { guideFindings } from '../src/renderer/src/lib/guide'
import { jobProjects, pendingProbes, probeKey } from '../src/renderer/src/lib/probe'
import type { Instance, Inventory, McpProfileResult, SkillProbeResult } from '../src/shared/types'

const server = (hash: string, enabled = true): Instance => ({
  id: hash, name: hash, kind: 'mcp', enabled, mcpConfigHash: hash,
  locationId: 'user', path: '', realPath: '', linked: false, contentHash: ''
})
const inv: Inventory = {
  scannedAt: '', durationMs: 0, platform: 'win32', projects: [], locations: [], issues: [], drift: [],
  instances: [server('off', false), server('ok'), server('ok')],
  entities: [{ key: 'skill:a', name: 'a', status: 'linked', kind: 'skill', apps: [], instanceIds: [] }]
}
const profiles = new Map<string, McpProfileResult>(['ok', 'failed'].map((hash) => [hash, {
  configHash: hash, serverName: hash, ok: hash === 'ok', tools: [], durationMs: 0, profiledAt: '',
  total: { openai: 150, claude: 0, claudeExact: false },
  listed: { claude: { openai: 30, claude: 40, claudeExact: false }, codex: { openai: 5, claude: 6, claudeExact: false } }
}]))
const user: Inventory['locations'][number] = { id: 'user', label: '', level: 'user', path: '', consumers: ['claude', 'codex'], readonly: false }

describe('Guida di Poly', () => {
  it('non propone la guida per link, server spenti o configurazioni già misurate', () => {
    // All'avvio nomi e istruzioni, gli schemi a parte.
    expect(guideFindings({ ...inv, locations: [user] }, profiles, new Set())).toMatchObject({
      hasSkills: false, hasMcp: false, serverCount: 1, measured: 1, codexTokens: 5, claudeTokens: 40, schemaTokens: 150
    })
    // Un server che vede solo Codex non pesa su Claude.
    expect(guideFindings({ ...inv, locations: [{ ...user, consumers: ['codex'] }] }, profiles, new Set())).toMatchObject({ codexTokens: 5, claudeTokens: 0 })
  })

  it('separa copie e varianti delle sole skill e conta gli MCP attivi una volta sola', () => {
    const item = inv.entities[0]
    expect(guideFindings({
      ...inv,
      entities: [{ ...item, status: 'duplicate' }, { ...item, name: 'b', status: 'divergent' }, { ...item, kind: 'plugin', status: 'duplicate' }],
      instances: [...inv.instances, server('wait'), server('wait'), server('busy'), server('failed')]
    }, profiles, new Set(['busy']))).toMatchObject({
      hasSkills: true, hasMcp: true, variants: ['b'], copies: ['a'], pending: ['wait'], failed: ['failed'], schemaTokens: 150
    })
  })

  it('non chiede di misurare un override di progetto, che non definisce un server', () => {
    const override = { ...server('override'), override: 'on' as const }
    expect(guideFindings({ ...inv, instances: [...inv.instances, override] }, profiles, new Set())).toMatchObject({ hasMcp: false, serverCount: 1 })
  })

  it('riconosce una raccomandazione di Poly anche senza duplicati o errori', () => {
    expect(guideFindings(inv, profiles, new Set(), {
      computedAt: '', items: 1, fresh: 1, level: 'low', reasons: [],
      guide: { skill: { id: 'user|skill:a|off', repo: '', name: 'a', action: 'off' } }
    })).toMatchObject({ hasSkills: true, hasMcp: false })
  })
})

describe('contatore della Sonda', () => {
  const project = (path: string) => ({ path, name: path }) as Inventory['projects'][number]
  const full: Inventory = {
    ...inv, projects: [project('C:\\a'), project('C:\\b')],
    instances: [...inv.instances, server('failed'), server('wait'), server('wait'), server('busy'), { ...server('override'), override: 'partial' }]
  }
  const read = (cwd: string, family: 'claude' | 'codex', error?: SkillProbeResult['error']): [string, SkillProbeResult] =>
    [probeKey(cwd, family, 'win32'), { cwd, family, names: [], t: '', error }]

  it('include OpenCode e Copilot solo se rilevati, visibili e autorizzati', () => {
    const oc: Inventory = { ...full, hiddenTools: ['claude', 'codex'], locations: [{ consumers: ['opencode'] } as Inventory['locations'][number]] }
    const jobs = (i: Inventory, enabled = false) => pendingProbes(i, profiles, new Set(), new Map(), 'all', { openCodeProbe: enabled, copilotProbe: false }).jobs.map(j => j.family)
    const gh: Inventory = { ...oc, locations: [{ consumers: ['copilot'] } as Inventory['locations'][number]] }
    expect(jobs(gh, true)).toEqual([])
    const options = { openCodeProbe: false, copilotProbe: true }
    expect(pendingProbes(gh, profiles, new Set(), new Map(), 'all', options).jobs.map(j => j.family)).toEqual(['copilot', 'copilot'])
    const cursor: Inventory = { ...oc, locations: [{ consumers: ['cursor'] } as Inventory['locations'][number]] }
    const cursorJobs = (i: Inventory, cursorProbe = false) => pendingProbes(i, profiles, new Set(), new Map(), 'all', { cursorProbe }).jobs
    expect(cursorJobs(cursor)).toEqual([])
    expect(cursorJobs(cursor, true).map(j => j.family)).toEqual(['cursor', 'cursor'])
    expect(cursorJobs({ ...cursor, hiddenTools: ['claude', 'codex', 'cursor'] }, true)).toEqual([])
    const agy: Inventory = { ...oc, locations: [{ consumers: ['antigravity'] } as Inventory['locations'][number]] }
    const agyJobs = (i: Inventory, antigravityProbe = false) => pendingProbes(i, profiles, new Set(), new Map(), 'all', { antigravityProbe }).jobs
    expect(agyJobs(agy)).toEqual([])
    expect(agyJobs(agy, true).map(j => j.family)).toEqual(['antigravity', 'antigravity'])
    expect(agyJobs({ ...agy, hiddenTools: ['claude', 'codex', 'antigravity'] }, true)).toEqual([])
    expect(jobs(oc)).toEqual([])
    expect(jobs(oc, true)).toEqual(['opencode', 'opencode'])
    expect(jobs({ ...oc, locations: [] }, true)).toEqual([])
    expect(jobs({ ...oc, hiddenTools: ['claude', 'codex', 'opencode'] }, true)).toEqual([])
  })

  it('conta un progetto una volta e lascia fuori server spenti, misurati, falliti, in corso e override', () => {
    const filtered = { ...full, hiddenTools: ['claude' as const] }
    expect(pendingProbes(filtered, profiles, new Set(), new Map(), 'claude').jobs.map(j => j.family)).toEqual(['codex', 'codex'])
    expect(pendingProbes({ ...full, hiddenTools: ['claude', 'codex'] }, profiles, new Set(), new Map(), 'all').jobs).toEqual([])
    const p = pendingProbes(full, profiles, new Set(['busy']), new Map(), 'all')
    expect([...p.servers.keys()]).toEqual(['wait'])
    expect(p.jobs).toHaveLength(4)
    expect(jobProjects(p.jobs)).toBe(2)
  })

  it('segue il motore scelto e considera letto anche un errore o un percorso scritto diversamente', () => {
    const results = new Map([read('c:/A/', 'claude'), read('C:\\b', 'codex', 'failed')])
    expect(pendingProbes(full, profiles, new Set(), results, 'all').jobs.map((j) => j.family + j.project.path)).toEqual(['codexC:\\a', 'claudeC:\\b'])
    expect(pendingProbes(full, profiles, new Set(), results, 'claude').jobs.map((j) => j.project.path)).toEqual(['C:\\b'])
  })
})
