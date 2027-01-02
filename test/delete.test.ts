import { promises as fs } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { parse as parseToml } from 'smol-toml'
import { deleteOffer } from '../src/shared/deletion'
import { defaultChecks } from '../src/shared/plans'
import type { DeleteRequest, SyncPlan } from '../src/shared/types'
import { loadManifest } from '../src/main/sync/store'
import { apply, clients, create, engine, H, home, inventory, json, paths, settings } from './inventoryHome'

// «Elimina» su una home finta: cartelle, voci MCP, plugin con i comandi finti dei due agenti, archivio.
const read = async (f: string) => JSON.parse(await fs.readFile(f, 'utf8'))
const there = (p: string) => fs.lstat(p).then(() => true, () => false)
const C = (...p: string[]) => path.join(paths.claude.home, ...p)
const X = (...p: string[]) => path.join(paths.codex.home, ...p)
const A = (...p: string[]) => path.join(paths.codex.agentsSkills, ...p)
const link = async (to: string, at: string) => {
  await fs.mkdir(path.dirname(at), { recursive: true })
  await fs.symlink(to, at, process.platform === 'win32' ? 'junction' : 'dir')
}
const del = async (req: DeleteRequest) => engine.planDelete(await inventory(), req)
const idsOf = async (name: string, at: string) => (await inventory()).instances.filter((i) => i.name === name && i.locationId.startsWith(at)).map((i) => i.id)
const ops = (p: SyncPlan) => p.actions.map((a) => a.op + (a.optional ? '?' : ''))
const chosen = (p: SyncPlan) => engine.apply(p.id, [...defaultChecks(p)])
const restore = async (id?: string) => apply(await engine.planRestore(id!))
const adopt = async (name: string) => {
  const cand = (await engine.candidates()).find((c) => c.name === name)!
  expect((await apply(await engine.planAdopt([{ key: cand.key, sourcePath: cand.copies[0][cand.kind === 'mcp' ? 'realPath' : 'path'], targets: cand.kind === 'mcp' ? ['mcp-claude', 'mcp-codex'] : ['claude', 'agents'] }]))).failed).toEqual([])
}
const calls: string[] = []

beforeEach(async () => {
  calls.length = 0
  for (const d of [C('skills'), X(), A()]) await fs.mkdir(d, { recursive: true })
})

describe('Skill fuori dall’archivio', () => {
  it('sposta la cartella nel backup e la rimette', async () => {
    const dir = await create(C('skills'), 'bozza')
    await create(C('skills'), 'altra')
    const plan = await del({ key: 'skill:bozza' })
    expect(ops(plan)).toEqual(['delete'])
    expect(plan.actions[0]).toMatchObject({ path: dir, backup: true, auto: false })
    const res = await apply(plan)
    expect(res).toMatchObject({ applied: 1, failed: [], skipped: [] })
    expect(await there(dir)).toBe(false)
    expect(await there(C('skills', 'altra'))).toBe(true)
    await restore(res.backupId)
    expect(await fs.readFile(path.join(dir, 'SKILL.md'), 'utf8')).toContain('bozza')
  })

  it('di un collegamento toglie solo il collegamento', async () => {
    const real = await create(path.join(home, 'sorgenti'), 'condivisa')
    await link(real, C('skills', 'condivisa'))
    const plan = await del({ key: 'skill:condivisa' })
    expect(plan.actions[0].detail).toContain('collegamento')
    await apply(plan)
    expect(await there(C('skills', 'condivisa'))).toBe(false)
    expect(await there(path.join(real, 'SKILL.md'))).toBe(true)
  })

  it('una cartella delle skill condivisa fra due agenti conta una volta sola', async () => {
    const dir = await create(A(), 'unica')
    await fs.rm(C('skills'), { recursive: true })
    await link(A(), C('skills'))
    const plan = await del({ key: 'skill:unica' })
    expect(ops(plan)).toEqual(['delete'])
    expect(plan.actions[0].detail).toMatch(/Claude.*Codex/)
    await apply(plan)
    expect(await there(dir)).toBe(false)
    expect(await there(C('skills'))).toBe(true)
  })

  it('le copie nei progetti partono senza spunta, e dicono se sono versionate', async () => {
    await create(C('skills'), 'doppia')
    const repo = path.join(home, 'repos', 'vero')
    const local = await create(path.join(repo, '.claude', 'skills'), 'doppia')
    for (const args of [['init', '-q'], ['add', '-A']]) spawnSync('git', args, { cwd: repo })
    const plan = await del({ key: 'skill:doppia' })
    expect(ops(plan)).toEqual(['delete', 'delete?'])
    expect(plan.actions[1].detail).toContain('versionato in git')
    await chosen(plan)
    expect(await there(local)).toBe(true)
    // Scelta da sola, la copia del progetto è spuntata.
    const one = await del({ instances: await idsOf('doppia', 'project:') })
    expect(ops(one)).toEqual(['delete'])
    await chosen(one)
    expect(await there(local)).toBe(false)
  })

  it('una cartella cambiata dopo l’anteprima non si tocca, e un id sconosciuto è un errore', async () => {
    const dir = await create(C('skills'), 'viva')
    const plan = await del({ key: 'skill:viva' })
    await fs.appendFile(path.join(dir, 'SKILL.md'), 'nuovo')
    const res = await apply(plan)
    expect(res.applied).toBe(0)
    expect(res.skipped).toHaveLength(1)
    expect(await there(dir)).toBe(true)
    await expect(del({ instances: ['inventato'] })).rejects.toThrow(/aggiorna la scansione/)
  })

  it('non tocca i profili di Orca e le cartelle degli altri strumenti', async () => {
    const orca = path.join(home, 'orca', 'claude-profiles', 'uno', 'home')
    paths.orca = { root: path.join(home, 'orca'), claudeHomes: [orca], codexHomes: [] }
    paths.tools = { cursor: path.join(home, '.cursor') }
    const a = await create(path.join(orca, 'skills'), 'ferma')
    const b = await create(path.join(home, '.cursor', 'skills'), 'ferma')
    const plan = await del({ key: 'skill:ferma' })
    expect(plan.actions).toEqual([])
    expect(plan.warnings.join('\n')).toMatch(/Orca/)
    expect(plan.warnings.join('\n')).toMatch(/Cursor/)
    const inv = await inventory()
    expect(deleteOffer(inv, inv.instances.filter((i) => i.name === 'ferma').map((i) => i.id))?.blocked).toBeTruthy()
    // Nemmeno passando da un collegamento: la cartella delle skill porta dentro Orca.
    await fs.rm(C('skills'), { recursive: true })
    await link(path.join(orca, 'skills'), C('skills'))
    expect((await del({ instances: await idsOf('ferma', 'user:claude:') })).actions).toEqual([])
    expect(await there(a) && await there(b)).toBe(true)
  })
})

