import { CODEX_BUNDLED_KEY, isMcpToolApp, isToolTarget, presentApps, TARGET_APP_NAMES, TOOL_TARGETS, type AppId, type Instance, type Inventory, type McpToolAppId, type ProjectInfo, type ProjectOverride, type RepoSuggestion, type Rule, type RulesInfo, type RuleWhen, type SkillObservation, type SkillUsage, type SuggestionEffect, type SuggestionsResult } from '@shared/types'
import { appBudget, claudePluginState, claudePluginStates, inProject, mcpUsageKeys, mcpUsageName, usageName } from '@shared/budget'
import type { Manifest } from '../sync/store'
import { isActive, overrideOf } from '../sync/scope'
import { normalize } from '../core/fsutil'
import { pluginAlignments } from './align'
import { keyMatches } from './rules'
import type { Keep } from '@shared/keep'
import { tr } from '@shared/i18n'

/**
 * Suggerimenti per progetto: dalle regole (rules.yaml o la predefinita) e dall'uso delle skill.
 * Non scrive nulla: ogni suggerimento porta le modifiche da passare a planScope (anteprima e backup come sempre)
 * e le eccezioni da simulare nel conto dei token (appBudget extra).
 *
 * Leve per spegnere, per tipo (docs/INTERRUTTORI.md):
 * - skill fuori dall'archivio: Claude skillOverrides "off" nei settings del repo; Codex nessuna;
 * - skill dell'archivio accesa di default: come sopra (eccezione off nel manifest); Codex nessuna;
 * - skill dell'archivio spenta di default e collegata nel repo: si toglie l'eccezione, quindi il collegamento (Claude e Codex);
 * - skill di un plugin: solo spegnendo il plugin, se nessuna delle sue skill e nessuno dei suoi server MCP è usato qui;
 * - server MCP dell'archivio: eccezione off nel manifest (regola con off: mcp:…), se non è stato chiamato qui.
 * Per l'utente (elementi mai usati in nessuna cartella, src/main/sync/userDefaults.ts):
 * - skill fuori dall'archivio: Claude skillOverrides "off" in ~/.claude/settings.json, Codex [[skills.config]] per nome;
 * - skill dell'archivio accesa ovunque: spenta di default (si accende nei repo scelti);
 * - plugin: enabledPlugins in ~/.claude/settings.json, [plugins."<id>"] enabled in ~/.codex/config.toml;
 * - skill incluse con Codex (skills/.system), se nessuna si usa: tutte insieme con [skills.bundled] enabled = false.
 * Sempre, senza rules.yaml: skill del repo con lo stesso nome di una di un plugin acceso qui (shadowRule).
 */

type Family = 'claude' | 'codex'
const FAMILIES: Family[] = ['claude', 'codex']
const APPS: Record<Family, AppId[]> = { claude: ['claude', 'orca-claude'], codex: ['codex', 'orca-codex'] }
const LABEL: Record<Family, string> = { claude: 'Claude', codex: 'Codex' }
const DAY = 86_400_000
const DEFAULT_MIN_SESSIONS = 5

/** Spegnere o accendere in .codex/config.toml del repo. */
const codexRepo = (on: boolean) => tr(`enabled = ${on} in .codex/config.toml del repo (serve la fiducia)`, `enabled = ${on} in the repo's .codex/config.toml (requires trust)`)
const stayOnLibrary = () => tr('resta accesa: per spegnerla qui la skill deve essere spenta di default nell’archivio', 'stays on: to turn it off here, the skill must be off by default in the library')
const stayOnOutside = () => tr('resta accesa: Codex non ha un interruttore per repo per le skill fuori dall’archivio', 'stays on: Codex has no per-repo switch for skills outside the library')
const claudeMcpOff = () => tr('disabledMcpServers nella voce del progetto (~/.claude.json)', 'disabledMcpServers in the project entry (~/.claude.json)')
const sessions = (n: number) => tr(`${n} sessioni`, n === 1 ? '1 session' : `${n} sessions`)
const lastDays = (n: number) => tr(`negli ultimi ${n} giorni`, `in the last ${n} days`)

export interface SuggestInput {
  inv: Inventory
  usage?: SkillUsage
  manifest: Manifest | null
  rules: RulesInfo
  /** Descrizione di ciò che soddisfa la condizione nel repo, o undefined. */
  evidence: (repo: string, w: RuleWhen) => Promise<string | undefined>
  ignored?: Set<string>
  /** Elementi protetti (src/shared/keep.ts): nessuna proposta di spegnerli. */
  keep?: Keep
  now?: number
}

interface LoadedSkill {
  name: string
  pluginId?: string
  /** Skill propria del repo (non un collegamento all'archivio): mai proposta. */
  own: boolean
  /** Skill inclusa con Codex (skills/.system). */
  system: boolean
  fams: Set<Family>
}

