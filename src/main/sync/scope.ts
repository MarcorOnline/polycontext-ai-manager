import path from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { tr } from '@shared/i18n'
import type { ItemDefault, McpTargetId, McpToolTargetId, RepoScopeApp, RepoScopeItem, RepoScopeStatus } from '@shared/types'
import { TARGET_APP_NAMES, TOOL_TARGETS } from '@shared/types'
import { exists, isDir, normalize, readText } from '../core/fsutil'
import { isTracked } from '../core/gitIndex'
import type { ResolvedPaths } from '../paths/resolver'
import { claudeFiles, claudeSettingEdits, claudeSettingValues, deniedMcp, outsideSkillItems, pickString, skillText } from './claudeSettings'
import { inspect, pointsTo, samePath } from './fsops'
import { canonical, mcpFile, normalizeDef, readDef, readJsonPath, readTomlTable, toClaude, type McpDef } from './mcp'
import { analyzePlugins } from './plugins'
import { claudeProjectKey, excludeRef, gitLayout, repoSkillDir, type ExcludeRef, type GitLayout } from './repo'
import { orcaAccount, orcaCodexAccounts, orcaRemoveUser } from './orcaMcp'
import type { Manifest } from './store'

/**
 * Interruttori per progetto (M3): confronta lo stato voluto (default dell'elemento + eccezioni del repo)
 * con i file reali e produce le modifiche puntuali. Non scrive nulla: le modifiche passano dai piani del motore.
 *
 * Come si accende o spegne, per tipo (docs/INTERRUTTORI.md):
 * - skill spenta di default, accesa nel repo: collegamento in .claude/skills e .agents/skills del repo, escluso da git;
 * - skill accesa di default, spenta nel repo: skillOverrides "off" in .claude/settings.local.json (Codex non può);
 * - MCP spento di default, acceso nel repo: Claude projects.<repo>.mcpServers in ~/.claude.json,
 *   Codex enabled = true in .codex/config.toml del repo (che deve essere fidato);
 * - MCP acceso di default, spento nel repo: Claude disabledMcpServers, Codex enabled = false. Con Orca anche deniedMcpServers
 *   in .claude/settings.local.json, perché Orca non copia disabledMcpServers nei suoi profili (orcaMcp.ts).
 * Gli strumenti aggiuntivi (TOOL_TARGETS) seguono solo il valore generale: nei loro file di progetto non si scrive.
 */

type Json = Record<string, unknown>

export interface ScopeCtx {
  root: string
  manifest: Manifest
  paths: ResolvedPaths
  /** Percorso abbreviato per i testi (~/…). */
  short: (p: string) => string
  /** Le destinazioni disponibili negli strumenti aggiuntivi (installati e non nascosti). */
  tools?: McpToolTargetId[]
  /** false: Orca è fra gli strumenti nascosti, le sue copie non contano. */
  orca?: boolean
  /** Definizioni MCP non ancora nell'archivio (adozione in corso): valgono al posto del file. */
  defs?: Map<string, McpDef>
  /** Copie di skill che lo stesso piano sposta nel backup (adozione in corso): contano come già tolte. */
  retiring?: string[]
  /** Skill con il mirroring fermo: nei repo niente collegamento finché non riparte. */
  suspended?: Set<string>
}

/**
 * Nella home i file "del progetto" sono quelli utente (.claude/settings.json, .claude/skills, .codex/config.toml, .agents/skills):
 * un'eccezione per repo scritta lì cambierebbe il default ovunque. Caso reale: crm, definito per il progetto C:/Users/utente.
 */
export function isUserFile(paths: ResolvedPaths, p: string): boolean {
  const n = normalize(p)
  return [paths.claude.home, paths.codex.home, paths.codex.agentsSkills].some((d) => {
    const rel = path.relative(normalize(d), n)
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
  })
}

export const editPath = (e: RepoEdit): string => (e.kind === 'link' || e.kind === 'unlink' ? e.path : e.file)
const homeNote = (): string =>
  tr(
    "È la cartella home: qui i file del progetto (.claude, .codex, .agents) sono quelli utente, quindi valgono solo le eccezioni MCP di Claude (voce del progetto in ~/.claude.json)",
    'This is the home folder: here the project files (.claude, .codex, .agents) are the user files, so only Claude MCP exceptions apply (project entry in ~/.claude.json)'
  )


export type RepoEdit =
  | { kind: 'link'; path: string; ssot: string; exclude?: ExcludeRef }
  | { kind: 'unlink'; path: string; ssot: string; exclude?: ExcludeRef }
  | { kind: 'json'; file: string; keyPath: string[]; value: unknown; exclude?: ExcludeRef }
  /** Aggiunge o toglie un nome da una lista JSON (es. disabledMcpServers), senza toccare gli altri. */
  | { kind: 'jsonList'; file: string; keyPath: string[]; item: string; add: boolean }
  /** Aggiunge o toglie un server da deniedMcpServers nei settings di Claude di un repo, senza toccare le altre regole. */
  | { kind: 'deny'; file: string; name: string; add: boolean; exclude?: ExcludeRef }
  | { kind: 'toml'; file: string; keys: [string, string]; value: Json | undefined; exclude?: ExcludeRef }
  /** Voce [[skills.config]] di Codex per nome: enabled undefined la toglie (src/main/sync/userDefaults.ts). */
  | { kind: 'skillToggle'; file: string; name: string; enabled: boolean | undefined }
  /** Chiave di un file di configurazione (ripristino di proponi_modifica): value { v } la imposta, assente la toglie. */
  | { kind: 'doc'; file: string; key: string[]; value?: { v: unknown }; repo?: string }
  /** Il file intero (ripristino di proponi_modifica): text assente lo toglie. */
  | { kind: 'text'; file: string; text?: string; repo?: string; mode?: number }

