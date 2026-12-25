import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { appBudget, entityWeight, mcpWeight, toolSearchMode } from '../src/shared/budget'
import type { AppId, Inventory, McpProfileResult, TokenWeight, ToolSearchSetting } from '../src/shared/types'
import type { ResolvedPaths } from '../src/main/paths/resolver'
import { CLAUDE_FACTOR } from '../src/main/core/tokens'
import { ProfileCache } from '../src/main/profiler/cache'
import { scan } from '../src/main/scanner'

// Peso dei server MCP a inizio sessione: Claude e Codex caricano gli schemi su richiesta (test/tool-loading-e2e.test.ts lo prova con i client veri).
const w = (n: number): TokenWeight => ({ openai: n, claude: n * 2, claudeExact: false })
const profile = (hash: string, schemas = 1000): McpProfileResult => ({
  configHash: hash, serverName: hash, ok: true, durationMs: 0, profiledAt: '', total: w(schemas),
  tools: [{ name: 'a', weight: w(schemas - 100) }, { name: 'b', weight: w(100), alwaysLoad: true }],
  listed: { claude: w(20), codex: w(5) }, instructions: { claude: w(10), codex: w(3) }
})
const start = (app: AppId, inst: { alwaysLoad?: boolean } = {}, upfront = false, p = profile('x')) => mcpWeight(inst, p, app, upfront).openai

describe('peso dei server MCP', () => {
  it('conta nomi e istruzioni, non gli schemi caricati su richiesta', () => {
    expect(start('codex')).toBe(8)
    expect(start('orca-codex')).toBe(8)
    // Più lo strumento che il server chiede di caricare sempre.
    expect(start('claude')).toBe(130)
    expect(start('claude', { alwaysLoad: false })).toBe(30)
  })

  it('conta tutti gli schemi quando si caricano all\'avvio', () => {
    expect(start('claude', { alwaysLoad: true })).toBe(1010)
    expect(start('orca-claude', {}, true)).toBe(1010)
    // Tool search spento vale solo per Claude; per gli strumenti non verificati restano gli schemi interi.
    expect(start('codex', { alwaysLoad: true })).toBe(8)
    for (const app of ['cursor', 'opencode', 'copilot', 'antigravity'] as const) expect(start(app)).toBe(1000)
  })

  it('le misure vecchie ricavano l\'elenco dai nomi', async () => {
    const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-cache-')), 'cache.json')
    const { listed: _l, instructions: _i, ...old } = profile('old')
    await fs.writeFile(file, JSON.stringify([old, { ...old, configHash: 'ko', ok: false, tools: [] }]))
    const cache = new ProfileCache(file)
    await cache.load()
    expect(cache.get('old')!.listed!.claude.openai).toBeGreaterThan(5)
    expect(cache.get('old')!.instructions).toBeUndefined()
    expect(mcpWeight({}, cache.get('old')!, 'codex').openai).toBeLessThan(30)
    expect(cache.get('ko')!.listed).toBeUndefined()
    // La stima per Claude segue il fattore di adesso, non quello del giorno della misura.
    expect(cache.get('old')!.total.claude).toBe(Math.round(cache.get('old')!.total.openai * CLAUDE_FACTOR))
  })

  it('l\'impostazione del progetto vince su quella dell\'utente, per app e profilo', () => {
    const set = (mode: ToolSearchSetting['mode'], extra: Partial<ToolSearchSetting> = {}): ToolSearchSetting => ({ apps: ['claude'], mode, file: '', ...extra })
    const inv = { toolSearch: [set('off'), set('on', { project: 'C:\\Repo' }), set('off', { apps: ['orca-claude'], account: 'p1' })] }
    expect(toolSearchMode({}, 'claude')).toBe('on')
    expect(toolSearchMode(inv, 'claude')).toBe('off')
    expect(toolSearchMode(inv, 'claude', 'c:\\repo')).toBe('on')
    expect(toolSearchMode(inv, 'claude', 'c:\\altro')).toBe('off')
    expect(toolSearchMode(inv, 'orca-claude', undefined, 'p1')).toBe('off')
    expect(toolSearchMode(inv, 'orca-claude', undefined, 'p2')).toBe('on')
  })
})

