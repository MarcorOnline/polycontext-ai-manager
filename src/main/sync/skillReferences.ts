import type { ToolChoice } from '@shared/types'
import path from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { parse as parseYaml } from 'yaml'
import { promises as fs } from 'node:fs'
import { tr } from '@shared/i18n'
import { appBudget, claudePluginState, claudePluginStates, shadowText } from '@shared/budget'
import { isBlueprints } from '@shared/inventorySets'
import { skillMatrix } from '@shared/skillProbe'
import type { BridgeTarget, Instance, Location, McpProfileResult, PlanItemInfo, SkillProbeResult } from '@shared/types'
import { exists, listDirs, readJson, readText, sha256 } from '../core/fsutil'
import { isTracked } from '../core/gitIndex'
import { adapter } from './bridge'
import { hookChange, inspectHooks, nativeHookWarning, type HookChange, type HookStates } from './bridgeHooks'
import { bridgeTools, type ResolvedPaths } from '../paths/resolver'
import { scan } from '../scanner'
import { parseCodexToml, parseFrontmatter } from '../scanner/parsers'
import { checkRepoTarget } from './configFiles'
import { dirHash, fingerprint, inspect, removeLink, samePath } from './fsops'
import { setExcluded } from './repo'
import type { BackupSession } from './store'

export interface Reference {
  repo: string
  name: string
  target: string
  previous: string
  hooks?: HookChange
  reason?: string
  group?: PlanItemInfo['group']
  next?: { source: string; hash: string; label: string; text: string; dir: string; recommended: boolean }
}

export const valid = (name: string) => /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(name) && !/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(name)
const inside = (root: string, file: string) => {
  const rel = path.relative(root, file)
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
}
const bp = (s: Instance) => isBlueprints(s.origin)
export const key = (name: string) => name.split(':').pop()!.toLowerCase()
const folders = { codex: '.agents', claude: '.claude', opencode: '.opencode' }
const skills = (repo: string, app: BridgeTarget) => path.join(repo, folders[app], 'skills')
const targets = Object.keys(folders) as BridgeTarget[]
const exclude = (repo: string) => path.join(repo, '.git', 'info', 'exclude')
export const referenceRoot = (data: string) => path.join(data, 'skill-references')

async function safeProject(repo: string, app: BridgeTarget) {
  await checkRepoTarget(repo, skills(repo, app))
  await checkRepoTarget(repo, exclude(repo))
  if ((await inspect(path.join(repo, '.git'))).kind !== 'dir')
    throw new Error(tr('Seleziona la radice di una repo Git con .git locale.', 'Select a repository root with a local .git directory.'))
}

/**
 * La skill originale di un riferimento, letta senza seguire deviazioni. external: sta fuori dalle cartelle del suo agente;
 * restricted: ha vincoli di invocazione o metadati che gli altri agenti non rispetterebbero.
 */
export async function readSource(paths: ResolvedPaths, s: Instance, loc: Location, mcp: Instance[], repo?: string): Promise<
  { from: 'claude' | 'codex'; plugin?: string; body: string; required: string[]; problem?: undefined } | { problem: 'external' | 'restricted' }> {
  const from = loc.consumers.includes('claude') ? 'claude' : 'codex'
  const plugin = s.source?.startsWith('plugin:') ? loc.path : undefined
  const root = loc.level === 'project' && repo ? repo : plugin
    ? path.join(paths[from].home, 'plugins', s.synced ? 'synced' : 'cache')
    : from === 'codex' && inside(paths.codex.agentsSkills, s.path) ? paths.codex.agentsSkills : path.join(paths[from].home, 'skills')
  try {
    if (!inside(root, s.path) || (plugin && !inside(plugin, s.path))) throw new Error()
    await checkRepoTarget(root, path.join(s.path, 'SKILL.md'))
  } catch {
    return { problem: 'external' }
  }
  const body = await fs.readFile(path.join(s.path, 'SKILL.md'), 'utf8')
  const required = plugin ? mcp.filter(i => i.locationId === s.locationId).map(i => i.name) : []
  // Le cartelle di compatibilità sono visibili anche a client che ignorano i vincoli di invocazione.
  try {
    if (parseFrontmatter(body).restricted) throw new Error()
    const config = path.join(s.path, 'agents', 'openai.yaml')
    if (from === 'codex' && (await inspect(config)).kind !== 'missing') {
      await checkRepoTarget(s.path, config)
      const info = parseYaml(await fs.readFile(config, 'utf8'))
      if (info?.policy?.allow_implicit_invocation === false) throw new Error()
      for (const dep of info?.dependencies?.tools ?? []) {
        if (dep?.type !== 'mcp' || typeof dep.value !== 'string' || !/^[\w.-]{1,128}$/.test(dep.value)) throw new Error()
        if (!required.includes(dep.value)) required.push(dep.value)
      }
    }
  } catch {
    return { problem: 'restricted' }
  }
  return { from, plugin, body, required }
}

