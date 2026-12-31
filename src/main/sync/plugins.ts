import path from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { installedHere, pluginNameOf, shadowedPlugins, shadowText } from '@shared/budget'
import { tr } from '@shared/i18n'
import { latestVersionDir } from '../scanner'
import { projectInstalls, type PluginEntry } from '../scanner/cursorPlugins'
import { syncedPlugins } from '../scanner/synced'
import type { ItemDefault, PluginScope, RepoScopeApp, RepoScopeItem, ScopeAppId, ScopeValue } from '@shared/types'
import { exists, readJson, readText } from '../core/fsutil'
import type { ResolvedPaths } from '../paths/resolver'
import { claudeSettingEdits, claudeSettingValues, pickBool } from './claudeSettings'
import { readJsonPath, readTomlTable } from './mcp'
import { excludeRef, type GitLayout } from './repo'
import type { PlannedEdit, ScopeCtx } from './scope'

/**
 * Plugin accesi o spenti per repo (M3). A differenza di skill e MCP non passano dall'archivio:
 * il default è quello che ogni app ha a livello utente, l'eccezione sta nei file del progetto, che restano la fonte.
 * - Claude: enabledPlugins in .claude/settings.local.json (personale) o .claude/settings.json (condiviso nel repo);
 *   vale anche per Orca·Claude, che legge gli stessi file del progetto.
 * - Codex: [plugins."<id>"] enabled in .codex/config.toml del repo (serve la fiducia, come per gli MCP).
 */

type Json = Record<string, unknown>
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

export interface InstalledPlugin {
  id: string
  /** Stato a livello utente per app; assente se il plugin non è installato in quell'app. */
  claude?: boolean
  codex?: boolean
  /** `name` del manifest di Claude, solo se è diverso dalla parte dell'id prima di @. */
  claudeName?: string
  /** Installato in Claude solo in questi progetti (scope project o local). */
  claudeIn?: string[]
}

export async function installedPlugins(paths: ResolvedPaths): Promise<InstalledPlugin[]> {
  const out = new Map<string, InstalledPlugin>()
  const get = (id: string) => out.get(id) ?? out.set(id, { id }).get(id)!
  const installed = await readJsonPath(path.join(paths.claude.home, 'plugins', 'installed_plugins.json'), ['plugins']).catch(() => undefined)
  const enabled = await readJsonPath(path.join(paths.claude.home, 'settings.json'), ['enabledPlugins']).catch(() => undefined)
  if (isObj(installed))
    for (const [id, raw] of Object.entries(installed)) {
      const p = get(id)
      p.claude = !(isObj(enabled) && enabled[id] === false)
      const entries = (Array.isArray(raw) ? raw : [raw]).filter(isObj) as PluginEntry[]
      const claudeIn = projectInstalls(entries)
      if (claudeIn) p.claudeIn = claudeIn
      const dir = (entries.find((e) => e.scope === 'user') ?? entries[0])?.installPath
      const manifest = typeof dir === 'string' && dir ? await readJson<{ name?: unknown }>(path.join(dir, '.claude-plugin', 'plugin.json')) : undefined
      const name = pluginNameOf(id, manifest?.name)
      if (name !== pluginNameOf(id)) p.claudeName = name
    }
  for (const p of await syncedPlugins(paths.claude.home)) {
    if (p.required) continue
    const declared = isObj(enabled) ? enabled[p.id] : undefined
    get(p.id).claude = typeof declared === 'boolean' ? declared : p.defaultEnabled
  }
  try {
    const raw = await readText(path.join(paths.codex.home, 'config.toml'))
    const t = raw ? (parseToml(raw) as Json) : {}
    if (isObj(t.plugins)) for (const [id, v] of Object.entries(t.plugins)) get(id).codex = !(isObj(v) && v.enabled === false)
  } catch {
    // config.toml non leggibile: lo segnala già lo scanner.
  }
  return [...out.values()].sort((a, b) => a.id.localeCompare(b.id))
}

/** Un'installazione di un plugin di Claude Code: installed_plugins.json v2 ha un elenco per plugin, uno per scope. */
export interface ClaudeInstallation {
  id: string
  scope: PluginScope
  /** Scope project e local. */
  projectPath?: string
  /** cache/<marketplace>/<plugin>/<versione>: riceve .orphaned_at quando nessuno la usa più. */
  installPath?: string
  version?: string
}

export const installedPluginsFile = (paths: ResolvedPaths) => path.join(paths.claude.home, 'plugins', 'installed_plugins.json')

/** Installazioni di Claude Code negli scope che il comando sa disinstallare. Errore se il file non si legge. */
export async function claudeInstallations(paths: ResolvedPaths): Promise<ClaudeInstallation[]> {
  const file = installedPluginsFile(paths)
  if (!(await exists(file))) return []
  const plugins = await readJsonPath(file, ['plugins'])
  const out: ClaudeInstallation[] = []
  if (!isObj(plugins)) return out
  for (const [id, raw] of Object.entries(plugins))
    for (const e of Array.isArray(raw) ? raw : [raw]) {
      if (!isObj(e) || (e.scope !== 'user' && e.scope !== 'project' && e.scope !== 'local')) continue
      const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined)
      out.push({ id, scope: e.scope, projectPath: str(e.projectPath), installPath: str(e.installPath), version: str(e.version) })
    }
  return out
}

