import { promises as fs } from 'node:fs'
import path from 'node:path'
import { toolChoice, type ToolChoice, USER_SKILL_OFF, type AppId, type ToolAppId, type DriftNote, type Instance, type Inventory, type Location, type McpServerDef, type ProjectInfo, type ProjectOverride, type ScanPhase, type ToolSearchSetting } from '@shared/types'
import type { ClaudeConnector } from '@shared/claudeMcp'
import { exists, isDir, listDirs, normalize, readJson, readJsonc, readText, realPath } from '../core/fsutil'
import { openCodeConfigFiles, resolvePaths, type ResolvedPaths } from '../paths/resolver'
import { appBudget, installedHere, isClaudeLocal, pluginNameOf, pluginOffReason, shadowedPlugins } from '@shared/budget'
import { tr } from '@shared/i18n'
import { Collector } from './collector'
import { projectInstalls, scanCursorPlugins, type PluginEntry } from './cursorPlugins'
import { claudeMarkets, installedEntry, codexMarkets, pluginParts, pluginSupport } from './pluginParts'
import { classifySyncedSkill, syncedPlugins } from './synced'
import { parseClaudeMcpMap, parseCodexToml, parseMcpServersFile, parseOpenCodeMcp, type CodexConfig, type ParsedMcp } from './parsers'

export interface ScanOptions {
  native?: string[]
  roots: string[]
  excludeDirs: string[]
  maxDepth: number
  /** Strumenti da trattare come non installati, solo per l'inventario: i percorsi risolti (e le cartelle protette) non cambiano. */
  hiddenTools?: ToolChoice[]
  /** Limite di sicurezza sul numero di cartelle visitate. */
  maxDirs?: number
  /** Avvisa a ogni fase (per Poly, la mascotte): solo nomi di fase e cartelle root. */
  onPhase?: (phase: ScanPhase) => void
}

export interface ScanResult {
  inventory: Inventory
  mcpDefs: Map<string, McpServerDef>
}

interface ClaudeSettings {
  enabledPlugins?: Record<string, boolean>
  deniedMcpServers?: { serverName?: string }[]
  disabledMcpjsonServers?: string[]
  skillOverrides?: Record<string, unknown>
  env?: Record<string, unknown>
  permissions?: { deny?: unknown }
}

/**
 * Quando Claude carica gli schemi MCP secondo un settings.json (documentazione: "Configure tool search").
 * CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS spegne tool search, ma non in Claude Desktop con accesso a un account: lì non si conta.
 * Le variabili impostate solo nel terminale di un avvio non si vedono da qui.
 */
export function toolSearchMode(s: ClaudeSettings | undefined, app: AppId): ToolSearchSetting['mode'] | undefined {
  const deny = Array.isArray(s?.permissions?.deny) ? s.permissions.deny : []
  if (deny.some((d) => d === 'ToolSearch' || d === 'ToolSearch(*)')) return 'off'
  if (app !== 'claude' && /^(?:1|true|yes|on)$/i.test(String(s?.env?.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS ?? ''))) return 'off'
  const v = String(s?.env?.ENABLE_TOOL_SEARCH ?? '').trim().toLowerCase()
  if (!v) return undefined
  if (/^(?:false|0|no|off)$/.test(v)) return 'off'
  const auto = /^auto(?::(\d{1,3}))?$/.exec(v)
  return auto ? Math.min(100, Number(auto[1] ?? 10)) : 'on'
}

/** Valore di skillOverrides per una skill: le skill di claude.ai valgono anche col prefisso (es. anthropic-skills:pdf), verificato il 10/12/2026. */
export function skillOverrideFor(map: Record<string, unknown> | undefined, inst: Pick<Instance, 'name' | 'source'>): unknown {
  if (!map) return undefined
  if (inst.name in map) return map[inst.name]
  if (inst.source === 'claude.ai') for (const [k, v] of Object.entries(map)) if (k.endsWith(`:${inst.name}`)) return v
  return undefined
}

interface ClaudeStateJson {
  /** Connettori di claude.ai a cui Claude Code si è collegato almeno una volta. */
  claudeAiMcpEverConnected?: unknown
  mcpServers?: Record<string, unknown>
  projects?: Record<string, { mcpServers?: Record<string, unknown>; disabledMcpjsonServers?: string[]; enabledMcpjsonServers?: string[]; disabledMcpServers?: string[] }>
}

/** Il .claude.json di una home di Claude, con i suoi settings utente. account: solo per i profili Orca. */
type StateFile = { file: string; state: ClaudeStateJson; settings?: ClaudeSettings; account?: string }

