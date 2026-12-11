import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Settings, SyncPlan } from '../src/shared/types'
import { DEFAULT_SETTINGS } from '../src/main/core/settings'
import type { ResolvedPaths } from '../src/main/paths/resolver'
import { SyncEngine } from '../src/main/sync/engine'
import { toClaude, type McpDef } from '../src/main/sync/mcp'
import { ensureArchive, loadManifest } from '../src/main/sync/store'

// Home finta: MCP definiti solo per un progetto (caso crm) adottati spenti di default, e la home trattata come "repo".
let home: string
let paths: ResolvedPaths
let engine: SyncEngine

const fwd = (p: string) => p.replace(/\\/g, '/')
const starx: McpDef = { transport: 'http', url: 'https://example.invalid/mcp' }
const homex: McpDef = { transport: 'http', url: 'https://example.invalid/home' }
const H = {
  root: () => path.join(home, 'polycontext'),
  claudeJson: () => path.join(home, '.claude.json'),
  codexCfg: () => path.join(home, '.codex', 'config.toml'),
  p: () => path.join(home, 'repos', 'p')
}
const readJson = async (p: string) => JSON.parse(await fs.readFile(p, 'utf8'))
const readToml = async (p: string) => parseToml(await fs.readFile(p, 'utf8')) as Record<string, any>
const ids = (p: SyncPlan) => p.actions.map((a) => a.id)
const sourceOf = async (key: string) => (await engine.candidates()).find((c) => c.key === key)!

beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-adoptoff-'))
  const settings: Settings = { ...DEFAULT_SETTINGS, ssotPath: H.root(), sync: { watch: false, autoRealign: false, notify: false } }
  paths = {
    platform: process.platform,
    home,
    claude: { home: path.join(home, '.claude'), stateJson: H.claudeJson(), desktopConfigs: [], desktopDataDirs: [] },
    codex: { home: path.join(home, '.codex'), agentsSkills: path.join(home, '.agents', 'skills') },
    orca: { claudeHomes: [], codexHomes: [] },
    machine: { claudeManaged: [], codex: [] }
  }
  await ensureArchive(H.root())
  await fs.mkdir(path.join(H.p(), '.git', 'info'), { recursive: true })
  await fs.writeFile(path.join(H.p(), '.git', 'HEAD'), 'ref: refs/heads/main\n')
  // Nessuna voce utente: starx esiste solo per il repo p, homex solo per la home (come crm su C:/Users/utente).
  await fs.writeFile(
    H.claudeJson(),
    JSON.stringify({ projects: { [fwd(H.p())]: { mcpServers: { starx: toClaude(starx) } }, [fwd(home)]: { mcpServers: { homex: toClaude(homex) } } } }, null, 2)
  )
  await fs.mkdir(path.dirname(H.codexCfg()), { recursive: true })
  await fs.writeFile(H.codexCfg(), 'model = "gpt-5"\n')
  engine = new SyncEngine({ userData: path.join(home, 'userData'), getSettings: () => settings, getPaths: async () => paths })
  await engine.init()
})

afterAll(async () => {
  engine?.dispose()
  await fs.rm(home, { recursive: true, force: true })
})