/** Skill caricate nel repo (o, senza repo, a livello utente) da Claude e da Codex (nome normalizzato + origine). */
function loadedSkills(inv: Inventory, repo: string | undefined, m: Manifest | null): LoadedSkill[] {
  const out = new Map<string, LoadedSkill>()
  for (const fam of FAMILIES) {
    for (const it of appBudget(inv, new Map(), fam, repo).items) {
      if (it.inst.kind !== 'skill' || it.inst.native) continue
      const pluginId = it.inst.source?.startsWith('plugin:') ? it.inst.source.slice(7) : undefined
      const k = `${pluginId ?? ''}|${usageName(it.inst.name)}`
      const s = out.get(k) ?? { name: it.inst.name, pluginId, own: it.loc.level === 'project' && !m?.skills[it.inst.name], system: false, fams: new Set<Family>() }
      s.fams.add(fam)
      if (it.inst.source === 'system') s.system = true
      out.set(k, s)
    }
  }
  return [...out.values()]
}

/** Server MCP dei plugin caricati nel repo (o a livello utente), per plugin: nomi e famiglie. */
function loadedPluginMcp(inv: Inventory, repo: string | undefined): Map<string, { names: Set<string>; fams: Set<Family> }> {
  const out = new Map<string, { names: Set<string>; fams: Set<Family> }>()
  for (const fam of FAMILIES) {
    for (const it of appBudget(inv, new Map(), fam, repo).items) {
      if (it.inst.native || it.inst.kind !== 'mcp' || !it.inst.source?.startsWith('plugin:')) continue
      const id = it.inst.source.slice(7)
      const r = out.get(id) ?? { names: new Set<string>(), fams: new Set<Family>() }
      r.names.add(it.inst.name)
      r.fams.add(fam)
      out.set(id, r)
    }
  }
  return out
}

/** Nomi (mcpUsageName) dei server MCP chiamati nella finestra, nel repo se indicato. undefined: cronologie lette prima che si contassero. */
function usedMcp(usage: SkillUsage, since: number, repo?: string): Set<string> | undefined {
  if (!usage.mcp) return undefined
  return new Set(usage.mcp.filter((u) => Date.parse(u.t) >= since && (!repo || inProject(u.cwd, repo))).map((u) => mcpUsageName(u.server)))
}

const mcpUsed = (used: Set<string>, name: string, source?: string) => mcpUsageKeys(name, source).some((k) => used.has(k))

/** Testo dei pezzi di un plugin non usati: "la sua skill x", "nessuna delle sue 3 skill (…) né il server MCP y". */
function pluginUnusedText(skills: string[], servers: string[]): string {
  const sk = skills.length === 0 ? '' : skills.length === 1 ? tr(`la sua skill ${skills[0]}`, `its skill ${skills[0]}`) : tr(`nessuna delle sue ${skills.length} skill (${skills.join(', ')})`, `none of its ${skills.length} skills (${skills.join(', ')})`)
  const mc = servers.length === 0 ? '' : servers.length === 1 ? tr(`il server MCP ${servers[0]}`, `the MCP server ${servers[0]}`) : tr(`i server MCP ${servers.join(', ')}`, `the MCP servers ${servers.join(', ')}`)
  return [sk, mc].filter(Boolean).join(skills.length > 1 ? tr(' né ', ' nor ') : tr(' e ', ' and '))
}

/** Famiglie servite da un server MCP dell'archivio. */
const mcpFams = (targets: string[]): Family[] => FAMILIES.filter((f) => targets.includes(`mcp-${f}`))
/** Gli strumenti aggiuntivi che ricevono il server: seguono solo il valore generale e il loro uso non si legge. */
const inTools = (inv: Inventory, targets: string[]): McpToolAppId[] => targets.filter(isToolTarget).map((t) => TOOL_TARGETS[t]).filter((a) => presentApps(inv).includes(a))
const toolsStay = (inv: Inventory, targets: string[]): SuggestionEffect[] =>
  inTools(inv, targets).map((app) => {
    const who = TARGET_APP_NAMES[app]
    return { app, ok: false, detail: tr(`${who} segue solo il valore generale: non applica le eccezioni per progetto`, `${who} only follows the general setting: it does not apply per-project exceptions`) }
  })

/**
 * Il plugin rientra nella regola sull'uso: indicato come plugin:… in off, o tutte le sue skill indicate (come prima che
 * si contasse l'uso degli MCP). Un plugin con soli server MCP serve plugin:… o mcp:… dei suoi server.
 */
function pluginInRule(rule: Rule, key: string, skills: LoadedSkill[], servers: string[] = []): boolean {
  if (keyMatches(key, rule.off)) return true
  if (skills.length) return skills.every((s) => keyMatches(`skill:${s.name}`, rule.off) && !keyMatches(`skill:${s.name}`, rule.except))
  return servers.length > 0 && servers.every((n) => keyMatches(`mcp:${n}`, rule.off))
}

const famText = (fams: Iterable<Family>, ses: Record<Family, number>) =>
  [...fams]
    .filter((f) => ses[f])
    .map((f) => `${LABEL[f]} ${ses[f]}`)
    .join(', ')

const projectOverride = (p: ProjectInfo, kind: ProjectOverride['kind'], name: string, apps: AppId[]) =>
  p.overrides?.find((o) => o.kind === kind && o.name.toLowerCase() === name.toLowerCase() && o.apps.some((a) => apps.includes(a)))?.value