export async function references(paths: ResolvedPaths, data: string, repo: string, app: BridgeTarget, probes: SkillProbeResult[], managed: string[], only?: string[], remove = false, profiles: McpProfileResult[] = [], nativeRules?: string[], sourceIds?: string[], hidden: ToolChoice[] = []) {
  await safeProject(repo, app)
  const folder = skills(repo, app)
  const openCode = paths.tools?.opencode
  if (app === 'opencode' && !openCode && !remove)
    throw new Error(tr('OpenCode non rilevato. Avvialo e ripeti la scansione.', 'OpenCode not detected. Start it and scan again.'))
  const { inventory: inv } = await scan({ native: nativeRules, roots: [repo], maxDepth: 0, excludeDirs: [] }, paths)
  const locs = new Map(inv.locations.map(l => [l.id, l]))
  const cli = (family: string) => probes.find(p => p.family === family && samePath(repo, p.cwd))
  const probe = cli(app)
  const reported = probe && (!probe.error || probe.error === 'partial') ? probe.names : []
  const sources = (['claude', 'codex'] as const).filter(a => a !== app && !hidden.includes(a))
  const observed = new Map(sources.map(a => {
    const p = cli(a)
    return [a, p && !p.error ? new Set(skillMatrix(inv, a, repo, p).rows.filter(r => r.available).map(r => r.name.toLowerCase())) : undefined]
  }))
  const forTarget = (i: Instance) => locs.get(i.locationId)!.consumers.some(a => a === app || a === 'orca-' + app)
  const warnings: string[] = []
  const changes: Reference[] = []
  const tools = await bridgeTools()
  const adapters: HookChange['adapters'] = []
  const hookNotes = new Map<string, string | undefined>()
  const native = new Set<string>()
  const active = appBudget(inv, new Map(), app, repo).items.map(i => i.inst)
  const servers = active.filter(i => i.kind === 'mcp')
  const activeSources = new Set(active.map(i => i.source))
  for (const i of inv.instances) {
    if (i.kind !== 'plugin' || !forTarget(i)) continue
    const name = i.name.split('@')[0]
    native.add(name)
    if (app === 'codex' && !remove && i.enabled && await nativeHookWarning(i.path)) warnings.push(name + tr(
      ' · plugin nativo con avviso di migrazione per Claude. Verifica SessionStart in /hooks e aggiorna il plugin alla fonte.',
      ' · native plugin with a Claude migration notice. Review SessionStart in /hooks and update the upstream plugin.'))
  }
  const groups = new Map<string, Instance[]>()
  const shared = new Set<string>()
  const reserved = new Set(managed.map(key))
  /** Skill di un plugin della destinazione spento in questa repo: non si propongono da sole, ma si possono sostituire scegliendole per nome. */
  const dormant = new Set<string>()
  const owned = new Map<string, string>()
  const base = referenceRoot(data)
  for (const dir of await listDirs(folder)) {
    const link = await inspect(dir)
    if (link.kind !== 'link' || !inside(base, link.target)) continue
    const text = await readText(path.join(link.target, 'SKILL.md'))
    if (text && samePath(link.target, path.join(base, sha256(text), path.basename(dir)))) owned.set(key(path.basename(dir)), dir)
  }
  for (const inst of inv.instances) {
    if (inst.kind !== 'skill') continue
    if (!forTarget(inst)) continue
    const k = key(inst.name)
    if (owned.get(k) === inst.path) continue
    if ((app === 'opencode' || inst.mirror) && inst.referenceTo && inst.source === 'poly-reference') shared.add(inst.referenceTo)
    if (inst.source?.startsWith('plugin:') && !activeSources.has(inst.source)) {
      dormant.add(k)
      continue
    }
    reserved.add(k)
    if (app === 'opencode') reserved.add(key(path.basename(inst.path)))
  }
  if (app === 'opencode' && openCode && !remove) {
    // OpenCode riconosce anche le skill in un file Markdown alla radice.
    const dirs = [folder, path.join(openCode, 'skills'), paths.codex.agentsSkills,
      path.join(paths.claude.home, 'skills'), skills(repo, 'claude'), skills(repo, 'codex')]
    for (const dir of dirs) {
      if ((await inspect(dir)).kind === 'missing') continue
      for (const file of await fs.readdir(dir)) if (/^[^.].*\.md$/i.test(file)) reserved.add(key(file.slice(0, -3)))
    }
  }
  const states: HookStates = {}
  const toggles: ReturnType<typeof parseCodexToml>['skillToggles'] = []
  if (!remove) for (const file of [path.join(paths.codex.home, 'config.toml'), path.join(repo, '.codex', 'config.toml')]) {
    const text = await readText(file) ?? ''
    const cfg = parseCodexToml(text)
    if (cfg.parseError) throw new Error(tr('Correggi prima il config.toml di Codex.', 'Fix the Codex config.toml first.'))
    toggles.push(...cfg.skillToggles)
    Object.assign(states, (parseToml(text) as { hooks?: { state?: HookStates } }).hooks?.state)
  }
  const disabled = (k: string, dir: string) => toggles.some(t => !t.enabled && (t.name?.toLowerCase() === k ||
    (t.path && (samePath(t.path, dir) || samePath(t.path, path.join(dir, 'SKILL.md'))))))
  if (app === 'claude') {
    const settings = await readJson<{ skillOverrides?: Record<string, unknown> }>(path.join(paths.claude.home, 'settings.json'))
    for (const [name, value] of Object.entries(settings?.skillOverrides ?? {})) if (value === 'off') reserved.add(key(name))
    for (const o of inv.projects.find(p => samePath(p.path, repo))?.overrides ?? [])
      if (o.kind === 'skill' && o.apps.includes(app) && o.value === 'off') reserved.add(key(o.name))
  }
  const locals = new Set<string>()
  const effective = sources.flatMap(a => appBudget(inv, new Map(), a, repo).items)
  const enabled = new Set(effective.map(({ inst }) => inst.source))
  const claudePlugins = claudePluginStates(inv, 'claude', repo)
  const inactive = new Set(inv.instances.filter(i => i.synced && i.source?.startsWith('plugin:') &&
    locs.get(i.locationId)?.consumers.includes('claude') && !enabled.has(i.source)).map(i => {
      const by = claudePluginState(claudePlugins, i, locs.get(i.locationId))?.shadowedBy
      return i.source!.slice(7) + (by ? ' (' + shadowText(by) + ')' : '')
    }))
  if (app !== 'claude' && !remove && !only && inactive.size) warnings.push(tr(
    'Plugin sincronizzati inattivi in Claude per questa repo. Controlla Progetti · ',
    'Inactive synced plugins in Claude for this repository. Check Projects · ') + [...inactive].join(', '))
  for (const { inst, loc } of effective) {
    if (inst.kind !== 'skill' || inst.source === 'poly-reference') continue
    const k = key(inst.name)
    if (loc.level === 'project') locals.add(k)
    if (loc.readonly || inst.linked || inst.source === 'system' || (inst.native && !inst.synced && !bp(inst)) || (inst.source === 'claude.ai' && !inst.synced)) continue
    if (!valid(inst.name) || (loc.consumers.includes('codex') && disabled(k, inst.path))) continue
    const group = groups.get(k) ?? []
    group.push(inst)
    groups.set(k, group)
  }

  // Skill presenti nella cartella di un plugin attivo nella destinazione ma non esposte: chi lo distribuisce le ha lasciate fuori.
  const leftOut = new Map<string, string[]>()
  const pluginDirs = new Map(active.filter(i => i.kind === 'skill' && i.source?.startsWith('plugin:')).map(i => [path.dirname(i.path), i.source!.slice(7)]))
  const omittedBy = async (dir: string) => {
    for (const [parent, id] of pluginDirs) if (await exists(path.join(parent, path.basename(dir), 'SKILL.md'))) return id
  }
  const covered: string[] = []
  for (const k of new Set([...groups.keys(), ...owned.keys()])) {
    if (only && !only.some(n => key(n) === k)) continue
    const old = owned.get(k)
    const group = groups.get(k) ?? []
    const candidates = locals.has(k) ? group.filter(i => locs.get(i.locationId)?.level === 'project') : group
    const s = candidates[0]
    const name = old ? path.basename(old) : group[0]?.name
    if (!name || !valid(name)) continue
    if (sourceIds) {
      const match = remove ? inv.instances.find(i => i.path === old)?.referenceTo : s?.id
      if (!match || !sourceIds.includes(match) || (!remove && old)) {
        warnings.push(name + tr(' · sorgente inattiva o destinazione già occupata. Verifica il progetto.', ' · inactive source or occupied destination. Check the project.'))
        continue
      }
    }
    const target = old ?? path.join(folder, name)
    const blocked = reserved.has(k) || (dormant.has(k) && !only && !old) || reported.some(n => key(n) === k && (!old || n.includes(':'))) ||
      (app === 'codex' && disabled(k, target))
    if (blocked && !remove) covered.push(name)
    // Un collegamento alla skill condivisa, o il mirroring, copre il testo ma non gli hook.
    const hooksOnly = blocked && !only && !remove && candidates.length === 1 && shared.has(s.id)
    if (!old && !hooksOnly && (blocked || remove)) continue
    if (await isTracked(target) || (!old && !hooksOnly && (await inspect(target)).kind !== 'missing')) {
      warnings.push(name + tr(' · destinazione occupata o versionata', ' · occupied or tracked target'))
      continue
    }
    const change: Reference = { repo, name, target, previous: await fingerprint(target) }
    if (remove || (blocked && !hooksOnly) || !group.length) {
      if (old) changes.push(change)
      continue
    }
    if (candidates.length !== 1) {
      warnings.push(name + tr(' · sorgente ambigua o skill locale prioritaria', ' · ambiguous source or local skill takes precedence'))
      continue
    }
    const loc = locs.get(s.locationId)!
    const from = loc.consumers.includes('claude') ? 'claude' : 'codex'
    const plugin = s.source?.startsWith('plugin:') ? loc.path : undefined
    const qualified = (plugin ? s.source!.slice(7).split('@')[0] + ':' : s.synced ? 'anthropic-skills:' : '') + s.name
    const seen = observed.get(from)
    const label = from === 'claude' ? 'Claude' : 'Codex'
    if (seen && !seen.has(qualified.toLowerCase()) && !(s.source === 'claude.ai' && seen.has(k + ':' + k))) {
      warnings.push(name + tr(' · assente nella sonda ', ' · absent from probe ') + label)
      continue
    }
    const read = await readSource(paths, s, loc, effective.map(({ inst }) => inst).filter(i => i.kind === 'mcp'), repo)
    if (read.problem) {
      warnings.push(name + (read.problem === 'external' ? tr(' · sorgente esterna o reindirizzata', ' · external or redirected source')
        : tr(' · vincoli di invocazione o metadati non trasferibili', ' · incompatible invocation policy or metadata')))
      if (old && read.problem === 'restricted') changes.push(change)
      continue
    }
    const { body, required } = read
    if (plugin && !hookNotes.has(plugin)) {
      const id = s.source!.slice(7).split('@')[0]
      const note = native.has(id) ? tr('hook del plugin nativo', 'native plugin hooks')
        : await inspectHooks(repo, plugin, tools, adapters, from, s.source!.slice(7), states)
      hookNotes.set(plugin, note)
      if (note && hooksOnly) warnings.push(id + ' · ' + note)
    }
    if (hooksOnly) {
      if (old) changes.push(change)
      continue
    }
    // Senza una scelta esplicita si propone solo ciò che non ha una strada migliore. I riferimenti già creati si rinnovano sempre.
    if (!only && !old && !bp(s)) {
      const by = plugin && await omittedBy(s.path)
      if (by) {
        leftOut.set(by, [...leftOut.get(by) ?? [], name])
        continue
      }
      if (plugin && !s.synced && app !== 'opencode' && await exists(path.join(plugin, `.${app}-plugin`, 'plugin.json'))) change.group = 'plugin'
      else if (!plugin && !s.synced && loc.level === 'user') change.group = 'library'
    }
    const { text, reason, review } = adapter(app, from, s, plugin, body, tools, servers, profiles,
      plugin ? hookNotes.get(plugin) : undefined, required)
    change.reason = reason
    const dir = path.join(base, sha256(text), name)
    if (old && (await inspect(old)).kind === 'link' && samePath(await fs.realpath(old), dir)) continue
    change.next = {
      source: s.path, hash: await dirHash(s.path), label: label + ' · ' + (bp(s) ? s.origin! : s.source?.replace(/^plugin:/, '') ?? loc.label), text, dir,
      recommended: !review && !change.group && (!!only || !!old || bp(s) || !!s.organization)
    }
    changes.push(change)
  }
  if (sourceIds && only) for (const name of only) {
    if (!groups.has(key(name)) && !owned.has(key(name)))
      warnings.push(name + tr(' · sorgente non attiva in questo progetto', ' · source inactive in this project'))
  }
  if (!only && !sourceIds) {
    const hooks = await hookChange(data, repo, tools, adapters, warnings, remove, app)
    if (hooks) changes.push({ repo, name: [...new Set(hooks.adapters.map(v => v.event))].join(' + '), target: hooks.target, previous: hooks.previous ?? '', hooks })
  }
  const agent = { claude: 'Claude', codex: 'Codex', opencode: 'OpenCode' }[app]
  for (const [id, names] of leftOut) warnings.push(tr(
    `${id} · già attivo in ${agent}, contiene queste skill ma non le attiva, quindi non le propongo · ${names.join(', ')}. Se te ne serve una, chiedi a Poly di collegarla per nome.`,
    `${id} · already active in ${agent}, it contains these skills but leaves them off, so they are not suggested · ${names.join(', ')}. If you need one, ask Poly to link it by name.`))
  if (covered.length) warnings.push(tr('Già presenti, riservate o disattivate · ', 'Already present, reserved or disabled · ') + covered.join(', '))
  warnings.splice(0, warnings.length, ...new Set(warnings))
  if (changes.some(c => c.next)) warnings.push(folders[app] + '/skills · ' + tr(
    'Collegamenti locali esclusi da Git, visibili anche agli altri agenti che leggono questa cartella. Serve accesso alla sorgente. MCP e permessi restano separati.',
    'Local links excluded from Git, visible to other agents reading this folder. Source access is required. MCP and permissions stay separate.'))
  if (!changes.length) warnings.unshift(tr('Nessun collegamento da modificare.', 'No links to change.'))
  return { changes, warnings }
}

