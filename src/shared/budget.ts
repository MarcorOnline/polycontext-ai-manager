// Conto del contesto e uso delle skill: funzioni pure, usate dal renderer (Progetti, Inventario) e dal motore delle regole nel main.
import { CODEX_BUNDLED_OFF, CODEX_SKILL_OFF, USER_SKILL_OFF, isToolApp, type AppId, type ToolAppId, type Entity, type Instance, type Inventory, type Location, type McpProfileResult, type MeasuredContext, type ProjectOverride, type SkillUsage, type SkillUse, type TokenWeight, type ToolSearchSetting } from './types'
import { tr } from './i18n'

export type ProfileMap = Map<string, McpProfileResult>

/** Motivo di un elemento spento col suo plugin: lo scrive lo scanner, il conto dei token lo riconosce in entrambe le lingue. */
export const pluginOffReason = (): string => tr('plugin disattivato', 'plugin off')
const isPluginOff = (r: string | undefined) => r === 'plugin disattivato' || r === 'plugin off'

export const isClaudeApp = (a: AppId) => a === 'claude' || a === 'orca-claude'

// ---------------- Plugin di Claude con lo stesso nome ----------------

/** Plugin sincronizzato da claude.ai (`<name>@synced`). */
export const isSyncedPlugin = (id: string): boolean => id.toLowerCase().endsWith('@synced')

/** Nome con cui Claude confronta i plugin: quello del manifest, o la parte dell'id prima di @. */
export const pluginNameOf = (id: string, manifest?: unknown): string => (typeof manifest === 'string' && manifest ? manifest : id.split('@')[0])

/**
 * Regola di Claude Code (https://code.claude.com/docs/en/plugins/loading.md, "Name conflicts"): fra i plugin attivi nella stessa
 * sessione, uno marketplace e uno @synced con lo stesso nome nel manifest non si caricano insieme, prevale il marketplace.
 * Vale anche per i plugin obbligatori per l'organizzazione. Documentata per le sessioni da terminale.
 * Riceve i plugin attivi di una sola home. Restituisce id della copia oscurata → id di quella che prevale.
 */
export function shadowedPlugins(active: { id: string; name: string }[]): Map<string, string> {
  const own = new Map<string, string>()
  for (const p of active) if (!isSyncedPlugin(p.id) && !own.has(p.name)) own.set(p.name, p.id)
  return new Map(active.flatMap((p) => (isSyncedPlugin(p.id) && own.has(p.name) ? [[p.id, own.get(p.name)!] as const] : [])))
}

/** Acceso e non oscurato a livello utente. Per un progetto vedi claudePluginStates. */
export const isLoaded = (i: Pick<Instance, 'enabled' | 'shadowedBy'>): boolean => i.enabled && !i.shadowedBy

export const shadowText = (by: string): string => tr(`Non caricato: prevale ${by}`, `Not loaded: ${by} takes precedence`)

/** Un plugin installato solo in alcuni progetti non esiste negli altri. */
export const installedHere = (projects: string[] | undefined, projectPath?: string): boolean =>
  !projects || (!!projectPath && projects.some((p) => normDir(p) === normDir(projectPath)))

export interface ClaudePluginState {
  /** Installato e acceso nella sessione, anche se oscurato. */
  active: boolean
  installed: boolean
  shadowedBy?: string
}

const pluginKey = (id: string, account?: string) => `${account ?? ''}|${id.toLowerCase()}`

/** Eccezioni che valgono per l'app nel progetto: quelle del repo, poi quelle simulate. */
function projectOverrides(inv: Pick<Inventory, 'projects'>, app: AppId, projectPath: string | undefined, extra: ProjectOverride[]): Map<string, ProjectOverride['value']> {
  const proj = projectPath?.toLowerCase()
  const project = proj ? inv.projects.find((p) => p.path.toLowerCase() === proj) : undefined
  const ov = new Map<string, ProjectOverride['value']>()
  for (const o of [...(project?.overrides ?? []), ...extra]) if (o.apps.includes(app)) ov.set(`${o.kind}|${o.name.toLowerCase()}`, o.value)
  return ov
}

