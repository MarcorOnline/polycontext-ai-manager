import { promises as fs } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { inventorySets } from '../src/shared/inventorySets'
import { inspect, pointsTo } from '../src/main/sync/fsops'
import { loadManifest } from '../src/main/sync/store'
import { H, apply, codexPlugin, create, dest, engine, home, inventory, json, linkPath, paths, settings, setupHook, synced } from './inventoryHome'

const agents = (name: string) => path.join(paths.codex.agentsSkills, name)
const claude = (name: string) => path.join(paths.claude.home, 'skills', name)
const wrapper = (name: string) => path.join(H.root(), 'skills', name, 'SKILL.md')
const read = (file: string) => fs.readFile(file, 'utf8')
const item = async (name: string) => (await engine.refresh()).items.find(i => i.name === name)
const mirrors = async () => (await loadManifest(H.root()))!.skills
/** Il plugin sincronizzato di prova acceso per l'utente, non solo nel progetto c. */
const everywhere = async () => {
  const dir = await synced()
  await json(path.join(paths.claude.home, 'settings.json'), { enabledPlugins: { 'team@synced': true } })
  return dir
}
const share = async (app: 'claude' | 'codex', names: string[], repo?: string) => {
  const inv = await inventory()
  return engine.planShare(inv, app, names.map(n => inv.instances.find(i => i.name === n && i.source !== 'poly-reference')!.id), repo)
}
const sets = async (repo?: string) => inventorySets(await inventory(), new Map(), await engine.refresh(), repo)

