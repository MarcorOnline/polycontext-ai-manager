import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parse as parseToml } from 'smol-toml'
import YAML from 'yaml'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Settings } from '../src/shared/types'
import { DEFAULT_SETTINGS } from '../src/main/core/settings'
import type { ResolvedPaths } from '../src/main/paths/resolver'
import { SyncEngine } from '../src/main/sync/engine'
import { fromClaude, fromCodex, replaceTomlTable, toClaude, toCodex, viewHash } from '../src/main/sync/mcp'
import { loadManifest } from '../src/main/sync/store'

// Home finta: nessun file reale viene letto o scritto.
let home: string
let settings: Settings
let paths: ResolvedPaths
let engine: SyncEngine
let orcaHome: string

const claudeJson = () => path.join(home, '.claude.json')
const codexToml = () => path.join(home, '.codex', 'config.toml')
const archived = (n: string) => path.join(home, 'polycontext', 'mcp', `${n}.yaml`)
const readJson = async (p: string) => JSON.parse(await fs.readFile(p, 'utf8'))
const readToml = async (p: string) => parseToml(await fs.readFile(p, 'utf8')) as { mcp_servers: Record<string, Record<string, unknown>> }

const CODEX_TOML = `# configurazione personale
model = "gpt-5"

[mcp_servers.node_repl]
command = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0_x64__abc\\app\\node_repl.exe'

# server del gestionale
[mcp_servers.oms]
url = "https://oms.example/mcp"
bearer_token_env_var = "OMS_TOKEN"
tool_timeout_sec = 120

[mcp_servers.redesign]
command = "cmd"
args = ["/c", "npx", "-y", "redesign"]

[mcp_servers.leaky]
command = "node"
args = ["server.js"]

[mcp_servers.leaky.env]
API_KEY = "sk-live-1234567890abcdef"

[features]
memories = true
`

beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-mcp-'))
  orcaHome = path.join(home, 'orca', 'claude-profiles', 'p1', 'home')
  settings = { ...DEFAULT_SETTINGS, ssotPath: path.join(home, 'polycontext'), sync: { watch: false, autoRealign: true, notify: false } }
  paths = {
    platform: process.platform,
    home,
    claude: { home: path.join(home, '.claude'), stateJson: claudeJson(), desktopConfigs: [], desktopDataDirs: [] },
    codex: { home: path.join(home, '.codex'), agentsSkills: path.join(home, '.agents', 'skills') },
    orca: { claudeHomes: [orcaHome], codexHomes: [] },
    machine: { claudeManaged: [], codex: [] }
  }
  await fs.mkdir(path.join(home, '.codex'), { recursive: true })
  await fs.mkdir(orcaHome, { recursive: true })
  const oms = { type: 'http', url: 'https://oms.example/mcp', headers: { Authorization: 'Bearer ${OMS_TOKEN}' } }
  await fs.writeFile(
    claudeJson(),
    JSON.stringify({ numStartups: 3, mcpServers: { oms }, projects: { [home]: { allowedTools: [], mcpServers: { crm: { type: 'http', url: 'https://crm.example/mcp' } } } } }, null, 2)
  )
  await fs.writeFile(codexToml(), CODEX_TOML)
  await fs.writeFile(path.join(orcaHome, '.claude.json'), JSON.stringify({ mcpServers: { oms, crm: { type: 'http', url: 'https://crm.example/mcp' } } }, null, 2))
  engine = new SyncEngine({ userData: path.join(home, 'userData'), getSettings: () => settings, getPaths: async () => paths })
  await engine.init()
})

afterAll(async () => {
  engine?.dispose()
  await fs.rm(home, { recursive: true, force: true })
})