export interface PlannedEdit {
  /** repo: file del repo o voce del progetto; trust: fiducia di Codex; user: default a livello utente. */
  op: 'repo' | 'trust' | 'user'
  itemKey: string
  edit: RepoEdit
  detail: string
  auto: boolean
}

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

export function splitKey(key: string): { kind: 'skill' | 'mcp'; name: string } {
  const i = key.indexOf(':')
  const kind = key.slice(0, i)
  if (kind !== 'skill' && kind !== 'mcp') throw new Error(tr(`chiave non valida: ${key}`, `invalid key: ${key}`))
  return { kind, name: key.slice(i + 1) }
}

export function itemDefault(m: Manifest, key: string): ItemDefault {
  const { kind, name } = splitKey(key)
  return (kind === 'skill' ? m.skills[name]?.default : m.mcp[name]?.default) ?? 'on'
}

export function repoRulesKey(m: Manifest, repo: string): string | undefined {
  return Object.keys(m.repos).find((k) => samePath(k, repo))
}

export function overrideOf(m: Manifest, key: string, repo: string): 'on' | 'off' | undefined {
  const k = repoRulesKey(m, repo)
  if (!k) return undefined
  const r = m.repos[k]
  if (r.on?.includes(key)) return 'on'
  if (r.off?.includes(key)) return 'off'
  return undefined
}

export function isActive(m: Manifest, key: string, repo: string): boolean {
  const o = overrideOf(m, key, repo)
  return o ? o === 'on' : itemDefault(m, key) === 'on'
}

/** Le app senza un interruttore documentato nel file utente: un server spento per tutti lì non si scrive. */
export const removedWhenOff = (t: McpTargetId): boolean => t === 'mcp-claude' || t === 'mcp-cursor' || t === 'mcp-copilot'

/** Definizione da scrivere nella configurazione utente: Codex spegne con enabled = false, OpenCode con disabled, le altre non la ricevono affatto (removedWhenOff). */
export function withDefault(def: McpDef, t: McpTargetId, dflt: ItemDefault | undefined): McpDef {
  if (!dflt) return def
  if (t === 'mcp-copilot') {
    // Copilot ha `disabled` nella voce, non documentato: non lo scriviamo, ma acceso per tutti deve toglierlo.
    const { disabled: _off, ...copilot } = def.copilot ?? {}
    return normalizeDef({ ...def, copilot })
  }
  if (removedWhenOff(t)) return def
  if (t === 'mcp-opencode') {
    const opencode = { ...(def.opencode ?? {}) }
    delete opencode.disabled
    if (dflt === 'off') opencode.disabled = true
    return normalizeDef({ ...def, opencode })
  }
  const codex = { ...(def.codex ?? {}) }
  delete codex.enabled
  if (dflt === 'off') codex.enabled = false
  return normalizeDef({ ...def, codex })
}

/** Stato voluto in .codex/config.toml del repo: true/false esplicito, undefined se vale il default utente. */
function codexWant(m: Manifest, key: string, repo: string): boolean | undefined {
  const d = itemDefault(m, key)
  const a = isActive(m, key, repo)
  if (d === 'off' && a) return true
  if (d === 'on' && !a) return false
  return undefined
}

const skillOffWanted = (m: Manifest, key: string, repo: string) => itemDefault(m, key) === 'on' && !isActive(m, key, repo)

/** trust_level di [projects.'<dir>'] nel config.toml utente (confronto senza maiuscole su Windows, come Codex). */
async function codexTrustLevel(configFile: string, dir: string): Promise<unknown> {
  try {
    const raw = await readText(configFile)
    const t = raw ? (parseToml(raw) as Json) : {}
    const levels = Object.entries(isObj(t.projects) ? t.projects : {}).flatMap(([k, v]) => (samePath(k, dir) && isObj(v) ? [v.trust_level] : []))
    return levels.includes('trusted') ? 'trusted' : levels[0]
  } catch {
    return undefined
  }
}

export const isCodexTrusted = async (configFile: string, dir: string): Promise<boolean> => (await codexTrustLevel(configFile, dir)) === 'trusted'