function targetApp(repo: string, target: string) {
  const app = targets.find(a => samePath(path.dirname(target), skills(repo, a)))
  if (!app || !valid(path.basename(target))) throw new Error(tr('Percorso di destinazione non valido.', 'Invalid target path.'))
  return app
}

export async function applyReference(data: string, ref: Reference, backup: BackupSession) {
  const { repo, target, previous, next } = ref
  await safeProject(repo, targetApp(repo, target))
  if (await isTracked(target) || await fingerprint(target) !== previous) throw new Error(tr('Destinazione cambiata.', 'Target changed.'))
  if (next) {
    await fs.mkdir(data, { recursive: true })
    await checkRepoTarget(data, path.join(next.dir, 'SKILL.md'))
    if (await dirHash(next.source) !== next.hash) throw new Error(tr('Sorgente cambiata.', 'Source changed.'))
    await fs.mkdir(next.dir, { recursive: true })
    const file = path.join(next.dir, 'SKILL.md')
    if (await readText(file) !== next.text) await fs.writeFile(file, next.text, { flag: 'wx' })
  }
  const before = await inspect(target)
  if (await fingerprint(target) !== previous) throw new Error(tr('Destinazione cambiata.', 'Target changed.'))
  await replaceReference(data, target, before.kind === 'link' ? before.target : undefined, next?.dir, backup)
}

