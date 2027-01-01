import path from 'node:path'
import { tr } from '@shared/i18n'
import type { RepoScopeApp, RepoScopeItem } from '@shared/types'
import { hasAgentGuide } from './agentGuide'
import { exists } from '../core/fsutil'
import { readJsonPath } from './mcp'
import { excludeRef, type GitLayout } from './repo'
import type { PlannedEdit, ScopeCtx } from './scope'
import { readSkillToggle } from './userDefaults'

/**
 * Eccezioni nei settings di Claude del progetto: enabledPlugins e skillOverrides.
 * I due file si uniscono chiave per chiave e sulla stessa chiave vince settings.local.json
 * (verificato il 10/12/2026 con claude -p, Claude Code 2.1.341). Valgono anche per Orca·Claude.
 * Si scrive dove la chiave è già dichiarata; se manca, o per una scelta personale, nel file personale, escluso da git se è nuovo.
 */

export const claudeFiles = (dir: string) => ({ local: path.join(dir, '.claude', 'settings.local.json'), shared: path.join(dir, '.claude', 'settings.json') })

export async function claudeSettingValues<T>(dir: string, keyPath: string[], pick: (v: unknown) => T | undefined): Promise<{ local?: T; shared?: T }> {
  const f = claudeFiles(dir)
  const [local, shared] = await Promise.all([readJsonPath(f.local, keyPath).catch(() => undefined), readJsonPath(f.shared, keyPath).catch(() => undefined)])
  return { local: pick(local), shared: pick(shared) }
}

/** Il server è in deniedMcpServers dei settings del repo: Claude non lo carica, qualunque sia il profilo che usa. */
export const deniesMcp = (name: string) => (x: unknown): boolean => typeof x === 'object' && x !== null && (x as { serverName?: unknown }).serverName === name

export async function deniedMcp(dir: string, name: string): Promise<{ local: boolean; shared: boolean }> {
  const v = await claudeSettingValues(dir, ['deniedMcpServers'], (l) => (Array.isArray(l) ? l.some(deniesMcp(name)) : undefined))
  return { local: !!v.local, shared: !!v.shared }
}

export const pickBool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined)
export const pickString = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)

const team = (): string => tr(' (file condiviso nel repo: vale per tutto il team)', ' (file shared in the repo: applies to the whole team)')

export interface ClaudeSettingOpts<T> {
  itemKey: string
  keyPath: string[]
  pick: (v: unknown) => T | undefined
  /** undefined: toglie la chiave e torna a valere il default. */
  want: T | undefined
  /** Con want undefined: toglie solo i valori che soddisfano il filtro (es. solo "off"). */
  removeOnly?: (cur: T) => boolean
  auto?: boolean
  /** Con want: scrive nel file personale anche se la chiave sta in quello condiviso (il personale vince). */
  personal?: boolean
  /** Testo dell'operazione; file è già abbreviato. */
  text: (want: T | undefined, file: string) => string
}

/** Scritture in un repo (una cartella: repo principale o worktree) per portare la chiave al valore voluto. */
export async function claudeSettingEdits<T>(c: ScopeCtx, layout: GitLayout, dir: string, o: ClaudeSettingOpts<T>): Promise<PlannedEdit[]> {
  const f = claudeFiles(dir)
  const v = await claudeSettingValues(dir, o.keyPath, o.pick)
  const teamNote = (file: string) => (file === f.shared ? team() : '')
  const out: PlannedEdit[] = []
  if (o.want === undefined) {
    for (const [file, cur] of [
      [f.local, v.local],
      [f.shared, v.shared]
    ] as const)
      if ((!o.personal || file === f.local) && cur !== undefined && (!o.removeOnly || o.removeOnly(cur)))
        out.push({ op: 'repo', itemKey: o.itemKey, auto: !!o.auto, edit: { kind: 'json', file, keyPath: o.keyPath, value: undefined }, detail: `${o.text(undefined, c.short(file))}${teamNote(file)}` })
  } else if ((v.local ?? v.shared) !== o.want) {
    const file = o.personal || v.local !== undefined ? f.local : v.shared !== undefined ? f.shared : f.local
    const ex = (await exists(file)) ? undefined : excludeRef(layout, dir, file)
    const over = o.personal && v.shared !== undefined && v.shared !== o.want ? tr(`: vince su settings.json, che resta com'è`, `: overrides settings.json, which stays as it is`) : ''
    out.push({
      op: 'repo',
      itemKey: o.itemKey,
      auto: !!o.auto,
      edit: { kind: 'json', file, keyPath: o.keyPath, value: o.want, exclude: ex },
      detail: `${o.text(o.want, c.short(file))}${teamNote(file)}${over}${ex ? tr(', file nuovo escluso da git', ', new file excluded from git') : ''}`
    })
  }
  return out
}