/** only: chiavi da considerare (skill:…, mcp:…), per i piani che cambiano solo quelle. Senza, tutti gli elementi e i plugin. */
export async function analyzeRepo(c: ScopeCtx, repoIn: string, prev?: Manifest, only?: Set<string>): Promise<{ status: RepoScopeStatus; edits: PlannedEdit[] }> {
  const found = await gitLayout(repoIn)
  const repo = found.project
  const m = c.manifest
  const notes: string[] = []
  // Un progetto cancellato, rinominato o su un disco scollegato non si ricrea: le sue eccezioni restano, senza scritture.
  const layout: GitLayout = { ...found, dirs: (await Promise.all(found.dirs.map(async (d) => ((await isDir(d)) ? [d] : [])))).flat() }
  if (!layout.dirs.length)
    return { status: { repo, isGit: false, worktrees: [], items: [], notes: [tr(`${c.short(repo)} non c’è più: qui PolyContext non scrive niente`, `${c.short(repo)} no longer exists: PolyContext writes nothing here`)] }, edits: [] }
  const edits: PlannedEdit[] = []
  const items: RepoScopeItem[] = []
  const planned = new Set<string>()
  const norm = (p: string) => path.resolve(p).toLowerCase()
  let needTrust = false
  const claudeJson = c.paths.claude.stateJson
  const projects = ((await readJsonPath(claudeJson, ['projects']).catch(() => undefined)) ?? {}) as Json
  const projectKeys = (dir: string) => {
    const ks = Object.keys(projects).filter((k) => samePath(k, dir))
    return ks.length ? ks : [claudeProjectKey(dir)]
  }
  const atHome = layout.dirs.some((d) => samePath(d, c.paths.home))
  if (!layout.isGit && !atHome) notes.push(tr('Non è un repo git: i collegamenti creati qui non vengono esclusi dal controllo versione', 'Not a git repo: links created here are not excluded from version control'))

  // ---- Skill
  for (const [name, e] of Object.entries(m.skills)) {
    const key = `skill:${name}`
    if (only && !only.has(key)) continue
    const dflt = e.default ?? 'on'
    const ov = overrideOf(m, key, repo)
    const active = ov ? ov === 'on' : dflt === 'on'
    const ssot = path.join(c.root, 'skills', name)
    const apps: RepoScopeApp[] = []
    for (const app of ['claude', 'codex'] as const) {
      const inScope = app === 'claude' ? e.targets.includes('claude') : e.targets.some((t) => t !== 'claude')
      if (!inScope) continue
      const st: RepoScopeApp = { app, state: 'ok' }
      const wantLink = active && dflt === 'off' && !c.suspended?.has(name)
      for (const dir of layout.dirs) {
        const d = await repoSkillDir(dir, app)
        if ('error' in d) {
          if (wantLink) Object.assign(st, { state: 'conflict', detail: d.error })
          continue
        }
        const p = path.join(d.dir, name)
        const o = c.retiring?.some((x) => samePath(x, p)) ? ({ kind: 'missing' } as const) : await inspect(p)
        // Anche verso una skill cancellata dall'archivio: il collegamento l'ha creato Poly.
        const ours = o.kind === 'link' && (samePath(o.target, ssot) || (!o.broken && (await pointsTo(p, ssot))))
        const twin = wantLink && e.mirror ? await repoSkillDir(dir, app === 'claude' ? 'codex' : 'claude') : undefined
        const shared = !!twin && 'dir' in twin && samePath(twin.dir, d.dir)
        if (shared) Object.assign(st, { state: 'conflict', detail: tr(`${c.short(d.dir)} è la stessa cartella per Claude e Codex: il riferimento finirebbe accanto all’originale`, `${c.short(d.dir)} is the same folder for Claude and Codex: the reference would sit next to the original`) })
        if (wantLink && !shared && !ours) {
          // Un collegamento al posto di una cartella versionata: git lo attraverserebbe e vedrebbe la versione dell'archivio come modifica.
          if (o.kind === 'missing' && (await isTracked(p))) {
            Object.assign(st, { state: 'conflict', detail: tr(`${c.short(p)} è ancora versionata in git: committa la rimozione, poi il riallineamento crea il collegamento`, `${c.short(p)} is still tracked in git: commit the removal, then realignment creates the link`) })
            continue
          }
          if (o.kind !== 'missing') {
            Object.assign(st, { state: 'conflict', detail:
                o.kind === 'link'
                  ? tr(`in ${c.short(p)} c'è già un collegamento verso ${c.short(o.target)}`, `${c.short(p)} already has a link to ${c.short(o.target)}`)
                  : tr(`in ${c.short(p)} c'è già una skill con lo stesso nome`, `${c.short(p)} already has a skill with the same name`)
            })
            continue
          }
          // Un conflitto in un'altra cartella (worktree) resta visibile.
          if (st.state !== 'conflict') st.state = 'align'
          if (planned.has(norm(p))) continue
          planned.add(norm(p))
          const ex = excludeRef(layout, dir, p)
          edits.push({ op: 'repo', itemKey: key, auto: true, edit: { kind: 'link', path: p, ssot, exclude: ex }, detail: tr(`Collega ${c.short(p)} alla skill ${name} dell'archivio${ex ? ', escluso da git' : ''}`, `Link ${c.short(p)} to the ${name} skill in the library${ex ? ', excluded from git' : ''}`) })
        } else if ((!wantLink || shared) && ours) {
          if (!shared) st.state = 'align'
          if (planned.has(norm(p))) continue
          planned.add(norm(p))
          edits.push({ op: 'repo', itemKey: key, auto: true, edit: { kind: 'unlink', path: p, ssot, exclude: excludeRef(layout, dir, p) }, detail: active && c.suspended?.has(name) ? tr(`Togli il collegamento ${c.short(p)}: il mirroring di ${name} è fermo`, `Remove the link ${c.short(p)}: the mirroring of ${name} is paused`) : tr(`Togli il collegamento ${c.short(p)}: qui la skill ${name} è spenta`, `Remove the link ${c.short(p)}: the ${name} skill is off here`) })
        }
      }
      if (app === 'claude') {
        // Stesso schema dei plugin: si scrive dove la chiave c'è già, altrimenti in settings.local.json.
        const wantOff = dflt === 'on' && !active
        for (const dir of layout.dirs) {
          const v = await claudeSettingValues(dir, ['skillOverrides', name], pickString)
          const cur = v.local ?? v.shared
          if (wantOff && cur !== 'off') {
            st.state = 'align'
            edits.push(...(await claudeSettingEdits(c, layout, dir, { itemKey: key, keyPath: ['skillOverrides', name], pick: pickString, want: 'off', auto: true, text: skillText(name) })))
          } else if (!wantOff && cur === 'off') {
            if (prev && skillOffWanted(prev, key, repo)) {
              st.state = 'align'
              edits.push(
                ...(await claudeSettingEdits(c, layout, dir, { itemKey: key, keyPath: ['skillOverrides', name], pick: pickString, want: undefined, removeOnly: (x) => x === 'off', auto: true, text: skillText(name) }))
              )
            } else Object.assign(st, { state: 'conflict', detail: tr(`spenta a mano in ${c.short(v.local !== undefined ? claudeFiles(dir).local : claudeFiles(dir).shared)}`, `turned off by hand in ${c.short(v.local !== undefined ? claudeFiles(dir).local : claudeFiles(dir).shared)}`) })
          }
        }
      } else if (dflt === 'on' && !active) {
        Object.assign(st, { state: 'unsupported', detail: tr('Codex non ha un interruttore per progetto per le skill: qui resta accesa', 'Codex has no per-project switch for skills: it stays on here') })
      }
      apps.push(st)
    }
    items.push({ key, kind: 'skill', name, default: dflt, override: ov, active, apps })
  }

  // ---- Server MCP
  for (const [name, e] of Object.entries(m.mcp)) {
    const key = `mcp:${name}`
    if (only && !only.has(key)) continue
    const dflt = e.default ?? 'on'
    const ov = overrideOf(m, key, repo)
    const active = ov ? ov === 'on' : dflt === 'on'
    let def: McpDef | undefined = c.defs?.get(name)
    try {
      def ??= await readDef(mcpFile(c.root, name))
    } catch {
      def = undefined
    }
    const apps: RepoScopeApp[] = []
    if (e.targets.includes('mcp-claude')) {
      const st: RepoScopeApp = { app: 'claude', state: 'ok' }
      const want = def ? toClaude(def) : undefined
      const wantDisabled = dflt === 'on' && !active
      const prevDisabled = prev ? itemDefault(prev, key) === 'on' && !isActive(prev, key, repo) : false
      for (const dir of layout.dirs) {
        for (const pk of projectKeys(dir)) {
          const proj = isObj(projects[pk]) ? (projects[pk] as Json) : undefined
          const servers = isObj(proj?.mcpServers) ? (proj!.mcpServers as Json) : {}
          const cur = servers[name]
          const keyPath = ['projects', pk, 'mcpServers', name]
          if (dflt === 'off' && active) {
            if (!want) Object.assign(st, { state: 'conflict', detail: tr("la definizione manca nell'archivio", 'the definition is missing from the library') })
            else if (cur === undefined) {
              st.state = 'align'
              edits.push({ op: 'repo', itemKey: key, auto: true, edit: { kind: 'json', file: claudeJson, keyPath, value: want }, detail: tr(`Accendi ${name} per Claude in ${c.short(dir)} (voce del progetto in ~/.claude.json)`, `Turn on ${name} for Claude in ${c.short(dir)} (project entry in ~/.claude.json)`) })
            } else if (canonical(cur) !== canonical(want)) Object.assign(st, { state: 'conflict', detail: tr("qui c'è una definizione locale diversa da quella dell'archivio", 'there is a local definition here that differs from the library one') })
          } else if (dflt === 'off' && cur !== undefined) {
            if (want && canonical(cur) === canonical(want)) {
              st.state = 'align'
              edits.push({ op: 'repo', itemKey: key, auto: true, edit: { kind: 'json', file: claudeJson, keyPath, value: undefined }, detail: tr(`Togli ${name} dalla voce di ${c.short(dir)} in ~/.claude.json: qui è spento`, `Remove ${name} from the ${c.short(dir)} entry in ~/.claude.json: it is off here`) })
            } else Object.assign(st, { state: 'conflict', detail: tr('qui resta acceso da una definizione locale, diversa da quella dell’archivio', 'it stays on here through a local definition that differs from the library one') })
          }
          const disabled = Array.isArray(proj?.disabledMcpServers) ? (proj!.disabledMcpServers as unknown[]).map(String) : []
          const listPath = ['projects', pk, 'disabledMcpServers']
          if (wantDisabled && !disabled.includes(name)) {
            st.state = 'align'
            edits.push({ op: 'repo', itemKey: key, auto: true, edit: { kind: 'jsonList', file: claudeJson, keyPath: listPath, item: name, add: true }, detail: tr(`Spegni ${name} per Claude in ${c.short(dir)} (disabledMcpServers in ~/.claude.json)`, `Turn off ${name} for Claude in ${c.short(dir)} (disabledMcpServers in ~/.claude.json)`) })
          } else if (!wantDisabled && disabled.includes(name)) {
            if (prevDisabled) {
              st.state = 'align'
              edits.push({ op: 'repo', itemKey: key, auto: true, edit: { kind: 'jsonList', file: claudeJson, keyPath: listPath, item: name, add: false }, detail: tr(`Riaccendi ${name} per Claude in ${c.short(dir)}`, `Turn ${name} back on for Claude in ${c.short(dir)}`) })
            } else if (active) Object.assign(st, { state: 'conflict', detail: tr('spento a mano da /mcp per questo progetto', 'turned off by hand from /mcp for this project') })
          }
        }
      }
      // Orca non copia disabledMcpServers nei suoi profili: deniedMcpServers nei settings del repo vale anche nelle sue sessioni.
      const wantDeny = wantDisabled && c.orca !== false && c.paths.orca.claudeHomes.length > 0
      const mainDenied = await deniedMcp(layout.dirs[0], name)
      for (const dir of layout.dirs) {
        const { local: file, shared } = claudeFiles(dir)
        if (isUserFile(c.paths, file)) continue
        const d = await deniedMcp(dir, name)
        if (wantDeny && !d.local && !d.shared) {
          if (st.state === 'ok') Object.assign(st, { state: 'align', detail: tr(`nelle sessioni Orca resta acceso: manca in deniedMcpServers di ${c.short(file)}`, `it stays on in Orca sessions: missing from deniedMcpServers in ${c.short(file)}`) })
          const ex = (await exists(file)) ? undefined : excludeRef(layout, dir, file)
          // Un worktree nuovo riceve da solo la regola già approvata per il repo.
          const auto = dir !== layout.dirs[0] && mainDenied.local && !(await isTracked(file))
          edits.push({
            op: 'repo',
            itemKey: key,
            auto,
            edit: { kind: 'deny', file, name, add: true, exclude: ex },
            detail: tr(`Spegni ${name} anche nelle sessioni Orca: deniedMcpServers in ${c.short(file)}${ex ? ', file nuovo escluso da git' : ''}`, `Turn off ${name} in Orca sessions too: deniedMcpServers in ${c.short(file)}${ex ? ', new file excluded from git' : ''}`)
          })
        } else if (!wantDisabled && d.local && prevDisabled) {
          st.state = 'align'
          edits.push({ op: 'repo', itemKey: key, auto: true, edit: { kind: 'deny', file, name, add: false }, detail: tr(`Togli ${name} da deniedMcpServers in ${c.short(file)}`, `Remove ${name} from deniedMcpServers in ${c.short(file)}`) })
        } else if (active && (d.local || d.shared))
          Object.assign(st, { state: 'conflict', detail: tr(`spento da deniedMcpServers in ${c.short(d.local ? file : shared)}`, `turned off by deniedMcpServers in ${c.short(d.local ? file : shared)}`) })
      }
      apps.push(st)
    }
    if (e.targets.includes('mcp-codex')) {
      const st: RepoScopeApp = { app: 'codex', state: 'ok' }
      const want = codexWant(m, key, repo)
      const prevWant = prev ? codexWant(prev, key, repo) : undefined
      for (const dir of layout.dirs) {
        const file = path.join(dir, '.codex', 'config.toml')
        let cur: Json | undefined
        try {
          cur = await readTomlTable(file, ['mcp_servers', name])
        } catch (err) {
          Object.assign(st, { state: 'conflict', detail: tr(`${c.short(file)} non leggibile: ${(err as Error).message}`, `${c.short(file)} is not readable: ${(err as Error).message}`) })
          continue
        }
        const curEnabled = typeof cur?.enabled === 'boolean' ? cur.enabled : undefined
        if (want !== undefined) {
          needTrust = true
          if (curEnabled === want) continue
          st.state = 'align'
          const created = !(await exists(file))
          edits.push({
            op: 'repo',
            itemKey: key,
            auto: created,
            edit: { kind: 'toml', file, keys: ['mcp_servers', name], value: { ...(cur ?? {}), enabled: want }, exclude: created ? excludeRef(layout, dir, file) : undefined },
            detail: tr(
              `${want ? 'Accendi' : 'Spegni'} ${name} per Codex in ${c.short(file)} (enabled = ${want})${created ? ', file nuovo escluso da git' : ''}`,
              `Turn ${want ? 'on' : 'off'} ${name} for Codex in ${c.short(file)} (enabled = ${want})${created ? ', new file excluded from git' : ''}`
            )
          })
        } else if (curEnabled !== undefined) {
          if (prevWant !== undefined && curEnabled === prevWant) {
            st.state = 'align'
            const rest = Object.fromEntries(Object.entries(cur!).filter(([k]) => k !== 'enabled'))
            edits.push({
              op: 'repo',
              itemKey: key,
              auto: false,
              edit: { kind: 'toml', file, keys: ['mcp_servers', name], value: Object.keys(rest).length ? rest : undefined },
              detail: tr(`Togli da ${c.short(file)} l'eccezione per ${name}: torna a valere il default`, `Remove the exception for ${name} from ${c.short(file)}: the default applies again`)
            })
          } else if (curEnabled !== (dflt === 'on')) Object.assign(st, { state: 'conflict', detail: curEnabled ? tr(`acceso a mano in ${c.short(file)}`, `turned on by hand in ${c.short(file)}`) : tr(`spento a mano in ${c.short(file)}`, `turned off by hand in ${c.short(file)}`) })
        }
      }
      apps.push(st)
    }
    if (ov && ov !== dflt)
      for (const t of c.tools ?? []) {
        if (!e.targets.includes(t)) continue
        const app = TOOL_TARGETS[t]
        const who = TARGET_APP_NAMES[app]
        apps.push({
          app,
          state: 'unsupported',
          detail:
            dflt === 'on'
              ? tr(`${who} non applica le eccezioni per progetto: qui resta acceso`, `${who} does not apply per-project exceptions: it stays on here`)
              : tr(`${who} non applica le eccezioni per progetto: qui resta spento`, `${who} does not apply per-project exceptions: it stays off here`)
        })
      }
    items.push({ key, kind: 'mcp', name, default: dflt, override: ov, active, apps })
  }

  // ---- Home: niente eccezioni scritte nei file utente. Plugin e skill fuori dall'archivio lì sono i default, non eccezioni del repo.
  if (atHome) {
    // Skill (collegamenti, skillOverrides) e MCP di Codex vivrebbero in ~/.claude, ~/.agents e ~/.codex: lo stato lì è il default, non un'eccezione.
    for (const it of items)
      for (const st of it.apps)
        if (st.state !== 'ok' && (it.kind === 'skill' || st.app === 'codex')) Object.assign(st, { state: 'unsupported', detail: tr('nella home i file del progetto sono quelli utente: qui niente eccezione', 'in the home folder the project files are the user files: no exception here') })
    edits.splice(0, edits.length, ...edits.filter((x) => !(x.op === 'repo' && isUserFile(c.paths, editPath(x.edit)))))
    notes.push(homeNote())
    needTrust = false
  } else if (!only) {
    // ---- Plugin: solo lettura qui, le scritture nascono da planScope (pluginEdits).
    const pluginItems = await analyzePlugins(c, layout)
    items.push(...pluginItems)
    // ---- Skill fuori dall'archivio spente o accese nei settings del repo: solo lettura, le scritture nascono da planScope.
    items.push(...(await outsideSkillItems(c, layout)))
    if (pluginItems.some((i) => i.apps.some((a) => a.app === 'codex' && a.detail?.includes('config.toml')))) needTrust = true
  }

  // ---- Fiducia di Codex: senza, .codex/config.toml del repo viene ignorato in silenzio.
  let codexTrusted: boolean | undefined
  if (needTrust) {
    const t = await codexTrust(c, layout)
    codexTrusted = t.trusted
    if (t.edit) edits.push(t.edit)
    notes.push(...t.notes)
  }

  return { status: { repo, isGit: layout.isGit, worktrees: layout.dirs.filter((d) => !samePath(d, repo)), codexTrusted, items, notes: [...new Set(notes)] }, edits }
}