/**
 * I plugin di Claude in una sessione (a livello utente, o nel progetto con le sue eccezioni), una home alla volta:
 * i plugin di un profilo di Orca non oscurano quelli di un altro. Si legge con claudePluginState. Vuoto per le altre app.
 */
export function claudePluginStates(inv: Pick<Inventory, 'instances' | 'locations' | 'projects'>, app: AppId, projectPath?: string, extra: ProjectOverride[] = []): Map<string, ClaudePluginState> {
  const out = new Map<string, ClaudePluginState>()
  if (!isClaudeApp(app)) return out
  const locs = new Map(inv.locations.map((l) => [l.id, l]))
  const ov = projectOverrides(inv, app, projectPath, extra)
  const homes = new Map<string | undefined, { id: string; name: string }[]>()
  for (const i of inv.instances) {
    if (i.kind !== 'plugin') continue
    const loc = locs.get(i.locationId)
    if (!loc?.consumers.includes(app)) continue
    const o = ov.get(`plugin|${i.name.toLowerCase()}`)
    const installed = installedHere(i.installedIn, projectPath)
    const active = installed && (!!i.requiredPlugin || (o ? o === 'on' : i.enabled))
    out.set(pluginKey(i.name, loc.account), { active, installed })
    if (active) homes.set(loc.account, [...(homes.get(loc.account) ?? []), { id: i.name, name: i.pluginName ?? pluginNameOf(i.name) }])
  }
  for (const [account, active] of homes)
    for (const [id, by] of shadowedPlugins(active)) out.get(pluginKey(id, account))!.shadowedBy = by
  return out
}

/** Lo stato del plugin, o di quello che fornisce l'elemento. */
export function claudePluginState(states: Map<string, ClaudePluginState>, i: Pick<Instance, 'kind' | 'name' | 'source'>, loc: Pick<Location, 'account'> | undefined): ClaudePluginState | undefined {
  const id = i.kind === 'plugin' ? i.name : i.source?.startsWith('plugin:') ? i.source.slice(7) : undefined
  return id ? states.get(pluginKey(id, loc?.account)) : undefined
}

/** Token rilevanti per l'app: Claude per Claude/Orca·Claude, o200k per Codex/Orca·Codex. */
export function tokensFor(w: TokenWeight | undefined, app: AppId): { n: number; exact: boolean } | undefined {
  if (!w) return undefined
  return isClaudeApp(app) ? { n: w.claude, exact: w.claudeExact } : { n: w.openai, exact: true }
}

/**
 * Gli strumenti in sola lettura scelgono una copia per nome. Cursor distingue utente, progetto e singoli plugin.
 * Di norma vince la famiglia di cartelle preferita dallo strumento. OpenCode usa .opencode, poi .agents, poi .claude.
 * A parità vince il progetto. Per Copilot CLI il progetto precede sempre la home, anche fra famiglie diverse.
 */
const TOOL_FAMILIES: Record<ToolAppId, string[][]> = {
  opencode: [['opencode', '.opencode'], ['.agents'], ['.claude']],
  cursor: [['.cursor'], ['.claude'], ['.codex'], ['.agents']],
  copilot: [['.github', '.copilot'], ['.agents'], ['.claude']],
  antigravity: [['.gemini'], ['.agent'], ['.agents']]
}

function toolRank(app: ToolAppId, loc: Location | undefined): number {
  if (!loc) return 99
  const segs = loc.path.split(/[\\/]+/).map((x) => x.toLowerCase()).reverse()
  const fams = TOOL_FAMILIES[app]
  const seg = segs.find((x) => fams.some((f) => f.includes(x)))
  // agy 1.6.2: le skill in config vengono dopo il progetto ma prima di ~/.agents.
  if (app === 'antigravity') {
    if (seg === '.gemini') return segs[0] === 'skills' && segs[1] === 'config' ? 3 : 0
    if (seg === '.agent') return 1
    return loc.level === 'project' ? 2 : 4
  }
  const fam = seg ? fams.findIndex((f) => f.includes(seg)) : fams.length
  if (app === 'copilot') return loc.level === 'project' ? fam : fams.length + 1 + fam
  return fam * 2 + (loc.level === 'project' ? 0 : 1)
}