export async function scan(opts: ScanOptions, paths?: ResolvedPaths): Promise<ScanResult> {
  const t0 = Date.now()
  const hidden = opts.hiddenTools ?? []
  const resolved = paths ?? (await resolvePaths())
  const P = hidden.includes('orca') ? { ...resolved, orca: { claudeHomes: [], codexHomes: [] } } : resolved
  const claude = !hidden.includes('claude')
  const codex = !hidden.includes('codex')
  const c = new Collector(P.home)
  const drift: DriftNote[] = []
  const toolSearch: ToolSearchSetting[] = []
  const phase = (p: ScanPhase) => {
    try {
      opts.onPhase?.(p)
    } catch {
      // chi ascolta non ferma la scansione
    }
  }

  // ---------------- Livello macchina ----------------
  if (claude) phase({ step: 'claude' })
  for (const dir of P.machine.claudeManaged) {
    const loc = c.location(`machine:claude:${dir}`, tr('Claude Code · policy gestite', 'Claude Code · managed policies'), 'machine', dir, ['claude', 'orca-claude'], true)
    c.mcp(parseClaudeMcpMap(await readJson(path.join(dir, 'managed-mcp.json'))), loc)
    await c.instructions(path.join(dir, 'CLAUDE.md'), loc)
    await c.skillsDir(path.join(dir, 'skills'), loc)
  }
  for (const dir of P.machine.codex) {
    const loc = c.location(`machine:codex:${dir}`, tr('Codex · configurazione di sistema', 'Codex · system config'), 'machine', dir, ['codex', 'orca-codex'], true)
    for (const f of ['managed_config.toml', 'config.toml']) {
      const t = await readText(path.join(dir, f))
      if (t) c.mcp(parseCodexToml(t).mcp, loc)
    }
    await c.skillsDir(path.join(dir, 'skills'), loc)
    await c.instructions(path.join(dir, 'AGENTS.md'), loc)
  }

  // ---------------- Livello utente ----------------
  // Claude Desktop (chat): mcpServers ed estensioni installate
  for (const cfg of claude ? P.claude.desktopConfigs : []) {
    const variant = /claude-3p/i.test(cfg) ? ' (3p)' : ''
    const loc = c.location(`user:claude-desktop:${cfg}`, `Claude Desktop${variant} · claude_desktop_config.json`, 'user', cfg, ['claude'])
    c.mcp(parseClaudeMcpMap(await readJson(cfg)), loc)
  }
  for (const dataDir of claude ? P.claude.desktopDataDirs : []) await scanDesktopExtensions(c, dataDir)

  // Claude Code (~/.claude) e le home Claude gestite da Orca: stessa struttura, consumatori diversi.
  const claudeState = claude ? (await readJson<ClaudeStateJson>(P.claude.stateJson)) ?? {} : {}
  // Il .claude.json di ogni profilo Orca: lì finiscono i server spenti dal pannello /mcp della chat di Orca.
  const orcaStates: StateFile[] = []
  for (const h of P.orca.claudeHomes) {
    const file = path.join(h, '.claude.json')
    const state = await readJson<ClaudeStateJson>(file)
    if (state) orcaStates.push({ file, state })
  }
  // Altri strumenti installati che leggono le cartelle di Claude e Codex (sola lettura, vedi scanTools).
  const T: ToolDirs = { ...P.tools }
  for (const t of hidden) if (t !== 'claude' && t !== 'codex' && t !== 'orca') delete T[t]
  const tools = (...ids: ToolAppId[]): AppId[] => ids.filter((t) => T[t])
  // OpenCode legge ~/.claude/CLAUDE.md solo se manca il suo AGENTS.md globale (documentazione di OpenCode, non verificato).
  const opencodeAgents = T.opencode ? await exists(path.join(T.opencode, 'AGENTS.md')) : true
  const mainClaude: ClaudeHomeScan = !claude && !T.cursor && !T.opencode
    ? { home: P.claude.home, userMcp: [], pluginIds: new Map() }
    : await scanClaudeHome(c, P.claude.home, P.claude.stateJson, 'claude', 'Claude', false, undefined, {
        skills: tools('opencode', 'cursor'),
        instructions: opencodeAgents ? [] : tools('opencode')
      })
  const userMode = toolSearchMode(mainClaude.settings, 'claude')
  if (userMode !== undefined) toolSearch.push({ apps: ['claude'], mode: userMode, file: path.join(P.claude.home, 'settings.json') })
  if (P.orca.claudeHomes.length || P.orca.codexHomes.length) phase({ step: 'orca' })
  for (const h of P.orca.claudeHomes) {
    const id = orcaAccount(h)
    const orca = await scanClaudeHome(c, h, path.join(h, '.claude.json'), 'orca-claude', tr(`Orca · Claude (profilo ${id.slice(0, 8)})`, `Orca · Claude (profile ${id.slice(0, 8)})`), true, id)
    const mode = toolSearchMode(orca.settings, 'orca-claude')
    if (mode !== undefined) toolSearch.push({ apps: ['orca-claude'], account: id, mode, file: path.join(h, 'settings.json') })
    const own = orcaStates.find((o) => o.file === path.join(h, '.claude.json'))
    if (own) await scanLocalMcp(c, Object.assign(own, { settings: orca.settings, account: id }), 'orca-claude', tr(`Orca · Claude (profilo ${id.slice(0, 8)}) · MCP locali (.claude.json)`, `Orca · Claude (profile ${id.slice(0, 8)}) · local MCP servers (.claude.json)`))
    if (claude) drift.push(...compareClaudeHomes(mainClaude, orca))
  }

  // Codex (~/.codex) e le home Codex di Orca (una per account)
  if (codex) phase({ step: 'codex' })
  const mainCodex: CodexHomeScan = !codex && !T.cursor ? { home: P.codex.home } : await scanCodexHome(c, P.codex.home, 'codex', 'Codex', false, undefined, tools('cursor'))
  const agentsLoc = c.location('user:agents:skills', '~/.agents/skills', 'user', P.codex.agentsSkills, ['codex', 'orca-codex', ...tools('opencode', 'cursor', 'copilot', 'antigravity')])
  if (codex || !hidden.includes('orca') || Object.keys(T).length) await c.skillsDir(P.codex.agentsSkills, agentsLoc, { toggles: codex ? mainCodex.cfg?.skillToggles : undefined })
  for (const h of P.orca.codexHomes) {
    const id = orcaAccount(h)
    const orcaCodex = await scanCodexHome(c, h, 'orca-codex', `Orca · Codex (account ${id.slice(0, 8)})`, true, id)
    if (codex) drift.push(...compareCodexHomes(mainCodex, orcaCodex))
  }

  if (claude && codex) await markSupport(c, P.claude.home, mainCodex)

  if (Object.keys(T).length) {
    phase({ step: 'tools' })
    await scanTools(c, T)
  }

  // MCP "local scope" di Claude: definiti in ~/.claude.json per singolo progetto (quelli dei profili Orca, sopra)
  const claudeFile: StateFile = { file: P.claude.stateJson, state: claudeState, settings: mainClaude.settings }
  await scanLocalMcp(c, claudeFile, 'claude', tr('Claude · MCP locali (~/.claude.json)', 'Claude · local MCP servers (~/.claude.json)'))

  // ---------------- Livello progetti ----------------
  const trusted = new Set((mainCodex.cfg?.trustedProjects ?? []).map((p) => normalize(p)))
  const projectMarkers = [...PROJECT_MARKERS, ...TOOL_MARKERS.filter(([t]) => T[t]).map(([, m]) => m)]
  const projects: ProjectInfo[] = []
  const exclude = new Set(opts.excludeDirs.map((d) => d.toLowerCase()))
  let visited = 0
  const maxDirs = opts.maxDirs ?? 60000
  for (const root of opts.roots) {
    phase({ step: 'projects', root })
    if (!(await isDir(root))) {
      c.issue(root, tr('cartella root non trovata', 'project folder not found'))
      continue
    }
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (++visited > maxDirs) return
      let ents: import('node:fs').Dirent[]
      try {
        ents = await fs.readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      const names = new Set(ents.map((e) => e.name))
      const markers = projectMarkers.filter((m) => names.has(m))
      if (markers.length) {
        projects.push(await scanProject(c, dir, root, markers, claudeFile, orcaStates, trusted, T))
        // settings.local.json dopo settings.json: vince l'ultimo, come in Claude Code.
        if (names.has('.claude')) for (const f of ['settings.json', 'settings.local.json']) {
          const file = path.join(dir, '.claude', f)
          const s = await readJson<ClaudeSettings>(file)
          for (const app of ['claude', 'orca-claude'] as const) {
            const mode = toolSearchMode(s, app)
            if (mode !== undefined) toolSearch.push({ apps: [app], project: dir, mode, file })
          }
        }
      }
      if (depth >= opts.maxDepth) return
      for (const e of ents) {
        // Niente link (evita cicli e doppioni), niente cartelle nascoste o escluse.
        if (!e.isDirectory() || e.isSymbolicLink()) continue
        if (e.name.startsWith('.') || exclude.has(e.name.toLowerCase())) continue
        await walk(path.join(dir, e.name), depth + 1)
      }
    }
    await walk(root, 0)
  }
  if (visited > maxDirs) c.issue(opts.roots.join(', '), tr(`scansione interrotta dopo ${maxDirs} cartelle: riduci la profondità o aggiungi esclusioni`, `scan stopped after ${maxDirs} folders: reduce the depth or add exclusions`))
  if (T.cursor) await scanCursorPlugins(c, T.cursor, mainClaude.installed, mainClaude.settings?.enabledPlugins, projects)

  // Collega i location "MCP locali" ai progetti trovati
  for (const loc of c.locations.values()) {
    if (!isClaudeLocal(loc)) continue
    const proj = projects.find((p) => normalize(p.path) === normalize(loc.project ?? ''))
    if (proj) proj.locationIds.push(loc.id)
  }

  // Le cartelle condivise restano visibili per gli altri client che le leggono.
  if (hidden.length) {
    const visible = (app: AppId) => !hidden.includes(toolChoice(app))
    for (const loc of c.locations.values()) {
      loc.consumers = loc.consumers.filter(visible)
      if (!loc.consumers.length) c.locations.delete(loc.id)
    }
    c.instances = c.instances.filter(i => c.locations.has(i.locationId))
    const hashes = new Set(c.instances.map(i => i.mcpConfigHash))
    for (const hash of c.mcpDefs.keys()) if (!hashes.has(hash)) c.mcpDefs.delete(hash)
    for (const p of projects) {
      p.locationIds = p.locationIds.filter(id => c.locations.has(id))
      if (p.overrides) p.overrides = p.overrides.filter(o => {
        o.apps = o.apps.filter(visible)
        return o.apps.length
      })
    }
  }

  const connectors = await claudeConnectors([
    ...(claude ? [{ app: 'claude' as const, home: P.claude.home, state: claudeState }] : []),
    ...orcaStates.map((o) => ({ app: 'orca-claude' as const, home: path.dirname(o.file), state: o.state }))
  ])
  const inventory: Inventory = {
    hiddenTools: hidden,
    scannedAt: new Date().toISOString(),
    durationMs: Date.now() - t0,
    platform: P.platform,
    locations: [...c.locations.values()],
    instances: c.instances,
    entities: c.entities(opts.native),
    projects,
    issues: c.issues,
    drift,
    ...(connectors.length && { connectors }),
    ...(toolSearch.length && { toolSearch })
  }
  // Solo i progetti già collegati. La scansione segnala il drift senza applicare piani.
  // Quelli in archivio (mirroring) li verifica e aggiorna il motore.
  const refs = c.instances.filter(i => i.source === 'poly-reference' && !i.mirror)
  if (refs.length) for (const project of projects) {
    const here = refs.filter(i => project.locationIds.includes(i.locationId))
    if (!here.length) continue
    const active = new Map((['claude', 'codex'] as const).flatMap(app =>
      appBudget(inventory, new Map(), app, project.path).items.map(({ inst }) => [inst.id, inst] as const)))
    const stale = here.filter(i => {
      const source = i.referenceTo && active.get(i.referenceTo)
      const app = c.locations.get(i.locationId)!.consumers[0]
      return !source || i.referenceStale || c.instances.some(other => {
        if (other === i || other.kind !== 'skill' || other.name.toLowerCase() !== i.name.toLowerCase()) return false
        // Un plugin spento in questa repo non carica la sua copia: il riferimento la sostituisce.
        if (other.source?.startsWith('plugin:') && !active.has(other.id)) return false
        const loc = c.locations.get(other.locationId)!
        return (!loc.project || loc.project === project.path) && loc.consumers.includes(app)
      })
    })
    if (stale.length) {
      project.staleReferences = stale.map(i => i.name)
      project.staleByTarget = {}
      for (const i of stale) {
        const app = c.locations.get(i.locationId)!.consumers[0]
        if (app === 'claude' || app === 'codex' || app === 'opencode')
          project.staleByTarget[app] = (project.staleByTarget[app] ?? 0) + 1
      }
      c.issue(project.path, tr('Verifica i riferimenti di Poly Bridge · ', 'Review Poly Bridge references · ') + project.staleReferences.join(', '))
    }
  }
  return { inventory, mcpDefs: c.mcpDefs }
}