describe('adozione spenta di default', () => {
  it('propone spento di default gli MCP definiti solo per un progetto', async () => {
    const c = await sourceOf('mcp:starx')
    expect(c.projects?.map((x) => x.toLowerCase())).toEqual([H.p().toLowerCase()])
    expect(c.notes?.join('\n')).toMatch(/si propone spento di default, acceso solo lì/)
    const h = await sourceOf('mcp:homex')
    expect(h.projects?.map((x) => x.toLowerCase())).toEqual([home.toLowerCase()])
    expect(h.notes?.join('\n')).toMatch(/il progetto ~ \(la home\)/)
  })

  it('archivio con default off ed eccezione, niente voce utente in Claude, Codex spento e acceso solo nel repo', async () => {
    const c = await sourceOf('mcp:starx')
    const plan = await engine.planAdopt([{ key: c.key, sourcePath: c.copies[0].realPath, targets: ['mcp-claude', 'mcp-codex'], offExcept: c.projects }])
    expect(plan.actions.map((a) => a.op).sort()).toEqual(['adopt', 'link', 'repo', 'trust'])
    expect(plan.actions.find((a) => a.op === 'link')!.detail).toMatch(/spento \(enabled = false\)/)
    expect(plan.warnings.join('\n')).not.toMatch(/resta anche la definizione/)

    // Senza l'adozione le eccezioni nel repo non si scrivono.
    const partial = await engine.apply(plan.id, ids(plan).filter((id) => !id.startsWith('adopt:')))
    expect(partial.skipped.map((s) => s.reason)).toEqual(["serve anche l'adozione nell'archivio", "serve anche l'adozione nell'archivio"])
    await expect(fs.stat(path.join(H.p(), '.codex', 'config.toml'))).rejects.toThrow()

    const again = await engine.planAdopt([{ key: c.key, sourcePath: c.copies[0].realPath, targets: ['mcp-claude', 'mcp-codex'], offExcept: c.projects }])
    const res = await engine.apply(again.id, ids(again))
    expect(res.failed).toEqual([])
    expect(res.skipped).toEqual([])

    const m = (await loadManifest(H.root()))!
    expect(m.mcp.starx).toEqual({ targets: ['mcp-claude', 'mcp-codex'], default: 'off' })
    const rk = Object.keys(m.repos).find((k) => k.toLowerCase() === H.p().toLowerCase())!
    expect(m.repos[rk].on).toEqual(['mcp:starx'])
    const cj = await readJson(H.claudeJson())
    expect(cj.mcpServers?.starx).toBeUndefined()
    expect(cj.projects[fwd(H.p())].mcpServers.starx).toEqual(toClaude(starx))
    const cfg = await readToml(H.codexCfg())
    expect(cfg.mcp_servers.starx.enabled).toBe(false)
    expect(cfg.model).toBe('gpt-5')
    expect(cfg.projects[H.p()].trust_level).toBe('trusted')
    expect((await readToml(path.join(H.p(), '.codex', 'config.toml'))).mcp_servers.starx).toEqual({ enabled: true })
    expect((await engine.planRealign()).actions).toEqual([])
  })

  it('nella home non scrive eccezioni nei file utente', async () => {
    const c = await sourceOf('mcp:homex')
    const plan = await engine.planAdopt([{ key: c.key, sourcePath: c.copies[0].realPath, targets: ['mcp-claude', 'mcp-codex'], offExcept: c.projects }])
    expect(plan.actions.map((a) => a.op).sort()).toEqual(['adopt', 'link'])
    const w = plan.warnings.join('\n')
    expect(w).toMatch(/È la cartella home/)
    expect(w).not.toMatch(/Non è un repo git/)
    expect(w).toMatch(/homex \(Codex\) nella home i file del progetto sono quelli utente/)
    const res = await engine.apply(plan.id, ids(plan))
    expect(res.failed).toEqual([])

    const cfg = await readToml(H.codexCfg())
    expect(cfg.mcp_servers.homex.enabled).toBe(false)
    expect(cfg.projects?.[home]).toBeUndefined()
    const cj = await readJson(H.claudeJson())
    expect(cj.projects[fwd(home)].mcpServers.homex).toEqual(toClaude(homex))
    const m = (await loadManifest(H.root()))!
    expect(Object.entries(m.repos).find(([k]) => k.toLowerCase() === home.toLowerCase())?.[1].on).toEqual(['mcp:homex'])
    // Il riallineamento non insiste a scrivere enabled = true in ~/.codex/config.toml.
    expect((await engine.planRealign()).actions).toEqual([])
    const st = await engine.verifyAndHeal('utente')
    const h = st.repos.find((r) => r.repo.toLowerCase() === home.toLowerCase())!
    expect(h.items.find((i) => i.key === 'mcp:homex')!.apps.map((a) => `${a.app}:${a.state}`)).toEqual(['claude:ok', 'codex:unsupported'])
    expect(h.items.some((i) => i.kind === 'plugin')).toBe(false)
  })

  it('accendere nella home un MCP spento scrive solo la voce del progetto in ~/.claude.json', async () => {
    const plan = await engine.planScope([{ key: 'mcp:starx', repo: home, value: 'on' }])
    const repoOps = plan.actions.filter((a) => a.op === 'repo')
    expect(repoOps.map((a) => a.path)).toEqual([H.claudeJson()])
    expect(plan.actions.some((a) => a.op === 'trust')).toBe(false)
    expect(plan.warnings.join('\n')).toMatch(/starx \(Codex\) nella home/)
  })
})
