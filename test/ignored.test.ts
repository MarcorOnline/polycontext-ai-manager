import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { CopilotChoiceOption, CopilotPlanRequest, Entity, Inventory, Settings } from '../src/shared/types'
import { IgnoredStore, markIgnored, statusPrint } from '../src/main/core/ignored'
import { DEFAULT_SETTINGS } from '../src/main/core/settings'
import { copilotTools, type CopilotSource, type CopilotTool } from '../src/main/copilot/tools'
import type { ResolvedPaths } from '../src/main/paths/resolver'
import { scan } from '../src/main/scanner'
import { configScope } from '../src/main/sync/configFiles'
import { SyncEngine } from '../src/main/sync/engine'
import { askStatus, starters } from '../src/renderer/src/copilot/prompts'
import { guideFindings } from '../src/renderer/src/lib/guide'

// Segnalazioni di stato ignorate (suggestions-ignored.json) e schede di scelta di Poly, su una home finta.

const homes: string[] = []
let home: string
let file: string
let inv: Inventory
let store: IgnoredStore
let engine: SyncEngine
let tools: CopilotTool[]
let asked: { question: string; options: CopilotChoiceOption[] }[]
let paths: ResolvedPaths

const repo = () => path.join(home, 'repos', 'a')
const entity = (key: string): Entity => inv.entities.find((e) => e.key === key)!
const run = (name: string, args: Record<string, unknown> = {}) => tools.find((t) => t.name === name)!.run(args) as Promise<any>
const saved = async () => JSON.parse(await fs.readFile(file, 'utf8'))
const skill = (name: string, body = 'corpo') => `---\nname: ${name}\ndescription: skill ${name}\n---\n${body}\n`
const write = async (f: string, text: string) => {
  await fs.mkdir(path.dirname(f), { recursive: true })
  await fs.writeFile(f, text)
}
const rescan = async () => {
  inv = (await scan({ roots: [path.join(home, 'repos')], excludeDirs: [], maxDepth: 2 }, paths)).inventory
  markIgnored(inv, await store.statuses())
}
const prompts = () => ({ inv, profiles: new Map() })

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-ignored-'))
  homes.push(home)
  file = path.join(home, 'userData', 'suggestions-ignored.json')
  paths = {
    platform: process.platform, home,
    claude: { home: path.join(home, '.claude'), stateJson: path.join(home, '.claude.json'), desktopConfigs: [], desktopDataDirs: [] },
    codex: { home: path.join(home, '.codex'), agentsSkills: path.join(home, '.agents', 'skills') },
    tools: {}, orca: { claudeHomes: [], codexHomes: [] }, machine: { claudeManaged: [], codex: [] }
  }
  await fs.mkdir(path.join(repo(), '.git'), { recursive: true })
  await fs.mkdir(path.dirname(file), { recursive: true })
  await write(path.join(home, '.claude', 'skills', 'doppia', 'SKILL.md'), skill('doppia'))
  await write(path.join(repo(), '.claude', 'skills', 'doppia', 'SKILL.md'), skill('doppia'))
  await write(path.join(home, '.claude', 'skills', 'sola', 'SKILL.md'), skill('sola'))
  await write(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { api: { type: 'http', url: 'https://utente.example.com/mcp' } } }))
  await write(path.join(repo(), '.mcp.json'), JSON.stringify({ mcpServers: { api: { type: 'http', url: 'https://progetto.example.com/mcp' } } }))
  store = new IgnoredStore(file)
  await rescan()
  const settings: Settings = { ...DEFAULT_SETTINGS, ssotPath: path.join(home, 'polycontext'), sync: { watch: false, autoRealign: false, notify: false } }
  engine?.dispose()
  engine = new SyncEngine({ userData: path.join(home, 'userData'), getSettings: () => settings, getPaths: async () => paths, getProjects: () => inv.projects.map((p) => p.path) })
  asked = []
  const noProposal = async () => {
    throw new Error('una scheda di scelta non mette piani nella chat')
  }
  tools = copilotTools({
    inventory: () => inv,
    skillUsage: async () => ({ days: 30, computedAt: '', durationMs: 1, files: 0, uses: [], sessions: [] }),
    profiles: () => [],
    adoptCandidates: () => engine.candidates(),
    propose: noProposal,
    choice: {
      preview: (req: CopilotPlanRequest) => {
        if (req.kind === 'edit') return engine.planEdit(req.ops)
        if (req.kind === 'scope') return engine.planScope(req.changes)
        throw new Error(req.kind)
      },
      ask: (question: string, options: CopilotChoiceOption[]) => void asked.push({ question, options })
    },
    configScope: async () => configScope(paths, inv.projects.map((p) => p.path), settings.ssotPath)
  } as unknown as CopilotSource)
})
afterAll(async () => {
  engine?.dispose()
  for (const h of homes) await fs.rm(h, { recursive: true, force: true })
})

