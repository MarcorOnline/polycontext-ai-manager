import { describe, expect, it } from 'vitest'
import { profileDifferences, skillMatrix } from '@shared/skillProbe'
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

function listing(names: string[], family: 'claude' | 'codex' = 'claude', cwd = '/repo') {
  return { family, cwd, names, t: '2026-12-10T00:00:00Z' }
}

describe('installazione, catalogo CLI e contesto di sessione', () => {
  it('confronta installazione e previsione per account anche a parità di conteggio', () => {
    const inv = inventory()
    inv.instances.push(skill('only-a', { locationId: 'a' }), skill('only-b', { locationId: 'b' }),
      skill('shared', { locationId: 'a' }), skill('SHARED', { locationId: 'b', enabled: false }))
    const profiles = ['a', 'b'].map(id => skillMatrix(inv, 'orca-codex', '/repo', listing(['cli'], 'codex'), undefined, id))
    expect(profileDifferences(profiles)).toEqual([
      { name: 'only-a', states: ['active', 'missing'] },
      { name: 'only-b', states: ['missing', 'active'] },
      { name: 'SHARED', states: ['active', 'installed'] }
    ])
  })

  it('qualifica le skill di claude.ai senza confonderle con le locali', () => {
    const inv = inventory()
    inv.instances.push(skill('pdf', { source: 'claude.ai' }))
    expect(skillMatrix(inv, 'claude', '/repo', listing(['pdf'])).rows).toMatchObject([
      { name: 'anthropic-skills:pdf', installed: true, available: true }
    ])
    inv.instances.push(skill('pdf'))
    expect(skillMatrix(inv, 'claude', '/repo', listing(['anthropic-skills:pdf']), listing(['pdf'])).rows).toMatchObject([
      { name: 'anthropic-skills:pdf', available: true, injected: false },
      { name: 'pdf', available: false, injected: true }
    ])
  })

  it('conta le disattivate come installate e rispetta le eccezioni nella previsione per app e progetto', () => {
    const inv = inventory()
    inv.instances.push(
      skill('local', { locationId: 'repo' }), skill('global'), skill('hidden', { enabled: false }),
      skill('server', { kind: 'mcp' }), skill('test', { source: 'plugin:tools@market' })
    )
    inv.projects[0].overrides = [
      { apps: ['claude'], kind: 'skill', name: 'global', value: 'off', file: '' },
      { apps: ['claude'], kind: 'plugin', name: 'tools@market', value: 'off', file: '' }
    ]
    const m = skillMatrix(inv, 'claude', '/repo', listing(['cloud', 'local', 'cloud']))
    expect(m).toMatchObject({ installed: 4, expected: 1, available: 2, injected: null })
    expect(m.rows).toMatchObject([
      { name: 'cloud', installed: false, available: true, cliEntries: 2 },
      { name: 'global', installed: true, expected: false },
      { name: 'hidden', installed: true, expected: false },
      { name: 'local', expected: true, available: true },
      { name: 'tools:test', installed: true, expected: false }
    ])
    expect(skillMatrix(inv, 'codex', '/repo').rows.filter(r => r.expected).map(r => r.name)).toEqual(['global', 'local', 'tools:test'])
    expect(skillMatrix(inv, 'claude', '/elsewhere')).toMatchObject({ installed: 3, expected: 2 })
  })

  it('tiene separate le copie standalone e quelle di ciascun plugin', () => {
    const inv = inventory()
    inv.instances.push(skill('pdf'), skill('pdf', { source: 'plugin:one@market' }), skill('pdf', { source: 'plugin:two@market' }))
    expect(skillMatrix(inv, 'codex', '/repo', listing(['pdf', 'two:PDF', 'three:pdf'], 'codex')).rows).toMatchObject([
      { name: 'one:pdf', expected: true, available: false }, { name: 'pdf', expected: true, available: true },
      { name: 'three:pdf', expected: false, available: true }, { name: 'two:pdf', expected: true, available: true }
    ])
  })

  it('riconosce una skill senza prefisso solo se univoca in entrambe le fonti', () => {
    const inv = inventory()
    inv.instances.push(skill('review', { source: 'plugin:tools@market' }))
    expect(skillMatrix(inv, 'claude', '/repo', listing(['review'])).rows).toMatchObject([{ name: 'tools:review', available: true }])
    const both = listing(['review', 'tools:review'])
    expect(skillMatrix(inv, 'claude', '/repo', both, listing(['review'])).rows).toMatchObject([
      { name: 'review', installed: false, available: true, injected: true },
      { name: 'tools:review', installed: true, available: true, injected: false }
    ])
    expect(skillMatrix(inv, 'claude', '/repo', listing(['cloud:review']), listing(['review'])).rows).toMatchObject([
      { name: 'cloud:review', available: true }, { name: 'review', installed: false, injected: true },
      { name: 'tools:review', installed: true, injected: false }
    ])
    inv.instances.push(skill('review', { source: 'plugin:more@market' }))
    expect(skillMatrix(inv, 'claude', '/repo', listing(['review'])).rows).toMatchObject([
      { name: 'more:review', available: false }, { name: 'review', expected: false, available: true }, { name: 'tools:review', available: false }
    ])
  })

  it('mantiene le cartelle comuni senza unire account Orca', () => {
    const inv = inventory()
    inv.instances.push(skill('shared'), skill('first', { locationId: 'a' }), skill('second', { locationId: 'b' }))
    expect(skillMatrix(inv, 'orca-codex', '/repo', listing(['first', 'second'], 'codex'), undefined, 'b').rows).toMatchObject([
      { name: 'first', installed: false, available: true }, { name: 'second', installed: true, available: true },
      { name: 'shared', expected: true, available: false }
    ])
    expect(skillMatrix(inv, 'orca-codex', '/repo')).toMatchObject({ installed: 2, expected: 2 })
  })

  it('distingue riferimenti allo stesso file da copie e nomi ripetuti dalle iniezioni fuori catalogo', () => {
    const inv = inventory()
    const local = skill('local')
    inv.instances.push(local, skill('LOCAL', { linked: true, realPath: local.realPath }), skill('local', { locationId: 'repo' }))
    const m = skillMatrix(inv, 'codex', '/repo', listing(['cli'], 'codex'), {
      ...listing(['visuals', 'visuals', 'pdf'], 'codex'), origins: { visuals: 'orca', pdf: 'curated' }
    })
    expect(m).toMatchObject({ installed: 1, available: 1, injected: 2 })
    expect(m.rows).toMatchObject([
      { name: 'cli', installed: false, available: true, injected: false },
      { name: 'local', installedCopies: 2, available: false, injected: false },
      { name: 'pdf', origin: 'curated', installed: false, available: false, injected: true },
      { name: 'visuals', origin: 'orca', sessionEntries: 2, injected: true }
    ])
  })

  it('distingue zero, errore, dati mancanti ed elenchi parziali', () => {
    const inv = inventory()
    inv.instances.push(skill('local'))
    const empty = listing([])
    expect(skillMatrix(inv, 'claude', '/repo', empty, empty)).toMatchObject({ available: 0, injected: 0, rows: [{ available: false, injected: false }] })
    expect(skillMatrix(inv, 'claude', '/repo', { ...listing(['bad']), error: 'failed' })).toMatchObject({
      available: null, injected: null, rows: [{ available: null, injected: null }]
    })
    expect(skillMatrix(inv, 'claude', '/repo', { ...listing(['cli']), error: 'partial' }, { ...listing(['extra']), partial: true })).toMatchObject({
      available: 1, injected: 1, rows: [{ available: true, injected: null }, { available: null, injected: true }, { available: null, injected: null }]
    })
    expect(skillMatrix(inv, 'claude', '/repo', { ...empty, error: 'partial' }, { ...empty, partial: true })).toMatchObject({ available: null, injected: null })
  })

  it('separa famiglie e cartelle e normalizza i percorsi Windows', () => {
    const inv = inventory()
    const other = listing(['bad'], 'claude', '/repo/sub')
    const foreign = listing(['bad'], 'codex')
    expect(skillMatrix(inv, 'claude', '/repo', other, foreign).rows).toEqual([])
    expect(skillMatrix(inv, 'claude', '/repo', foreign, other).rows).toEqual([])
    inv.platform = 'win32'
    expect(skillMatrix(inv, 'claude', 'D:/Repo/', undefined, listing(['ok'], 'claude', 'd:\\repo')).injected).toBe(1)
  })
})
