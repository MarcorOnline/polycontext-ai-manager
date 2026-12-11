import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Settings, SyncPlan } from '../src/shared/types'
import { DEFAULT_SETTINGS } from '../src/main/core/settings'
import type { ResolvedPaths } from '../src/main/paths/resolver'
import { SyncEngine } from '../src/main/sync/engine'

// Home finta e un `claude plugin uninstall` finto: nessun processo, nessun file reale.
let home: string
let settings: Settings
let paths: ResolvedPaths
let engine: SyncEngine
const calls: { args: string[]; cwd: string }[] = []
let mode: 'ok' | 'fail' | 'noop' = 'ok'

const ID = 'tools@market'
const H = {
  claude: () => path.join(home, '.claude'),
  settings: () => path.join(home, '.claude', 'settings.json'),
  installed: () => path.join(home, '.claude', 'plugins', 'installed_plugins.json'),
  cache: () => path.join(home, '.claude', 'plugins', 'cache', 'market', 'tools', '1.0.0'),
  mark: () => path.join(H.cache(), '.orphaned_at'),
  repo: () => path.join(home, 'repos', 'a'),
  local: () => path.join(home, 'repos', 'a', '.claude', 'settings.local.json')
}
const readJson = async (p: string) => JSON.parse(await fs.readFile(p, 'utf8'))
const exists = (p: string) => fs.access(p).then(() => true, () => false)
const userSettings = { model: 'opus', enabledPlugins: { [ID]: true, 'other@market': true } }
const installed = () => ({
  version: 2,
  plugins: {
    [ID]: [
      { scope: 'user', installPath: H.cache(), version: '1.0.0' },
      { scope: 'local', projectPath: H.repo(), installPath: H.cache(), version: '1.0.0' }
    ],
    'other@market': [{ scope: 'user', installPath: path.join(home, '.claude', 'plugins', 'cache', 'market', 'other', '2.0.0'), version: '2.0.0' }]
  }
})

/** Come Claude Code: toglie l'installazione dello scope e la chiave dai settings dello scope; .orphaned_at quando nessuno usa più la versione. */
async function fakeClaude(args: string[], cwd: string): Promise<{ ok: boolean; out: string }> {
  calls.push({ args, cwd })
  if (mode === 'fail') return { ok: false, out: 'Error: "tools" was not uninstalled: it is still switched on in settings.json' }
  if (mode === 'noop') return { ok: true, out: '' }
  const [, , id, , scope] = args
  const inst = await readJson(H.installed())
  inst.plugins[id] = inst.plugins[id].filter((e: { scope: string; projectPath?: string }) => !(e.scope === scope && (scope === 'user' || path.resolve(e.projectPath!) === path.resolve(cwd))))
  if (!inst.plugins[id].length) {
    delete inst.plugins[id]
    await fs.writeFile(H.mark(), String(Date.now()))
  }
  await fs.writeFile(H.installed(), JSON.stringify(inst, null, 2))
  const file = scope === 'user' ? H.settings() : path.join(cwd, '.claude', scope === 'local' ? 'settings.local.json' : 'settings.json')
  const s = await readJson(file)
  delete s.enabledPlugins[id]
  await fs.writeFile(file, JSON.stringify(s, null, 2))
  return { ok: true, out: `Successfully uninstalled plugin: ${id}` }
}

async function reset() {
  await fs.mkdir(H.cache(), { recursive: true })
  await fs.rm(H.mark(), { force: true })
  await fs.writeFile(H.settings(), JSON.stringify(userSettings, null, 2))
  await fs.writeFile(H.installed(), JSON.stringify(installed(), null, 2))
  await fs.mkdir(path.dirname(H.local()), { recursive: true })
  await fs.writeFile(H.local(), JSON.stringify({ enabledPlugins: { [ID]: true } }, null, 2))
  calls.length = 0
  mode = 'ok'
}

const applyAll = (p: SyncPlan) => engine.apply(p.id, p.actions.map((a) => a.id))

beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-uninstall-'))
  settings = { ...DEFAULT_SETTINGS, ssotPath: path.join(home, 'polycontext'), sync: { watch: false, autoRealign: false, notify: false } }
  paths = {
    platform: process.platform,
    home,
    claude: { home: H.claude(), stateJson: path.join(home, '.claude.json'), desktopConfigs: [], desktopDataDirs: [] },
    codex: { home: path.join(home, '.codex'), agentsSkills: path.join(home, '.agents', 'skills') },
    orca: { claudeHomes: [], codexHomes: [] },
    machine: { claudeManaged: [], codex: [] }
  }
  await fs.mkdir(path.join(home, '.codex'), { recursive: true })
  await fs.writeFile(path.join(home, '.codex', 'config.toml'), '[plugins."solo-codex@m"]\nenabled = true\n')
  await reset()
  engine = new SyncEngine({ userData: path.join(home, 'userData'), getSettings: () => settings, getPaths: async () => paths, runClaude: fakeClaude })
  await engine.init()
})

afterAll(async () => {
  engine?.dispose()
  await fs.rm(home, { recursive: true, force: true })
})