describe('segnalazioni di stato ignorate', () => {
  it('parte da un duplicato e un divergente', () => {
    expect(entity('skill:doppia').status).toBe('duplicate')
    expect(entity('mcp:api').status).toBe('divergent')
  })

  it('stanno nello stesso file dei suggerimenti, con motivo, data e impronta, e le due scritture non si cancellano', async () => {
    await fs.writeFile(file, JSON.stringify(['adopt|skill:x']))
    await Promise.all([
      store.set('user|skill:pdf|off', true),
      store.ignoreStatus(inv, [{ key: 'skill:doppia' }], ' copia  voluta '),
      store.set('extra|pandoc', true)
    ])
    await store.set('adopt|skill:x', false)
    const all = await saved()
    expect(all.filter((x: unknown) => typeof x === 'string')).toEqual(['extra|pandoc', 'user|skill:pdf|off'])
    expect(all.find((x: unknown) => typeof x === 'object')).toEqual({ id: 'status|skill:doppia', reason: 'copia voluta', at: expect.stringMatching(/^\d{4}-/), print: statusPrint(inv, entity('skill:doppia')), hashes: [expect.stringMatching(/^[0-9a-f]{64}$/)] })
    expect([...(await store.ids())]).toEqual(['extra|pandoc', 'user|skill:pdf|off'])
  })

  it('chiede un motivo e vale solo per divergenti e duplicati', async () => {
    await expect(store.ignoreStatus(inv, [{ key: 'skill:doppia' }], '  ')).rejects.toThrow(/perché/)
    await expect(store.ignoreStatus(inv, [{ key: 'skill:doppia' }, { key: 'skill:sola' }], 'motivo')).rejects.toThrow(/skill:sola/)
    // Tutte o nessuna.
    expect(await store.statuses()).toEqual([])
  })

  it('vale dopo una nuova scansione, e la segnalazione torna se cambia un contenuto', async () => {
    await store.ignoreStatus(inv, [{ key: 'skill:doppia' }], 'copia voluta')
    await rescan()
    expect(entity('skill:doppia')).toMatchObject({ status: 'duplicate', ignored: { reason: 'copia voluta' } })
    // Stesso stato, contenuto diverso in tutte e due le copie.
    for (const base of [home, repo()]) await write(path.join(base, '.claude', 'skills', 'doppia', 'SKILL.md'), skill('doppia', 'nuovo'))
    await rescan()
    expect(entity('skill:doppia').status).toBe('duplicate')
    expect(entity('skill:doppia').ignored).toBeUndefined()
  })

  it('torna anche se cambiano posizioni o stato, o con il ripristino', async () => {
    await store.ignoreStatus(inv, [{ key: 'skill:doppia' }], 'copia voluta')
    await write(path.join(home, 'repos', 'b', '.claude', 'skills', 'doppia', 'SKILL.md'), skill('doppia'))
    await fs.mkdir(path.join(home, 'repos', 'b', '.git'), { recursive: true })
    await rescan()
    expect(entity('skill:doppia').ignored).toBeUndefined()

    await store.ignoreStatus(inv, [{ key: 'skill:doppia' }], 'copia voluta')
    await write(path.join(repo(), '.claude', 'skills', 'doppia', 'SKILL.md'), skill('doppia', 'diversa'))
    await rescan()
    expect(entity('skill:doppia')).toMatchObject({ status: 'divergent' })
    expect(entity('skill:doppia').ignored).toBeUndefined()

    await store.ignoreStatus(inv, [{ key: 'skill:doppia' }], 'versioni diverse volute')
    markIgnored(inv, await store.statuses())
    expect(entity('skill:doppia').ignored).toBeTruthy()
    await store.restoreStatus(['skill:doppia'])
    markIgnored(inv, await store.statuses())
    expect(entity('skill:doppia').ignored).toBeUndefined()
  })

  it('non ignora una situazione diversa da quella vista da chi ha deciso', async () => {
    const print = statusPrint(inv, entity('skill:doppia'))
    await write(path.join(repo(), '.claude', 'skills', 'doppia', 'SKILL.md'), skill('doppia', 'diversa'))
    await rescan()
    await expect(store.ignoreStatus(inv, [{ key: 'skill:doppia', print }], 'copia voluta')).rejects.toThrow(/cambiato/)
    expect(await store.statuses()).toEqual([])
  })

  it('una voce di un altro PC vale finché le copie di qui hanno solo contenuti visti là', async () => {
    await store.ignoreStatus(inv, [{ key: 'skill:doppia' }], 'copia voluta')
    const [{ print: _, ...portable }] = await store.statuses()
    await store.put(portable)
    expect(await store.raw()).toEqual([portable])
    await rescan()
    expect(entity('skill:doppia').ignored).toMatchObject({ reason: 'copia voluta' })
    await write(path.join(repo(), '.claude', 'skills', 'doppia', 'SKILL.md'), skill('doppia', 'diversa'))
    await rescan()
    expect(entity('skill:doppia').ignored).toBeUndefined()
    await store.remove(portable.id)
    expect(await store.raw()).toEqual([])
  })

  it('una voce senza hash resta valida e li riceve, ma non se la situazione è cambiata', async () => {
    const old = { id: 'status|skill:doppia', reason: 'voluta', at: '2026-01-01', print: statusPrint(inv, entity('skill:doppia')) }
    const gone = { ...old, id: 'status|mcp:api', print: 'altra' }
    await store.put(old)
    await store.put(gone)
    await rescan()
    expect(entity('skill:doppia').ignored).toBeTruthy()
    await store.fillHashes(inv)
    expect(await store.raw()).toEqual([gone, { ...old, hashes: [expect.any(String)] }])
  })

  it('un elenco illeggibile è un errore, non un elenco vuoto', async () => {
    expect(await store.raw()).toEqual([])
    await write(file, '[1,')
    await expect(store.raw()).rejects.toThrow()
    await write(file, '{}')
    await expect(store.raw()).rejects.toThrow(/leggibile/)
  })

  it('escono da domande, guida e strumenti di Poly, che dicono quante sono', async () => {
    expect(starters(prompts()).join('\n')).toContain('doppia')
    expect(guideFindings(inv, new Map(), new Set()).copies).toEqual(['doppia'])
    await store.ignoreStatus(inv, [{ key: 'skill:doppia' }, { key: 'mcp:api' }], 'voluti')
    markIgnored(inv, await store.statuses())

    expect(starters(prompts()).join('\n')).not.toMatch(/doppia|«api»/)
    expect(askStatus(prompts(), 'duplicate')).not.toContain('doppia')
    expect(guideFindings(inv, new Map(), new Set()).copies).toEqual([])

    const p = await run('panoramica')
    expect(p.elementiPerStato).not.toHaveProperty('duplicate')
    expect(p.elementiPerStato).not.toHaveProperty('divergent')
    expect(p.segnalazioniIgnorate).toMatchObject({ duplicate: 1, divergent: 1 })
    const dup = await run('elenca_elementi', { stato: 'duplicate' })
    expect(dup).toMatchObject({ totale: 0, ignorati: expect.stringMatching(/^1 /) })
    const all = await run('elenca_elementi', { ignorati: true })
    expect(all.elementi.map((e: { chiave: string }) => e.chiave).sort()).toEqual(['mcp:api', 'skill:doppia'])
    expect(all.elementi[0].segnalazioneIgnorata).toMatchObject({ motivo: 'voluti' })
  })
})

