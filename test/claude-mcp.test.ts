import { spawn, type ChildProcess } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClaudeMcpReport } from '../src/shared/claudeMcp'
import type { Inventory, McpServerDef } from '../src/shared/types'
import { DEFAULT_SETTINGS } from '../src/main/core/settings'
import { SyncEngine } from '../src/main/sync/engine'
import { approvalOps, ClaudeMcp, mcpState, parseMcpGet, parseMcpList, safeAuthUrl, type ClaudeMcpDeps } from '../src/main/mcp/claudeMcp'
import { copilotTools, type CopilotSource } from '../src/main/copilot/tools'
import type { ResolvedPaths } from '../src/main/paths/resolver'
import { profileServer } from '../src/main/profiler/mcpProfiler'
import { scan } from '../src/main/scanner'

// Stato, approvazione e accesso dei server MCP in Claude Code: `claude mcp` e Agent SDK finti, home temporanea.

let home: string
let inv: Inventory
let defs: Map<string, McpServerDef>
let paths: ResolvedPaths
const repo = () => path.join(home, 'repos', 'sito')
const write = async (file: string, v: unknown) => {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, typeof v === 'string' ? v : JSON.stringify(v))
}
const id = (name: string) => inv.instances.find((i) => i.kind === 'mcp' && i.name === name)!.id

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-claudemcp-'))
  paths = {
    platform: process.platform, home,
    claude: { home: path.join(home, '.claude'), stateJson: path.join(home, '.claude.json'), desktopConfigs: [], desktopDataDirs: [] },
    codex: { home: path.join(home, '.codex'), agentsSkills: path.join(home, '.agents', 'skills') },
    orca: { claudeHomes: [], codexHomes: [] }, machine: { claudeManaged: [], codex: [] }
  }
  await write(path.join(home, '.claude.json'), {
    claudeAiMcpEverConnected: ['claude.ai Figma', 'claude.ai Slack', 7],
    mcpServers: { musica: { command: 'node', args: ['musica.js'] }, crm: { type: 'http', url: 'https://crm.example.com/mcp' } }
  })
  await write(path.join(home, '.claude', 'mcp-needs-auth-cache.json'), { 'claude.ai Canva': { timestamp: 1 }, 'plugin:x:y': { timestamp: 1 } })
  await write(path.join(home, '.claude', 'settings.json'), { deniedMcpServers: [{ serverName: 'claude.ai Slack' }] })
  await write(path.join(home, '.codex', 'config.toml'), '[mcp_servers.solocodex]\nurl = "https://codex.example.com/mcp"\n')
  await fs.mkdir(path.join(repo(), '.git'), { recursive: true })
  await write(path.join(repo(), '.mcp.json'), { mcpServers: { figma: { type: 'http', url: 'https://mcp.example.com/${SQUADRA}', headers: { 'X-Team': '${SQUADRA}' } } } })
  const r = await scan({ roots: [path.join(home, 'repos')], excludeDirs: [], maxDepth: 2 }, paths)
  inv = r.inventory
  defs = r.mcpDefs
})
afterEach(() => fs.rm(home, { recursive: true, force: true }))

/** Claude finto: `states` decide la risposta di `mcp get`. */
function make(over: Partial<ClaudeMcpDeps> = {}, states: string[] = ['✔ Connected']) {
  const calls: { args: string[]; cwd: string }[] = []
  const reports: ClaudeMcpReport[] = []
  const confirm = vi.fn(async (_where: string, _commands: string[]) => true)
  const openUrl = vi.fn(async (_url: string) => undefined)
  const api = new ClaudeMcp({
    inventory: () => inv, def: (h) => defs.get(h), confirm, openUrl, onChange: (r) => reports.push(r), workDir: path.join(home, 'work'), env: () => ({}),
    run: async (args, cwd) => {
      calls.push({ args, cwd })
      if (args[0] === '--version') return { out: '2.1.358 (Claude Code)', timedOut: false }
      return { out: `x:\n  Scope: Project config\n  Status: ${states.length > 1 ? states.shift() : states[0]}\n`, timedOut: false }
    },
    ...over
  })
  return { api, calls, reports, confirm, openUrl }
}