describe('Mirroring in archivio', () => {
  it('porta una skill sincronizzata di Claude agli altri agenti senza spostarla', async () => {
    const dir = await everywhere()
    const plan = await share('claude', ['doc'])
    expect(plan).toMatchObject({ kind: 'adopt', mirror: true, warnings: [] })
    expect(plan.actions.map(a => a.op)).toEqual(['adopt', 'link'])
    expect((await apply(plan)).failed).toEqual([])
    const text = await read(wrapper('doc'))
    expect(text).toContain(path.join(dir, 'skills', 'doc', 'SKILL.md').replaceAll('\\', '/'))
    expect(text).not.toContain('original instructions')
    expect(await pointsTo(agents('doc'), path.dirname(wrapper('doc')))).toBe(true)
    expect(await read(path.join(dir, 'skills', 'doc', 'SKILL.md'))).toContain('original instructions')
    expect(await inspect(claude('doc'))).toEqual({ kind: 'missing' })
    expect((await mirrors()).doc).toEqual({ targets: ['agents'], mirror: { from: 'claude', source: 'plugin:team@synced' } })

    const inv = await inventory()
    expect(inv.instances.find(i => i.path === agents('doc'))).toMatchObject({ source: 'poly-reference', mirror: true, referenceStale: false })
    expect(inv.entities.find(e => e.key === 'skill:doc')?.status).toBe('linked')
    expect(inv.projects.some(p => p.staleReferences)).toBe(false)
    const { library, columns } = await sets()
    expect(library).toHaveLength(1)
    expect(library[0]).toMatchObject({ name: 'doc', managed: { mirror: { from: 'claude', label: 'team', stale: false } } })
    expect(library[0].entries.map(e => e.app).sort()).toEqual(['claude', 'codex', 'orca-codex'])
    expect(columns.find(c => c.app === 'claude')!.packages.map(p => [p.name, p.route, p.reason])).toEqual([['other', 'mirror', undefined]])
    expect(columns.find(c => c.app === 'codex')!.packages).toHaveLength(0)
    expect((await engine.planRealign()).actions).toHaveLength(0)
    await expect(share('claude', ['doc'])).rejects.toThrow(/Poly ha già/)
  })

  it('porta una skill di un plugin di Codex a Claude e dice cosa verificare', async () => {
    const skill = await codexPlugin()
    const plan = await share('codex', ['review'])
    expect((await apply(plan)).failed).toEqual([])
    expect(await read(path.join(claude('review'), 'SKILL.md'))).toContain(skill.replaceAll('\\', '/'))
    expect((await mirrors()).review.targets).toEqual(['claude'])
    const status = await item('review')
    expect(status?.targets.map(t => t.state)).toEqual(['ok'])
    expect(status?.mirror?.note).toContain('MCP wiki ?')
    expect((await sets()).library[0].entries.map(e => e.app)).toEqual(expect.arrayContaining(['claude', 'codex']))
  })

  it('se la skill è attiva solo in un progetto vale solo lì, e sostituisce i collegamenti di Poly Bridge', async () => {
    await synced()
    expect((await apply(await engine.planReferences(H.c(), ['doc']))).failed).toEqual([])
    const before = await sets(H.c())
    expect(before.library.map(p => [p.name, p.route])).toEqual([['doc', 'project']])
    expect(before.library[0].entries.map(e => e.app)).toEqual(expect.arrayContaining(['claude', 'codex']))
    expect(before.columns.find(c => c.app === 'codex')!.packages).toHaveLength(0)
    expect((await sets()).library).toHaveLength(0)

    const plan = await share('claude', ['doc'], H.c())
    expect(plan.mirror).toBe(true)
    const result = await apply(plan)
    expect([result.failed, result.skipped]).toEqual([[], []])
    expect(await inspect(agents('doc'))).toEqual({ kind: 'missing' })
    expect(await pointsTo(dest('doc'), path.dirname(wrapper('doc')))).toBe(true)
    expect(await loadManifest(H.root())).toMatchObject({ skills: { doc: { default: 'off' } }, repos: { [H.c()]: { on: ['skill:doc'] } } })
    expect((await engine.planRealign()).actions).toHaveLength(0)
    expect((await sets(H.c())).library.map(p => p.managed?.key)).toEqual(['skill:doc'])
    // Poly Bridge resta per gli hook e per le altre skill del progetto, senza riproporre questa.
    expect((await engine.planReferences(H.c())).actions.map(a => a.itemKey)).toEqual(['skill:other'])
  })

  it('segue l’originale quando cambia contenuto o cartella', async () => {
    const dir = await everywhere()
    await apply(await share('claude', ['doc']))
    const first = await read(wrapper('doc'))
    await create(path.join(dir, 'skills'), 'doc', 'nuove istruzioni con AskUserQuestion')
    expect((await item('doc'))?.mirror?.stale).toBe(true)
    settings.sync.autoRealign = true
    await engine.verifyAndHeal('scansione')
    const second = await read(wrapper('doc'))
    expect(second).not.toBe(first)
    expect(second).toContain('question tool')
    const next = path.join(path.dirname(dir), 'uuid~g3')
    await fs.rename(dir, next)
    await fs.rename(dir + '.meta.json', next + '.meta.json')
    await engine.verifyAndHeal('watcher')
    expect(await read(wrapper('doc'))).toContain('uuid~g3')
    expect((await item('doc'))?.targets.map(t => t.state)).toEqual(['ok'])
    expect((await inventory()).instances.find(i => i.path === agents('doc'))?.referenceTo).toBeTruthy()
    await fs.rm(path.dirname(wrapper('doc')), { recursive: true })
    await engine.verifyAndHeal('watcher')
    expect(await read(wrapper('doc'))).toContain('uuid~g3')
  })

  it('si ferma se l’originale sparisce o l’altro agente ne ha uno suo, poi riparte', async () => {
    const dir = await everywhere()
    await apply(await share('claude', ['doc']))
    settings.sync.autoRealign = true
    const away = path.join(home, 'altrove')
    await fs.rename(path.join(dir, 'skills', 'doc'), away)
    await engine.verifyAndHeal('watcher')
    expect(await inspect(agents('doc'))).toEqual({ kind: 'missing' })
    expect(await item('doc')).toMatchObject({ mirror: { problem: 'Claude non ha più questa skill' }, targets: [{ state: 'suspended' }] })
    await fs.rename(away, path.join(dir, 'skills', 'doc'))
    await engine.verifyAndHeal('watcher')
    expect(await pointsTo(agents('doc'), path.dirname(wrapper('doc')))).toBe(true)

    const own = await create(path.join(paths.codex.home, 'skills'), 'doc', 'di Codex')
    await engine.verifyAndHeal('watcher')
    expect(await inspect(agents('doc'))).toEqual({ kind: 'missing' })
    expect((await item('doc'))?.mirror?.problem).toContain('Codex ha già')
    expect(await read(path.join(own, 'SKILL.md'))).toContain('di Codex')
    await fs.rm(own, { recursive: true })
    // Una cartella vera al posto del collegamento è una skill dell'agente: non si tocca e non entra in archivio.
    await create(paths.codex.agentsSkills, 'doc', 'scritta a mano')
    await engine.verifyAndHeal('watcher')
    expect(await read(path.join(agents('doc'), 'SKILL.md'))).toContain('scritta a mano')
    expect(await read(wrapper('doc'))).not.toContain('scritta a mano')
  })

  it('ferma e riavvia anche i collegamenti di un solo progetto', async () => {
    const dir = await synced()
    await apply(await share('claude', ['doc'], H.c()))
    settings.sync.autoRealign = true
    const away = path.join(home, 'altrove')
    await fs.rename(path.join(dir, 'skills', 'doc'), away)
    await engine.verifyAndHeal('watcher')
    expect(await inspect(dest('doc'))).toEqual({ kind: 'missing' })
    await fs.rename(away, path.join(dir, 'skills', 'doc'))
    await engine.verifyAndHeal('watcher')
    expect(await pointsTo(dest('doc'), path.dirname(wrapper('doc')))).toBe(true)
  })

  it('non sovrascrive niente e spiega cosa resta fuori', async () => {
    await everywhere()
    await create(path.join(paths.codex.home, 'skills'), 'doc', 'di Codex')
    const { columns } = await sets()
    expect(columns.find(c => c.app === 'claude')!.packages.find(p => p.name === 'doc')?.reason).toContain('Codex ha già')
    await expect(share('claude', ['doc'])).rejects.toThrow(/Codex ha già/)
    const plan = await share('claude', ['doc', 'other'])
    expect(plan.actions.map(a => a.itemKey)).toEqual(['skill:other', 'skill:other'])
    expect(plan.notes?.[0]).toContain('doc · Codex ha già')
    await fs.mkdir(agents('other'), { recursive: true })
    expect((await apply(plan)).applied).toBe(1)
    await expect(share('claude', ['other'])).rejects.toThrow()
    expect(await fs.readdir(agents('other'))).toEqual([])
  })

  it('si toglie dall’archivio senza lasciare copie né toccare l’originale', async () => {
    const dir = await synced()
    await apply(await share('claude', ['doc'], H.c()))
    const local = await engine.planUnmanage(['skill:doc'])
    expect(local.mirror).toBe(true)
    expect(local.actions.map(a => a.op).sort()).toEqual(['repo', 'unmanage'])
    expect((await apply(local)).failed).toEqual([])
    expect(await inspect(dest('doc'))).toEqual({ kind: 'missing' })
    expect(await loadManifest(H.root())).toMatchObject({ skills: {}, repos: {} })

    await json(path.join(paths.claude.home, 'settings.json'), { enabledPlugins: { 'team@synced': true } })
    await apply(await share('claude', ['doc']))
    expect((await apply(await engine.planUnmanage(['skill:doc']))).failed).toEqual([])
    expect(await inspect(agents('doc'))).toEqual({ kind: 'missing' })
    expect(await inspect(path.dirname(wrapper('doc')))).toEqual({ kind: 'missing' })
    expect(await read(path.join(dir, 'skills', 'doc', 'SKILL.md'))).toContain('original instructions')
    expect((await sets()).library).toHaveLength(0)
  })

  it('dice perché il plugin non si può installare anche lì e rifiuta di distribuirla a chi la possiede già', async () => {
    const dir = path.join(paths.claude.home, 'plugins', 'cache', 'acme', 'kit', '1')
    await json(path.join(dir, '.claude-plugin', 'plugin.json'), { name: 'kit' })
    await json(path.join(dir, '.codex-plugin', 'plugin.json'), { name: 'kit' })
    await create(path.join(dir, 'skills'), 'plan')
    await json(path.join(paths.claude.home, 'plugins', 'installed_plugins.json'), { plugins: { 'kit@acme': [{ scope: 'user', installPath: dir }] } })
    const plan = await share('claude', ['plan'])
    expect(plan.notes).toEqual([expect.stringContaining('kit non si può installare in Codex (il suo marketplace')])
    await apply(plan)
    await expect(engine.planTarget('skill:plan', 'claude', true)).rejects.toThrow(/originale/)
    const off = await engine.planTarget('skill:plan', 'codex', false)
    expect((await apply(off)).failed).toEqual([])
    expect((await mirrors()).plan.mirror).toBeTruthy()
    expect(await inspect(agents('plan'))).toEqual({ kind: 'missing' })
  })

  it('lascia a Poly Bridge gli hook del plugin, progetto per progetto', async () => {
    await setupHook()
    const plan = await share('claude', ['doc', 'other'], H.c())
    expect((await apply(plan)).failed).toEqual([])
    expect((await item('doc'))?.mirror?.note).toContain('hook del plugin esclusi')
    expect((await engine.planReferences(H.c())).actions.map(a => a.itemKey)).toEqual(['bridge:hooks'])
  })

  it('una skill del team nel repo passa da Poly Bridge, solo in quel progetto', async () => {
    const local = path.join(H.c(), '.claude', 'skills')
    await create(local, 'team-doc')
    await json(path.join(local, '.acme-blueprints.json'), { app: 'acme-blueprints', files: { 'team-doc/SKILL.md': 'test' } })
    const plan = await share('claude', ['team-doc'], H.c())
    expect(plan).toMatchObject({ kind: 'scope', referenceRepo: H.c(), referenceTarget: 'codex' })
    expect(plan.mirror).toBeUndefined()
    expect((await apply(plan)).failed).toEqual([])
    expect(await inspect(linkPath('agents', 'team-doc'))).toMatchObject({ kind: 'link' })
    expect((await sets(H.c())).library.map(p => p.name)).toEqual(['team-doc'])
    await expect(share('claude', ['team-doc'])).rejects.toThrow()
  })
})