describe('formati MCP', () => {
  it('Claude e Codex descrivono lo stesso server con la stessa definizione neutra', () => {
    const c = fromClaude({ type: 'http', url: 'https://x/mcp', headers: { Authorization: 'Bearer ${TOK}' } })
    const x = fromCodex({ url: 'https://x/mcp', bearer_token_env_var: 'TOK', tool_timeout_sec: 60 })
    expect(c.bearerTokenEnvVar).toBe('TOK')
    expect(x.codex).toEqual({ tool_timeout_sec: 60 })
    expect(viewHash(c, 'core')).toBe(viewHash(x, 'core'))
    expect(toCodex({ ...c, codex: x.codex })).toEqual({ url: 'https://x/mcp', bearer_token_env_var: 'TOK', tool_timeout_sec: 60 })
    expect(toClaude(x)).toEqual({ type: 'http', url: 'https://x/mcp', headers: { Authorization: 'Bearer ${TOK}' } })
  })

  it('le variabili passate dall’ambiente diventano ${VAR} in Claude e env_vars in Codex', () => {
    const d = fromClaude({ type: 'stdio', command: 'npx', args: ['srv'], env: { API_TOKEN: '${API_TOKEN}', MODE: 'prod' } })
    expect(d.envVars).toEqual(['API_TOKEN'])
    expect(toCodex(d)).toEqual({ command: 'npx', args: ['srv'], env_vars: ['API_TOKEN'], env: { MODE: 'prod' } })
  })

  it('la modifica del TOML tocca solo il blocco del server e conserva i commenti', () => {
    const out = replaceTomlTable(CODEX_TOML, ['mcp_servers', 'oms'], { url: 'https://new/mcp', bearer_token_env_var: 'OMS_TOKEN' })
    expect(out).toContain('# configurazione personale')
    expect(out).toContain('# server del gestionale')
    expect(out).toContain('[mcp_servers.redesign]')
    expect(out).not.toContain('tool_timeout_sec')
    const t = parseToml(out) as { mcp_servers: Record<string, { url?: string }>; features: unknown }
    expect(t.mcp_servers.oms.url).toBe('https://new/mcp')
    expect(t.features).toEqual({ memories: true })
  })

  it('rifiuta di modificare forme TOML che non sa gestire in sicurezza', () => {
    const odd = '[mcp_servers]\nfoo.command = "x"\n'
    expect(() => replaceTomlTable(odd, ['mcp_servers', 'foo'], { command: 'y' })).toThrow(/a mano/)
  })
})