export async function suggest(input: SuggestInput): Promise<SuggestionsResult> {
  const { inv, usage, manifest: m, rules, ignored } = input
  const now = input.now ?? Date.now()
  const keep = input.keep ?? (() => false)
  const byRepo: SuggestionsResult['byRepo'] = {}
  const stuck: SuggestionsResult['stuck'] = {}
  const plugins = pluginStates(inv)
  const natives = new Set(inv.entities.filter(e => e.native).map(e => e.key))
  const listings = new Map(usage?.observations?.filter((x) => x.family === 'claude').map((x) => [normalize(x.cwd), x]))

  for (const p of inv.projects) {
    const repo = p.path
    const out = new Map<string, RepoSuggestion>()
    const add = (s: Omit<RepoSuggestion, 'id' | 'repo' | 'ignored'>) => {
      if (natives.has(s.key.toLowerCase()) || out.has(s.key)) return // la prima regola vince
      if (s.action === 'off' && keep(s.key)) return
      const id = `${repo}|${s.key}|${s.action}`
      out.set(s.key, { id, repo, ...s, ...(ignored?.has(id) ? { ignored: true } : {}) })
    }
    let loaded: LoadedSkill[] | undefined
    const skills = () => (loaded ??= loadedSkills(inv, repo, m))
    const stuckHere = (name: string) => {
      const s = (stuck[repo] ??= { app: 'codex', names: [] })
      if (!s.names.includes(name)) s.names.push(name)
    }

    // Prima delle regole: sulla stessa chiave vince il primo suggerimento.
    shadowRule(inv, p, plugins, natives, add, listings.get(normalize(repo)))
    for (const rule of rules.rules) {
      if (rule.unused !== undefined) {
        if (usage) usageRule(rule, rule.unused, usage, now, p, skills(), m, inv, add, stuckHere, keep)
        continue
      }
      let ev: string | undefined = ''
      if (rule.when) {
        ev = await input.evidence(repo, rule.when)
        if (!ev) continue
      }
      if (rule.unless && (await input.evidence(repo, rule.unless))) continue
      const reason = ev || tr('il repo non corrisponde alle eccezioni della regola', "the repo matches none of the rule's exceptions")
      for (const action of ['on', 'off'] as const) {
        const patterns = rule[action]
        if (!patterns?.length) continue
        staticRule(rule, action, patterns, reason, p, skills(), m, plugins, inv, add)
      }
    }
    if (out.size) byRepo[repo] = [...out.values()]
  }
  const user = usage ? userSuggestions(rules.rules, usage, now, inv, m, keep, ignored).filter(s => !natives.has(s.key.toLowerCase())) : []
  return { computedAt: new Date(now).toISOString(), rules, byRepo, user, align: pluginAlignments(inv, m, ignored), stuck }
}

// ---------------- Default per l'utente ----------------

/**
 * Elementi caricati a livello utente e mai usati in nessuna cartella nella finestra: si spengono per l'utente, non repo per repo.
 * Valgono le regole sull'uso senza condizioni sul repo (when, unless), come la predefinita.
 */