describe('disinstallazione dei plugin di Claude', () => {
  it("anteprima: una operazione per installazione, nessun processo, avvisi per l'ultima installazione e per Codex", async () => {
    await reset()
    const plan = await engine.planUninstall([{ id: ID }, { id: 'solo-codex@m' }, { id: 'nessuno@m' }])
    expect(plan.kind).toBe('uninstall')
    expect(plan.actions.map((a) => a.op)).toEqual(['uninstall', 'uninstall'])
    expect(plan.actions.every((a) => a.backup && !a.auto)).toBe(true)
    expect(plan.actions[0].detail).toContain('--scope user --keep-data')
    expect(plan.actions[1].detail).toContain('progetto, personale')
    expect(plan.warnings.some((w) => w.includes("ultima installazione"))).toBe(true)
    expect(plan.warnings.some((w) => w.includes('plugin di Codex'))).toBe(true)
    expect(plan.warnings.some((w) => w.includes('nessuno@m non è installato'))).toBe(true)
    expect(plan.warnings.some((w) => w.includes('avvia Claude Code'))).toBe(true)
    expect(calls).toEqual([])
    // Solo uno scope: non è l'ultima installazione.
    const one = await engine.planUninstall([{ id: ID, scope: 'local', project: H.repo() }])
    expect(one.actions).toHaveLength(1)
    expect(one.warnings.some((w) => w.includes('ultima installazione'))).toBe(false)
  })

  it('applica: copia nel backup, esegue il comando nella cartella giusta e senza dati persi', async () => {
    await reset()
    const plan = await engine.planUninstall([{ id: ID }])
    const res = await applyAll(plan)
    expect(res.failed).toEqual([])
    expect(res.applied).toBe(2)
    expect(calls).toEqual([
      { args: ['plugin', 'uninstall', ID, '--scope', 'user', '--keep-data'], cwd: home },
      { args: ['plugin', 'uninstall', ID, '--scope', 'local', '--keep-data'], cwd: H.repo() }
    ])
    expect((await readJson(H.installed())).plugins[ID]).toBeUndefined()
    expect(await exists(H.mark())).toBe(true)
    // Nel backup le versioni prima del comando, una volta sola per file, e il segno da togliere.
    const b = (await engine.getBackups()).find((x) => x.id === res.backupId)!
    expect(b.label).toBe('disinstallazione plugin')
    expect(b.entries.map((e) => [e.kind, path.basename(e.originalPath)])).toEqual([
      ['file', 'settings.json'],
      ['file', 'installed_plugins.json'],
      ['absent', '.orphaned_at'],
      ['file', 'settings.local.json']
    ])
  })

  it('ripristino: rimette i file com\'erano e toglie .orphaned_at', async () => {
    const backup = (await engine.getBackups()).find((x) => x.label === 'disinstallazione plugin')!
    const plan = await engine.planRestore(backup.id)
    expect(plan.actions).toHaveLength(4)
    expect(plan.actions.some((a) => a.detail.includes('Togli .orphaned_at'))).toBe(true)
    const res = await applyAll(plan)
    expect(res.failed).toEqual([])
    expect(await readJson(H.settings())).toEqual(userSettings)
    expect(await readJson(H.installed())).toEqual(installed())
    expect((await readJson(H.local())).enabledPlugins[ID]).toBe(true)
    expect(await exists(H.mark())).toBe(false)
  })

  it('cartella in cache già cancellata: il ripristino lo dice', async () => {
    await reset()
    const res = await applyAll(await engine.planUninstall([{ id: ID }]))
    await fs.rm(H.cache(), { recursive: true, force: true })
    const plan = await engine.planRestore(res.backupId!)
    expect(plan.actions.some((a) => a.detail.includes('.orphaned_at'))).toBe(false)
    expect(plan.warnings.some((w) => w.includes('va reinstallato'))).toBe(true)
  })

  it('anteprima scaduta, comando fallito o senza effetto: niente di nascosto', async () => {
    await reset()
    // Disinstallato da un'altra parte dopo l'anteprima: si salta, senza avviare nulla.
    const stale = await engine.planUninstall([{ id: ID, scope: 'user' }])
    const inst = installed()
    inst.plugins[ID] = inst.plugins[ID].filter((e) => e.scope !== 'user')
    await fs.writeFile(H.installed(), JSON.stringify(inst, null, 2))
    const r1 = await applyAll(stale)
    expect(r1.skipped.map((s) => s.reason)).toEqual(['il plugin non è più installato in quello scope'])
    expect(calls).toEqual([])

    await reset()
    mode = 'fail'
    const r2 = await applyAll(await engine.planUninstall([{ id: ID, scope: 'user' }]))
    expect(r2.failed[0].error).toContain('was not uninstalled')

    await reset()
    mode = 'noop'
    const r3 = await applyAll(await engine.planUninstall([{ id: ID, scope: 'user' }]))
    expect(r3.failed[0].error).toContain('risulta ancora installato')

    // Senza Claude Code collegato al motore non parte nulla.
    await reset()
    const bare = new SyncEngine({ userData: path.join(home, 'userData2'), getSettings: () => settings, getPaths: async () => paths })
    const r4 = await bare.apply((await bare.planUninstall([{ id: ID, scope: 'user' }])).id, [`uninstall:${ID}:user:`])
    expect(r4.failed[0].error).toContain('non è disponibile')
    bare.dispose()
    expect(await readJson(H.settings())).toEqual(userSettings)
  })
})
