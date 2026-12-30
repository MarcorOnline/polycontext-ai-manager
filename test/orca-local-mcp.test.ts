import { promises as fs } from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { appBudget, type ProfileMap } from '../src/shared/budget'
import { inventorySets } from '../src/shared/inventorySets'
import type { AppId, Inventory, McpProfileResult, TokenWeight } from '../src/shared/types'
import { copilotTools, type CopilotSource } from '../src/main/copilot/tools'
import { H, engine, home, inventory, json, paths } from './inventoryHome'

// Nel .claude.json di un profilo Orca · Claude i server stanno in mcpServers (profilo) e in projects.<percorso>.mcpServers
// (un solo progetto), come in ~/.claude.json: l'inventario deve vedere entrambi.

const SECRET = 'ghp_abcdefghijklmnopqrstuvwx'
const http = (n: string) => ({ type: 'http', url: `https://${n}.example.com/mcp` })
const fwd = (p: string) => p.replaceAll('\\', '/')
const profile = (id: string) => path.join(home, 'orca', 'claude-profiles', id, 'home')
const orcaJson = (id = 'p1') => path.join(profile(id), '.claude.json')

/** Le copie di un server in un'app, con il loro posto. */
const copies = (inv: Inventory, name: string, app: AppId = 'orca-claude') =>
  inv.instances.flatMap((i) => {
    const loc = inv.locations.find((l) => l.id === i.locationId)!
    return i.kind === 'mcp' && i.name === name && loc.consumers.includes(app) ? [{ i, loc }] : []
  })
const counted = (inv: Inventory, app: AppId, project?: string, profiles: ProfileMap = new Map()) =>
  appBudget(inv, profiles, app, project).items.filter((x) => x.inst.kind === 'mcp').map((x) => x.inst.name).sort()

beforeEach(async () => {
  paths.orca.claudeHomes = [profile('p1')]
  await fs.mkdir(paths.claude.home, { recursive: true })
  await json(orcaJson(), {
    mcpServers: { generale: http('generale') },
    projects: { [fwd(H.c())]: { mcpServers: { locale: { ...http('locale'), headers: { Authorization: `Bearer ${SECRET}` } } } } }
  })
})