/** Server "locali" di Claude: quelli di un progetto scritti in ~/.claude.json o nel .claude.json di un profilo Orca. */
export const isClaudeLocal = (loc: Pick<Location, 'id'>): boolean => /^project:(?:orca-)?claude-local:/.test(loc.id)

/**
 * Server MCP con lo stesso nome in più file: Claude si collega una volta sola, con la definizione che prevale: locale,
 * progetto, utente (https://code.claude.com/docs/en/mcp). managed-mcp.json esclude tutte le altre (/docs/en/managed-mcp).
 * Le configurazioni di Claude Desktop vengono dopo quelle di Claude Code. Anche Codex tiene una voce per nome, prima il progetto.
 */
function mcpRank(app: AppId, loc: Location | undefined): number {
  if (loc?.level === 'machine') return isClaudeApp(app) ? 0 : 5
  if (loc?.level === 'project') return isClaudeLocal(loc) ? 1 : 2
  return loc?.id.startsWith('user:claude-desktop:') || loc?.id.startsWith('user:claude-ext:') ? 4 : 3
}

/** Spenti per un'app sola (skillOverrides di Claude, [[skills.config]] di Codex, server MCP spenti o rifiutati in Claude): gli altri strumenti li caricano. */
const APP_ONLY_OFF = new Set([USER_SKILL_OFF, CODEX_SKILL_OFF, CODEX_BUNDLED_OFF])
const appOnlyOff = (reason = ''): boolean => APP_ONLY_OFF.has(reason) || /^(?:denied|disabled)Mcp(?:json)?Servers in /.test(reason)

export function locMap(inv: Inventory): Map<string, Location> {
  return new Map(inv.locations.map((l) => [l.id, l]))
}

/** Le copie di un elemento: le sue istanze senza gli override di progetto, che non hanno una definizione da confrontare. */
export function entityCopies(e: Entity, insts: Map<string, Instance>): Instance[] {
  return e.instanceIds.map((id) => insts.get(id)).filter((i): i is Instance => !!i && !i.override)
}

export function instMap(inv: Inventory): Map<string, Instance> {
  return new Map(inv.instances.map((i) => [i.id, i]))
}

const plus = (...ws: (TokenWeight | undefined)[]): TokenWeight => ({
  openai: ws.reduce((n, w) => n + (w?.openai ?? 0), 0),
  claude: ws.reduce((n, w) => n + (w?.claude ?? 0), 0),
  claudeExact: ws.every((w) => w?.claudeExact ?? true)
})

/**
 * Peso di un server MCP a inizio sessione. Claude (tool search) e Codex caricano gli schemi solo quando servono: all'avvio
 * entrano le istruzioni del server e, per Claude, i nomi degli strumenti. Verificato con i client veri in
 * test/tool-loading-e2e.test.ts. Per gli altri strumenti non è verificato: si contano gli schemi interi.
 * upfront: Claude con tool search spento.
 */
export function mcpWeight(i: Pick<Instance, 'alwaysLoad'>, p: McpProfileResult, app: AppId, upfront = false): TokenWeight {
  if (isToolApp(app) || !p.listed) return p.total
  if (!isClaudeApp(app)) return plus(p.listed.codex, p.instructions?.codex)
  if (upfront || i.alwaysLoad) return plus(p.total, p.instructions?.claude)
  const marked = i.alwaysLoad === false ? [] : p.tools.filter((t) => t.alwaysLoad).map((t) => t.weight)
  return plus(p.listed.claude, p.instructions?.claude, ...marked)
}