/** Sessione dell'SDK finta: collegata quando `ok` lo dice, dopo mcpAuthenticate. */
function fakeQuery(auth: unknown, ok = true) {
  const seen: { options?: any; closed: boolean } = { closed: false }
  let signed = false
  let end = () => {}
  const open = new Promise<void>((r) => (end = r))
  const runQuery = ((p: { options: unknown }) => {
    seen.options = p.options
    return Object.assign((async function* () { await open })(), {
      mcpServerStatus: async () => [{ name: Object.keys(seen.options.mcpServers)[0], status: signed && ok ? 'connected' : 'needs-auth' }],
      mcpAuthenticate: async () => { signed = true; return auth },
      close: () => { seen.closed = true; end() }
    })
  }) as unknown as ClaudeMcpDeps['runQuery']
  return { runQuery, seen }
}

describe('uscita di claude mcp', () => {
  it('legge nomi e stati, mai gli indirizzi', () => {
    const rows = parseMcpList([
      'Checking MCP server health…', '',
      'claude.ai Google Drive: https://drivemcp.example.com/mcp - ✔ Connected',
      'plugin:atlassian:atlassian: https://mcp.example.com/v1?token=segreto (HTTP) - ! Needs authentication',
      'figma: https://mcp.example.com/mcp (HTTP) - ⏸ Pending approval (run `claude` here and approve when asked)',
      'locale: node a.js --mode fail - x - ✘ Failed to connect',
      'altro: npx pkg - Not checked (folder not trusted; run `claude` here)'
    ].join('\r\n'))
    expect(rows).toEqual([
      { name: 'claude.ai Google Drive', state: 'connected' }, { name: 'plugin:atlassian:atlassian', state: 'needs-auth' }, { name: 'figma', state: 'pending' },
      { name: 'locale', state: 'failed' }, { name: 'altro', state: 'unchecked' }
    ])
    expect(parseMcpGet('No MCP server named "x". Configured servers: a')).toBe('missing')
    expect(['✘ Rejected (see disabledMcpjsonServers in settings)', 'Cached (their tools are available now)', '? Boh'].map(mcpState)).toEqual(['rejected', 'connected', 'unknown'])
  })

  it('apre solo https o indirizzi di questo PC', () => {
    expect(safeAuthUrl('https://www.figma.com/oauth')).toBeTruthy()
    expect(safeAuthUrl('http://127.0.0.1:9/a')).toBeTruthy()
    for (const bad of ['http://example.com', 'file:///C:/x.exe', 'ms-settings:privacy', 'javascript:1', undefined]) expect(safeAuthUrl(bad)).toBeUndefined()
  })
})

describe('stato in Claude', () => {
  it('un server remoto si verifica nella cartella del progetto senza consenso; uno locale solo con il consenso', async () => {
    const { api, calls, confirm } = make()
    expect(await api.check(id('figma'))).toBe('connected')
    expect(calls).toEqual([{ args: ['mcp', 'get', 'figma'], cwd: repo() }])
    expect(confirm).not.toHaveBeenCalled()
    confirm.mockResolvedValueOnce(false)
    await expect(api.check(id('musica'))).rejects.toThrow(/annullata/)
    expect(calls).toHaveLength(1)
    await expect(api.check(id('solocodex'))).rejects.toThrow(/Claude Code/)
  })

  it('l’elenco chiede sempre il consenso, con i soli comandi locali, e raccoglie i connettori', async () => {
    const { api, confirm } = make({ run: async () => ({ out: 'claude.ai Figma: https://x - ✔ Connected\nmusica: node musica.js - ✔ Connected\nfigma: https://y (HTTP) - ! Needs authentication\n', timedOut: false }) })
    await api.list(repo())
    expect(confirm).toHaveBeenCalledWith(repo(), ['musica: node musica.js'])
    const r = api.report()
    expect(r.connectors).toEqual([{ name: 'claude.ai Figma', state: 'connected' }])
    expect(Object.fromEntries(r.servers.map((s) => [s.id, s.state]))).toEqual({ [id('musica')]: 'connected', [id('figma')]: 'needs-auth' })
    // Spento con /mcp: Claude non lo avvia, quindi non chiede il consenso, ma il suo stato si legge lo stesso.
    inv.instances.find((i) => i.id === id('musica'))!.enabled = false
    const off = make({ run: async () => ({ out: 'musica: node musica.js - ⊘ Disabled for this project (re-enable via /mcp)\n', timedOut: false }) })
    await off.api.list(repo())
    expect(off.confirm).toHaveBeenCalledWith(repo(), [])
    expect(off.api.report().servers).toMatchObject([{ id: id('musica'), state: 'disabled' }])
    const none = make({ confirm: undefined })
    await expect(none.api.list()).rejects.toThrow(/annullata/)
    expect(none.calls).toHaveLength(0)
  })
})

