import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Settings, SyncPlan } from '../src/shared/types'
import { DEFAULT_SETTINGS } from '../src/main/core/settings'
import type { ResolvedPaths } from '../src/main/paths/resolver'
import { SyncEngine } from '../src/main/sync/engine'
import { inspect, pointsTo } from '../src/main/sync/fsops'
import { toClaude, toCodex, writeDef, type McpDef } from '../src/main/sync/mcp'
import { gitLayout } from '../src/main/sync/repo'
import { ensureArchive, loadManifest, saveManifest } from '../src/main/sync/store'
import { scan } from '../src/main/scanner'
import { suggest } from '../src/main/rules/suggest'
import { appBudget } from '../src/renderer/src/lib/model'

// Home finta: interruttori per repo (M3) senza toccare cartelle reali.
let home: string
let settings: Settings
let paths: ResolvedPaths
let engine: SyncEngine

const linkType = process.platform === 'win32' ? 'junction' : 'dir'
const brevo: McpDef = { transport: 'stdio', command: 'npx', args: ['-y', 'brevo-mcp'], envVars: ['BREVO_API_KEY'] }
const fwd = (p: string) => p.replace(/\\/g, '/')
const H = {
  root: () => path.join(home, 'polycontext'),
  ssot: () => path.join(home, 'polycontext', 'skills', 'brand-x'),
  claudeJson: () => path.join(home, '.claude.json'),
  codexCfg: () => path.join(home, '.codex', 'config.toml'),
  a: () => path.join(home, 'repos', 'a'),
  wt: () => path.join(home, 'wt', 'a-feature'),
  wt2: () => path.join(home, 'wt', 'a-second'),
  b: () => path.join(home, 'repos', 'b'),
  c: () => path.join(home, 'repos', 'c'),
  d: () => path.join(home, 'repos', 'd'),
  e: () => path.join(home, 'repos', 'e')
}

const readJson = async (p: string) => JSON.parse(await fs.readFile(p, 'utf8'))
const readToml = async (p: string) => parseToml(await fs.readFile(p, 'utf8')) as Record<string, any>
const ids = (p: SyncPlan) => p.actions.map((a) => a.id)

