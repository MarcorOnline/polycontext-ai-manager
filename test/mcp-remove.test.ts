import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Settings, SyncPlan } from '../src/shared/types'
import { DEFAULT_SETTINGS } from '../src/main/core/settings'
import type { ResolvedPaths } from '../src/main/paths/resolver'
import { SyncEngine } from '../src/main/sync/engine'
import { toClaude, toCodex, writeDef, type McpDef } from '../src/main/sync/mcp'
import { ensureArchive, loadManifest, saveManifest } from '../src/main/sync/store'

// Home finta: rimozione di server MCP dell'archivio da tutte le app, senza toccare cartelle reali.
let home: string
let settings: Settings
let paths: ResolvedPaths
let engine: SyncEngine

const brevo: McpDef = { transport: 'stdio', command: 'npx', args: ['-y', 'brevo-mcp'], envVars: ['BREVO_API_KEY'] }
const oms: McpDef = { transport: 'http', url: 'https://oms.example/mcp', bearerTokenEnvVar: 'OMS_TOKEN' }
const fwd = (p: string) => p.replace(/\\/g, '/')
const H = {
  root: () => path.join(home, 'polycontext'),
  claudeJson: () => path.join(home, '.claude.json'),
  codexCfg: () => path.join(home, '.codex', 'config.toml'),
  a: () => path.join(home, 'repos', 'a'),
  wt: () => path.join(home, 'wt', 'a-feature'),
  d: () => path.join(home, 'repos', 'd'),
  x: () => path.join(home, 'repos', 'x'),
  orcaClaude: () => path.join(home, 'orca', 'claude-profiles', 'p1', 'home'),
  orcaCodex: () => path.join(home, 'orca', 'codex-accounts', 'acc1', 'home')
}
const readJson = async (p: string) => JSON.parse(await fs.readFile(p, 'utf8'))
const readToml = async (p: string) => parseToml(await fs.readFile(p, 'utf8')) as Record<string, any>
const ids = (p: SyncPlan) => p.actions.map((a) => a.id)
const repoToml = (dir: string) => path.join(dir, '.codex', 'config.toml')

