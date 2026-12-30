// Quello che i moduli della sincronizzazione hanno in comune: il contesto di un'operazione (archivio, percorsi, manifest, opzioni),
// le destinazioni con i loro percorsi e la regola che decide se una destinazione si può toccare (hasTarget).
import type { Diagnostics } from '../core/diagnostics'
import path from 'node:path'
import type { InstructionsTargetId, McpTargetId, McpProfileResult, Settings, SkillProbeResult, SkillTargetId, SyncItemKind, SyncTargetId } from '@shared/types'
import { tr } from '@shared/i18n'
import type { ResolvedPaths } from '../paths/resolver'
import { openCodeFileOf, shadowedOpenCodeFile } from './openCodeFile'
import type { ScopeCtx } from './scope'
import { emptyManifest, loadManifest, type Manifest } from './store'

export const SKILL_TARGETS: SkillTargetId[] = ['claude', 'agents', 'codex']
export const INSTR_TARGETS: InstructionsTargetId[] = ['codex-agents', 'claude-md']
export const MCP_TARGETS: McpTargetId[] = ['mcp-claude', 'mcp-codex', 'mcp-opencode']
export const INSTR_FILE = 'instructions/AGENTS.md'

/** Cartelle di progetto che non sono progetti veri: copie di backup (es. backup-skill-copie-20261204). */
export const NOT_A_PROJECT = /backup/i

export interface SyncEngineOptions {
  getProbes?: () => SkillProbeResult[]
  getProfiles?: () => McpProfileResult[]
  diagnostics?: Diagnostics
  userData: string
  getSettings: () => Settings
  getPaths: () => Promise<ResolvedPaths>
  /** Progetti dell'ultima scansione: le loro skill locali sono candidate a uscire se stanno in più progetti. */
  getProjects?: () => string[] | Promise<string[]>
  /**
   * Esegue il Claude Code installato (`claude <args>` nella cartella cwd). Serve solo ad applicare un piano di
   * disinstallazione, quindi solo su clic dell'utente. Nei test è un comando finto.
   */
  runClaude?: (args: string[], cwd: string) => Promise<{ ok: boolean; out: string }>
}

/** Le opzioni che servono a leggere lo stato e a preparare un piano. */
export type CtxOptions = Pick<SyncEngineOptions, 'userData' | 'getSettings' | 'getPaths' | 'getProjects'>

export interface Ctx {
  opts: CtxOptions
  root: string
  paths: ResolvedPaths
  manifest: Manifest
}

export function parseKey(key: string): { kind: SyncItemKind; name: string } {
  const i = key.indexOf(':')
  const kind = key.slice(0, i)
  const name = key.slice(i + 1)
  if ((kind !== 'skill' && kind !== 'instructions' && kind !== 'mcp') || !name || /[\\/]|^\.\.?$/.test(name)) throw new Error(tr(`chiave non valida: ${key}`, `invalid key: ${key}`))
  return { kind, name }
}

export function targetPath(paths: ResolvedPaths, t: SyncTargetId, name: string): string {
  switch (t) {
    case 'claude':
      return path.join(paths.claude.home, 'skills', name)
    case 'agents':
      return path.join(paths.codex.agentsSkills, name)
    case 'codex':
      return path.join(paths.codex.home, 'skills', name)
    case 'codex-agents':
      return path.join(paths.codex.home, 'AGENTS.md')
    case 'claude-md':
      return path.join(paths.claude.home, 'CLAUDE.md')
    case 'mcp-claude':
      return paths.claude.stateJson
    case 'mcp-codex':
      return path.join(paths.codex.home, 'config.toml')
    case 'mcp-opencode':
      // Senza la cartella di OpenCode la destinazione non esiste: hasTarget la esclude prima di arrivare qui.
      if (!paths.tools?.opencode) throw new Error(tr('OpenCode non è installato', 'OpenCode is not installed'))
      return openCodeFileOf(paths.tools.opencode, name)
  }
}

export const openCodeOnlyText = (): string =>
  tr('usa {file:…}, ${…} o una forma che solo OpenCode capisce', 'uses {file:…}, ${…} or a shape only OpenCode understands')

/** Le due cartelle Codex si escludono per evitare copie della stessa skill in entrambe. */
export function codexAlternative(targets: SyncTargetId[]): SkillTargetId | undefined {
  if (targets.includes('agents')) return 'codex'
  if (targets.includes('codex')) return 'agents'
  return undefined
}

export function tilde(p: string, home: string): string {
  const rel = path.relative(home, p)
  if (rel === '') return '~'
  return !rel.startsWith('..') && !path.isAbsolute(rel) ? `~/${rel.split(path.sep).join('/')}` : p
}

/** OpenCode è una destinazione solo se è installato e non è nascosto: altrimenti non si scrive e non si toglie nulla. */
export function hasTarget(c: Pick<Ctx, 'opts' | 'paths'>, t: SyncTargetId): boolean {
  return t !== 'mcp-opencode' || (!!c.paths.tools?.opencode && !c.opts.getSettings().hiddenTools?.includes('opencode'))
}

export function noOpenCode(name: string): string {
  return tr(`${name}: OpenCode è nascosto o non installato, la sua configurazione non viene toccata`, `${name}: OpenCode is hidden or not installed, its configuration is left alone`)
}

/** Le destinazioni da nominare: quelle disponibili. */
export function whereList(c: Ctx, targets: SyncTargetId[], name: string): string {
  return targets.filter((t) => hasTarget(c, t)).map((t) => tilde(targetPath(c.paths, t, name), c.paths.home)).join(', ')
}

/** Togliendo da OpenCode la voce che vale, quella omonima nell'altro file tornerebbe a valere. */
export function shadowWarning(c: Ctx, t: McpTargetId, name: string): string[] {
  const other = t === 'mcp-opencode' ? shadowedOpenCodeFile(c.paths.tools!.opencode!, name) : undefined
  if (!other) return []
  const short = tilde(other, c.paths.home)
  return [tr(`${name}: c'è una voce con lo stesso nome anche in ${short}. Tolta questa, OpenCode userà quella`, `${name}: there is an entry with the same name in ${short} too. Once this one is gone, OpenCode will use that one`)]
}

export async function ctx(opts: CtxOptions): Promise<Ctx> {
  const paths = await opts.getPaths()
  const root = opts.getSettings().ssotPath
  return { opts, root, paths, manifest: (await loadManifest(root)) ?? emptyManifest() }
}

export function scopeCtx(c: Ctx, manifest = c.manifest): ScopeCtx {
  return { root: c.root, manifest, paths: c.paths, short: (p) => tilde(p, c.paths.home), openCode: hasTarget(c, 'mcp-opencode'), orca: !c.opts.getSettings().hiddenTools?.includes('orca') }
}

export function importRef(home: string, ssotFile: string): string {
  const t = tilde(ssotFile, home)
  return `@${t.startsWith('~/') ? t : ssotFile.split(path.sep).join('/')}`
}
