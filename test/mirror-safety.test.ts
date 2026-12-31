// Mirroring nei casi scomodi: ciò che è dell'utente non si tocca senza anteprima, un ripristino rimette tutto com'era,
// una cartella che non c'è più non si ricrea.
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SyncPlan } from '../src/shared/types'
import { inspect, linkDir, pointsTo } from '../src/main/sync/fsops'
import { gitLayout } from '../src/main/sync/repo'
import { loadManifest } from '../src/main/sync/store'
import { H, apply, codexPlugin, create, dest, engine, home, inventory, json, paths, settings, synced } from './inventoryHome'

const agents = (name: string) => path.join(paths.codex.agentsSkills, name)
const library = (name: string) => path.join(H.root(), 'skills', name)
const read = (dir: string) => fs.readFile(path.join(dir, 'SKILL.md'), 'utf8')
const item = async (name: string) => (await engine.refresh()).items.find((i) => i.name === name)
const manifest = async () => (await loadManifest(H.root()))!
const everywhere = async () => {
  const dir = await synced()
  await json(path.join(paths.claude.home, 'settings.json'), { enabledPlugins: { 'team@synced': true } })
  return dir
}
const share = async (app: 'claude' | 'codex', names: string[], repo?: string) => {
  const inv = await inventory()
  return engine.planShare(inv, app, names.map((n) => inv.instances.find((i) => i.name === n && i.source !== 'poly-reference')!.id), repo)
}
const done = async (plan: SyncPlan) => {
  const r = await apply(plan)
  expect([r.failed, r.skipped]).toEqual([[], []])
  return r
}
const restore = async (backupId?: string) => done(await engine.planRestore(backupId!))

describe('Mirroring: ciò che è dell’utente', () => {
  it('togliere dall’archivio passa dall’anteprima se cambia le impostazioni di un progetto', async () => {
    await codexPlugin()
    await done(await share('codex', ['review']))
    const shared = path.join(H.c(), '.claude', 'settings.json')
    await json(shared, { skillOverrides: { review: 'off' } })
    await done(await engine.planScope([{ key: 'skill:review', repo: H.c(), value: 'off' }]))
    const plan = await engine.planUnmanage(['skill:review'])
    expect(plan.actions.map((a) => a.path)).toContain(shared)
    expect(plan.mirror).toBeUndefined()
  })

  it('una skill dell’utente con lo stesso nome non è un doppione da spostare', async () => {
    await everywhere()
    await done(await share('claude', ['doc']))
    const own = await create(path.join(paths.codex.home, 'skills'), 'doc', 'di Codex')
    expect((await item('doc'))?.duplicates).toEqual([])
    const plan = await engine.planRealign()
    expect(plan.actions.map((a) => a.op)).toEqual(['unlink'])
    await done(plan)
    expect(await read(own)).toContain('di Codex')
  })

  it('una skill scritta attraverso il collegamento resta, finché non si sceglie', async () => {
    const dir = await everywhere()
    await done(await share('claude', ['doc']))
    await create(paths.codex.agentsSkills, 'doc', 'scritta da un installatore')
    await fs.writeFile(path.join(agents('doc'), 'aiuto.md'), 'altro file')
    settings.sync.autoRealign = true
    for (let i = 0; i < 2; i++) await engine.verifyAndHeal('watcher')
    expect(await read(agents('doc'))).toContain('scritta da un installatore')
    expect(await item('doc')).toMatchObject({ mirror: { problem: expect.stringContaining('riferimento') }, targets: [{ state: 'conflict' }] })

    // Tornare al mirroring: la versione scritta va nel backup, con i suoi file.
    const back = await engine.planRealign()
    expect(back.actions.map((a) => [a.op, a.auto, a.backup])).toEqual([['mirror', false, true]])
    const { backupId } = await done(back)
    expect(await read(agents('doc'))).toContain('uuid~g2')
    expect(await fs.readdir(library('doc'))).toEqual(['SKILL.md'])
    expect((await engine.getBackups()).find((b) => b.id === backupId)?.entries.map((e) => e.originalPath)).toEqual([library('doc')])

    // Oppure tenerla: esce dall'archivio come una skill qualsiasi e diventa dell'agente.
    await create(paths.codex.agentsSkills, 'doc', 'scritta di nuovo')
    await engine.refresh()
    const keep = await engine.planUnmanage(['skill:doc'])
    expect(keep.mirror).toBeUndefined()
    await done(keep)
    expect(await inspect(agents('doc'))).toEqual({ kind: 'dir' })
    expect(await read(agents('doc'))).toContain('scritta di nuovo')
    expect(await read(path.join(dir, 'skills', 'doc'))).toContain('original instructions')
  })

  it('una cartella sola per i due agenti: il riferimento finirebbe accanto all’originale', async () => {
    await synced()
    await fs.mkdir(path.join(H.c(), 'skills'))
    for (const app of ['.claude', '.agents']) await linkDir(path.join(H.c(), 'skills'), path.join(H.c(), app, 'skills'))
    await expect(share('claude', ['doc'], H.c())).rejects.toThrow(/stessa cartella/)
    expect(await fs.readdir(path.join(H.c(), 'skills'))).toEqual([])

    await json(path.join(paths.claude.home, 'settings.json'), { enabledPlugins: { 'team@synced': true } })
    await fs.mkdir(path.join(paths.claude.home, 'skills'), { recursive: true })
    await linkDir(path.join(paths.claude.home, 'skills'), paths.codex.agentsSkills)
    await expect(share('claude', ['doc'])).rejects.toThrow(/stessa cartella/)
  })

  it('si toglie anche quando due destinazioni sono la stessa cartella', async () => {
    await everywhere()
    await done(await share('claude', ['doc']))
    await linkDir(paths.codex.agentsSkills, path.join(paths.codex.home, 'skills'))
    await done(await engine.planUnmanage(['skill:doc']))
    expect(await inspect(agents('doc'))).toEqual({ kind: 'missing' })
    expect((await manifest()).skills).toEqual({})
  })
})