function userSuggestions(rules: Rule[], usage: SkillUsage, now: number, inv: Inventory, m: Manifest | null, keep: Keep, ignored?: Set<string>): RepoSuggestion[] {
  const out = new Map<string, RepoSuggestion>()
  const add = (s: Omit<RepoSuggestion, 'id' | 'repo' | 'ignored'>) => {
    if (out.has(s.key) || keep(s.key)) return // la prima regola vince
    const id = `user|${s.key}|${s.action}`
    out.set(s.key, { id, repo: '', ...s, ...(ignored?.has(id) ? { ignored: true } : {}) })
  }
  const loaded = loadedSkills(inv, undefined, m)
  for (const rule of rules) {
    if (rule.unused === undefined || rule.when || rule.unless) continue
    const since = now - rule.unused * DAY
    const used = new Set(usage.uses.filter((u) => Date.parse(u.t) >= since).map((u) => usageName(u.skill)))
    const ses: Record<Family, number> = { claude: 0, codex: 0 }
    for (const s of usage.sessions) if (Date.parse(s.t) >= since) ses[s.family]++
    const min = rule.minSessions ?? DEFAULT_MIN_SESSIONS
    const total = (fams: Iterable<Family>) => [...fams].reduce((n, f) => n + ses[f], 0)
    const candidate = (name: string) => keyMatches(`skill:${name}`, rule.off) && !keyMatches(`skill:${name}`, rule.except) && !keep(`skill:${name}`) && !used.has(usageName(name))
    const window = lastDays(rule.unused)

    // Skill incluse con Codex: se nessuna si usa, una proposta sola per tutte ([skills.bundled]); se no, una per una.
    const bundled = loaded.filter((s) => s.system && !s.pluginId)
    const bundledIdle = !inv.instances.some(i => i.source === 'system' && i.native) && bundled.length > 0 && bundled.every((s) => candidate(s.name)) && ses.codex >= min
    if (bundledIdle) {
      const names = bundled.map((s) => s.name).sort()
      add({
        key: CODEX_BUNDLED_KEY,
        kind: 'skill',
        name: tr(`skill incluse con Codex (${names.length})`, `skills bundled with Codex (${names.length})`),
        action: 'off',
        rule: rule.name,
        reason: tr(`${names.join(', ')}: nessuna usata in nessuna cartella, ${sessions(ses.codex)} ${window} (Codex ${ses.codex})`, `${names.join(', ')}: none used in any folder, ${sessions(ses.codex)} ${window} (Codex ${ses.codex})`),
        changes: [{ key: CODEX_BUNDLED_KEY, value: 'off' }],
        simulate: names.map((name) => ({ apps: APPS.codex, kind: 'skill' as const, name, value: 'off' as const, file: '' })),
        effects: [{ app: 'codex', ok: true, detail: tr('[skills.bundled] enabled = false in ~/.codex/config.toml: Codex non le carica in nessun repo, la cartella resta', "[skills.bundled] enabled = false in ~/.codex/config.toml: Codex doesn't load them in any repo, the folder stays") }],
        unusedEverywhere: true
      })
    }

    for (const l of loaded) {
      // Con la proposta per tutte le incluse, Codex è già coperto: resta l'eventuale skill omonima di Claude.
      const s = bundledIdle && l.system ? { ...l, fams: new Set([...l.fams].filter((f) => f !== 'codex')) } : l
      if (s.pluginId || !s.fams.size || !candidate(s.name) || total(s.fams) < min) continue
      const key = `skill:${s.name}`
      const fams = [...s.fams]
      const base = {
        key,
        kind: 'skill' as const,
        name: s.name,
        action: 'off' as const,
        rule: rule.name,
        reason: tr(`mai usata in nessuna cartella: ${sessions(total(s.fams))} ${window} (${famText(s.fams, ses)})`, `never used in any folder: ${sessions(total(s.fams))} ${window} (${famText(s.fams, ses)})`),
        simulate: [{ apps: fams.flatMap((f) => APPS[f]), kind: 'skill' as const, name: s.name, value: 'off' as const, file: '' }],
        unusedEverywhere: true
      }
      if (m?.skills[s.name])
        add({
          ...base,
          changes: [{ key, value: 'off' }],
          effects: fams.map((f) => ({ app: f, ok: true, detail: tr("spenta di default nell'archivio: via i collegamenti globali, si accende nei repo scelti", 'off by default in the library: global links removed, turned on in the chosen repos') }))
        })
      else
        add({
          ...base,
          changes: fams.map((f) => ({ key, value: 'off' as const, app: f })),
          effects: fams.map((f) => ({
            app: f,
            ok: true,
            detail:
              f === 'claude'
                ? tr('skillOverrides "off" in ~/.claude/settings.json: un repo può riaccenderla', 'skillOverrides "off" in ~/.claude/settings.json: a repo can turn it back on')
                : tr('[[skills.config]] enabled = false in ~/.codex/config.toml: vale in tutti i repo', '[[skills.config]] enabled = false in ~/.codex/config.toml: applies to every repo')
          }))
        })
    }

    // Server MCP dell'archivio mai chiamati: spenti di default (si accendono nei repo scelti).
    const mcpUsed_ = usedMcp(usage, since)
    if (mcpUsed_ && m) {
      for (const [name, e] of Object.entries(m.mcp)) {
        const key = `mcp:${name}`
        if ((e.default ?? 'on') === 'off' || !keyMatches(key, rule.off) || keyMatches(key, rule.except) || mcpUsed(mcpUsed_, name)) continue
        const fams = mcpFams(e.targets as string[])
        if (!fams.length || total(fams) < min) continue
        add({
          key,
          kind: 'mcp',
          name,
          action: 'off',
          rule: rule.name,
          reason: tr(`mai chiamato in nessuna cartella: ${sessions(total(fams))} ${window} (${famText(fams, ses)})`, `never called in any folder: ${sessions(total(fams))} ${window} (${famText(fams, ses)})`),
          changes: [{ key, value: 'off' }],
          simulate: [{ apps: [...fams.flatMap((f) => APPS[f]), ...inTools(inv, e.targets)], kind: 'mcp', name, value: 'off', file: '' }],
          effects: [
            ...fams.map((f): SuggestionEffect => ({ app: f, ok: true, detail: tr("spento di default nell'archivio: via la definizione utente, si accende nei repo scelti", 'off by default in the library: user definition removed, turned on in the chosen repos') })),
            ...inTools(inv, e.targets).map((app): SuggestionEffect => {
              const who = TARGET_APP_NAMES[app]
              return { app, ok: true, detail: tr(`spento ovunque anche in ${who}, di cui PolyContext non legge l'uso`, `off everywhere in ${who} too, whose usage PolyContext does not read`) }
            })
          ],
          unusedEverywhere: true
        })
      }
    }

    const byPlugin = new Map<string, LoadedSkill[]>()
    for (const s of loaded) if (s.pluginId) byPlugin.set(s.pluginId, [...(byPlugin.get(s.pluginId) ?? []), s])
    const pmcp = loadedPluginMcp(inv, undefined)
    for (const id of new Set([...byPlugin.keys(), ...pmcp.keys()])) {
      const list = byPlugin.get(id) ?? []
      const servers = [...(pmcp.get(id)?.names ?? [])].sort()
      const key = `plugin:${id}`
      if (keyMatches(key, rule.except) || !pluginInRule(rule, key, list, servers) || list.some((s) => used.has(usageName(s.name)) || keep(`skill:${usageName(s.name)}`))) continue
      // Server MCP: si propone solo se l'uso è misurato e nessuno è stato chiamato.
      if (servers.length && (!mcpUsed_ || servers.some((n) => mcpUsed(mcpUsed_, n, `plugin:${id}`)))) continue
      const fams = new Set([...list.flatMap((s) => [...s.fams]), ...(pmcp.get(id)?.fams ?? [])])
      if (total(fams) < min) continue
      const names = list.map((s) => s.name)
      add({
        key,
        kind: 'plugin',
        name: id,
        action: 'off',
        rule: rule.name,
        reason: tr(`${pluginUnusedText(names, servers)}: nessun uso in nessuna cartella, ${sessions(total(fams))} ${window} (${famText(fams, ses)})`, `${pluginUnusedText(names, servers)}: no use in any folder, ${sessions(total(fams))} ${window} (${famText(fams, ses)})`),
        changes: [...fams].map((f) => ({ key, value: 'off' as const, app: f })),
        simulate: [{ apps: [...fams].flatMap((f) => APPS[f]), kind: 'plugin', name: id, value: 'off', file: '' }],
        effects: [...fams].map((f) => ({
          app: f,
          ok: true,
          detail: `${f === 'claude' ? 'enabledPlugins false in ~/.claude/settings.json' : 'enabled = false in ~/.codex/config.toml'}: ${tr('resta acceso nei repo che lo accendono', 'stays on in the repos that turn it on')}`
        })),
        unusedEverywhere: true
      })
    }
  }
  return [...out.values()]
}

