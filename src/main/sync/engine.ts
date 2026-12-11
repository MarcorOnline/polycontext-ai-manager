import { EventEmitter } from 'node:events'
import fsSync, { promises as fs } from 'node:fs'
import path from 'node:path'
import type {
  AdoptCandidate,
  AdoptCopy,
  AdoptRequest,
  BackupInfo,
  InstructionsTargetId,
  ItemDefault,
  LinkMode,
  ManagedItemStatus,
  McpTargetId,
  RepoScopeStatus,
  Rule,
  RulesChange,
  ScopeChange,
  ScopeValue,
  Settings,
  SkillTargetId,
  SyncAction,
  SyncApplyResult,
  SyncLogEntry,
  SyncNotice,
  SyncOp,
  SyncPlan,
  SyncStatus,
  SyncItemKind,
  SyncTargetId,
  TargetStatus,
  UninstallRequest
} from '@shared/types'
import { CODEX_BUNDLED_KEY } from '@shared/types'
import { exists, expandHome, isDir, readText } from '../core/fsutil'
import { isTracked } from '../core/gitIndex'
import { originText, rewroteThroughLink, skillOrigin } from '../scanner/origin'
import type { ResolvedPaths } from '../paths/resolver'
import { findImports } from '../scanner/parsers'
import {
  copyItem,
  dirHash,
  fileHash,
  fingerprint,
  inspect,
  isHardlinkOf,
  itemHash,
  linkDir,
  linkFile,
  move,
  pointsTo,
  probeFileLinkMode,
  removeLink,
  samePath
} from './fsops'
import {
  defHash,
  entryFp,
  fromTarget,
  isCodexInternal,
  literalSecrets,
  mcpFile,
  normalizeDef,
  readClaudeServers,
  readCodexServers,
  readDef,
  readEntry,
  readJsonPath,
  readTomlTable,
  toTarget,
  unsupported,
  viewFor,
  viewHash,
  writeDef,
  writeEntry,
  writeJsonPath,
  writeTomlTable,
  type McpDef
} from './mcp'
import { editRules, loadRules, parseRules, RULES_FILE, rulesYaml } from '../rules/rules'
import { gitLayout, setExcluded } from './repo'
import { claudeSettingEdits, pickString, skillText } from './claudeSettings'
import { claudeInstallations, installedPlugins, installedPluginsFile, pluginEdits, scopeSettingsFile, type ClaudeInstallation } from './plugins'
import { analyzeRepo, claudeProjectsWith, claudeResidues, codexTrust, editPath, isActive, isUserFile, overrideOf, repoRulesKey, splitKey, withDefault, type PlannedEdit, type RepoEdit, type ScopeCtx } from './scope'
import { bundledSkillsEdits, orcaWarnings, pluginDefaultEdits, readSkillToggle, userSkillEdits, writeSkillToggle, type OrcaNote } from './userDefaults'
import {
  BackupSession,
  commitAll,
  ensureArchive,
  emptyManifest,
  listBackups,
  loadManifest,
  MANIFEST_FILE,
  readBackup,
  saveManifest,
  StateFile,
  SyncLog,
  type ItemRecord,
  type Manifest
} from './store'

const SKILL_TARGETS: SkillTargetId[] = ['claude', 'agents', 'codex']
const INSTR_TARGETS: InstructionsTargetId[] = ['codex-agents', 'claude-md']
const MCP_TARGETS: McpTargetId[] = ['mcp-claude', 'mcp-codex']
const SKIP_SKILL_DIRS = new Set(['synced', '.system', '.trash', '.staging'])
const INSTR_FILE = 'instructions/AGENTS.md'
const OP_ORDER: Record<SyncOp, number> = { scope: 0, adopt: 0, pull: 1, restore: 2, retire: 3, unlink: 3, replace: 4, push: 4, link: 5, repo: 5, trust: 5, user: 5, stub: 6, unmanage: 7, uninstall: 5, rules: 0 }

type Source = SyncLogEntry['source']

interface Internal {
  fp?: string
  source?: string
  sourceFp?: string
  targets?: SyncTargetId[]
  /** adopt: destinazioni già a posto, senza azione. */
  satisfied?: SyncTargetId[]
  replaceAll?: boolean
  group?: string
  backupId?: string
  entryIndex?: number
  /** Voce MCP: fp è l'impronta della voce, non del file (che Claude riscrive di continuo). */
  mcp?: { t: McpTargetId; name: string }
  mcpDef?: McpDef
  mcpSrc?: { realPath: string; hash: string }
  /** Piano degli interruttori: manifest da salvare e impronta di quello su cui è stato calcolato. */
  manifest?: Manifest
  manifestFp?: string
  /** Modifica puntuale in un repo o in un file di configurazione, con l'impronta del valore attuale. */
  edit?: RepoEdit
  editFp?: string
  /** adopt: default da registrare e progetti in cui resta acceso (eccezioni). */
  adoptDefault?: ItemDefault
  repos?: string[]
  /** uninstall: l'installazione da togliere, i file che il comando cambia (copiati nel backup) e la cartella da cui lanciarlo. */
  uninstall?: { inst: ClaudeInstallation; files: string[]; cwd: string }
  /** rules: il testo di rules.yaml da scrivere (l'impronta del file di partenza è in fp). */
  rulesText?: string
}

/** Elemento adottato spento di default: serve dopo, per le eccezioni nei progetti. */
type OffAdopt =
  | { kind: 'mcp'; name: string; def: McpDef; targets: McpTargetId[]; repos: string[] }
  | { kind: 'skill'; name: string; targets: SkillTargetId[]; repos: string[]; retiring: string[] }

/** Cartelle di progetto che non sono progetti veri: copie di backup (es. backup-skill-copie-20261204). */
const NOT_A_PROJECT = /backup/i

type McpSourceKind = 'claude' | 'codex' | 'project' | 'orca' | 'mcpjson'
interface McpSource {
  copy: AdoptCopy
  def: McpDef
  kind: McpSourceKind
  /** kind project: la cartella del progetto in ~/.claude.json; kind mcpjson: il progetto del .mcp.json. */
  project?: string
}

interface PlanRecord {
  plan: SyncPlan
  internals: Map<string, Internal>
  expires: number
}

interface Ctx {
  root: string
  paths: ResolvedPaths
  manifest: Manifest
}

export interface SyncEngineOptions {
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

const SCOPE_LABEL: Record<ClaudeInstallation['scope'], string> = { user: 'utente', project: 'progetto, condiviso', local: 'progetto, personale' }

const sameInstall = (a: ClaudeInstallation, b: ClaudeInstallation) =>
  a.id === b.id && a.scope === b.scope && (a.scope === 'user' || (!!a.projectPath && !!b.projectPath && samePath(a.projectPath, b.projectPath)))

function parseKey(key: string): { kind: SyncItemKind; name: string } {
  const i = key.indexOf(':')
  const kind = key.slice(0, i)
  const name = key.slice(i + 1)
  if ((kind !== 'skill' && kind !== 'instructions' && kind !== 'mcp') || !name || /[\\/]|^\.\.?$/.test(name)) throw new Error(`chiave non valida: ${key}`)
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
  }
}

/** Le due cartelle Codex si escludono: la stessa skill in entrambe verrebbe caricata due volte. */
function codexAlternative(targets: SyncTargetId[]): SkillTargetId | undefined {
  if (targets.includes('agents')) return 'codex'
  if (targets.includes('codex')) return 'agents'
  return undefined
}

/**
 * Archivio unico (Single Source of Truth) e destinazioni collegate.
 * Ogni scrittura passa da un piano mostrato in anteprima; ciò che verrebbe sovrascritto finisce in un backup.
 */
export class SyncEngine extends EventEmitter<{ status: [SyncStatus]; notice: [SyncNotice] }> {
  private state: StateFile
  private log: SyncLog
  private backupsRoot: string
  private plans = new Map<string, PlanRecord>()
  private chain: Promise<unknown> = Promise.resolve()
  private last: SyncStatus | null = null
  private watchers: fsSync.FSWatcher[] = []
  private debounce?: NodeJS.Timeout
  private applying = false
  private noticed = new Set<string>()
  /** Scritture automatiche recenti per voce MCP: se un'app le annulla di continuo ci si ferma. */
  private autoWrites = new Map<string, number[]>()

  constructor(private opts: SyncEngineOptions) {
    super()
    this.state = new StateFile(path.join(opts.userData, 'sync-state.json'))
    this.log = new SyncLog(path.join(opts.userData, 'sync-log.jsonl'))
    this.backupsRoot = path.join(opts.userData, 'backups')
  }

  async init(): Promise<void> {
    await this.state.load()
    await this.restartWatcher()
  }