export const PROJECT_MARKERS = ['.git', 'AGENTS.md', 'CLAUDE.md', 'CLAUDE.local.md', '.mcp.json', '.claude', '.codex', '.agents', '.orca']
/** Segni di progetto degli altri strumenti: contano solo se lo strumento è installato. */
const TOOL_MARKERS: [ToolAppId, string][] = [
  ['opencode', '.opencode'],
  ['opencode', 'opencode.json'],
  ['opencode', 'opencode.jsonc'],
  ['cursor', '.cursor'],
  ['cursor', '.cursorrules'],
  ['antigravity', '.agent'],
  ['antigravity', 'GEMINI.md']
]

type ToolDirs = NonNullable<ResolvedPaths['tools']>

const parseCursorMcp = (json: unknown) => parseMcpServersFile(json, { ignoreDisabled: true })

/** `disabledMcpServers` delle impostazioni di Copilot CLI: quelle utente valgono ovunque, quelle in .github/copilot del progetto solo lì (verificato con la CLI 1.0.129 il 31/12/2026). */
async function copilotOff(file: string): Promise<Set<string>> {
  const list = ((await readJsonc(file)) as { disabledMcpServers?: unknown } | undefined)?.disabledMcpServers
  return new Set(Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [])
}
const markCopilotOff = (list: ReturnType<typeof parseMcpServersFile>, off: Set<string>) =>
  list.map((m) => (off.has(m.name) ? { ...m, enabled: false, disabledReason: tr('spento nelle impostazioni di Copilot', 'disabled in the Copilot settings') } : m))
const parseCopilotMcp = (json: unknown) => parseMcpServersFile(json, { ignoreEnabled: true })