// ---------------- Regola sull'uso ----------------

function usageRule(
  rule: Rule,
  days: number,
  usage: SkillUsage,
  now: number,
  p: ProjectInfo,
  loaded: LoadedSkill[],
  m: Manifest | null,
  inv: Inventory,
  add: (s: Omit<RepoSuggestion, 'id' | 'repo' | 'ignored'>) => void,
  stuck: (name: string) => void,
  keep: Keep
) {
  const repo = p.path
  const since = now - days * DAY
  const inWindow = usage.uses.filter((u) => Date.parse(u.t) >= since)
  const usedHere = new Set(inWindow.filter((u) => inProject(u.cwd, repo)).map((u) => usageName(u.skill)))
  const usedAnywhere = new Set(inWindow.map((u) => usageName(u.skill)))
  const ses: Record<Family, number> = { claude: 0, codex: 0 }
  for (const s of usage.sessions) if (Date.parse(s.t) >= since && inProject(s.cwd, repo)) ses[s.family]++
  const min = rule.minSessions ?? DEFAULT_MIN_SESSIONS
  const enough = (fams: Iterable<Family>) => [...fams].reduce((n, f) => n + ses[f], 0) >= min
  const total = (fams: Iterable<Family>) => [...fams].reduce((n, f) => n + ses[f], 0)
  const candidate = (name: string) => keyMatches(`skill:${name}`, rule.off) && !keyMatches(`skill:${name}`, rule.except) && !keep(`skill:${name}`) && !usedHere.has(usageName(name))
  const window = lastDays(days)

  // Skill singole (non dei plugin).
  for (const s of loaded) {
    if (s.pluginId || s.own || !candidate(s.name) || !enough(s.fams)) continue
    const key = `skill:${s.name}`
    const reason = tr(`mai usata in ${sessions(total(s.fams))} ${window} (${famText(s.fams, ses)})`, `never used in ${sessions(total(s.fams))} ${window} (${famText(s.fams, ses)})`)
    const everywhere = !usedAnywhere.has(usageName(s.name))
    const claudeOv = projectOverride(p, 'skill', s.name, APPS.claude)
    const entry = m?.skills[s.name]
    if (entry && (entry.default ?? 'on') === 'off') {
      // Collegata nel repo da un'eccezione: togliendola sparisce per entrambe le app.
      if (overrideOf(m!, key, repo) !== 'on') continue
      const fams = [...s.fams]
      add({
        key,
        kind: 'skill',
        name: s.name,
        action: 'off',
        rule: rule.name,
        reason,
        changes: [{ key, repo, value: 'inherit' }],
        simulate: [{ apps: fams.flatMap((f) => APPS[f]), kind: 'skill', name: s.name, value: 'off', file: '' }],
        effects: fams.map((f) => ({ app: f, ok: true, detail: tr(`togli il collegamento ${f === 'claude' ? '.claude/skills' : '.agents/skills'}/${s.name} (la skill è spenta di default)`, `remove the link ${f === 'claude' ? '.claude/skills' : '.agents/skills'}/${s.name} (the skill is off by default)`) })),
        unusedEverywhere: everywhere
      })
      continue
    }
    if (!s.fams.has('claude')) {
      stuck(s.name)
      continue
    }
    if (claudeOv === 'off' || claudeOv === 'name-only') continue // già spenta o ridotta per Claude
    if (entry && overrideOf(m!, key, repo) === 'off') continue
    const effects: SuggestionEffect[] = [{ app: 'claude', ok: true, detail: tr('skillOverrides "off" nei settings del repo (dove è già dichiarata, se no in settings.local.json)', 'skillOverrides "off" in the repo settings (where it\'s already declared, otherwise in settings.local.json)') }]
    if (s.fams.has('codex'))
      effects.push({ app: 'codex', ok: false, detail: entry ? stayOnLibrary() : stayOnOutside() })
    add({ key, kind: 'skill', name: s.name, action: 'off', rule: rule.name, reason, changes: [{ key, repo, value: 'off' }], simulate: [{ apps: APPS.claude, kind: 'skill', name: s.name, value: 'off', file: '' }], effects, unusedEverywhere: everywhere })
  }

  // Server MCP dell'archivio accesi qui e mai chiamati qui (regola con off: mcp:…). Una scelta già fatta per il repo vince.
  const mcpHere = usedMcp(usage, since, repo)
  const mcpAnywhere = usedMcp(usage, since)
  if (mcpHere && mcpAnywhere && m) {
    for (const [name, e] of Object.entries(m.mcp)) {
      const key = `mcp:${name}`
      if (!keyMatches(key, rule.off) || keyMatches(key, rule.except) || mcpUsed(mcpHere, name) || overrideOf(m, key, repo) || !isActive(m, key, repo)) continue
      const fams = mcpFams(e.targets as string[])
      if (!fams.length || !enough(fams)) continue
      const effects: SuggestionEffect[] = fams.map((f) =>
        f === 'claude' ? { app: f, ok: true, detail: claudeMcpOff() } : { app: f, ok: true, detail: codexRepo(false) }
      )
      effects.push(...toolsStay(inv, e.targets))
      add({
        key,
        kind: 'mcp',
        name,
        action: 'off',
        rule: rule.name,
        reason: tr(`mai chiamato in ${sessions(total(fams))} ${window} (${famText(fams, ses)})`, `never called in ${sessions(total(fams))} ${window} (${famText(fams, ses)})`),
        changes: [{ key, repo, value: 'off' }],
        simulate: [{ apps: fams.flatMap((f) => APPS[f]), kind: 'mcp', name, value: 'off', file: '' }],
        effects,
        unusedEverywhere: !mcpUsed(mcpAnywhere, name)
      })
    }
  }

  // Plugin: si propone di spegnerlo solo se nessuna delle sue skill è usata qui e nessuno dei suoi server MCP è stato chiamato qui.
  const byPlugin = new Map<string, LoadedSkill[]>()
  for (const s of loaded) if (s.pluginId) byPlugin.set(s.pluginId, [...(byPlugin.get(s.pluginId) ?? []), s])
  const pmcp = loadedPluginMcp(inv, repo)
  for (const id of new Set([...byPlugin.keys(), ...pmcp.keys()])) {
    const list = byPlugin.get(id) ?? []
    const servers = [...(pmcp.get(id)?.names ?? [])].sort()
    const key = `plugin:${id}`
    if (keyMatches(key, rule.except) || !pluginInRule(rule, key, list, servers) || list.some((s) => usedHere.has(usageName(s.name)) || keep(`skill:${usageName(s.name)}`))) continue
    // Uso degli MCP non ancora misurato (cronologie lette prima) o un server chiamato qui: il plugin serve.
    if (servers.length && (!mcpHere || servers.some((n) => mcpUsed(mcpHere, n, `plugin:${id}`)))) continue
    const fams = new Set([...list.flatMap((s) => [...s.fams]), ...(pmcp.get(id)?.fams ?? [])])
    if (!enough(fams)) continue
    if ([...fams].some((f) => projectOverride(p, 'plugin', id, APPS[f]) === 'off')) continue
    const names = list.map((s) => s.name)
    add({
      key,
      kind: 'plugin',
      name: id,
      action: 'off',
      rule: rule.name,
      reason: tr(`${pluginUnusedText(names, servers)}: nessun uso in ${sessions(total(fams))} ${window} (${famText(fams, ses)})`, `${pluginUnusedText(names, servers)}: no use in ${sessions(total(fams))} ${window} (${famText(fams, ses)})`),
      changes: [{ key, repo, value: 'off' }],
      simulate: [{ apps: [...fams].flatMap((f) => APPS[f]), kind: 'plugin', name: id, value: 'off', file: '' }],
      effects: [...fams].map((f) => ({
        app: f,
        ok: true,
        detail: f === 'claude' ? tr('enabledPlugins false nei settings del repo; spegne anche comandi, agent e hook del plugin', "enabledPlugins false in the repo settings; also turns off the plugin's commands, agents and hooks") : codexRepo(false)
      })),
      unusedEverywhere: list.every((s) => !usedAnywhere.has(usageName(s.name))) && !servers.some((n) => mcpUsed(mcpAnywhere!, n, `plugin:${id}`))
    })
  }
}