describe('Skill dell’archivio', () => {
  it('esce dall’archivio e dalle app, e il ripristino la rimette in gestione', async () => {
    await create(C('skills'), 'gestita')
    await adopt('gestita')
    expect((await loadManifest(H.root()))!.skills.gestita.targets).toEqual(['claude', 'agents'])
    // Anche partendo da una sola copia a livello utente: il riallineamento la rimetterebbe.
    const plan = await del({ instances: await idsOf('gestita', 'user:claude:') })
    expect(ops(plan)).toEqual(['remove'])
    const res = await apply(plan)
    expect(res).toMatchObject({ failed: [], skipped: [] })
    for (const p of [C('skills', 'gestita'), A('gestita'), path.join(H.root(), 'skills', 'gestita')]) expect(await there(p)).toBe(false)
    expect((await loadManifest(H.root()))!.skills).toEqual({})
    const back = await engine.planRestore(res.backupId!)
    expect(back.actions[0].detail).toContain('torna in archivio')
    await apply(back)
    expect((await loadManifest(H.root()))!.skills.gestita.targets).toEqual(['claude', 'agents'])
    expect(await there(C('skills', 'gestita', 'SKILL.md')) && await there(A('gestita', 'SKILL.md'))).toBe(true)
    expect((await engine.refresh()).items[0].targets.every((t) => t.state === 'ok')).toBe(true)
  })

  it('accesa solo in un progetto: toglie anche quel collegamento, e dal progetto rimanda agli interruttori', async () => {
    await create(C('skills'), 'locale')
    await adopt('locale')
    await apply(await engine.planScope([{ key: 'skill:locale', value: 'off' }, { key: 'skill:locale', repo: H.c(), value: 'on' }]))
    const at = path.join(H.c(), '.claude', 'skills', 'locale')
    expect(await there(at)).toBe(true)
    const here = await del({ instances: await idsOf('locale', 'project:claude-skills') })
    expect(here.actions).toEqual([])
    expect(here.warnings.join()).toContain('interruttori')
    const res = await apply(await del({ key: 'skill:locale' }))
    expect(res).toMatchObject({ failed: [], skipped: [] })
    expect(await there(at)).toBe(false)
    expect((await loadManifest(H.root()))!.repos).toEqual({})
    await restore(res.backupId)
    expect(await there(path.join(at, 'SKILL.md'))).toBe(true)
    expect((await loadManifest(H.root()))!.repos[H.c()]?.on).toEqual(['skill:locale'])
  })
})