async function gitRepo(dir: string) {
  await fs.mkdir(path.join(dir, '.git', 'info'), { recursive: true })
  await fs.writeFile(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
}

async function addWorktree(main: string, wt: string) {
  const meta = path.join(main, '.git', 'worktrees', path.basename(wt))
  await fs.mkdir(meta, { recursive: true })
  await fs.mkdir(wt, { recursive: true })
  await fs.writeFile(path.join(meta, 'gitdir'), fwd(path.join(wt, '.git')) + '\n')
  await fs.writeFile(path.join(meta, 'commondir'), '../..\n')
  await fs.writeFile(path.join(wt, '.git'), `gitdir: ${fwd(meta)}\n`)
}

beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-remove-'))
  settings = { ...DEFAULT_SETTINGS, ssotPath: H.root(), sync: { watch: false, autoRealign: true, notify: false } }
  paths = {
    platform: process.platform,
    home,
    claude: { home: path.join(home, '.claude'), stateJson: H.claudeJson(), desktopConfigs: [], desktopDataDirs: [] },
    codex: { home: path.join(home, '.codex'), agentsSkills: path.join(home, '.agents', 'skills') },
    orca: { claudeHomes: [H.orcaClaude()], codexHomes: [H.orcaCodex()] },
    machine: { claudeManaged: [], codex: [] }
  }
  // brevo spento di default, acceso nel repo a (e nel suo worktree); oms acceso ovunque, spento nel repo d.
  await ensureArchive(H.root())
  await writeDef(path.join(H.root(), 'mcp', 'brevo.yaml'), brevo)
  await writeDef(path.join(H.root(), 'mcp', 'oms.yaml'), oms)
  const m = (await loadManifest(H.root()))!
  m.mcp.brevo = { targets: ['mcp-claude', 'mcp-codex'], default: 'off' }
  m.mcp.oms = { targets: ['mcp-claude', 'mcp-codex'] }
  m.repos[H.a()] = { on: ['mcp:brevo'] }
  m.repos[H.d()] = { off: ['mcp:oms'] }
  await saveManifest(H.root(), m)

  await gitRepo(H.a())
  await addWorktree(H.a(), H.wt())
  await gitRepo(H.d())
  await gitRepo(H.x())
  await fs.writeFile(
    H.claudeJson(),
    JSON.stringify(
      {
        numStartups: 7,
        mcpServers: { oms: toClaude(oms), other: { type: 'http', url: 'https://other.example/mcp' } },
        projects: {
          [fwd(H.a())]: { allowedTools: [], mcpServers: { brevo: toClaude(brevo) } },
          [fwd(H.wt())]: { mcpServers: { brevo: toClaude(brevo) } },
          [fwd(H.d())]: { disabledMcpServers: ['oms', 'other'] },
          // Definizione locale diversa dall'archivio: è del progetto, resta.
          [fwd(H.x())]: { mcpServers: { brevo: { type: 'stdio', command: 'node', args: ['brevo-locale.js'] } } }
        }
      },
      null,
      2
    )
  )
  await fs.mkdir(path.join(home, '.codex'), { recursive: true })
  await fs.writeFile(
    H.codexCfg(),
    `# configurazione personale\nmodel = "gpt-5"\n\n[mcp_servers.brevo]\ncommand = "npx"\nargs = ["-y", "brevo-mcp"]\nenv_vars = ["BREVO_API_KEY"]\nenabled = false\n\n[mcp_servers.oms]\nurl = "https://oms.example/mcp"\nbearer_token_env_var = "OMS_TOKEN"\n\n[projects.'${H.a()}']\ntrust_level = "trusted"\n`
  )
  for (const dir of [H.a(), H.wt()]) {
    await fs.mkdir(path.join(dir, '.codex'), { recursive: true })
    await fs.writeFile(repoToml(dir), '[mcp_servers.brevo]\nenabled = true\n')
  }
  await fs.mkdir(path.join(H.d(), '.codex'), { recursive: true })
  await fs.writeFile(repoToml(H.d()), '# config del repo\n[mcp_servers.oms]\nenabled = false\n\n[mcp_servers.repo-only]\ncommand = "node"\n')
  // Repo x: una definizione Codex completa del repo, da lasciare.
  await fs.mkdir(path.join(H.x(), '.codex'), { recursive: true })
  await fs.writeFile(repoToml(H.x()), '[mcp_servers.brevo]\ncommand = "node"\nargs = ["brevo-locale.js"]\n')
  // Orca: copie nei suoi file, in sola lettura.
  await fs.mkdir(H.orcaClaude(), { recursive: true })
  await fs.writeFile(path.join(H.orcaClaude(), '.claude.json'), JSON.stringify({ mcpServers: { oms: toClaude(oms) } }))
  await fs.mkdir(H.orcaCodex(), { recursive: true })
  await fs.writeFile(path.join(H.orcaCodex(), 'config.toml'), `[mcp_servers.brevo]\ncommand = "npx"\nargs = ["-y", "brevo-mcp"]\nenabled = false\n`)

  engine = new SyncEngine({ userData: path.join(home, 'userData'), getSettings: () => settings, getPaths: async () => paths, getProjects: () => [H.a(), H.d(), H.x()] })
  await engine.init()
})

afterAll(async () => {
  engine?.dispose()
  await fs.rm(home, { recursive: true, force: true })
})