// ---------------- Skill con lo stesso nome di un plugin acceso nel repo ----------------

export const SHADOW_RULE = 'skill con lo stesso nome (sempre attiva)'
const pluginOf = (i: Instance) => (i.source?.startsWith('plugin:') ? i.source.slice(7) : undefined)

/**
 * Una collisione nell'inventario non dimostra che entrambi i nomi arrivino al modello.
 * L'ultima lista disponibile della stessa cartella qualifica l'avviso senza cambiare il piano.
 */
function shadowRule(
  inv: Inventory, p: ProjectInfo, plugins: PluginState[], natives: Set<string>,
  add: (s: Omit<RepoSuggestion, 'id' | 'repo' | 'ignored'>) => void,
  listing?: SkillObservation
) {
  const local = new Map<string, string>()
  const byPlugin = new Map<string, Map<string, string>>()
  for (const app of APPS.claude) {
    for (const it of appBudget(inv, new Map(), app, p.path).items) {
      if (it.inst.kind !== 'skill') continue
      if (natives.has('skill:' + it.inst.name.toLowerCase())) continue
      const id = pluginOf(it.inst)
      const n = usageName(it.inst.name)
      if (id) (byPlugin.get(id) ?? byPlugin.set(id, new Map()).get(id)!).set(n, it.inst.name)
      else if (it.loc.level === 'project') local.set(n, it.inst.name)
    }
  }
  for (const [id, skills] of byPlugin) {
    const same = [...skills.keys()].filter((n) => local.has(n)).map((n) => local.get(n)!).sort()
    if (!same.length) continue
    const names = new Set(listing?.names.map((n) => n.toLowerCase()))
    const plugin = id.split('@')[0].toLowerCase()
    const pairs = same.filter((n) => names.has(usageName(n)) && names.has(plugin + ':' + usageName(n)))
    const evidence = listing?.partial
      ? tr(
          `La lista Claude del ${listing.t.slice(0, 10)} UTC è parziale. Risultano confermate ${pairs.length} coppie di nomi su ${same.length} possibili`,
          `The Claude list from ${listing.t.slice(0, 10)} UTC is partial. It confirms ${pairs.length} of ${same.length} possible name pairs`
        )
      : listing
        ? tr(
            `Nell’ultima lista Claude di questa cartella (${listing.t.slice(0, 10)} UTC) compaiono insieme il nome semplice e quello del plugin per ${pairs.length} skill su ${same.length}`,
            `The latest Claude list for this folder (${listing.t.slice(0, 10)} UTC) shows both the plain and plugin names for ${pairs.length} of ${same.length} skills`
          )
        : tr('La presenza di entrambi i nomi nella stessa sessione è da verificare', 'There is no session list here to verify that both names appear together')
    const rest = [...skills].filter(([n]) => !local.has(n)).map(([, name]) => name).sort()
    const mcp = [...new Set(inv.instances.filter((i) => i.kind === 'mcp' && pluginOf(i) === id).map((i) => i.name))].sort()
    const lost = [
      rest.length ? `${rest.length === 1 ? tr('la skill', 'the skill') : tr(`le ${rest.length} skill`, `the ${rest.length} skills`)} ${rest.join(', ')}` : '',
      mcp.length ? `${mcp.length === 1 ? tr('il server MCP', 'the MCP server') : tr('i server MCP', 'the MCP servers')} ${mcp.join(', ')}` : ''
    ].filter(Boolean)
    const codex = !!plugins.find((x) => x.id === id)?.fams.has('codex')
    const key = `plugin:${id}`
    add({
      key,
      kind: 'plugin',
      name: id,
      action: 'off',
      rule: tr(SHADOW_RULE, 'same-name skill (always on)'),
      reason: tr(
        `${same.length === 1 ? `la skill del repo ${same[0]} ha lo stesso nome di una` : `${same.length} skill del repo hanno lo stesso nome di skill`} del plugin` +
          `${same.length === 1 ? '' : ` (${same.join(', ')})`}. ${evidence}` +
          (lost.length ? `. Spento qui, mancano anche ${lost.join(' e ')}` : ''),
        `${same.length === 1 ? `the repo skill ${same[0]} has the same name as one` : `${same.length} repo skills have the same name as skills`} of the plugin` +
          `${same.length === 1 ? '' : ` (${same.join(', ')})`}. ${evidence}` +
          (lost.length ? `. Turning it off here also drops ${lost.join(' and ')}` : '')
      ),
      changes: [{ key, repo: p.path, value: 'off', personal: true }],
      simulate: [{ apps: codex ? [...APPS.claude, ...APPS.codex] : APPS.claude, kind: 'plugin', name: id, value: 'off', file: '' }],
      effects: [
        {
          app: 'claude',
          ok: true,
          detail: tr(
            "enabledPlugins false in .claude/settings.local.json del repo: vale solo su questo PC e vince sul file condiviso, che resta com'è; spegne anche comandi, agent e hook del plugin",
            "enabledPlugins false in the repo's .claude/settings.local.json: applies only on this PC and wins over the shared file, which stays as it is; also turns off the plugin's commands, agents and hooks"
          )
        },
        ...(codex ? [{ app: 'codex' as const, ok: true, detail: codexRepo(false) }] : [])
      ],
      duplicate: true
    })
  }
}