/** Fiducia di Codex per il repo: senza, .codex/config.toml del repo viene ignorato in silenzio. */
export async function codexTrust(c: ScopeCtx, layout: GitLayout): Promise<{ trusted: boolean; edit?: PlannedEdit; notes: string[] }> {
  const trustDir = layout.root ?? layout.project
  const userCfg = path.join(c.paths.codex.home, 'config.toml')
  const trusted = await isCodexTrusted(userCfg, trustDir)
  const notes: string[] = []
  const edit: PlannedEdit | undefined = trusted
    ? undefined
    : {
        op: 'trust',
        itemKey: `repo:${layout.project}`,
        auto: false,
        edit: { kind: 'toml', file: userCfg, keys: ['projects', trustDir], value: { trust_level: 'trusted' } },
        detail: tr(
          `Segna ${c.short(trustDir)} come fidato per Codex in ~/.codex/config.toml: senza fiducia Codex ignora .codex/config.toml del repo`,
          `Mark ${c.short(trustDir)} as trusted for Codex in ~/.codex/config.toml: without trust Codex ignores the repo's .codex/config.toml`
        )
      }
  for (const h of c.orca === false ? [] : orcaCodexAccounts(c.paths)) {
    const level = await codexTrustLevel(path.join(h, 'config.toml'), trustDir)
    if (level === 'untrusted')
      notes.push(
        tr(
          `Orca·Codex (account ${orcaAccount(h)}) segna questo repo come non fidato, e Orca non cambia questa scelta: confermane la fiducia in una sessione Orca con quell'account`,
          `Orca·Codex (account ${orcaAccount(h)}) marks this repo as untrusted, and Orca keeps that choice: confirm the trust in an Orca session with that account`
        )
      )
    else if (level !== 'trusted')
      notes.push(
        tr(
          `Orca·Codex (account ${orcaAccount(h)}): la fiducia per questo repo non c'è ancora. Orca la copia da ~/.codex/config.toml quando usi quell'account`,
          `Orca·Codex (account ${orcaAccount(h)}): this repo is not trusted yet. Orca copies trust from ~/.codex/config.toml when you use that account`
        )
      )
  }
  return { trusted, edit, notes }
}