async function gitRepo(dir: string) {
  await fs.mkdir(path.join(dir, '.git', 'info'), { recursive: true })
  await fs.writeFile(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
}

/** Worktree come lo crea git: .git file nel worktree, voce in <common>/worktrees/<nome>. */
async function addWorktree(main: string, wt: string) {
  const name = path.basename(wt)
  const meta = path.join(main, '.git', 'worktrees', name)
  await fs.mkdir(meta, { recursive: true })
  await fs.mkdir(wt, { recursive: true })
  await fs.writeFile(path.join(meta, 'gitdir'), fwd(path.join(wt, '.git')) + '\n')
  await fs.writeFile(path.join(meta, 'commondir'), '../..\n')
  await fs.writeFile(path.join(wt, '.git'), `gitdir: ${fwd(meta)}\n`)
}

beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-scope-'))
  settings = { ...DEFAULT_SETTINGS, ssotPath: H.root(), sync: { watch: false, autoRealign: true, notify: false } }
  paths = {
    platform: process.platform,
    home,
    claude: { home: path.join(home, '.claude'), stateJson: H.claudeJson(), desktopConfigs: [], desktopDataDirs: [] },
    codex: { home: path.join(home, '.codex'), agentsSkills: path.join(home, '.agents', 'skills') },
    orca: { claudeHomes: [], codexHomes: [] },
    machine: { claudeManaged: [], codex: [] }
  }
  // Archivio con una skill di brand e un MCP, collegati ovunque (situazione di fine M2).
  await ensureArchive(H.root())
  await fs.mkdir(H.ssot(), { recursive: true })
  await fs.writeFile(path.join(H.ssot(), 'SKILL.md'), '---\nname: brand-x\ndescription: brand\n---\ncorpo\n')
  await fs.mkdir(path.join(home, 'polycontext', 'skills', 'generic'), { recursive: true })
  await fs.writeFile(path.join(home, 'polycontext', 'skills', 'generic', 'SKILL.md'), '---\nname: generic\ndescription: g\n---\n')
  await writeDef(path.join(H.root(), 'mcp', 'brevo.yaml'), brevo)
  const m = (await loadManifest(H.root()))!
  m.skills['brand-x'] = { targets: ['claude', 'agents'] }
  m.skills.generic = { targets: ['claude', 'agents'] }
  m.mcp.brevo = { targets: ['mcp-claude', 'mcp-codex'] }
  await saveManifest(H.root(), m)
  for (const dir of [path.join(home, '.claude', 'skills'), path.join(home, '.agents', 'skills')]) {
    await fs.mkdir(dir, { recursive: true })
    await fs.symlink(H.ssot(), path.join(dir, 'brand-x'), linkType)
    await fs.symlink(path.join(home, 'polycontext', 'skills', 'generic'), path.join(dir, 'generic'), linkType)
  }
  // Repo c: brevo già definito per progetto in ~/.claude.json (da conservare come eccezione).
  await fs.writeFile(H.claudeJson(), JSON.stringify({ mcpServers: { brevo: toClaude(brevo) }, projects: { [fwd(H.c())]: { mcpServers: { brevo: toClaude(brevo) } } } }, null, 2))
  await fs.mkdir(path.join(home, '.codex'), { recursive: true })
  await fs.writeFile(H.codexCfg(), `model = "gpt-5"\n\n[mcp_servers.brevo]\ncommand = "npx"\nargs = ["-y", "brevo-mcp"]\nenv_vars = ["BREVO_API_KEY"]\n`)

  await gitRepo(H.a())
  await addWorktree(H.a(), H.wt())
  // Repo b con la convenzione di Marco: .claude/skills e .agents/skills → ../skills.
  await gitRepo(H.b())
  await fs.mkdir(path.join(H.b(), 'skills', 'own'), { recursive: true })
  for (const d of ['.claude', '.agents']) {
    await fs.mkdir(path.join(H.b(), d), { recursive: true })
    await fs.symlink(path.join(H.b(), 'skills'), path.join(H.b(), d, 'skills'), linkType)
  }
  await gitRepo(H.c())
  await gitRepo(H.d())

  engine = new SyncEngine({ userData: path.join(home, 'userData'), getSettings: () => settings, getPaths: async () => paths })
  await engine.init()
})

afterAll(async () => {
  engine?.dispose()
  await fs.rm(home, { recursive: true, force: true })
})

describe('layout git senza processi', () => {
  it('riconosce worktree e repo principale anche partendo dal worktree', async () => {
    const fromMain = await gitLayout(H.a())
    expect(fromMain.dirs.map((d) => d.toLowerCase())).toEqual([H.a(), H.wt()].map((d) => d.toLowerCase()))
    const fromWt = await gitLayout(H.wt())
    expect(fromWt.project.toLowerCase()).toBe(H.a().toLowerCase())
    expect(fromWt.commonDir?.toLowerCase()).toBe(path.join(H.a(), '.git').toLowerCase())
  })
})