/** Peso di un'istanza a inizio sessione nell'app indicata: per gli MCP viene dal profiler. */
export function instanceWeight(i: Instance, profiles: ProfileMap, app: AppId, upfront = false): TokenWeight | undefined {
  if (i.kind === 'mcp') {
    const p = i.mcpConfigHash ? profiles.get(i.mcpConfigHash) : undefined
    return p?.ok ? mcpWeight(i, p, app, upfront) : undefined
  }
  return i.weight
}

/** Schemi di un server MCP, che le app caricano su richiesta. */
export const mcpSchemas = (i: Instance, profiles: ProfileMap): TokenWeight | undefined => {
  const p = i.kind === 'mcp' && i.mcpConfigHash ? profiles.get(i.mcpConfigHash) : undefined
  return p?.ok ? p.total : undefined
}

/** Peso all'avvio di una configurazione MCP per una famiglia di app: il più alto fra i posti in cui è definita. */
export function serverStart(insts: Instance[], inv: Inventory, profiles: ProfileMap, family: SkillUse['family']): TokenWeight | undefined {
  const locs = locMap(inv)
  let best: TokenWeight | undefined
  for (const i of insts) {
    const loc = locs.get(i.locationId)
    for (const app of loc?.consumers ?? []) {
      if (isToolApp(app) || isClaudeApp(app) !== (family === 'claude')) continue
      const w = instanceWeight(i, profiles, app, toolSearchMode(inv, app, loc?.project, loc?.account) === 'off')
      if (w && (!best || w.openai > best.openai)) best = w
    }
  }
  return best
}

/** Quando Claude carica gli schemi: l'impostazione del progetto vince su quella dell'utente, l'ultimo file sul primo. */
export function toolSearchMode(inv: Pick<Inventory, 'toolSearch'>, app: AppId, projectPath?: string, account?: string): ToolSearchSetting['mode'] {
  const mine = (inv.toolSearch ?? []).filter((s) => s.apps.includes(app) && (!s.account || !account || s.account === account))
  const p = projectPath?.toLowerCase()
  return (mine.findLast((s) => p && s.project?.toLowerCase() === p) ?? mine.findLast((s) => !s.project))?.mode ?? 'on'
}

/** Il peso più alto a inizio sessione fra le app che vedono l'elemento acceso. */
export function entityWeight(e: Entity, inv: Inventory, profiles: ProfileMap): TokenWeight | undefined {
  if (e.kind !== 'mcp') return e.weight
  const im = instMap(inv)
  const locs = locMap(inv)
  let best: TokenWeight | undefined
  for (const id of e.instanceIds) {
    const i = im.get(id)
    if (!i || !isLoaded(i)) continue
    const loc = locs.get(i.locationId)
    for (const app of loc?.consumers ?? []) {
      const w = instanceWeight(i, profiles, app, toolSearchMode(inv, app, loc?.project, loc?.account) === 'off')
      if (w && (!best || w.openai > best.openai)) best = w
    }
  }
  return best
}

export interface AppBudget {
  app: AppId
  /** Profilo scelto per il conteggio quando sono presenti più account Orca. */
  account?: string
  total: TokenWeight
  byKind: Record<'skill' | 'instructions' | 'mcp', TokenWeight & { count: number }>
  mcpUnprofiled: number
  /** Schemi MCP che non pesano all'avvio: arrivano quando il modello cerca o usa uno strumento. */
  mcpOnDemand: TokenWeight
  /** Elementi utente accesi, spenti o ridotti dalle eccezioni del repo. */
  overridesApplied: number
  /** Possibili doppioni nella stessa app (stesso nome da location diverse). */
  doubleLoaded: string[]
  items: { inst: Instance; weight?: TokenWeight; loc: Location }[]
}

const zero = (): TokenWeight & { count: number } => ({ openai: 0, claude: 0, claudeExact: true, count: 0 })