/** Anche Annulla controlla l'identità di entrambi i riferimenti e non sposta mai file utente. */
export async function replaceReference(data: string, target: string, expected: string | undefined, next: string | undefined, backup: BackupSession) {
  const name = path.basename(target)
  const repo = path.dirname(path.dirname(path.dirname(target)))
  const refuse = () => new Error(tr('Il collegamento è cambiato. Ripeti la verifica.', 'The link changed. Check again.'))
  const app = targetApp(repo, target)
  if (await isTracked(target)) throw refuse()
  await safeProject(repo, app)
  const base = referenceRoot(data)
  for (const dir of [expected, next]) if (dir) {
    const file = path.join(dir, 'SKILL.md')
    if (!inside(base, dir)) throw refuse()
    await checkRepoTarget(data, file)
    const text = await readText(file)
    if (!text || !samePath(dir, path.join(base, sha256(text), name))) throw refuse()
  }
  const before = await inspect(target)
  if (expected ? before.kind !== 'link' || !samePath(before.target, expected) : before.kind !== 'missing') throw refuse()
  const rule = { file: exclude(repo), line: '/' + folders[app] + '/skills/' + name }
  const link = (dir: string) => fs.symlink(dir, target, process.platform === 'win32' ? 'junction' : 'dir')
  await backup.keepReference(target, expected, next)
  if (next) {
    await fs.mkdir(skills(repo, app), { recursive: true })
    await setExcluded(rule, true)
  }
  if (expected) await removeLink(target)
  try {
    if (next) await link(next)
    else await setExcluded(rule, false)
  } catch (error) {
    if (expected && (await inspect(target)).kind === 'missing') await link(expected)
    if (!expected) await setExcluded(rule, false)
    throw error
  }
}