describe('Mirroring: ripristini', () => {
  it('rimettere una destinazione tolta la riporta in gestione, e non tocca le altre skill', async () => {
    await everywhere()
    await done(await share('claude', ['doc', 'other']))
    const doc = await done(await engine.planTarget('skill:doc', 'codex', false))
    const other = await done(await engine.planTarget('skill:other', 'codex', false))
    await restore(other.backupId)
    expect((await manifest()).skills).toMatchObject({ doc: { targets: [], mirror: { from: 'claude' } }, other: { targets: ['agents'], mirror: { from: 'claude' } } })
    await restore(doc.backupId)
    expect((await item('doc'))?.targets.map((t) => t.state)).toEqual(['ok'])
    expect((await engine.planRealign()).actions).toEqual([])
  })

  it('rimettere una skill tolta dall’archivio riporta riferimento, collegamento e mirroring', async () => {
    await everywhere()
    await done(await share('claude', ['doc']))
    const { backupId } = await done(await engine.planUnmanage(['skill:doc']))
    expect((await manifest()).skills).toEqual({})
    await restore(backupId)
    expect((await manifest()).skills.doc).toEqual({ targets: ['agents'], mirror: { from: 'claude', source: 'plugin:team@synced' } })
    expect(await pointsTo(agents('doc'), library('doc'))).toBe(true)
    expect((await engine.planRealign()).actions).toEqual([])
  })

  it('lo stesso per una skill di un solo progetto, che resta esclusa da git', async () => {
    await synced()
    await done(await share('claude', ['doc'], H.c()))
    const exclude = path.join(H.c(), '.git', 'info', 'exclude')
    const before = await fs.readFile(exclude, 'utf8')
    const { backupId } = await done(await engine.planUnmanage(['skill:doc']))
    expect(await fs.readFile(exclude, 'utf8')).not.toContain('doc')
    await restore(backupId)
    expect(await pointsTo(dest('doc'), library('doc'))).toBe(true)
    expect(await fs.readFile(exclude, 'utf8')).toBe(before)
    expect(await manifest()).toMatchObject({ skills: { doc: { default: 'off', mirror: { from: 'claude' } } }, repos: { [H.c()]: { on: ['skill:doc'] } } })
    expect((await engine.planRealign()).actions).toEqual([])
  })

  it('un riferimento rimasto in archivio senza gestione si può riportare in mirroring', async () => {
    await everywhere()
    await done(await share('claude', ['doc']))
    // Come lo lasciava la 0.31.0: cartella e collegamento ci sono, nel manifest no.
    await fs.writeFile(path.join(H.root(), 'polycontext.yaml'), 'version: 1\n')
    const plan = await share('claude', ['doc'])
    expect(plan.actions.map((a) => a.op)).toEqual(['adopt'])
    await done(plan)
    expect((await item('doc'))?.targets.map((t) => t.state)).toEqual(['ok'])
  })
})