describe('schede di scelta di Poly', () => {
  const settingsJson = () => path.join(home, '.claude', 'settings.json')
  const edit = (titolo = 'Imposta 90 giorni', valore: unknown = 90) => ({
    strumento: 'proponi_modifica',
    argomenti: { titolo, operazioni: [{ tipo: 'imposta', file: settingsJson(), chiave: 'cleanupPeriodDays', valore }] }
  })
  const none = { titolo: 'Lascia così', effetto: 'Non cambia nulla.', azione: 'none' }
  const choose = (opzioni: unknown[], domanda = 'Cosa preferisci?') => run('proponi_scelta', { domanda, opzioni })

  it('mette nella chat le opzioni, la consigliata per prima, senza scrivere nulla', async () => {
    const r = await choose([
      none,
      { titolo: 'Ignora', effetto: 'Non la segnala più.', azione: 'ignore', chiavi: ['SKILL:doppia'], motivo: 'copia voluta' },
      { titolo: 'Allunga', effetto: 'Tiene le chat 90 giorni.', rischio: 'Più spazio su disco.', consigliata: true, azione: 'plan', piani: [edit()] },
      { titolo: 'Dimmi di più', effetto: 'Ti spiego.', azione: 'reply' }
    ])
    expect(r.anteprime).toMatchObject([{ opzione: 'Allunga', piano: 'Imposta 90 giorni', operazioni: [expect.stringContaining('cleanupPeriodDays')] }])
    expect(asked).toHaveLength(1)
    expect(asked[0].question).toBe('Cosa preferisci?')
    expect(asked[0].options.map((o) => [o.title, !!o.recommended, o.action.type])).toEqual([
      ['Allunga', true, 'plan'], ['Lascia così', false, 'none'], ['Ignora', false, 'ignore'], ['Dimmi di più', false, 'reply']
    ])
    expect(asked[0].options[0]).toMatchObject({ risk: 'Più spazio su disco.', action: { plans: [{ title: 'Imposta 90 giorni', request: { kind: 'edit' } }] } })
    expect(asked[0].options[2].action).toEqual({ type: 'ignore', reason: 'copia voluta', items: [{ key: 'skill:doppia', print: statusPrint(inv, entity('skill:doppia')) }] })
    expect(asked[0].options[3].action).toEqual({ type: 'reply', text: 'Dimmi di più' })
    await expect(fs.access(settingsJson())).rejects.toThrow()
    await expect(fs.access(file)).rejects.toThrow()
  })

  it('rifiuta le opzioni non valide, e la scheda non compare', async () => {
    const bad: [unknown, RegExp][] = [
      [{ titolo: 'A', effetto: 'x', azione: 'plan' }, /manca piani/],
      [{ titolo: 'A', effetto: 'x', azione: 'plan', piani: [{ strumento: 'proponi_modifica', argomenti: { operazioni: [] } }] }, /proponi_modifica: titolo/],
      [{ titolo: 'A', effetto: 'x', azione: 'plan', piani: [{ strumento: 'proponi_modifica', argomenti: { ...edit().argomenti, comando: 'rm' } }] }, /comando/],
      [{ titolo: 'A', effetto: 'x', azione: 'plan', piani: [{ strumento: 'proponi_scelta', argomenti: {} }] }, /non è uno strumento/],
      [{ titolo: 'A', effetto: 'x', azione: 'plan', piani: [{ strumento: 'proponi_adozione', argomenti: { titolo: 'Adotta', elementi: [{ chiave: 'skill:nessuna' }] } }] }, /candidati/],
      [{ titolo: 'A', effetto: 'x', azione: 'ignore', chiavi: ['skill:doppia'] }, /motivo/],
      [{ titolo: 'A', effetto: 'x', azione: 'ignore', chiavi: ['skill:sola'], motivo: 'perché' }, /solo divergent e duplicate/],
      [{ titolo: 'A', effetto: 'x', azione: 'ignore', chiavi: ['skill:nessuna'], motivo: 'perché' }, /non trovato/],
      [{ ...none, titolo: 'A', piani: [edit()] }, /non vale per questa azione/],
      [{ ...none, titolo: 'lascia così' }, /stesso titolo/]
    ]
    for (const [o, why] of bad) await expect(choose([o, none])).rejects.toThrow(why)
    await expect(choose([{ ...none, titolo: 'A', consigliata: true }, { ...none, consigliata: true }])).rejects.toThrow(/Al massimo/)
    await expect(choose([none])).rejects.toThrow(/2 a 5/)
    expect(asked).toEqual([])
  })

  it('rifiuta un piano che non cambierebbe nulla', async () => {
    await write(settingsJson(), JSON.stringify({ cleanupPeriodDays: 90 }))
    await expect(choose([{ titolo: 'Allunga', effetto: 'x', azione: 'plan', piani: [edit()] }, none])).rejects.toThrow(/nessuna operazione/)
    expect(asked).toEqual([])
  })

  it('lo schema limita opzioni e strumenti', () => {
    const schema = z.object(tools.find((t) => t.name === 'proponi_scelta')!.input)
    const ok = { titolo: 'Lascia', effetto: 'Non cambia.', azione: 'none' }
    const valid = (opzioni: unknown[]) => schema.safeParse({ domanda: 'Quale versione?', opzioni }).success
    expect(valid([ok, ok])).toBe(true)
    expect(valid([ok])).toBe(false)
    expect(valid(Array(6).fill(ok))).toBe(false)
    expect(valid([ok, { ...ok, azione: 'esegui' }])).toBe(false)
    expect(valid([ok, { ...ok, azione: 'plan', piani: [{ strumento: 'proponi_esclusione', argomenti: {} }] }])).toBe(false)
  })

  it('proponi_esclusione chiede conferma e da sola non ignora nulla', async () => {
    const r = await run('proponi_esclusione', { chiavi: ['mcp:api'], motivo: 'il progetto usa un suo server' })
    expect(r.scheda).toMatch(/non è ignorato nulla/)
    expect(asked[0].question).toContain('«api»')
    expect(asked[0].options.map((o) => o.action.type)).toEqual(['ignore', 'none'])
    expect(await store.statuses()).toEqual([])
    await store.ignoreStatus(inv, [{ key: 'mcp:api' }], 'voluto')
    markIgnored(inv, await store.statuses())
    await expect(run('proponi_esclusione', { chiavi: ['mcp:api'], motivo: 'di nuovo' })).rejects.toThrow(/già ignorato/)
  })
})