describe('Server MCP', () => {
  const def = { command: 'node', args: ['srv.js'] }
  it('toglie la voce dal file in cui sta, e solo quella', async () => {
    await json(paths.claude.stateJson, { numero: 1, mcpServers: { meteo: { ...def, env: { CHIAVE: 'segretissimo' } }, altro: def }, projects: { [H.c()]: { mcpServers: { meteo: def } } } })
    await fs.writeFile(X('config.toml'), 'model = "x" # mio\n\n[mcp_servers.meteo]\ncommand = "node"\n\n[mcp_servers.meteo.env]\nA = "b"\n\n[mcp_servers.altro]\ncommand = "node"\n')
    await json(path.join(H.d(), '.mcp.json'), { mcpServers: { meteo: def, altro: def } })
    const plan = await del({ key: 'mcp:meteo' })
    expect(ops(plan).sort()).toEqual(['delete', 'delete', 'delete?', 'delete?'])
    expect(JSON.stringify(plan)).not.toContain('segretissimo')
    const res = await apply(plan)
    expect(res).toMatchObject({ applied: 4, failed: [], skipped: [] })
    expect(await read(paths.claude.stateJson)).toMatchObject({ numero: 1, mcpServers: { altro: def } })
    expect(JSON.stringify(await read(paths.claude.stateJson))).not.toContain('meteo')
    const toml = await fs.readFile(X('config.toml'), 'utf8')
    expect(toml).toContain('# mio')
    expect(parseToml(toml).mcp_servers).toEqual({ altro: { command: 'node' } })
    expect((await read(path.join(H.d(), '.mcp.json'))).mcpServers).toEqual({ altro: def })
    await restore(res.backupId)
    expect((await read(paths.claude.stateJson)).mcpServers.meteo.env.CHIAVE).toBe('segretissimo')
    expect((parseToml(await fs.readFile(X('config.toml'), 'utf8')).mcp_servers as Record<string, unknown>).meteo).toEqual({ command: 'node', env: { A: 'b' } })
    expect((await read(path.join(H.d(), '.mcp.json'))).mcpServers.meteo).toEqual(def)
  })

  it('dell’archivio: esce anche dall’archivio, con una copia diversa del progetto proposta a parte', async () => {
    await json(paths.claude.stateJson, { mcpServers: { meteo: def }, projects: { [H.c()]: { mcpServers: { meteo: { command: 'altro' } } } } })
    await adopt('meteo')
    const plan = await del({ key: 'mcp:meteo' })
    expect(ops(plan)).toEqual(['remove', 'unlink', 'unlink', 'delete?'])
    expect(plan.warnings).toEqual([])
    // Senza l'operazione dell'archivio le voci restano.
    const half = await engine.apply(plan.id, plan.actions.filter((a) => a.op === 'unlink').map((a) => a.id))
    expect(half.applied).toBe(0)
    await chosen(await del({ key: 'mcp:meteo' }))
    const state = await read(paths.claude.stateJson)
    expect(state.mcpServers?.meteo).toBeUndefined()
    expect(state.projects[H.c()].mcpServers.meteo).toEqual({ command: 'altro' })
    expect((await loadManifest(H.root()))!.mcp).toEqual({})
  })
})

