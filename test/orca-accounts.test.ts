import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import type { Inventory } from '../src/shared/types'
import { appBudget } from '../src/shared/budget'
import { skillMatrix } from '../src/shared/skillProbe'
import type { ResolvedPaths } from '../src/main/paths/resolver'
import { scan } from '../src/main/scanner'

// Orca usa una home per sessione (CODEX_HOME = codex-accounts/<id>/home, CLAUDE_CONFIG_DIR = claude-profiles/<id>/home):
// le copie in account diversi non si caricano mai insieme, quindi non sono doppioni e i loro token non si sommano.

describe('account e profili di Orca', () => {
  let home: string
  let inv: Inventory
  const codexAcc = (id: string) => path.join(home, 'orca', 'codex-accounts', id, 'home')
  const claudeProf = (id: string) => path.join(home, 'orca', 'claude-profiles', id, 'home')
  const skill = async (dir: string, name: string, body = 'corpo') => {
    await fs.mkdir(path.join(dir, name), { recursive: true })
    await fs.writeFile(path.join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: skill ${name} di prova\n---\n${body}\n`)
  }
  const status = (name: string) => inv.entities.find((e) => e.kind === 'skill' && e.name === name)?.status

  beforeAll(async () => {
    // Gli id degli account compaiono anche nel nome della home: conta solo la cartella dell'account.
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-orca-a1a2-'))
    for (const acc of ['a1', 'a2']) {
      const sys = path.join(codexAcc(acc), 'skills', '.system')
      await skill(sys, 'skill-installer')
      await skill(sys, 'imagegen')
      await skill(sys, 'openai-docs', 'versione di Orca')
      await skill(path.join(claudeProf(`p-${acc}`), 'skills'), 'shared-c')
    }
    // Doppione vero: la stessa skill due volte nella stessa home.
    await skill(path.join(codexAcc('a1'), 'skills'), 'foo')
    await skill(path.join(codexAcc('a1'), 'skills', '.system'), 'foo')
    // Codex Desktop: confronto fra app diverse, come prima.
    await skill(path.join(home, '.codex', 'skills', '.system'), 'imagegen')
    await skill(path.join(home, '.codex', 'skills', '.system'), 'openai-docs', 'versione di Codex')
    // Una copia a mano, diversa da quelle incluse: questa si può allineare.
    await skill(path.join(codexAcc('a1'), 'skills', '.system'), 'a-mano', 'versione inclusa')
    await skill(path.join(home, '.codex', 'skills'), 'a-mano', 'versione a mano')
    const paths: ResolvedPaths = {
      platform: process.platform,
      home,
      claude: { home: path.join(home, '.claude'), stateJson: path.join(home, '.claude.json'), desktopConfigs: [], desktopDataDirs: [] },
      codex: { home: path.join(home, '.codex'), agentsSkills: path.join(home, '.agents', 'skills') },
      orca: { claudeHomes: [claudeProf('p-a1'), claudeProf('p-a2')], codexHomes: [codexAcc('a1'), codexAcc('a2')] },
      machine: { claudeManaged: [], codex: [] }
    }
    inv = (await scan({ roots: [], excludeDirs: [], maxDepth: 1 }, paths)).inventory
  })

  it('la stessa skill in due account non è un doppione', () => {
    expect(status('skill-installer')).toBe('ok')
    expect(status('shared-c')).toBe('ok')
    expect(appBudget(inv, new Map(), 'orca-codex').doubleLoaded).toEqual(['foo'])
    expect(appBudget(inv, new Map(), 'orca-claude').doubleLoaded).toEqual([])
  })

  it('una skill due volte nella stessa home resta un doppione', () => {
    expect(status('foo')).toBe('duplicate')
  })

  it('fra app diverse le copie identiche non sono doppioni', () => {
    // Codex Desktop legge ~/.codex, Orca la home dell'account: nessuna sessione le carica insieme.
    expect(status('imagegen')).toBe('ok')
  })

  it('divergente solo se c’è una copia a mano: le versioni incluse diverse fra app non lo sono', () => {
    expect(status('openai-docs')).toBe('ok')
    expect(status('a-mano')).toBe('divergent')
  })

  it('i token di una skill presente in più account si contano una volta', () => {
    const codex = appBudget(inv, new Map(), 'orca-codex')
    // a1, l'account più pesante: skill-installer, imagegen, openai-docs, a-mano e le due copie di foo.
    expect(codex.byKind.skill.count).toBe(6)
    expect(codex.items.every((i) => i.loc.account === 'a1')).toBe(true)
    const claude = appBudget(inv, new Map(), 'orca-claude')
    expect(claude.byKind.skill.count).toBe(1)
  })

  it('l’etichetta nomina l’account', () => {
    const labels = inv.locations.filter((l) => l.account).map((l) => l.label)
    expect(labels).toContain('Orca · Codex (account a1) · skills/')
    expect(labels).toContain('Orca · Claude (profilo p-a2) · skills/')
  })

  it('confronta il catalogo della chat con il solo account scelto e conserva le origini aggiunte da Orca', () => {
    expect(inv.locations.filter(l => l.account).every(l => l.readonly)).toBe(true)
    const matrix = skillMatrix(inv, 'orca-codex', home, undefined, {
      family: 'codex', cwd: home, t: '2026-12-22T00:00:00Z',
      names: ['imagegen', 'extra', 'visual'], origins: { extra: 'curated', visual: 'orca' }
    }, 'a2')
    expect(matrix.rows.some(r => r.name === 'foo')).toBe(false)
    expect(matrix.rows.find(r => r.name === 'imagegen')).toMatchObject({ expected: true, injected: true })
    expect(matrix.rows.find(r => r.name === 'extra')).toMatchObject({ expected: false, injected: true, origin: 'curated' })
    expect(matrix.rows.find(r => r.name === 'visual')).toMatchObject({ expected: false, injected: true, origin: 'orca' })
  })
})
