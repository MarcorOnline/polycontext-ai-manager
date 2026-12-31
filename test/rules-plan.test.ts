import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AdoptCandidate, RepoSuggestion, Settings, SuggestionsResult, SyncPlan } from '../src/shared/types'
import { analysisPrompt, computeSignal, readLastAnalysis, writeLastAnalysis } from '../src/main/copilot/signal'
import { DEFAULT_SETTINGS } from '../src/main/core/settings'
import type { ResolvedPaths } from '../src/main/paths/resolver'
import { editRules, loadRules, parseRules, rulesYaml } from '../src/main/rules/rules'
import { SyncEngine } from '../src/main/sync/engine'

// Home finta: il piano delle regole scrive solo ~/polycontext/rules.yaml della home finta.
let home: string
let settings: Settings
let engine: SyncEngine
const file = () => path.join(settings.ssotPath, 'rules.yaml')
const applyAll = (p: SyncPlan) => engine.apply(p.id, p.actions.map((a) => a.id))
const exists = (p: string) => fs.access(p).then(() => true, () => false)

const START = `version: 1
rules:
  - name: Laravel
    when:
      files: [artisan]
    on: [skill:laravel-*]
  - name: Niente Python
    unless:
      extensions: [py]
    off: [mcp:jupyter]
`

beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-rules-'))
  settings = { ...DEFAULT_SETTINGS, ssotPath: path.join(home, 'polycontext'), sync: { watch: false, autoRealign: false, notify: false } }
  const paths: ResolvedPaths = {
    platform: process.platform,
    home,
    claude: { home: path.join(home, '.claude'), stateJson: path.join(home, '.claude.json'), desktopConfigs: [], desktopDataDirs: [] },
    codex: { home: path.join(home, '.codex'), agentsSkills: path.join(home, '.agents', 'skills') },
    orca: { claudeHomes: [], codexHomes: [] },
    machine: { claudeManaged: [], codex: [] }
  }
  engine = new SyncEngine({ userData: path.join(home, 'userData'), getSettings: () => settings, getPaths: async () => paths })
  await engine.init()
})

afterAll(async () => {
  engine?.dispose()
  await fs.rm(home, { recursive: true, force: true })
})

describe('editRules', () => {
  const base = parseRules(START)
  it('aggiunge in fondo, sostituisce per nome, toglie, riordina e segnala i nomi che non ci sono', () => {
    const r = editRules(base, {
      set: [{ name: 'PHP', when: { extensions: ['php'] }, on: ['skill:php'] }, { name: 'Laravel', when: { files: ['artisan'] }, on: ['skill:laravel-*', 'mcp:laravel-boost'] }],
      remove: ['Niente Python', 'Fantasma'],
      order: ['PHP', 'Altro']
    })
    expect(r.rules.map((x) => x.name)).toEqual(['PHP', 'Laravel'])
    expect(r).toMatchObject({ added: ['PHP'], changed: ['Laravel'], removed: ['Niente Python'], missing: ['Fantasma', 'Altro'], reordered: true })
  })

  it('una regola uguale nella forma della validazione non è un cambiamento', () => {
    const r = editRules(base, { set: [{ name: 'Laravel', on: ['skill:laravel-*'], when: { files: ['artisan'] } }] })
    expect(r).toMatchObject({ added: [], changed: [], removed: [], reordered: false })
  })

  it('il testo scritto si rilegge uguale', () => {
    expect(parseRules(rulesYaml(base))).toEqual(base)
  })
})