  private get root(): string {
    return this.opts.getSettings().ssotPath
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn)
    this.chain = run.catch(() => undefined)
    return run
  }

  private tilde(p: string, home: string): string {
    const rel = path.relative(home, p)
    if (rel === '') return '~'
    return !rel.startsWith('..') && !path.isAbsolute(rel) ? `~/${rel.split(path.sep).join('/')}` : p
  }

  private async ctx(): Promise<Ctx> {
    const paths = await this.opts.getPaths()
    return { root: this.root, paths, manifest: (await loadManifest(this.root)) ?? emptyManifest() }
  }

  // ---------------- Stato ----------------

  getStatus(): Promise<SyncStatus> {
    return this.last ? Promise.resolve(this.last) : this.refresh()
  }

  refresh(): Promise<SyncStatus> {
    return this.exclusive(() => this.computeAndEmit())
  }

  private async computeAndEmit(error?: string): Promise<SyncStatus> {
    const st = await this.computeStatus()
    await this.recordClean(st)
    await this.state.save()
    this.last = { ...st, error }
    this.emit('status', this.last)
    return this.last
  }

  private async computeStatus(): Promise<SyncStatus> {
    const root = this.root
    const manifestExists = await exists(path.join(root, 'polycontext.yaml'))
    const base: SyncStatus = {
      ssotPath: root,
      ssotExists: manifestExists,
      git: await exists(path.join(root, '.git')),
      watching: this.watchers.length > 0,
      checkedAt: new Date().toISOString(),
      items: [],
      fileLinkMode: await probeFileLinkMode(),
      busy: this.applying,
      repos: []
    }
    if (!manifestExists) return base
    const c = await this.ctx()
    for (const [name, e] of Object.entries(c.manifest.skills)) base.items.push(await this.checkSkill(c, name, e.targets ?? [], e.default))
    for (const [name, e] of Object.entries(c.manifest.instructions)) base.items.push(await this.checkInstructions(c, name, e.file ?? INSTR_FILE, e.targets ?? []))
    for (const [name, e] of Object.entries(c.manifest.mcp)) base.items.push(await this.checkMcp(c, name, e.targets ?? [], e.default))
    for (const repo of Object.keys(c.manifest.repos)) base.repos.push((await analyzeRepo(this.scopeCtx(c), repo)).status)
    const { reinstalled } = await this.installerChecks(c)
    if (reinstalled.length) base.reinstalled = reinstalled
    return base
  }

  /**
   * Skill dell'archivio che un installatore (o una copia a mano) ha rimesso nei progetti:
   * - reinstalled: cartella vera in .claude/skills o .agents/skills con il nome di una skill dell'archivio;
   * - rewrites: installatore rieseguito dopo che la skill è stata portata fuori, che ha scritto attraverso il collegamento
   *   (manifest più recente del collegamento e file dell'archivio uguali ai suoi), non ancora segnalato.
   */
  private async installerChecks(c: Ctx): Promise<{ reinstalled: string[]; rewrites: { key: string; link: string; label: string; at: number }[] }> {
    const reinstalled: string[] = []
    const rewrites: { key: string; link: string; label: string; at: number }[] = []
    const names = Object.keys(c.manifest.skills)
    if (!names.length) return { reinstalled, rewrites }
    const home = c.paths.home
    for (const proj of (await this.opts.getProjects?.()) ?? []) {
      if (samePath(proj, home) || isUserFile(c.paths, proj) || NOT_A_PROJECT.test(path.basename(proj))) continue
      const rel = path.relative(c.root, proj)
      if (!rel || (!rel.startsWith('..') && !path.isAbsolute(rel))) continue
      for (const sub of ['.claude', '.agents']) {
        const dir = path.join(proj, sub, 'skills')
        let ents: fsSync.Dirent[] = []
        try {
          ents = await fs.readdir(dir, { withFileTypes: true })
        } catch {
          continue
        }
        for (const e of ents) {
          const name = names.find((n) => n.toLowerCase() === e.name.toLowerCase())
          if (!name) continue
          const full = path.join(dir, e.name)
          const ssot = path.join(c.root, 'skills', name)
          const key = `skill:${name}`
          if (e.isSymbolicLink()) {
            if (!(await pointsTo(full, ssot))) continue
            const seen = this.state.items[key]?.rewrites?.[full.toLowerCase()] ?? 0
            const r = await rewroteThroughLink(dir, e.name, ssot, seen)
            if (r) rewrites.push({ key, link: full, ...r })
            continue
          }
          if (!e.isDirectory()) continue
          const md = path.join(full, 'SKILL.md')
          if (!(await exists(md))) continue
          const origin = originText(await skillOrigin(full, (await readText(md)) ?? '', proj))
          const dflt = c.manifest.skills[name].default ?? 'on'
          const effect = !isActive(c.manifest, key, proj)
            ? 'qui resta accesa, anche se nell’archivio è spenta per questo progetto'
            : dflt === 'on'
              ? 'qui viene caricata due volte, con la copia generale dell’archivio'
              : 'occupa il posto del collegamento all’archivio'
          reinstalled.push(
            `${name}: copia in ${this.tilde(full, home)}${origin ? `, installata da ${origin}` : ''}${(await isTracked(full)) ? ', versionata in git' : ''}: ${effect}. Spostala nel backup, o smetti di gestire la skill se deve restare dell'installatore`
          )
        }
      }
    }
    return { reinstalled, rewrites }
  }

  private scopeCtx(c: Ctx, manifest = c.manifest): ScopeCtx {
    return { root: c.root, manifest, paths: c.paths, short: (p) => this.tilde(p, c.paths.home) }
  }

  /** Stato degli interruttori di un progetto qualsiasi (anche senza eccezioni registrate). */
  repoScope(repo: string): Promise<RepoScopeStatus> {
    return this.exclusive(async () => (await analyzeRepo(this.scopeCtx(await this.ctx()), repo)).status)
  }

  private ssotChanged(rec: ItemRecord | undefined, ssotHash: string): boolean {
    return !rec?.ssotHash || rec.ssotHash !== ssotHash
  }

  private async checkSkill(c: Ctx, name: string, targets: SkillTargetId[], dflt?: ItemDefault): Promise<ManagedItemStatus> {
    const key = `skill:${name}`
    const ssot = path.join(c.root, 'skills', name)
    const ssotMissing = !(await isDir(ssot))
    const ssotHash = ssotMissing ? '' : await dirHash(ssot)
    const rec = this.state.items[key]
    const out: TargetStatus[] = []
    for (const t of targets) {
      const p = targetPath(c.paths, t, name)
      if (dflt === 'off') {
        // Spenta di default: nessun collegamento globale, solo quelli nei repo che la accendono.
        const o = await inspect(p)
        if (o.kind === 'link' && (await pointsTo(p, ssot))) out.push({ target: t, path: p, state: 'off-default', detail: 'collegamento globale da togliere: la skill è spenta di default' })
        else if (o.kind !== 'missing' && !ssotMissing && (await itemHash(p)) === ssotHash) out.push({ target: t, path: p, state: 'off-default', detail: 'copia globale da togliere: la skill è spenta di default' })
        continue
      }
      out.push({ target: t, path: p, ...(await this.classify(p, ssot, ssotHash, ssotMissing, rec, t, 'dir')) })
    }
    const duplicates: string[] = []
    const alt = codexAlternative(targets)
    if (alt) {
      const p = targetPath(c.paths, alt, name)
      if ((await inspect(p)).kind !== 'missing') duplicates.push(p)
    }
    return { key, kind: 'skill', name, ssotPath: ssot, ssotMissing, targets: out, duplicates, default: dflt }
  }

  private async checkInstructions(c: Ctx, name: string, file: string, targets: InstructionsTargetId[]): Promise<ManagedItemStatus> {
    const key = `instructions:${name}`
    const ssot = path.join(c.root, file)
    const ssotMissing = !(await exists(ssot))
    const ssotHash = ssotMissing ? '' : await fileHash(ssot)
    const rec = this.state.items[key]
    const out: TargetStatus[] = []
    let codexOk = false
    // codex-agents prima: CLAUDE.md può importarlo.
    for (const t of [...targets].sort((a, b) => Number(a !== 'codex-agents') - Number(b !== 'codex-agents'))) {
      const p = targetPath(c.paths, t, name)
      if (t === 'claude-md') out.push({ target: t, path: p, ...(await this.claudeMdState(c, p, ssot, targets, codexOk)) })
      else {
        const r = await this.classify(p, ssot, ssotHash, ssotMissing, rec, t, 'file')
        codexOk = r.state === 'ok'
        out.push({ target: t, path: p, ...r })
      }
    }
    return { key, kind: 'instructions', name: name === 'global' ? 'AGENTS.md globale' : name, ssotPath: ssot, ssotMissing, targets: out, duplicates: [] }
  }

  private async checkMcp(c: Ctx, name: string, targets: McpTargetId[], dflt?: ItemDefault): Promise<ManagedItemStatus> {
    const key = `mcp:${name}`
    const ssot = mcpFile(c.root, name)
    const notes: string[] = []
    let def: McpDef | undefined
    try {
      def = await readDef(ssot)
    } catch (e) {
      notes.push((e as Error).message)
    }
    const rec = this.state.items[key]
    const ssotHash = def ? defHash(def) : ''
    const out: TargetStatus[] = []
    for (const t of targets) {
      const p = targetPath(c.paths, t, name)
      if (dflt === 'off' && t === 'mcp-claude') {
        // Spento di default: Claude lo riceve solo nelle voci dei progetti che lo accendono.
        const cur = await readEntry(t, p, name).catch(() => undefined)
        if (cur) out.push({ target: t, path: p, state: 'off-default', detail: 'voce utente da togliere: il server è spento di default' })
      } else out.push({ target: t, path: p, ...(await this.classifyMcp(t, p, name, def && withDefault(def, t, dflt), ssotHash, rec)) })
      if (def) for (const r of unsupported(def, t)) notes.push(r)
    }
    if (def && dflt === 'off' && targets.includes('mcp-codex')) {
      for (const h of c.paths.orca.codexHomes) {
        const e = await readEntry('mcp-codex', path.join(h, 'config.toml'), name).catch(() => undefined)
        if (e && e.enabled !== false)
          notes.push(`Orca·Codex (account ${path.basename(path.dirname(h)).slice(0, 8)}) ha ancora ${name} acceso a livello utente: Orca copia le voci nuove, non è verificato che aggiorni quelle esistenti`)
      }
    }
    if (def && dflt !== 'off' && targets.includes('mcp-claude')) {
      const want = viewHash(def, 'mcp-claude')
      for (const h of c.paths.orca.claudeHomes) {
        const e = (await readClaudeServers(path.join(h, '.claude.json')).catch(() => undefined))?.user[name]
        if (!e || viewHash(fromTarget('mcp-claude', e), 'mcp-claude') !== want)
          notes.push('Orca·Claude ha ancora la versione precedente: la riceve al prossimo avvio di una sessione Orca')
      }
      const projects = (await readClaudeServers(c.paths.claude.stateJson).catch(() => undefined))?.projects ?? {}
      for (const [proj, servers] of Object.entries(projects))
        if (servers[name] && viewHash(fromTarget('mcp-claude', servers[name]), 'mcp-claude') !== want)
          notes.push(`Nel progetto ${this.tilde(proj, c.paths.home)} c'è una definizione locale diversa, che lì ha la precedenza`)
    }
    return { key, kind: 'mcp', name, ssotPath: ssot, ssotMissing: !def, targets: out, duplicates: [], notes: [...new Set(notes)], default: dflt }
  }

  private async classifyMcp(
    t: McpTargetId,
    p: string,
    name: string,
    def: McpDef | undefined,
    ssotHash: string,
    rec: ItemRecord | undefined
  ): Promise<Omit<TargetStatus, 'target' | 'path'>> {
    if (!def) return { state: 'conflict', detail: "l'elemento non è più nell'archivio" }
    let entry: Record<string, unknown> | undefined
    try {
      entry = await readEntry(t, p, name)
    } catch (e) {
      return { state: 'conflict', detail: `file non leggibile: ${(e as Error).message}` }
    }
    if (!entry) return { state: 'missing' }
    const actual = fromTarget(t, entry)
    const h = viewHash(actual, t)
    if (h === viewHash(def, t)) return { state: 'ok' }
    const tr = rec?.targets[t]
    if (tr && tr.hash === h) return { state: 'outdated', detail: "l'archivio è più recente" }
    const secrets = literalSecrets(actual)
    if (secrets.length) return { state: 'conflict', detail: `contiene un segreto in chiaro (${secrets.join(', ')}): spostalo in una variabile d'ambiente` }
    if (!tr) return { state: 'conflict', detail: "diverso dalla versione dell'archivio" }
    const archiveMoved = tr.base ? tr.base !== ssotHash : this.ssotChanged(rec, ssotHash)
    if (!archiveMoved) return { state: 'external-edit', detail: 'modificato fuori da PolyContext' }
    return { state: 'conflict', detail: "modificati sia l'archivio sia questa configurazione" }
  }

  private async classify(
    p: string,
    ssot: string,
    ssotHash: string,
    ssotMissing: boolean,
    rec: ItemRecord | undefined,
    t: SyncTargetId,
    expect: 'dir' | 'file'
  ): Promise<Omit<TargetStatus, 'target' | 'path'>> {
    const o = await inspect(p)
    if (ssotMissing) return { state: 'conflict', detail: "l'elemento non è più nell'archivio" }
    if (o.kind === 'missing') return { state: 'missing' }
    if (o.kind === 'link') {
      if (!o.broken && (await pointsTo(p, ssot))) return { state: 'ok', mode: expect === 'dir' && process.platform === 'win32' ? 'junction' : 'symlink' }
      return { state: 'wrong-link', detail: o.broken ? `link rotto verso ${o.target}` : `punta a ${o.target}` }
    }
    if (o.kind !== expect) return { state: 'conflict', detail: expect === 'dir' ? 'al posto della cartella c’è un file' : 'al posto del file c’è una cartella' }
    if (expect === 'file' && (await isHardlinkOf(p, ssot))) return { state: 'ok', mode: 'hardlink' }
    const h = await itemHash(p)
    const tr = rec?.targets[t]
    if (h === ssotHash) return tr?.mode === 'copy' ? { state: 'ok', mode: 'copy' } : { state: 'copy-same', detail: 'copia identica, non collegata' }
    const targetChanged = !tr || tr.hash !== h
    if (!targetChanged) return { state: 'outdated', mode: tr?.mode, detail: "l'archivio è più recente" }
    if (!this.ssotChanged(rec, ssotHash)) return { state: 'external-edit', detail: 'modificata fuori da PolyContext' }
    return { state: 'conflict', detail: "modificati sia l'archivio sia questa copia" }
  }

  private importRef(home: string, ssotFile: string): string {
    const t = this.tilde(ssotFile, home)
    return `@${t.startsWith('~/') ? t : ssotFile.split(path.sep).join('/')}`
  }

  private async claudeMdState(c: Ctx, p: string, ssot: string, targets: SyncTargetId[], codexOk: boolean): Promise<Omit<TargetStatus, 'target' | 'path'>> {
    const o = await inspect(p)
    if (o.kind === 'missing') return { state: 'missing', mode: 'import' }
    if (o.kind !== 'dir' && (await pointsTo(p, ssot))) return { state: 'ok', mode: o.kind === 'link' ? 'symlink' : 'hardlink' }
    const text = (await readText(p)) ?? ''
    const codexPath = targetPath(c.paths, 'codex-agents', 'global')
    for (const imp of findImports(text)) {
      const abs = path.resolve(path.dirname(p), expandHome(imp, c.paths.home))
      if (await pointsTo(abs, ssot)) return { state: 'ok', mode: 'import', detail: `importa ${imp}` }
      if (codexOk && targets.includes('codex-agents') && samePath(abs, codexPath)) return { state: 'ok', mode: 'import', detail: `importa ${imp}` }
    }
    return { state: 'no-import', mode: 'import', detail: "non importa le istruzioni dell'archivio" }
  }

  /** Aggiorna il riferimento "ultima versione concordata" solo per gli elementi senza divergenze di contenuto. */
  private async recordClean(st: SyncStatus): Promise<void> {
    for (const item of st.items) {
      if (item.ssotMissing) continue
      const busy = item.targets.some((t) => t.state === 'external-edit' || t.state === 'outdated' || t.state === 'conflict' || t.state === 'off-default')
      if (busy) continue
      const rec = (this.state.items[item.key] ??= { targets: {} })
      if (item.kind === 'mcp') {
        const def = await readDef(item.ssotPath).catch(() => undefined)
        if (!def) continue
        rec.ssotHash = defHash(def)
        for (const t of item.targets) if (t.state === 'ok') rec.targets[t.target] = { hash: viewHash(withDefault(def, t.target as McpTargetId, item.default), t.target as McpTargetId), base: rec.ssotHash }
        continue
      }
      const h = item.kind === 'skill' ? await dirHash(item.ssotPath) : await fileHash(item.ssotPath)
      rec.ssotHash = h
      for (const t of item.targets) if (t.state === 'ok' && t.mode !== 'import') rec.targets[t.target] = { hash: h, mode: t.mode }
    }
  }

  // ---------------- Candidati all'adozione ----------------

  candidates(): Promise<AdoptCandidate[]> {
    return this.exclusive(() => this.computeCandidates())
  }

  private async computeCandidates(): Promise<AdoptCandidate[]> {
    const c = await this.ctx()
    const byName = new Map<string, AdoptCopy[]>()
    for (const t of SKILL_TARGETS) {
      const dir = path.dirname(targetPath(c.paths, t, 'x'))
      let ents: fsSync.Dirent[] = []
      try {
        ents = await fs.readdir(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const e of ents) {
        if (e.name.startsWith('.') || SKIP_SKILL_DIRS.has(e.name) || c.manifest.skills[e.name]) continue
        if (!e.isDirectory() && !e.isSymbolicLink()) continue
        const full = path.join(dir, e.name)
        const md = path.join(full, 'SKILL.md')
        let real: string
        let mtime: Date
        try {
          real = await fs.realpath(full)
          mtime = (await fs.stat(md)).mtime
        } catch {
          continue // link rotto o cartella senza SKILL.md
        }
        // Già dentro l'archivio (link creato a mano): non è un candidato.
        if (samePath(path.dirname(real), path.join(c.root, 'skills'))) continue
        const list = byName.get(e.name) ?? []
        list.push({ path: full, realPath: real, target: t, hash: await dirHash(real), mtime: mtime.toISOString(), linked: e.isSymbolicLink() })
        byName.set(e.name, list)
      }
    }
    const out: AdoptCandidate[] = []
    const local = await this.projectSkillCopies(c)
    for (const name of [...new Set([...byName.keys(), ...local.keys()])].sort((a, b) => a.localeCompare(b))) {
      const user = byName.get(name) ?? []
      const here = local.get(name) ?? []
      const projects: string[] = []
      for (const x of here) if (!projects.some((p) => samePath(p, x.project!))) projects.push(x.project!)
      // In un progetto solo resta locale: si propone di portarla fuori quando è copiata in più progetti o esiste anche per l'utente.
      if (!user.length && projects.length < 2) continue
      // Tutte sorgenti scritte nei repo e nessuna copia utente: non c'è un'installazione da portare fuori.
      if (!user.length && here.every((x) => x.authored)) continue
      const copies = [...user, ...here]
      const has = (t: SyncTargetId) => user.some((x) => x.target === t)
      const inRepo = (d: string) => here.some((x) => x.path.split(path.sep).includes(d))
      const defaults: SyncTargetId[] = []
      if (has('claude') || (!user.length && inRepo('.claude'))) defaults.push('claude')
      if (has('agents') || (!user.length && inRepo('.agents'))) defaults.push('agents')
      else if (has('codex')) defaults.push('codex')
      const notes: string[] = []
      if (projects.length) {
        const installed = here.filter((x) => !x.authored)
        const inst: string[] = []
        for (const x of installed) if (!inst.some((p) => samePath(p, x.project!))) inst.push(x.project!)
        const variants = new Set(installed.map((x) => x.hash)).size
        if (inst.length)
          notes.push(`copiata in ${inst.length} ${inst.length > 1 ? 'progetti' : 'progetto'}${variants > 1 ? `, ${variants} versioni diverse` : ''}${user.length ? ' e anche per l’utente' : ''}`)
        const origins = [...new Set(installed.map((x) => x.origin).filter(Boolean))]
        if (origins.length) notes.push(`installata da ${origins.join(', ')}`)
        const authored = here.filter((x) => x.authored)
        if (authored.length) notes.push(`sorgente scritta nel repo ${authored.map((x) => path.basename(x.project!)).join(', ')}: resta dov'è`)
        const tracked = inst.filter((p) => installed.some((x) => x.tracked && samePath(x.project!, p)))
        if (tracked.length)
          notes.push(
            `versionata in git in ${tracked.length > 1 ? `${tracked.length} progetti` : path.basename(tracked[0])}: toglierla è una modifica da committare, e i colleghi avranno bisogno dell'installazione generale`
          )
        if (!user.length) notes.push('si propone spenta di default, accesa solo nei progetti dove c’è già (con un collegamento, per le app scelte)')
        if (!user.length) projects.splice(0, projects.length, ...inst)
      }
      out.push({
        key: `skill:${name}`,
        kind: 'skill',
        name,
        copies,
        identical: new Set(copies.map((x) => x.hash)).size === 1,
        defaultTargets: defaults,
        ...(notes.length ? { notes } : {}),
        ...(!user.length && projects.length ? { projects } : {})
      })
    }
    // Prima istruzioni e MCP (pochi), poi le skill.
    out.unshift(...(await this.mcpCandidates(c)))
    if (!c.manifest.instructions.global) {
      const copies: AdoptCopy[] = []
      for (const t of INSTR_TARGETS) {
        const p = targetPath(c.paths, t, 'global')
        const text = await readText(p)
        if (text === undefined) continue
        // CLAUDE.md fatto solo di import non è una copia delle istruzioni.
        if (t === 'claude-md' && !text.split(/\r?\n/).some((l) => l.trim() && !/^@\S+$/.test(l.trim()))) continue
        const st = await fs.stat(p)
        copies.push({ path: p, realPath: await fs.realpath(p), target: t, hash: await fileHash(p), mtime: st.mtime.toISOString(), linked: (await inspect(p)).kind === 'link' })
      }
      if (copies.length) {
        out.unshift({
          key: 'instructions:global',
          kind: 'instructions',
          name: 'AGENTS.md globale',
          copies,
          identical: new Set(copies.map((x) => x.hash)).size === 1,
          defaultTargets: (await isDir(c.paths.claude.home)) ? ['codex-agents', 'claude-md'] : ['codex-agents']
        })
      }
    }
    return out
  }

  /**
   * Skill nelle cartelle dei progetti (.claude/skills, .agents/skills), per nome.
   * Restano fuori la home (lì sono le cartelle utente), l'archivio, le cartelle di backup e i collegamenti all'archivio.
   */
  private async projectSkillCopies(c: Ctx): Promise<Map<string, AdoptCopy[]>> {
    const out = new Map<string, AdoptCopy[]>()
    const projects = (await this.opts.getProjects?.()) ?? []
    for (const proj of projects) {
      if (samePath(proj, c.paths.home) || isUserFile(c.paths, proj) || NOT_A_PROJECT.test(path.basename(proj))) continue
      const rel = path.relative(c.root, proj)
      if (!rel || (!rel.startsWith('..') && !path.isAbsolute(rel))) continue
      for (const sub of ['.claude', '.agents']) {
        const dir = path.join(proj, sub, 'skills')
        let ents: fsSync.Dirent[] = []
        try {
          ents = await fs.readdir(dir, { withFileTypes: true })
        } catch {
          continue
        }
        for (const e of ents) {
          if (e.name.startsWith('.') || SKIP_SKILL_DIRS.has(e.name) || c.manifest.skills[e.name]) continue
          if (!e.isDirectory() && !e.isSymbolicLink()) continue
          const full = path.join(dir, e.name)
          const md = path.join(full, 'SKILL.md')
          let real: string
          let mtime: Date
          try {
            real = await fs.realpath(full)
            mtime = (await fs.stat(md)).mtime
          } catch {
            continue
          }
          if (samePath(path.dirname(real), path.join(c.root, 'skills'))) continue
          const list = out.get(e.name) ?? []
          // .claude/skills e .agents/skills che puntano alla stessa cartella skills/ del repo: una copia sola.
          if (list.some((x) => samePath(x.realPath, real))) continue
          const origin = originText(await skillOrigin(full, (await readText(md)) ?? '', proj))
          const tracked = (await isTracked(full)) || (!samePath(real, full) && (await isTracked(real)))
          // Installata: la cartella vera sta in .claude/skills o .agents/skills, oppure è un collegamento. Altrimenti è la sorgente del repo (skills/).
          const authored = !e.isSymbolicLink() && !/[\\/]\.(claude|agents)[\\/]skills$/i.test(path.dirname(real))
          list.push({
            path: full,
            realPath: real,
            label: `progetto ${path.basename(proj)}`,
            hash: await dirHash(real),
            mtime: mtime.toISOString(),
            linked: e.isSymbolicLink(),
            project: proj,
            ...(origin ? { origin } : {}),
            ...(tracked ? { tracked } : {}),
            ...(authored ? { authored } : {})
          })
          out.set(e.name, list)
        }
      }
    }
    return out
  }

  /** Tutte le definizioni MCP trovate nelle configurazioni (Orca in sola lettura), per nome. */
  private async mcpSources(c: Ctx): Promise<Map<string, McpSource[]>> {
    const byName = new Map<string, McpSource[]>()
    const add = (name: string, src: McpSource) => {
      if (c.manifest.mcp[name]) return
      const list = byName.get(name) ?? []
      list.push(src)
      byName.set(name, list)
    }
    const mtime = async (f: string) => (await fs.stat(f).catch(() => undefined))?.mtime.toISOString() ?? new Date(0).toISOString()
    const copy = (file: string, at: string, m: string, def: McpDef, target?: SyncTargetId, label?: string): AdoptCopy => ({
      path: file,
      realPath: `${file}#${at}`,
      target,
      label,
      hash: viewHash(def, 'core'),
      mtime: m,
      linked: false
    })
    const claudeFile = c.paths.claude.stateJson
    const claude = await readClaudeServers(claudeFile).catch(() => undefined)
    if (claude) {
      const m = await mtime(claudeFile)
      for (const [n, e] of Object.entries(claude.user)) {
        const def = fromTarget('mcp-claude', e)
        add(n, { copy: copy(claudeFile, `mcpServers.${n}`, m, def, 'mcp-claude'), def, kind: 'claude' })
      }
      for (const [proj, servers] of Object.entries(claude.projects))
        for (const [n, e] of Object.entries(servers)) {
          const def = fromTarget('mcp-claude', e)
          add(n, { copy: copy(claudeFile, `projects.${proj}.${n}`, m, def, undefined, `progetto ${this.tilde(proj, c.paths.home)}`), def, kind: 'project', project: path.resolve(proj) })
        }
    }
    const codexFile = targetPath(c.paths, 'mcp-codex', '')
    const codex = await readCodexServers(codexFile).catch(() => undefined)
    if (codex) {
      const m = await mtime(codexFile)
      for (const [n, e] of Object.entries(codex)) {
        if (isCodexInternal(e, c.paths.codex.home)) continue
        const def = fromTarget('mcp-codex', e)
        add(n, { copy: copy(codexFile, `mcp_servers.${n}`, m, def, 'mcp-codex'), def, kind: 'codex' })
      }
    }
    // .mcp.json dei progetti (spesso versionati): restano fuori la home, l'archivio, le cartelle di backup
    // e i server che usano ${CLAUDE_PROJECT_DIR}, che dipendono dal progetto.
    for (const proj of (await this.opts.getProjects?.()) ?? []) {
      if (samePath(proj, c.paths.home) || isUserFile(c.paths, proj) || NOT_A_PROJECT.test(path.basename(proj))) continue
      const rel = path.relative(c.root, proj)
      if (!rel || (!rel.startsWith('..') && !path.isAbsolute(rel))) continue
      const f = path.join(proj, '.mcp.json')
      const servers = (await readClaudeServers(f).catch(() => undefined))?.user
      if (!servers || !Object.keys(servers).length) continue
      const m = await mtime(f)
      const tracked = await isTracked(f)
      for (const [n, e] of Object.entries(servers)) {
        if (JSON.stringify(e).includes('CLAUDE_PROJECT_DIR')) continue
        const def = fromTarget('mcp-claude', e)
        const cp = { ...copy(f, `mcpServers.${n}`, m, def, undefined, `.mcp.json di ${path.basename(proj)}`), project: proj, ...(tracked ? { tracked } : {}) }
        add(n, { copy: cp, def, kind: 'mcpjson', project: proj })
      }
    }
    for (const h of c.paths.orca.claudeHomes) {
      const f = path.join(h, '.claude.json')
      const orca = await readClaudeServers(f).catch(() => undefined)
      if (!orca) continue
      const m = await mtime(f)
      for (const [n, e] of Object.entries(orca.user)) {
        const def = fromTarget('mcp-claude', e)
        // Orca copia i server di ~/.claude.json nel suo profilo: interessa solo ciò che c'è solo lì o è diverso.
        const mine = claude?.user[n]
        if (mine && viewHash(fromTarget('mcp-claude', mine), 'mcp-claude') === viewHash(def, 'mcp-claude')) continue
        add(n, { copy: copy(f, `mcpServers.${n}`, m, def, undefined, 'Orca·Claude'), def, kind: 'orca' })
      }
    }
    return byName
  }

  private async mcpCandidates(c: Ctx): Promise<AdoptCandidate[]> {
    const out: AdoptCandidate[] = []
    for (const [name, srcs] of [...(await this.mcpSources(c))].sort(([a], [b]) => a.localeCompare(b))) {
      // Solo nei .mcp.json: candidato quando è copiato in almeno due progetti, come le skill locali.
      const jsons = srcs.filter((s) => s.kind === 'mcpjson')
      if (jsons.length === srcs.length && new Set(jsons.map((s) => s.project!.toLowerCase())).size < 2) continue
      const clean = srcs.filter((s) => !literalSecrets(s.def).length)
      const first = clean[0] ?? srcs[0]
      const notes: string[] = []
      // Nessuna voce utente in Claude o Codex: si propone spento di default, acceso solo nei progetti che lo definiscono.
      const projects: string[] = []
      if (!srcs.some((s) => s.kind === 'claude' || s.kind === 'codex'))
        for (const s of srcs) if (s.project && (await isDir(s.project)) && !projects.some((x) => samePath(x, s.project!))) projects.push(s.project)
      const where = (x: string) => (samePath(x, c.paths.home) ? '~ (la home)' : this.tilde(x, c.paths.home))
      if (projects.length) notes.push(`definito solo per ${projects.length > 1 ? 'i progetti' : 'il progetto'} ${projects.map(where).join(', ')}: si propone spento di default, acceso solo lì`)
      else if (srcs.every((s) => s.kind === 'project')) notes.push('definito solo per un progetto: adottandolo diventa globale')
      if (srcs.every((s) => s.kind === 'orca')) notes.push('oggi esiste solo in Orca')
      if (jsons.length) {
        notes.push(`nel .mcp.json di ${jsons.length} ${jsons.length > 1 ? 'progetti' : 'progetto'}${new Set(jsons.map((s) => s.copy.hash)).size > 1 ? ', con definizioni diverse' : ''}: adottandolo la voce si toglie da lì`)
        const tracked = jsons.filter((s) => s.copy.tracked)
        if (tracked.length)
          notes.push(
            `.mcp.json versionato in git in ${tracked.length > 1 ? `${tracked.length} progetti` : path.basename(tracked[0].project!)}: toglierlo è una modifica da committare, e i colleghi avranno bisogno dell'installazione generale`
          )
      }
      out.push({
        key: `mcp:${name}`,
        kind: 'mcp',
        name,
        copies: srcs.map((s) => s.copy),
        identical: new Set(srcs.map((s) => s.copy.hash)).size === 1,
        defaultTargets: MCP_TARGETS.filter((t) => !(t === 'mcp-codex' && first.def.transport === 'sse')),
        blocked: clean.length ? undefined : `contiene un segreto in chiaro (${literalSecrets(first.def).join(', ')}): spostalo in una variabile d'ambiente, poi riprova`,
        notes,
        ...(projects.length ? { projects } : {})
      })
    }
    return out
  }

  // ---------------- Piani (anteprima) ----------------

  private newPlan(kind: SyncPlan['kind']): PlanRecord {
    const now = Date.now()
    for (const [id, r] of this.plans) if (r.expires < now) this.plans.delete(id)
    const rec: PlanRecord = {
      plan: { id: `${kind}-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`, kind, createdAt: new Date(now).toISOString(), actions: [], warnings: [] },
      internals: new Map(),
      expires: now + 30 * 60_000
    }
    this.plans.set(rec.plan.id, rec)
    return rec
  }

  private push(rec: PlanRecord, a: Omit<SyncAction, 'id'> & { id?: string }, internal: Internal = {}): void {
    const id = a.id ?? `${a.op}:${a.itemKey}:${a.target ?? a.path}`
    rec.plan.actions.push({ ...a, id })
    rec.internals.set(id, internal)
  }

  planAdopt(reqs: AdoptRequest[]): Promise<SyncPlan> {
    return this.exclusive(async () => {
      const c = await this.ctx()
      const cands = new Map((await this.computeCandidates()).map((x) => [x.key, x]))
      const rec = this.newPlan('adopt')
      const home = c.paths.home
      const offs: OffAdopt[] = []
      for (const req of reqs) {
        const cand = cands.get(req.key)
        if (!cand) {
          rec.plan.warnings.push(`${req.key}: non è più tra gli elementi adottabili`)
          continue
        }
        const { kind, name } = parseKey(req.key)
        if (kind === 'mcp') {
          const off = await this.planAdoptMcp(c, rec, req, name)
          if (off) offs.push(off)
          continue
        }
        // A parità di cartella reale, mostra la copia vera e non il link che la raggiunge.
        const matches = cand.copies.filter((x) => samePath(x.realPath, req.sourcePath))
        const source = matches.find((x) => !x.linked) ?? matches[0]
        if (!source) {
          rec.plan.warnings.push(`${cand.name}: la copia sorgente scelta non esiste più`)
          continue
        }
        const allowed: SyncTargetId[] = kind === 'skill' ? SKILL_TARGETS : INSTR_TARGETS
        let targets = [...new Set(req.targets)].filter((t) => allowed.includes(t))
        if (targets.includes('agents') && targets.includes('codex')) {
          targets = targets.filter((t) => t !== 'codex')
          rec.plan.warnings.push(`${cand.name}: scelto ~/.agents/skills, quindi non anche ~/.codex/skills`)
        }
        if (!targets.length) {
          rec.plan.warnings.push(`${cand.name}: nessuna destinazione scelta`)
          continue
        }
        const ssot = kind === 'skill' ? path.join(c.root, 'skills', name) : path.join(c.root, INSTR_FILE)
        const satisfied: SyncTargetId[] = []
        // Skill che oggi c'è solo in alcuni progetti: spenta di default (nessun collegamento utente), accesa con un collegamento nei progetti scelti.
        const local = cand.copies.filter((x) => x.project && !x.authored)
        const offSkill = kind === 'skill' && !!req.offExcept?.length && !!cand.projects?.length
        if (kind === 'skill' && req.offExcept?.length && !cand.projects?.length) rec.plan.warnings.push(`${cand.name}: esiste anche per l'utente, quindi resta accesa ovunque`)
        const repos: string[] = []
        if (offSkill)
          for (const r of req.offExcept!) {
            if (!(await isDir(r))) rec.plan.warnings.push(`${cand.name}: ${this.tilde(r, home)} non trovato, niente eccezione lì`)
            else {
              const p = (await gitLayout(r)).project
              if (!repos.some((x) => samePath(x, p))) repos.push(p)
            }
          }
        const internal: Internal = { source: source.realPath, sourceFp: await fingerprint(source.realPath), targets, satisfied, ...(offSkill ? { adoptDefault: 'off' as const, repos } : {}) }
        const ssotExists = (await inspect(ssot)).kind !== 'missing'
        this.push(
          rec,
          {
            op: 'adopt',
            itemKey: req.key,
            path: ssot,
            detail: `Copia ${this.tilde(source.path, home)} nell'archivio${ssotExists ? " (la versione già presente nell'archivio va nel backup)" : ''}`,
            auto: false,
            backup: ssotExists
          },
          internal
        )
        for (const t of targets) {
          const p = targetPath(c.paths, t, name)
          if (offSkill) {
            satisfied.push(t)
            continue
          }
          if (t === 'claude-md') {
            const sourceIsClaudeMd = source.target === 'claude-md'
            const text = await readText(p)
            const codexPath = targetPath(c.paths, 'codex-agents', name)
            const importsCodex =
              text !== undefined &&
              targets.includes('codex-agents') &&
              findImports(text).some((imp) => samePath(path.resolve(path.dirname(p), expandHome(imp, home)), codexPath))
            if (!sourceIsClaudeMd && importsCodex) {
              satisfied.push(t)
              rec.plan.warnings.push(`CLAUDE.md importa già ~/.codex/AGENTS.md, che sarà collegato all'archivio: resta com'è`)
              continue
            }
            this.push(
              rec,
              {
                op: 'stub',
                itemKey: req.key,
                target: t,
                path: p,
                detail: sourceIsClaudeMd
                  ? `Sostituisci il contenuto di ${this.tilde(p, home)} con l'import dell'archivio (il testo passa nell'archivio)`
                  : `Aggiungi in cima a ${this.tilde(p, home)} la riga ${this.importRef(home, ssot)}`,
                auto: false,
                backup: text !== undefined
              },
              { fp: await fingerprint(p), replaceAll: sourceIsClaudeMd }
            )
            continue
          }
          const o = await inspect(p)
          if (o.kind === 'missing') {
            this.push(rec, { op: 'link', itemKey: req.key, target: t, path: p, detail: `Crea ${this.tilde(p, home)} collegato all'archivio`, auto: false, backup: false }, { fp: 'missing' })
          } else {
            const what = o.kind === 'link' ? `il link (verso ${this.tilde(o.target, home)})` : samePath(p, source.realPath) ? 'la copia originale' : 'questa copia'
            this.push(
              rec,
              { op: 'replace', itemKey: req.key, target: t, path: p, detail: `In ${this.tilde(p, home)}: ${what} va nel backup e al suo posto il collegamento all'archivio`, auto: false, backup: o.kind !== 'link' },
              { fp: await fingerprint(p) }
            )
          }
        }
        const alt = kind === 'skill' ? codexAlternative(targets) : undefined
        if (alt) {
          const p = targetPath(c.paths, alt, name)
          if ((await inspect(p)).kind !== 'missing') {
            this.push(
              rec,
              { op: 'retire', itemKey: req.key, target: alt, path: p, detail: `Sposta nel backup la copia in ${this.tilde(p, home)}: Codex la caricherebbe due volte`, auto: false, backup: true },
              { fp: await fingerprint(p) }
            )
          }
        }
        for (const x of cand.copies) {
          if (x.target && !targets.includes(x.target) && x.target !== alt) rec.plan.warnings.push(`${this.tilde(x.path, home)} resta fuori dalla gestione`)
        }
        // Copie nei progetti: vanno nel backup. Quelle versionate restano come modifica da committare.
        const retiring: string[] = []
        for (const x of local) {
          const p = x.linked ? x.path : x.realPath
          if (retiring.some((r) => samePath(r, p))) continue
          retiring.push(p)
          this.push(
            rec,
            {
              op: 'retire',
              itemKey: req.key,
              path: p,
              detail: `Sposta nel backup la copia di ${cand.name} in ${this.tilde(p, home)}${x.tracked ? ': è versionata in git, la rimozione va committata' : ''}`,
              auto: false,
              backup: true
            },
            { fp: await fingerprint(p) }
          )
        }
        const tracked = local.filter((x) => x.tracked)
        if (tracked.length)
          rec.plan.warnings.push(
            `${cand.name}: ${tracked.length > 1 ? `${tracked.length} copie sono versionate` : `la copia in ${this.tilde(tracked[0].project!, home)} è versionata`} in git. Dopo l'applicazione git le vede come eliminate: committa la rimozione. I colleghi che usano quel repo avranno bisogno dell'installazione generale${offSkill ? ". Il collegamento che la accende in quel repo si crea dopo il commit, dal riallineamento" : ''}`
          )
        if (offSkill) offs.push({ kind: 'skill', name, targets: targets as SkillTargetId[], repos, retiring })
      }
      if (offs.length) await this.planAdoptRepos(c, rec, offs)
      return rec.plan
    })
  }

  /**
   * Elementi adottati spenti di default: le scritture nei progetti che li accendono, calcolate sul manifest come sarà dopo l'adozione.
   * Si prendono solo le modifiche di questi elementi (e la fiducia di Codex): il resto del repo non cambia con questo piano.
   * Le copie delle skill che il piano sposta nel backup contano come già tolte: al loro posto va il collegamento.
   */
  private async planAdoptRepos(c: Ctx, rec: PlanRecord, offs: OffAdopt[]): Promise<void> {
    const home = c.paths.home
    const next = structuredClone(c.manifest) as Manifest
    next.repos ??= {}
    const repos: string[] = []
    for (const o of offs) {
      const key = `${o.kind}:${o.name}`
      if (o.kind === 'mcp') next.mcp[o.name] = { targets: o.targets, default: 'off' }
      else next.skills[o.name] = { targets: o.targets, default: 'off' }
      for (const r of o.repos) {
        const k = repoRulesKey(next, r) ?? r
        const rules = (next.repos[k] ??= {})
        rules.on = [...(rules.on ?? []).filter((x) => x !== key), key]
        rules.off = (rules.off ?? []).filter((x) => x !== key)
        if (!repos.some((x) => samePath(x, k))) repos.push(k)
      }
    }
    const retiring = offs.flatMap((o) => (o.kind === 'skill' ? o.retiring : []))
    const sc: ScopeCtx = { ...this.scopeCtx(c, next), defs: new Map(offs.flatMap((o) => (o.kind === 'mcp' ? [[o.name, o.def] as const] : []))), retiring }
    const keys = new Set(offs.map((o) => `${o.kind}:${o.name}`))
    for (const r of repos) {
      const { status, edits } = await analyzeRepo(sc, r)
      for (const e of edits)
        if (keys.has(e.itemKey) || e.op === 'trust') await this.pushEdit(rec, e, retiring.some((x) => samePath(x, editPath(e.edit))) ? 'missing' : undefined)
      for (const n of status.notes) rec.plan.warnings.push(`${this.tilde(status.repo, home)}: ${n}`)
      for (const i of status.items.filter((x) => keys.has(x.key)))
        for (const a of i.apps)
          if (a.state === 'unsupported' || a.state === 'conflict') rec.plan.warnings.push(`${this.tilde(status.repo, home)}: ${i.name} (${a.app === 'claude' ? 'Claude' : 'Codex'}) ${a.detail}`)
    }
  }

  private async planAdoptMcp(c: Ctx, rec: PlanRecord, req: AdoptRequest, name: string): Promise<OffAdopt | undefined> {
    const home = c.paths.home
    const srcs = (await this.mcpSources(c)).get(name) ?? []
    const source = srcs.find((s) => s.copy.realPath === req.sourcePath)
    if (!source) {
      rec.plan.warnings.push(`${name}: la definizione scelta non esiste più`)
      return
    }
    // Spento di default, acceso solo nei progetti scelti: niente voce utente in Claude, enabled = false in Codex.
    const repos: string[] = []
    for (const r of req.offExcept ?? []) {
      if (!(await isDir(r))) rec.plan.warnings.push(`${name}: ${this.tilde(r, home)} non trovato, niente eccezione lì`)
      else {
        const p = (await gitLayout(r)).project
        if (!repos.some((x) => samePath(x, p))) repos.push(p)
      }
    }
    const off = !!req.offExcept?.length
    const fromLabel = source.copy.label ?? this.tilde(source.copy.path, home)
    // Gli extra di ciascuna app vengono dalla copia di quell'app, così non si perdono (es. tool_timeout_sec di Codex).
    const codexCopy = source.kind === 'codex' ? source : srcs.find((s) => s.kind === 'codex')
    const claudeCopy = source.kind !== 'codex' ? source : (srcs.find((s) => s.kind === 'claude') ?? srcs.find((s) => s.kind !== 'codex'))
    const def = normalizeDef({ ...viewFor(source.def, 'core'), claude: claudeCopy?.def.claude, codex: codexCopy?.def.codex })
    const secrets = literalSecrets(def)
    if (secrets.length) {
      rec.plan.warnings.push(`${name}: contiene un segreto in chiaro (${secrets.join(', ')}). Spostalo in una variabile d'ambiente e riprova`)
      return
    }
    let targets = [...new Set(req.targets)].filter((t): t is McpTargetId => MCP_TARGETS.includes(t as McpTargetId))
    if (def.transport === 'sse' && targets.includes('mcp-codex')) {
      targets = targets.filter((t) => t !== 'mcp-codex')
      rec.plan.warnings.push(`${name}: Codex non supporta SSE, resta solo in Claude`)
    }
    if (!targets.length) {
      rec.plan.warnings.push(`${name}: nessuna destinazione scelta`)
      return
    }
    const ssot = mcpFile(c.root, name)
    const ssotExists = await exists(ssot)
    const satisfied: SyncTargetId[] = []
    this.push(
      rec,
      {
        op: 'adopt',
        itemKey: req.key,
        path: ssot,
        detail: `Scrivi il server MCP ${name} nell'archivio, partendo da ${fromLabel}${ssotExists ? " (la versione già nell'archivio va nel backup)" : ''}`,
        auto: false,
        backup: ssotExists
      },
      { mcpDef: def, targets, satisfied, mcpSrc: { realPath: source.copy.realPath, hash: defHash(source.def) }, ...(off ? { adoptDefault: 'off' as const, repos } : {}) }
    )
    for (const t of targets) {
      const file = targetPath(c.paths, t, name)
      const short = this.tilde(file, home)
      for (const r of unsupported(def, t)) rec.plan.warnings.push(`${name} in ${short}: ${r}`)
      let cur: Record<string, unknown> | undefined
      try {
        cur = await readEntry(t, file, name)
      } catch (e) {
        rec.plan.warnings.push(`${short} non leggibile: ${(e as Error).message}`)
        continue
      }
      if (off && t === 'mcp-claude') {
        if (!cur) satisfied.push(t)
        else this.push(rec, { op: 'unlink', itemKey: req.key, target: t, path: file, detail: `Togli ${name} dai server utente di Claude (${short}): spento di default, resta solo nei progetti scelti`, auto: false, backup: true }, { fp: entryFp(cur), mcp: { t, name } })
        continue
      }
      const want = withDefault(def, t, off ? 'off' : undefined)
      if (cur && viewHash(fromTarget(t, cur), t) === viewHash(want, t)) {
        satisfied.push(t)
        continue
      }
      const state = off && t === 'mcp-codex' ? ', spento (enabled = false)' : ''
      this.push(
        rec,
        cur
          ? { op: 'replace', itemKey: req.key, target: t, path: file, detail: `In ${short}: sostituisci la voce ${name} con quella dell'archivio${state} (la precedente va nel backup)`, auto: false, backup: true }
          : { op: 'link', itemKey: req.key, target: t, path: file, detail: `Aggiungi ${name} a ${short}${state}`, auto: false, backup: false },
        { fp: entryFp(cur), mcp: { t, name } }
      )
    }
    if (!off) for (const s of srcs) if (s.kind === 'project') rec.plan.warnings.push(`${name}: resta anche la definizione nel ${s.copy.label} di ~/.claude.json, che lì ha la precedenza`)
    // Voci nei .mcp.json dei progetti: si tolgono dove l'archivio lo accende (o ovunque, se acceso per tutti).
    for (const s of srcs.filter((x) => x.kind === 'mcpjson')) {
      const file = s.copy.path
      const short = this.tilde(file, home)
      if (off && !repos.some((r) => samePath(r, s.project!))) {
        rec.plan.warnings.push(`${name}: resta nel ${short}, perché lì non si accende dall'archivio`)
        continue
      }
      await this.pushEdit(rec, {
        op: 'repo',
        itemKey: req.key,
        edit: { kind: 'json', file, keyPath: ['mcpServers', name], value: undefined },
        detail: `Togli ${name} da ${short}: lo fornisce l'archivio${s.copy.tracked ? ' (file versionato: modifica da committare)' : ''}`,
        auto: false
      })
      if (s.copy.tracked) rec.plan.warnings.push(`${short} è versionato in git: dopo l'applicazione committa la modifica, e chi usa il repo senza PolyContext avrà bisogno del server installato a parte`)
    }
    if (targets.includes('mcp-claude') && c.paths.orca.claudeHomes.length) {
      if (!off) rec.plan.warnings.push(`${name}: Orca·Claude lo riceve da ~/.claude.json al prossimo avvio di una sessione Orca`)
      else if (srcs.some((s) => s.kind === 'orca'))
        rec.plan.warnings.push(`${name}: Orca·Claude lo ha anche fra i server utente del suo profilo, e Orca non toglie le voci: nelle sessioni Orca resta acceso ovunque finché non lo togli lì`)
    }
    return off ? { kind: 'mcp', name, def, targets, repos } : undefined
  }

  planRealign(): Promise<SyncPlan> {
    return this.exclusive(async () => {
      const st = await this.computeStatus()
      return (await this.buildRealign(st, await this.opts.getPaths())).plan
    })
  }

  private async buildRealign(st: SyncStatus, paths: ResolvedPaths): Promise<PlanRecord> {
    const rec = this.newPlan('realign')
    const home = paths.home
    for (const item of st.items) {
      if (item.ssotMissing) {
        rec.plan.warnings.push(`${item.name}: manca nell'archivio. Recuperalo dalla cronologia git o smetti di gestirlo.`)
        continue
      }
      if (item.kind === 'mcp') {
        await this.realignMcp(rec, item, home)
        continue
      }
      for (const t of item.targets) {
        const p = t.path
        const short = this.tilde(p, home)
        const base = { itemKey: item.key, target: t.target, path: p }
        const fp = await fingerprint(p)
        switch (t.state) {
          case 'ok':
            break
          case 'off-default': {
            const o = await inspect(p)
            if (o.kind === 'link') this.push(rec, { ...base, op: 'unlink', detail: `Togli il collegamento globale ${short}: ${item.name} è spenta di default`, auto: true, backup: false }, { fp })
            else this.push(rec, { ...base, op: 'retire', detail: `Sposta nel backup la copia globale ${short}: ${item.name} è spenta di default`, auto: false, backup: true }, { fp })
            break
          }
          case 'missing':
            if (t.target === 'claude-md') this.push(rec, { ...base, op: 'stub', detail: `Crea ${short} con l'import dell'archivio`, auto: true, backup: false }, { fp })
            else this.push(rec, { ...base, op: 'link', detail: `Ricrea ${short} collegato all'archivio`, auto: true, backup: false }, { fp })
            break
          case 'no-import':
            this.push(rec, { ...base, op: 'stub', detail: `Aggiungi in cima a ${short} l'import dell'archivio`, auto: true, backup: true }, { fp })
            break
          case 'wrong-link':
            this.push(rec, { ...base, op: 'replace', detail: `${short}: ${t.detail}. Ricollega all'archivio`, auto: true, backup: false }, { fp })
            break
          case 'copy-same':
            this.push(rec, { ...base, op: 'replace', detail: `${short}: copia identica, sostituiscila con il collegamento`, auto: true, backup: true }, { fp })
            break
          case 'outdated':
            this.push(rec, { ...base, op: 'push', detail: `${short}: aggiorna dalla versione dell'archivio`, auto: true, backup: true }, { fp })
            break
          case 'external-edit':
            this.push(rec, { ...base, op: 'pull', detail: `${short} è stato modificato: porta la modifica nell'archivio e ricollega`, auto: true, backup: true }, { fp })
            break
          case 'conflict': {
            const group = `conflict:${item.key}:${t.target}`
            this.push(rec, { ...base, id: `${group}:push`, op: 'push', detail: `${short}: tieni la versione dell'archivio (la copia va nel backup)`, auto: false, backup: true }, { fp, group })
            const sameKind = !/al posto/.test(t.detail ?? '')
            if (sameKind)
              this.push(rec, { ...base, id: `${group}:pull`, op: 'pull', detail: `${short}: tieni questa versione (quella dell'archivio resta nella cronologia git)`, auto: false, backup: true }, { fp, group })
            break
          }
        }
      }
      for (const d of item.duplicates) {
        this.push(rec, { op: 'retire', itemKey: item.key, path: d, detail: `Sposta nel backup il doppione ${this.tilde(d, home)}: Codex caricherebbe la skill due volte`, auto: false, backup: true }, { fp: await fingerprint(d) })
      }
    }
    // Interruttori per repo: collegamenti mancanti (es. worktree nuovi), residui, valori cambiati a mano.
    const c = await this.ctx()
    const sc = this.scopeCtx(c)
    const covered: string[] = []
    for (const repo of Object.keys(c.manifest.repos)) {
      const { status, edits } = await analyzeRepo(sc, repo)
      covered.push(status.repo, ...status.worktrees)
      for (const e of edits) await this.pushEdit(rec, e)
    }
    for (const e of await claudeResidues(sc, covered)) await this.pushEdit(rec, e)
    return rec
  }

  /** fp: impronta attesa al momento di applicare, se diversa da quella di adesso (es. 'missing' dove il piano toglie prima la copia). */
  private async pushEdit(rec: PlanRecord, e: PlannedEdit, fp?: string): Promise<void> {
    const ed = e.edit
    const where = ed.kind === 'link' || ed.kind === 'unlink' ? ed.path : ed.file
    const sub =
      ed.kind === 'json'
        ? ed.keyPath.join('/')
        : ed.kind === 'jsonList'
          ? `${ed.keyPath.join('/')}/${ed.item}`
          : ed.kind === 'toml'
            ? ed.keys.join('/')
            : ed.kind === 'skillToggle'
              ? `skills/config/${ed.name}`
              : ''
    const id = `${e.op}:${e.itemKey}:${where}${sub ? `#${sub}` : ''}`
    if (rec.internals.has(id)) return
    // Rete di sicurezza: un'eccezione "per repo" non finisce mai in un file utente (il repo è la home o sta dentro ~/.claude, ~/.codex).
    const paths = await this.opts.getPaths()
    if (e.op === 'repo' && isUserFile(paths, where)) {
      const w = `${this.tilde(where, paths.home)}: è un file utente (la cartella è la home), qui non si scrivono eccezioni per repo`
      if (!rec.plan.warnings.includes(w)) rec.plan.warnings.push(w)
      return
    }
    this.push(rec, { id, op: e.op, itemKey: e.itemKey, path: where, detail: e.detail, auto: e.auto, backup: ed.kind !== 'link' && ed.kind !== 'unlink' }, { edit: ed, editFp: fp ?? (await editFp(ed)) })
  }

  private async realignMcp(rec: PlanRecord, item: ManagedItemStatus, home: string): Promise<void> {
    const name = item.name
    for (const t of item.targets) {
      const target = t.target as McpTargetId
      const short = this.tilde(t.path, home)
      const base = { itemKey: item.key, target, path: t.path }
      const int: Internal = { fp: entryFp(await readEntry(target, t.path, name).catch(() => undefined)), mcp: { t: target, name } }
      switch (t.state) {
        case 'off-default':
          this.push(rec, { ...base, op: 'unlink', detail: `Togli ${name} da ${short}: è spento di default, Claude lo riceve solo nei progetti che lo accendono`, auto: true, backup: true }, int)
          break
        case 'missing':
          this.push(rec, { ...base, op: 'link', detail: `Aggiungi ${name} a ${short}`, auto: true, backup: false }, int)
          break
        case 'outdated':
          this.push(rec, { ...base, op: 'push', detail: `${short}: aggiorna ${name} dalla versione dell'archivio`, auto: true, backup: true }, int)
          break
        case 'external-edit':
          this.push(rec, { ...base, op: 'pull', detail: `${name} è stato modificato in ${short}: porta la modifica nell'archivio e nelle altre app`, auto: true, backup: true }, int)
          break
        case 'conflict': {
          if (/non leggibile/.test(t.detail ?? '')) {
            rec.plan.warnings.push(`${name}: ${short} ${t.detail}`)
            break
          }
          const group = `conflict:${item.key}:${target}`
          this.push(rec, { ...base, id: `${group}:push`, op: 'push', detail: `${short}: tieni la versione di ${name} dell'archivio (quella attuale va nel backup)`, auto: false, backup: true }, { ...int, group })
          if (!/in chiaro/.test(t.detail ?? ''))
            this.push(rec, { ...base, id: `${group}:pull`, op: 'pull', detail: `${short}: tieni questa versione di ${name} e portala nelle altre app`, auto: false, backup: true }, { ...int, group })
          break
        }
        default:
          break
      }
    }
  }

  /**
   * Interruttori: cambia il default di un elemento o l'eccezione di un repo.
   * Il piano contiene la modifica del manifest e tutte le scritture che ne derivano (globali e nei repo).
   */
  planScope(changes: ScopeChange[]): Promise<SyncPlan> {
    return this.exclusive(async () => {
      const c = await this.ctx()
      const rec = this.newPlan('scope')
      const home = c.paths.home
      const prev = c.manifest
      const next = structuredClone(prev) as Manifest
      next.repos ??= {}
      const touched: string[] = []
      const lines: string[] = []
      const setOverride = (repo: string, key: string, value: ScopeChange['value']) => {
        const k = repoRulesKey(next, repo) ?? repo
        const r = (next.repos[k] ??= {})
        r.on = (r.on ?? []).filter((x) => x !== key)
        r.off = (r.off ?? []).filter((x) => x !== key)
        if (value === 'on') r.on.push(key)
        if (value === 'off') r.off.push(key)
        if (!touched.some((x) => samePath(x, k))) touched.push(k)
      }
      const orca: OrcaNote[] = []
      // Plugin: niente archivio, si scrive direttamente nei file del repo.
      const pluginChanges = changes.filter((ch) => ch.key.startsWith('plugin:'))
      if (pluginChanges.length) {
        const sc = this.scopeCtx(c)
        const installed = await installedPlugins(c.paths)
        for (const ch of pluginChanges) {
          const id = ch.key.slice('plugin:'.length)
          const p = installed.find((x) => x.id === id)
          if (!p) {
            rec.plan.warnings.push(`${id}: plugin non installato`)
            continue
          }
          if (!ch.repo) {
            // Default del plugin: a livello utente, nei file di Claude e Codex.
            const r = await pluginDefaultEdits(sc, p, ch.value, ch.app)
            for (const e of r.edits) await this.pushEdit(rec, e)
            rec.plan.warnings.push(...r.warnings)
            orca.push(...r.orca)
            continue
          }
          if (!(await isDir(ch.repo))) {
            rec.plan.warnings.push(`${ch.repo}: cartella non trovata`)
            continue
          }
          const layout = await gitLayout(ch.repo)
          const r = await pluginEdits(sc, layout, p, ch.value, ch.personal)
          for (const e of r.edits) await this.pushEdit(rec, e)
          rec.plan.warnings.push(...r.warnings)
          if (r.needTrust) {
            const t = await codexTrust(sc, layout)
            if (t.edit) await this.pushEdit(rec, t.edit)
            for (const n of t.notes) rec.plan.warnings.push(`${this.tilde(layout.project, home)}: ${n}`)
          }
        }
      }
      for (const ch of changes) {
        if (ch.key.startsWith('plugin:')) continue
        if (ch.key === CODEX_BUNDLED_KEY) {
          // Skill incluse con Codex: tutte insieme e solo per l'utente ([skills.bundled] in ~/.codex/config.toml).
          if (ch.repo) {
            rec.plan.warnings.push('Skill incluse con Codex: si accendono e spengono solo per l’utente, non per un repo')
            continue
          }
          const r = await bundledSkillsEdits(this.scopeCtx(c), ch.value)
          for (const e of r.edits) await this.pushEdit(rec, e)
          rec.plan.warnings.push(...r.warnings)
          orca.push(...r.orca)
          continue
        }
        let kind: 'skill' | 'mcp'
        let name: string
        try {
          ;({ kind, name } = splitKey(ch.key))
        } catch {
          rec.plan.warnings.push(`${ch.key}: chiave non valida`)
          continue
        }
        const entry = kind === 'skill' ? next.skills[name] : next.mcp[name]
        const what = kind === 'skill' ? `la skill ${name}` : `il server MCP ${name}`
        if (!entry && kind === 'skill' && ch.repo) {
          await this.planOutsideSkill(c, rec, name, ch.repo, ch.value)
          continue
        }
        if (!entry && kind === 'skill') {
          // Skill fuori dall'archivio, default per l'utente: skillOverrides di Claude, [[skills.config]] di Codex.
          const r = await userSkillEdits(this.scopeCtx(c), name, ch.value, ch.app)
          for (const e of r.edits) await this.pushEdit(rec, e)
          rec.plan.warnings.push(...r.warnings)
          orca.push(...r.orca)
          continue
        }
        if (!entry) {
          rec.plan.warnings.push(`${name}: non è gestito dall'archivio, adottalo prima`)
          continue
        }
        if (!ch.repo) {
          if (ch.value === 'inherit' || (entry.default ?? 'on') === ch.value) continue
          entry.default = ch.value
          lines.push(ch.value === 'on' ? `${what} acceso ovunque` : `${what} spento di default, acceso solo nei repo scelti`)
          if (kind === 'mcp' && ch.value === 'off' && (entry.targets as McpTargetId[]).includes('mcp-claude')) {
            for (const p of await claudeProjectsWith(this.scopeCtx(c), name)) {
              if (overrideOf(next, ch.key, p)) continue
              setOverride(p, ch.key, 'on')
              rec.plan.warnings.push(`${name} è già definito per ${this.tilde(p, home)} in ~/.claude.json: lì resta acceso (eccezione registrata)`)
            }
          }
          continue
        }
        if (!(await isDir(ch.repo))) {
          rec.plan.warnings.push(`${ch.repo}: cartella non trovata`)
          continue
        }
        const repo = (await gitLayout(ch.repo)).project
        if ((overrideOf(next, ch.key, repo) ?? 'inherit') === ch.value) continue
        setOverride(repo, ch.key, ch.value)
        lines.push(`${this.tilde(repo, home)}: ${name} ${ch.value === 'inherit' ? 'segue il default' : ch.value === 'on' ? 'acceso' : 'spento'}`)
      }
      // Copie di Orca (sola lettura) che non hanno ancora i nuovi default: un avviso per copia.
      if (rec.plan.actions.some((a) => a.op === 'user')) rec.plan.warnings.push(...orcaWarnings(orca))
      if (!lines.length) {
        if (!rec.plan.actions.length) rec.plan.warnings.push('Nessuna modifica da applicare')
        return rec.plan
      }
      const manifestPath = path.join(c.root, MANIFEST_FILE)
      this.push(rec, { op: 'scope', itemKey: 'scope', path: manifestPath, detail: `Registra nell'archivio: ${lines.join('; ')}`, auto: false, backup: false }, { manifest: next, manifestFp: await fingerprint(manifestPath) })

      // Default cambiati: collegamenti e voci globali.
      for (const [name, e] of Object.entries(next.skills)) {
        const was = prev.skills[name]?.default ?? 'on'
        const now = e.default ?? 'on'
        if (was === now) continue
        const ssot = path.join(c.root, 'skills', name)
        for (const t of e.targets) {
          const p = targetPath(c.paths, t, name)
          const o = await inspect(p)
          const short = this.tilde(p, home)
          if (now === 'off' && o.kind === 'link' && (await pointsTo(p, ssot)))
            this.push(rec, { op: 'unlink', itemKey: `skill:${name}`, target: t, path: p, detail: `Togli il collegamento globale ${short}: ${name} si accende solo nei repo scelti`, auto: false, backup: false }, { fp: await fingerprint(p) })
          else if (now === 'off' && o.kind !== 'missing') rec.plan.warnings.push(`${short} non è un collegamento all'archivio: resta com'è`)
          else if (now === 'on' && o.kind === 'missing')
            this.push(rec, { op: 'link', itemKey: `skill:${name}`, target: t, path: p, detail: `Ricrea ${short} collegato all'archivio: ${name} torna accesa ovunque`, auto: false, backup: false }, { fp: 'missing' })
        }
      }
      for (const [name, e] of Object.entries(next.mcp)) {
        const was = prev.mcp[name]?.default ?? 'on'
        const now = e.default ?? 'on'
        if (was === now) continue
        for (const t of e.targets) {
          const p = targetPath(c.paths, t, name)
          const cur = await readEntry(t, p, name).catch(() => undefined)
          const int: Internal = { fp: entryFp(cur), mcp: { t, name } }
          const short = this.tilde(p, home)
          if (t === 'mcp-claude') {
            if (now === 'off' && cur) this.push(rec, { op: 'unlink', itemKey: `mcp:${name}`, target: t, path: p, detail: `Togli ${name} dai server utente di Claude (${short}): resta solo nei progetti che lo accendono`, auto: false, backup: true }, int)
            if (now === 'on' && !cur) this.push(rec, { op: 'link', itemKey: `mcp:${name}`, target: t, path: p, detail: `Aggiungi ${name} ai server utente di Claude (${short})`, auto: false, backup: false }, int)
          } else {
            this.push(rec, { op: 'push', itemKey: `mcp:${name}`, target: t, path: p, detail: now === 'off' ? `Spegni ${name} per Codex a livello utente (enabled = false in ${short})` : `Accendi ${name} per Codex a livello utente (${short})`, auto: false, backup: true }, int)
          }
        }
      }

      // Repo: quelli con eccezioni (nuove o vecchie) ricevono le scritture del nuovo stato.
      const sc = this.scopeCtx(c, next)
      const covered: string[] = []
      const repos: string[] = []
      for (const r of [...Object.keys(next.repos), ...touched]) if (!repos.some((x) => samePath(x, r))) repos.push(r)
      for (const r of repos) {
        const { status, edits } = await analyzeRepo(sc, r, prev)
        covered.push(status.repo, ...status.worktrees)
        for (const e of edits) await this.pushEdit(rec, e)
        for (const n of status.notes) rec.plan.warnings.push(`${this.tilde(status.repo, home)}: ${n}`)
        for (const i of status.items.filter((x) => changes.some((ch) => ch.key === x.key)))
          for (const a of i.apps)
            if (a.state === 'unsupported' || a.state === 'conflict') rec.plan.warnings.push(`${this.tilde(status.repo, home)}: ${i.name} (${a.app === 'claude' ? 'Claude' : 'Codex'}) ${a.detail}`)
      }
      for (const e of await claudeResidues(sc, covered)) await this.pushEdit(rec, e)
      return rec.plan
    })
  }

  /**
   * Skill fuori dall'archivio in un repo: per Claude skillOverrides nei settings del repo (come i plugin).
   * Codex non ha un interruttore per repo per le skill: resta accesa, il piano lo dice.
   * Le skill dei plugin non si spengono così (skillOverrides non vale per loro): passano dal plugin.
   */
  private async planOutsideSkill(c: Ctx, rec: PlanRecord, name: string, repo: string, value: ScopeValue): Promise<void> {
    if (!(await isDir(repo))) {
      rec.plan.warnings.push(`${repo}: cartella non trovata`)
      return
    }
    const sc = this.scopeCtx(c)
    const layout = await gitLayout(repo)
    const want = value === 'inherit' ? undefined : value
    for (const dir of layout.dirs)
      for (const e of await claudeSettingEdits(sc, layout, dir, { itemKey: `skill:${name}`, keyPath: ['skillOverrides', name], pick: pickString, want, text: skillText(name) })) await this.pushEdit(rec, e)
    if (want === 'off') {
      const codexDirs = [path.join(c.paths.codex.home, 'skills'), path.join(c.paths.codex.home, 'skills', '.system'), c.paths.codex.agentsSkills]
      for (const d of codexDirs)
        if ((await inspect(path.join(d, name))).kind !== 'missing') {
          rec.plan.warnings.push(`${name}: per Codex resta accesa, perché Codex non ha un interruttore per repo per le skill (serve una skill dell'archivio spenta di default)`)
          break
        }
    }
    if (want === 'on' && (await readSkillToggle(path.join(c.paths.codex.home, 'config.toml'), name).catch(() => undefined)) === false)
      rec.plan.warnings.push(`${name}: per Codex resta spenta, perché [[skills.config]] in ~/.codex/config.toml la spegne per l'utente in tutti i repo`)
  }

  planUnmanage(keys: string[]): Promise<SyncPlan> {
    return this.exclusive(async () => {
      const c = await this.ctx()
      const rec = this.newPlan('unmanage')
      for (const key of keys) {
        const { kind, name } = parseKey(key)
        if (kind === 'mcp') {
          const m = c.manifest.mcp[name]
          if (!m) continue
          const where = m.targets.map((t) => this.tilde(targetPath(c.paths, t, name), c.paths.home)).join(', ')
          this.push(rec, {
            op: 'unmanage',
            itemKey: key,
            path: mcpFile(c.root, name),
            detail: `Smetti di gestire il server MCP ${name}: le voci in ${where} restano come sono, l'archivio pure`,
            auto: false,
            backup: false
          })
          continue
        }
        const entry = kind === 'skill' ? c.manifest.skills[name] : c.manifest.instructions[name]
        if (!entry) continue
        const where = entry.targets.map((t) => this.tilde(targetPath(c.paths, t, name), c.paths.home)).join(', ')
        this.push(rec, {
          op: 'unmanage',
          itemKey: key,
          path: kind === 'skill' ? path.join(c.root, 'skills', name) : path.join(c.root, entry && 'file' in entry ? entry.file : INSTR_FILE),
          detail: `Smetti di gestire ${kind === 'skill' ? `la skill ${name}` : 'le istruzioni globali'}: i collegamenti (${where}) diventano copie normali, l'archivio resta com'è`,
          auto: false,
          backup: false
        })
        if (kind === 'instructions' && entry.targets.includes('claude-md' as never))
          rec.plan.warnings.push("CLAUDE.md continua a importare il file dell'archivio: toglilo a mano se non serve più")
      }
      return rec.plan
    })
  }

  /**
   * Disinstallazione di plugin di Claude Code, una operazione per installazione (scope e progetto).
   * Applicarla avvia `claude plugin uninstall <id> --scope <scope> --keep-data`: è l'unico piano che avvia un processo.
   * Prima i file che il comando cambia (settings dello scope, installed_plugins.json) vanno copiati nel backup;
   * il ripristino li rimette e toglie .orphaned_at dalla cartella in cache, se l'ha scritto il comando.
   */
  planUninstall(reqs: UninstallRequest[]): Promise<SyncPlan> {
    return this.exclusive(async () => {
      const c = await this.ctx()
      const home = c.paths.home
      const rec = this.newPlan('uninstall')
      let all: ClaudeInstallation[]
      try {
        all = await claudeInstallations(c.paths)
      } catch (e) {
        rec.plan.warnings.push(`installed_plugins.json non leggibile: ${(e as Error).message}`)
        return rec.plan
      }
      const codex = new Set((await installedPlugins(c.paths).catch(() => [])).filter((p) => p.codex !== undefined).map((p) => p.id))
      const chosen: ClaudeInstallation[] = []
      for (const r of reqs) {
        const found = all.filter((i) => i.id === r.id && (!r.scope || i.scope === r.scope) && (!r.project || (!!i.projectPath && samePath(i.projectPath, r.project))))
        if (!found.length) {
          const where = r.scope ? ` (scope ${r.scope}${r.project ? `, ${this.tilde(r.project, home)}` : ''})` : ''
          rec.plan.warnings.push(
            all.some((i) => i.id === r.id)
              ? `${r.id} non è installato per Claude${where}`
              : codex.has(r.id)
                ? `${r.id} è un plugin di Codex: PolyContext disinstalla solo i plugin di Claude`
                : `${r.id} non è installato per Claude`
          )
          continue
        }
        for (const i of found) if (!chosen.some((x) => sameInstall(x, i))) chosen.push(i)
      }
      const pluginsFile = installedPluginsFile(c.paths)
      for (const i of chosen) {
        const settings = scopeSettingsFile(c.paths, i)
        if (!settings) {
          rec.plan.warnings.push(`${i.id}: installazione di progetto senza cartella del progetto in installed_plugins.json`)
          continue
        }
        const cwd = i.scope === 'user' ? home : i.projectPath!
        if (!(await isDir(cwd))) {
          rec.plan.warnings.push(`${i.id}: la cartella del progetto ${this.tilde(cwd, home)} non c'è più`)
          continue
        }
        const files = [settings, pluginsFile]
        const kept = (await Promise.all(files.map(async (f) => ((await exists(f)) ? this.tilde(f, home) : undefined)))).filter(Boolean)
        const where = i.scope === 'user' ? SCOPE_LABEL.user : `${SCOPE_LABEL[i.scope]}: ${this.tilde(i.projectPath!, home)}`
        this.push(
          rec,
          {
            id: `uninstall:${i.id}:${i.scope}:${i.projectPath ?? ''}`,
            op: 'uninstall',
            itemKey: `plugin:${i.id}`,
            path: settings,
            detail: `Disinstalla il plugin ${i.id}${i.version ? ` ${i.version}` : ''} da Claude (${where}) con claude plugin uninstall --scope ${i.scope} --keep-data. Prima copia nel backup ${kept.join(' e ')}`,
            auto: false,
            backup: true
          },
          { uninstall: { inst: i, files, cwd } }
        )
        if (i.scope === 'project') rec.plan.warnings.push(`${this.tilde(settings, home)} è il file condiviso del progetto: la modifica arriva ai colleghi quando la committi`)
      }
      if (!rec.plan.actions.length) return rec.plan
      const ids = [...new Set(chosen.map((i) => i.id))]
      for (const id of ids)
        if (all.filter((i) => i.id === id).every((i) => chosen.some((x) => sameInstall(x, i))))
          rec.plan.warnings.push(
            `${id}: è l'ultima installazione. Claude Code cancella anche le opzioni e i segreti salvati del plugin, che il ripristino non rimette; i dati in ~/.claude/plugins/data restano (--keep-data). La cartella della versione resta in cache per 14 giorni, poi Claude Code la cancella: dopo, per tornare indietro serve reinstallarlo`
          )
      rec.plan.warnings.push(
        "Applicare avvia Claude Code, una volta per operazione (claude plugin uninstall). Vale anche per Orca·Claude, che usa la stessa cartella dei plugin. Se Claude Code è aperto, il plugin resta caricato fino alla prossima sessione"
      )
      return rec.plan
    })
  }

  /**
   * Piano per ~/polycontext/rules.yaml (le regole dei suggerimenti): una sola operazione che scrive il file intero,
   * dopo averne messo la versione attuale nel backup. Le regole proposte si validano qui: se non vanno, nessuna
   * operazione e l'errore negli avvisi. effect descrive cosa cambierebbe nei suggerimenti (lo calcola il service).
   */
  planRules(change: RulesChange, effect?: (before: Rule[], after: Rule[], names: string[]) => Promise<string[]>): Promise<SyncPlan> {
    return this.exclusive(async () => {
      const c = await this.ctx()
      const home = c.paths.home
      const rec = this.newPlan('rules')
      const info = await loadRules(c.root)
      const file = path.join(c.root, RULES_FILE)
      const shown = this.tilde(file, home)
      if (info.error) rec.plan.warnings.push(`${shown} attuale non è valido (${info.error}): si riparte dalla regola predefinita e il file di adesso va nel backup`)
      const ed = editRules(info.rules, change)
      if (ed.missing.length) rec.plan.warnings.push(`Regole non trovate: ${[...new Set(ed.missing)].join(', ')}`)
      if (!ed.added.length && !ed.changed.length && !ed.removed.length && !ed.reordered && !info.error) return rec.plan
      let rules: Rule[]
      try {
        rules = parseRules(rulesYaml(ed.rules))
      } catch (e) {
        rec.plan.warnings.push(`Le regole proposte non sono valide: ${(e as Error).message}`)
        return rec.plan
      }
      if (!rules.length) {
        rec.plan.warnings.push('Senza regole il file non sarebbe valido e varrebbe la regola predefinita: tienine almeno una')
        return rec.plan
      }
      const text = rulesYaml(rules)
      const q = (l: string[]) => l.map((n) => `«${n}»`).join(', ')
      const what = [
        ed.added.length && `aggiunge ${q(ed.added)}`,
        ed.changed.length && `cambia ${q(ed.changed)}`,
        ed.removed.length && `toglie ${q(ed.removed)}`,
        ed.reordered && `ordine: ${q(rules.map((r) => r.name))}`
      ].filter(Boolean)
      this.push(
        rec,
        {
          id: `rules:${RULES_FILE}`,
          op: 'rules',
          itemKey: 'rules',
          path: file,
          detail: `${info.exists ? 'Riscrivi' : 'Crea'} ${shown}: ${what.join('; ') || 'riscrive il file non valido'}${info.exists ? '. La versione attuale va nel backup' : ''}`,
          auto: false,
          backup: info.exists,
          preview: text
        },
        { fp: await fingerprint(file), rulesText: text }
      )
      if (!info.exists) rec.plan.warnings.push(`${shown} non c'è: finora valeva la regola predefinita «${info.rules.map((r) => r.name).join('», «')}», che resta solo se è fra quelle proposte`)
      if (effect) rec.plan.notes = await effect(info.rules, rules, [...ed.added, ...ed.changed]).catch((e) => [`Effetto sui suggerimenti non calcolato: ${(e as Error).message}`])
      return rec.plan
    })
  }

  planRestore(backupId: string): Promise<SyncPlan> {
    return this.exclusive(async () => {
      const b = await readBackup(this.backupsRoot, backupId)
      const rec = this.newPlan('restore')
      if (!b) {
        rec.plan.warnings.push('Backup non trovato')
        return rec.plan
      }
      const home = (await this.opts.getPaths()).home
      for (const [i, e] of b.entries.entries()) {
        if (e.kind === 'value') {
          const prevValue = await this.backupMcpEntry(b.dir, e.stored)
          const edit: RepoEdit =
            e.format === 'toml'
              ? { kind: 'toml', file: e.originalPath, keys: e.keyPath as [string, string], value: prevValue }
              : e.format === 'toml-skill'
                ? { kind: 'skillToggle', file: e.originalPath, name: e.keyPath?.[2] ?? '', enabled: typeof prevValue === 'boolean' ? prevValue : undefined }
                : { kind: 'json', file: e.originalPath, keyPath: e.keyPath ?? [], value: prevValue }
          this.push(
            rec,
            {
              id: `restore:${b.id}:${i}`,
              op: 'restore',
              itemKey: '',
              path: e.originalPath,
              detail: `Rimetti ${(e.keyPath ?? []).join(' › ')} in ${this.tilde(e.originalPath, home)} com'era${prevValue === undefined ? ' (prima non c’era)' : ''}`,
              auto: false,
              backup: true
            },
            { backupId: b.id, entryIndex: i, edit, editFp: await editFp(edit) }
          )
          continue
        }
        if (e.kind === 'absent') {
          // Un file che prima non c'era: si toglie. .orphaned_at è il segno scritto da una disinstallazione di plugin.
          const dir = path.dirname(e.originalPath)
          const orphan = path.basename(e.originalPath) === '.orphaned_at'
          if (orphan && !(await isDir(dir))) rec.plan.warnings.push(`${this.tilde(dir, home)} non c'è più: Claude Code l'ha già cancellata, per riavere il plugin va reinstallato`)
          else if (await exists(e.originalPath))
            this.push(
              rec,
              {
                id: `restore:${b.id}:${i}`,
                op: 'restore',
                itemKey: '',
                path: e.originalPath,
                detail: orphan
                  ? `Togli .orphaned_at da ${this.tilde(dir, home)}: Claude Code non cancella più la cartella del plugin`
                  : `Togli ${this.tilde(e.originalPath, home)}: prima non c'era (ciò che c'è ora va in un nuovo backup)`,
                auto: false,
                backup: !orphan
              },
              { backupId: b.id, entryIndex: i, fp: await fingerprint(e.originalPath) }
            )
          continue
        }
        if (e.kind === 'mcp') {
          const prev = await this.backupMcpEntry(b.dir, e.stored)
          const t = e.mcpTarget!
          this.push(
            rec,
            {
              id: `restore:${b.id}:${i}`,
              op: 'restore',
              itemKey: `mcp:${e.mcpName}`,
              path: e.originalPath,
              detail:
                prev === undefined
                  ? `Togli ${e.mcpName} da ${this.tilde(e.originalPath, home)} (prima non c'era) e smetti di sincronizzarlo lì`
                  : `Rimetti in ${this.tilde(e.originalPath, home)} la voce ${e.mcpName} com'era e smetti di sincronizzarla lì`,
              auto: false,
              backup: true
            },
            { backupId: b.id, entryIndex: i, fp: entryFp(await readEntry(t, e.originalPath, e.mcpName!).catch(() => undefined)), mcp: { t, name: e.mcpName! } }
          )
          continue
        }
        const occ = await inspect(e.originalPath)
        const what = e.kind === 'link' ? `il link verso ${this.tilde(e.linkTarget ?? '?', home)}` : e.kind === 'dir' ? 'la cartella' : 'il file'
        this.push(
          rec,
          {
            id: `restore:${b.id}:${i}`,
            op: 'restore',
            itemKey: '',
            path: e.originalPath,
            detail: `Rimetti in ${this.tilde(e.originalPath, home)} ${what}${occ.kind !== 'missing' ? ' (ciò che c’è ora va in un nuovo backup)' : ''}`,
            auto: false,
            backup: occ.kind !== 'missing' && occ.kind !== 'link'
          },
          { backupId: b.id, entryIndex: i, fp: await fingerprint(e.originalPath) }
        )
      }
      return rec.plan
    })
  }

  // ---------------- Applicazione ----------------

  apply(planId: string, actionIds: string[]): Promise<SyncApplyResult> {
    return this.exclusive(async () => {
      const rec = this.plans.get(planId)
      if (!rec) throw new Error("Anteprima scaduta: rigenerala prima di applicare")
      this.plans.delete(planId)
      const res = await this.applyRecord(rec, new Set(actionIds), 'utente')
      await this.restartWatcher()
      return res
    })
  }

  private async applyRecord(rec: PlanRecord, ids: Set<string>, source: Source): Promise<SyncApplyResult> {
    const result: SyncApplyResult = { applied: 0, skipped: [], failed: [], committed: false }
    const c = await this.ctx()
    const label = { adopt: 'adozione', realign: 'riallineamento', unmanage: 'fine gestione', restore: 'ripristino backup', scope: 'interruttori per repo', uninstall: 'disinstallazione plugin', rules: 'regole dei suggerimenti' }[rec.plan.kind]
    if (rec.plan.kind === 'scope' && rec.plan.actions.some((a) => a.op === 'scope') && !rec.plan.actions.some((a) => a.op === 'scope' && ids.has(a.id)))
      throw new Error("Serve anche la modifica dell'archivio: senza, il riallineamento annullerebbe le altre")
    if (rec.plan.kind === 'adopt') await ensureArchive(c.root)
    this.applying = true
    this.emit('status', { ...(this.last ?? (await this.computeStatus())), busy: true })
    const session = new BackupSession(this.backupsRoot, `${label}${source === 'utente' ? '' : ` (${source})`}`)
    const logs: SyncLogEntry[] = []
    const appliedTargets = new Map<string, Set<SyncTargetId>>()
    const groupsDone = new Set<string>()
    try {
      // Fotografia dell'archivio prima di toccarlo.
      await commitAll(c.root, 'PolyContext: modifiche nell’archivio prima di applicare un piano').catch(() => false)
      const actions = rec.plan.actions.filter((a) => ids.has(a.id)).sort((a, b) => OP_ORDER[a.op] - OP_ORDER[b.op])
      for (const a of actions) {
        const int = rec.internals.get(a.id) ?? {}
        const entry: SyncLogEntry = { at: new Date().toISOString(), source, op: a.op, itemKey: a.itemKey, path: a.path, ok: true, detail: a.detail }
        try {
          if (int.group) {
            if (groupsDone.has(int.group)) {
              result.skipped.push({ id: a.id, reason: 'scelta alternativa già applicata' })
              continue
            }
            groupsDone.add(int.group)
          }
          // Adozione: eccezioni nei progetti e copie da togliere hanno senso solo se l'elemento entra davvero nell'archivio.
          if (rec.plan.kind === 'adopt' && (a.op === 'repo' || a.op === 'trust' || a.op === 'retire')) {
            const ok = (x: SyncAction) => x.op === 'adopt' && !result.failed.some((f) => f.id === x.id) && !result.skipped.some((k) => k.id === x.id)
            if (!actions.some((x) => ok(x) && (x.itemKey === a.itemKey || (a.op === 'trust' && !!rec.internals.get(x.id)?.repos?.length)))) {
              result.skipped.push({ id: a.id, reason: "serve anche l'adozione nell'archivio" })
              continue
            }
          }
          const stale = await this.isStale(c, a, int)
          if (stale) {
            result.skipped.push({ id: a.id, reason: stale })
            continue
          }
          await this.execute(c, a, int, session)
          if (a.target) {
            const s = appliedTargets.get(a.itemKey) ?? new Set()
            s.add(a.target)
            appliedTargets.set(a.itemKey, s)
          }
          result.applied++
        } catch (e) {
          entry.ok = false
          entry.detail = `${a.detail} — errore: ${(e as Error).message}`
          result.failed.push({ id: a.id, error: (e as Error).message })
        }
        if (session.used) entry.backupId = session.id
        logs.push(entry)
      }
      // Il manifest elenca solo le destinazioni realmente collegate.
      for (const a of actions.filter((x) => x.op === 'adopt')) {
        const int = rec.internals.get(a.id)!
        if (result.failed.some((f) => f.id === a.id) || result.skipped.some((s) => s.id === a.id)) continue
        const { kind, name } = parseKey(a.itemKey)
        const done = appliedTargets.get(a.itemKey) ?? new Set()
        const targets = (int.targets ?? []).filter((t) => done.has(t) || int.satisfied?.includes(t))
        if (kind === 'skill' || kind === 'mcp') {
          const dflt = int.adoptDefault ? { default: int.adoptDefault } : {}
          if (kind === 'skill') c.manifest.skills[name] = { targets: targets as SkillTargetId[], ...dflt }
          else c.manifest.mcp[name] = { targets: targets as McpTargetId[], ...dflt }
          for (const r of int.repos ?? []) {
            c.manifest.repos ??= {}
            const k = repoRulesKey(c.manifest, r) ?? r
            const rules = (c.manifest.repos[k] ??= {})
            rules.on = [...(rules.on ?? []).filter((x) => x !== a.itemKey), a.itemKey]
            rules.off = (rules.off ?? []).filter((x) => x !== a.itemKey)
          }
        }
        else c.manifest.instructions[name] = { file: INSTR_FILE, targets: targets as InstructionsTargetId[] }
      }
      // Senza archivio (piani di soli plugin o default per l'utente, e il loro ripristino) non c'è un manifest da salvare.
      if (
        actions.some((a) => a.op === 'adopt' || a.op === 'unmanage' || a.op === 'restore' || (a.op === 'scope' && !result.failed.some((f) => f.id === a.id) && !result.skipped.some((x) => x.id === a.id))) &&
        (await isDir(c.root))
      )
        await saveManifest(c.root, c.manifest)
      if (session.used) result.backupId = session.id
      const summary = actions
        .filter((a) => !result.failed.some((f) => f.id === a.id) && !result.skipped.some((s) => s.id === a.id))
        .map((a) => `- ${a.detail}`)
      // Un piano di soli plugin scrive nei repo e può girare senza archivio: niente commit in quel caso.
      if (summary.length && (await isDir(c.root))) {
        try {
          result.committed = await commitAll(c.root, `PolyContext: ${label}${source === 'utente' ? '' : ` automatico (${source})`}\n\n${summary.join('\n')}`)
          if (result.committed) logs.push({ at: new Date().toISOString(), source, op: 'commit', itemKey: '', path: c.root, ok: true, detail: `Commit nell'archivio: ${label}` })
        } catch (e) {
          logs.push({ at: new Date().toISOString(), source, op: 'commit', itemKey: '', path: c.root, ok: false, detail: `Commit non riuscito: ${(e as Error).message}` })
        }
      }
    } finally {
      this.applying = false
      await this.log.append(logs)
    }
    await this.computeAndEmit()
    return result
  }

  private async isStale(c: Ctx, a: SyncAction, int: Internal): Promise<string | undefined> {
    if (int.uninstall) {
      const now = await claudeInstallations(c.paths).catch(() => undefined)
      if (!now) return 'installed_plugins.json non è più leggibile'
      return now.some((i) => sameInstall(i, int.uninstall!.inst)) ? undefined : 'il plugin non è più installato in quello scope'
    }
    if (int.manifestFp !== undefined) return (await fingerprint(path.join(c.root, MANIFEST_FILE))) !== int.manifestFp ? 'l’archivio è cambiato dopo l’anteprima' : undefined
    if (int.edit) return (await editFp(int.edit)) !== int.editFp ? 'il valore è cambiato dopo l’anteprima' : undefined
    if (int.mcpSrc) {
      const name = parseKey(a.itemKey).name
      const src = (await this.mcpSources(c)).get(name)?.find((s) => s.copy.realPath === int.mcpSrc!.realPath)
      if (!src || defHash(src.def) !== int.mcpSrc.hash) return 'la definizione sorgente è cambiata dopo l’anteprima'
      return undefined
    }
    if (int.mcp) {
      const cur = await readEntry(int.mcp.t, a.path, int.mcp.name).catch(() => undefined)
      return entryFp(cur) !== int.fp ? 'la voce è cambiata dopo l’anteprima' : undefined
    }
    if (int.sourceFp !== undefined && int.source && (await fingerprint(int.source)) !== int.sourceFp) return 'la sorgente è cambiata dopo l’anteprima'
    if (int.fp !== undefined && (await fingerprint(a.path)) !== int.fp) return 'il percorso è cambiato dopo l’anteprima'
    return undefined
  }

  private ssotOf(c: Ctx, key: string): { kind: SyncItemKind; name: string; ssot: string } {
    const { kind, name } = parseKey(key)
    const ssot = kind === 'skill' ? path.join(c.root, 'skills', name) : path.join(c.root, c.manifest.instructions[name]?.file ?? INSTR_FILE)
    return { kind, name, ssot }
  }

  private async recordTarget(key: string, t: SyncTargetId, mode: LinkMode, ssot: string): Promise<void> {
    const rec = (this.state.items[key] ??= { targets: {} })
    const h = await itemHash(ssot)
    rec.ssotHash = h
    rec.targets[t] = { hash: mode === 'import' ? '' : h, mode }
  }

  private async linkTarget(c: Ctx, key: string, t: SyncTargetId, p: string): Promise<void> {
    const { kind, ssot } = this.ssotOf(c, key)
    if ((await inspect(ssot)).kind === 'missing') throw new Error("l'elemento non è nell'archivio")
    const mode = kind === 'skill' ? await linkDir(ssot, p) : await linkFile(ssot, p)
    await this.recordTarget(key, t, mode, ssot)
  }

  private async execute(c: Ctx, a: SyncAction, int: Internal, session: BackupSession): Promise<void> {
    if (a.op === 'scope') {
      c.manifest = int.manifest!
      return
    }
    if (a.op === 'repo' || a.op === 'trust' || a.op === 'user' || (a.op === 'restore' && int.edit)) return executeEdit(int.edit!, session)
    if (a.itemKey.startsWith('mcp:') && a.op !== 'restore') return this.executeMcp(c, a, int, session)
    if (a.op === 'uninstall') return this.executeUninstall(c, int.uninstall!, session)
    if (a.op === 'rules') {
      if ((await inspect(a.path)).kind === 'missing') await session.keepAbsent(a.path)
      else await session.stash(a.path)
      await fs.mkdir(path.dirname(a.path), { recursive: true })
      await fs.writeFile(a.path, int.rulesText!)
      return
    }
    switch (a.op) {
      case 'unlink': {
        await session.stash(a.path)
        const rec = this.state.items[a.itemKey]
        if (rec && a.target) delete rec.targets[a.target]
        return
      }
      case 'adopt': {
        await session.stash(a.path)
        await copyItem(int.source!, a.path)
        this.state.items[a.itemKey] = { ssotHash: await itemHash(a.path), targets: {} }
        return
      }
      case 'link':
        return this.linkTarget(c, a.itemKey, a.target!, a.path)
      case 'replace':
      case 'push':
        await session.stash(a.path)
        return this.linkTarget(c, a.itemKey, a.target!, a.path)
      case 'pull': {
        const { ssot } = this.ssotOf(c, a.itemKey)
        const tmp = `${ssot}.polycontext-new`
        await fs.rm(tmp, { recursive: true, force: true })
        await copyItem(a.path, tmp)
        await session.stash(ssot)
        await move(tmp, ssot)
        await session.stash(a.path)
        return this.linkTarget(c, a.itemKey, a.target!, a.path)
      }
      case 'stub': {
        const { ssot } = this.ssotOf(c, a.itemKey)
        const ref = this.importRef(c.paths.home, ssot)
        const codexPath = targetPath(c.paths, 'codex-agents', 'global')
        const old = int.replaceAll ? '' : ((await readText(a.path)) ?? '')
        const managedCodex = c.manifest.instructions.global?.targets.includes('codex-agents') ?? true
        // L'import di ~/.codex/AGENTS.md diventerebbe un doppione quando anche quel file è collegato all'archivio.
        const kept = old.split(/\r?\n/).filter((l) => {
          const m = /^\s*@(\S+)\s*$/.exec(l)
          if (!m) return true
          const abs = path.resolve(path.dirname(a.path), expandHome(m[1], c.paths.home))
          return !(samePath(abs, ssot) || (managedCodex && samePath(abs, codexPath)))
        })
        const text = [ref, ...kept].join('\n').replace(/\n{3,}/g, '\n\n').replace(/\n*$/, '\n')
        await session.stash(a.path)
        await fs.mkdir(path.dirname(a.path), { recursive: true })
        await fs.writeFile(a.path, text)
        await this.recordTarget(a.itemKey, a.target!, 'import', ssot)
        return
      }
      case 'retire':
        await session.stash(a.path)
        return
      case 'unmanage': {
        const { kind, name, ssot } = this.ssotOf(c, a.itemKey)
        const entry = kind === 'skill' ? c.manifest.skills[name] : c.manifest.instructions[name]
        for (const t of entry?.targets ?? []) {
          if (t === 'claude-md') continue
          const p = targetPath(c.paths, t, name)
          const o = await inspect(p)
          if (o.kind === 'link' && (await pointsTo(p, ssot))) {
            await removeLink(p)
            await copyItem(ssot, p)
          } else if (o.kind === 'file' && (await isHardlinkOf(p, ssot))) {
            // Spezza l'hardlink: da qui in poi è un file indipendente.
            const tmp = `${p}.polycontext-copy`
            await fs.copyFile(ssot, tmp)
            await fs.rm(p)
            await fs.rename(tmp, p)
          }
        }
        if (kind === 'skill') delete c.manifest.skills[name]
        else delete c.manifest.instructions[name]
        delete this.state.items[a.itemKey]
        return
      }
      case 'restore': {
        const b = await readBackup(this.backupsRoot, int.backupId!)
        const e = b?.entries[int.entryIndex!]
        if (!b || !e) throw new Error('voce di backup non trovata')
        if (e.kind === 'absent') {
          if (path.basename(e.originalPath) === '.orphaned_at') await fs.rm(e.originalPath, { force: true })
          else await session.stash(e.originalPath)
          return
        }
        if (e.kind === 'mcp') {
          const t = e.mcpTarget!
          const name = e.mcpName!
          await session.keepMcpEntry(e.originalPath, t, name, await readEntry(t, e.originalPath, name))
          await writeEntry(t, e.originalPath, name, await this.backupMcpEntry(b.dir, e.stored))
          const m = c.manifest.mcp[name]
          if (m) {
            m.targets = m.targets.filter((x) => x !== t)
            if (!m.targets.length) delete c.manifest.mcp[name]
          }
          return
        }
        const occ = await inspect(e.originalPath)
        if (occ.kind === 'link') await removeLink(e.originalPath)
        else if (occ.kind !== 'missing') await session.stash(e.originalPath)
        if (e.kind === 'link') {
          const isDirTarget = await isDir(e.linkTarget ?? '')
          await fs.mkdir(path.dirname(e.originalPath), { recursive: true })
          await fs.symlink(e.linkTarget!, e.originalPath, isDirTarget ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file')
        } else {
          await move(path.join(b.dir, e.stored!), e.originalPath)
        }
        // La destinazione ripristinata esce dalla gestione: altrimenti il riallineamento la ricollegherebbe subito.
        for (const [name, s] of Object.entries(c.manifest.skills)) {
          s.targets = s.targets.filter((t) => !samePath(targetPath(c.paths, t, name), e.originalPath))
          if (!s.targets.length) delete c.manifest.skills[name]
        }
        for (const [name, s] of Object.entries(c.manifest.instructions)) {
          s.targets = s.targets.filter((t) => !samePath(targetPath(c.paths, t, name), e.originalPath))
          if (!s.targets.length) delete c.manifest.instructions[name]
        }
        return
      }
    }
  }

  /** Il comando di Claude Code, dopo aver messo nel backup quello che cambia. Poi si verifica che l'installazione non ci sia più. */
  private async executeUninstall(c: Ctx, u: NonNullable<Internal['uninstall']>, session: BackupSession): Promise<void> {
    const run = this.opts.runClaude
    if (!run) throw new Error('Claude Code non è disponibile in questa app')
    for (const f of u.files) await session.keepCopy(f)
    if (u.inst.installPath && (await isDir(u.inst.installPath))) {
      const mark = path.join(u.inst.installPath, '.orphaned_at')
      if (!(await exists(mark))) await session.keepAbsent(mark)
    }
    const r = await run(['plugin', 'uninstall', u.inst.id, '--scope', u.inst.scope, '--keep-data'], u.cwd)
    const out = r.out.replace(/\s+/g, ' ').trim().slice(-600)
    if (!r.ok) throw new Error(`claude plugin uninstall non è riuscito${out ? `: ${out}` : ''}`)
    const left = await claudeInstallations(c.paths).catch(() => undefined)
    if (left?.some((i) => sameInstall(i, u.inst))) throw new Error(`il comando è terminato ma ${u.inst.id} risulta ancora installato${out ? `: ${out}` : ''}`)
  }

  private async backupMcpEntry(dir: string, stored?: string): Promise<Record<string, unknown> | undefined> {
    if (!stored) return undefined
    const v = JSON.parse(await fs.readFile(path.join(dir, stored), 'utf8')) as Record<string, unknown> | null
    return v ?? undefined
  }

  /** def è la versione dell'archivio; nella destinazione si scrive quella con il default applicato (Codex: enabled). */
  private recordMcp(key: string, t: McpTargetId, def: McpDef, dflt?: ItemDefault): void {
    const rec = (this.state.items[key] ??= { targets: {} })
    rec.ssotHash = defHash(def)
    rec.targets[t] = { hash: viewHash(withDefault(def, t, dflt), t), base: rec.ssotHash }
  }

  private async executeMcp(c: Ctx, a: SyncAction, int: Internal, session: BackupSession): Promise<void> {
    const { name } = parseKey(a.itemKey)
    const ssot = mcpFile(c.root, name)
    switch (a.op) {
      case 'adopt': {
        await session.stash(ssot)
        await writeDef(ssot, int.mcpDef!)
        this.state.items[a.itemKey] = { ssotHash: defHash(int.mcpDef!), targets: {} }
        // Provvisorio, perché link e replace scrivano già con il default (Codex enabled = false); il manifest definitivo lo scrive applyRecord.
        if (int.adoptDefault) c.manifest.mcp[name] = { targets: (int.targets ?? []) as McpTargetId[], default: int.adoptDefault }
        return
      }
      case 'link':
      case 'replace':
      case 'push': {
        const def = await readDef(ssot)
        if (!def) throw new Error("il server non è nell'archivio")
        const t = a.target as McpTargetId
        const dflt = c.manifest.mcp[name]?.default
        await session.keepMcpEntry(a.path, t, name, await readEntry(t, a.path, name))
        await writeEntry(t, a.path, name, toTarget(t, withDefault(def, t, dflt)))
        this.recordMcp(a.itemKey, t, def, dflt)
        return
      }
      case 'unlink': {
        // Spento di default: la voce utente di Claude va tolta (resta nel backup).
        const t = a.target as McpTargetId
        await session.keepMcpEntry(a.path, t, name, await readEntry(t, a.path, name))
        await writeEntry(t, a.path, name, undefined)
        const rec = this.state.items[a.itemKey]
        if (rec) delete rec.targets[t]
        return
      }
      case 'pull': {
        const t = a.target as McpTargetId
        const cur = await readEntry(t, a.path, name)
        if (!cur) throw new Error('la voce non esiste più')
        const dflt = c.manifest.mcp[name]?.default
        const incoming = fromTarget(t, cur)
        // Con un default esplicito enabled lo decide PolyContext, non fa parte della definizione.
        if (dflt && incoming.codex) delete incoming.codex.enabled
        const secrets = literalSecrets(incoming)
        if (secrets.length) throw new Error(`contiene un segreto in chiaro (${secrets.join(', ')})`)
        const old = await readDef(ssot)
        const merged = normalizeDef({
          ...viewFor(incoming, 'core'),
          // Claude non ha cwd: modificando da Claude non lo si perde.
          cwd: t === 'mcp-claude' ? old?.cwd : incoming.cwd,
          claude: t === 'mcp-claude' ? incoming.claude : old?.claude,
          codex: t === 'mcp-codex' ? incoming.codex : old?.codex
        })
        await session.stash(ssot)
        await writeDef(ssot, merged)
        this.recordMcp(a.itemKey, t, merged, dflt)
        // Le altre app allineate alla versione precedente ricevono subito quella nuova (come fanno i link per le skill).
        for (const other of c.manifest.mcp[name]?.targets ?? []) {
          if (other === t) continue
          const file = targetPath(c.paths, other, name)
          if (dflt === 'off' && other === 'mcp-claude') continue
          const e = await readEntry(other, file, name).catch(() => undefined)
          if (old && e && viewHash(fromTarget(other, e), other) !== viewHash(withDefault(old, other, dflt), other)) continue
          await session.keepMcpEntry(file, other, name, e)
          await writeEntry(other, file, name, toTarget(other, withDefault(merged, other, dflt)))
          this.recordMcp(a.itemKey, other, merged, dflt)
        }
        return
      }
      case 'unmanage':
        delete c.manifest.mcp[name]
        delete this.state.items[a.itemKey]
        return
      default:
        throw new Error(`operazione ${a.op} non prevista per un server MCP`)
    }
  }

  /** Esclude le voci che un'app continua ad annullare: meglio avvisare che riscriverle all'infinito. */
  private throttleAuto(actions: SyncAction[]): { ok: SyncAction[]; stuck: SyncAction[] } {
    const now = Date.now()
    const ok: SyncAction[] = []
    const stuck: SyncAction[] = []
    for (const a of actions) {
      if (!a.itemKey.startsWith('mcp:')) {
        ok.push(a)
        continue
      }
      const k = `${a.itemKey}:${a.target}`
      const recent = (this.autoWrites.get(k) ?? []).filter((x) => now - x < 10 * 60_000)
      if (recent.length >= 3) stuck.push(a)
      else {
        recent.push(now)
        ok.push(a)
      }
      this.autoWrites.set(k, recent)
    }
    return { ok, stuck }
  }

  // ---------------- Verifica e riallineamento automatico ----------------

  /** Chiamato dal watcher e dopo ogni scansione: corregge da solo ciò che è sicuro, segnala il resto. */
  verifyAndHeal(source: Source): Promise<SyncStatus> {
    return this.exclusive(async () => {
      try {
        const settings = this.opts.getSettings()
        let st = await this.computeStatus()
        if (!st.ssotExists) return this.computeAndEmit()
        const paths = await this.opts.getPaths()
        const rec = await this.buildRealign(st, paths)
        let autos = rec.plan.actions.filter((a) => a.auto)
        if (autos.length && settings.sync.autoRealign) {
          const { ok, stuck } = this.throttleAuto(autos)
          if (stuck.length)
            this.notice('warn', 'Configurazione riscritta di continuo', `${stuck.map((a) => a.detail).join('\n')}\nUn'app sta annullando la modifica: chiudila e usa Riallinea.`, stuck.map((a) => a.id).join())
          autos = ok
        }
        if (autos.length && settings.sync.autoRealign) {
          const res = await this.applyRecord(rec, new Set(autos.map((a) => a.id)), source)
          if (res.applied)
            this.notice('info', `Riallineati ${res.applied} elementi`, autos.map((a) => a.detail).slice(0, 4).join('\n'))
          if (res.failed.length) this.notice('warn', 'Riallineamento non completo', res.failed.map((f) => f.error).join('\n'))
          st = this.last ?? (await this.computeStatus())
        } else if (autos.length) {
          this.notice('warn', `${autos.length} collegamenti da riallineare`, 'Il riallineamento automatico è spento: apri Sincronizzazione.', autos.map((a) => a.id).join())
        }
        const conflicts = st.items.flatMap((i) => i.targets.filter((t) => t.state === 'conflict').map((t) => `${i.name}: ${this.tilde(t.path, paths.home)}`))
        if (conflicts.length) this.notice('warn', 'Conflitto da risolvere', conflicts.join('\n'), conflicts.join())
        // Installatori rieseguiti che hanno scritto nell'archivio attraverso un collegamento: si segnala una volta sola.
        const { rewrites } = await this.installerChecks(await this.ctx()).catch(() => ({ rewrites: [] as { key: string; link: string; label: string; at: number }[] }))
        if (rewrites.length) {
          const lines = rewrites.map((r) => `${r.key.slice(6)}: ${r.label} ha riscritto la skill attraverso il collegamento ${this.tilde(r.link, paths.home)}`)
          this.notice('warn', "Skill dell'archivio riscritta da un installatore", `${lines.join('\n')}\nOra tutti i progetti che la usano hanno questa versione. Quella di prima è nella cronologia git dell'archivio.`)
          await this.log.append(rewrites.map((r, i) => ({ at: new Date().toISOString(), source, op: 'conflict' as const, itemKey: r.key, path: r.link, ok: false, detail: lines[i] })))
          for (const r of rewrites) {
            const rec = (this.state.items[r.key] ??= { targets: {} })
            ;(rec.rewrites ??= {})[r.link.toLowerCase()] = r.at
          }
          await this.state.save()
        }
        // Modifiche fatte direttamente nell'archivio (o tramite le junction).
        const message = rewrites.length ? `PolyContext: ${[...new Set(rewrites.map((r) => `${r.key.slice(6)} riscritta da ${r.label}`))].join(', ')}` : 'PolyContext: modifiche nell’archivio'
        const committed = await commitAll(this.root, message).catch(() => false)
        if (committed) await this.log.append([{ at: new Date().toISOString(), source, op: 'commit', itemKey: '', path: this.root, ok: true, detail: "Commit delle modifiche nell'archivio" }])
        return this.computeAndEmit()
      } catch (e) {
        return this.computeAndEmit((e as Error).message)
      }
    })
  }

  private notice(level: SyncNotice['level'], title: string, detail: string, dedupeKey?: string): void {
    if (dedupeKey) {
      if (this.noticed.has(dedupeKey)) return
      this.noticed.add(dedupeKey)
    }
    this.emit('notice', { level, title, detail })
  }

  // ---------------- Watcher ----------------

  async restartWatcher(): Promise<void> {
    this.stopWatcher()
    const s = this.opts.getSettings()
    if (!s.sync.watch || !(await exists(path.join(this.root, 'polycontext.yaml')))) return
    const paths = await this.opts.getPaths()
    const add = (dir: string, recursive: boolean, filter?: (f: string) => boolean) => {
      try {
        const w = fsSync.watch(dir, { recursive, persistent: false }, (_ev, file) => {
          const f = file?.toString() ?? ''
          if (filter && !filter(f)) return
          this.poke()
        })
        w.on('error', () => {
          // cartella rimossa o non più accessibile: si riprova più tardi
          setTimeout(() => void this.restartWatcher(), 30_000).unref?.()
        })
        this.watchers.push(w)
      } catch {
        // la cartella non esiste ancora
      }
    }
    add(this.root, true, (f) => !/(^|[\\/])\.git([\\/]|$)/.test(f) && !f.endsWith('.polycontext-new'))
    for (const t of SKILL_TARGETS) {
      const dir = path.dirname(targetPath(paths, t, 'x'))
      if (await isDir(dir)) add(dir, false)
    }
    add(paths.codex.home, false, (f) => f === 'AGENTS.md' || f === 'config.toml')
    add(paths.claude.home, false, (f) => f === 'CLAUDE.md')
    add(path.dirname(paths.claude.stateJson), false, (f) => f === path.basename(paths.claude.stateJson))
  }

  private poke(): void {
    if (this.applying) return
    clearTimeout(this.debounce)
    this.debounce = setTimeout(() => void this.verifyAndHeal('watcher'), 2000)
    this.debounce.unref?.()
  }

  stopWatcher(): void {
    for (const w of this.watchers) w.close()
    this.watchers = []
  }

  // ---------------- Registro e backup ----------------

  getLog(limit = 200): Promise<SyncLogEntry[]> {
    return this.log.tail(limit)
  }

  getBackups(): Promise<BackupInfo[]> {
    return listBackups(this.backupsRoot)
  }

  dispose(): void {
    clearTimeout(this.debounce)
    this.stopWatcher()
  }
}

// ---------------- Modifiche puntuali (interruttori per repo) ----------------

/** Impronta del valore che una modifica sta per cambiare: serve a capire se è cambiato fra anteprima e applicazione. */
async function editFp(e: RepoEdit): Promise<string> {
  switch (e.kind) {
    case 'link':
    case 'unlink':
      return fingerprint(e.path)
    case 'json':
      return entryFp(await readJsonPath(e.file, e.keyPath).catch(() => 'illeggibile'))
    case 'jsonList': {
      const cur = await readJsonPath(e.file, e.keyPath).catch(() => undefined)
      return String(Array.isArray(cur) && cur.map(String).includes(e.item))
    }
    case 'toml':
      return entryFp(await readTomlTable(e.file, e.keys).catch(() => 'illeggibile'))
    case 'skillToggle':
      return entryFp(await readSkillToggle(e.file, e.name).catch(() => 'illeggibile'))
  }
}

async function executeEdit(e: RepoEdit, session: BackupSession): Promise<void> {
  switch (e.kind) {
    case 'link': {
      const mode = await linkDir(e.ssot, e.path)
      if (mode === 'copy') {
        await fs.rm(e.path, { recursive: true, force: true })
        throw new Error('impossibile creare il collegamento (junction o symlink) in questa cartella')
      }
      if (e.exclude) await setExcluded(e.exclude, true)
      return
    }
    case 'unlink':
      if ((await inspect(e.path)).kind !== 'link') throw new Error('non è più un collegamento')
      await session.stash(e.path)
      if (e.exclude) await setExcluded(e.exclude, false)
      return
    case 'json':
      await session.keepValue(e.file, 'json', e.keyPath, await readJsonPath(e.file, e.keyPath))
      await writeJsonPath(e.file, e.keyPath, e.value)
      if (e.exclude) await setExcluded(e.exclude, true)
      return
    case 'jsonList': {
      const cur = await readJsonPath(e.file, e.keyPath)
      const list = Array.isArray(cur) ? cur.map(String) : []
      await session.keepValue(e.file, 'json', e.keyPath, cur)
      await writeJsonPath(e.file, e.keyPath, e.add ? [...new Set([...list, e.item])] : list.filter((x) => x !== e.item))
      return
    }
    case 'toml':
      await session.keepValue(e.file, 'toml', e.keys, await readTomlTable(e.file, e.keys))
      await writeTomlTable(e.file, e.keys, e.value)
      if (e.exclude) await setExcluded(e.exclude, true)
      return
    case 'skillToggle':
      await session.keepValue(e.file, 'toml-skill', ['skills', 'config', e.name], await readSkillToggle(e.file, e.name))
      await writeSkillToggle(e.file, e.name, e.enabled)
      return
  }
}