/** Nome della cartella di un progetto in ~/.cursor/projects: il percorso con ogni gruppo di caratteri non alfanumerici diventato "-" (verificato con la CLI il 12/12/2026). */
export function cursorProjectSlug(dir: string): string {
  return dir.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

/**
 * Le cartelle proprie degli altri strumenti di coding, in sola lettura: PolyContext non ci scrive.
 * Verifiche con le CLI e limiti per ciascuno strumento in docs/ARCHITECTURE.md.
 */
async function scanTools(c: Collector, T: ToolDirs): Promise<void> {
  const own = (t: ToolAppId, id: string, label: string, p: string) => c.location(`user:${t}:${id}:${p}`, label, 'user', p, [t], true)
  const mcpFile = async (t: ToolAppId, file: string, label: string, parse: (json: unknown) => ReturnType<typeof parseMcpServersFile>) => {
    if (!(await exists(file))) return
    const json = await readJsonc(file)
    if (json === undefined && (await readText(file))?.trim()) c.issue(file, tr(`${label}: file non valido`, `${label}: file is not valid`))
    c.mcp(parse(json), own(t, 'mcp', label, file))
  }
  if (T.opencode) {
    const d = T.opencode
    await c.instructions(path.join(d, 'AGENTS.md'), own('opencode', 'base', `OpenCode · ${shortHome(d)}`, d))
    await c.skillsDir(path.join(d, 'skills'), own('opencode', 'skills', 'OpenCode · skills/', path.join(d, 'skills')))
    // skill/ al singolare: il nome di prima, ancora letto da OpenCode.
    if (await isDir(path.join(d, 'skill'))) await c.skillsDir(path.join(d, 'skill'), own('opencode', 'skill', 'OpenCode · skill/', path.join(d, 'skill')))
    for (const f of openCodeConfigFiles(d)) await mcpFile('opencode', f, `OpenCode · ${path.basename(f)}`, parseOpenCodeMcp)
  }
  if (T.cursor) {
    const d = T.cursor
    own('cursor', 'base', `Cursor · ${shortHome(d)}`, d)
    await c.skillsDir(path.join(d, 'skills'), own('cursor', 'skills', 'Cursor · skills/', path.join(d, 'skills')))
    await mcpFile('cursor', path.join(d, 'mcp.json'), 'Cursor · mcp.json', parseCursorMcp)
  }
  if (T.copilot) {
    const d = T.copilot
    await c.instructions(path.join(d, 'copilot-instructions.md'), own('copilot', 'base', `GitHub Copilot · ${shortHome(d)}`, d))
    await c.skillsDir(path.join(d, 'skills'), own('copilot', 'skills', 'GitHub Copilot · skills/', path.join(d, 'skills')))
    const off = await copilotOff(path.join(d, 'settings.json'))
    await mcpFile('copilot', path.join(d, 'mcp-config.json'), 'GitHub Copilot · mcp-config.json', (json) => markCopilotOff(parseCopilotMcp(json), off))
  }
  if (T.antigravity) {
    const d = T.antigravity
    const base = own('antigravity', 'base', `Antigravity · ${shortHome(d)}`, d)
    for (const f of ['GEMINI.md', 'AGENTS.md', path.join('config', 'GEMINI.md'), path.join('config', 'AGENTS.md')]) await c.instructions(path.join(d, f), base, f.replace(/\\/g, '/'))
    for (const rel of ['skills', 'config/skills']) {
      const dir = path.join(d, rel)
      await c.skillsDir(dir, own('antigravity', 'skills', `Antigravity · ${rel}/`, dir))
    }
    await mcpFile('antigravity', path.join(d, 'config', 'mcp_config.json'), 'Antigravity · mcp_config.json', parseMcpServersFile)
  }
}

// ---------------- Claude Desktop: estensioni (.mcpb / DXT) ----------------

async function scanDesktopExtensions(c: Collector, dataDir: string): Promise<void> {
  const extDir = path.join(dataDir, 'Claude Extensions')
  const exts = await listDirs(extDir)
  if (!exts.length) return
  const loc = c.location(`user:claude-ext:${dataDir}`, tr('Claude Desktop · estensioni', 'Claude Desktop · extensions'), 'user', extDir, ['claude'])
  for (const ext of exts) {
    const manifest = await readJson<{ name?: string; server?: { mcp_config?: Record<string, unknown> } }>(path.join(ext, 'manifest.json'))
    const cfg = manifest?.server?.mcp_config
    if (!cfg) continue
    const settings = await readJson<{ isEnabled?: boolean }>(path.join(dataDir, 'Claude Extensions Settings', `${path.basename(ext)}.json`))
    const name = manifest?.name ?? path.basename(ext)
    const parsed = parseClaudeMcpMap({ mcpServers: { [name]: cfg } }, { __dirname: ext })
    for (const p of parsed) {
      p.def.args = p.def.args?.map((a) => a.replace(/\$\{__dirname\}/g, ext))
      p.def.command = p.def.command?.replace(/\$\{__dirname\}/g, ext)
      if (settings?.isEnabled === false) {
        p.enabled = false
        p.disabledReason = tr('estensione disattivata', 'extension off')
      }
    }
    c.mcp(parsed, loc, `estensione:${name}`)
  }
}

/** claude-profiles/<id>/home, codex-accounts/<id>/home → id del profilo o dell'account. */
const orcaAccount = (home: string) => path.basename(path.dirname(home))

// ---------------- Claude Code home ----------------

interface ClaudeHomeScan {
  home: string
  installed?: Record<string, PluginEntry | PluginEntry[]>
  settings?: ClaudeSettings
  userMcp: string[]
  pluginIds: Map<string, boolean>
  instructionsHash?: string
}

const deniedServers = (s: ClaudeSettings | undefined) =>
  new Set((Array.isArray(s?.deniedMcpServers) ? s.deniedMcpServers : []).flatMap((d) => d?.serverName || []))

type ClaudeProjectState = NonNullable<ClaudeStateJson['projects']>[string]

/**
 * I server definiti nel progetto a cui Claude non si collega, con il motivo: spenti da /mcp nella voce del progetto o in
 * deniedMcpServers, dell'utente o del repo. Per quelli di .mcp.json anche i rifiuti (disabledMcpjsonServers), negli stessi posti.
 * Verificato con Claude Code vero in test/orca-mcp-e2e.test.ts. Le eccezioni del progetto in loadBudget valgono solo per i server
 * utente, quindi lo spento si segna sull'istanza.
 */
async function claudeMcpOff(dir: string, { settings, account }: StateFile, entry: ClaudeProjectState | undefined, mcpJson = false): Promise<Map<string, string>> {
  const off = new Map<string, string>()
  const add = (names: Iterable<string> | undefined, reason: string) => {
    for (const n of names ?? []) off.set(n, reason)
  }
  const state = `${account ? '' : '~/'}.claude.json`
  const files: [string, ClaudeSettings | undefined][] = []
  for (const f of ['settings.json', 'settings.local.json']) files.push([`.claude/${f}`, await readJson<ClaudeSettings>(path.join(dir, '.claude', f))])
  files.push(['settings.json', settings])
  if (mcpJson) {
    for (const [f, s] of files) add(Array.isArray(s?.disabledMcpjsonServers) ? s.disabledMcpjsonServers : [], `disabledMcpjsonServers in ${f}`)
    add(entry?.disabledMcpjsonServers, `disabledMcpjsonServers in ${state}`)
  }
  add(entry?.disabledMcpServers, `disabledMcpServers in ${state}`)
  for (const [f, s] of files) add(deniedServers(s), `deniedMcpServers in ${f}`)
  return off
}

const markOff = (parsed: ParsedMcp[], off: Map<string, string>): ParsedMcp[] =>
  parsed.map((m) => (off.has(m.name) ? { ...m, enabled: false, disabledReason: off.get(m.name) } : m))

/** I server di `projects.<percorso>.mcpServers`, in ~/.claude.json o nel .claude.json di un profilo Orca (in sola lettura). */
async function scanLocalMcp(c: Collector, from: StateFile, app: 'claude' | 'orca-claude', label: string): Promise<void> {
  const { file, state, account } = from
  for (const [proj, data] of Object.entries(state.projects ?? {})) {
    const parsed = parseClaudeMcpMap({ mcpServers: data?.mcpServers ?? {} })
    if (!parsed.length) continue
    const p = path.normalize(proj)
    c.mcp(markOff(parsed, await claudeMcpOff(p, from, data)), c.location(`project:${app}-local:${account ? `${account}:` : ''}${normalize(p)}`, label, 'project', file, [app], !!account, p, account))
  }
}

async function scanClaudeHome(
  c: Collector,
  home: string,
  stateJson: string,
  app: AppId,
  label: string,
  readonly: boolean,
  account?: string,
  /** Altri strumenti che leggono anche skills/ e CLAUDE.md di questa home. */
  extra: { skills?: AppId[]; instructions?: AppId[] } = {}
): Promise<ClaudeHomeScan> {
  const res: ClaudeHomeScan = { home, userMcp: [], pluginIds: new Map() }
  if (!(await isDir(home))) return res
  const consumers: AppId[] = [app]
  const base = c.location(`user:${app}:${home}`, `${label} · ${shortHome(home)}`, 'user', home, [app, ...(extra.instructions ?? [])], readonly, undefined, account)
  const skillsLoc = c.location(`user:${app}:skills:${home}`, `${label} · skills/`, 'user', path.join(home, 'skills'), [app, ...(extra.skills ?? [])], readonly, undefined, account)

  res.settings = await readJson<ClaudeSettings>(path.join(home, 'settings.json'))
  const denied = deniedServers(res.settings)

  const instr = await c.instructions(path.join(home, 'CLAUDE.md'), base)
  res.instructionsHash = instr?.contentHash
  // skillOverrides "off" nei settings utente: la skill resta sul disco ma non entra nel contesto (un repo può riaccenderla con "on").
  for (const s of await c.skillsDir(path.join(home, 'skills'), skillsLoc)) {
    if (s.source === 'claude.ai') await classifySyncedSkill(s)
    if (skillOverrideFor(res.settings?.skillOverrides, s) === 'off') {
      s.enabled = false
      s.disabledReason = USER_SKILL_OFF
    }
  }

  const state = await readJson<ClaudeStateJson>(stateJson)
  const userMcp = parseClaudeMcpMap({ mcpServers: state?.mcpServers ?? {} })
  for (const m of userMcp) {
    if (denied.has(m.name)) {
      m.enabled = false
      m.disabledReason = 'deniedMcpServers in settings.json'
    }
  }
  res.userMcp = userMcp.map((m) => m.name)
  if (userMcp.length) c.mcp(userMcp, c.location(`user:${app}:mcp:${stateJson}`, tr(`${label} · MCP utente (.claude.json)`, `${label} · user MCP servers (.claude.json)`), 'user', stateJson, consumers, readonly, undefined, account))

  // Plugin installati (installed_plugins.json v2: ogni voce è un array di installazioni)
  const installed = await readJson<{ plugins?: Record<string, PluginEntry | PluginEntry[]> }>(path.join(home, 'plugins', 'installed_plugins.json'))
  res.installed = installed?.plugins
  const pluginsLoc = c.location(`user:${app}:plugins:${home}`, `${label} · plugin`, 'user', path.join(home, 'plugins'), consumers, readonly, undefined, account)
  const synced = new Map((await syncedPlugins(home, (p, msg) => c.issue(p, msg))).map(p => [p.id, p]))
  const all = new Map<string, PluginEntry | PluginEntry[]>(Object.entries(installed?.plugins ?? {}))
  for (const [id, plugin] of synced) all.set(id, plugin)
  const found = new Map<string, { plugin: Instance; children: Instance[] }>()
  const markets = await claudeMarkets(home)
  for (const [id, raw] of all) {
    const entries = Array.isArray(raw) ? raw : [raw]
    const installedIn = projectInstalls(entries)
    const entry = entries.find((e) => e?.scope === 'user') ?? entries[0]
    if (typeof entry?.installPath !== 'string' || !entry.installPath) continue
    const declared = res.settings?.enabledPlugins?.[id]
    const cloud = synced.get(id)
    const enabled = cloud?.required || (declared ?? cloud?.defaultEnabled ?? true)
    if (!cloud && !installedIn && declared === undefined) c.issue(path.join(home, 'settings.json'), tr(`${label}: plugin ${id} installato ma non dichiarato in enabledPlugins (assunto attivo)`, `${label}: plugin ${id} installed but not declared in enabledPlugins (assumed on)`))
    res.pluginIds.set(id, enabled)
    const dir = entry.installPath
    const children: Instance[] = []
    if (await isDir(dir)) {
      const pluginLoc = c.location(`user:${app}:plugin:${id}:${home}`, `${label} · plugin ${id}`, 'user', dir, consumers, readonly, undefined, account)
      const parts = await readPlugin(c, dir, 'claude', id, markets)
      const skills = await pluginSkills(c, parts.skills, pluginLoc, id)
      if (cloud) for (const s of skills) {
        s.synced = true
        s.organization = cloud.organization
      }
      const mcp = c.mcp(parts.servers, pluginLoc, `plugin:${id}`)
      children.push(...skills, ...mcp)
      if (cloud?.required) for (const ch of children) ch.requiredPlugin = true
      if (!enabled) for (const ch of children) {
        ch.enabled = false
        ch.disabledReason = pluginOffReason()
      }
    } else {
      c.issue(dir, tr(`plugin ${id}: cartella di installazione mancante`, `plugin ${id}: install folder missing`))
    }
    const plugin = c.plugin(id, dir, pluginsLoc, enabled, children, await realPath(dir))
    if (cloud?.required) plugin.requiredPlugin = true
    if (installedIn) plugin.installedIn = installedIn
    const manifest = await readJson<{ name?: unknown }>(path.join(dir, '.claude-plugin', 'plugin.json'))
    for (const i of [plugin, ...children]) i.pluginName = pluginNameOf(id, manifest?.name)
    found.set(id, { plugin, children })
  }
  // Oscurati a livello utente, in questa home. Resta distinto da "spento": un progetto può spegnere il marketplace e riportarli attivi.
  const active = [...found.values()].filter(({ plugin }) => plugin.enabled && installedHere(plugin.installedIn))
  for (const [id, by] of shadowedPlugins(active.map(({ plugin }) => ({ id: plugin.name, name: plugin.pluginName! })))) {
    const { plugin, children } = found.get(id)!
    for (const i of [plugin, ...children]) i.shadowedBy = by
  }
  return res
}

/** Le parti di un plugin installato, con la voce del suo marketplace. Un formato che non conosciamo si segnala e il resto della scansione va avanti. */
async function readPlugin(c: Collector, dir: string, app: 'claude' | 'codex', id: string, markets: Awaited<ReturnType<typeof claudeMarkets>>) {
  const parts = await pluginParts(dir, app, await installedEntry(app, id, markets), { CLAUDE_PLUGIN_ROOT: dir, PLUGIN_ROOT: dir })
  if (!parts) c.issue(dir, tr(`plugin ${id}: formato del manifest non riconosciuto, il contenuto non si legge`, `plugin ${id}: unknown manifest format, its contents can't be read`))
  return parts ?? { skills: [], servers: [] }
}

async function pluginSkills(c: Collector, dirs: string[], loc: Location, id: string): Promise<Instance[]> {
  const out: Instance[] = []
  for (const dir of dirs) {
    const inst = await c.skill(dir, loc, { source: 'plugin:' + id })
    if (inst) out.push(inst)
  }
  return out
}

/** Per ogni plugin di Claude e di Codex, se lo stesso si può avere anche nell'altro. Vale per gli agenti dell'utente, non per i profili di Orca. */
async function markSupport(c: Collector, claudeHome: string, codex: CodexHomeScan): Promise<void> {
  const markets = { claude: await claudeMarkets(claudeHome), codex: await codexMarkets(codex.home, codex.cfg) }
  const of = (app: 'claude' | 'codex') => c.instances.filter((i) => i.locationId.startsWith(`user:${app}:plugin`))
  const all = { claude: of('claude'), codex: of('codex') }
  for (const [app, to] of [['claude', 'codex'], ['codex', 'claude']] as const) {
    const there = new Set(all[to].filter((i) => i.kind === 'plugin' && !i.installedIn).map((i) => i.name))
    for (const p of all[app].filter((i) => i.kind === 'plugin')) {
      // Un plugin installato solo in alcuni progetti nell'altro agente varrebbe ovunque.
      p.support = p.installedIn ? { status: 'absent', reason: tr('è installato solo in alcuni progetti', 'it is installed only in some projects') }
        : there.has(p.name) ? { status: 'installed' }
        : await pluginSupport(to, p.name, p.path, markets[app], markets[to])
      const { status, reason } = p.support
      for (const i of all[app]) if (i.source === `plugin:${p.name}`) i.support = { status, ...(reason ? { reason } : {}) }
    }
  }
}

// ---------------- Codex home ----------------

interface CodexHomeScan {
  home: string
  cfg?: CodexConfig
  instructionsHash?: string
  /** Testo delle istruzioni globali, per riconoscere uno stub che rimanda a un altro AGENTS.md */
  instructionsText?: string
}

async function scanCodexHome(c: Collector, home: string, app: AppId, label: string, readonly: boolean, account?: string, extraSkills: AppId[] = []): Promise<CodexHomeScan> {
  const res: CodexHomeScan = { home }
  if (!(await isDir(home))) return res
  const consumers: AppId[] = [app]
  const base = c.location(`user:${app}:${home}`, `${label} · ${shortHome(home)}`, 'user', home, consumers, readonly, undefined, account)
  const cfgPath = path.join(home, 'config.toml')
  const text = await readText(cfgPath)
  if (text !== undefined) {
    res.cfg = parseCodexToml(text)
    if (res.cfg.parseError) c.issue(cfgPath, tr(`config.toml non valido: ${res.cfg.parseError}`, `config.toml is not valid: ${res.cfg.parseError}`))
    c.mcp(res.cfg.mcp, c.location(`user:${app}:mcp:${cfgPath}`, `${label} · config.toml`, 'user', cfgPath, consumers, readonly, undefined, account))
  }
  const override = path.join(home, 'AGENTS.override.md')
  const instr = (await c.instructions(override, base)) ?? (await c.instructions(path.join(home, 'AGENTS.md'), base))
  res.instructionsHash = instr?.contentHash
  if (instr) res.instructionsText = (await readText(override)) ?? (await readText(path.join(home, 'AGENTS.md')))

  const skillsLoc = c.location(`user:${app}:skills:${home}`, `${label} · skills/`, 'user', path.join(home, 'skills'), [...consumers, ...extraSkills], readonly, undefined, account)
  await c.skillsDir(path.join(home, 'skills'), skillsLoc, { toggles: res.cfg?.skillToggles, bundledOff: res.cfg?.bundledSkills === false })

  // Plugin: cache/<marketplace>/<nome>/<versione>/
  const pluginsLoc = c.location(`user:${app}:plugins:${home}`, `${label} · plugin`, 'user', path.join(home, 'plugins'), consumers, readonly, undefined, account)
  const markets = await codexMarkets(home, res.cfg)
  for (const p of res.cfg?.plugins ?? []) {
    const [name, market] = p.id.split('@')
    const dir = await latestVersionDir(path.join(home, 'plugins', 'cache', market ?? '', name))
    const children: Instance[] = []
    if (dir) {
      const pluginLoc = c.location(`user:${app}:plugin:${p.id}:${home}`, `${label} · plugin ${p.id}`, 'user', dir, consumers, readonly, undefined, account)
      const parts = await readPlugin(c, dir, 'codex', p.id, markets)
      children.push(...(await pluginSkills(c, parts.skills, pluginLoc, p.id)), ...c.mcp(parts.servers, pluginLoc, `plugin:${p.id}`))
      if (!p.enabled) for (const ch of children) {
        ch.enabled = false
        ch.disabledReason = pluginOffReason()
      }
    }
    c.plugin(p.id, dir, pluginsLoc, p.enabled, children)
  }
  return res
}

export async function latestVersionDir(dir: string): Promise<string | undefined> {
  const subs = await listDirs(dir)
  if (!subs.length) return undefined
  const withTime = await Promise.all(subs.map(async (s) => ({ s, t: (await fs.stat(s)).mtimeMs })))
  return withTime.sort((a, b) => b.t - a.t)[0].s
}

// ---------------- Progetto ----------------

async function scanProject(
  c: Collector,
  dir: string,
  root: string,
  markers: string[],
  claudeFile: StateFile,
  orcaStates: StateFile[],
  trusted: Set<string>,
  T: ToolDirs = {}
): Promise<ProjectInfo> {
  const key = normalize(dir)
  const locIds: string[] = []
  const loc = (suffix: string, label: string, p: string, consumers: AppId[], account?: string): Location => {
    const l = c.location(`project:${suffix}:${key}`, label, 'project', p, consumers, false, dir, account)
    locIds.push(l.id)
    return l
  }
  const claudeApps: AppId[] = ['claude', 'orca-claude']
  const codexApps: AppId[] = ['codex', 'orca-codex']
  const tools = (...ids: ToolAppId[]): AppId[] => ids.filter((t) => T[t])

  // Cursor e Copilot leggono anche CLAUDE.md alla radice. OpenCode solo se manca AGENTS.md.
  const hasAgents = await exists(path.join(dir, 'AGENTS.md'))
  const claudeMdTools = [...tools('cursor', 'copilot'), ...(hasAgents ? [] : tools('opencode'))]
  const claudeInstr = loc('claude-instr', 'CLAUDE.md di progetto', dir, [...claudeApps, ...claudeMdTools])
  const claudeOnly = claudeMdTools.length ? loc('claude-instr-local', T.cursor ? '.claude/CLAUDE.md' : 'CLAUDE.local.md · .claude/CLAUDE.md', dir, claudeApps) : claudeInstr
  const claudeLocal = T.cursor ? loc('claude-local-md', 'CLAUDE.local.md', dir, [...claudeApps, 'cursor']) : claudeOnly
  await c.instructions(path.join(dir, 'CLAUDE.md'), claudeInstr, 'CLAUDE.md')
  await c.instructions(path.join(dir, 'CLAUDE.local.md'), claudeLocal)
  await c.instructions(path.join(dir, '.claude', 'CLAUDE.md'), claudeOnly, '.claude/CLAUDE.md')
  if (T.cursor) await c.instructions(path.join(dir, '.cursorrules'), loc('cursor-instr', '.cursorrules', dir, ['cursor']))
  await c.instructions(path.join(dir, 'AGENTS.md'), loc('codex-instr', 'AGENTS.md di progetto', dir, [...codexApps, ...tools('opencode', 'cursor', 'copilot', 'antigravity')]), 'AGENTS.md')
  if (T.copilot) await c.instructions(path.join(dir, '.github', 'copilot-instructions.md'), loc('copilot-instr', '.github/copilot-instructions.md', dir, ['copilot']), '.github/copilot-instructions.md')
  if (T.antigravity) await c.instructions(path.join(dir, 'GEMINI.md'), loc('gemini-instr', 'GEMINI.md di progetto', dir, ['antigravity']), 'GEMINI.md')

  // Skill
  const skills = async (rel: string, suffix: string, consumers: AppId[]) => {
    const d = path.join(dir, ...rel.split('/'))
    if (consumers.length && (await isDir(d))) await c.skillsDir(d, loc(suffix, rel, d, consumers))
  }
  await skills('.claude/skills', 'claude-skills', [...claudeApps, ...tools('opencode', 'cursor', 'copilot')])
  await skills('.agents/skills', 'agents-skills', [...codexApps, ...tools('opencode', 'cursor', 'copilot', 'antigravity')])
  await skills('.codex/skills', 'codex-skills', ['codex', ...tools('cursor')])
  await skills('.opencode/skills', 'opencode-skills', tools('opencode'))
  await skills('.opencode/skill', 'opencode-skill', tools('opencode'))
  await skills('.cursor/skills', 'cursor-skills', tools('cursor'))
  await skills('.github/skills', 'github-skills', tools('copilot'))
  await skills('.agent/skills', 'agent-skills', tools('antigravity'))

  // MCP di progetto (Claude): .mcp.json. Rifiuti e spenti dipendono dalla home: una posizione sola se Claude e i profili Orca
  // spengono gli stessi server, altrimenti una per ogni profilo.
  const mcpJson = path.join(dir, '.mcp.json')
  const hasMcpJson = await exists(mcpJson)
  const copilotRepoFile = path.join(dir, '.github', 'copilot', 'settings.json')
  const copilotRepoOff = T.copilot ? await copilotOff(copilotRepoFile) : new Set<string>()
  const copilotAllOff = T.copilot ? new Set([...copilotRepoOff, ...(await copilotOff(path.join(T.copilot, 'settings.json')))]) : copilotRepoOff
  if (hasMcpJson) {
    const parsed = parseClaudeMcpMap(await readJson(mcpJson), { CLAUDE_PROJECT_DIR: dir })
    const seenBy = async (s: StateFile) => markOff(parsed, await claudeMcpOff(dir, s, findClaudeProject(s.state, dir), true))
    const main = await seenBy(claudeFile)
    const orca = await Promise.all(orcaStates.map(async (s) => ({ account: s.account!, mcp: await seenBy(s) })))
    const same = orca.every((o) => o.mcp.every((m, i) => m.enabled === main[i].enabled))
    // Copilot legge lo stesso file: una posizione sua solo se ne spegne qualcuno.
    const copilotOwn = parsed.some((m) => copilotAllOff.has(m.name))
    c.mcp(main, loc('mcp-json', '.mcp.json', mcpJson, [...(same ? claudeApps : (['claude'] as const)), ...(copilotOwn ? [] : tools('copilot'))]))
    if (copilotOwn) c.mcp(markCopilotOff(parsed, copilotAllOff), loc('mcp-json:copilot', '.mcp.json · GitHub Copilot', mcpJson, ['copilot']))
    if (!same) for (const { account, mcp } of orca) {
      const id = account.slice(0, 8)
      c.mcp(mcp, loc(`mcp-json:orca-claude:${account}`, tr(`.mcp.json · Orca · Claude (profilo ${id})`, `.mcp.json · Orca · Claude (profile ${id})`), mcpJson, ['orca-claude'], account))
    }
  }
  // MCP di progetto degli altri strumenti
  const toolMcp = async (t: ToolAppId, rel: string, suffix: string, parse: (json: unknown) => ReturnType<typeof parseMcpServersFile>) => {
    const f = path.join(dir, ...rel.split('/'))
    if (!T[t] || !(await exists(f))) return
    c.mcp(parse(await readJsonc(f)), loc(suffix, rel, f, [t]))
  }
  await toolMcp('opencode', 'opencode.json', 'opencode-json', parseOpenCodeMcp)
  await toolMcp('opencode', 'opencode.jsonc', 'opencode-jsonc', parseOpenCodeMcp)
  await toolMcp('opencode', '.opencode/opencode.json', 'opencode-dir-json', parseOpenCodeMcp)
  await toolMcp('opencode', '.opencode/opencode.jsonc', 'opencode-dir-jsonc', parseOpenCodeMcp)
  // Cursor spegne i server (anche quelli utente) progetto per progetto, in ~/.cursor/projects/<cartella>/mcp-disabled.json.
  // Il nome viene dalla cartella di lavoro di Cursor: su macOS è il percorso reale (/tmp → /private/tmp), su Windows quello usato.
  let cursorOffFile = ''
  if (T.cursor) {
    const cands = [...new Set([cursorProjectSlug(dir), cursorProjectSlug(await realPath(dir))])].map((s) => path.join(T.cursor!, 'projects', s, 'mcp-disabled.json'))
    for (const f of cands) if (!cursorOffFile && (await exists(f))) cursorOffFile = f
  }
  const cursorOffList = cursorOffFile ? await readJson<unknown>(cursorOffFile) : undefined
  const cursorOff = new Set(Array.isArray(cursorOffList) ? cursorOffList.filter((x): x is string => typeof x === 'string') : [])
  await toolMcp('cursor', '.cursor/mcp.json', 'cursor-mcp', (json) =>
    parseCursorMcp(json).map((m) => (cursorOff.has(m.name) ? { ...m, enabled: false, disabledReason: tr('spento per il progetto in Cursor', 'disabled for the project in Cursor') } : m))
  )
  if (!hasMcpJson) await toolMcp('copilot', '.github/mcp.json', 'github-mcp', (json) => markCopilotOff(parseCopilotMcp(json), copilotAllOff))
  await toolMcp('antigravity', '.agents/mcp_config.json', 'antigravity-mcp', parseMcpServersFile)
  // MCP di progetto (Codex): .codex/config.toml, letto solo se il progetto è trusted
  const codexToml = path.join(dir, '.codex', 'config.toml')
  const t = await readText(codexToml)
  if (t !== undefined) {
    const cfg = parseCodexToml(t)
    const isTrusted = trusted.has(key)
    for (const m of cfg.mcp) if (!isTrusted) {
      m.enabled = false
      m.disabledReason = tr('progetto non trusted in ~/.codex/config.toml', 'project not trusted in ~/.codex/config.toml')
    }
    c.mcp(cfg.mcp, loc('codex-toml', '.codex/config.toml', codexToml, ['codex']))
  }

  return {
    path: dir,
    name: path.basename(dir),
    root,
    isGit: markers.includes('.git'),
    markers,
    locationIds: [...new Set(locIds)].filter((id) => c.instances.some((i) => i.locationId === id)),
    overrides: [
      ...(await projectOverrides(dir, claudeFile.state, orcaStates, trusted.has(key))),
      ...[...cursorOff].map((name): ProjectOverride => ({ apps: ['cursor'], kind: 'mcp', name, value: 'off', file: cursorOffFile })),
      ...[...copilotRepoOff].map((name): ProjectOverride => ({ apps: ['copilot'], kind: 'mcp', name, value: 'off', file: copilotRepoFile }))
    ]
  }
}

/**
 * Eccezioni del progetto su elementi definiti a livello utente: plugin e skill accesi o spenti
 * nei settings di Claude, MCP spenti con deniedMcpServers (vale ovunque) o con /mcp (in Claude e nella chat di Orca), plugin e MCP accesi o spenti nel config.toml di Codex.
 */
async function projectOverrides(dir: string, claudeState: ClaudeStateJson, orcaStates: StateFile[], codexTrusted: boolean): Promise<ProjectOverride[]> {
  const out: ProjectOverride[] = []
  const claudeApps: AppId[] = ['claude', 'orca-claude']
  // settings.json prima, settings.local.json dopo: vince l'ultima (come in Claude Code).
  const seen = new Map<string, number>()
  const put = (o: ProjectOverride) => {
    const k = `${o.apps.join(',')}|${o.kind}|${o.name.toLowerCase()}`
    const i = seen.get(k)
    if (i === undefined) seen.set(k, out.push(o) - 1)
    else out[i] = o
  }
  for (const f of ['settings.json', 'settings.local.json']) {
    const file = path.join(dir, '.claude', f)
    const s = await readJson<{ enabledPlugins?: Record<string, unknown>; skillOverrides?: Record<string, unknown>; deniedMcpServers?: { serverName?: unknown }[] }>(file)
    for (const [id, v] of Object.entries(s?.enabledPlugins ?? {}))
      if (typeof v === 'boolean') put({ apps: claudeApps, kind: 'plugin', name: id, value: v ? 'on' : 'off', file })
    for (const [name, v] of Object.entries(s?.skillOverrides ?? {}))
      if (v === 'on' || v === 'off' || v === 'name-only') put({ apps: claudeApps, kind: 'skill', name, value: v, file })
    // Una voce per app: lo spento da /mcp, qui sotto, vale solo per la sua.
    for (const d of Array.isArray(s?.deniedMcpServers) ? s.deniedMcpServers : [])
      if (typeof d?.serverName === 'string') for (const app of claudeApps) put({ apps: [app], kind: 'mcp', name: d.serverName, value: 'off', file })
  }
  for (const name of findClaudeProject(claudeState, dir)?.disabledMcpServers ?? [])
    put({ apps: ['claude'], kind: 'mcp', name, value: 'off', file: '~/.claude.json' })
  for (const o of orcaStates)
    for (const name of findClaudeProject(o.state, dir)?.disabledMcpServers ?? []) put({ apps: ['orca-claude'], kind: 'mcp', name, value: 'off', file: o.file })
  const codexToml = path.join(dir, '.codex', 'config.toml')
  const t = codexTrusted ? await readText(codexToml) : undefined
  if (t) {
    const cfg = parseCodexToml(t)
    for (const p of cfg.plugins.filter((x) => x.explicit)) put({ apps: ['codex', 'orca-codex'], kind: 'plugin', name: p.id, value: p.enabled ? 'on' : 'off', file: codexToml })
    // Solo le voci parziali (senza command/url) sono eccezioni a un server definito a livello utente.
    for (const m of cfg.mcp)
      if (m.override === 'on' || m.override === 'off') put({ apps: ['codex', 'orca-codex'], kind: 'mcp', name: m.name, value: m.override, file: codexToml })
  }
  return out
}

/** I connettori dell'account claude.ai dai file di Claude: quelli già collegati in passato e quelli che chiedono l'accesso. */
async function claudeConnectors(homes: { app: AppId; home: string; state: ClaudeStateJson }[]): Promise<ClaudeConnector[]> {
  const PREFIX = 'claude.ai '
  const out = new Map<string, ClaudeConnector>()
  for (const { app, home, state } of homes) {
    const settings = await readJson<{ disableClaudeAiConnectors?: unknown; deniedMcpServers?: { serverName?: string }[] }>(path.join(home, 'settings.json'))
    const denied = new Set((Array.isArray(settings?.deniedMcpServers) ? settings.deniedMcpServers : []).map((d) => d?.serverName))
    const cache = await readJson<Record<string, unknown>>(path.join(home, 'mcp-needs-auth-cache.json'))
    const needs = new Set(cache && typeof cache === 'object' ? Object.keys(cache) : [])
    const seen = Array.isArray(state.claudeAiMcpEverConnected) ? state.claudeAiMcpEverConnected : []
    for (const name of new Set([...seen, ...needs])) {
      if (typeof name !== 'string' || !name.startsWith(PREFIX)) continue
      const now: ClaudeConnector['state'] = settings?.disableClaudeAiConnectors === true || denied.has(name) ? 'off' : needs.has(name) ? 'needs-auth' : 'seen'
      const prev = out.get(name)
      if (!prev) out.set(name, { name, apps: [app], state: now })
      else {
        if (!prev.apps.includes(app)) prev.apps.push(app)
        // ~/.claude viene per primo: il suo stato resta, salvo che sia spento lì e acceso in Orca.
        if (prev.state === 'off') prev.state = now
      }
    }
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name))
}