describe('server MCP per progetto dei profili Orca · Claude', () => {
  it('compaiono con quelli del profilo, ognuno al suo livello, in sola lettura e con i segreti mascherati', async () => {
    const before = await fs.readFile(orcaJson(), 'utf8')
    const inv = await inventory()
    expect(copies(inv, 'generale').map((x) => x.loc.level)).toEqual(['user'])
    expect(copies(inv, 'locale').map((x) => x.loc)).toEqual([
      expect.objectContaining({ level: 'project', project: H.c(), consumers: ['orca-claude'], readonly: true, account: 'p1', path: orcaJson() })
    ])
    expect(JSON.stringify(inv)).not.toContain(SECRET)
    expect(await fs.readFile(orcaJson(), 'utf8')).toBe(before)
  })

  it('valgono solo nel loro progetto, anche se la chiave usa / e il progetto \\', async () => {
    const inv = await inventory()
    expect(counted(inv, 'orca-claude')).toEqual(['generale'])
    expect(counted(inv, 'orca-claude', H.c())).toEqual(['generale', 'locale'])
    expect(counted(inv, 'orca-claude', H.d())).toEqual(['generale'])
    const id = copies(inv, 'locale')[0].loc.id
    expect(inv.projects.filter((p) => p.locationIds.includes(id)).map((p) => p.path)).toEqual([H.c()])
  })

  it.runIf(process.platform === 'win32')('su Windows le maiuscole della chiave non contano', async () => {
    await json(orcaJson(), { projects: { [fwd(H.c()).toUpperCase()]: { mcpServers: { locale: http('locale') } } } })
    expect(counted(await inventory(), 'orca-claude', H.c())).toEqual(['locale'])
  })

  it('lo stesso server in ~/.claude.json e nel profilo: due copie, divergenti solo se la definizione cambia', async () => {
    const both = async (orca: unknown) => {
      await json(paths.claude.stateJson, { projects: { [fwd(H.c())]: { mcpServers: { comune: http('comune') } } } })
      await json(orcaJson(), { projects: { [fwd(H.c())]: { mcpServers: { comune: orca } } } })
      return inventory()
    }
    const inv = await both(http('comune'))
    const e = inv.entities.find((x) => x.key === 'mcp:comune')!
    expect(e.instanceIds).toHaveLength(2)
    expect(e.status).toBe('ok')
    expect([...e.apps].sort()).toEqual(['claude', 'orca-claude'])
    expect((await both(http('altro'))).entities.find((x) => x.key === 'mcp:comune')!.status).toBe('divergent')
  })

  it('la definizione locale prevale su quella del profilo e di .mcp.json', async () => {
    await json(path.join(H.c(), '.mcp.json'), { mcpServers: { tre: http('repo') } })
    await json(orcaJson(), { mcpServers: { tre: http('profilo') }, projects: { [fwd(H.c())]: { mcpServers: { tre: http('locale') } } } })
    const url = async (project?: string) => appBudget(await inventory(), new Map(), 'orca-claude', project).items.filter((x) => x.inst.name === 'tre').map((x) => x.inst.mcp?.url)
    expect(await url(H.c())).toEqual([http('locale').url])
    expect(await url()).toEqual([http('profilo').url])
  })

  it('due profili: ognuno ha la sua copia e una sessione ne conta una', async () => {
    paths.orca.claudeHomes = [profile('p1'), profile('p2')]
    await json(orcaJson('p2'), JSON.parse(await fs.readFile(orcaJson(), 'utf8')))
    const inv = await inventory()
    expect(copies(inv, 'locale').map((x) => x.loc.account).sort()).toEqual(['p1', 'p2'])
    expect(inv.entities.find((x) => x.key === 'mcp:locale')!.status).toBe('ok')
    expect(counted(inv, 'orca-claude', H.c())).toEqual(['generale', 'locale'])
  })

  // Le stesse regole valgono per ~/.claude.json: prima uno spento in questi modi restava attivo e nel conto.
  describe.each(['orca-claude', 'claude'] as const)('spento nel progetto · %s', (app) => {
    const state = () => (app === 'claude' ? paths.claude.stateJson : orcaJson())
    const settingsFile = () => path.join(app === 'claude' ? paths.claude.home : profile('p1'), 'settings.json')
    const local = (extra = {}) => json(state(), { projects: { [fwd(H.c())]: { mcpServers: { uno: http('uno'), due: http('due') }, ...extra } } })
    const check = async (reason: string) => {
      const inv = await inventory()
      expect(copies(inv, 'uno', app).map((x) => [x.i.enabled, x.i.disabledReason])).toEqual([[false, reason]])
      expect(counted(inv, app, H.c()).filter((n) => n !== 'generale')).toEqual(['due'])
    }

    it('con /mcp (disabledMcpServers)', async () => {
      await local({ disabledMcpServers: ['uno'] })
      await check(app === 'claude' ? 'disabledMcpServers in ~/.claude.json' : 'disabledMcpServers in .claude.json')
    })
    it('con deniedMcpServers dell’utente', async () => {
      await local()
      await json(settingsFile(), { deniedMcpServers: [{ serverName: 'uno' }] })
      await check('deniedMcpServers in settings.json')
    })
    it('con deniedMcpServers del repo', async () => {
      await local()
      await json(path.join(H.c(), '.claude', 'settings.local.json'), { deniedMcpServers: [{ serverName: 'uno' }] })
      await check('deniedMcpServers in .claude/settings.local.json')
    })
  })

  it('/mcp in Orca non spegne la copia di Claude, e viceversa', async () => {
    const entry = (off: string[]) => ({ projects: { [fwd(H.c())]: { mcpServers: { uno: http('uno') }, disabledMcpServers: off } } })
    await json(paths.claude.stateJson, entry([]))
    await json(orcaJson(), entry(['uno']))
    const inv = await inventory()
    expect(counted(inv, 'claude', H.c())).toEqual(['uno'])
    expect(counted(inv, 'orca-claude', H.c())).toEqual([])
  })

  it('i token misurati entrano nella stima del progetto, quelli di un server spento no', async () => {
    const w = (n: number): TokenWeight => ({ openai: n, claude: n, claudeExact: false })
    const tokens = async () => {
      const inv = await inventory()
      const hash = copies(inv, 'locale')[0].i.mcpConfigHash!
      const p = { configHash: hash, ok: true, tools: [], total: w(500), listed: { claude: w(40), codex: w(20) } } as unknown as McpProfileResult
      return [undefined, H.c()].map((dir) => appBudget(inv, new Map([[hash, p]]), 'orca-claude', dir).byKind.mcp.claude)
    }
    expect(await tokens()).toEqual([0, 40])
    const j = JSON.parse(await fs.readFile(orcaJson(), 'utf8'))
    j.projects[fwd(H.c())].disabledMcpServers = ['locale']
    await json(orcaJson(), j)
    expect(await tokens()).toEqual([0, 0])
  })

  it('Agenti li elenca fra gli installati di Orca · Claude, non fra quelli di Poly', async () => {
    const col = inventorySets(await inventory(), new Map(), await engine.getStatus(), H.c()).columns.find((c) => c.app === 'orca-claude')!
    expect(col.packages.map((p) => p.name).sort()).toEqual(['generale', 'locale'])
    expect(col.active.size).toBe(0)
    expect(col.budget.mcpUnprofiled).toBe(2)
  })

  it('elenca_elementi e dettaglio_elemento li trovano nel progetto', async () => {
    const inv = await inventory()
    const src = { inventory: () => inv, profiles: () => [], skillUsage: async () => ({ uses: [], sessions: [] }) } as unknown as CopilotSource
    const run = (name: string, args: Record<string, unknown>) => copilotTools(src).find((t) => t.name === name)!.run(args) as Promise<any>
    const list = async (progetto: string) => (await run('elenca_elementi', { tipo: 'mcp', app: 'orca-claude', progetto })).elementi.map((e: any) => e.chiave)
    expect(await list(H.c())).toEqual(['mcp:locale'])
    expect(await list(H.d())).toEqual([])
    const d = await run('dettaglio_elemento', { chiave: 'mcp:locale' })
    expect(d.copie).toEqual([expect.objectContaining({ app: ['orca-claude'], livello: 'project', progetto: H.c(), solaLettura: true, attivo: true })])
    expect(JSON.stringify(d)).not.toContain(SECRET)
  })

  it('projects, mcpServers o la voce del progetto assenti: nessun errore', async () => {
    for (const state of [{}, { projects: {} }, { projects: { [fwd(H.c())]: {} } }, { projects: { [fwd(H.c())]: { mcpServers: {} } } }, { mcpServers: { generale: http('generale') } }]) {
      await json(orcaJson(), state)
      expect(counted(await inventory(), 'orca-claude', H.c())).toEqual('mcpServers' in state ? ['generale'] : [])
    }
    await fs.rm(orcaJson())
    expect(counted(await inventory(), 'orca-claude', H.c())).toEqual([])
  })
})