/**
 * Cosa vede un'app a inizio sessione: livello macchina + utente (+ progetto se indicato).
 * I plugin non si contano a parte: le loro skill e i loro MCP sono già istanze.
 * extra: eccezioni simulate (suggerimenti), che si aggiungono a quelle del repo e vincono su di esse.
 * Orca: una sessione usa un solo profilo o account (CLAUDE_CONFIG_DIR, CODEX_HOME). Con più account si conta
 * quello che carica di più, e i doppioni di ognuno: le copie in account diversi non si sommano e non sono doppioni.
 */
export function appBudget(inv: Inventory, profiles: ProfileMap, app: AppId, projectPath?: string, extra: ProjectOverride[] = []): AppBudget {
  const accounts = [...new Set(inv.locations.filter((l) => l.account && l.consumers.includes(app)).map((l) => l.account!))]
  if (accounts.length < 2) return sessionBudget(inv, profiles, app, projectPath, extra)
  const all = accounts.map((a) => sessionBudget(inv, profiles, app, projectPath, extra, a))
  const n = (b: AppBudget) => tokensFor(b.total, app)?.n ?? 0
  const top = all.reduce((m, b) => (n(b) > n(m) ? b : m))
  return { ...top, account: accounts[all.indexOf(top)], doubleLoaded: [...new Set(all.flatMap((b) => b.doubleLoaded))] }
}

/** Contesto usato per la soglia di ENABLE_TOOL_SEARCH=auto: con una finestra più ampia la soglia reale è più alta. */
const CONTEXT_WINDOW = 200_000

/** Una sessione dell'app: con account indicato, le location degli altri account di Orca restano fuori. */
function sessionBudget(inv: Inventory, profiles: ProfileMap, app: AppId, projectPath: string | undefined, extra: ProjectOverride[], account?: string): AppBudget {
  const mode = isClaudeApp(app) ? toolSearchMode(inv, app, projectPath, account) : 'on'
  const b = loadBudget(inv, profiles, app, projectPath, extra, account, mode === 'off')
  // auto:N carica tutto all'avvio finché gli schemi restano sotto la soglia.
  return typeof mode === 'number' && b.mcpOnDemand.claude < (CONTEXT_WINDOW * mode) / 100 ? loadBudget(inv, profiles, app, projectPath, extra, account, true) : b
}