/**
 * Voci MCP per progetto in ~/.claude.json identiche all'archivio, rimaste in progetti senza eccezioni
 * dove il server è spento di default: residui da togliere (condizione di Marco: nessun residuo).
 */
export async function claudeResidues(c: ScopeCtx, coveredDirs: string[], only?: Set<string>): Promise<PlannedEdit[]> {
  const claudeJson = c.paths.claude.stateJson
  const projects = ((await readJsonPath(claudeJson, ['projects']).catch(() => undefined)) ?? {}) as Json
  const out: PlannedEdit[] = []
  for (const [name, e] of Object.entries(c.manifest.mcp)) {
    if ((e.default ?? 'on') !== 'off' || !e.targets.includes('mcp-claude') || (only && !only.has(`mcp:${name}`))) continue
    const def = await readDef(mcpFile(c.root, name)).catch(() => undefined)
    if (!def) continue
    const want = canonical(toClaude(def))
    for (const [pk, v] of Object.entries(projects)) {
      if (coveredDirs.some((d) => samePath(d, pk))) continue
      const cur = isObj(v) && isObj(v.mcpServers) ? (v.mcpServers as Json)[name] : undefined
      if (cur === undefined || canonical(cur) !== want) continue
      out.push({
        op: 'repo',
        itemKey: `mcp:${name}`,
        auto: false,
        edit: { kind: 'json', file: claudeJson, keyPath: ['projects', pk, 'mcpServers', name], value: undefined },
        detail: tr(
          `Togli ${name} dalla voce di ${c.short(pk)} in ~/.claude.json: è spento di default e lì non c'è un'eccezione`,
          `Remove ${name} from the ${c.short(pk)} entry in ~/.claude.json: it is off by default and there is no exception there`
        )
      })
    }
  }
  return out
}