export interface PluginInstall {
  enabled: boolean
  version?: string
  /** La cartella della versione installata. */
  dir?: string
}

/** I plugin installati per l'utente in ogni agente. Fuori quelli di claude.ai, che non hanno un marketplace, e quelli installati in Claude solo in alcuni progetti. */
export async function pluginInstalls(paths: ResolvedPaths): Promise<Map<string, Partial<Record<ScopeAppId, PluginInstall>>>> {
  const out = new Map<string, Partial<Record<ScopeAppId, PluginInstall>>>()
  const claude = (await claudeInstallations(paths).catch(() => [])).filter((i) => i.scope === 'user')
  for (const p of await installedPlugins(paths)) {
    if (p.id.endsWith('@synced')) continue
    const c = claude.find((i) => i.id === p.id)
    const [name, market = ''] = p.id.split('@')
    const dir = p.codex === undefined ? undefined : await latestVersionDir(path.join(paths.codex.home, 'plugins', 'cache', market, name))
    out.set(p.id, {
      ...(c && p.claude !== undefined ? { claude: { enabled: p.claude, version: c.version, dir: c.installPath } } : {}),
      ...(p.codex !== undefined ? { codex: { enabled: p.codex, version: dir && path.basename(dir), dir } } : {})
    })
  }
  return out
}

/** Il file di impostazioni dello scope, dove sta enabledPlugins. */
export function scopeSettingsFile(paths: ResolvedPaths, i: Pick<ClaudeInstallation, 'scope' | 'projectPath'>): string | undefined {
  if (i.scope === 'user') return path.join(paths.claude.home, 'settings.json')
  if (!i.projectPath) return undefined
  return path.join(i.projectPath, '.claude', i.scope === 'local' ? 'settings.local.json' : 'settings.json')
}

/** Valori di enabledPlugins nel progetto; local vince su shared. */
const claudeValues = (dir: string, id: string) => claudeSettingValues(dir, ['enabledPlugins', id], pickBool)

async function codexValue(dir: string, id: string): Promise<{ table?: Json; enabled?: boolean; error?: string }> {
  try {
    const table = await readTomlTable(path.join(dir, '.codex', 'config.toml'), ['plugins', id])
    return { table, enabled: pickBool(table?.enabled) }
  } catch (e) {
    return { error: (e as Error).message }
  }
}

const word = (on: boolean) => (on ? tr('acceso', 'on') : tr('spento', 'off'))
const appName = (a: ScopeAppId) => (a === 'claude' ? 'Claude' : 'Codex')

/** Stato dei plugin installati in un repo, letto dai file del progetto e dei suoi worktree. */
export async function analyzePlugins(c: ScopeCtx, layout: GitLayout, plugins?: InstalledPlugin[]): Promise<RepoScopeItem[]> {
  const items: RepoScopeItem[] = []
  const claudeOn: { id: string; name: string }[] = []
  for (const p of plugins ?? (await installedPlugins(c.paths))) {
    const per: { app: ScopeAppId; dflt: boolean; vals: (boolean | undefined)[]; where?: string; error?: string }[] = []
    if (p.claude !== undefined) {
      const vals: (boolean | undefined)[] = []
      let where: string | undefined
      for (const [i, dir] of layout.dirs.entries()) {
        const v = await claudeValues(dir, p.id)
        vals.push(v.local ?? v.shared)
        if (i === 0) where = v.local !== undefined ? 'settings.local.json' : v.shared !== undefined ? 'settings.json' : undefined
      }
      per.push({ app: 'claude', dflt: p.claude, vals, where })
      if ((vals[0] ?? p.claude) && installedHere(p.claudeIn, layout.project)) claudeOn.push({ id: p.id, name: p.claudeName ?? pluginNameOf(p.id) })
    }
    if (p.codex !== undefined) {
      const vals: (boolean | undefined)[] = []
      let error: string | undefined
      for (const dir of layout.dirs) {
        const v = await codexValue(dir, p.id)
        error ??= v.error
        vals.push(v.enabled)
      }
      per.push({ app: 'codex', dflt: p.codex, vals, where: vals[0] !== undefined ? '.codex/config.toml' : undefined, error })
    }
    const lead = per.find((x) => x.vals[0] !== undefined) ?? per[0]
    const override = lead.vals[0] === undefined ? undefined : lead.vals[0] ? 'on' : 'off'
    const dflt: ItemDefault = per[0].dflt ? 'on' : 'off'
    const active = override ? override === 'on' : per[0].dflt
    const apps: RepoScopeApp[] = per.map((x) => {
      const effective = x.vals[0] ?? x.dflt
      if (x.error) return { app: x.app, state: 'conflict', detail: tr(`.codex/config.toml non leggibile: ${x.error}`, `.codex/config.toml is not readable: ${x.error}`) }
      if (effective !== active) return { app: x.app, state: 'align', detail: tr(`per ${appName(x.app)} qui è ${word(effective)}`, `for ${appName(x.app)} it is ${word(effective)} here`) }
      if (x.vals.some((v) => (v ?? x.dflt) !== effective)) return { app: x.app, state: 'align', detail: tr('un worktree ha un valore diverso', 'a worktree has a different value') }
      return { app: x.app, state: 'ok', detail: x.where ? `${word(effective)} in ${x.where}` : tr(`segue il default (${word(x.dflt)})`, `follows the default (${word(x.dflt)})`) }
    })
    const defaultLabel = per.length > 1 && per[0].dflt !== per[1].dflt ? per.map((x) => `${appName(x.app)} ${word(x.dflt)}`).join(' · ') : undefined
    items.push({ key: `plugin:${p.id}`, kind: 'plugin', name: p.id, default: dflt, defaultLabel, override, active, apps })
  }
  // L'interruttore resta com'è: oscurato non vuol dire spento.
  for (const [id, by] of shadowedPlugins(claudeOn)) {
    const it = items.find((i) => i.name === id)!
    it.shadowedBy = by
    it.active = false
    for (const a of it.apps) if (a.app === 'claude' && a.state === 'ok') a.detail = shadowText(by)
  }
  return items
}