function loadBudget(inv: Inventory, profiles: ProfileMap, app: AppId, projectPath: string | undefined, extra: ProjectOverride[], account: string | undefined, upfront: boolean): AppBudget {
  const locs = locMap(inv)
  const byKind = { skill: zero(), instructions: zero(), mcp: zero() }
  const seen = new Set<string>()
  const names = new Map<string, number>()
  const personal = new Set<string>()
  const items: AppBudget['items'] = []
  let mcpUnprofiled = 0
  let mcpOnDemand = plus()
  let overridesApplied = 0
  const proj = projectPath?.toLowerCase()
  const ov = projectOverrides(inv, app, projectPath, extra)
  const plugins = claudePluginStates(inv, app, projectPath, extra)
  const tool = isToolApp(app) ? app : undefined
  const byName = new Set<string>()
  const rank = (i: Instance) => (tool ? toolRank(tool, locs.get(i.locationId)) : i.kind === 'mcp' ? mcpRank(app, locs.get(i.locationId)) : 0)
  const ordered = [...inv.instances].sort((a, b) => rank(a) - rank(b))
  for (const inst of ordered) {
    if (inst.kind === 'plugin') continue
    // Le skill incluse con Codex (.system) le carica solo Codex.
    if (tool && inst.source === 'system') continue
    const loc = locs.get(inst.locationId)
    if (!loc || !loc.consumers.includes(app)) continue
    if (account && loc.account && loc.account !== account) continue
    if (loc.level === 'project' && (!proj || loc.project?.toLowerCase() !== proj)) continue
    // Skill e MCP di un plugin oscurato da uno omonimo, o installato solo in altri progetti: qui nessuna eccezione li accende.
    const owner = claudePluginState(plugins, inst, loc)
    if (owner && (owner.shadowedBy || !owner.installed)) continue
    // Eccezioni del repo: plugin (e quindi le sue skill e i suoi MCP), skill, MCP.
    // skillOverrides vale anche per le skill del progetto (verificato il 10/12/2026); per gli MCP solo quelli utente.
    let enabled = inst.enabled || (!!tool && appOnlyOff(inst.disabledReason))
    let nameOnly = false
    if ((loc.level !== 'project' || inst.kind === 'skill') && ov.size) {
      // In Cursor l'eccezione esclude la versione utente quando il repo ne seleziona una propria.
      const plugin = inst.source?.startsWith('plugin:') && !(tool === 'cursor' && loc.level === 'project')
        ? ov.get(`plugin|${inst.source.slice(7).toLowerCase()}`) : undefined
      // /mcp chiama i server dei plugin "plugin:<plugin>:<server>".
      const pluginMcp = inst.kind === 'mcp' && inst.source?.startsWith('plugin:') ? `mcp|plugin:${inst.source.slice(7).split('@')[0]}:${inst.name}`.toLowerCase() : ''
      // skillOverrides non vale per le skill dei plugin (verificato il 10/12/2026).
      const syncedSkill = inst.source === 'claude.ai' ? ov.get('skill|anthropic-skills:' + inst.name.toLowerCase()) : undefined
      const own = inst.kind === 'skill' && inst.source?.startsWith('plugin:') ? undefined : (ov.get(`${inst.kind}|${inst.name.toLowerCase()}`) ?? syncedSkill ?? (pluginMcp ? ov.get(pluginMcp) : undefined))
      if (plugin === 'off' && enabled && !inst.requiredPlugin) enabled = false
      else if (plugin === 'on' && !enabled && isPluginOff(inst.disabledReason)) enabled = true
      if (own === 'off') enabled = false
      // "on" nel repo riaccende un MCP spento per l'utente, o una skill spenta con skillOverrides nei settings utente.
      else if (own === 'on' && (inst.kind === 'mcp' || inst.disabledReason === USER_SKILL_OFF)) enabled = true
      else if (own === 'name-only') nameOnly = true
      if (enabled !== inst.enabled || nameOnly) overridesApplied++
    }
    if (!enabled) continue
    if (tool && inst.kind !== 'instructions') {
      // Scegli prima per livello, così un collegamento non fa riemergere una copia con priorità inferiore.
      const scope = tool === 'cursor' && inst.kind === 'skill'
        ? (inst.source?.startsWith('plugin:') ? inst.source : loc.level) : ''
      const k = `${inst.kind}|${scope}|${inst.name.toLowerCase()}`
      if (byName.has(k)) continue
      byName.add(k)
    }
    // Fuori dai plugin un server MCP conta una volta per nome: la prima definizione accesa è quella che prevale.
    const dedupe = `${inst.kind}|${inst.name.toLowerCase()}|${(inst.kind !== 'mcp' ? inst.realPath : inst.source?.startsWith('plugin:') ? inst.mcpConfigHash : '')?.toLowerCase()}`
    if (seen.has(dedupe)) continue
    seen.add(dedupe)
    if (inst.kind === 'skill') {
      const key = inst.name.toLowerCase()
      names.set(key, (names.get(key) ?? 0) + 1)
      if (!inst.native) personal.add(key)
    }
    let w = instanceWeight(inst, profiles, app, upfront)
    if (w && inst.kind === 'mcp' && !tool && !(isClaudeApp(app) && (upfront || inst.alwaysLoad))) mcpOnDemand = plus(mcpOnDemand, mcpSchemas(inst, profiles))
    if (w && nameOnly) {
      // Solo il nome in contesto: stima in proporzione ai caratteri di "- nome: descrizione".
      const f = (inst.name.length + 2) / (inst.name.length + 4 + (inst.description?.length ?? 0))
      w = { openai: Math.round(w.openai * f), claude: Math.round(w.claude * f), claudeExact: false }
    }
    items.push({ inst, weight: w, loc })
    const k = byKind[inst.kind]
    k.count++
    if (!w) {
      if (inst.kind === 'mcp') mcpUnprofiled++
      continue
    }
    k.openai += w.openai
    k.claude += w.claude
    k.claudeExact &&= w.claudeExact
  }
  const total: TokenWeight = {
    openai: byKind.skill.openai + byKind.instructions.openai + byKind.mcp.openai,
    claude: byKind.skill.claude + byKind.instructions.claude + byKind.mcp.claude,
    claudeExact: byKind.skill.claudeExact && byKind.instructions.claudeExact && byKind.mcp.claudeExact
  }
  return { app, total, byKind, mcpUnprofiled, mcpOnDemand, overridesApplied, doubleLoaded: [...names].filter(([k, n]) => n > 1 && personal.has(k)).map(([k]) => k), items }
}