function findClaudeProject(state: ClaudeStateJson, dir: string) {
  const k = normalize(dir)
  for (const [p, v] of Object.entries(state.projects ?? {})) if (normalize(p) === k) return v
  return undefined
}

// ---------------- Drift fra Claude/Codex e le copie gestite da Orca ----------------

function compareClaudeHomes(main: ClaudeHomeScan, orca: ClaudeHomeScan): DriftNote[] {
  const notes: DriftNote[] = []
  const diffs: string[] = []
  const ids = new Set([...main.pluginIds.keys(), ...orca.pluginIds.keys()])
  for (const id of ids) {
    const a = main.settings?.enabledPlugins?.[id]
    const b = orca.settings?.enabledPlugins?.[id]
    if (a !== b) diffs.push(`${id}: Claude=${fmt(a)} · Orca=${fmt(b)}`)
  }
  if (diffs.length)
    notes.push({
      title: tr('Plugin abilitati diversamente fra Claude e Orca · Claude', 'Plugins enabled differently in Claude and Orca · Claude'),
      detail: diffs.join('\n'),
      paths: [path.join(main.home, 'settings.json'), path.join(orca.home, 'settings.json')]
    })
  const so = (h: ClaudeHomeScan) => h.settings?.skillOverrides ?? {}
  const skillDiffs = [...new Set([...Object.keys(so(main)), ...Object.keys(so(orca))])]
    .filter((k) => so(main)[k] !== so(orca)[k])
    .map((k) => `${k}: Claude=${String(so(main)[k] ?? '—')} · Orca=${String(so(orca)[k] ?? '—')}`)
  if (skillDiffs.length)
    notes.push({
      title: tr('Skill spente diversamente fra Claude e Orca · Claude', 'Skills turned off differently in Claude and Orca · Claude'),
      detail: skillDiffs.join('\n'),
      paths: [path.join(main.home, 'settings.json'), path.join(orca.home, 'settings.json')]
    })
  const onlyMain = main.userMcp.filter((n) => !orca.userMcp.includes(n))
  const onlyOrca = orca.userMcp.filter((n) => !main.userMcp.includes(n))
  if (onlyMain.length || onlyOrca.length)
    notes.push({
      title: tr('MCP utente diversi fra Claude e Orca · Claude', 'User MCP servers differ between Claude and Orca · Claude'),
      detail: [onlyMain.length ? tr(`solo Claude: ${onlyMain.join(', ')}`, `Claude only: ${onlyMain.join(', ')}`) : '', onlyOrca.length ? tr(`solo Orca: ${onlyOrca.join(', ')}`, `Orca only: ${onlyOrca.join(', ')}`) : ''].filter(Boolean).join('\n'),
      paths: [path.join(main.home, '..', '.claude.json'), path.join(orca.home, '.claude.json')]
    })
  return notes
}