// ---------------- Regole su file, estensioni, parole chiave, percorso ----------------

interface PluginState {
  id: string
  fams: Set<Family>
  /** Acceso a livello utente in almeno un'app. */
  enabled: boolean
}

function pluginStates(inv: Inventory): PluginState[] {
  const locs = new Map(inv.locations.map((l) => [l.id, l]))
  const out = new Map<string, PluginState>()
  for (const i of inv.instances) {
    if (i.kind !== 'plugin') continue
    const loc = locs.get(i.locationId)
    const fam: Family | undefined = loc?.consumers.some((a) => APPS.claude.includes(a)) ? 'claude' : loc?.consumers.some((a) => APPS.codex.includes(a)) ? 'codex' : undefined
    if (!fam) continue
    const s = out.get(i.name) ?? { id: i.name, fams: new Set<Family>(), enabled: false }
    s.fams.add(fam)
    s.enabled ||= i.enabled
    out.set(i.name, s)
  }
  return [...out.values()]
}

/**
 * Nel repo Claude non carica il plugin @synced perché ne prevale uno omonimo, in ogni home in cui c'è: spegnerlo o accenderlo
 * non cambierebbe niente. extra: l'eccezione che si sta per proporre.
 */
function shadowedHere(inv: Inventory, id: string, repo: string, extra: ProjectOverride[]): boolean {
  const locs = new Map(inv.locations.map((l) => [l.id, l]))
  const states = APPS.claude.flatMap((app) => {
    const all = claudePluginStates(inv, app, repo, extra)
    return inv.instances.flatMap((i) => {
      const loc = locs.get(i.locationId)
      return i.kind === 'plugin' && i.name === id && loc?.consumers.includes(app) ? [claudePluginState(all, i, loc)] : []
    })
  })
  return states.length > 0 && states.every((s) => s?.shadowedBy)
}