/** Nome confrontabile con l'inventario: senza prefisso del plugin ("plugin:skill"), minuscolo. */
export const usageName = (s: string): string => s.toLowerCase().split(':').pop() ?? s.toLowerCase()

const normDir = (p: string) => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()

/** La cartella è il progetto o una sua sottocartella. */
export function inProject(cwd: string, projectPath: string): boolean {
  const c = normDir(cwd)
  const p = normDir(projectPath)
  return c === p || c.startsWith(`${p}\\`)
}

/** Sessioni che hanno usato ogni skill (nome normalizzato), solo nel progetto indicato se c'è. */
export function skillUseCounts(usage: SkillUsage | undefined, family?: SkillUse['family'], projectPath?: string): Map<string, { n: number; last: string }> {
  const out = new Map<string, { n: number; last: string }>()
  if (!usage) return out
  for (const u of usage.uses) {
    if (family && u.family !== family) continue
    if (projectPath && !inProject(u.cwd, projectPath)) continue
    const k = usageName(u.skill)
    const prev = out.get(k)
    out.set(k, { n: (prev?.n ?? 0) + 1, last: prev && prev.last > u.t ? prev.last : u.t })
  }
  return out
}

/** Nome di un server MCP confrontabile fra inventario e cronologie: Claude sostituisce nei nomi ciò che non è lettera, cifra, - o _. */
export const mcpUsageName = (s: string): string => s.toLowerCase().replace(/[^a-z0-9-]/g, '_')

/** Nomi con cui un server MCP compare nelle cronologie: il suo, e per quelli dei plugin "plugin_<plugin>_<server>" (Claude). */
export function mcpUsageKeys(name: string, source?: string): string[] {
  const out = [mcpUsageName(name)]
  if (source?.startsWith('plugin:')) out.push(mcpUsageName(`plugin_${source.slice(7).split('@')[0]}_${name}`))
  return out
}

/** Sessioni che hanno chiamato ogni server MCP (nome di mcpUsageName), solo nel progetto indicato se c'è. */
export function mcpUseCounts(usage: SkillUsage | undefined, family?: SkillUse['family'], projectPath?: string): Map<string, { n: number; last: string }> {
  const out = new Map<string, { n: number; last: string }>()
  for (const u of usage?.mcp ?? []) {
    if (family && u.family !== family) continue
    if (projectPath && !inProject(u.cwd, projectPath)) continue
    const k = mcpUsageName(u.server)
    const prev = out.get(k)
    out.set(k, { n: (prev?.n ?? 0) + 1, last: prev && prev.last > u.t ? prev.last : u.t })
  }
  return out
}

/** Uso di un server MCP dell'inventario, sommando i nomi con cui compare. */
export function mcpUseOf(counts: Map<string, { n: number; last: string }>, name: string, source?: string): { n: number; last: string } | undefined {
  let r: { n: number; last: string } | undefined
  for (const k of mcpUsageKeys(name, source)) {
    const c = counts.get(k)
    if (c) r = { n: (r?.n ?? 0) + c.n, last: r && r.last > c.last ? r.last : c.last }
  }
  return r
}

/** Sessioni recenti da cui si ricava il contesto misurato: poche, perché la configurazione cambia. */
const MEASURED_SESSIONS = 10