describe('accesso', () => {
  it('sessione isolata con il solo server, com’è scritto nel file, e stato finale riferito da Claude', async () => {
    const q = fakeQuery({ authUrl: 'https://www.figma.com/oauth', requiresUserAction: true })
    const { api, openUrl, reports } = make({ runQuery: q.runQuery }, ['! Needs authentication', '✔ Connected'])
    expect(await api.signIn(id('figma'))).toBe('connected')
    expect(openUrl).toHaveBeenCalledWith('https://www.figma.com/oauth')
    expect(q.seen.options).toMatchObject({ settingSources: [], strictMcpConfig: true, tools: [], mcpServers: { figma: { url: 'https://mcp.example.com/${SQUADRA}', headers: { 'X-Team': '${SQUADRA}' } } } })
    expect(q.seen.closed).toBe(true)
    expect(reports.some((r) => r.login === id('figma'))).toBe(true)
    expect(api.report().login).toBeUndefined()
  })

  it('non parte se il server è da approvare o già collegato, né per un server locale', async () => {
    const q = fakeQuery({})
    for (const [said, state] of [['⏸ Pending approval', 'pending'], ['✔ Connected', 'connected']]) expect(await make({ runQuery: q.runQuery }, [said]).api.signIn(id('figma'))).toBe(state)
    await expect(make({ runQuery: q.runQuery }).api.signIn(id('musica'))).rejects.toThrow(/remoti/)
    expect(q.seen.options).toBeUndefined()
  })

  it('indirizzo non valido, annullamento e tempo scaduto chiudono la sessione', async () => {
    const bad = fakeQuery({ authUrl: 'file:///C:/x.exe' })
    const a = make({ runQuery: bad.runQuery }, ['! Needs authentication'])
    await expect(a.api.signIn(id('figma'))).rejects.toThrow(/indirizzo/)
    expect(a.openUrl).not.toHaveBeenCalled()
    expect(bad.seen.closed).toBe(true)

    const stuck = fakeQuery({ authUrl: 'https://x.example.com' }, false)
    const b = make({ runQuery: stuck.runQuery }, ['! Needs authentication'])
    const run = b.api.signIn(id('figma'))
    await expect(b.api.signIn(id('crm'))).rejects.toThrow(/già un accesso/)
    await vi.waitFor(() => expect(b.openUrl).toHaveBeenCalled())
    b.api.cancel()
    await expect(run).rejects.toThrow(/annullato/)
    expect(stuck.seen.closed).toBe(true)

    const late = fakeQuery({ authUrl: 'https://x.example.com' }, false)
    await expect(make({ runQuery: late.runQuery, loginTimeoutMs: 50 }, ['! Needs authentication']).api.signIn(id('figma'))).rejects.toThrow(/in tempo/)
  })
})

describe('approvazione di un server del .mcp.json', () => {
  it('scrive solo le liste dell’utente, toglie il rifiuto, non si applica mai da sola e si annulla', async () => {
    const local = path.join(repo(), '.claude', 'settings.local.json')
    const before = JSON.stringify({ model: 'opus', disabledMcpjsonServers: ['figma', 'altro'] }, null, 2)
    await write(local, before)
    const key = repo().replace(/\\/g, '/')
    await write(path.join(home, '.claude.json'), { numStartups: 3, projects: { [key]: { disabledMcpjsonServers: ['figma'], hasTrustDialogAccepted: true } } })
    const settings = { ...DEFAULT_SETTINGS, ssotPath: path.join(home, 'polycontext'), sync: { watch: false, autoRealign: false, notify: false } }
    const engine = new SyncEngine({ userData: path.join(home, 'userData'), getSettings: () => settings, getPaths: async () => paths, getProjects: () => [repo()] })
    const plan = await engine.planEdit(await approvalOps(repo(), 'figma', paths.claude.stateJson))
    expect(plan.warnings).toEqual([])
    expect(plan.actions).toHaveLength(2)
    expect(await engine.autoApplyBlock(plan.id)).toMatch(/enabledMcpjsonServers|projects/)
    const r = await engine.apply(plan.id, plan.actions.map((a) => a.id))
    expect(r).toMatchObject({ applied: 2, failed: [] })
    expect(JSON.parse(await fs.readFile(local, 'utf8'))).toEqual({ model: 'opus', disabledMcpjsonServers: ['altro'], enabledMcpjsonServers: ['figma'] })
    expect(JSON.parse(await fs.readFile(paths.claude.stateJson, 'utf8'))).toEqual({ numStartups: 3, projects: { [key]: { disabledMcpjsonServers: [], hasTrustDialogAccepted: true } } })
    const undo = await engine.planRestore(r.backupId!)
    await engine.apply(undo.id, undo.actions.map((a) => a.id))
    expect(JSON.parse(await fs.readFile(local, 'utf8'))).toEqual(JSON.parse(before))
    engine.dispose()
  })

  it('crea settings.local.json se manca', async () => {
    const ops = await approvalOps(repo(), 'figma', paths.claude.stateJson)
    expect(ops).toEqual([{ op: 'push', file: path.join(repo(), '.claude', 'settings.local.json'), key: ['enabledMcpjsonServers'], value: 'figma' }])
  })
})