describe('Mirroring: ripristini in un solo progetto', () => {
  const only = async () => {
    await synced()
    await done(await share('claude', ['doc'], H.c()))
  }

  it('la destinazione tolta torna in gestione con la sua eccezione, e poi si può togliere tutto', async () => {
    await only()
    const { backupId } = await done(await engine.planTarget('skill:doc', 'codex', false))
    expect(await inspect(dest('doc'))).toEqual({ kind: 'missing' })
    await restore(backupId)
    expect(await pointsTo(dest('doc'), library('doc'))).toBe(true)
    expect(await manifest()).toMatchObject({ skills: { doc: { targets: ['agents'], default: 'off' } }, repos: { [H.c()]: { on: ['skill:doc'] } } })
    expect((await engine.planRealign()).actions).toEqual([])
    await done(await engine.planUnmanage(['skill:doc']))
    expect(await inspect(dest('doc'))).toEqual({ kind: 'missing' })
  })

  it.each(['off', 'inherit'] as const)('l’eccezione del progetto portata a %s torna con il collegamento', async (value) => {
    await only()
    const { backupId } = await done(await engine.planScope([{ key: 'skill:doc', repo: H.c(), value }]))
    expect(await inspect(dest('doc'))).toEqual({ kind: 'missing' })
    await restore(backupId)
    expect(await manifest()).toMatchObject({ repos: { [H.c()]: { on: ['skill:doc'] } } })
    expect((await manifest()).repos[H.c()].off ?? []).toEqual([])
    expect((await engine.planRealign()).actions).toEqual([])
  })

  it('l’anteprima dice tutto quello che torna', async () => {
    await only()
    const one = await done(await engine.planUnmanage(['skill:doc']))
    const back = (await engine.planRestore(one.backupId!)).actions.map((a) => a.detail).join('\n')
    expect(back).toContain('mirroring')
    expect(back).toContain('~/repos/c')
    await json(path.join(paths.claude.home, 'settings.json'), { enabledPlugins: { 'team@synced': true } })
    await done(await share('claude', ['other']))
    const all = await done(await engine.planUnmanage(['skill:other']))
    expect((await engine.planRestore(all.backupId!)).actions.map((a) => a.detail).join('\n')).toContain('~/.agents/skills/other')
  })

  it('un progetto che non c’è più non si ricrea', async () => {
    await only()
    const { backupId } = await done(await engine.planUnmanage(['skill:doc']))
    const early = await engine.planRestore(backupId!)
    await fs.rm(H.c(), { recursive: true })
    // Sparito anche solo dopo l'anteprima.
    const late = await engine.apply(early.id, early.actions.filter((a) => a.path === dest('doc')).map((a) => a.id))
    expect(late.skipped.map((x) => x.reason)).toEqual(['il progetto non c’è più'])
    expect(await inspect(H.c())).toEqual({ kind: 'missing' })
    const plan = await engine.planRestore(backupId!)
    expect(plan.actions.map((a) => a.path)).toEqual([library('doc')])
    expect(plan.warnings.join()).toContain('~/repos/c non c’è più')
    await done(plan)
    expect(await inspect(H.c())).toEqual({ kind: 'missing' })
  })

  it('un riferimento non prende il posto di una skill dell’archivio con lo stesso nome', async () => {
    await everywhere()
    await done(await share('claude', ['doc']))
    const { backupId } = await done(await engine.planUnmanage(['skill:doc']))
    await create(path.join(H.root(), 'skills'), 'doc', 'mia')
    await fs.writeFile(path.join(H.root(), 'polycontext.yaml'), 'version: 1\nskills:\n  doc:\n    targets: [claude, agents]\n')
    const plan = await engine.planRestore(backupId!)
    expect(plan.actions).toEqual([])
    expect(plan.warnings.join()).toContain('doc')
    expect(await read(library('doc'))).toContain('mia')
  })
})