// I server di .mcp.json sono di tutti, ma rifiuti e spenti dipendono dalla home con cui parte la sessione.
describe('server di .mcp.json spenti in Claude o in un profilo Orca', () => {
  const entry = (extra: object) => ({ projects: { [fwd(H.c())]: extra } })
  const mcpJson = () => path.join(H.c(), '.mcp.json')
  const names = async (project = H.c()) => {
    const inv = await inventory()
    return Object.fromEntries((['claude', 'orca-claude'] as const).map((a) => [a, counted(inv, a, project)]))
  }
  beforeEach(async () => {
    await json(orcaJson(), {})
    await json(mcpJson(), { mcpServers: { uno: http('uno'), due: http('due') } })
  })

  it('senza differenze resta una copia sola, per Claude e Orca', async () => {
    const inv = await inventory()
    expect(inv.instances.filter((i) => i.name === 'uno')).toHaveLength(1)
    expect(copies(inv, 'uno')[0].loc.consumers).toEqual(['claude', 'orca-claude'])
    // Lo stesso rifiuto da entrambe le parti: ancora una copia, spenta.
    await json(paths.claude.stateJson, entry({ disabledMcpjsonServers: ['uno'] }))
    await json(orcaJson(), entry({ disabledMcpjsonServers: ['uno'] }))
    const both = await inventory()
    expect(both.instances.filter((i) => i.name === 'uno').map((i) => i.enabled)).toEqual([false])
    expect(counted(both, 'orca-claude', H.c())).toEqual(['due'])
  })

  it.each(['disabledMcpjsonServers', 'disabledMcpServers'])('%s vale solo per la home che lo contiene', async (key) => {
    await json(orcaJson(), entry({ [key]: ['uno'] }))
    expect(await names()).toEqual({ claude: ['due', 'uno'], 'orca-claude': ['due'] })
    await json(paths.claude.stateJson, entry({ [key]: ['due'] }))
    expect(await names()).toEqual({ claude: ['uno'], 'orca-claude': ['due'] })
    await json(orcaJson(), {})
    expect(await names()).toEqual({ claude: ['uno'], 'orca-claude': ['due', 'uno'] })
    const e = (await inventory()).entities.find((x) => x.key === 'mcp:due')!
    expect([e.status, e.apps]).toEqual(['ok', ['orca-claude']])
  })

  it.each([['disabledMcpjsonServers', ['uno']], ['deniedMcpServers', [{ serverName: 'uno' }]]])('%s nei settings: del repo per tutti, dell’utente per la sua home', async (key, value) => {
    const local = path.join(H.c(), '.claude', 'settings.local.json')
    await json(local, { [key]: value })
    expect(await names()).toEqual({ claude: ['due'], 'orca-claude': ['due'] })
    await fs.rm(local)
    await json(path.join(profile('p1'), 'settings.json'), { [key]: value })
    expect(await names()).toEqual({ claude: ['due', 'uno'], 'orca-claude': ['due'] })
    await fs.rm(path.join(profile('p1'), 'settings.json'))
    await json(path.join(paths.claude.home, 'settings.json'), { [key]: value })
    expect(await names()).toEqual({ claude: ['due'], 'orca-claude': ['due', 'uno'] })
  })

  it('due profili con scelte diverse: ognuno vede le sue', async () => {
    paths.orca.claudeHomes = [profile('p1'), profile('p2')]
    await json(orcaJson('p2'), entry({ disabledMcpjsonServers: ['uno'] }))
    const inv = await inventory()
    expect(copies(inv, 'uno').map((x) => [x.loc.account, x.i.enabled])).toEqual([['p1', true], ['p2', false]])
    expect(copies(inv, 'uno', 'claude').map((x) => [x.loc.account, x.i.enabled])).toEqual([[undefined, true]])
    expect(inv.entities.find((x) => x.key === 'mcp:uno')!.status).toBe('ok')
  })

  it('con un rifiuto resta la definizione utente, con deniedMcpServers nessuna', async () => {
    const url = async () => appBudget(await inventory(), new Map(), 'orca-claude', H.c()).items.filter((x) => x.inst.name === 'uno').map((x) => x.inst.mcp?.url)
    const user = { mcpServers: { uno: http('profilo') } }
    await json(orcaJson(), { ...user, ...entry({ disabledMcpjsonServers: ['uno'] }) })
    expect(await url()).toEqual([http('profilo').url])
    await json(orcaJson(), user)
    await json(path.join(H.c(), '.claude', 'settings.local.json'), { deniedMcpServers: [{ serverName: 'uno' }] })
    expect(await url()).toEqual([])
  })

  it('Copilot continua a caricare un server spento solo in Claude', async () => {
    paths.tools = { copilot: path.join(home, '.copilot') }
    await fs.mkdir(paths.tools.copilot!, { recursive: true })
    await json(path.join(H.c(), '.claude', 'settings.json'), { deniedMcpServers: [{ serverName: 'uno' }], disabledMcpjsonServers: ['due'] })
    const inv = await inventory()
    expect(counted(inv, 'copilot', H.c())).toEqual(['due', 'uno'])
    expect(counted(inv, 'claude', H.c())).toEqual([])
  })
})