/**
 * Rimozione di un server MCP dell'archivio: quello che PolyContext ha scritto fuori dalle voci utente.
 * - Claude: le voci per progetto in ~/.claude.json uguali all'archivio (le eccezioni "on" e i residui) e,
 *   nei repo con l'eccezione "off", il nome in disabledMcpServers e in deniedMcpServers del repo;
 * - Codex: nei .codex/config.toml dei repo, la tabella che contiene solo enabled. Senza la definizione utente
 *   resterebbe un server senza comando né url.
 * Le definizioni locali diverse dall'archivio sono del progetto: restano, con un avviso (kept).
 * repos: cartelle da controllare per Codex oltre ai repo con eccezioni (es. i progetti dell'ultima scansione).
 */
export async function mcpRemovalEdits(c: ScopeCtx, name: string, def: McpDef | undefined, repos: string[] = []): Promise<{ edits: PlannedEdit[]; warnings: string[]; kept: string[] }> {
  const key = `mcp:${name}`
  const edits: PlannedEdit[] = []
  const warnings: string[] = []
  const kept: string[] = []
  const claudeJson = c.paths.claude.stateJson
  const projects = ((await readJsonPath(claudeJson, ['projects']).catch(() => undefined)) ?? {}) as Json
  const want = def ? canonical(toClaude(def)) : undefined
  // Repo con un'eccezione per il server, con i loro worktree.
  const offDirs: string[] = []
  const dirs: string[] = []
  const addDir = (list: string[], d: string) => {
    if (!list.some((x) => samePath(x, d))) list.push(d)
  }
  for (const [repo, r] of Object.entries(c.manifest.repos ?? {})) {
    if (!r.on?.includes(key) && !r.off?.includes(key)) continue
    const layout = await gitLayout(repo)
    for (const d of layout.dirs) {
      addDir(dirs, d)
      if (r.off?.includes(key)) addDir(offDirs, d)
    }
  }
  for (const d of repos) addDir(dirs, d)

  for (const [pk, v] of Object.entries(projects)) {
    if (!isObj(v)) continue
    const cur = isObj(v.mcpServers) ? (v.mcpServers as Json)[name] : undefined
    if (cur !== undefined) {
      if (want !== undefined && canonical(cur) === want)
        edits.push({
          op: 'repo',
          itemKey: key,
          auto: false,
          edit: { kind: 'json', file: claudeJson, keyPath: ['projects', pk, 'mcpServers', name], value: undefined },
          detail: tr(`Togli ${name} dalla voce di ${c.short(pk)} in ~/.claude.json`, `Remove ${name} from the ${c.short(pk)} entry in ~/.claude.json`)
        })
      else
        kept.push(
          tr(
            `${name}: resta la definizione per ${c.short(pk)} in ~/.claude.json, diversa da quella dell'archivio (è del progetto)`,
            `${name}: the definition for ${c.short(pk)} in ~/.claude.json stays, because it differs from the library one (it belongs to the project)`
          )
        )
    }
    const disabled = Array.isArray(v.disabledMcpServers) ? (v.disabledMcpServers as unknown[]).map(String) : []
    if (disabled.includes(name) && offDirs.some((d) => samePath(d, pk)))
      edits.push({
        op: 'repo',
        itemKey: key,
        auto: false,
        edit: { kind: 'jsonList', file: claudeJson, keyPath: ['projects', pk, 'disabledMcpServers'], item: name, add: false },
        detail: tr(`Togli ${name} da disabledMcpServers di ${c.short(pk)} in ~/.claude.json`, `Remove ${name} from disabledMcpServers of ${c.short(pk)} in ~/.claude.json`)
      })
  }

  for (const dir of dirs) {
    const file = path.join(dir, '.codex', 'config.toml')
    if (isUserFile(c.paths, file)) continue
    let cur: Json | undefined
    try {
      cur = await readTomlTable(file, ['mcp_servers', name])
    } catch (err) {
      warnings.push(tr(`${c.short(file)} non leggibile: ${(err as Error).message}`, `${c.short(file)} is not readable: ${(err as Error).message}`))
      continue
    }
    if (!cur) continue
    if (Object.keys(cur).every((k) => k === 'enabled')) {
      const tracked = await isTracked(file)
      edits.push({
        op: 'repo',
        itemKey: key,
        auto: false,
        edit: { kind: 'toml', file, keys: ['mcp_servers', name], value: undefined },
        detail: tr(
          `Togli da ${c.short(file)} l'eccezione per ${name}${tracked ? ' (file versionato: modifica da committare)' : ''}`,
          `Remove the exception for ${name} from ${c.short(file)}${tracked ? ' (file tracked in git: change to commit)' : ''}`
        )
      })
    } else
      kept.push(tr(`${name}: resta la definizione in ${c.short(file)}, che è del repo`, `${name}: the definition in ${c.short(file)} stays, because it belongs to the repo`))
  }

  for (const dir of offDirs) {
    const file = claudeFiles(dir).local
    if (isUserFile(c.paths, file) || !(await deniedMcp(dir, name)).local) continue
    edits.push({ op: 'repo', itemKey: key, auto: false, edit: { kind: 'deny', file, name, add: false }, detail: tr(`Togli ${name} da deniedMcpServers in ${c.short(file)}`, `Remove ${name} from deniedMcpServers in ${c.short(file)}`) })
  }

  if (c.orca === false) return { edits, warnings, kept }
  // Orca non toglie i server utente di Claude dai suoi profili, che qui sono in sola lettura: il comando lo esegue l'utente.
  for (const h of c.paths.orca.claudeHomes) {
    const servers = await readJsonPath(path.join(h, '.claude.json'), ['mcpServers']).catch(() => undefined)
    if (!isObj(servers) || !(name in servers)) continue
    const cmd = orcaRemoveUser(h, name, c.paths.platform === 'win32')
    warnings.push(
      tr(
        `${name}: Orca·Claude (profilo ${orcaAccount(h)}) lo tiene fra i server utente del suo profilo, e Orca non li toglie: nelle sessioni Orca resta finché non esegui in un terminale: ${cmd}`,
        `${name}: Orca·Claude (profile ${orcaAccount(h)}) keeps it among its profile's user servers, and Orca doesn't remove them: in Orca sessions it stays until you run this in a terminal: ${cmd}`
      )
    )
  }
  for (const h of orcaCodexAccounts(c.paths)) {
    if (!(await readTomlTable(path.join(h, 'config.toml'), ['mcp_servers', name]).catch(() => undefined))) continue
    // Orca toglie dagli account solo i server che ha copiato: li elenca nel suo file di riferimento.
    const copied = await readJsonPath(path.join(h, '.orca-config-settings-baseline.json'), ['mcpServers']).catch(() => undefined)
    const who = `Orca·Codex (account ${orcaAccount(h)})`
    warnings.push(
      Array.isArray(copied) && copied.includes(name)
        ? tr(`${name}: ${who} lo perde quando Orca riparte o alla prossima sessione con questo account`, `${name}: ${who} drops it when Orca restarts or at the next session with this account`)
        : tr(
            `${name}: ${who} lo tiene nel suo config.toml e non risulta copiato da Orca: nelle sessioni Orca resta finché non lo togli da ${c.short(path.join(h, 'config.toml'))}`,
            `${name}: ${who} keeps it in its config.toml and it isn't recorded as copied by Orca: in Orca sessions it stays until you remove it from ${c.short(path.join(h, 'config.toml'))}`
          )
    )
  }
  if (c.paths.orca.claudeHomes.length && edits.some((e) => e.edit.kind === 'json'))
    warnings.push(tr(`${name}: le voci per progetto spariscono anche da Orca·Claude all'avvio della prossima sessione Orca`, `${name}: the per-project entries also disappear from Orca·Claude when the next Orca session starts`))
  return { edits, warnings, kept }
}

/** Progetti in ~/.claude.json che definiscono già il server: diventano eccezioni "on" quando lo si spegne di default. */
export async function claudeProjectsWith(c: ScopeCtx, name: string): Promise<string[]> {
  const projects = ((await readJsonPath(c.paths.claude.stateJson, ['projects']).catch(() => undefined)) ?? {}) as Json
  const out: string[] = []
  for (const [pk, v] of Object.entries(projects)) {
    if (isObj(v) && isObj(v.mcpServers) && name in (v.mcpServers as Json) && (await exists(pk)) && !out.some((x) => samePath(x, pk))) out.push(path.resolve(pk))
  }
  return out
}
