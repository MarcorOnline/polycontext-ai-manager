import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CODEX_BUNDLED_KEY, type AppId, type Instance, type Inventory, type ItemKind, type Level, type Location, type ProjectInfo, type ProjectOverride, type Settings, type SkillUsage, type SyncPlan, type TokenWeight } from '../src/shared/types'
import { appBudget } from '../src/shared/budget'
import { DEFAULT_SETTINGS } from '../src/main/core/settings'
import type { ResolvedPaths } from '../src/main/paths/resolver'
import { RepoFacts } from '../src/main/rules/facts'
import { DEFAULT_RULES, globRe, keyMatches, loadRules, parseRules } from '../src/main/rules/rules'
import { keepMatcher } from '../src/shared/keep'
import { SHADOW_RULE, suggest } from '../src/main/rules/suggest'
import { SyncEngine } from '../src/main/sync/engine'
import { emptyManifest, type Manifest } from '../src/main/sync/store'

// Regole e suggerimenti per progetto (M3): validazione, condizioni sul repo, suggerimenti su un inventario finto,
// spegnimento delle skill fuori dall'archivio su una home finta (senza archivio, come sul PC di Marco oggi).

describe('rules.yaml', () => {
  it('accetta le regole valide e normalizza liste ed estensioni', () => {
    const rules = parseRules(`
version: 1
rules:
  - name: Laravel
    when: { files: artisan, extensions: [.php], keywords: [laravel/framework], path: ["D:/server/www/*"] }
    on: [skill:laravel-*]
  - name: Mai usate
    off: [skill:*, plugin:*]
    unused: 14
    minSessions: 3
    except: [skill:kit-*]
`)
    expect(rules[0].when).toEqual({ files: ['artisan'], extensions: ['php'], keywords: ['laravel/framework'], path: ['D:/server/www/*'] })
    expect(rules[1]).toEqual({ name: 'Mai usate', off: ['skill:*', 'plugin:*'], unused: 14, minSessions: 3, except: ['skill:kit-*'] })
  })

  it('rifiuta chiavi sconosciute, elementi malformati e usi incoerenti, tutti insieme', () => {
    const bad = `
rules:
  - name: A
    when: { file: x }
    off: [laravel]
  - name: B
    on: [skill:x]
    unused: 91
  - name: C
    off: [skill:x]
    minSessions: 2
`
    expect(() => parseRules(bad)).toThrow(/chiave sconosciuta "file".*"laravel" non è un elemento.*unused: giorni da 1 a 90.*unused vale solo con off.*minSessions vale solo con unused/s)
  })

  it('senza file vale la regola predefinita; con un file non valido anche, con l’errore', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-rules-'))
    try {
      expect(await loadRules(dir)).toMatchObject({ exists: false, builtin: true, rules: DEFAULT_RULES })
      await fs.writeFile(path.join(dir, 'rules.yaml'), 'rules: [ { name: x } ]')
      const r = await loadRules(dir)
      expect(r).toMatchObject({ exists: true, builtin: true, rules: DEFAULT_RULES })
      expect(r.error).toMatch(/serve on o off/)
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('glob su percorsi ed elementi', () => {
    expect(globRe('**/shop-*').test('D:/server/www/shop-site')).toBe(true)
    expect(globRe('D:/server/www/*').test('D:/server/www/a/b')).toBe(false)
    expect(globRe('src/**/*.ts').test('src/main/rules/facts.ts')).toBe(true)
    expect(globRe('src/**/*.ts').test('src/a.ts')).toBe(true)
    expect(keyMatches('skill:demo-voce', ['skill:demo-*'])).toBe(true)
    expect(keyMatches('mcp:demo-voce', ['skill:*'])).toBe(false)
  })
})

describe('condizioni sul repo', () => {
  let repo: string
  beforeAll(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-facts-'))
    await fs.writeFile(path.join(repo, 'artisan'), '')
    await fs.mkdir(path.join(repo, 'app', 'Http', 'Controllers'), { recursive: true })
    await fs.writeFile(path.join(repo, 'app', 'Http', 'Controllers', 'Home.php'), '<?php')
    await fs.mkdir(path.join(repo, 'node_modules', 'x'), { recursive: true })
    await fs.writeFile(path.join(repo, 'node_modules', 'x', 'index.vue'), '')
    await fs.mkdir(path.join(repo, 'a', 'b', 'c', 'd'), { recursive: true })
    await fs.writeFile(path.join(repo, 'a', 'b', 'c', 'd', 'deep.go'), '')
    await fs.writeFile(path.join(repo, 'composer.json'), '{"require":{"laravel/framework":"^11"}}')
  })
  afterAll(() => fs.rm(repo, { recursive: true, force: true }))

  it('file, estensioni, parole chiave e percorso; cartelle escluse e profondità limitata', async () => {
    const f = new RepoFacts(['node_modules'])
    expect(await f.evidence(repo, { files: ['artisan'] })).toBe("c'è artisan")
    expect(await f.evidence(repo, { files: ['app/**/*.php'] })).toBe("c'è app/Http/Controllers/Home.php")
    expect(await f.evidence(repo, { extensions: ['php'], keywords: ['Laravel/Framework'] })).toBe('file .php, "Laravel/Framework" in composer.json')
    expect(await f.evidence(repo, { extensions: ['vue'] })).toBeUndefined() // solo in node_modules
    expect(await f.evidence(repo, { extensions: ['go'] })).toBeUndefined() // oltre 4 livelli
    expect(await f.evidence(repo, { path: ['**/polyctx-facts-*'], files: ['manca'] })).toBeUndefined()
    expect(await f.evidence(repo, { path: ['**/polyctx-facts-*'] })).toMatch(/^percorso/)
  })
})

// ---------------- Suggerimenti su un inventario finto ----------------

const A = 'C:\\repos\\a'
const B = 'C:\\repos\\b'
const C = 'C:\\repos\\c'
const CLAUDE: AppId[] = ['claude', 'orca-claude']
const CODEX: AppId[] = ['codex', 'orca-codex']
const W = (n: number): TokenWeight => ({ openai: n, claude: n, claudeExact: true })
const now = Date.parse('2026-12-10T12:00:00Z')
const ago = (d: number) => new Date(now - d * 86_400_000).toISOString()

function fakeInventory(): Inventory {
  const locations: Location[] = []
  const instances: Instance[] = []
  const loc = (id: string, level: Level, consumers: AppId[], project?: string) => locations.push({ id, label: id, level, path: id, consumers, readonly: false, project })
  const add = (kind: ItemKind, name: string, locationId: string, w?: number, extra: Partial<Instance> = {}) =>
    instances.push({ id: `${locationId}/${name}`, kind, name, locationId, path: `${locationId}/${name}`, realPath: `${locationId}/${name}`, linked: false, contentHash: '', enabled: true, weight: w === undefined ? undefined : W(w), ...extra })
  loc('cu', 'user', CLAUDE)
  loc('xu', 'user', ['codex'])
  loc('cplugins', 'user', CLAUDE)
  loc('cp', 'user', CLAUDE)
  loc('cpm', 'user', CLAUDE)
  loc('pa', 'project', ['claude'], A)
  loc('pax', 'project', ['codex'], A)
  add('skill', 'unused-a', 'cu', 100)
  add('skill', 'used-b', 'cu', 50)
  add('skill', 'both-c', 'cu', 30)
  add('skill', 'both-c', 'xu', 30)
  add('skill', 'codex-only', 'xu', 40)
  add('skill', 'arch-on', 'cu', 15)
  add('skill', 'arch-on', 'xu', 15)
  add('skill', 'p1', 'cp', 20, { source: 'plugin:pl@m' })
  add('skill', 'p2', 'cp', 20, { source: 'plugin:pl@m' })
  add('skill', 'pm-skill', 'cpm', 10, { source: 'plugin:pm@m' })
  add('mcp', 'pm-server', 'cpm', undefined, { source: 'plugin:pm@m' })
  add('plugin', 'pl@m', 'cplugins')
  add('plugin', 'pm@m', 'cplugins')
  add('skill', 'own-s', 'pa', 10)
  add('skill', 'arch-off', 'pa', 25)
  add('skill', 'arch-off', 'pax', 25)
  const project = (p: string, overrides: ProjectInfo['overrides'] = []): ProjectInfo => ({ path: p, name: path.basename(p), root: 'C:\\repos', isGit: true, markers: [], locationIds: [], overrides })
  return {
    scannedAt: ago(0),
    durationMs: 1,
    platform: 'win32',
    locations,
    instances,
    entities: [],
    projects: [project(A), project(B, [{ apps: CLAUDE, kind: 'skill', name: 'unused-a', value: 'off', file: 'x' }]), project(C, [{ apps: CLAUDE, kind: 'plugin', name: 'pl@m', value: 'on', file: 'x' }])],
    issues: [],
    drift: []
  }
}

function fakeUsage(): SkillUsage {
  const sessions: SkillUsage['sessions'] = []
  const ses = (family: 'claude' | 'codex', cwd: string, n: number) => {
    for (let i = 0; i < n; i++) sessions.push({ family, cwd, t: ago(1) })
  }
  ses('claude', A, 6)
  ses('codex', path.join(A, 'sub'), 5)
  ses('claude', B, 6)
  ses('claude', C, 2)
  return {
    days: 30,
    computedAt: ago(0),
    durationMs: 1,
    files: sessions.length,
    sessions,
    uses: [
      { skill: 'used-b', family: 'claude', cwd: A, t: ago(2) },
      { skill: 'both-c', family: 'codex', cwd: B, t: ago(2) },
      // Fuori dalla finestra di 14 giorni della seconda prova.
      { skill: 'unused-a', family: 'claude', cwd: A, t: ago(20) }
    ]
  }
}

function fakeManifest(): Manifest {
  const m = emptyManifest()
  m.skills['arch-on'] = { targets: ['claude', 'agents'] }
  m.skills['arch-off'] = { targets: ['claude', 'agents'], default: 'off' }
  m.mcp.brevo = { targets: ['mcp-claude', 'mcp-codex'] }
  m.repos[A] = { on: ['skill:arch-off'] }
  return m
}

const facts = new RepoFacts([])
const byKey = <T extends { key: string }>(list: T[] | undefined): Record<string, T> => Object.fromEntries((list ?? []).map((s) => [s.key, s]))

describe('suggerimenti', () => {
  it('dall’uso: una leva per tipo, plugin solo se nessuna skill è usata, mai senza abbastanza sessioni', async () => {
    const inv = fakeInventory()
    const res = await suggest({ inv, usage: fakeUsage(), manifest: fakeManifest(), rules: { file: '', exists: false, rules: [{ ...DEFAULT_RULES[0], unused: 14 }], builtin: true }, evidence: (r, w) => facts.evidence(r, w), now })
    const a = byKey(res.byRepo[A])
    expect(Object.keys(a).sort()).toEqual(['plugin:pl@m', 'skill:arch-off', 'skill:arch-on', 'skill:both-c', 'skill:unused-a'])
    expect(a['skill:unused-a']).toMatchObject({ action: 'off', changes: [{ key: 'skill:unused-a', repo: A, value: 'off' }], effects: [{ app: 'claude', ok: true }], unusedEverywhere: true })
    expect(a['skill:unused-a'].reason).toBe('mai usata in 6 sessioni negli ultimi 14 giorni (Claude 6)')
    expect(a['skill:both-c'].effects.map((e) => [e.app, e.ok])).toEqual([['claude', true], ['codex', false]])
    expect(a['skill:both-c'].unusedEverywhere).toBe(false)
    expect(a['skill:both-c'].reason).toBe('mai usata in 11 sessioni negli ultimi 14 giorni (Claude 6, Codex 5)')
    // Archivio: accesa di default → eccezione off (Codex resta accesa); spenta di default e collegata qui → si toglie l'eccezione.
    expect(a['skill:arch-on'].changes).toEqual([{ key: 'skill:arch-on', repo: A, value: 'off' }])
    expect(a['skill:arch-on'].effects.find((e) => e.app === 'codex')?.ok).toBe(false)
    expect(a['skill:arch-off'].changes).toEqual([{ key: 'skill:arch-off', repo: A, value: 'inherit' }])
    expect(a['skill:arch-off'].effects.every((e) => e.ok)).toBe(true)
    // Plugin senza MCP spento intero; quello con un server MCP (uso non misurato) no; skill propria del repo mai.
    expect(a['plugin:pl@m'].reason).toMatch(/nessuna delle sue 2 skill.*p1, p2/)
    expect(res.stuck[A].names).toEqual(['codex-only'])
    // b: unused-a è già spenta qui, both-c si usa (da Codex), used-b no. c: troppo poche sessioni.
    expect(Object.keys(byKey(res.byRepo[B])).sort()).toEqual(['plugin:pl@m', 'skill:arch-on', 'skill:used-b'])
    expect(res.byRepo[C]).toBeUndefined()

    // Il conto dei token simula le eccezioni: anche la skill collegata nel repo (livello progetto) e il plugin.
    const extra = res.byRepo[A].flatMap((s) => s.simulate)
    const claude = (x = extra) => appBudget(inv, new Map(), 'claude', A, x).total.claude
    expect(claude([]) - claude()).toBe(100 + 30 + 15 + 25 + 40)
    const codex = (x = extra) => appBudget(inv, new Map(), 'codex', A, x).total.openai
    expect(codex([]) - codex()).toBe(25) // solo arch-off: le altre per Codex restano
  })

  it('con l’uso degli MCP misurato: plugin con server MCP mai chiamati, server dell’archivio con off: mcp:…', async () => {
    const rules = { file: '', exists: true, rules: [{ name: 'Mai usati', off: ['skill:*', 'mcp:*'], unused: 14, minSessions: 5 }], builtin: false }
    const run = (mcp: SkillUsage['mcp']) => suggest({ inv: fakeInventory(), usage: { ...fakeUsage(), mcp }, manifest: fakeManifest(), rules, evidence: (r, w) => facts.evidence(r, w), now })
    const none = await run([])
    const a = byKey(none.byRepo[A])
    expect(a['plugin:pm@m'].reason).toMatch(/^la sua skill pm-skill e il server MCP pm-server: nessun uso in 6 sessioni/)
    expect(a['plugin:pm@m'].unusedEverywhere).toBe(true)
    expect(a['mcp:brevo']).toMatchObject({ action: 'off', changes: [{ key: 'mcp:brevo', repo: A, value: 'off' }], unusedEverywhere: true })
    expect(a['mcp:brevo'].effects.map((e) => e.app)).toEqual(['claude', 'codex'])
    // Per l'utente: mai chiamato in nessuna cartella → spento di default nell'archivio.
    expect(byKey(none.user)['mcp:brevo']).toMatchObject({ changes: [{ key: 'mcp:brevo', value: 'off' }] })
    expect(byKey(none.user)['plugin:pm@m']).toBeDefined()

    // Chiamati in a (il server del plugin col nome che gli dà Claude): niente proposta lì, in b sì ma non "ovunque".
    const used = await run([
      { server: 'plugin_pm_pm-server', family: 'claude', cwd: A, t: ago(2) },
      { server: 'brevo', family: 'codex', cwd: path.join(A, 'sub'), t: ago(2) }
    ])
    const a2 = byKey(used.byRepo[A])
    expect(a2['plugin:pm@m']).toBeUndefined()
    expect(a2['mcp:brevo']).toBeUndefined()
    expect(byKey(used.byRepo[B])['mcp:brevo'].unusedEverywhere).toBe(false)
    expect(byKey(used.user)['mcp:brevo']).toBeUndefined()
    expect(byKey(used.user)['plugin:pm@m']).toBeUndefined()
  })

  it('una finestra più ampia vede gli usi più vecchi; ignora segna il suggerimento senza toglierlo', async () => {
    const id = `${A}|skill:both-c|off`
    const res = await suggest({ inv: fakeInventory(), usage: fakeUsage(), manifest: fakeManifest(), rules: { file: '', exists: false, rules: DEFAULT_RULES, builtin: true }, evidence: (r, w) => facts.evidence(r, w), ignored: new Set([id]), now })
    const a = byKey(res.byRepo[A])
    expect(a['skill:unused-a']).toBeUndefined() // usata 20 giorni fa
    expect(a['skill:both-c']).toMatchObject({ id, ignored: true })
  })

  it('regole su percorso: archivio, plugin e skill; la scelta già fatta nel repo vince; vince la prima regola', async () => {
    const rules = parseRules(`
rules:
  - name: Solo in a
    unless: { path: ["**/a"] }
    off: [skill:used-b, plugin:pl@m]
  - name: Repo a
    when: { path: ["**/a"] }
    off: [mcp:brevo, skill:arch-on]
    on: [skill:arch-off]
  - name: Mai usate
    off: [skill:*]
    unused: 30
`)
    const res = await suggest({ inv: fakeInventory(), usage: fakeUsage(), manifest: fakeManifest(), rules: { file: '', exists: true, rules, builtin: false }, evidence: (r, w) => facts.evidence(r, w), now })
    const a = byKey(res.byRepo[A])
    expect(a['mcp:brevo']).toMatchObject({ action: 'off', rule: 'Repo a', reason: 'percorso **/a', changes: [{ key: 'mcp:brevo', repo: A, value: 'off' }] })
    expect(a['mcp:brevo'].effects.every((e) => e.ok)).toBe(true)
    expect(a['skill:arch-on'].rule).toBe('Repo a')
    // La regola statica non scavalca l'eccezione "on" già scritta per a; la regola sull'uso sì, perché qui non si usa.
    expect(a['skill:arch-off']).toMatchObject({ rule: 'Mai usate', changes: [{ key: 'skill:arch-off', repo: A, value: 'inherit' }] })
    const b = byKey(res.byRepo[B])
    expect(b['skill:used-b']).toMatchObject({ rule: 'Solo in a', reason: 'il repo non corrisponde alle eccezioni della regola' })
    expect(b['plugin:pl@m']).toMatchObject({ rule: 'Solo in a', changes: [{ key: 'plugin:pl@m', repo: B, value: 'off' }] })
    // c ha già un'eccezione per il plugin: la regola non la scavalca.
    expect(byKey(res.byRepo[C])['plugin:pl@m']).toBeUndefined()
    expect(byKey(res.byRepo[C])['skill:used-b']).toBeDefined()
  })

  it('per l’utente: solo ciò che non si usa in nessuna cartella, con la leva giusta per app', async () => {
    const inv = fakeInventory()
    const res = await suggest({ inv, usage: fakeUsage(), manifest: fakeManifest(), rules: { file: '', exists: false, rules: [{ ...DEFAULT_RULES[0], unused: 14 }], builtin: true }, evidence: (r, w) => facts.evidence(r, w), now })
    const u = byKey(res.user)
    // used-b e both-c si usano; pm@m ha un server MCP; le skill dei repo non contano.
    expect(Object.keys(u).sort()).toEqual(['plugin:pl@m', 'skill:arch-on', 'skill:codex-only', 'skill:unused-a'])
    expect(u['skill:unused-a']).toMatchObject({ id: 'user|skill:unused-a|off', repo: '', changes: [{ key: 'skill:unused-a', value: 'off', app: 'claude' }], unusedEverywhere: true })
    expect(u['skill:unused-a'].reason).toBe('mai usata in nessuna cartella: 14 sessioni negli ultimi 14 giorni (Claude 14)')
    expect(u['skill:codex-only'].changes).toEqual([{ key: 'skill:codex-only', value: 'off', app: 'codex' }])
    // Skill dell'archivio: spenta di default (manifest), per entrambe le app.
    expect(u['skill:arch-on'].changes).toEqual([{ key: 'skill:arch-on', value: 'off' }])
    expect(u['plugin:pl@m'].changes).toEqual([{ key: 'plugin:pl@m', value: 'off', app: 'claude' }])
    const extra = res.user.flatMap((s) => s.simulate)
    const claude = (x = extra) => appBudget(inv, new Map(), 'claude', undefined, x).total.claude
    expect(claude([]) - claude()).toBe(100 + 15 + 20 + 20)
    const codex = (x = extra) => appBudget(inv, new Map(), 'codex', undefined, x).total.openai
    expect(codex([]) - codex()).toBe(40 + 15)
    // Con la finestra predefinita unused-a risulta usata (20 giorni fa); una regola con condizioni sul repo non vale per l'utente.
    const wide = await suggest({ inv, usage: fakeUsage(), manifest: fakeManifest(), rules: { file: '', exists: false, rules: DEFAULT_RULES, builtin: true }, evidence: (r, w) => facts.evidence(r, w), now })
    expect(byKey(wide.user)['skill:unused-a']).toBeUndefined()
    const scoped = await suggest({ inv, usage: fakeUsage(), manifest: fakeManifest(), rules: { file: '', exists: true, rules: [{ ...DEFAULT_RULES[0], when: { path: ['**/a'] } }], builtin: false }, evidence: (r, w) => facts.evidence(r, w), now })
    expect(scoped.user).toEqual([])
  })

  it('per l’utente: le skill incluse con Codex mai usate diventano una proposta sola ([skills.bundled]), se no una per una', async () => {
    const inv = fakeInventory()
    for (const name of ['sys-a', 'sys-b']) inv.instances.push({ id: `xu/${name}`, kind: 'skill', name, locationId: 'xu', path: `xu/.system/${name}`, realPath: `xu/.system/${name}`, linked: false, contentHash: '', enabled: true, weight: W(12), source: 'system' })
    // Una skill di Claude con lo stesso nome di una inclusa con Codex (caso reale: skill-creator).
    inv.instances.push({ id: 'cu/sys-b', kind: 'skill', name: 'sys-b', locationId: 'cu', path: 'cu/sys-b', realPath: 'cu/sys-b', linked: false, contentHash: '', enabled: true, weight: W(12) })
    const run = (usage: SkillUsage) => suggest({ inv, usage, manifest: fakeManifest(), rules: { file: '', exists: false, rules: [{ ...DEFAULT_RULES[0], unused: 14 }], builtin: true }, evidence: (r, w) => facts.evidence(r, w), now })
    const bundled = inv.instances.filter(i => i.source === 'system')
    for (const i of bundled) i.native = true
    const filtered = byKey((await run(fakeUsage())).user)
    expect(filtered[CODEX_BUNDLED_KEY]).toBeUndefined()
    expect(filtered['skill:sys-a']).toBeUndefined()
    for (const i of bundled) i.native = false
    const u = byKey((await run(fakeUsage())).user)
    expect(u[CODEX_BUNDLED_KEY]).toMatchObject({
      id: `user|${CODEX_BUNDLED_KEY}|off`,
      kind: 'skill',
      name: 'skill incluse con Codex (2)',
      changes: [{ key: CODEX_BUNDLED_KEY, value: 'off' }],
      reason: 'sys-a, sys-b: nessuna usata in nessuna cartella, 5 sessioni negli ultimi 14 giorni (Codex 5)'
    })
    expect(u[CODEX_BUNDLED_KEY].effects.map((e) => e.app)).toEqual(['codex'])
    expect(u['skill:sys-a']).toBeUndefined()
    expect(u['skill:sys-b'].changes).toEqual([{ key: 'skill:sys-b', value: 'off', app: 'claude' }])
    const codex = (x: ProjectOverride[]) => appBudget(inv, new Map(), 'codex', undefined, x).total.openai
    expect(codex([]) - codex(u[CODEX_BUNDLED_KEY].simulate)).toBe(24)
    // Una si usa: niente proposta per tutte, l'altra si spegne per nome.
    const usage = fakeUsage()
    usage.uses.push({ skill: 'sys-a', family: 'codex', cwd: A, t: ago(1) })
    const v = byKey((await run(usage)).user)
    expect(v[CODEX_BUNDLED_KEY]).toBeUndefined()
    expect(v['skill:sys-a']).toBeUndefined()
    expect(v['skill:sys-b'].changes).toEqual([
      { key: 'skill:sys-b', value: 'off', app: 'claude' },
      { key: 'skill:sys-b', value: 'off', app: 'codex' }
    ])
  })

  it('skill del repo con lo stesso nome di una del plugin acceso qui: avviso in cima, spegne il plugin nel file personale', async () => {
    const inv = fakeInventory()
    inv.instances.push({ id: 'pa/p1', kind: 'skill', name: 'p1', locationId: 'pa', path: 'pa/p1', realPath: 'pa/p1', linked: false, contentHash: '', enabled: true })
    const usage = fakeUsage()
    const run = () => suggest({ inv, usage, manifest: fakeManifest(), rules: { file: '', exists: false, rules: [{ ...DEFAULT_RULES[0], unused: 14 }], builtin: true }, evidence: (r, w) => facts.evidence(r, w), now })
    const res = await run()
    const s = byKey(res.byRepo[A])['plugin:pl@m']
    // Vince sulla regola sull'uso, che in a proponeva già di spegnere il plugin.
    expect(s).toMatchObject({ rule: SHADOW_RULE, action: 'off', duplicate: true, changes: [{ key: 'plugin:pl@m', repo: A, value: 'off', personal: true }] })
    expect(s.reason).toContain('La presenza di entrambi i nomi nella stessa sessione è da verificare. Spento qui, mancano anche la skill p2')
    usage.observations = [
      { family: 'claude', cwd: A + '/sub', t: ago(1), names: ['p1', 'pl:p1'] },
      { family: 'codex', cwd: A, t: ago(1), names: ['p1', 'pl:p1'] },
      { family: 'claude', cwd: A, t: ago(1), names: ['p1', 'other:p1'] }
    ]
    expect(byKey((await run()).byRepo[A])['plugin:pl@m'].reason).toContain('per 0 skill su 1')
    usage.observations[2].partial = true
    expect(byKey((await run()).byRepo[A])['plugin:pl@m'].reason).toContain('è parziale')
    usage.observations[2].partial = false
    usage.observations[2].names.push('pl:p1')
    expect(byKey((await run()).byRepo[A])['plugin:pl@m'].reason).toContain('per 1 skill su 1')
    expect(s.effects.map((e) => e.app)).toEqual(['claude'])
    // b non ha skill sue: resta il suggerimento della regola sull'uso, senza avviso.
    expect(byKey(res.byRepo[B])['plugin:pl@m'].duplicate).toBeUndefined()
    // Con il plugin già spento nel repo le sue skill non si caricano: niente doppioni.
    inv.projects[0].overrides = [{ apps: CLAUDE, kind: 'plugin', name: 'pl@m', value: 'off', file: 'x' }]
    expect(byKey((await run()).byRepo[A])['plugin:pl@m']).toBeUndefined()
  })

  it('gli elementi protetti non si propongono mai da spegnere: né qui, né per l’utente, né con il loro plugin', async () => {
    const rules = [{ name: 'Fissa', when: { path: ['**/a'] }, off: ['mcp:brevo'], on: ['skill:arch-off'] }, { ...DEFAULT_RULES[0], unused: 14 }]
    const run = (keep?: string[]) => suggest({ inv: fakeInventory(), usage: fakeUsage(), manifest: fakeManifest(), rules: { file: '', exists: true, rules, builtin: false }, evidence: (r, w) => facts.evidence(r, w), now, ...(keep && { keep: keepMatcher(keep) }) })
    const before = byKey((await run()).byRepo[A])
    for (const k of ['skill:unused-a', 'plugin:pl@m', 'mcp:brevo']) expect(before[k]).toBeDefined()
    const res = await run(['unused-a', 'skill:p1', 'mcp:*', 'skill:codex-only'])
    const a = byKey(res.byRepo[A])
    for (const k of ['skill:unused-a', 'plugin:pl@m', 'mcp:brevo']) expect(a[k]).toBeUndefined()
    expect(byKey(res.user)['skill:unused-a']).toBeUndefined()
    expect(byKey(res.user)['plugin:pl@m']).toBeUndefined()
    expect(byKey(res.user)['skill:codex-only']).toBeUndefined()
    expect(res.stuck[A]?.names ?? []).not.toContain('codex-only')
    expect(a['skill:both-c']).toBeDefined()
  })

  it('protetti di base, righe dell’utente e ! (vince l’ultima)', () => {
    expect(keepMatcher()('skill:skill-evaluator')).toBe(true)
    expect(keepMatcher()('skill:altro')).toBe(false)
    expect(keepMatcher(['!skill:skill-evaluator'])('skill:skill-evaluator')).toBe(false)
    const k = keepMatcher(['cc-*', '!skill:cc-storie', 'plugin:a.b@m'])
    expect([k('skill:CC-ganci'), k('skill:cc-storie'), k('mcp:cc-x'), k('plugin:a.b@m'), k('plugin:axb@m')]).toEqual([true, false, false, true, false])
  })

  it('senza uso delle skill la regola sull’uso non propone nulla', async () => {
    const res = await suggest({ inv: fakeInventory(), manifest: null, rules: { file: '', exists: false, rules: DEFAULT_RULES, builtin: true }, evidence: (r, w) => facts.evidence(r, w), now })
    expect(res.byRepo).toEqual({})
    expect(res.user).toEqual([])
  })
})

// ---------------- Spegnimento di skill fuori dall'archivio, su home finta senza archivio ----------------

describe('skill fuori dall’archivio in un repo', () => {
  let home: string
  let engine: SyncEngine
  const r1 = () => path.join(home, 'repos', 'r1')
  const r2 = () => path.join(home, 'repos', 'r2')
  const readJson = async (p: string) => JSON.parse(await fs.readFile(p, 'utf8'))
  const ids = (p: SyncPlan) => p.actions.map((a) => a.id)

  beforeAll(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-outside-'))
    const settings: Settings = { ...DEFAULT_SETTINGS, ssotPath: path.join(home, 'polycontext'), sync: { watch: false, autoRealign: false, notify: false } }
    const paths: ResolvedPaths = {
      platform: process.platform,
      home,
      claude: { home: path.join(home, '.claude'), stateJson: path.join(home, '.claude.json'), desktopConfigs: [], desktopDataDirs: [] },
      codex: { home: path.join(home, '.codex'), agentsSkills: path.join(home, '.agents', 'skills') },
      orca: { claudeHomes: [], codexHomes: [] },
      machine: { claudeManaged: [], codex: [] }
    }
    await fs.mkdir(path.join(home, '.agents', 'skills', 'both-c'), { recursive: true })
    for (const r of [r1(), r2()]) {
      await fs.mkdir(path.join(r, '.git', 'info'), { recursive: true })
      await fs.writeFile(path.join(r, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    }
    // r2: la skill è già dichiarata nel file condiviso del team.
    await fs.mkdir(path.join(r2(), '.claude'), { recursive: true })
    await fs.writeFile(path.join(r2(), '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(ls)'] }, skillOverrides: { 'both-c': 'on' } }, null, 2))
    engine = new SyncEngine({ userData: path.join(home, 'userData'), getSettings: () => settings, getPaths: async () => paths })
    await engine.init()
  })

  afterAll(async () => {
    engine?.dispose()
    await fs.rm(home, { recursive: true, force: true })
  })

  it('scrive skillOverrides nel file personale escluso da git, o dove la chiave c’è già (con l’avviso per il team)', async () => {
    const plan = await engine.planScope([
      { key: 'skill:both-c', repo: r1(), value: 'off' },
      { key: 'skill:both-c', repo: r2(), value: 'off' }
    ])
    expect(plan.actions.some((a) => a.op === 'scope')).toBe(false) // l'archivio non c'entra
    expect(plan.warnings.join('\n')).toMatch(/per Codex resta accesa/)
    const team = plan.actions.find((a) => a.detail.includes('r2'))!
    expect(team.detail).toMatch(/settings\.json.*tutto il team/)
    const res = await engine.apply(plan.id, ids(plan))
    expect(res.failed).toEqual([])
    expect(await readJson(path.join(r1(), '.claude', 'settings.local.json'))).toEqual({ skillOverrides: { 'both-c': 'off' } })
    expect(await fs.readFile(path.join(r1(), '.git', 'info', 'exclude'), 'utf8')).toContain('/.claude/settings.local.json')
    const shared = await readJson(path.join(r2(), '.claude', 'settings.json'))
    expect(shared.skillOverrides['both-c']).toBe('off')
    expect(shared.permissions.allow).toEqual(['Bash(ls)'])

    const st = await engine.repoScope(r1())
    expect(st.items.find((i) => i.key === 'skill:both-c')).toMatchObject({ outside: true, override: 'off', active: false, apps: [{ app: 'claude', state: 'ok', detail: 'spenta in settings.local.json' }] })
  })

  it('come il default toglie la chiave', async () => {
    const plan = await engine.planScope([{ key: 'skill:both-c', repo: r1(), value: 'inherit' }])
    const res = await engine.apply(plan.id, ids(plan))
    expect(res.failed).toEqual([])
    expect(await readJson(path.join(r1(), '.claude', 'settings.local.json'))).toEqual({ skillOverrides: {} })
    expect((await engine.repoScope(r1())).items.some((i) => i.key === 'skill:both-c')).toBe(false)
  })
})