/**
 * Scritture per portare un plugin allo stato scelto in un repo e nei suoi worktree. needTrust: si scrive nel config.toml del repo.
 * personal: per Claude solo nel file personale, anche se la chiave sta in quello condiviso.
 */
export async function pluginEdits(c: ScopeCtx, layout: GitLayout, p: InstalledPlugin, value: ScopeValue, personal?: boolean): Promise<{ edits: PlannedEdit[]; needTrust: boolean; warnings: string[] }> {
  const edits: PlannedEdit[] = []
  const warnings: string[] = []
  let needTrust = false
  const key = `plugin:${p.id}`
  const want = value === 'inherit' ? undefined : value === 'on'
  for (const dir of layout.dirs) {
    if (p.claude !== undefined) {
      const dflt = p.claude
      edits.push(
        ...(await claudeSettingEdits(c, layout, dir, {
          itemKey: key,
          keyPath: ['enabledPlugins', p.id],
          pick: pickBool,
          want,
          personal,
          text: (w, file) =>
            w === undefined
              ? tr(`Togli l'eccezione per ${p.id} da ${file}: per Claude torna il default (${word(dflt)})`, `Remove the exception for ${p.id} from ${file}: Claude goes back to the default (${word(dflt)})`)
              : w
                ? tr(`Accendi il plugin ${p.id} per Claude in ${file}`, `Turn on the ${p.id} plugin for Claude in ${file}`)
                : tr(`Spegni il plugin ${p.id} per Claude in ${file}`, `Turn off the ${p.id} plugin for Claude in ${file}`)
        }))
      )
    }
    if (p.codex !== undefined) {
      const file = path.join(dir, '.codex', 'config.toml')
      const v = await codexValue(dir, p.id)
      if (v.error) {
        warnings.push(tr(`${c.short(file)} non leggibile: ${v.error}`, `${c.short(file)} is not readable: ${v.error}`))
        continue
      }
      if (want === undefined) {
        if (v.enabled === undefined) continue
        const rest = Object.fromEntries(Object.entries(v.table ?? {}).filter(([k]) => k !== 'enabled'))
        edits.push({ op: 'repo', itemKey: key, auto: false, edit: { kind: 'toml', file, keys: ['plugins', p.id], value: Object.keys(rest).length ? rest : undefined }, detail: tr(`Togli l'eccezione per ${p.id} da ${c.short(file)}: per Codex torna il default (${word(p.codex)})`, `Remove the exception for ${p.id} from ${c.short(file)}: Codex goes back to the default (${word(p.codex)})`)
        })
      } else {
        needTrust = true
        if (v.enabled === want) continue
        const created = !(await exists(file))
        edits.push({
          op: 'repo',
          itemKey: key,
          auto: false,
          edit: { kind: 'toml', file, keys: ['plugins', p.id], value: { ...(v.table ?? {}), enabled: want }, exclude: created ? excludeRef(layout, dir, file) : undefined },
          detail: want
            ? tr(`Accendi il plugin ${p.id} per Codex in ${c.short(file)} (enabled = ${want})${created ? ', file nuovo escluso da git' : ''}`, `Turn on the ${p.id} plugin for Codex in ${c.short(file)} (enabled = ${want})${created ? ', new file excluded from git' : ''}`)
            : tr(`Spegni il plugin ${p.id} per Codex in ${c.short(file)} (enabled = ${want})${created ? ', file nuovo escluso da git' : ''}`, `Turn off the ${p.id} plugin for Codex in ${c.short(file)} (enabled = ${want})${created ? ', new file excluded from git' : ''}`)
        })
      }
    }
  }
  return { edits, needTrust, warnings }
}