describe('caricamento degli schemi letto dalla configurazione', () => {
  let home: string
  const repo = (n: string) => path.join(home, 'repos', n)
  const json = async (file: string, value: unknown) => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, JSON.stringify(value))
  }
  const paths = (): ResolvedPaths => ({
    platform: process.platform, home,
    claude: { home: path.join(home, '.claude'), stateJson: path.join(home, '.claude.json'), desktopConfigs: [], desktopDataDirs: [] },
    codex: { home: path.join(home, '.codex'), agentsSkills: path.join(home, '.agents', 'skills') },
    tools: {}, orca: { claudeHomes: [], codexHomes: [] }, machine: { claudeManaged: [], codex: [] }
  })
  const inventory = async () => (await scan({ roots: [path.join(home, 'repos')], excludeDirs: [], maxDepth: 2 }, paths())).inventory
  const profiles = (inv: Inventory, schemas = 1000) => new Map(inv.instances.filter((i) => i.mcpConfigHash).map((i) => [i.mcpConfigHash!, profile(i.mcpConfigHash!, schemas)]))
  const mcp = (inv: Inventory, app: AppId, project?: string, schemas?: number) => {
    const b = appBudget(inv, profiles(inv, schemas), app, project)
    return [b.byKind.mcp.openai, b.mcpOnDemand.openai]
  }

  beforeAll(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-toolsearch-'))
    await json(path.join(home, '.claude.json'), { mcpServers: { one: { command: 'one' } } })
    await json(path.join(home, '.claude', 'settings.json'), {})
    await json(path.join(repo('a'), '.mcp.json'), { mcpServers: { core: { command: 'core', alwaysLoad: true } } })
    await json(path.join(repo('b'), '.claude', 'settings.json'), { env: { ENABLE_TOOL_SEARCH: 'false' } })
    await json(path.join(repo('c'), '.claude', 'settings.json'), { env: { ENABLE_TOOL_SEARCH: 'false' } })
    await json(path.join(repo('c'), '.claude', 'settings.local.json'), { env: { ENABLE_TOOL_SEARCH: 'auto:5' } })
    await json(path.join(repo('d'), '.claude', 'settings.json'), { permissions: { deny: ['Bash(rm *)', 'ToolSearch'] } })
    await json(path.join(repo('e'), '.claude', 'settings.json'), { env: { CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1' } })
  })
  afterAll(() => fs.rm(home, { recursive: true, force: true }))

  it('separa avvio e su richiesta, con alwaysLoad, tool search spento e soglia', async () => {
    const inv = await inventory()
    expect(mcp(inv, 'claude')).toEqual([130, 1000])
    // core di .mcp.json entra intero, one resta su richiesta.
    expect(mcp(inv, 'claude', repo('a'))).toEqual([130 + 1010, 1000])
    expect(mcp(inv, 'claude', repo('b'))).toEqual([1010, 0])
    expect(mcp(inv, 'claude', repo('d'))).toEqual([1010, 0])
    // auto:5 di settings.local.json vince: sotto 10.000 token stimati si carica tutto all'avvio, sopra su richiesta.
    expect(mcp(inv, 'claude', repo('c'), 4000)).toEqual([4010, 0])
    expect(mcp(inv, 'claude', repo('c'), 6000)).toEqual([130, 6000])
    // Le beta spente tolgono tool search fuori da Claude Desktop.
    expect(toolSearchMode(inv, 'claude', repo('e'))).toBe('on')
    expect(toolSearchMode(inv, 'orca-claude', repo('e'))).toBe('off')
  })

  it('il peso di un elemento è quello di avvio più alto fra le app', async () => {
    const inv = await inventory()
    const weight = (name: string) => entityWeight(inv.entities.find((e) => e.kind === 'mcp' && e.name === name)!, inv, profiles(inv))?.openai
    expect(weight('one')).toBe(130)
    expect(weight('core')).toBe(1010)
  })
})
