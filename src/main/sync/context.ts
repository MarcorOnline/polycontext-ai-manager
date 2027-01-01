// Quello che i moduli della sincronizzazione hanno in comune: il contesto di un'operazione (archivio, percorsi, manifest, opzioni),
// le destinazioni con i loro percorsi e la regola che decide se una destinazione si può toccare (hasTarget).
import type { Diagnostics } from '../core/diagnostics'
import path from 'node:path'
import type { InstructionsTargetId, McpTargetId, McpToolTargetId, McpProfileResult, Settings, SkillProbeResult, SkillTargetId, SyncItemKind, SyncTargetId } from '@shared/types'
import { isToolTarget, targetApp, TARGET_APP_NAMES, TOOL_TARGETS } from '@shared/types'
import type { CloudKey } from '@shared/cloud'
import { tr } from '@shared/i18n'
import type { ResolvedPaths } from '../paths/resolver'
import { openCodeFileOf, shadowedOpenCodeFile } from './openCodeFile'
import type { ScopeCtx } from './scope'
import { emptyManifest, loadManifest, type Manifest } from './store'

export const SKILL_TARGETS: SkillTargetId[] = ['claude', 'agents', 'codex']
export const INSTR_TARGETS: InstructionsTargetId[] = ['codex-agents', 'claude-md']
export const TOOL_TARGET_IDS = Object.keys(TOOL_TARGETS) as McpToolTargetId[]
export const MCP_TARGETS: McpTargetId[] = ['mcp-claude', 'mcp-codex', ...TOOL_TARGET_IDS]
export const isMcpTarget = (t: SyncTargetId): t is McpTargetId => (MCP_TARGETS as SyncTargetId[]).includes(t)
export const INSTR_FILE = 'instructions/AGENTS.md'

export { NOT_A_PROJECT } from '@shared/installers'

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
   * disinstallazione o di installazione di un plugin, quindi solo su clic dell'utente. Nei test è un comando finto.
   */
  runClaude?: RunClient
  /** Lo stesso con il Codex installato, solo per installare un plugin. */
  runCodex?: RunClient
  /**
   * Elementi di GitHub che stanno fuori dall'archivio (ignored:…, setting:…): li legge e li scrive il servizio.
   * value undefined toglie l'elemento. Le chiamate arrivano dalla coda del motore: non devono aspettare altri suoi metodi.
   */
  cloudLocal?: { read(key: CloudKey): Promise<unknown>; write(key: CloudKey, value: unknown): Promise<void> }
}

/** install: scarica da un marketplace, quindi ha più tempo e git non può chiedere credenziali. */
export type RunClient = (args: string[], cwd: string, opts?: { install?: boolean }) => Promise<{ ok: boolean; out: string }>

/** Le opzioni che servono a leggere lo stato e a preparare un piano. */
export type CtxOptions = Pick<SyncEngineOptions, 'userData' | 'getSettings' | 'getPaths' | 'getProjects' | 'cloudLocal'>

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
    case 'mcp-cursor':
    case 'mcp-copilot': {
      const dir = paths.tools?.[TOOL_TARGETS[t]]
      if (!dir) throw new Error(tr(`${TARGET_APP_NAMES[TOOL_TARGETS[t]]} non è installato`, `${TARGET_APP_NAMES[TOOL_TARGETS[t]]} is not installed`))
      return path.join(dir, t === 'mcp-cursor' ? 'mcp.json' : 'mcp-config.json')
    }
  }
}

/** Il motivo di onlyThere (mcp.ts): la voce non entra nell'archivio. */
export function onlyThereText(t: McpTargetId): string {
  const app = TARGET_APP_NAMES[targetApp(t)]
  const what = t === 'mcp-opencode' ? '{file:…}, ${…}' : t === 'mcp-copilot' ? '$NOME' : '${userHome}'
  return tr(`usa ${what} o una forma che solo ${app} capisce`, `uses ${what.replace('NOME', 'NAME')} or a shape only ${app} understands`)
}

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

/** Uno strumento aggiuntivo è una destinazione solo se è installato e non è nascosto: altrimenti non si scrive e non si toglie nulla. */
export function hasTarget(c: Pick<Ctx, 'opts' | 'paths'>, t: SyncTargetId): boolean {
  if (!isToolTarget(t)) return true
  const app = TOOL_TARGETS[t]
  return !!c.paths.tools?.[app] && !c.opts.getSettings().hiddenTools?.includes(app)
}

export function noTarget(name: string, t: SyncTargetId): string {
  const app = TARGET_APP_NAMES[targetApp(t)]
  return tr(`${name}: ${app} è nascosto o non installato, la sua configurazione non viene toccata`, `${name}: ${app} is hidden or not installed, its configuration is left alone`)
}

/** Spento per tutti in un'app senza interruttore: la voce utente si toglie, e solo Claude ha le voci per progetto. */
export function offDetail(t: McpTargetId, name: string, short: string): string {
  const app = TARGET_APP_NAMES[targetApp(t)]
  return t === 'mcp-claude'
    ? tr(`Togli ${name} dai server utente di Claude (${short}): resta solo nei progetti che lo accendono`, `Remove ${name} from Claude's user servers (${short}): it stays only in the projects that turn it on`)
    : tr(`Togli ${name} dai server utente di ${app} (${short}), che non ha un interruttore: torna quando lo riaccendi per tutti`, `Remove ${name} from ${app}'s user servers (${short}), which has no switch: it comes back when you turn it on for everyone`)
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
  return { root: c.root, manifest, paths: c.paths, short: (p) => tilde(p, c.paths.home), tools: TOOL_TARGET_IDS.filter((t) => hasTarget(c, t)), orca: !c.opts.getSettings().hiddenTools?.includes('orca') }
}

export function importRef(home: string, ssotFile: string): string {
  const t = tilde(ssotFile, home)
  return `@${t.startsWith('~/') ? t : ssotFile.split(path.sep).join('/')}`
}
