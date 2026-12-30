import { promises as fs } from 'node:fs'
import path from 'node:path'
import { DEFAULT_SETTINGS } from '../src/main/core/settings'
import { inspect, pointsTo } from '../src/main/sync/fsops'
import { inventorySets, projectExceptions } from '../src/shared/inventorySets'
import { describe, expect, it } from 'vitest'
import { H, apply, create, dest, engine, home, ids, inventory, json, paths, settings } from './inventoryHome'

describe('Inventario per agente', () => {
  it('separa le versioni native senza cambiare il budget e segnala una copia utente', async () => {
    const sys = path.join(paths.codex.home, 'skills', '.system')
    await create(sys, 'skill-creator', 'Codex')
    await create(sys, 'skill-installer')
    await create(path.join(paths.claude.home, 'skills', 'synced', 'bucket'), 'skill-creator', 'Claude')
    const status = await engine.getStatus()
    const inv = await inventory()
    const sets = inventorySets(inv, new Map(), status)
    expect(inv.entities.find(e => e.name === 'skill-creator')).toMatchObject({ native: true, nativeVariants: true, status: 'ok' })
    const tiles = sets.columns.flatMap(c => c.packages)
    expect(tiles.length).toBeGreaterThanOrEqual(3)
    expect(tiles.every(p => p.native && !p.differs && !p.shadow)).toBe(true)
    settings.native = []
    const plain = inventorySets(await inventory(), new Map(), status)
    expect(sets.columns.map(c => c.budget.total)).toEqual(plain.columns.map(c => c.budget.total))
    settings.native = DEFAULT_SETTINGS.native
    await create(paths.codex.agentsSkills, 'skill-creator', 'Utente')
    const mixed = await inventory()
    expect(mixed.entities.find(e => e.name === 'skill-creator')).toMatchObject({ native: false, status: 'divergent' })
    expect(inventorySets(mixed, new Map(), status).columns.some(c => c.packages.some(p => p.shadow))).toBe(true)
  })

  it('riconosce i marketplace ufficiali anche quando due skill native sono attive insieme', async () => {
    const dir = path.join(paths.claude.home, 'plugins')
    const plugin = path.join(dir, 'cache', 'demo')
    await create(path.join(plugin, 'skills'), 'skill-creator', 'plugin')
    await create(path.join(paths.claude.home, 'skills', 'synced', 'bucket'), 'skill-creator', 'cloud')
    const install = async (market: string) => {
      await fs.writeFile(path.join(dir, 'installed_plugins.json'), JSON.stringify({ plugins: {
        ['demo@' + market]: [{ scope: 'user', installPath: plugin }]
      } }))
      return inventory()
    }
    const inv = await install('claude-plugins-official')
    expect(inv.entities.find(e => e.name === 'skill-creator')).toMatchObject({ native: true, status: 'ok' })
    const claude = inventorySets(inv, new Map(), await engine.getStatus()).columns[0]
    expect(claude.packages.filter(p => p.native)).toHaveLength(2)
    expect(claude.budget.doubleLoaded).toEqual([])
    const other = await install('claude-plugins-official-copy')
    expect(other.entities.find(e => e.name === 'skill-creator')).toMatchObject({ native: false, status: 'divergent' })
  })

  it('applica chiavi, glob e rimozione anche ai candidati', async () => {
    for (const n of ['one', 'two', 'three']) await create(paths.codex.agentsSkills, n)
    settings.native = ['skill:one', '~/.agents/skills/t*', '!skill:three']
    expect((await inventory()).entities.filter(e => e.native).map(e => e.name)).toEqual(['one', 'two'])
    expect((await engine.candidates()).map(c => c.key)).toEqual(['skill:three'])
  })

  it('confronta il contesto effettivo, separa gli omonimi diversi e rispetta le eccezioni', async () => {
    await create(paths.codex.agentsSkills, 'sets-a')
    await create(path.join(H.c(), '.claude', 'skills'), 'sets-a', 'altra versione')
    const inv = await inventory()
    const status = await engine.getStatus()
    const get = (repo?: string) => inventorySets(inv, new Map(), status, repo)
    expect(get().library).toHaveLength(0)
    expect(get().columns.map(c => c.app)).toEqual(['claude', 'codex', 'orca-claude', 'orca-codex'])
    expect(get(H.c()).columns[0].packages[0]).toMatchObject({ name: 'sets-a', differs: true })
    expect(get(H.c()).columns[1].packages[0]).toMatchObject({ name: 'sets-a', differs: true })
    expect(get(H.c()).library).toHaveLength(0)
    expect(get(H.d()).columns[0].packages).toHaveLength(0)
    inv.projects.find(p => p.path === H.c())!.overrides = [{ kind: 'skill', apps: ['claude'], name: 'sets-a', value: 'off', file: 'settings.json' }]
    expect(get(H.c()).columns[0].packages).toHaveLength(0)
    expect(get().columns[3].packages[0].reason).toBeTruthy()
  })

  it('distingue le istruzioni utente e di progetto e ne somma i token una volta sola', async () => {
    await fs.mkdir(paths.codex.home, { recursive: true })
    await fs.writeFile(path.join(paths.codex.home, 'AGENTS.md'), 'Regole generali')
    await fs.writeFile(path.join(H.c(), 'AGENTS.md'), 'Regole del progetto')
    await fs.writeFile(path.join(H.c(), 'CLAUDE.md'), '@AGENTS.md\n')
    const inv = await inventory()
    const status = await engine.getStatus()
    const view = (repo?: string) => inventorySets(inv, new Map(), status, repo).columns
    const codex = view(H.c()).find(c => c.app === 'codex')!
    expect(codex.packages.map(p => p.name)).toEqual(['AGENTS.md', 'AGENTS.md'])
    expect(codex.packages.every(p => p.reason && !p.differs)).toBe(true)
    expect(codex.budget.byKind.instructions.count).toBe(2)
    expect(codex.budget.total.openai).toBe(codex.packages.reduce((n, p) => n + p.entries[0].weight!.openai, 0))
    expect(view()[1].budget.byKind.instructions.count).toBe(1)
    expect(view(H.d())[1].budget.total).toEqual(view()[1].budget.total)
    expect(view(H.c())[0].packages[0].entries[0].inst.imports).toEqual([path.join(H.c(), 'AGENTS.md')])
    await expect(engine.planShare(inv, 'codex', codex.packages[0].entries[0].inst.id, H.c())).rejects.toThrow()
  })

  it('riconosce sia il collegamento di Codex sia l’import di Claude verificati da Poly', async () => {
    await fs.mkdir(paths.codex.home, { recursive: true })
    await fs.mkdir(paths.claude.home, { recursive: true })
    const file = path.join(paths.codex.home, 'AGENTS.md')
    await fs.writeFile(file, 'Regole generali')
    await fs.writeFile(path.join(paths.claude.home, 'CLAUDE.md'), '@../.codex/AGENTS.md\n')
    await fs.writeFile(path.join(H.c(), 'AGENTS.md'), 'Regole generali')
    const plan = await engine.planAdopt([{ key: 'instructions:global', sourcePath: await fs.realpath(file), targets: ['codex-agents', 'claude-md'] }])
    expect((await engine.apply(plan.id, ids(plan))).failed).toEqual([])
    const { library, columns } = inventorySets(await inventory(), new Map(), await engine.getStatus(), H.c())
    expect(library).toHaveLength(1)
    expect(library[0].entries.map(e => e.app)).toEqual(expect.arrayContaining(['claude', 'codex']))
    expect(columns[0].packages).toHaveLength(0)
    expect(columns[1].packages.map(p => p.entries[0].loc.level)).toEqual(['project'])
    expect(columns[1].budget.byKind.instructions.count).toBe(2)
    expect(columns[0].active.has('instructions:global')).toBe(true)
  })

  it('conta in archivio anche le skill inattive e attribuisce a Cursor quelle lette da Codex', async () => {
    paths.tools = { cursor: path.join(home, '.cursor') }
    const src = await create(path.join(paths.codex.home, 'skills'), 'only-codex')
    const plan = await engine.planAdopt([{ key: 'skill:only-codex', sourcePath: await fs.realpath(src), targets: ['codex'] }])
    await engine.apply(plan.id, ids(plan))
    const local = await create(path.join(H.c(), '.claude', 'skills'), 'only-project')
    const inv = await inventory()
    const id = inv.instances.find(i => i.path === local)!.id
    const share = await engine.planShare(inv, 'claude', id, H.c())
    await engine.apply(share.id, ids(share))
    const { library, columns } = inventorySets(await inventory(), new Map(), await engine.getStatus())
    expect(library.map(p => p.name)).toEqual(['only-codex', 'only-project'])
    expect(library[1].entries).toHaveLength(0)
    expect(columns.find(c => c.app === 'claude')!.active.size).toBe(0)
    for (const app of ['codex', 'cursor']) {
      expect(columns.find(c => c.app === app)!.active).toEqual(new Set(['skill:only-codex']))
    }
  })

  it('cambia destinazione senza cambiare il default, anche quando non ci sono link globali', async () => {
    await create(path.join(paths.claude.home, 'skills'), 'distributed')
    const inv = await inventory()
    const key = 'skill:distributed'
    await apply(await engine.planShare(inv, 'claude', inv.instances.find(i => i.name === 'distributed')!.id))
    const original = (await engine.getStatus()).items[0].destinations
    const plan = await engine.planTarget(key, 'codex', false)
    await expect(engine.apply(plan.id, ids(plan).slice(1))).rejects.toThrow()
    expect((await apply(await engine.planTarget(key, 'codex', false))).failed).toEqual([])
    expect((await engine.getStatus()).items[0].destinations).toEqual(['claude'])
    await apply(await engine.planScope([{ key, value: 'off' }, { key, repo: H.c(), value: 'on' }]))
    const link = dest('distributed')
    expect((await inspect(link)).kind).toBe('missing')
    await apply(await engine.planTarget(key, 'codex', true))
    expect((await inspect(link)).kind).toBe('link')
    expect((await engine.getStatus()).items[0].default).toBe('off')
    expect((await engine.getStatus()).items[0].destinations?.sort()).toEqual(original?.sort())
    await apply(await engine.planTarget(key, 'codex', false))
    expect((await inspect(link)).kind).toBe('missing')
    await create(path.join(paths.codex.home, 'skills'), 'distributed', 'independent')
    await expect(engine.planTarget(key, 'codex', true)).rejects.toThrow(/indipendente/)
  })

  it('tiene separate anche le copie identiche finché non entrano in Poly', async () => {
    const claude = await create(path.join(paths.claude.home, 'skills'), 'sets-common')
    const codex = await create(paths.codex.agentsSkills, 'sets-common')
    const inv = await inventory()
    const view = inventorySets(inv, new Map(), await engine.getStatus())
    expect(view.library).toHaveLength(0)
    expect(view.columns.slice(0, 2).map(c => c.packages[0].name)).toEqual(['sets-common', 'sets-common'])
    const id = view.columns[0].packages[0].entries[0].inst.id
    const preview = () => engine.planShare(inv, 'claude', id)
    const partial = await preview()
    await expect(engine.apply(partial.id, ids(partial).slice(1))).rejects.toThrow(/adozione/)
    const stale = await preview()
    settings.ssotPath = path.join(home, 'elsewhere')
    await expect(engine.apply(stale.id, ids(stale))).rejects.toThrow(/archivio/)
    settings.ssotPath = H.root()
    const plan = await preview()
    expect((await engine.apply(plan.id, ids(plan))).applied).toBe(3)
    expect(await pointsTo(claude, codex)).toBe(true)
    const after = inventorySets(await inventory(), new Map(), await engine.getStatus())
    expect(after.library).toHaveLength(1)
    expect(after.library[0].entries.map(x => x.app)).toEqual(expect.arrayContaining(['claude', 'codex']))
    expect(after.columns.slice(0, 2).flatMap(c => c.packages)).toHaveLength(0)
  })

  it('crea solo nel repo scelto un collegamento escluso da git dopo la conferma', async () => {
    const src = await create(path.join(H.d(), '.claude', 'skills'), 'sets-local')
    const other = await create(path.join(H.c(), '.claude', 'skills'), 'sets-local', 'diversa')
    const dst = path.join(H.d(), '.agents', 'skills', 'sets-local')
    const inv = await inventory()
    const id = inv.instances.find(i => i.path === src)!.id
    await expect(engine.planShare(inv, 'claude', id)).rejects.toThrow()
    await expect(engine.planShare(inv, 'claude', id, H.c())).rejects.toThrow()
    const plan = await engine.planShare(inv, 'claude', id, H.d())
    expect(plan.actions.map(a => a.op)).toEqual(['adopt', 'retire', 'repo', 'repo'])
    expect((await inspect(dst)).kind).toBe('missing')
    expect((await engine.apply(plan.id, ids(plan))).applied).toBe(4)
    expect(await pointsTo(dst, src)).toBe(true)
    expect(await pointsTo(src, path.join(H.root(), 'skills', 'sets-local'))).toBe(true)
    expect(await fs.readFile(path.join(other, 'SKILL.md'), 'utf8')).toContain('diversa')
    expect(await fs.readFile(path.join(H.d(), '.git', 'info', 'exclude'), 'utf8')).toContain('/.agents/skills/sets-local')
    expect((await inspect(path.join(paths.codex.agentsSkills, 'sets-local'))).kind).toBe('missing')
    const after = await inventory()
    const status = await engine.getStatus()
    const view = inventorySets(after, new Map(), status, H.d())
    expect(view.library[0].entries.map(x => x.app)).toContain('codex')
    expect(view.columns[0].packages).toHaveLength(0)
    expect(inventorySets(after, new Map(), status).library[0].entries).toHaveLength(0)
  })

  it('protegge la sorgente cambiata, le destinazioni occupate e i pacchetti dei plugin', async () => {
    await fs.mkdir(paths.claude.home, { recursive: true })
    const src = await create(paths.codex.agentsSkills, 'sets-user')
    const inv = await inventory()
    const inst = inv.instances.find(i => i.name === 'sets-user')!
    const preview = () => engine.planShare(inv, 'codex', inst.id)
    inst.source = 'plugin:example'
    await expect(preview()).rejects.toThrow(/sono cambiati/)
    inst.source = undefined
    const plan = await preview()
    await fs.appendFile(path.join(src, 'SKILL.md'), 'new')
    expect((await engine.apply(plan.id, ids(plan))).skipped).toHaveLength(3)
    const plan2 = await preview()
    expect((await engine.apply(plan2.id, ids(plan2))).applied).toBe(3)
    expect(await pointsTo(path.join(paths.claude.home, 'skills', 'sets-user'), src)).toBe(true)
    await expect(preview()).rejects.toThrow()
  })

  it('condivide un MCP utente con un piano di adozione senza toccare i progetti', async () => {
    await fs.mkdir(paths.claude.home, { recursive: true })
    await fs.mkdir(paths.codex.home, { recursive: true })
    await fs.writeFile(paths.claude.stateJson, JSON.stringify({ mcpServers: { cloudflare: { command: 'example' } } }))
    const inv = await inventory()
    const id = inv.instances.find(i => i.name === 'cloudflare')!.id
    await expect(engine.planShare(inv, 'claude', id, H.c())).rejects.toThrow()
    const plan = await engine.planShare(inv, 'claude', id)
    expect(plan.actions.map(a => a.op)).toEqual(['adopt', 'link'])
    expect((await engine.apply(plan.id, ids(plan))).applied).toBe(2)
    const result = inventorySets(await inventory(), new Map(), await engine.getStatus())
    expect(result.library[0].entries.map(e => e.app)).toEqual(['claude', 'codex'])
    const changed = await engine.planTarget('mcp:cloudflare', 'codex', false)
    const config = path.join(paths.codex.home, 'config.toml')
    const before = await fs.readFile(config, 'utf8')
    await fs.writeFile(config, before.replace('example', 'modified'))
    await expect(apply(changed)).rejects.toThrow(/anteprima/)
    expect(await fs.readFile(config, 'utf8')).toContain('modified')
    await fs.writeFile(config, before)
    const stop = await engine.planTarget('mcp:cloudflare', 'codex', false)
    expect((await apply(stop)).failed).toEqual([])
    expect((await inventory()).instances.filter(i => i.name === 'cloudflare')).toHaveLength(1)
    await apply(await engine.planTarget('mcp:cloudflare', 'codex', true))
    const local = await engine.planScope([
      { key: 'mcp:cloudflare', value: 'off' },
      { key: 'mcp:cloudflare', value: 'on', repo: H.c() }
    ])
    await engine.apply(local.id, ids(local))
    const after = await inventory()
    const status = await engine.getStatus()
    expect(inventorySets(after, new Map(), status).library[0].entries).toHaveLength(0)
    const project = inventorySets(after, new Map(), status, H.c())
    expect(project.columns[0].packages).toHaveLength(0)
    expect(project.library[0].entries.map(e => e.app)).toContain('claude')
  })

  it('conta i progetti che scelgono il contrario del default, una volta per repo con i suoi worktree', async () => {
    const root = path.join(home, '.claude', 'skills')
    await create(root, 'shared')
    await create(root, 'mine')
    await json(path.join(H.d(), '.claude', 'settings.json'), { skillOverrides: { mine: 'off' }, enabledPlugins: { 'kit@m': true } })
    const count = async (key: string, managed: boolean, enabled: boolean) => {
      const [kind, name] = key.split(':')
      return projectExceptions(await inventory(), await engine.getStatus(), { key, kind, name, managed }, enabled)
    }
    expect(await count('skill:mine', false, true)).toEqual(['d'])
    expect(await count('skill:mine', false, false)).toEqual([])
    expect(await count('plugin:kit@m', false, false)).toEqual(['d'])
    expect(await count('plugin:kit@m', false, true)).toEqual([])

    const before = await inventory()
    const share = await engine.planShare(before, 'claude', before.instances.find(i => i.name === 'shared')!.id)
    expect((await engine.apply(share.id, ids(share))).failed).toEqual([])
    expect(await count('skill:shared', true, true)).toEqual([])
    const off = await engine.planScope([{ key: 'skill:shared', value: 'off', repo: H.c() }])
    expect((await engine.apply(off.id, ids(off))).failed).toEqual([])
    // L'eccezione sta sia nell'archivio sia in skillOverrides del repo: conta una volta.
    expect(await count('skill:shared', true, true)).toEqual(['c'])

    const inv = await inventory()
    const status = await engine.getStatus()
    const wt = path.join(home, 'repos', 'c-wt')
    inv.projects.push({ ...inv.projects.find(p => p.path === H.c())!, path: wt, name: 'c-wt', overrides: [{ apps: ['claude'], kind: 'skill', name: 'shared', value: 'off', file: '' }] })
    status.repos[0].worktrees = [wt]
    const item = { key: 'skill:shared', kind: 'skill', name: 'shared', managed: true }
    expect(projectExceptions(inv, status, item, true)).toEqual(['c'])

    const only = await engine.planScope([{ key: 'skill:shared', value: 'off' }, { key: 'skill:shared', value: 'on', repo: H.c() }])
    expect((await engine.apply(only.id, ids(only))).failed).toEqual([])
    expect(await count('skill:shared', true, false)).toEqual(['c'])
  })
})
