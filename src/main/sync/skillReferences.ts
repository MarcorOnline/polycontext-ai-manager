import path from 'node:path'
import { promises as fs } from 'node:fs'
import { tr } from '@shared/i18n'
import { appBudget } from '@shared/budget'
import { isBlueprints } from '@shared/inventorySets'
import { skillMatrix } from '@shared/skillProbe'
import type { Instance, McpProfileResult, SkillProbeResult } from '@shared/types'
import { listDirs, normalize, readText, sha256 } from '../core/fsutil'
import { isTracked } from '../core/gitIndex'
import { adapter } from './bridge'
import { hookChange, inspectHooks, nativeHookWarning, type HookChange } from './bridgeHooks'
import { bridgeTools, type ResolvedPaths } from '../paths/resolver'
import { scan } from '../scanner'
import { parseCodexToml } from '../scanner/parsers'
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
  next?: { source: string; hash: string; label: string; text: string; dir: string; recommended: boolean }
}

const valid = (name: string) => /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(name) && !/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(name)
const inside = (root: string, file: string) => {
  const rel = path.relative(root, file)
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
}
const bp = (s: Instance) => isBlueprints(s.origin)
const key = (name: string) => name.split(':').pop()!.toLowerCase()
const skills = (repo: string) => path.join(repo, '.agents', 'skills')
const exclude = (repo: string) => path.join(repo, '.git', 'info', 'exclude')
export const referenceRoot = (data: string) => path.join(data, 'skill-references')

async function safeProject(repo: string) {
  await checkRepoTarget(repo, skills(repo))
  await checkRepoTarget(repo, exclude(repo))
  if ((await inspect(path.join(repo, '.git'))).kind !== 'dir')
    throw new Error(tr('Seleziona la radice di una repo Git con .git locale.', 'Select a repository root with a local .git directory.'))
}

