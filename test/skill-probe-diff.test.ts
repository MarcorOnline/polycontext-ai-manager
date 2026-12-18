import { describe, expect, it } from 'vitest'
import { compareSkills } from '@shared/skillProbe'
import type { Instance, Inventory, Location } from '@shared/types'

function inventory(): Inventory {
  const shared: Location = { id: 'global', label: '', level: 'user', path: '/global', consumers: ['claude', 'codex', 'orca-codex'], readonly: false }
  return {
    scannedAt: '', durationMs: 0, platform: 'linux', issues: [], drift: [], entities: [], instances: [],
    locations: [
      shared,
      { ...shared, id: 'repo', level: 'project', project: '/repo' },
      ...['a', 'b'].map((account): Location => ({ ...shared, id: account, account, consumers: ['orca-codex'] }))
    ],
    projects: [{ path: '/repo', name: 'repo', root: '/', isGit: true, markers: [], locationIds: ['repo'] }]
  }
}

function skill(name: string, opts: Partial<Instance> = {}): Instance {
  const path = `/${opts.locationId ?? 'global'}/${opts.source ?? ''}/${name}`
  return { name, id: path, kind: 'skill', enabled: true, locationId: 'global', path, realPath: path, linked: false, contentHash: '', ...opts }
}

describe('confronto della sonda con le skill previste', () => {
  it('riconosce il prefisso delle skill sincronizzate da claude.ai senza confonderle con le locali', () => {
    const inv = inventory()
    inv.instances.push(skill('pdf', { source: 'claude.ai' }))
    expect(compareSkills(inv, 'claude', '/repo', ['pdf']).both).toEqual(['pdf'])
    inv.instances.push(skill('pdf'))
    expect(compareSkills(inv, 'claude', '/repo', ['anthropic-skills:pdf'])).toEqual({
      both: ['anthropic-skills:pdf'], onlyObserved: [], onlyExpected: ['pdf']
    })
  })

  it('rispetta le eccezioni del progetto e ignora MCP e skill spente', () => {
    const inv = inventory()
    inv.instances.push(
      skill('local', { locationId: 'repo' }), skill('global'), skill('hidden', { enabled: false }),
      skill('server', { kind: 'mcp' }), skill('test', { source: 'plugin:tools@market' })
    )
    inv.projects[0].overrides = [
      { apps: ['claude'], kind: 'skill', name: 'global', value: 'off', file: '' },
      { apps: ['claude'], kind: 'plugin', name: 'tools@market', value: 'off', file: '' }
    ]
    expect(compareSkills(inv, 'claude', '/repo', ['cloud', 'local', 'cloud'])).toEqual({
      both: ['local'], onlyExpected: [], onlyObserved: ['cloud']
    })
    expect(compareSkills(inv, 'codex', '/repo', [])).toEqual({ both: [], onlyExpected: ['global', 'local', 'tools:test'], onlyObserved: [] })
    expect(compareSkills(inv, 'claude', '/elsewhere', []).onlyExpected).toEqual(['global', 'tools:test'])
  })

  it('tiene separate le copie standalone e quelle di ciascun plugin', () => {
    const inv = inventory()
    inv.instances.push(skill('pdf'), skill('pdf', { source: 'plugin:one@market' }), skill('pdf', { source: 'plugin:two@market' }))
    expect(compareSkills(inv, 'codex', '/repo', ['pdf', 'two:PDF', 'three:pdf'])).toEqual({
      both: ['pdf', 'two:PDF'], onlyExpected: ['one:pdf'], onlyObserved: ['three:pdf']
    })
  })

  it('riconosce una skill senza prefisso solo se univoca, evitando di contarla due volte', () => {
    const inv = inventory()
    inv.instances.push(skill('review', { source: 'plugin:tools@market' }))
    expect(compareSkills(inv, 'claude', '/repo', ['review'])).toEqual({ both: ['review'], onlyExpected: [], onlyObserved: [] })
    expect(compareSkills(inv, 'claude', '/repo', ['review', 'tools:review'])).toEqual({
      both: ['tools:review'], onlyExpected: [], onlyObserved: ['review']
    })
    inv.instances.push(skill('review', { source: 'plugin:more@market' }))
    expect(compareSkills(inv, 'claude', '/repo', ['review'])).toEqual({
      both: [], onlyExpected: ['more:review', 'tools:review'], onlyObserved: ['review']
    })
  })

  it('mantiene le cartelle comuni senza unire account Orca', () => {
    const inv = inventory()
    inv.instances.push(skill('shared'), skill('first', { locationId: 'a' }), skill('second', { locationId: 'b' }))
    expect(compareSkills(inv, 'orca-codex', '/repo', ['first', 'second'], 'b')).toEqual({
      both: ['second'], onlyExpected: ['shared'], onlyObserved: ['first']
    })
    expect(compareSkills(inv, 'orca-codex', '/repo', []).onlyExpected).toHaveLength(2)
  })
})