describe('interruttori per repo', () => {
  it('parte allineato', async () => {
    const plan = await engine.planRealign()
    expect(plan.actions).toEqual([])
  })

  it('spegne di default skill e MCP e li accende solo nei repo scelti', async () => {
    const plan = await engine.planScope([
      { key: 'skill:brand-x', value: 'off' },
      { key: 'mcp:brevo', value: 'off' },
      { key: 'skill:brand-x', repo: H.wt(), value: 'on' }, // dal worktree: registrato sul repo principale
      { key: 'skill:brand-x', repo: H.b(), value: 'on' },
      { key: 'mcp:brevo', repo: H.a(), value: 'on' }
    ])
    const ops = plan.actions.map((a) => a.op)
    expect(ops[0]).toBe('scope')
    // Repo b con la convenzione: un solo collegamento, dentro skills/.
    const bLinks = plan.actions.filter((a) => a.op === 'repo' && a.path.toLowerCase().startsWith(H.b().toLowerCase()))
    expect(bLinks.map((a) => a.path)).toEqual([path.join(H.b(), 'skills', 'brand-x')])
    expect(plan.actions.some((a) => a.op === 'trust')).toBe(true)
    expect(plan.warnings.join('\n')).toMatch(/già definito per .*repos[\\/]c/)

    // Senza la modifica dell'archivio non si applica nulla.
    await expect(engine.apply(plan.id, ids(plan).slice(1))).rejects.toThrow(/archivio/)
    const again = await engine.planScope([
      { key: 'skill:brand-x', value: 'off' },
      { key: 'mcp:brevo', value: 'off' },
      { key: 'skill:brand-x', repo: H.wt(), value: 'on' },
      { key: 'skill:brand-x', repo: H.b(), value: 'on' },
      { key: 'mcp:brevo', repo: H.a(), value: 'on' }
    ])
    const res = await engine.apply(again.id, ids(again))
    expect(res.failed).toEqual([])
    expect(res.skipped).toEqual([])

    // Globale: niente collegamenti della skill, Claude senza il server utente, Codex con enabled = false.
    expect((await inspect(path.join(home, '.claude', 'skills', 'brand-x'))).kind).toBe('missing')
    expect((await inspect(path.join(home, '.agents', 'skills', 'brand-x'))).kind).toBe('missing')
    expect((await inspect(path.join(home, '.claude', 'skills', 'generic'))).kind).toBe('link')
    const cj = await readJson(H.claudeJson())
    expect(cj.mcpServers.brevo).toBeUndefined()
    const cfg = await readToml(H.codexCfg())
    expect(cfg.mcp_servers.brevo.enabled).toBe(false)
    expect(cfg.mcp_servers.brevo.command).toBe('npx')
    expect(cfg.model).toBe('gpt-5')

    // Repo a e il suo worktree: collegamenti, voce di progetto Claude, enabled = true per Codex, fiducia.
    for (const dir of [H.a(), H.wt()]) {
      expect(await pointsTo(path.join(dir, '.claude', 'skills', 'brand-x'), H.ssot())).toBe(true)
      expect(await pointsTo(path.join(dir, '.agents', 'skills', 'brand-x'), H.ssot())).toBe(true)
      expect(cj.projects[fwd(dir)].mcpServers.brevo).toEqual(toClaude(brevo))
      expect((await readToml(path.join(dir, '.codex', 'config.toml'))).mcp_servers.brevo).toEqual({ enabled: true })
    }
    expect(cfg.projects[H.a()].trust_level).toBe('trusted')
    const exclude = await fs.readFile(path.join(H.a(), '.git', 'info', 'exclude'), 'utf8')
    for (const line of ['/.claude/skills/brand-x', '/.agents/skills/brand-x', '/.codex/config.toml']) expect(exclude).toContain(line)
    expect(await pointsTo(path.join(H.b(), 'skills', 'brand-x'), H.ssot())).toBe(true)
    expect(await fs.readFile(path.join(H.b(), '.git', 'info', 'exclude'), 'utf8')).toContain('/skills/brand-x')

    // Repo c conserva la sua definizione (eccezione registrata), repo d non riceve nulla.
    expect(cj.projects[fwd(H.c())].mcpServers.brevo).toBeDefined()
    expect((await inspect(path.join(H.d(), '.claude', 'skills', 'brand-x'))).kind).toBe('missing')
    const m = (await loadManifest(H.root()))!
    expect(m.skills['brand-x'].default).toBe('off')
    expect(m.mcp.brevo.default).toBe('off')
    expect(Object.keys(m.repos).map((k) => k.toLowerCase()).sort()).toEqual([H.a(), H.b(), H.c()].map((k) => k.toLowerCase()).sort())

    // Dopo l'applicazione è tutto allineato, compresi gli stati per repo.
    expect((await engine.planRealign()).actions).toEqual([])
    const st = await engine.verifyAndHeal('utente')
    const repoA = st.repos.find((r) => r.repo.toLowerCase() === H.a().toLowerCase())!
    expect(repoA.codexTrusted).toBe(true)
    expect(repoA.worktrees.map((w) => w.toLowerCase())).toEqual([H.wt().toLowerCase()])
    expect(repoA.items.filter((i) => i.active).map((i) => i.key).sort()).toEqual(['mcp:brevo', 'skill:brand-x', 'skill:generic'])
    expect(repoA.items.flatMap((i) => i.apps).every((a) => a.state === 'ok')).toBe(true)
  })

  it('un worktree nuovo riceve i collegamenti dal riallineamento automatico', async () => {
    await addWorktree(H.a(), H.wt2())
    const plan = await engine.planRealign()
    expect(plan.actions.length).toBe(4)
    expect(plan.actions.every((a) => a.auto && a.detail.includes('a-second'))).toBe(true)
    await engine.verifyAndHeal('watcher')
    expect(await pointsTo(path.join(H.wt2(), '.claude', 'skills', 'brand-x'), H.ssot())).toBe(true)
    expect((await readJson(H.claudeJson())).projects[fwd(H.wt2())].mcpServers.brevo).toBeDefined()
    expect((await readToml(path.join(H.wt2(), '.codex', 'config.toml'))).mcp_servers.brevo.enabled).toBe(true)
  })

  it('tornando al default toglie collegamenti, voci e righe di esclusione', async () => {
    const plan = await engine.planScope([
      { key: 'skill:brand-x', repo: H.a(), value: 'inherit' },
      { key: 'mcp:brevo', repo: H.a(), value: 'inherit' }
    ])
    const res = await engine.apply(plan.id, ids(plan))
    expect(res.failed).toEqual([])
    const cj = await readJson(H.claudeJson())
    for (const dir of [H.a(), H.wt(), H.wt2()]) {
      expect((await inspect(path.join(dir, '.claude', 'skills', 'brand-x'))).kind).toBe('missing')
      expect(cj.projects[fwd(dir)].mcpServers.brevo).toBeUndefined()
      expect((await readToml(path.join(dir, '.codex', 'config.toml'))).mcp_servers?.brevo).toBeUndefined()
    }
    const exclude = await fs.readFile(path.join(H.a(), '.git', 'info', 'exclude'), 'utf8')
    expect(exclude).not.toContain('brand-x')
    expect((await engine.planRealign()).actions).toEqual([])
  })

  it('spegne in un repo una skill accesa ovunque (Claude sì, Codex no) e un MCP acceso', async () => {
    // Orca copia projects.<repo>.mcpServers alla sessione successiva, ma non disabledMcpServers: per lo spento serve deniedMcpServers nel repo.
    const orcaHome = path.join(home, 'orca-scope', 'home')
    await fs.mkdir(orcaHome, { recursive: true })
    await fs.writeFile(path.join(orcaHome, '.claude.json'), JSON.stringify({ projects: {} }))
    paths.orca.claudeHomes = [orcaHome]
    let plan: SyncPlan
    try {
      const onlyHere = await engine.planScope([
        { key: 'mcp:brevo', value: 'off' },
        { key: 'mcp:brevo', repo: H.d(), value: 'on' }
      ])
      expect(onlyHere.warnings.join('\n')).toMatch(/Orca·Claude .* si allinea da solo all'avvio della prossima sessione Orca \(brevo in .*repos\/d\)/)
      plan = await engine.planScope([
        { key: 'skill:generic', repo: H.d(), value: 'off' },
        { key: 'mcp:brevo', value: 'on' },
        { key: 'mcp:brevo', repo: H.d(), value: 'off' }
      ])
      expect(plan.actions.filter((a) => /deniedMcpServers/.test(a.detail)).map((a) => a.path)).toEqual([path.join(H.d(), '.claude', 'settings.local.json')])
    } finally {
      paths.orca.claudeHomes = []
    }
    expect(plan.warnings.join('\n')).toMatch(/Codex non ha un interruttore/)
    const res = await engine.apply(plan.id, ids(plan))
    expect(res.failed).toEqual([])
    const local = await readJson(path.join(H.d(), '.claude', 'settings.local.json'))
    expect(local.skillOverrides.generic).toBe('off')
    expect(local.deniedMcpServers).toEqual([{ serverName: 'brevo' }])
    const cj = await readJson(H.claudeJson())
    expect(cj.mcpServers.brevo).toEqual(toClaude(brevo))
    expect(cj.projects[fwd(H.d())].disabledMcpServers).toEqual(['brevo'])
    expect((await readToml(H.codexCfg())).mcp_servers.brevo).toEqual(toCodex(brevo))
    expect((await readToml(path.join(H.d(), '.codex', 'config.toml'))).mcp_servers.brevo).toEqual({ enabled: false })
    // Default tornato acceso: la definizione per progetto di c ora è ridondante ma resta (eccezione on).
    expect(cj.projects[fwd(H.c())].mcpServers.brevo).toBeDefined()
    expect((await engine.planRealign()).actions).toEqual([])
    expect(await fs.readFile(path.join(H.d(), '.git', 'info', 'exclude'), 'utf8')).toContain('/.claude/settings.local.json')

    // Ripristino del backup: i valori tornano com'erano (qui: disabledMcpServers non c'era).
    const backup = (await engine.getBackups()).find((b) => b.id === res.backupId)!
    const restore = await engine.planRestore(backup.id)
    const listEntry = restore.actions.find((a) => /disabledMcpServers/.test(a.detail))!
    expect(listEntry).toBeDefined()
    await engine.apply(restore.id, [listEntry.id])
    expect((await readJson(H.claudeJson())).projects[fwd(H.d())].disabledMcpServers).toBeUndefined()
  })
})

describe('plugin per repo', () => {
  const pluginDir = () => path.join(home, '.claude', 'plugins', 'cache', 'kit', 'kit-dev', '1.0.0')
  const teamFile = () => path.join(H.e(), '.claude', 'settings.json')
  const localFile = () => path.join(H.e(), '.claude', 'settings.local.json')
  const repoToml = () => path.join(H.e(), '.codex', 'config.toml')

  beforeAll(async () => {
    // kit-dev solo in Claude, spento di default; both@m in entrambe (Claude acceso, Codex spento); cdx@m solo in Codex.
    await fs.mkdir(path.join(pluginDir(), 'skills', 'dev-skill'), { recursive: true })
    await fs.writeFile(path.join(pluginDir(), 'skills', 'dev-skill', 'SKILL.md'), '---\nname: dev-skill\ndescription: sviluppo con le convenzioni del team\n---\ncorpo\n')
    const entry = (p: string) => [{ scope: 'user', installPath: p }]
    await fs.writeFile(
      path.join(home, '.claude', 'plugins', 'installed_plugins.json'),
      JSON.stringify({ version: 2, plugins: { 'kit-dev@kit': entry(pluginDir()), 'both@m': entry(path.join(home, 'nope')) } })
    )
    await fs.writeFile(path.join(home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'kit-dev@kit': false, 'both@m': true } }))
    await fs.appendFile(H.codexCfg(), '\n[plugins."both@m"]\nenabled = false\n\n[plugins."cdx@m"]\nenabled = true\n')
    // Repo e: kit-dev acceso nel file condiviso del team, cdx con una sottotabella da conservare.
    await gitRepo(H.e())
    await fs.mkdir(path.join(H.e(), '.claude'), { recursive: true })
    await fs.writeFile(teamFile(), JSON.stringify({ permissions: { allow: ['Bash(npm test)'] }, enabledPlugins: { 'kit-dev@kit': true } }, null, 2))
    await fs.mkdir(path.join(H.e(), '.codex'), { recursive: true })
    await fs.writeFile(repoToml(), '# config del repo\n[plugins."cdx@m".mcp_servers.x]\nmode = "writes"\n')
  })

  it('legge default ed eccezioni dai file delle app e del repo', async () => {
    const st = await engine.repoScope(H.e())
    const p = Object.fromEntries(st.items.filter((i) => i.kind === 'plugin').map((i) => [i.name, i]))
    expect(Object.keys(p).sort()).toEqual(['both@m', 'cdx@m', 'kit-dev@kit'])
    expect(p['kit-dev@kit']).toMatchObject({ default: 'off', override: 'on', active: true })
    expect(p['kit-dev@kit'].apps).toEqual([{ app: 'claude', state: 'ok', detail: 'acceso in settings.json' }])
    expect(p['both@m'].defaultLabel).toBe('Claude acceso · Codex spento')
    expect(p['cdx@m']).toMatchObject({ default: 'on', active: true })
    expect(p['cdx@m'].override).toBeUndefined()
  })

  it('scrive le eccezioni nei file del repo senza toccare l’archivio', async () => {
    const changes = [
      { key: 'plugin:kit-dev@kit', repo: H.e(), value: 'off' as const },
      { key: 'plugin:both@m', repo: H.e(), value: 'on' as const },
      { key: 'plugin:cdx@m', repo: H.e(), value: 'off' as const }
    ]
    const plan = await engine.planScope(changes)
    expect(plan.actions.some((a) => a.op === 'scope')).toBe(false)
    expect(plan.actions.find((a) => a.itemKey === 'plugin:kit-dev@kit')!.detail).toMatch(/settings\.json .*tutto il team/)
    expect(plan.actions.some((a) => a.op === 'trust')).toBe(true)
    const res = await engine.apply(plan.id, ids(plan))
    expect(res.failed).toEqual([])

    const team = await readJson(teamFile())
    expect(team.enabledPlugins['kit-dev@kit']).toBe(false)
    expect(team.permissions.allow).toEqual(['Bash(npm test)'])
    expect((await readJson(localFile())).enabledPlugins).toEqual({ 'both@m': true })
    const t = await readToml(repoToml())
    expect(t.plugins['both@m']).toEqual({ enabled: true })
    expect(t.plugins['cdx@m']).toEqual({ enabled: false, mcp_servers: { x: { mode: 'writes' } } })
    expect(await fs.readFile(path.join(H.e(), '.git', 'info', 'exclude'), 'utf8')).toContain('/.claude/settings.local.json')
    expect((await readToml(H.codexCfg())).projects[H.e()].trust_level).toBe('trusted')

    const st = await engine.repoScope(H.e())
    const items = st.items.filter((i) => i.kind === 'plugin')
    expect(items.map((i) => [i.name, i.override, i.active])).toEqual([
      ['both@m', 'on', true],
      ['cdx@m', 'off', false],
      ['kit-dev@kit', 'off', false]
    ])
    expect(items.flatMap((i) => i.apps).every((a) => a.state === 'ok')).toBe(true)
    // I plugin non entrano nel riallineamento (resta solo il ripristino di d del test precedente).
    expect((await engine.planRealign()).actions.filter((a) => a.itemKey.startsWith('plugin:') || a.op === 'trust')).toEqual([])
  })

  it('tornando al default toglie solo le chiavi dei plugin', async () => {
    const plan = await engine.planScope(['kit-dev@kit', 'both@m', 'cdx@m'].map((id) => ({ key: `plugin:${id}`, repo: H.e(), value: 'inherit' as const })))
    const res = await engine.apply(plan.id, ids(plan))
    expect(res.failed).toEqual([])
    const team = await readJson(teamFile())
    expect(team.enabledPlugins).toEqual({})
    expect(team.permissions).toBeDefined()
    expect((await readJson(localFile())).enabledPlugins).toEqual({})
    const t = await readToml(repoToml())
    expect(t.plugins['both@m']).toBeUndefined()
    expect(t.plugins['cdx@m']).toEqual({ mcp_servers: { x: { mode: 'writes' } } })
  })

  it('il conto dei token per repo segue le eccezioni dei plugin', async () => {
    await fs.writeFile(localFile(), JSON.stringify({ enabledPlugins: { 'kit-dev@kit': true }, skillOverrides: { generic: 'off' } }))
    const { inventory } = await scan({ roots: [path.join(home, 'repos')], excludeDirs: [], maxDepth: 2 }, paths)
    const e = inventory.projects.find((p) => p.path.toLowerCase() === H.e().toLowerCase())!
    expect(e.overrides).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'plugin', name: 'kit-dev@kit', value: 'on' }),
        expect.objectContaining({ kind: 'skill', name: 'generic', value: 'off' })
      ])
    )
    const names = (project?: string) =>
      appBudget(inventory, new Map(), 'claude', project)
        .items.filter((i) => i.inst.kind === 'skill')
        .map((i) => i.inst.name)
        .sort()
    // Fuori dal repo: brand-x è spenta di default, il plugin pure; nel repo e il plugin è acceso e generic spenta.
    expect(names()).toEqual(['generic'])
    expect(names(H.e())).toEqual(['dev-skill'])
  })

  it('i server spenti dal pannello /mcp di Orca valgono solo per Orca · Claude', async () => {
    const orcaHome = path.join(home, 'orca', 'claude-profiles', 'p1', 'home')
    await fs.mkdir(orcaHome, { recursive: true })
    await fs.writeFile(
      path.join(orcaHome, '.claude.json'),
      JSON.stringify({ mcpServers: { brevo: toClaude(brevo) }, projects: { [fwd(H.e())]: { disabledMcpServers: ['brevo'] } } })
    )
    const { inventory } = await scan({ roots: [path.join(home, 'repos')], excludeDirs: [], maxDepth: 2 }, { ...paths, orca: { claudeHomes: [orcaHome], codexHomes: [] } })
    const e = inventory.projects.find((p) => p.path.toLowerCase() === H.e().toLowerCase())!
    expect(e.overrides).toEqual(expect.arrayContaining([expect.objectContaining({ apps: ['orca-claude'], kind: 'mcp', name: 'brevo', value: 'off' })]))
    const mcp = (app: 'claude' | 'orca-claude', project?: string) =>
      appBudget(inventory, new Map(), app, project)
        .items.filter((i) => i.inst.kind === 'mcp')
        .map((i) => i.inst.name)
    expect(mcp('orca-claude')).toContain('brevo')
    expect(mcp('orca-claude', H.e())).not.toContain('brevo')
    expect(mcp('claude', H.e())).toContain('brevo')
  })

  it('skill del repo con lo stesso nome di una del plugin acceso qui: il plugin si spegne solo nel file personale', async () => {
    // Il team accende kit-dev nel file condiviso; il repo ha una sua dev-skill, non versionata.
    await fs.writeFile(teamFile(), JSON.stringify({ enabledPlugins: { 'kit-dev@kit': true } }, null, 2))
    await fs.rm(localFile(), { force: true })
    const own = path.join(H.e(), '.claude', 'skills', 'dev-skill')
    await fs.mkdir(own, { recursive: true })
    await fs.writeFile(path.join(own, 'SKILL.md'), '---\nname: dev-skill\ndescription: la versione del repo\n---\ncorpo\n')
    const dup = async () => {
      const { inventory } = await scan({ roots: [path.join(home, 'repos')], excludeDirs: [], maxDepth: 2 }, paths)
      const res = await suggest({ inv: inventory, manifest: null, rules: { file: '', exists: false, rules: [], builtin: true }, evidence: async () => undefined })
      const here = Object.entries(res.byRepo).find(([r]) => r.toLowerCase() === H.e().toLowerCase())?.[1] ?? []
      return here.find((x) => x.key === 'plugin:kit-dev@kit' && x.duplicate)
    }
    const s = await dup()
    expect(s?.changes).toEqual([{ key: 'plugin:kit-dev@kit', repo: expect.any(String), value: 'off', personal: true }])
    const plan = await engine.planScope(s!.changes)
    expect(plan.actions).toHaveLength(1)
    expect(plan.actions[0].detail).toMatch(/Spegni il plugin kit-dev@kit per Claude in .*settings\.local\.json: vince su settings\.json, che resta com'è/)
    const res = await engine.apply(plan.id, ids(plan))
    expect(res.failed).toEqual([])
    expect((await readJson(localFile())).enabledPlugins).toEqual({ 'kit-dev@kit': false })
    expect((await readJson(teamFile())).enabledPlugins).toEqual({ 'kit-dev@kit': true })
    expect((await engine.repoScope(H.e())).items.find((i) => i.key === 'plugin:kit-dev@kit')).toMatchObject({ override: 'off', active: false })
    expect(await dup()).toBeUndefined()
    await fs.rm(path.join(H.e(), '.claude', 'skills'), { recursive: true, force: true })
  })
})