/** Testi per skillOverrides di una skill. */
export const skillText = (name: string) => (want: string | undefined, file: string) =>
  want === undefined
    ? tr(`Togli l'eccezione per la skill ${name} da ${file}: per Claude torna il default`, `Remove the exception for the ${name} skill from ${file}: Claude goes back to the default`)
    : want === 'off'
      ? tr(`Spegni la skill ${name} per Claude in ${file} (skillOverrides)`, `Turn off the ${name} skill for Claude in ${file} (skillOverrides)`)
      : tr(`Accendi la skill ${name} per Claude in ${file} (skillOverrides)`, `Turn on the ${name} skill for Claude in ${file} (skillOverrides)`)

/**
 * Skill fuori dall'archivio con un'eccezione on/off nei settings del repo, o spente per l'utente (skillOverrides "off" in ~/.claude/settings.json):
 * compaiono fra gli interruttori per riportarle al default o per riaccenderle qui con un clic.
 * name-only resta fuori: è una scelta fatta a mano che la UI non sa rappresentare.
 */
export async function outsideSkillItems(c: ScopeCtx, layout: GitLayout): Promise<RepoScopeItem[]> {
  const read = async (file: string) => {
    const m = await readJsonPath(file, ['skillOverrides']).catch(() => undefined)
    return m && typeof m === 'object' && !Array.isArray(m) ? (m as Record<string, unknown>) : {}
  }
  const user = await read(path.join(c.paths.claude.home, 'settings.json'))
  const perDir = await Promise.all(
    layout.dirs.map(async (d) => {
      const f = claudeFiles(d)
      const [local, shared] = await Promise.all([read(f.local), read(f.shared)])
      return { local, shared }
    })
  )
  const main = perDir[0]
  const userOff = Object.keys(user).filter((n) => user[n] === 'off')
  const names = new Set([...Object.keys(main.local), ...Object.keys(main.shared), ...userOff].filter((n) => !(n in c.manifest.skills)))
  const guide = !('polycontext' in c.manifest.skills) && await hasAgentGuide(c.paths)
  if (guide) names.add('polycontext')
  const codexCfg = path.join(c.paths.codex.home, 'config.toml')
  const items: RepoScopeItem[] = []
  for (const name of [...names].sort()) {
    const value = main.local[name] ?? main.shared[name]
    const dflt = user[name] === 'off' ? 'off' : 'on'
    if (value !== undefined && value !== 'on' && value !== 'off') continue
    const isGuide = guide && name === 'polycontext'
    if (value === undefined && dflt !== 'off' && !isGuide) continue
    const where = main.local[name] !== undefined ? 'settings.local.json' : 'settings.json'
    const differs = perDir.slice(1).some((d) => (d.local[name] ?? d.shared[name]) !== value)
    const apps: RepoScopeApp[] = [
      isGuide && value === undefined && dflt === 'on'
        ? { app: 'claude', state: 'ok', detail: tr('Guida di PolyContext', 'PolyContext guide') }
        : value === undefined
        ? { app: 'claude', state: 'ok', detail: tr("spenta per l'utente (skillOverrides in ~/.claude/settings.json)", 'off for the user (skillOverrides in ~/.claude/settings.json)') }
        : { app: 'claude', state: differs ? 'align' : 'ok', detail: differs ? tr('un worktree ha un valore diverso', 'a worktree has a different value') : value === 'on' ? tr(`accesa in ${where}`, `on in ${where}`) : tr(`spenta in ${where}`, `off in ${where}`) }
    ]
    if ((await readSkillToggle(codexCfg, name).catch(() => undefined)) === false)
      apps.push({ app: 'codex', state: 'unsupported', detail: tr("per Codex è spenta per l'utente ([[skills.config]]): un repo non può riaccenderla", 'for Codex it is off for the user ([[skills.config]]): a repo cannot turn it back on') })
    items.push({ key: `skill:${name}`, kind: 'skill', name, default: dflt, override: value as 'on' | 'off' | undefined, active: value ? value === 'on' : dflt === 'on', apps, outside: true })
  }
  return items
}