export interface MeasuredStart {
  /** Mediana dei token in ingresso della prima richiesta. */
  tokens: number
  sessions: number
  /** Parte dell'input di quelle sessioni riletta dalla cache, da 0 a 1. */
  cached: number
  /** Come si divide la prima richiesta della sessione tipica, in token dell'app: la somma è `tokens`. */
  parts?: MeasuredParts
}

export interface MeasuredParts {
  instructions: number
  skill: number
  /** Server MCP dell'inventario. */
  mcp: number
  /** Server che nessun file locale definisce: connettori dell'account (claude.ai, app di ChatGPT) e server interni dell'app. */
  connectors: number
  memory: number
  hooks: number
  message: number
  /** Il resto: prompt di sistema e strumenti integrati. */
  base: number
}

/** Divide la prima richiesta di una sessione. Le parti sono stime (o200k × fattore per Claude), la base è ciò che avanza. */
function splitStart(c: MeasuredContext, factor: number, inv: Pick<Inventory, 'instances'>): MeasuredParts | undefined {
  if (!c.parts || !Object.keys(c.parts).length) return undefined
  const local = new Set(inv.instances.filter((i) => i.kind === 'mcp').flatMap((i) => mcpUsageKeys(i.name, i.source)))
  const p = c.parts
  const n = (keys: string[]) => Math.round(keys.reduce((s, k) => s + (p[k] ?? 0), 0) * factor)
  const servers = Object.keys(p).filter((k) => k.startsWith('mcp:'))
  const out = {
    instructions: n(['instructions']), skill: n(['skills']), memory: n(['memory']), hooks: n(['hooks']), message: n(['message']),
    mcp: n(servers.filter((k) => local.has(k.slice(4)))), connectors: n(servers.filter((k) => !local.has(k.slice(4))))
  }
  return { ...out, base: Math.max(0, c.first - Object.values(out).reduce((a, b) => a + b, 0)) }
}

/** Quanto ha pesato davvero la prima richiesta nelle ultime sessioni dell'app, nel progetto indicato se c'è. */
export function measuredStart(usage: SkillUsage | undefined, app: AppId, projectPath?: string, inv?: Pick<Inventory, 'instances'>): MeasuredStart | undefined {
  const last = (usage?.contexts ?? [])
    .filter((c) => c.app === app && (!projectPath || inProject(c.cwd, projectPath)))
    .sort((a, b) => b.t.localeCompare(a.t))
    .slice(0, MEASURED_SESSIONS)
  if (!last.length) return undefined
  // La sessione di mezzo, non una media: così le sue parti sommano al totale.
  const typical = [...last].sort((a, b) => a.first - b.first)[(last.length - 1) >> 1]
  const parts = inv && splitStart(typical, isClaudeApp(app) ? (usage?.claudeFactor ?? 1) : 1, inv)
  const input = last.reduce((n, c) => n + c.input, 0)
  return {
    tokens: typical.first,
    sessions: last.length,
    cached: input ? last.reduce((n, c) => n + c.cached, 0) / input : 0,
    ...(parts && { parts })
  }
}

/** Sessioni aperte nel progetto (o sotto) nella finestra dell'uso, per famiglia di app. */
/** Prima sessione ancora nelle cronologie, per famiglia: prima di allora non si sa cosa è stato usato. */
export function historySince(usage: SkillUsage | undefined, projectPath?: string): Partial<Record<SkillUse['family'], string>> {
  const out: Partial<Record<SkillUse['family'], string>> = {}
  for (const s of usage?.sessions ?? []) if ((!projectPath || inProject(s.cwd, projectPath)) && !(out[s.family]! <= s.t)) out[s.family] = s.t
  return out
}

export function sessionCounts(usage: SkillUsage | undefined, projectPath: string): Record<SkillUse['family'], number> {
  const out = { claude: 0, codex: 0 }
  for (const s of usage?.sessions ?? []) if (inProject(s.cwd, projectPath)) out[s.family]++
  return out
}