describe('Mirroring: progetti', () => {
  it('con .agents/skills collegata a skills/ del repo il ripristino ritrova il progetto', async () => {
    await synced()
    await fs.mkdir(path.join(H.c(), 'skills'))
    await linkDir(path.join(H.c(), 'skills'), path.join(H.c(), '.agents', 'skills'))
    await done(await share('claude', ['doc'], H.c()))
    const { backupId } = await done(await engine.planTarget('skill:doc', 'codex', false))
    await restore(backupId)
    expect(await pointsTo(path.join(H.c(), 'skills', 'doc'), library('doc'))).toBe(true)
    expect(await manifest()).toMatchObject({ skills: { doc: { targets: ['agents'] } }, repos: { [H.c()]: { on: ['skill:doc'] } } })
    expect((await engine.planRealign()).actions).toEqual([])
  })

  it('smettere di gestire una skill propria accesa in un progetto lascia copie, escluse da git, anche nei worktree', async () => {
    const wt = path.join(home, 'wt', 'c')
    const meta = path.join(H.c(), '.git', 'worktrees', 'w')
    for (const d of [meta, wt]) await fs.mkdir(d, { recursive: true })
    await fs.writeFile(path.join(meta, 'gitdir'), path.join(wt, '.git') + '\n')
    await fs.writeFile(path.join(meta, 'commondir'), '../..\n')
    await fs.writeFile(path.join(wt, '.git'), `gitdir: ${meta}\n`)
    await create(path.join(H.root(), 'skills'), 'mia', 'testo mio')
    await fs.writeFile(path.join(H.root(), 'polycontext.yaml'), `version: 1\nskills:\n  mia:\n    targets: [codex, claude]\n    default: off\nrepos:\n  ${JSON.stringify(H.c())}:\n    on: [skill:mia]\n`)
    await done(await engine.planRealign())
    await done(await engine.planUnmanage(['skill:mia']))
    for (const d of [H.c(), wt]) for (const a of ['.agents', '.claude']) {
      expect(await inspect(path.join(d, a, 'skills', 'mia'))).toEqual({ kind: 'dir' })
      expect(await fs.readFile(path.join(H.c(), '.git', 'info', 'exclude'), 'utf8')).toContain(`/${a}/skills/mia`)
    }
    expect(await read(library('mia'))).toContain('testo mio')
    expect((await manifest()).repos).toEqual({})
    expect((await engine.planRealign()).actions).toEqual([])
  })

  it('tenere una skill riscritta attiva in un solo progetto la lascia lì come copia', async () => {
    await synced()
    await done(await share('claude', ['doc'], H.c()))
    await create(path.join(H.c(), '.agents', 'skills'), 'doc', 'scritta da un installatore')
    await engine.refresh()
    const plan = await engine.planUnmanage(['skill:doc'])
    expect(plan.actions[0].detail).toContain('~/repos/c/.agents/skills/doc')
    expect(plan.actions[0].detail).not.toContain('~/.agents/skills/doc')
    await done(plan)
    expect(await inspect(dest('doc'))).toEqual({ kind: 'dir' })
    expect(await read(dest('doc'))).toContain('scritta da un installatore')
    const m = await manifest()
    expect([m.skills, m.repos[H.c()]?.on ?? []]).toEqual([{}, []])
  })

  it('un progetto cancellato o rinominato non si ricrea', async () => {
    await synced()
    await done(await share('claude', ['doc'], H.c()))
    const moved = H.c() + '-nuovo'
    await fs.rename(H.c(), moved)
    settings.sync.autoRealign = true
    await engine.verifyAndHeal('watcher')
    expect(await inspect(H.c())).toEqual({ kind: 'missing' })
    const { repos } = await engine.refresh()
    expect(repos[0].notes.join()).toContain('non c’è più')
    await fs.rename(moved, H.c())
    expect((await engine.planRealign()).actions).toEqual([])
  })

  it('i worktree che Orca sta preparando non ricevono niente, quelli pronti sì', async () => {
    await synced()
    const id = '4242-0f3c1d52-6b7a-4c1e-9a2b-3d4e5f607182'
    const spaces = path.join(home, 'orca', 'workspaces')
    const worktree = async (name: string, dir: string) => {
      const meta = path.join(H.c(), '.git', 'worktrees', name)
      await fs.mkdir(meta, { recursive: true })
      await fs.mkdir(dir, { recursive: true })
      await fs.writeFile(path.join(meta, 'gitdir'), path.join(dir, '.git') + '\n')
      await fs.writeFile(path.join(meta, 'commondir'), '../..\n')
      await fs.writeFile(path.join(dir, '.git'), `gitdir: ${meta}\n`)
      return dir
    }
    const staging = await worktree('prep', path.join(spaces, '.orca-preparing', id))
    const ready = await worktree('pronto', path.join(spaces, 'c', 'pronto'))
    await done(await share('claude', ['doc'], H.c()))
    expect(await pointsTo(path.join(ready, '.agents', 'skills', 'doc'), library('doc'))).toBe(true)
    expect(await fs.readdir(staging)).toEqual(['.git'])
    expect((await gitLayout(staging)).project).toBe(H.c())
  })

  it('una destinazione occupata nel progetto lascia fuori la skill', async () => {
    await synced()
    await create(path.join(H.c(), '.agents', 'skills'), 'doc')
    await fs.writeFile(path.join(dest('doc'), 'SKILL.md'), '---\nname: altro-nome\ndescription: test\n---\naltro')
    await expect(share('claude', ['doc'], H.c())).rejects.toThrow(/c’è già qualcosa/)
  })

  it('il collegamento di un progetto si toglie anche se il riferimento è stato cancellato a mano', async () => {
    await synced()
    await done(await share('claude', ['doc'], H.c()))
    await fs.rm(library('doc'), { recursive: true })
    await done(await engine.planUnmanage(['skill:doc']))
    expect(await inspect(dest('doc'))).toEqual({ kind: 'missing' })
  })

  it('con il mirroring fermo gli interruttori non creano collegamenti', async () => {
    await synced()
    await done(await share('claude', ['doc'], H.c()))
    await create(path.join(paths.codex.home, 'skills'), 'doc', 'di Codex')
    await engine.refresh()
    const plan = await engine.planScope([{ key: 'skill:doc', repo: H.d(), value: 'on' }])
    expect(plan.actions.map((a) => a.op)).toEqual(['scope'])
    expect(plan.warnings.join()).toContain('mirroring fermo')
  })
})

describe('Mirroring: più skill insieme', () => {
  it('un nome che gli altri agenti non accettano resta fuori da solo', async () => {
    const dir = await everywhere()
    await create(path.join(dir, 'skills'), 'La Mia')
    const plan = await share('claude', ['doc', 'La Mia'])
    expect(plan.actions.map((a) => a.itemKey)).toEqual(['skill:doc', 'skill:doc'])
    expect(plan.notes?.join()).toContain('La Mia · ')
  })

  it('nell’anteprima si può togliere la prima e tenere le altre', async () => {
    await everywhere()
    const plan = await share('claude', ['doc', 'other'])
    const r = await engine.apply(plan.id, plan.actions.filter((a) => a.itemKey === 'skill:other').map((a) => a.id))
    expect([r.applied, r.failed]).toEqual([2, []])
    expect(Object.keys((await manifest()).skills)).toEqual(['other'])
  })
})