describe('inventario e strumenti del copilota', () => {
  const src = (over: Partial<CopilotSource>) => ({ inventory: () => inv, skillUsage: async () => ({ uses: [], sessions: [] }), profiles: () => [], ...over }) as unknown as CopilotSource
  const run = (s: CopilotSource, name: string, args: Record<string, unknown>) => copilotTools(s).find((t) => t.name === name)!.run(args) as Promise<any>

  it('i connettori di claude.ai compaiono nella scansione e nella ricerca', async () => {
    expect(inv.connectors).toEqual([
      { name: 'claude.ai Canva', apps: ['claude'], state: 'needs-auth' }, { name: 'claude.ai Figma', apps: ['claude'], state: 'seen' }, { name: 'claude.ai Slack', apps: ['claude'], state: 'off' }
    ])
    const r = await run(src({}), 'elenca_elementi', { cerca: 'figma' })
    expect(r.elementi.map((e: any) => e.chiave)).toEqual(['mcp:figma'])
    expect(r.connettori).toMatchObject([{ nome: 'claude.ai Figma' }])
    expect((await run(src({}), 'elenca_elementi', { cerca: 'figma', tipo: 'skill' })).connettori).toBeUndefined()
  })

  it('stato, richiesta di accesso e approvazione passano dall’app', async () => {
    const claudeMcp = { list: vi.fn(async () => [{ name: 'figma', state: 'pending' as const }]), check: vi.fn(async () => 'needs-auth' as const), askLogin: vi.fn() }
    const propose = vi.fn(async (..._a: unknown[]) => ({ plan: { actions: [], warnings: [] } }))
    const s = src({ claudeMcp, propose: propose as unknown as CopilotSource['propose'] })
    expect(await run(s, 'stato_mcp_claude', { progetto: repo(), server: 'figma' })).toMatchObject({ stato: 'needs-auth' })
    expect(claudeMcp.check).toHaveBeenCalledWith(id('figma'))
    await expect(run(s, 'stato_mcp_claude', { server: 'figma' })).rejects.toThrow(/Indica progetto/)
    await expect(run(s, 'stato_mcp_claude', { server: 'claude.ai Figma' })).rejects.toThrow(/connettore/)
    await run(s, 'chiedi_accesso_mcp', { progetto: repo(), server: 'figma' })
    expect(claudeMcp.askLogin).toHaveBeenCalledWith(id('figma'))
    await expect(run(s, 'chiedi_accesso_mcp', { server: 'musica' })).rejects.toThrow(/locale/)
    await run(s, 'proponi_approvazione_mcp', { titolo: 'Approva figma', progetto: repo(), server: 'figma' })
    expect(propose).toHaveBeenCalledWith('Approva figma', { kind: 'approve-mcp', instance: id('figma') }, false)
    await expect(run(s, 'proponi_approvazione_mcp', { titolo: 'Approva crm', progetto: repo(), server: 'crm' })).rejects.toThrow(/approvazione/)
  })
})

describe('sonda su un server con OAuth', () => {
  let server: ChildProcess
  afterEach(() => void server?.kill())
  it('distingue «richiede login» da una credenziale sbagliata', async () => {
    server = spawn(process.execPath, [path.resolve('test/fixtures/mcp-oauth.mjs')], { stdio: ['ignore', 'pipe', 'ignore'] })
    const port = await new Promise<string>((r) => server.stdout!.once('data', (d) => r(String(d).trim())))
    const def: McpServerDef = { name: 'figma', transport: 'http', url: `http://127.0.0.1:${port}/mcp` }
    const opts = { timeoutMs: 10_000, configHash: 'h' }
    expect(await profileServer(def, opts)).toMatchObject({ ok: false, errorKind: 'login' })
    expect(await profileServer({ ...def, headers: { Authorization: 'Bearer sbagliato' } }, opts)).toMatchObject({ ok: false, errorKind: 'auth' })
  })
})