describe('piano delle regole', () => {
  it('senza rules.yaml: crea il file con la predefinita e la regola nuova; il ripristino lo toglie', async () => {
    await fs.rm(settings.ssotPath, { recursive: true, force: true })
    const plan = await engine.planRules({ set: [{ name: 'PHP', when: { extensions: ['.PHP'] }, on: ['skill:php'] }] }, async (before, after, names) => [`${before.length}→${after.length} ${names.join()}`])
    expect(plan.kind).toBe('rules')
    expect(plan.actions).toHaveLength(1)
    const a = plan.actions[0]
    expect(a).toMatchObject({ op: 'rules', backup: false, auto: false })
    expect(a.detail).toMatch(/^Crea .*rules\.yaml: aggiunge «PHP»$/)
    expect(plan.warnings.join(' ')).toMatch(/non c'è: finora valeva la regola predefinita «Skill mai usate»/)
    expect(plan.notes).toEqual(['1→2 PHP'])
    // Anteprima: niente scritto.
    expect(await exists(file())).toBe(false)

    const res = await applyAll(plan)
    expect(res.failed).toEqual([])
    const info = await loadRules(settings.ssotPath)
    expect(info.error).toBeUndefined()
    expect(info.rules.map((r) => r.name)).toEqual(['Skill mai usate', 'PHP'])
    expect(info.rules[1].when).toEqual({ extensions: ['php'] })
    expect(await fs.readFile(file(), 'utf8')).toBe(a.preview)
    const b = (await engine.getBackups()).find((x) => x.id === res.backupId)!
    expect(b.label).toBe('regole dei suggerimenti')
    expect(b.entries.map((e) => [e.kind, path.basename(e.originalPath)])).toEqual([['absent', 'rules.yaml']])

    const restore = await engine.planRestore(res.backupId!)
    expect(restore.actions).toHaveLength(1)
    expect(restore.actions[0].detail).toMatch(/Togli .*rules\.yaml: prima non c'era/)
    const r2 = await applyAll(restore)
    expect(r2.failed).toEqual([])
    expect(await exists(file())).toBe(false)
    // Quello che c'era è andato in un nuovo backup, non perso.
    expect((await engine.getBackups()).find((x) => x.id === r2.backupId)!.entries.map((e) => path.basename(e.originalPath))).toEqual(['rules.yaml'])
  })

  it('con rules.yaml: cambia, toglie e riordina; il file di prima va nel backup e il ripristino lo rimette uguale', async () => {
    await fs.mkdir(settings.ssotPath, { recursive: true })
    await fs.writeFile(file(), START)
    const plan = await engine.planRules({ set: [{ name: 'Laravel', when: { files: ['artisan'] }, on: ['skill:laravel-*', 'mcp:boost'] }, { name: 'Vue', when: { keywords: ['vue'] }, on: ['skill:vue'] }], remove: ['Niente Python'], order: ['Vue'] })
    expect(plan.actions[0].detail).toMatch(/^Riscrivi .*rules\.yaml: aggiunge «Vue»; cambia «Laravel»; toglie «Niente Python»; ordine: «Vue», «Laravel»\. La versione attuale va nel backup$/)
    expect(plan.actions[0].backup).toBe(true)
    const res = await applyAll(plan)
    expect((await loadRules(settings.ssotPath)).rules.map((r) => r.name)).toEqual(['Vue', 'Laravel'])
    const restore = await engine.planRestore(res.backupId!)
    await applyAll(restore)
    expect(await fs.readFile(file(), 'utf8')).toBe(START)
  })

  it('niente da cambiare, regole non valide o senza regole: nessuna operazione', async () => {
    await fs.writeFile(file(), START)
    expect((await engine.planRules({ set: [parseRules(START)[0]] })).actions).toEqual([])
    const bad = await engine.planRules({ set: [{ name: 'X', on: ['skill:a'], unused: 10 }, { name: 'Y', off: ['nonunelemento'] }] })
    expect(bad.actions).toEqual([])
    expect(bad.warnings.join(' ')).toMatch(/non sono valide: .*unused vale solo con off.*"nonunelemento" non è un elemento/)
    const none = await engine.planRules({ remove: ['Laravel', 'Niente Python'] })
    expect(none.actions).toEqual([])
    expect(none.warnings.join(' ')).toMatch(/almeno una/)
  })

  it('il file cambiato dopo l’anteprima: operazione saltata', async () => {
    await fs.writeFile(file(), START)
    const plan = await engine.planRules({ remove: ['Niente Python'] })
    await fs.appendFile(file(), '  - name: A mano\n    off: [skill:x]\n')
    const res = await applyAll(plan)
    expect(res.applied).toBe(0)
    expect(res.skipped[0].reason).toMatch(/cambiato dopo l’anteprima/)
  })

  it('un rules.yaml non valido si può sostituire, con l’avviso', async () => {
    await fs.writeFile(file(), 'rules: [{ nome: sbagliato }]\n')
    const plan = await engine.planRules({ set: [{ name: 'PHP', when: { extensions: ['php'] }, on: ['skill:php'] }] })
    expect(plan.warnings.join(' ')).toMatch(/attuale non è valido/)
    expect(plan.actions[0].preview).toMatch(/Skill mai usate[\s\S]*PHP/)
  })
})

describe('segnale locale del copilota', () => {
  const sugg = (id: string, extra: Partial<RepoSuggestion> = {}): RepoSuggestion => ({
    id,
    repo: id.split('|')[0],
    key: 'skill:x',
    kind: 'skill',
    name: 'x',
    action: 'off',
    rule: 'Skill mai usate',
    reason: '',
    changes: [],
    simulate: [],
    effects: [],
    ...extra
  })
  const result = (byRepo: Record<string, RepoSuggestion[]>, user: RepoSuggestion[] = []): SuggestionsResult => ({
    computedAt: '',
    rules: { file: '', exists: false, rules: [], builtin: true },
    byRepo,
    user,
    align: [],
    stuck: {}
  })
  const cand = (key: string, extra: Partial<AdoptCandidate> = {}): AdoptCandidate => ({ key, kind: 'skill', name: key, copies: [], identical: true, defaultTargets: [], ...extra })

  it('la guida privilegia le omonimie con i plugin ed esclude le proposte ignorate', () => {
    const r = result({ a: [
      sugg('a|skip', { kind: 'mcp', ignored: true }),
      sugg('a|plugin', { kind: 'plugin', duplicate: true }),
      sugg('a|server', { kind: 'mcp' })
    ] }, [sugg('user|other')])
    expect(computeSignal(r, [], null).guide).toMatchObject({
      skill: { id: 'a|plugin', duplicate: true }, mcp: { id: 'a|server' }
    })
  })

  it('vale la pena con skill doppie, candidati o almeno 5 suggerimenti nuovi; ignorati e bloccati non contano', () => {
    const few = result({ a: [sugg('a|1'), sugg('a|2'), sugg('a|3', { ignored: true })] }, [sugg('|u1')])
    expect(computeSignal(few, [cand('skill:b', { blocked: 'token' }), cand('skill:c', { ignored: true })], null)).toMatchObject({ level: 'low', items: 3, fresh: 3 })
    expect(computeSignal(few, [cand('skill:d')], null).level).toBe('worth')
    expect(computeSignal(result({ a: [sugg('a|dup', { duplicate: true })] }), [], null).level).toBe('worth')
    const many = result({ a: ['1', '2', '3'].map((n) => sugg(`a|${n}`)), b: ['4', '5'].map((n) => sugg(`b|${n}`)) })
    const s = computeSignal(many, [], null)
    expect(s.level).toBe('worth')
    expect(s.reasons).toEqual(['5 suggerimenti in 2 progetti'])
  })

  it("conta solo il nuovo rispetto all'ultima analisi, che salva solo identificativi", async () => {
    const r = result({ a: [sugg('a|1'), sugg('a|2'), sugg('a|dup', { duplicate: true })] })
    const dir = path.join(home, 'copilot')
    await writeLastAnalysis(dir, computeSignal(r, [cand('skill:c')], null).ids)
    const last = await readLastAnalysis(dir)
    expect(last!.ids).toEqual(['adopt|skill:c', 'a|1', 'a|2', 'a|dup'])
    expect(computeSignal(r, [cand('skill:c')], last)).toMatchObject({ level: 'none', fresh: 0, lastAnalysis: last!.at })
    const more = result({ a: [sugg('a|1'), sugg('a|2'), sugg('a|3'), sugg('a|dup', { duplicate: true })] })
    const s = computeSignal(more, [cand('skill:c')], last)
    expect(s).toMatchObject({ level: 'low', fresh: 1 })
    expect(s.reasons).toContain('3 suggerimenti in 1 progetto (1 nuovi)')
  })

  it('il messaggio di Analizza porta i motivi e chiede anteprime motivate', () => {
    const p = analysisPrompt({ level: 'worth', items: 1, fresh: 1, reasons: ['1 skill doppia'], computedAt: '' })
    expect(p).toMatch(/- 1 skill doppia/)
    expect(p).toMatch(/rules\.yaml/)
    expect(p).toMatch(/Prepara subito in anteprima/)
  })
})