function staticRule(
  rule: Rule,
  action: 'on' | 'off',
  patterns: string[],
  reason: string,
  p: ProjectInfo,
  loaded: LoadedSkill[],
  m: Manifest | null,
  plugins: PluginState[],
  inv: Inventory,
  add: (s: Omit<RepoSuggestion, 'id' | 'repo' | 'ignored'>) => void
) {
  const repo = p.path
  const pick = (key: string) => keyMatches(key, patterns) && !keyMatches(key, rule.except)
  const base = { action, rule: rule.name, reason }

  // Elementi dell'archivio: una scelta già fatta per il repo vince sulla regola.
  for (const [kind, entries] of [
    ['skill', m?.skills ?? {}],
    ['mcp', m?.mcp ?? {}]
  ] as const) {
    for (const [name, e] of Object.entries(entries)) {
      const key = `${kind}:${name}`
      if (!pick(key) || overrideOf(m!, key, repo)) continue
      const active = isActive(m!, key, repo)
      if ((action === 'off') !== active) continue
      const targets = e.targets as string[]
      const claude = kind === 'skill' ? targets.includes('claude') : targets.includes('mcp-claude')
      const codex = kind === 'skill' ? targets.some((t) => t !== 'claude') : targets.includes('mcp-codex')
      const effects: SuggestionEffect[] = []
      if (claude)
        effects.push({
          app: 'claude',
          ok: true,
          detail:
            kind === 'skill'
              ? action === 'off'
                ? tr('skillOverrides "off" nei settings del repo', 'skillOverrides "off" in the repo settings')
                : tr('collegamento in .claude/skills del repo', "link in the repo's .claude/skills")
              : action === 'off'
                ? claudeMcpOff()
                : tr('server nella voce del progetto (~/.claude.json)', 'server in the project entry (~/.claude.json)')
        })
      if (codex)
        effects.push(
          kind === 'skill' && action === 'off'
            ? { app: 'codex', ok: false, detail: stayOnLibrary() }
            : { app: 'codex', ok: true, detail: kind === 'skill' ? tr('collegamento in .agents/skills del repo', "link in the repo's .agents/skills") : codexRepo(action === 'on') }
        )
      const apps = effects.filter((x) => x.ok).flatMap((x) => (isMcpToolApp(x.app) ? [] : APPS[x.app]))
      if (kind === 'mcp') effects.push(...toolsStay(inv, targets))
      add({ ...base, key, kind, name, changes: [{ key, repo, value: action }], simulate: [{ apps, kind, name, value: action, file: '' }], effects })
    }
  }

  // Plugin installati: l'eccezione già scritta nel repo vince sulla regola.
  for (const pl of plugins) {
    const key = `plugin:${pl.id}`
    if (!pick(key)) continue
    if ([...pl.fams].some((f) => projectOverride(p, 'plugin', pl.id, APPS[f]) !== undefined)) continue
    if ((action === 'off') !== pl.enabled) continue
    const simulate: ProjectOverride[] = [{ apps: [...pl.fams].flatMap((f) => APPS[f]), kind: 'plugin', name: pl.id, value: action, file: '' }]
    if (!pl.fams.has('codex') && shadowedHere(inv, pl.id, repo, action === 'on' ? simulate : [])) continue
    add({
      ...base,
      key,
      kind: 'plugin',
      name: pl.id,
      changes: [{ key, repo, value: action }],
      simulate,
      effects: [...pl.fams].map((f) => ({ app: f, ok: true, detail: f === 'claude' ? (action === 'off' ? tr('spegni con enabledPlugins nei settings del repo', 'turn off with enabledPlugins in the repo settings') : tr('accendi con enabledPlugins nei settings del repo', 'turn on with enabledPlugins in the repo settings')) : codexRepo(action === 'on') }))
    })
  }

  // Skill fuori dall'archivio caricate da Claude: solo spegnere (accese lo sono già).
  if (action !== 'off') return
  for (const s of loaded) {
    if (s.pluginId || s.own || m?.skills[s.name] || !s.fams.has('claude')) continue
    const key = `skill:${s.name}`
    if (!pick(key) || projectOverride(p, 'skill', s.name, APPS.claude) !== undefined) continue
    const effects: SuggestionEffect[] = [{ app: 'claude', ok: true, detail: tr('skillOverrides "off" nei settings del repo', 'skillOverrides "off" in the repo settings') }]
    if (s.fams.has('codex')) effects.push({ app: 'codex', ok: false, detail: stayOnOutside() })
    add({ ...base, key, kind: 'skill', name: s.name, changes: [{ key, repo, value: 'off' }], simulate: [{ apps: APPS.claude, kind: 'skill', name: s.name, value: 'off', file: '' }], effects })
  }
}