describe('Plugin', () => {
  const ID = 'atlante@negozio'
  const inClaude = async () => {
    const dir = C('plugins', 'cache', 'negozio', 'atlante', '1.0.0')
    await json(path.join(dir, '.claude-plugin', 'plugin.json'), { name: 'atlante' })
    for (const n of ['mappa', 'bussola']) await create(path.join(dir, 'skills'), n)
    await json(C('plugins', 'installed_plugins.json'), { version: 2, plugins: { [ID]: [{ scope: 'user', installPath: dir, version: '1.0.0' }] } })
    await json(C('settings.json'), { enabledPlugins: { [ID]: true } })
    clients.claude = async (args) => {
      calls.push(`claude ${args.join(' ')}`)
      await json(C('plugins', 'installed_plugins.json'), { version: 2, plugins: {} })
      await json(C('settings.json'), { enabledPlugins: {} })
      return { ok: true, out: '' }
    }
  }
  const cache = () => X('plugins', 'cache', 'negozio', 'atlante')
  const inCodex = async () => {
    const dir = path.join(cache(), '1.0.0')
    await json(path.join(dir, '.codex-plugin', 'plugin.json'), { name: 'atlante' })
    await create(path.join(dir, 'skills'), 'mappa')
    await fs.writeFile(X('config.toml'), `model = "x"\n\n[plugins."${ID}"]\nenabled = true\n`)
    clients.codex = async (args) => {
      calls.push(`codex ${args.join(' ')}`)
      await fs.rm(cache(), { recursive: true })
      await fs.writeFile(X('config.toml'), 'model = "x"\n')
      return { ok: true, out: '{}' }
    }
  }

  it('lo disinstalla con il comando di ogni agente, e il ripristino rimette quello di Codex', async () => {
    await inClaude()
    await inCodex()
    const plan = await del({ key: `plugin:${ID}` })
    expect(ops(plan)).toEqual(['uninstall', 'uninstall'])
    expect(calls).toEqual([])
    const res = await apply(plan)
    expect(res).toMatchObject({ applied: 2, failed: [], skipped: [] })
    expect(calls.sort()).toEqual([`claude plugin uninstall ${ID} --scope user --keep-data`, `codex plugin remove ${ID} --json`])
    expect((await inventory()).instances.filter((i) => i.kind === 'plugin')).toEqual([])
    await restore(res.backupId)
    expect(await there(path.join(cache(), '1.0.0', 'skills', 'mappa', 'SKILL.md'))).toBe(true)
    expect(parseToml(await fs.readFile(X('config.toml'), 'utf8')).plugins).toEqual({ [ID]: { enabled: true } })
  })

  it('da una sua skill toglie il plugin intero, solo da quell’agente, e dice cosa si perde', async () => {
    await inClaude()
    await inCodex()
    const plan = await del({ instances: await idsOf('mappa', 'user:claude:') })
    expect(ops(plan)).toEqual(['uninstall'])
    expect(plan.warnings.join('\n')).toMatch(/mappa fa parte del plugin atlante di Claude.*bussola/)
    await apply(plan)
    expect(calls).toEqual([`claude plugin uninstall ${ID} --scope user --keep-data`])
  })

  it('accanto a una copia locale il plugin parte senza spunta', async () => {
    await inClaude()
    await create(A(), 'mappa')
    expect(ops(await del({ key: 'skill:mappa' }))).toEqual(['delete', 'uninstall?'])
  })

  it('un comando fallito non cambia niente e non finge il contrario', async () => {
    await inCodex()
    clients.codex = async () => ({ ok: false, out: 'file in uso' })
    const res = await apply(await del({ key: `plugin:${ID}` }))
    expect(res.failed[0].error).toContain('file in uso')
    clients.codex = async () => ({ ok: true, out: '{}' })
    expect((await apply(await del({ key: `plugin:${ID}` }))).failed[0].error).toContain('ancora installato')
    expect(await there(cache())).toBe(true)
  })

  it('con il plugin finisce il mirroring delle sue skill', async () => {
    await inClaude()
    const inv = await inventory()
    await apply(await engine.planShare(inv, 'claude', inv.instances.find((i) => i.name === 'bussola')!.id))
    expect((await loadManifest(H.root()))!.skills.bussola.mirror).toMatchObject({ from: 'claude', source: `plugin:${ID}` })
    const plan = await del({ key: `plugin:${ID}` })
    expect(ops(plan)).toEqual(['uninstall', 'unmanage'])
    // Se la disinstallazione non si sceglie, il mirroring resta.
    expect((await engine.apply(plan.id, [plan.actions[1].id])).applied).toBe(0)
    expect(await apply(await del({ key: `plugin:${ID}` }))).toMatchObject({ failed: [], skipped: [] })
    expect((await loadManifest(H.root()))!.skills).toEqual({})
    expect(await there(A('bussola'))).toBe(false)
  })

  it('di una skill in mirroring propone anche il plugin da cui arriva, senza spunta', async () => {
    await inClaude()
    const inv = await inventory()
    await apply(await engine.planShare(inv, 'claude', inv.instances.find((i) => i.name === 'bussola')!.id))
    expect(ops(await del({ key: 'skill:bussola' }))).toEqual(['unmanage', 'uninstall?'])
  })

  it('i plugin incorporati e quelli di claude.ai non si eliminano da qui', async () => {
    const dir = X('plugins', 'cache', 'openai-bundled', 'base', '1')
    await json(path.join(dir, '.codex-plugin', 'plugin.json'), { name: 'base' })
    await fs.writeFile(X('config.toml'), '[plugins."base@openai-bundled"]\nenabled = true\n')
    const plan = await del({ key: 'plugin:base@openai-bundled' })
    expect(plan.actions).toEqual([])
    expect(plan.warnings.join()).toContain('fa parte dell’app')
  })

  it('un piano che elimina aspetta sempre l’utente', async () => {
    await create(C('skills'), 'bozza')
    expect(await engine.autoApplyBlock((await del({ key: 'skill:bozza' })).id)).toBe('elimina qualcosa')
    expect(settings.copilot.autoApply).toBeDefined()
  })
})