describe('sincronizzazione MCP', () => {
  it('trova i candidati: salta i server interni di Codex, blocca i token in chiaro, include i server solo di Orca', async () => {
    const c = await engine.candidates()
    const mcp = c.filter((x) => x.kind === 'mcp')
    expect(mcp.map((x) => x.name)).toEqual(['crm', 'leaky', 'oms', 'redesign'])
    expect(mcp.find((x) => x.name === 'leaky')!.blocked).toMatch(/API_KEY/)
    expect(mcp.find((x) => x.name === 'oms')!.identical).toBe(true)
    const crm = mcp.find((x) => x.name === 'crm')!
    expect(crm.copies.map((x) => x.label).sort()).toEqual(['Orca·Claude', 'progetto ~'].sort())
  })

  it('adotta un server già uguale ovunque senza riscrivere le configurazioni', async () => {
    const before = await fs.readFile(claudeJson(), 'utf8')
    const cand = (await engine.candidates()).find((x) => x.key === 'mcp:oms')!
    const src = cand.copies.find((x) => x.target === 'mcp-claude')!
    const plan = await engine.planAdopt([{ key: 'mcp:oms', sourcePath: src.realPath, targets: ['mcp-claude', 'mcp-codex'] }])
    expect(plan.actions.map((a) => a.op)).toEqual(['adopt'])
    const res = await engine.apply(plan.id, plan.actions.map((a) => a.id))
    expect(res.failed).toEqual([])
    expect(await fs.readFile(claudeJson(), 'utf8')).toBe(before)
    const def = YAML.parse(await fs.readFile(archived('oms'), 'utf8'))
    expect(def).toMatchObject({ transport: 'http', bearerTokenEnvVar: 'OMS_TOKEN', codex: { tool_timeout_sec: 120 } })
    expect(JSON.stringify(def)).not.toMatch(/Bearer/)
    expect((await loadManifest(settings.ssotPath))!.mcp.oms.targets).toEqual(['mcp-claude', 'mcp-codex'])
    const st = await engine.refresh()
    expect(st.items.find((i) => i.key === 'mcp:oms')!.targets.map((t) => t.state)).toEqual(['ok', 'ok'])
  })

  it('porta fuori da Orca un server che esisteva solo lì, toccando solo la sua voce', async () => {
    const cand = (await engine.candidates()).find((x) => x.key === 'mcp:crm')!
    const src = cand.copies.find((x) => x.label === 'Orca·Claude')!
    const plan = await engine.planAdopt([{ key: 'mcp:crm', sourcePath: src.realPath, targets: ['mcp-claude', 'mcp-codex'] }])
    expect(plan.actions.map((a) => `${a.op}:${a.target ?? ''}`)).toEqual(['adopt:', 'link:mcp-claude', 'link:mcp-codex'])
    expect(plan.warnings.join('\n')).toMatch(/progetto/)
    await engine.apply(plan.id, plan.actions.map((a) => a.id))
    const cj = await readJson(claudeJson())
    expect(cj.numStartups).toBe(3)
    expect(cj.mcpServers.crm).toEqual({ type: 'http', url: 'https://crm.example/mcp' })
    const raw = await fs.readFile(codexToml(), 'utf8')
    expect(raw).toContain('# server del gestionale')
    expect((await readToml(codexToml())).mcp_servers.crm).toEqual({ url: 'https://crm.example/mcp' })
    // Orca non viene mai scritto.
    expect(Object.keys((await readJson(path.join(orcaHome, '.claude.json'))).mcpServers)).toEqual(['oms', 'crm'])
  })

  it('una modifica fatta in Claude passa nell’archivio e in Codex, senza perdere i campi solo di Codex', async () => {
    const cj = await readJson(claudeJson())
    cj.mcpServers.oms.url = 'https://oms.example/v2/mcp'
    await fs.writeFile(claudeJson(), JSON.stringify(cj, null, 2))
    await engine.verifyAndHeal('watcher')
    expect(YAML.parse(await fs.readFile(archived('oms'), 'utf8')).url).toBe('https://oms.example/v2/mcp')
    const codex = (await readToml(codexToml())).mcp_servers.oms
    expect(codex).toEqual({ url: 'https://oms.example/v2/mcp', bearer_token_env_var: 'OMS_TOKEN', tool_timeout_sec: 120 })
    const st = await engine.getStatus()
    expect(st.items.find((i) => i.key === 'mcp:oms')!.targets.every((t) => t.state === 'ok')).toBe(true)
  })

  it('archivio e Codex modificati entrambi: Claude si aggiorna, Codex aspetta la scelta', async () => {
    const def = YAML.parse(await fs.readFile(archived('oms'), 'utf8'))
    await fs.writeFile(archived('oms'), YAML.stringify({ ...def, url: 'https://archivio/mcp' }))
    await fs.writeFile(codexToml(), replaceTomlTable(await fs.readFile(codexToml(), 'utf8'), ['mcp_servers', 'oms'], { url: 'https://codex/mcp', bearer_token_env_var: 'OMS_TOKEN', tool_timeout_sec: 120 }))
    const st = await engine.verifyAndHeal('watcher')
    const item = st.items.find((i) => i.key === 'mcp:oms')!
    expect(item.targets.map((t) => t.state)).toEqual(['ok', 'conflict'])
    expect((await readJson(claudeJson())).mcpServers.oms.url).toBe('https://archivio/mcp')
    const plan = await engine.planRealign()
    const pull = plan.actions.find((a) => a.id === 'conflict:mcp:oms:mcp-codex:pull')!
    expect(pull).toBeTruthy()
    await engine.apply(plan.id, [pull.id])
    expect(YAML.parse(await fs.readFile(archived('oms'), 'utf8')).url).toBe('https://codex/mcp')
    expect((await readJson(claudeJson())).mcpServers.oms.url).toBe('https://codex/mcp')
  })

  it('un token scritto in chiaro in un’app non entra mai nell’archivio', async () => {
    const cj = await readJson(claudeJson())
    cj.mcpServers.oms.headers = { Authorization: 'Bearer sk-literal-1234567890' }
    await fs.writeFile(claudeJson(), JSON.stringify(cj, null, 2))
    const st = await engine.verifyAndHeal('watcher')
    const t = st.items.find((i) => i.key === 'mcp:oms')!.targets.find((x) => x.target === 'mcp-claude')!
    expect(t.state).toBe('conflict')
    expect(t.detail).toMatch(/in chiaro/)
    expect(await fs.readFile(archived('oms'), 'utf8')).not.toMatch(/sk-literal/)
    const plan = await engine.planRealign()
    expect(plan.actions.filter((a) => a.itemKey === 'mcp:oms').map((a) => a.op)).toEqual(['push'])
    await engine.apply(plan.id, plan.actions.filter((a) => a.itemKey === 'mcp:oms').map((a) => a.id))
    expect((await readJson(claudeJson())).mcpServers.oms.headers).toEqual({ Authorization: 'Bearer ${OMS_TOKEN}' })
  })

  it('il ripristino del backup toglie il server aggiunto e lo esclude dalla gestione', async () => {
    const backups = await engine.getBackups()
    const b = backups.find((x) => x.entries.some((e) => e.kind === 'mcp' && e.mcpName === 'crm'))!
    const plan = await engine.planRestore(b.id)
    expect(plan.actions).toHaveLength(2)
    await engine.apply(plan.id, plan.actions.map((a) => a.id))
    expect((await readJson(claudeJson())).mcpServers.crm).toBeUndefined()
    expect((await readToml(codexToml())).mcp_servers.crm).toBeUndefined()
    expect((await loadManifest(settings.ssotPath))!.mcp.crm).toBeUndefined()
    expect((await fs.readFile(codexToml(), 'utf8')).startsWith('# configurazione personale')).toBe(true)
  })
})