function compareCodexHomes(main: CodexHomeScan, orca: CodexHomeScan): DriftNote[] {
  const notes: DriftNote[] = []
  const a = new Set(main.cfg?.mcp.map((m) => m.name) ?? [])
  const b = new Set(orca.cfg?.mcp.map((m) => m.name) ?? [])
  const onlyMain = [...a].filter((n) => !b.has(n))
  const onlyOrca = [...b].filter((n) => !a.has(n))
  if (onlyMain.length || onlyOrca.length)
    notes.push({
      title: tr('MCP diversi fra Codex Desktop e Orca · Codex', 'MCP servers differ between Codex Desktop and Orca · Codex'),
      detail: [onlyMain.length ? tr(`solo Codex: ${onlyMain.join(', ')}`, `Codex only: ${onlyMain.join(', ')}`) : '', onlyOrca.length ? tr(`solo Orca: ${onlyOrca.join(', ')}`, `Orca only: ${onlyOrca.join(', ')}`) : ''].filter(Boolean).join('\n'),
      paths: [path.join(main.home, 'config.toml'), path.join(orca.home, 'config.toml')]
    })
  // [[skills.config]] per nome (quelle per percorso dipendono dalla home): l'ultima voce vince, come in Codex.
  const toggles = (h: CodexHomeScan) => new Map((h.cfg?.skillToggles ?? []).filter((t) => t.name).map((t) => [t.name!, t.enabled]))
  const ta = toggles(main)
  const tb = toggles(orca)
  const skillDiffs = [...new Set([...ta.keys(), ...tb.keys()])].filter((n) => (ta.get(n) ?? true) !== (tb.get(n) ?? true)).map((n) => `${n}: Codex=${fmt(ta.get(n))} · Orca=${fmt(tb.get(n))}`)
  if (main.cfg && orca.cfg && main.cfg.bundledSkills !== orca.cfg.bundledSkills)
    skillDiffs.push(`${tr('skill incluse', 'bundled skills')} ([skills.bundled]): Codex=${fmt(main.cfg.bundledSkills)} · Orca=${fmt(orca.cfg.bundledSkills)}`)
  if (skillDiffs.length)
    notes.push({
      title: tr('Skill spente diversamente fra Codex Desktop e Orca · Codex', 'Skills turned off differently in Codex Desktop and Orca · Codex'),
      detail: skillDiffs.join('\n'),
      paths: [path.join(main.home, 'config.toml'), path.join(orca.home, 'config.toml')]
    })
  // Uno stub che chiede di leggere l'AGENTS.md di Codex non è un drift: è il modo scelto per condividerlo.
  const mainAgents = path.join(main.home, 'AGENTS.md').replace(/\\/g, '/').toLowerCase()
  const pointsToMain = !!orca.instructionsText?.replace(/\\/g, '/').toLowerCase().includes(mainAgents)
  if (main.instructionsHash && main.instructionsHash !== orca.instructionsHash && !pointsToMain)
    notes.push({
      title: orca.instructionsHash ? tr('AGENTS.md globale diverso fra Codex e Orca · Codex', 'Global AGENTS.md differs between Codex and Orca · Codex') : tr('Orca · Codex non vede l’AGENTS.md globale', "Orca · Codex doesn't see the global AGENTS.md"),
      detail: tr(`Codex legge ${path.join(main.home, 'AGENTS.md')}; Orca usa CODEX_HOME=${orca.home}.`, `Codex reads ${path.join(main.home, 'AGENTS.md')}; Orca uses CODEX_HOME=${orca.home}.`),
      paths: [path.join(main.home, 'AGENTS.md'), path.join(orca.home, 'AGENTS.md')]
    })
  return notes
}

function fmt(v: boolean | undefined): string {
  return v === undefined ? '—' : v ? 'on' : 'off'
}

function shortHome(p: string): string {
  return p.replace(/^.*[\\/](AppData[\\/]Roaming[\\/]orca)/i, '%APPDATA%\\orca').replace(/^C:\\Users\\[^\\]+/i, '~')
}