export async function references(paths: ResolvedPaths, data: string, repo: string, probes: SkillProbeResult[], managed: string[], only?: string[], remove = false, profiles: McpProfileResult[] = []) {
  await safeProject(repo)
  const { inventory: inv } = await scan({ roots: [repo], maxDepth: 0, excludeDirs: [] }, paths)
  const locs = new Map(inv.locations.map(l => [l.id, l]))
  const cli = (family: string) => probes.find(p => p.family === family && samePath(repo, p.cwd))
  const claude = cli('claude')
  const observed = new Set(skillMatrix(inv, 'claude', repo, claude).rows.filter(r => r.available).map(r => r.name.toLowerCase()))
  const codex = cli('codex')
  const reported = codex && (!codex.error || codex.error === 'partial') ? codex.names : []
  const warnings: string[] = []
  const changes: Reference[] = []
  const tools = await bridgeTools()
  const validators: HookChange['validators'] = []
  const hookNotes = new Map<string, string | undefined>()
  const native = new Set<string>()
  const active = appBudget(inv, new Map(), 'codex', repo).items.map(i => i.inst)
  const servers = active.filter(i => i.kind === 'mcp')
  for (const i of inv.instances) {
    if (i.kind !== 'plugin' || !locs.get(i.locationId)?.consumers.some(a => a === 'codex' || a === 'orca-codex')) continue
    const name = i.name.split('@')[0]
    native.add(name)
    if (!remove && i.enabled && await nativeHookWarning(i.path)) warnings.push(name + tr(
      ' · plugin nativo con avviso di migrazione per Claude. Verifica SessionStart in /hooks e aggiorna il plugin alla fonte.',
      ' · native plugin with a Claude migration notice. Review SessionStart in /hooks and update the upstream plugin.'))
  }
  const groups = new Map<string, Instance[]>()
  const reserved = new Set(managed.map(key))
  const owned = new Map<string, string>()
  const base = referenceRoot(data)
  for (const dir of await listDirs(skills(repo))) {
    const link = await inspect(dir)
    if (link.kind !== 'link' || !inside(base, link.target)) continue
    const text = await readText(path.join(link.target, 'SKILL.md'))
    if (text && samePath(link.target, path.join(base, sha256(text), path.basename(dir)))) owned.set(key(path.basename(dir)), dir)
  }
  for (const inst of inv.instances) {
    if (inst.kind !== 'skill') continue
    const loc = locs.get(inst.locationId)!
    if (!loc.consumers.some(a => a === 'codex' || a === 'orca-codex')) continue
    const k = key(inst.name)
    if (owned.get(k) !== inst.path) reserved.add(k)
  }
  const toggles = []
  for (const file of [path.join(paths.codex.home, 'config.toml'), path.join(repo, '.codex', 'config.toml')]) {
    const cfg = parseCodexToml(await readText(file) ?? '')
    if (cfg.parseError) throw new Error(tr('Correggi prima il config.toml di Codex.', 'Fix the Codex config.toml first.'))
    toggles.push(...cfg.skillToggles)
  }
  const locals = new Set<string>()
  const effective = appBudget(inv, new Map(), 'claude', repo).items
  const enabled = new Set(effective.map(({ inst }) => inst.source))
  const inactive = new Set(inv.instances.filter(i => i.synced && i.source?.startsWith('plugin:') &&
    locs.get(i.locationId)?.consumers.includes('claude') && !enabled.has(i.source)).map(i => i.source!.slice(7)))
  if (!remove && !only && inactive.size) warnings.push(tr(
    'Plugin sincronizzati inattivi in Claude per questa repo. Controlla Progetti · ',
    'Inactive synced plugins in Claude for this repository. Check Projects · ') + [...inactive].join(', '))
  for (const { inst, loc } of effective) {
    if (inst.kind !== 'skill') continue
    const k = key(inst.name)
    if (loc.level === 'project') locals.add(k)
    if (loc.readonly || inst.linked) continue
    if (!inst.synced && !bp(inst)) continue
    if (!valid(inst.name)) continue
    const group = groups.get(k) ?? []
    group.push(inst)
    groups.set(k, group)
  }

  const covered: string[] = []
  for (const k of new Set([...groups.keys(), ...owned.keys()])) {
    if (only && !only.some(n => key(n) === k)) continue
    const old = owned.get(k)
    const group = groups.get(k) ?? []
    const sources = locals.has(k) ? group.filter(bp) : group
    const s = sources[0]
    const name = old ? path.basename(old) : group[0]?.name
    if (!name || !valid(name)) continue
    const target = old ?? path.join(skills(repo), name)
    const blocked = reserved.has(k) || reported.some(n => key(n) === k && (!old || n.includes(':'))) || toggles.some(t =>
      !t.enabled && (t.name?.toLowerCase() === k || (t.path && (samePath(t.path, target) || samePath(t.path, path.join(target, 'SKILL.md'))))))
    if (blocked && !remove) covered.push(name)
    if (await isTracked(target) || (!old && (await inspect(target)).kind !== 'missing')) {
      warnings.push(name + tr(' · destinazione occupata o versionata', ' · occupied or tracked target'))
      continue
    }
    const change: Reference = { repo, name, target, previous: await fingerprint(target) }
    if (remove || blocked || !group.length) {
      if (old) changes.push(change)
      continue
    }
    if (sources.length !== 1) {
      warnings.push(name + tr(' · sorgente ambigua o skill locale prioritaria', ' · ambiguous source or local skill takes precedence'))
      continue
    }
    const plugin = s.source?.startsWith('plugin:') ? locs.get(s.locationId)!.path : undefined
    const qualified = (plugin ? s.source!.slice(7).split('@')[0] + ':' : s.synced ? 'anthropic-skills:' : '') + s.name
    if (claude && !claude.error && !observed.has(qualified.toLowerCase()) &&
      !(s.source === 'claude.ai' && observed.has(k + ':' + k))) {
      warnings.push(name + tr(' · assente nella sonda Claude, ripeti la verifica', ' · absent from Claude probe, check again'))
      continue
    }
    const sourceRoot = bp(s) ? path.join(repo, '.claude', 'skills') : path.join(paths.claude.home, plugin ? 'plugins' : 'skills', 'synced')
    if (!inside(sourceRoot, s.path)) continue
    await checkRepoTarget(sourceRoot, path.join(s.path, 'SKILL.md'))
    if (plugin && !hookNotes.has(plugin)) {
      const name = s.source!.slice(7).split('@')[0]
      hookNotes.set(plugin, native.has(name) ? tr('hook del plugin nativo', 'native plugin hooks') : await inspectHooks(repo, plugin, tools, validators))
    }
    const { text, reason, review } = adapter(s, plugin, await fs.readFile(path.join(s.path, 'SKILL.md'), 'utf8'), tools, servers, profiles,
      plugin ? hookNotes.get(plugin) : undefined,
      plugin ? effective.filter(({ inst }) => inst.kind === 'mcp' && inst.source === s.source).map(({ inst }) => inst.name) : [])
    change.reason = reason
    const dir = path.join(base, sha256(text), name)
    if (old && (await inspect(old)).kind === 'link' && samePath(await fs.realpath(old), dir)) continue
    change.next = {
      source: s.path, hash: await dirHash(s.path), label: bp(s) ? s.origin! : s.source!.replace(/^plugin:/, ''), text, dir,
      recommended: !review && (!!only || !!old || bp(s) || !!s.organization)
    }
    changes.push(change)
  }
  if (!only) {
    const hooks = await hookChange(data, repo, tools, validators, warnings, remove)
    if (hooks) changes.push({ repo, name: 'PostToolUse', target: hooks.target, previous: hooks.previous ?? '', hooks })
  }
  if (covered.length) warnings.push(tr('Già presenti, riservate o disattivate in Codex o Poly · ', 'Already present, reserved or disabled in Codex or Poly · ') + covered.join(', '))
  warnings.splice(0, warnings.length, ...new Set(warnings))
  if (changes.some(c => c.next)) warnings.push(tr(
    'Riferimenti locali in .agents/skills, esclusi da Git. Anche altri agenti che leggono questa cartella possono usarli. Codex dovrà poter leggere la sorgente. MCP e permessi restano separati. Gli hook richiedono una scelta distinta.',
    'Local references in .agents/skills, excluded from Git. Other agents reading this folder can use them too. Codex must be able to read the source. MCP and permissions stay separate. Hooks require a separate choice.'))
  if (!changes.length) warnings.unshift(tr('Nessun collegamento da modificare.', 'No links to change.'))
  return { changes, warnings }
}

export async function applyReference(data: string, ref: Reference, backup: BackupSession) {
  const { repo, target, previous, next } = ref
  await safeProject(repo)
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
  if (!valid(name) || !samePath(target, path.join(skills(repo), name)) || await isTracked(target)) throw refuse()
  await safeProject(repo)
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
  const rule = { file: exclude(repo), line: '/.agents/skills/' + name }
  const link = (dir: string) => fs.symlink(dir, target, process.platform === 'win32' ? 'junction' : 'dir')
  await backup.keepReference(target, expected, next)
  if (next) {
    await fs.mkdir(skills(repo), { recursive: true })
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