describe('rimozione dei server MCP dalle app', () => {
  it('il piano elenca voci utente, voci per progetto ed eccezioni nei repo, e avvisa per Orca e le definizioni locali', async () => {
    const before = await fs.readFile(H.claudeJson(), 'utf8')
    const plan = await engine.planRemove(['mcp:brevo', 'mcp:oms', 'skill:nessuna', 'mcp:sconosciuto'])
    const of = (key: string) => plan.actions.filter((a) => a.itemKey === key)
    // brevo: archivio, Codex utente (Claude utente non l'ha: spento di default), voci di a e del worktree, eccezioni Codex di a e del worktree.
    expect(of('mcp:brevo').map((a) => a.op).sort()).toEqual(['remove', 'repo', 'repo', 'repo', 'repo', 'unlink'])
    expect(of('mcp:brevo').filter((a) => a.op === 'unlink').map((a) => a.target)).toEqual(['mcp-codex'])
    // oms: archivio, Claude e Codex utente, disabledMcpServers di d, eccezione Codex di d.
    expect(of('mcp:oms').map((a) => a.op).sort()).toEqual(['remove', 'repo', 'repo', 'unlink', 'unlink'])
    expect(plan.actions.every((a) => !a.auto)).toBe(true)
    const w = plan.warnings.join('\n')
    expect(w).toMatch(/nessuna: si rimuovono dalle app solo i server MCP/)
    expect(w).toMatch(/sconosciuto: non è gestito/)
    expect(w).toMatch(/brevo: resta la definizione per .*repos\/x in ~\/\.claude\.json/)
    expect(w).toMatch(/brevo: resta la definizione in .*repos\/x\/\.codex\/config\.toml/)
    expect(w).toMatch(/oms: Orca·Claude \(profilo p1\) lo tiene fra i server utente/)
    expect(w).toMatch(/brevo: Orca·Codex \(account acc1\) lo tiene nel suo config\.toml/)
    expect(w).toMatch(/brevo: le voci per progetto spariscono anche da Orca·Claude/)
    // L'anteprima non scrive nulla.
    expect(await fs.readFile(H.claudeJson(), 'utf8')).toBe(before)
    expect((await loadManifest(H.root()))!.mcp.brevo).toBeDefined()
  })

  it('senza la rimozione dall’archivio le voci nelle app restano', async () => {
    const plan = await engine.planRemove(['mcp:oms'])
    const res = await engine.apply(plan.id, ids(plan).filter((id) => !id.startsWith('remove:')))
    expect(res.applied).toBe(0)
    expect(res.skipped.every((s) => /rimozione dall'archivio/.test(s.reason))).toBe(true)
    expect((await readJson(H.claudeJson())).mcpServers.oms).toBeDefined()
  })

  it('applicato, toglie tutto quello che PolyContext aveva scritto e lascia il resto dei file com’era', async () => {
    const plan = await engine.planRemove(['mcp:brevo', 'mcp:oms'])
    const res = await engine.apply(plan.id, ids(plan))
    expect(res.failed).toEqual([])
    expect(res.skipped).toEqual([])
    expect(res.backupId).toBeDefined()
    expect(res.committed).toBe(true)

    const cj = await readJson(H.claudeJson())
    expect(cj.numStartups).toBe(7)
    expect(Object.keys(cj.mcpServers)).toEqual(['other'])
    expect(cj.projects[fwd(H.a())]).toEqual({ allowedTools: [], mcpServers: {} })
    expect(cj.projects[fwd(H.wt())].mcpServers.brevo).toBeUndefined()
    expect(cj.projects[fwd(H.d())].disabledMcpServers).toEqual(['other'])
    expect(cj.projects[fwd(H.x())].mcpServers.brevo.command).toBe('node')

    const raw = await fs.readFile(H.codexCfg(), 'utf8')
    expect(raw).toContain('# configurazione personale')
    const cfg = parseToml(raw) as Record<string, any>
    expect(cfg.mcp_servers ?? {}).toEqual({})
    expect(cfg.model).toBe('gpt-5')
    expect(cfg.projects[H.a()].trust_level).toBe('trusted')
    for (const dir of [H.a(), H.wt()]) expect((await readToml(repoToml(dir))).mcp_servers?.brevo).toBeUndefined()
    const dToml = await fs.readFile(repoToml(H.d()), 'utf8')
    expect(dToml).toContain('# config del repo')
    expect((parseToml(dToml) as Record<string, any>).mcp_servers).toEqual({ 'repo-only': { command: 'node' } })
    expect((await readToml(repoToml(H.x()))).mcp_servers.brevo.command).toBe('node')

    // Archivio: niente file, niente voci, niente eccezioni; Orca intatto.
    const m = (await loadManifest(H.root()))!
    expect(m.mcp).toEqual({})
    expect(m.repos).toEqual({})
    for (const n of ['brevo', 'oms']) await expect(fs.access(path.join(H.root(), 'mcp', `${n}.yaml`))).rejects.toThrow()
    expect((await readJson(path.join(H.orcaClaude(), '.claude.json'))).mcpServers.oms).toBeDefined()
    expect((await engine.planRealign()).actions).toEqual([])
  })

  it('il ripristino rimette le voci, che restano fuori dalla gestione', async () => {
    const backup = (await engine.getBackups())[0]
    const restore = await engine.planRestore(backup.id)
    const res = await engine.apply(restore.id, ids(restore))
    expect(res.failed).toEqual([])
    const cj = await readJson(H.claudeJson())
    expect(cj.mcpServers.oms).toEqual(toClaude(oms))
    expect(cj.projects[fwd(H.a())].mcpServers.brevo).toEqual(toClaude(brevo))
    expect(cj.projects[fwd(H.d())].disabledMcpServers).toContain('oms')
    expect((await readToml(H.codexCfg())).mcp_servers.oms).toEqual(toCodex(oms))
    expect((await readToml(repoToml(H.a()))).mcp_servers.brevo).toEqual({ enabled: true })
    expect((await loadManifest(H.root()))!.mcp).toEqual({})
  })
})
