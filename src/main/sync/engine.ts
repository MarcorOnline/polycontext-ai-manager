import { unifiedDiff } from '../core/diff'
import { nativeMatcher } from '../core/native'
import { applyHooks, hookRepo, type HookChange } from './bridgeHooks'
import { applyReference, referenceRoot, references, replaceReference, type Reference } from './skillReferences'
import { EventEmitter } from 'node:events'
import fsSync, { promises as fs } from 'node:fs'
import type { Diagnostics } from '../core/diagnostics'
import path from 'node:path'
import type {
  AdoptCandidate,
  AdoptCopy,
  AdoptRequest,
  Inventory,
  BackupInfo,
  BridgeTarget,
  InstructionsTargetId,
  ItemDefault,
  LinkMode,
  ManagedItemStatus,
  McpTargetId,
  McpProfileResult,
  PlanItemInfo,
  RepoScopeStatus,
  Rule,
  RulesChange,
  ScopeChange,
  ScopeValue,
  Settings,
  SkillProbeResult,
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
  TargetAppId,
  UninstallRequest,
  EditOp
} from '@shared/types'
import { bridgeAvailable, BRIDGE_ROUTES, CODEX_BUNDLED_KEY, TARGET_APP_NAMES, targetApp } from '@shared/types'
import { tr } from '@shared/i18n'
import { defaultChecks } from '@shared/plans'
import { exists, expandHome, isDir, normalize, readText } from '../core/fsutil'
import { isTracked } from '../core/gitIndex'
import { originText, rewroteThroughLink, skillOrigin } from '../scanner/origin'
import { openCodeConfigFiles, type ResolvedPaths } from '../paths/resolver'
import { findImports, parseFrontmatter } from '../scanner/parsers'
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
  openCodeOnly,
  readClaudeServers,
  readCodexServers,
  readDef,
  readEntry,
  readJsonPath,
  readOpenCodeServers,
  readTomlTable,
  sameEntry,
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
import { openCodeFileOf, shadowedOpenCodeFile } from './openCodeFile'
import { editRules, loadRules, parseRules, RULES_FILE, rulesYaml } from '../rules/rules'
import { checkRepoTarget, ConfigPathError, configScope, type RepoAccess } from './configFiles'
import { describeOps, docTextFp, docValueFp, executeFileEdit, fileEditFp, planFileEdit, restoreDocText, restoreDocValue, type FileEdit } from './configEdit'
import { DocEditError } from './docEdit'
import { gitLayout, setExcluded } from './repo'
import { adoptionBlock, isBlueprints } from '@shared/inventorySets'
import { appBudget } from '@shared/budget'
import { claudeSettingEdits, pickString, skillText } from './claudeSettings'
import { claudeInstallations, installedPlugins, installedPluginsFile, pluginEdits, scopeSettingsFile, type ClaudeInstallation } from './plugins'
import { analyzeRepo, claudeProjectsWith, claudeResidues, codexTrust, editPath, isActive, isUserFile, mcpRemovalEdits, overrideOf, repoRulesKey, splitKey, withDefault, type PlannedEdit, type RepoEdit, type ScopeCtx } from './scope'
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
const MCP_TARGETS: McpTargetId[] = ['mcp-claude', 'mcp-codex', 'mcp-opencode']
const SKIP_SKILL_DIRS = new Set(['synced', '.system', '.trash', '.staging'])
const INSTR_FILE = 'instructions/AGENTS.md'
const OP_ORDER: Record<SyncOp, number> = { scope: 0, adopt: 0, pull: 1, restore: 2, retire: 3, unlink: 3, replace: 4, push: 4, link: 5, repo: 5, trust: 5, user: 5, stub: 6, unmanage: 7, uninstall: 5, rules: 0, remove: 0, edit: 5 }

type Source = SyncLogEntry['source']

interface Internal {
  restoreHooks?: HookChange
  restoreReference?: { expected?: string; next?: string }
  reference?: Reference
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
  /** retire della cartella di una skill rinominata: il nome vecchio da togliere dal manifest. */
  dropSkill?: string
  /** edit: la modifica a un file di configurazione (proponi_modifica), con l'impronta di quello che cambia. */
  fileEdit?: FileEdit
}

/** Elemento adottato spento di default: serve dopo, per le eccezioni nei progetti. */
/** Una skill da installare dalla quarantena: la richiesta di adozione, come chiamarne la sorgente e la riga della scheda. */
export interface InstallItem {
  req: AdoptRequest
  from: string
  info: PlanItemInfo
  /** Il nome di prima, se la skill è stata rinominata: la vecchia esce dall'archivio e dalle app insieme all'installazione. */
  replaces?: string
}

type OffAdopt =
  | { kind: 'mcp'; name: string; def: McpDef; targets: McpTargetId[]; repos: string[] }
  | { kind: 'skill'; name: string; targets: SkillTargetId[]; repos: string[]; retiring: string[] }

/** Cartelle di progetto che non sono progetti veri: copie di backup (es. backup-skill-copie-20261204). */
const NOT_A_PROJECT = /backup/i

type McpSourceKind = 'claude' | 'codex' | 'opencode' | 'project' | 'orca' | 'mcpjson'
interface McpSource {
  copy: AdoptCopy
  def: McpDef
  kind: McpSourceKind
  /** kind project: la cartella del progetto in ~/.claude.json; kind mcpjson: il progetto del .mcp.json. */
  project?: string
  /** Voce di OpenCode che non si può portare nell'archivio senza cambiarne il senso (openCodeOnly). */
  lossy?: boolean
}

interface PlanRecord {
  references?: { target: BridgeTarget; repo: string; only?: string[]; remove: boolean; sourceIds?: string[] }
  /** Anche un accesso negato impedisce di applicare da solo il resto della proposta. */
  repoAccessRequested?: boolean
  /** Archivio scelto al momento del trascinamento. */
  libraryRoot?: string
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

const scopeLabel = (s: ClaudeInstallation['scope']): string =>
  s === 'user' ? tr('utente', 'user') : s === 'project' ? tr('progetto, condiviso', 'project, shared') : tr('progetto, personale', 'project, personal')

const sameInstall = (a: ClaudeInstallation, b: ClaudeInstallation) =>
  a.id === b.id && a.scope === b.scope && (a.scope === 'user' || (!!a.projectPath && !!b.projectPath && samePath(a.projectPath, b.projectPath)))

function parseKey(key: string): { kind: SyncItemKind; name: string } {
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

const openCodeOnlyText = (): string =>
  tr('usa {file:…}, ${…} o una forma che solo OpenCode capisce', 'uses {file:…}, ${…} or a shape only OpenCode understands')

/** Le due cartelle Codex si escludono per evitare copie della stessa skill in entrambe. */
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

  /** Si risolve quando le operazioni già in coda sono finite: l'app non si chiude a metà di un piano. */
  idle(): Promise<void> {
    return this.exclusive(async () => undefined)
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

  /** OpenCode è una destinazione solo se è installato e non è nascosto: altrimenti non si scrive e non si toglie nulla. */
  private hasTarget(paths: ResolvedPaths, t: SyncTargetId): boolean {
    return t !== 'mcp-opencode' || (!!paths.tools?.opencode && !this.opts.getSettings().hiddenTools?.includes('opencode'))
  }

  private noOpenCode(name: string): string {
    return tr(`${name}: OpenCode è nascosto o non installato, la sua configurazione non viene toccata`, `${name}: OpenCode is hidden or not installed, its configuration is left alone`)
  }

  /** Le destinazioni da nominare: quelle disponibili. */
  private whereList(c: Ctx, targets: SyncTargetId[], name: string): string {
    return targets.filter((t) => this.hasTarget(c.paths, t)).map((t) => this.tilde(targetPath(c.paths, t, name), c.paths.home)).join(', ')
  }

  /** Togliendo da OpenCode la voce che vale, quella omonima nell'altro file tornerebbe a valere. */
  private shadowWarning(c: Ctx, t: McpTargetId, name: string): string[] {
    const other = t === 'mcp-opencode' ? shadowedOpenCodeFile(c.paths.tools!.opencode!, name) : undefined
    if (!other) return []
    const short = this.tilde(other, c.paths.home)
    return [tr(`${name}: c'è una voce con lo stesso nome anche in ${short}. Tolta questa, OpenCode userà quella`, `${name}: there is an entry with the same name in ${short} too. Once this one is gone, OpenCode will use that one`)]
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
            ? tr('qui potrebbe restare attiva anche se nell’archivio è spenta per questo progetto', 'it may stay on here even though the library has it off for this project')
            : dflt === 'on'
              ? tr('qui potrebbe essere caricata insieme alla copia generale dell’archivio', 'it could load here alongside the library’s general copy')
              : tr('occupa il posto del collegamento all’archivio', 'it takes the place of the link to the library')
          const where = this.tilde(full, home)
          const tracked = await isTracked(full)
          reinstalled.push(
            tr(
              `${name}: copia in ${where}${origin ? `, installata da ${origin}` : ''}${tracked ? ', versionata in git' : ''}: ${effect}. Verifica quale copia usa il progetto prima di spostarla nel backup o lasciarne la gestione all’installatore`,
              `${name}: copy in ${where}${origin ? `, installed by ${origin}` : ''}${tracked ? ', tracked in git' : ''}: ${effect}. Check which copy the project uses before moving it to backup or leaving it to the installer`
            )
          )
        }
      }
    }
    return { reinstalled, rewrites }
  }

  private scopeCtx(c: Ctx, manifest = c.manifest): ScopeCtx {
    return { root: c.root, manifest, paths: c.paths, short: (p) => this.tilde(p, c.paths.home), openCode: this.hasTarget(c.paths, 'mcp-opencode') }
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
        if (o.kind === 'link' && (await pointsTo(p, ssot))) out.push({ target: t, path: p, state: 'off-default', detail: tr('collegamento globale da togliere: la skill è spenta di default', 'global link to remove: the skill is off by default') })
        else if (o.kind !== 'missing' && !ssotMissing && (await itemHash(p)) === ssotHash) out.push({ target: t, path: p, state: 'off-default', detail: tr('copia globale da togliere: la skill è spenta di default', 'global copy to remove: the skill is off by default') })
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
    return { key, kind: 'skill', name, ssotPath: ssot, ssotMissing, targets: out, destinations: targets, duplicates, default: dflt }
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
    return { key, kind: 'instructions', name: name === 'global' ? tr('AGENTS.md globale', 'Global AGENTS.md') : name, ssotPath: ssot, ssotMissing, targets: out, duplicates: [] }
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
      if (!this.hasTarget(c.paths, t)) {
        notes.push(this.noOpenCode(name))
        continue
      }
      const p = targetPath(c.paths, t, name)
      if (dflt === 'off' && t === 'mcp-claude') {
        // Spento di default: Claude lo riceve solo nelle voci dei progetti che lo accendono.
        const cur = await readEntry(t, p, name).catch(() => undefined)
        if (cur) out.push({ target: t, path: p, state: 'off-default', detail: tr('voce utente da togliere: il server è spento di default', 'user entry to remove: the server is off by default') })
      } else out.push({ target: t, path: p, ...(await this.classifyMcp(t, p, name, def && withDefault(def, t, dflt), ssotHash, rec)) })
      if (def) for (const r of unsupported(def, t)) notes.push(r)
    }
    if (def && dflt === 'off' && targets.includes('mcp-codex')) {
      for (const h of c.paths.orca.codexHomes) {
        const e = await readEntry('mcp-codex', path.join(h, 'config.toml'), name).catch(() => undefined)
        if (e && e.enabled !== false) {
          const acc = path.basename(path.dirname(h)).slice(0, 8)
          notes.push(
            tr(
              `Orca·Codex (account ${acc}) ha ancora ${name} acceso a livello utente: Orca copia le voci nuove, non è verificato che aggiorni quelle esistenti`,
              `Orca·Codex (account ${acc}) still has ${name} on at the user level: Orca copies new entries, but it's not verified that it updates existing ones`
            )
          )
        }
      }
    }
    if (def && dflt !== 'off' && targets.includes('mcp-claude')) {
      const want = viewHash(def, 'mcp-claude')
      for (const h of c.paths.orca.claudeHomes) {
        const e = (await readClaudeServers(path.join(h, '.claude.json')).catch(() => undefined))?.user[name]
        if (!e || viewHash(fromTarget('mcp-claude', e), 'mcp-claude') !== want)
          notes.push(tr('Orca·Claude ha ancora la versione precedente: la riceve al prossimo avvio di una sessione Orca', 'Orca·Claude still has the previous version: it gets the new one the next time an Orca session starts'))
      }
      const projects = (await readClaudeServers(c.paths.claude.stateJson).catch(() => undefined))?.projects ?? {}
      for (const [proj, servers] of Object.entries(projects))
        if (servers[name] && viewHash(fromTarget('mcp-claude', servers[name]), 'mcp-claude') !== want)
          notes.push(
            tr(
              `Nel progetto ${this.tilde(proj, c.paths.home)} c'è una definizione locale diversa, che lì ha la precedenza`,
              `The project ${this.tilde(proj, c.paths.home)} has a different local definition, which takes precedence there`
            )
          )
    }
    return { key, kind: 'mcp', name, ssotPath: ssot, ssotMissing: !def, targets: out, destinations: targets, duplicates: [], notes: [...new Set(notes)], default: dflt }
  }

  private async classifyMcp(
    t: McpTargetId,
    p: string,
    name: string,
    def: McpDef | undefined,
    ssotHash: string,
    rec: ItemRecord | undefined
  ): Promise<Omit<TargetStatus, 'target' | 'path'>> {
    if (!def) return { state: 'conflict', detail: tr("l'elemento non è più nell'archivio", 'the item is no longer in the library') }
    let entry: Record<string, unknown> | undefined
    try {
      entry = await readEntry(t, p, name)
    } catch (e) {
      return { state: 'conflict', detail: tr(`file non leggibile: ${(e as Error).message}`, `unreadable file: ${(e as Error).message}`) }
    }
    if (!entry) return { state: 'missing' }
    const actual = fromTarget(t, entry)
    const h = viewHash(actual, t)
    if (sameEntry(t, entry, def)) return { state: 'ok' }
    if (t === 'mcp-opencode' && openCodeOnly(entry)) return { state: 'conflict', detail: openCodeOnlyText() }
    const trec = rec?.targets[t]
    if (trec && trec.hash === h) return { state: 'outdated', detail: tr("l'archivio è più recente", 'the library is newer') }
    const secrets = literalSecrets(actual)
    if (secrets.length)
      return {
        state: 'conflict',
        detail: tr(
          `contiene un segreto in chiaro (${secrets.join(', ')}): spostalo in una variabile d'ambiente`,
          `contains a plain-text secret (${secrets.join(', ')}): move it to an environment variable`
        )
      }
    if (!trec) return { state: 'conflict', detail: tr("diverso dalla versione dell'archivio", 'differs from the library version') }
    const archiveMoved = trec.base ? trec.base !== ssotHash : this.ssotChanged(rec, ssotHash)
    if (!archiveMoved) return { state: 'external-edit', detail: tr('modificato fuori da PolyContext', 'changed outside PolyContext') }
    return { state: 'conflict', detail: tr("modificati sia l'archivio sia questa configurazione", 'both the library and this configuration were changed') }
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
    if (ssotMissing) return { state: 'conflict', detail: tr("l'elemento non è più nell'archivio", 'the item is no longer in the library') }
    if (o.kind === 'missing') return { state: 'missing' }
    if (o.kind === 'link') {
      if (!o.broken && (await pointsTo(p, ssot))) return { state: 'ok', mode: expect === 'dir' && process.platform === 'win32' ? 'junction' : 'symlink' }
      return { state: 'wrong-link', detail: o.broken ? tr(`link rotto verso ${o.target}`, `broken link to ${o.target}`) : tr(`punta a ${o.target}`, `points to ${o.target}`) }
    }
    if (o.kind !== expect) return { state: 'conflict', detail: expect === 'dir' ? tr('al posto della cartella c’è un file', 'there is a file where the folder should be') : tr('al posto del file c’è una cartella', 'there is a folder where the file should be') }
    if (expect === 'file' && (await isHardlinkOf(p, ssot))) return { state: 'ok', mode: 'hardlink' }
    const h = await itemHash(p)
    const trec = rec?.targets[t]
    if (h === ssotHash) return trec?.mode === 'copy' ? { state: 'ok', mode: 'copy' } : { state: 'copy-same', detail: tr('copia identica, non collegata', 'identical copy, not linked') }
    const targetChanged = !trec || trec.hash !== h
    if (!targetChanged) return { state: 'outdated', mode: trec?.mode, detail: tr("l'archivio è più recente", 'the library is newer') }
    if (!this.ssotChanged(rec, ssotHash)) return { state: 'external-edit', detail: tr('modificata fuori da PolyContext', 'changed outside PolyContext') }
    return { state: 'conflict', detail: tr("modificati sia l'archivio sia questa copia", 'both the library and this copy were changed') }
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
      if (await pointsTo(abs, ssot)) return { state: 'ok', mode: 'import', detail: tr(`importa ${imp}`, `imports ${imp}`) }
      if (codexOk && targets.includes('codex-agents') && samePath(abs, codexPath)) return { state: 'ok', mode: 'import', detail: tr(`importa ${imp}`, `imports ${imp}`) }
    }
    return { state: 'no-import', mode: 'import', detail: tr("non importa le istruzioni dell'archivio", "doesn't import the library's instructions") }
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

  private distributedSource(c: Ctx, real: string) {
    return [referenceRoot(this.opts.userData), ...['plugins', 'skills'].map(d => path.join(c.paths.claude.home, d, 'synced'))]
      .some(d => normalize(real).startsWith(normalize(d) + path.sep))
  }

  private async computeCandidates(pick?: { skill: string; repo?: string }): Promise<AdoptCandidate[]> {
    const c = await this.ctx()
    const rules = this.opts.getSettings().native
    const native = nativeMatcher(c.paths.home, rules)
    const hasSkillKeys = rules?.some(rule => /^!?skill:/.test(rule))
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
        if (pick && e.name !== pick.skill) continue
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
        if (samePath(path.dirname(real), path.join(c.root, 'skills')) || this.distributedSource(c, real)) continue
        const list = byName.get(e.name) ?? []
        list.push({ path: full, realPath: real, target: t, hash: await dirHash(real), mtime: mtime.toISOString(), linked: e.isSymbolicLink() })
        byName.set(e.name, list)
      }
    }
    const out: AdoptCandidate[] = []
    const local = await this.projectSkillCopies(c, pick)
    for (const name of [...new Set([...byName.keys(), ...local.keys()])].sort((a, b) => a.localeCompare(b))) {
      const user = byName.get(name) ?? []
      const here = local.get(name) ?? []
      const projects: string[] = []
      for (const x of here) if (!projects.some((p) => samePath(p, x.project!))) projects.push(x.project!)
      // In un progetto solo resta locale: si propone di portarla fuori quando è copiata in più progetti o esiste anche per l'utente.
      if (!user.length && projects.length < 2 && !pick?.repo) continue
      // Tutte sorgenti scritte nei repo e nessuna copia utente: non c'è un'installazione da portare fuori.
      if (!user.length && here.every((x) => x.authored)) continue
      const copies = [...user, ...here]
      // Adoption can replace every copy. Protect the entire group if any source is native.
      let protectedCopy = false
      for (const x of copies) {
        const declared = hasSkillKeys && parseFrontmatter(await readText(path.join(x.path, 'SKILL.md')) ?? '').name
        if (native('skill:' + (declared || name), x.path)) {
          protectedCopy = true
          break
        }
      }
      if (protectedCopy) continue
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
          notes.push(
            tr(
              `copiata in ${inst.length} ${inst.length > 1 ? 'progetti' : 'progetto'}${variants > 1 ? `, ${variants} versioni diverse` : ''}${user.length ? ' e anche per l’utente' : ''}`,
              `copied into ${inst.length} ${inst.length > 1 ? 'projects' : 'project'}${variants > 1 ? `, ${variants} different versions` : ''}${user.length ? ' and also for the user' : ''}`
            )
          )
        const origins = [...new Set(installed.map((x) => x.origin).filter(Boolean))]
        if (origins.length) notes.push(tr(`installata da ${origins.join(', ')}`, `installed by ${origins.join(', ')}`))
        const authored = here.filter((x) => x.authored)
        if (authored.length) {
          const repos = authored.map((x) => path.basename(x.project!)).join(', ')
          notes.push(tr(`sorgente scritta nel repo ${repos}: resta dov'è`, `source written in the repo ${repos}: it stays where it is`))
        }
        const tracked = inst.filter((p) => installed.some((x) => x.tracked && samePath(x.project!, p)))
        if (tracked.length)
          notes.push(
            tr(
              `versionata in git in ${tracked.length > 1 ? `${tracked.length} progetti` : path.basename(tracked[0])}: toglierla è una modifica da committare, e i colleghi avranno bisogno dell'installazione generale`,
              `tracked in git in ${tracked.length > 1 ? `${tracked.length} projects` : path.basename(tracked[0])}: removing it is a change to commit, and teammates will need the general installation`
            )
          )
        if (!user.length)
          notes.push(
            tr(
              'si propone spenta di default, accesa solo nei progetti dove c’è già (con un collegamento, per le app scelte)',
              'proposed off by default, on only in the projects where it already is (with a link, for the chosen apps)'
            )
          )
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
    if (pick) return out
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
          name: tr('AGENTS.md globale', 'Global AGENTS.md'),
          copies,
          identical: new Set(copies.map((x) => x.hash)).size === 1,
          defaultTargets: (await isDir(c.paths.claude.home)) ? ['codex-agents', 'claude-md'] : ['codex-agents']
        })
      }
    }
    return out.filter(item => item.kind === 'skill' || !item.copies.some(x => native(item.kind === 'instructions' ? 'instructions:' + x.realPath : item.key, x.path)))
  }

  /**
   * Skill nelle cartelle dei progetti (.claude/skills, .agents/skills), per nome.
   * Restano fuori la home (lì sono le cartelle utente), l'archivio, le cartelle di backup e i collegamenti all'archivio.
   */
  private async projectSkillCopies(c: Ctx, pick?: { skill: string; repo?: string }): Promise<Map<string, AdoptCopy[]>> {
    const out = new Map<string, AdoptCopy[]>()
    const projects = pick ? (pick.repo ? [pick.repo] : []) : (await this.opts.getProjects?.()) ?? []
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
          if (pick && e.name !== pick.skill) continue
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
          if (this.distributedSource(c, real)) continue
          const list = out.get(e.name) ?? []
          // .claude/skills e .agents/skills che puntano alla stessa cartella skills/ del repo: una copia sola.
          if (list.some((x) => samePath(x.realPath, real))) continue
          const origin = originText(await skillOrigin(full, (await readText(md)) ?? '', proj))
          if (isBlueprints(origin)) continue
          const tracked = (await isTracked(full)) || (!samePath(real, full) && (await isTracked(real)))
          // Installata: la cartella vera sta in .claude/skills o .agents/skills, oppure è un collegamento. Altrimenti è la sorgente del repo (skills/).
          const authored = !e.isSymbolicLink() && !/[\\/]\.(claude|agents)[\\/]skills$/i.test(path.dirname(real))
          list.push({
            path: full,
            realPath: real,
            label: tr(`progetto ${path.basename(proj)}`, `project ${path.basename(proj)}`),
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
          add(n, { copy: copy(claudeFile, `projects.${proj}.${n}`, m, def, undefined, tr(`progetto ${this.tilde(proj, c.paths.home)}`, `project ${this.tilde(proj, c.paths.home)}`)), def, kind: 'project', project: path.resolve(proj) })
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
    if (this.hasTarget(c.paths, 'mcp-opencode')) {
      // Con lo stesso nome in entrambi i file conta solo la voce che OpenCode usa.
      for (const f of openCodeConfigFiles(c.paths.tools!.opencode!)) {
        const servers = await readOpenCodeServers(f).catch(() => undefined)
        const m = await mtime(f)
        for (const [n, e] of Object.entries(servers ?? {})) {
          if (!samePath(targetPath(c.paths, 'mcp-opencode', n), f)) continue
          const def = fromTarget('mcp-opencode', e)
          add(n, { copy: copy(f, `mcp.${n}`, m, def, 'mcp-opencode'), def, kind: 'opencode', lossy: openCodeOnly(e) })
        }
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
        const cp = { ...copy(f, `mcpServers.${n}`, m, def, undefined, tr(`.mcp.json di ${path.basename(proj)}`, `.mcp.json of ${path.basename(proj)}`)), project: proj, ...(tracked ? { tracked } : {}) }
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

  /** Le destinazioni proposte per un server: Codex non ha SSE, OpenCode solo se c'è e se il server si traduce fedelmente. */
  private faithfulTargets(c: Ctx, def: McpDef): McpTargetId[] {
    return MCP_TARGETS.filter((t) => (t === 'mcp-opencode' ? this.hasTarget(c.paths, t) && !unsupported(def, t).length : !(t === 'mcp-codex' && def.transport === 'sse')))
  }

  private async mcpCandidates(c: Ctx): Promise<AdoptCandidate[]> {
    const out: AdoptCandidate[] = []
    for (const [name, srcs] of [...(await this.mcpSources(c))].sort(([a], [b]) => a.localeCompare(b))) {
      // Solo nei .mcp.json: candidato quando è copiato in almeno due progetti, come le skill locali.
      const jsons = srcs.filter((s) => s.kind === 'mcpjson')
      if (jsons.length === srcs.length && new Set(jsons.map((s) => s.project!.toLowerCase())).size < 2) continue
      const clean = srcs.filter((s) => !s.lossy && !literalSecrets(s.def).length)
      const first = clean[0] ?? srcs[0]
      const notes: string[] = []
      // Nessuna voce utente in Claude, Codex o OpenCode: si propone spento di default, acceso solo nei progetti che lo definiscono.
      const projects: string[] = []
      if (!srcs.some((s) => s.kind === 'claude' || s.kind === 'codex' || s.kind === 'opencode'))
        for (const s of srcs) if (s.project && (await isDir(s.project)) && !projects.some((x) => samePath(x, s.project!))) projects.push(s.project)
      const where = (x: string) => (samePath(x, c.paths.home) ? tr('~ (la home)', '~ (home)') : this.tilde(x, c.paths.home))
      if (projects.length) {
        const list = projects.map(where).join(', ')
        notes.push(
          tr(
            `definito solo per ${projects.length > 1 ? 'i progetti' : 'il progetto'} ${list}: si propone spento di default, acceso solo lì`,
            `defined only for the ${projects.length > 1 ? 'projects' : 'project'} ${list}: proposed off by default, on only there`
          )
        )
      } else if (srcs.every((s) => s.kind === 'project')) notes.push(tr('definito solo per un progetto: adottandolo diventa globale', 'defined only for one project: adopting it makes it global'))
      if (srcs.every((s) => s.kind === 'orca')) notes.push(tr('oggi esiste solo in Orca', 'it currently exists only in Orca'))
      if (jsons.length) {
        const differ = new Set(jsons.map((s) => s.copy.hash)).size > 1
        notes.push(
          tr(
            `nel .mcp.json di ${jsons.length} ${jsons.length > 1 ? 'progetti' : 'progetto'}${differ ? ', con definizioni diverse' : ''}: adottandolo la voce si toglie da lì`,
            `in the .mcp.json of ${jsons.length} ${jsons.length > 1 ? 'projects' : 'project'}${differ ? ', with different definitions' : ''}: adopting it removes the entry from there`
          )
        )
        const tracked = jsons.filter((s) => s.copy.tracked)
        if (tracked.length)
          notes.push(
            tr(
              `.mcp.json versionato in git in ${tracked.length > 1 ? `${tracked.length} progetti` : path.basename(tracked[0].project!)}: toglierlo è una modifica da committare, e i colleghi avranno bisogno dell'installazione generale`,
              `.mcp.json tracked in git in ${tracked.length > 1 ? `${tracked.length} projects` : path.basename(tracked[0].project!)}: removing it is a change to commit, and teammates will need the general installation`
            )
          )
      }
      out.push({
        key: `mcp:${name}`,
        kind: 'mcp',
        name,
        copies: srcs.map((s) => s.copy),
        identical: new Set(srcs.map((s) => s.copy.hash)).size === 1,
        defaultTargets: this.faithfulTargets(c, first.def),
        blocked: clean.length ? undefined : !literalSecrets(first.def).length ? openCodeOnlyText() : tr(`contiene un segreto in chiaro (${literalSecrets(first.def).join(', ')}): spostalo in una variabile d'ambiente, poi riprova`, `contains a plain-text secret (${literalSecrets(first.def).join(', ')}): move it to an environment variable, then try again`),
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

  private async checkReferenceRepo(c: Ctx, repo: string) {
    const projects = await this.opts.getProjects?.()
    const protectedDirs = [c.root, this.opts.userData, ...c.paths.orca.claudeHomes, ...c.paths.orca.codexHomes,
      ...(c.paths.orca.root ? [c.paths.orca.root] : []), ...Object.values(c.paths.tools ?? {}).filter((p): p is string => !!p)]
    if (!projects?.includes(repo) || samePath(repo, c.paths.home) || isUserFile(c.paths, repo) ||
      protectedDirs.some(d => samePath(repo, d) || normalize(repo).startsWith(normalize(d) + path.sep)))
      throw new Error(tr('Scegli una repo dall’inventario.', 'Select a repository from inventory.'))
  }

  private async referenceChanges(c: Ctx, { repo, only, remove, target, sourceIds }: NonNullable<PlanRecord['references']>) {
    await this.checkReferenceRepo(c, repo)
    const { native, hiddenTools } = this.opts.getSettings()
    if (!remove && !bridgeAvailable(target, hiddenTools))
      throw new Error(tr('Direzione nascosta nelle impostazioni', 'Direction hidden in settings'))
    return references(c.paths, this.opts.userData, repo, target, this.opts.getProbes?.() ?? [], Object.keys(c.manifest.skills), only, remove, this.opts.getProfiles?.() ?? [], native, sourceIds, hiddenTools)
  }

  planReferences(repo: string, only?: string[], remove = false, target: BridgeTarget = 'codex', sourceIds?: string[]): Promise<SyncPlan> {
    return this.exclusive(async () => {
      if (typeof target !== 'string' || !Object.hasOwn(BRIDGE_ROUTES, target)) throw new Error(tr('Destinazione non valida', 'Invalid target'))
      const agent = { claude: 'Claude', codex: 'Codex', opencode: 'OpenCode' }[target]
      const request = { repo, only, remove, target, sourceIds }
      const { changes, warnings } = await this.referenceChanges(await this.ctx(), request)
      const rec = this.newPlan('scope')
      rec.references = request
      rec.plan.referenceRepo = repo
      rec.plan.referenceTarget = target
      rec.plan.warnings.push(...warnings)
      rec.plan.items = changes.map(({ name, next, reason, hooks }): PlanItemInfo => hooks ? {
        key: 'bridge:hooks', title: hooks.next ? tr('Adatta hook · ', 'Adapt hooks · ') + name : tr('Rimuovi gli hook di Poly Bridge', 'Remove Poly Bridge hooks'),
        risk: hooks.next ? 'high' : undefined, checked: false,
        reason: tr('Tutto il progetto · ', 'Entire project · ') + hookRepo(hooks.target).file +
          (target === 'opencode' ? tr(' · caricamento automatico in OpenCode 2', ' · auto-loaded by OpenCode 2') : tr(' · controlla /hooks in ', ' · review /hooks in ') + agent),
        riskReasons: hooks.adapters.map(v => v.event + (v.allowed ? ' (' + v.allowed.join('|') + ')' : v.matcher ? ' (' + v.matcher + ')' : '') + ' · ' + v.script + ' · ' + v.timeout + ' s')
      } : ({
        reason,
        ...(next ? { verb: tr('Collega', 'Link') } : {}),
        key: 'skill:' + name, title: next ? name + ' · ' + next.label : tr('Scollega ', 'Unlink ') + name,
        checked: next?.recommended ?? true
      })).sort((a, b) => Number(b.key === 'bridge:hooks') - Number(a.key === 'bridge:hooks') || Number(b.checked) - Number(a.checked) || a.title.localeCompare(b.title))
      for (const ref of changes) {
        const { name, target, next, hooks } = ref
        if (hooks) {
          this.push(rec, {
            op: 'repo', itemKey: 'bridge:hooks', path: target, auto: false, backup: true,
            detail: hooks.next ? tr('Esegui gli hook indicati in ', 'Run the listed hooks in ') + agent : tr('Rimuovi gli hook di Poly Bridge', 'Remove Poly Bridge hooks'),
            diff: unifiedDiff(hooks.previous ?? '', hooks.next ?? '')
          }, { reference: ref })
          continue
        }
        this.push(rec, {
          op: 'repo', itemKey: 'skill:' + name, path: target, auto: false, backup: true,
          detail: next
            ? tr(`Collega ${name} a ${agent} · ${next.label} → ${next.source}`, `Link ${name} to ${agent} · ${next.label} → ${next.source}`)
            : tr(`Rimuovi solo il collegamento di Poly a ${name}`, `Remove Poly’s link to ${name} only`)
        }, { reference: ref })
      }
      return rec.plan
    })
  }

  /** The renderer selects a scanned package, never a path or a destination. */
  planShare(inv: Inventory | null, app: string, id: string, repo?: string): Promise<SyncPlan> {
    return this.exclusive(async () => {
      const stale = tr('La sorgente o il progetto sono cambiati. Ripeti la scansione.', 'The source or project changed. Scan again.')
      const conflict = tr('Ci sono copie o destinazioni da verificare. Confrontale in Elementi → Archivio e backup.', 'Review the copies and targets in Items → Library and backups.')
      if (!inv || (app !== 'claude' && app !== 'codex') || (repo !== undefined && (!repo || !inv.projects.some(p => p.path === repo)))) throw new Error(stale)
      const entry = appBudget(inv, new Map(), app, repo).items.find(e => e.inst.id === id)
      if (!entry || !['skill', 'mcp'].includes(entry.inst.kind)) throw new Error(stale)
      const reason = adoptionBlock(entry, app, repo)
      if (reason) throw new Error(reason)
      const { inst } = entry
      const c = await this.ctx()
      const rec = this.newPlan('adopt')
      rec.libraryRoot = c.root
      if (inst.kind === 'mcp') {
        if (!/^[\w.-]+$/.test(inst.name) || inst.name.startsWith('.')) throw new Error(tr('Nome del server non supportato.', 'Unsupported server name.'))
        const target = app === 'claude' ? 'mcp-claude' : 'mcp-codex'
        const source = (await this.mcpSources(c)).get(inst.name)?.find(s => s.copy.target === target && samePath(s.copy.path, inst.path))
        if (!source) throw new Error(conflict)
        await this.planAdoptMcp(c, rec, { key: 'mcp:' + inst.name, sourcePath: source.copy.realPath, targets: this.faithfulTargets(c, source.def) }, inst.name)
        if (rec.plan.actions.some(a => a.op === 'repo' || a.op === 'replace' || a.backup)) throw new Error(conflict)
      } else {
        const name = path.basename(inst.path)
        const cand = (await this.computeCandidates({ skill: name, repo })).find(x => x.key === 'skill:' + name)
        if (!cand || (repo && !cand.projects)) throw new Error(conflict)
        const copies = cand.copies
        const source = copies.find(x => samePath(x.path, inst.path) && samePath(x.realPath, inst.realPath))
        if (!source || copies.some(x => x.authored || x.hash !== source.hash)) throw new Error(conflict)
        const targets: SkillTargetId[] = ['claude', cand.defaultTargets.includes('codex') ? 'codex' : 'agents']
        const offs: OffAdopt[] = []
        await this.planAdoptFile(c, rec, { key: cand.key, sourcePath: source.realPath, targets, offExcept: repo ? [repo] : undefined }, cand, offs)
        if (offs.length) await this.planAdoptRepos(c, rec, offs)
        if (rec.plan.actions.some(a => a.op === 'adopt' ? a.backup :
          (a.op === 'replace' || a.op === 'retire') && !copies.some(x => samePath(x.path, a.path) || samePath(x.realPath, a.path)))) throw new Error(conflict)
      }
      rec.plan.notes = [repo ? tr('Poly conserva la skill e la attiva solo nel progetto scelto e nei suoi worktree.', 'Poly stores the skill and enables it only in the selected project and its worktrees.')
        : tr('Poly gestirà questo pacchetto a livello utente.', 'Poly will manage this package at user level.')]
      return rec.plan
    })
  }

  planAdopt(reqs: AdoptRequest[]): Promise<SyncPlan> {
    return this.exclusive(async () => {
      const c = await this.ctx()
      const cands = new Map((await this.computeCandidates()).map((x) => [x.key, x]))
      const rec = this.newPlan('adopt')
      const offs: OffAdopt[] = []
      for (const req of reqs) {
        const cand = cands.get(req.key)
        if (!cand) {
          rec.plan.warnings.push(tr(`${req.key}: non è più tra gli elementi adottabili`, `${req.key}: no longer among the items that can be adopted`))
          continue
        }
        const { kind, name } = parseKey(req.key)
        if (kind === 'mcp') {
          const off = await this.planAdoptMcp(c, rec, req, name)
          if (off) offs.push(off)
          continue
        }
        await this.planAdoptFile(c, rec, req, cand, offs)
      }
      if (offs.length) await this.planAdoptRepos(c, rec, offs)
      return rec.plan
    })
  }

  /**
   * Installazione di skill valutate (valutatore di skill): dalla quarantena all'archivio, come un'adozione.
   * Ogni skill è un elemento della scheda, con verdetto, rischio e spunta di partenza; le sue operazioni si scelgono insieme.
   */
  planInstall(items: InstallItem[]): Promise<SyncPlan> {
    return this.exclusive(async () => {
      const c = await this.ctx()
      const rec = this.newPlan('install')
      const infos: PlanItemInfo[] = []
      const offs: OffAdopt[] = []
      for (const it of items) {
        const { kind, name } = parseKey(it.req.key)
        if (kind !== 'skill') continue
        if (c.manifest.skills[name])
          rec.plan.warnings.push(
            tr(
              `${name}: nell'archivio c'è già una skill con questo nome. Installandola la sostituisci (la versione di adesso va nel backup)`,
              `${name}: the library already has a skill with this name. Installing replaces it (the current version goes to the backup)`
            )
          )
        const src = it.req.sourcePath
        const cand: AdoptCandidate = {
          key: it.req.key,
          kind: 'skill',
          name,
          copies: [{ path: src, realPath: src, hash: '', mtime: '', linked: false }],
          identical: true,
          defaultTargets: it.req.targets,
          ...(it.req.offExcept?.length ? { projects: it.req.offExcept } : {})
        }
        const before = rec.plan.actions.length
        await this.planAdoptFile(c, rec, it.req, cand, offs, it.from)
        if (rec.plan.actions.length > before) {
          if (it.replaces && it.replaces !== name) await this.planRenamed(c, rec, it.req.key, it.replaces)
          infos.push({ ...it.info, verb: c.manifest.skills[name] ? tr('Sostituisci', 'Replace') : tr('Installa', 'Install') })
        }
      }
      if (offs.length) await this.planAdoptRepos(c, rec, offs)
      if (infos.length) rec.plan.items = infos
      return rec.plan
    })
  }

  /**
   * La skill che una nuova installazione sostituisce con un altro nome: collegamenti e cartella dell'archivio vanno nel backup,
   * la voce del manifest esce. Le azioni hanno la chiave della nuova, quindi valgono solo se la nuova entra davvero nell'archivio.
   * Una copia con il vecchio nome che non è dell'archivio resta, con un avviso.
   */
  private async planRenamed(c: Ctx, rec: PlanRecord, key: string, old: string): Promise<void> {
    const home = c.paths.home
    const ssot = path.join(c.root, 'skills', old)
    const managed = c.manifest.skills[old]?.targets ?? []
    for (const t of SKILL_TARGETS) {
      const p = targetPath(c.paths, t, old)
      const o = await inspect(p)
      if (o.kind === 'missing') continue
      if (!managed.includes(t as SkillTargetId) && !(o.kind === 'link' && (await pointsTo(p, ssot)))) {
        rec.plan.warnings.push(tr(`${this.tilde(p, home)} non è collegata all'archivio: resta com'è`, `${this.tilde(p, home)} is not linked to the library: it stays as it is`))
        continue
      }
      this.push(
        rec,
        { op: 'retire', itemKey: key, target: t, path: p, detail: tr(`Togli ${this.tilde(p, home)}: ${old} ha cambiato nome`, `Remove ${this.tilde(p, home)}: ${old} was renamed`), auto: false, backup: o.kind !== 'link' },
        { fp: await fingerprint(p) }
      )
    }
    if ((await inspect(ssot)).kind === 'missing' && !c.manifest.skills[old]) return
    this.push(
      rec,
      { op: 'retire', itemKey: key, path: ssot, detail: tr(`Sposta nel backup ${old} dall'archivio: ha cambiato nome`, `Move ${old} from the library to the backup: it was renamed`), auto: false, backup: true },
      { fp: await fingerprint(ssot), dropSkill: old }
    )
  }

  /**
   * Una skill o le istruzioni da portare nell'archivio: copia, collegamenti, copie da togliere, eccezioni per repo.
   * from: come chiamare la sorgente nell'anteprima (installazione dalla quarantena del valutatore).
   */
  private async planAdoptFile(c: Ctx, rec: PlanRecord, req: AdoptRequest, cand: AdoptCandidate, offs: OffAdopt[], from?: string): Promise<void> {
    const home = c.paths.home
    const { kind, name } = parseKey(req.key)
      // A parità di cartella reale, mostra la copia vera e non il link che la raggiunge.
      const matches = cand.copies.filter((x) => samePath(x.realPath, req.sourcePath))
      const source = matches.find((x) => !x.linked) ?? matches[0]
      if (!source) {
        rec.plan.warnings.push(tr(`${cand.name}: la copia sorgente scelta non esiste più`, `${cand.name}: the chosen source copy no longer exists`))
        return
      }
      const allowed: SyncTargetId[] = kind === 'skill' ? SKILL_TARGETS : INSTR_TARGETS
      let targets = [...new Set(req.targets)].filter((t) => allowed.includes(t))
      if (targets.includes('agents') && targets.includes('codex')) {
        targets = targets.filter((t) => t !== 'codex')
        rec.plan.warnings.push(tr(`${cand.name}: scelto ~/.agents/skills, quindi non anche ~/.codex/skills`, `${cand.name}: ~/.agents/skills chosen, so not ~/.codex/skills too`))
      }
      if (!targets.length) {
        rec.plan.warnings.push(tr(`${cand.name}: nessuna destinazione scelta`, `${cand.name}: no destination chosen`))
        return
      }
      const ssot = kind === 'skill' ? path.join(c.root, 'skills', name) : path.join(c.root, INSTR_FILE)
      const satisfied: SyncTargetId[] = []
      // Skill che oggi c'è solo in alcuni progetti: spenta di default (nessun collegamento utente), accesa con un collegamento nei progetti scelti.
      const local = cand.copies.filter((x) => x.project && !x.authored)
      const offSkill = kind === 'skill' && !!req.offExcept?.length && !!cand.projects?.length
      if (kind === 'skill' && req.offExcept?.length && !cand.projects?.length) rec.plan.warnings.push(tr(`${cand.name}: esiste anche per l'utente, quindi resta accesa ovunque`, `${cand.name}: it also exists for the user, so it stays on everywhere`))
      const repos: string[] = []
      if (offSkill)
        for (const r of req.offExcept!) {
          if (!(await isDir(r))) rec.plan.warnings.push(tr(`${cand.name}: ${this.tilde(r, home)} non trovato, niente eccezione lì`, `${cand.name}: ${this.tilde(r, home)} not found, no exception there`))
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
          detail: tr(`Copia ${from ?? this.tilde(source.path, home)} nell'archivio${ssotExists ? " (la versione già presente nell'archivio va nel backup)" : ''}`, `Copy ${from ?? this.tilde(source.path, home)} into the library${ssotExists ? ' (the version already in the library goes to the backup)' : ''}`),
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
            rec.plan.warnings.push(tr(`CLAUDE.md importa già ~/.codex/AGENTS.md, che sarà collegato all'archivio: resta com'è`, `CLAUDE.md already imports ~/.codex/AGENTS.md, which will be linked to the library: it stays as it is`))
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
                ? tr(`Sostituisci il contenuto di ${this.tilde(p, home)} con l'import dell'archivio (il testo passa nell'archivio)`, `Replace the content of ${this.tilde(p, home)} with the library import (the text moves into the library)`)
                : tr(`Aggiungi in cima a ${this.tilde(p, home)} la riga ${this.importRef(home, ssot)}`, `Add the line ${this.importRef(home, ssot)} at the top of ${this.tilde(p, home)}`),
              auto: false,
              backup: text !== undefined
            },
            { fp: await fingerprint(p), replaceAll: sourceIsClaudeMd }
          )
          continue
        }
        const o = await inspect(p)
        if (o.kind === 'missing') {
          this.push(rec, { op: 'link', itemKey: req.key, target: t, path: p, detail: tr(`Crea ${this.tilde(p, home)} collegato all'archivio`, `Create ${this.tilde(p, home)} linked to the library`), auto: false, backup: false }, { fp: 'missing' })
        } else {
          const what = o.kind === 'link' ? tr(`il link (verso ${this.tilde(o.target, home)})`, `the link (to ${this.tilde(o.target, home)})`) : samePath(p, source.realPath) ? tr('la copia originale', 'the original copy') : tr('questa copia', 'this copy')
          this.push(
            rec,
            { op: 'replace', itemKey: req.key, target: t, path: p, detail: tr(`In ${this.tilde(p, home)}: ${what} va nel backup e al suo posto il collegamento all'archivio`, `In ${this.tilde(p, home)}: ${what} goes to the backup and the link to the library takes its place`), auto: false, backup: o.kind !== 'link' },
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
            { op: 'retire', itemKey: req.key, target: alt, path: p, detail: tr(`Sposta nel backup la copia in ${this.tilde(p, home)} per evitare un possibile doppio caricamento in Codex`, `Move the copy in ${this.tilde(p, home)} to backup to prevent Codex from potentially loading it twice`), auto: false, backup: true },
            { fp: await fingerprint(p) }
          )
        }
      }
      for (const x of cand.copies) {
        if (x.target && !targets.includes(x.target) && x.target !== alt) rec.plan.warnings.push(tr(`${this.tilde(x.path, home)} resta fuori dalla gestione`, `${this.tilde(x.path, home)} stays unmanaged`))
      }
      // Copie nei progetti: vanno nel backup. Quelle versionate restano come modifica da committare.
      const retiring: string[] = []
      // Gli interruttori dei repo partono dal percorso del progetto, non risolto: per un progetto raggiunto
      // attraverso un link (junction, /var su macOS) il percorso reale della copia non basta.
      const gone: string[] = []
      for (const x of local) {
        const p = x.linked ? x.path : x.realPath
        for (const q of [p, x.path]) if (!gone.some((r) => samePath(r, q))) gone.push(q)
        if (retiring.some((r) => samePath(r, p))) continue
        retiring.push(p)
        this.push(
          rec,
          {
            op: 'retire',
            itemKey: req.key,
            path: p,
            detail: tr(`Sposta nel backup la copia di ${cand.name} in ${this.tilde(p, home)}${x.tracked ? ': è versionata in git, la rimozione va committata' : ''}`, `Move the copy of ${cand.name} in ${this.tilde(p, home)} to the backup${x.tracked ? ': it is tracked in git, the removal needs to be committed' : ''}`),
            auto: false,
            backup: true
          },
          { fp: await fingerprint(p) }
        )
      }
      const tracked = local.filter((x) => x.tracked)
      if (tracked.length)
        rec.plan.warnings.push(
          tr(`${cand.name}: ${tracked.length > 1 ? `${tracked.length} copie sono versionate` : `la copia in ${this.tilde(tracked[0].project!, home)} è versionata`} in git. Dopo l'applicazione git le vede come eliminate: committa la rimozione. I colleghi che usano quel repo avranno bisogno dell'installazione generale${offSkill ? ". Il collegamento che la accende in quel repo si crea dopo il commit, dal riallineamento" : ''}`, `${cand.name}: ${tracked.length > 1 ? `${tracked.length} copies are tracked` : `the copy in ${this.tilde(tracked[0].project!, home)} is tracked`} in git. After applying, git sees them as deleted: commit the removal. Teammates who use that repo will need the general installation${offSkill ? '. The link that turns it on in that repo is created after the commit, by the realignment' : ''}`)
        )
      if (offSkill) offs.push({ kind: 'skill', name, targets: targets as SkillTargetId[], repos, retiring: gone })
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
          if (a.state === 'unsupported' || a.state === 'conflict') rec.plan.warnings.push(`${this.tilde(status.repo, home)}: ${i.name} (${TARGET_APP_NAMES[a.app]}) ${a.detail}`)
    }
  }

  private async planAdoptMcp(c: Ctx, rec: PlanRecord, req: AdoptRequest, name: string): Promise<OffAdopt | undefined> {
    const home = c.paths.home
    const srcs = (await this.mcpSources(c)).get(name) ?? []
    const source = srcs.find((s) => s.copy.realPath === req.sourcePath)
    if (!source) {
      rec.plan.warnings.push(tr(`${name}: la definizione scelta non esiste più`, `${name}: the chosen definition no longer exists`))
      return
    }
    // Spento di default, acceso solo nei progetti scelti: niente voce utente in Claude, enabled = false in Codex.
    const repos: string[] = []
    for (const r of req.offExcept ?? []) {
      if (!(await isDir(r))) rec.plan.warnings.push(tr(`${name}: ${this.tilde(r, home)} non trovato, niente eccezione lì`, `${name}: ${this.tilde(r, home)} not found, no exception there`))
      else {
        const p = (await gitLayout(r)).project
        if (!repos.some((x) => samePath(x, p))) repos.push(p)
      }
    }
    const off = !!req.offExcept?.length
    const fromLabel = source.copy.label ?? this.tilde(source.copy.path, home)
    // Gli extra di ciascuna app vengono dalla copia di quell'app, così non si perdono (es. tool_timeout_sec di Codex).
    const codexCopy = source.kind === 'codex' ? source : srcs.find((s) => s.kind === 'codex')
    const openCodeCopy = source.kind === 'opencode' ? source : srcs.find((s) => s.kind === 'opencode' && !s.lossy)
    const likeClaude = (s: McpSource) => s.kind !== 'codex' && s.kind !== 'opencode'
    const claudeCopy = likeClaude(source) ? source : (srcs.find((s) => s.kind === 'claude') ?? srcs.find(likeClaude))
    const def = normalizeDef({ ...viewFor(source.def, 'core'), claude: claudeCopy?.def.claude, codex: codexCopy?.def.codex, opencode: openCodeCopy?.def.opencode })
    if (source.lossy) {
      rec.plan.warnings.push(`${name}: ${openCodeOnlyText()}`)
      return
    }
    const secrets = literalSecrets(def)
    if (secrets.length) {
      rec.plan.warnings.push(tr(`${name}: contiene un segreto in chiaro (${secrets.join(', ')}). Spostalo in una variabile d'ambiente e riprova`, `${name}: contains a plain-text secret (${secrets.join(', ')}). Move it to an environment variable and try again`))
      return
    }
    let targets = [...new Set(req.targets)].filter((t): t is McpTargetId => MCP_TARGETS.includes(t as McpTargetId))
    if (targets.some((t) => !this.hasTarget(c.paths, t))) {
      targets = targets.filter((t) => this.hasTarget(c.paths, t))
      rec.plan.warnings.push(this.noOpenCode(name))
    }
    if (def.transport === 'sse') {
      const no = targets.filter((t) => t !== 'mcp-claude').map((t) => TARGET_APP_NAMES[targetApp(t)])
      targets = targets.filter((t) => t === 'mcp-claude')
      for (const app of no) rec.plan.warnings.push(tr(`${name}: ${app} non supporta SSE, resta solo in Claude`, `${name}: ${app} doesn't support SSE, it stays only in Claude`))
    }
    if (!targets.length) {
      rec.plan.warnings.push(tr(`${name}: nessuna destinazione scelta`, `${name}: no destination chosen`))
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
        detail: tr(`Scrivi il server MCP ${name} nell'archivio, partendo da ${fromLabel}${ssotExists ? " (la versione già nell'archivio va nel backup)" : ''}`, `Write the MCP server ${name} into the library, starting from ${fromLabel}${ssotExists ? ' (the version already in the library goes to the backup)' : ''}`),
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
        rec.plan.warnings.push(tr(`${short} non leggibile: ${(e as Error).message}`, `${short} unreadable: ${(e as Error).message}`))
        continue
      }
      if (off && t === 'mcp-claude') {
        if (!cur) satisfied.push(t)
        else this.push(rec, { op: 'unlink', itemKey: req.key, target: t, path: file, detail: tr(`Togli ${name} dai server utente di Claude (${short}): spento di default, resta solo nei progetti scelti`, `Remove ${name} from Claude's user servers (${short}): off by default, it stays only in the chosen projects`), auto: false, backup: true }, { fp: entryFp(cur), mcp: { t, name } })
        continue
      }
      const want = withDefault(def, t, off ? 'off' : undefined)
      if (cur && sameEntry(t, cur, want)) {
        satisfied.push(t)
        continue
      }
      const state = !off ? '' : t === 'mcp-codex' ? tr(', spento (enabled = false)', ', off (enabled = false)') : tr(', spento (disabled)', ', off (disabled)')
      this.push(
        rec,
        cur
          ? { op: 'replace', itemKey: req.key, target: t, path: file, detail: tr(`In ${short}: sostituisci la voce ${name} con quella dell'archivio${state} (la precedente va nel backup)`, `In ${short}: replace the ${name} entry with the library's${state} (the previous one goes to the backup)`), auto: false, backup: true }
          : { op: 'link', itemKey: req.key, target: t, path: file, detail: tr(`Aggiungi ${name} a ${short}${state}`, `Add ${name} to ${short}${state}`), auto: false, backup: false },
        { fp: entryFp(cur), mcp: { t, name } }
      )
    }
    if (!off) for (const s of srcs) if (s.kind === 'project') rec.plan.warnings.push(tr(`${name}: resta anche la definizione nel ${s.copy.label} di ~/.claude.json, che lì ha la precedenza`, `${name}: the definition for the ${s.copy.label} in ~/.claude.json also stays, and takes precedence there`))
    // Voci nei .mcp.json dei progetti: si tolgono dove l'archivio lo accende (o ovunque, se acceso per tutti).
    for (const s of srcs.filter((x) => x.kind === 'mcpjson')) {
      const file = s.copy.path
      const short = this.tilde(file, home)
      if (off && !repos.some((r) => samePath(r, s.project!))) {
        rec.plan.warnings.push(tr(`${name}: resta nel ${short}, perché lì non si accende dall'archivio`, `${name}: stays in ${short}, because the library doesn't turn it on there`))
        continue
      }
      await this.pushEdit(rec, {
        op: 'repo',
        itemKey: req.key,
        edit: { kind: 'json', file, keyPath: ['mcpServers', name], value: undefined },
        detail: tr(`Togli ${name} da ${short}: lo fornisce l'archivio${s.copy.tracked ? ' (file versionato: modifica da committare)' : ''}`, `Remove ${name} from ${short}: the library provides it${s.copy.tracked ? ' (file tracked in git: change to commit)' : ''}`),
        auto: false
      })
      if (s.copy.tracked) rec.plan.warnings.push(tr(`${short} è versionato in git: dopo l'applicazione committa la modifica, e chi usa il repo senza PolyContext avrà bisogno del server installato a parte`, `${short} is tracked in git: after applying, commit the change; anyone using the repo without PolyContext will need the server installed separately`))
    }
    if (targets.includes('mcp-claude') && c.paths.orca.claudeHomes.length) {
      if (!off) rec.plan.warnings.push(tr(`${name}: Orca·Claude lo riceve da ~/.claude.json al prossimo avvio di una sessione Orca`, `${name}: Orca·Claude gets it from ~/.claude.json the next time an Orca session starts`))
      else if (srcs.some((s) => s.kind === 'orca'))
        rec.plan.warnings.push(tr(`${name}: Orca·Claude lo ha anche fra i server utente del suo profilo, e Orca non toglie le voci: nelle sessioni Orca resta acceso ovunque finché non lo togli lì`, `${name}: Orca·Claude also has it among its profile's user servers, and Orca doesn't remove entries: in Orca sessions it stays on everywhere until you remove it there`))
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
        rec.plan.warnings.push(tr(`${item.name}: manca nell'archivio. Recuperalo dalla cronologia git o smetti di gestirlo.`, `${item.name}: missing from the library. Recover it from the git history or stop managing it.`))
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
            if (o.kind === 'link') this.push(rec, { ...base, op: 'unlink', detail: tr(`Togli il collegamento globale ${short}: ${item.name} è spenta di default`, `Remove the global link ${short}: ${item.name} is off by default`), auto: true, backup: false }, { fp })
            else this.push(rec, { ...base, op: 'retire', detail: tr(`Sposta nel backup la copia globale ${short}: ${item.name} è spenta di default`, `Move the global copy ${short} to the backup: ${item.name} is off by default`), auto: false, backup: true }, { fp })
            break
          }
          case 'missing':
            if (t.target === 'claude-md') this.push(rec, { ...base, op: 'stub', detail: tr(`Crea ${short} con l'import dell'archivio`, `Create ${short} with the library import`), auto: true, backup: false }, { fp })
            else this.push(rec, { ...base, op: 'link', detail: tr(`Ricrea ${short} collegato all'archivio`, `Recreate ${short} linked to the library`), auto: true, backup: false }, { fp })
            break
          case 'no-import':
            this.push(rec, { ...base, op: 'stub', detail: tr(`Aggiungi in cima a ${short} l'import dell'archivio`, `Add the library import at the top of ${short}`), auto: true, backup: true }, { fp })
            break
          case 'wrong-link':
            this.push(rec, { ...base, op: 'replace', detail: tr(`${short}: ${t.detail}. Ricollega all'archivio`, `${short}: ${t.detail}. Relink to the library`), auto: true, backup: false }, { fp })
            break
          case 'copy-same':
            this.push(rec, { ...base, op: 'replace', detail: tr(`${short}: copia identica, sostituiscila con il collegamento`, `${short}: identical copy, replace it with the link`), auto: true, backup: true }, { fp })
            break
          case 'outdated':
            this.push(rec, { ...base, op: 'push', detail: tr(`${short}: aggiorna dalla versione dell'archivio`, `${short}: update from the library version`), auto: true, backup: true }, { fp })
            break
          case 'external-edit':
            this.push(rec, { ...base, op: 'pull', detail: tr(`${short} è stato modificato: porta la modifica nell'archivio e ricollega`, `${short} was changed: bring the change into the library and relink`), auto: true, backup: true }, { fp })
            break
          case 'conflict': {
            const group = `conflict:${item.key}:${t.target}`
            this.push(rec, { ...base, id: `${group}:push`, op: 'push', detail: tr(`${short}: tieni la versione dell'archivio (la copia va nel backup)`, `${short}: keep the library version (the copy goes to the backup)`), auto: false, backup: true }, { fp, group })
            const sameKind = !/al posto|should be/.test(t.detail ?? '')
            if (sameKind)
              this.push(rec, { ...base, id: `${group}:pull`, op: 'pull', detail: tr(`${short}: tieni questa versione (quella dell'archivio resta nella cronologia git)`, `${short}: keep this version (the library's stays in the git history)`), auto: false, backup: true }, { fp, group })
            break
          }
        }
      }
      for (const d of item.duplicates) {
        this.push(rec, { op: 'retire', itemKey: item.key, path: d, detail: tr(`Sposta nel backup il doppione ${this.tilde(d, home)} per evitare un possibile doppio caricamento in Codex`, `Move the duplicate ${this.tilde(d, home)} to backup to prevent Codex from potentially loading the skill twice`), auto: false, backup: true }, { fp: await fingerprint(d) })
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
      const w = tr(`${this.tilde(where, paths.home)}: è un file utente (la cartella è la home), qui non si scrivono eccezioni per repo`, `${this.tilde(where, paths.home)}: it's a user file (the folder is the home), per-repo exceptions aren't written here`)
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
          this.push(rec, { ...base, op: 'unlink', detail: tr(`Togli ${name} da ${short}: è spento di default, Claude lo riceve solo nei progetti che lo accendono`, `Remove ${name} from ${short}: it's off by default, Claude gets it only in the projects that turn it on`), auto: true, backup: true }, int)
          break
        case 'missing':
          this.push(rec, { ...base, op: 'link', detail: tr(`Aggiungi ${name} a ${short}`, `Add ${name} to ${short}`), auto: true, backup: false }, int)
          break
        case 'outdated':
          this.push(rec, { ...base, op: 'push', detail: tr(`${short}: aggiorna ${name} dalla versione dell'archivio`, `${short}: update ${name} from the library version`), auto: true, backup: true }, int)
          break
        case 'external-edit':
          this.push(rec, { ...base, op: 'pull', detail: tr(`${name} è stato modificato in ${short}: porta la modifica nell'archivio e nelle altre app`, `${name} was changed in ${short}: bring the change into the library and the other apps`), auto: true, backup: true }, int)
          break
        case 'conflict': {
          if (/non leggibile|unreadable/.test(t.detail ?? '')) {
            rec.plan.warnings.push(`${name}: ${short} ${t.detail}`)
            break
          }
          const group = `conflict:${item.key}:${target}`
          this.push(rec, { ...base, id: `${group}:push`, op: 'push', detail: tr(`${short}: tieni la versione di ${name} dell'archivio (quella attuale va nel backup)`, `${short}: keep the library version of ${name} (the current one goes to the backup)`), auto: false, backup: true }, { ...int, group })
          if (!/in chiaro|plain-text|solo OpenCode|only OpenCode/.test(t.detail ?? ''))
            this.push(rec, { ...base, id: `${group}:pull`, op: 'pull', detail: tr(`${short}: tieni questa versione di ${name} e portala nelle altre app`, `${short}: keep this version of ${name} and bring it to the other apps`), auto: false, backup: true }, { ...int, group })
          break
        }
        default:
          break
      }
    }
  }

  planTarget(key: string, app: TargetAppId, on: boolean): Promise<SyncPlan> {
    return this.exclusive(async () => {
      const c = await this.ctx()
      const next = structuredClone(c.manifest)
      const { kind, name } = splitKey(key)
      const table = kind === 'skill' ? next.skills : next.mcp
      const invalid = tr('Destinazione non valida o cambiata. Ripeti la scansione.', 'Invalid or changed destination. Scan again.')
      if (!Object.hasOwn(table, name) || !name || name.startsWith('.') || /[\\/:]/.test(name) ||
          !(['claude', 'codex'].includes(app) || (app === 'opencode' && kind === 'mcp')) || typeof on !== 'boolean') throw new Error(invalid)
      const entry = table[name]
      const targets: SyncTargetId[] = entry.targets
      const shared = kind === 'skill' && (targets.includes('agents') || next.skills[name].sharedCodex)
      const t = kind === 'mcp' ? `mcp-${app}` as const
        : app === 'claude' ? 'claude' : shared ? 'agents' : 'codex'
      if (targets.includes(t) === on) throw new Error(invalid)
      if (!this.hasTarget(c.paths, t)) throw new Error(this.noOpenCode(name))
      if (on) targets.push(t)
      else targets.splice(targets.indexOf(t), 1)
      const rec = this.newPlan('scope')
      rec.plan.targetChange = true
      if (t === 'agents') {
        if (on) delete next.skills[name].sharedCodex
        else next.skills[name].sharedCodex = true
        rec.plan.warnings.push(tr('Anche altri agenti leggono la cartella condivisa .agents/skills.', 'Other agents also read the shared .agents/skills folder.'))
      }
      const file = targetPath(c.paths, t, name)
      const manifest = path.join(c.root, MANIFEST_FILE)
      const agent = TARGET_APP_NAMES[app]
      const detail = on ? tr(`Distribuisci ${name} a ${agent}`, `Distribute ${name} to ${agent}`)
        : tr(`Interrompi la distribuzione di ${name} a ${agent}`, `Stop distributing ${name} to ${agent}`)
      const conflict = tr('La destinazione contiene una copia indipendente o modificata. Controllala in Archivio e backup.', 'The destination has an independent or changed copy. Review Library and backups.')
      const source = kind === 'skill' ? path.join(c.root, 'skills', name) : mcpFile(c.root, name)
      if (on && (await inspect(source)).kind !== (kind === 'skill' ? 'dir' : 'file')) throw new Error(invalid)
      this.push(rec, { op: 'scope', itemKey: key, path: manifest, detail, auto: false, backup: false },
        { manifest: next, manifestFp: await fingerprint(manifest), source, sourceFp: await fingerprint(source) })
      const op = on ? 'link' : 'unlink'
      const action = { op, itemKey: key, target: t, path: file, detail: this.tilde(file, c.paths.home), auto: false, backup: !on } as const
      if (t === 'mcp-claude' || t === 'mcp-codex' || t === 'mcp-opencode') {
        const def = await readDef(source)
        if (!def || literalSecrets(def).length || (on && t === 'mcp-codex' && def.transport === 'sse')) throw new Error(invalid)
        if (on && t === 'mcp-opencode' && def.transport === 'sse') throw new Error(unsupported(def, t)[0])
        const cur = await readEntry(t, file, name)
        // Una voce di OpenCode già uguale si registra soltanto: spesso il server c'era prima che OpenCode fosse una destinazione.
        if (cur && ((on && t !== 'mcp-opencode') || !sameEntry(t, cur, withDefault(def, t, entry.default)))) throw new Error(conflict)
        if (on) rec.plan.warnings.push(...unsupported(def, t))
        else if (cur) rec.plan.warnings.push(...this.shadowWarning(c, t, name))
        if (on ? !cur && (t !== 'mcp-claude' || entry.default !== 'off') : !!cur)
          this.push(rec, action, { mcp: { t, name }, fp: entryFp(cur) })
      } else {
        const dest = await inspect(file)
        if (dest.kind !== 'missing' && (on || dest.kind !== 'link' || !await pointsTo(file, source))) throw new Error(conflict)
        const alt = codexAlternative([t])
        if (on && alt && (await inspect(targetPath(c.paths, alt, name))).kind !== 'missing') throw new Error(conflict)
        if (on ? entry.default !== 'off' : dest.kind !== 'missing')
          this.push(rec, action, { fp: await fingerprint(file) })
      }
      // Ricalcola solo questa destinazione. Alla rimozione ritira le eccezioni locali, conservando le regole.
      const scoped: Manifest = { version: 1, skills: {}, mcp: {}, instructions: {}, repos: on ? next.repos : {} }
      if (t === 'mcp-claude' || t === 'mcp-codex' || t === 'mcp-opencode') scoped.mcp[name] = { targets: [t], default: entry.default }
      else scoped.skills[name] = { targets: [t], default: entry.default }
      for (const repo of Object.keys(next.repos)) {
        if (!overrideOf(next, key, repo)) continue
        const { edits, status } = await analyzeRepo(this.scopeCtx(c, scoped), repo, c.manifest)
        for (const e of edits) {
          if (e.op === 'trust' && !(on && t === 'mcp-codex' && (entry.default ?? 'on') !== overrideOf(next, key, repo))) continue
          await this.pushEdit(rec, e)
        }
        for (const a of status.items.find(i => i.key === key)?.apps ?? [])
          if (a.detail) rec.plan.warnings.push(repo + ' · ' + a.detail)
      }
      return rec.plan
    })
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
            rec.plan.warnings.push(tr(`${id}: plugin non installato`, `${id}: plugin not installed`))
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
            rec.plan.warnings.push(tr(`${ch.repo}: cartella non trovata`, `${ch.repo}: folder not found`))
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
            rec.plan.warnings.push(tr('Skill incluse con Codex: si accendono e spengono solo per l’utente, non per un repo', 'Skills included with Codex: they turn on and off only for the user, not per repo'))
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
          rec.plan.warnings.push(tr(`${ch.key}: chiave non valida`, `${ch.key}: invalid key`))
          continue
        }
        const entry = kind === 'skill' ? next.skills[name] : next.mcp[name]
        const what = kind === 'skill' ? tr(`la skill ${name}`, `the skill ${name}`) : tr(`il server MCP ${name}`, `the MCP server ${name}`)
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
          rec.plan.warnings.push(tr(`${name}: non è gestito dall'archivio, adottalo prima`, `${name}: not managed by the library, adopt it first`))
          continue
        }
        if (!ch.repo) {
          if (ch.value === 'inherit' || (entry.default ?? 'on') === ch.value) continue
          entry.default = ch.value
          lines.push(ch.value === 'on' ? tr(`${what} acceso ovunque`, `${what} on everywhere`) : tr(`${what} spento di default, acceso solo nei repo scelti`, `${what} off by default, on only in the chosen repos`))
          if (kind === 'mcp' && ch.value === 'off' && (entry.targets as McpTargetId[]).includes('mcp-claude')) {
            for (const p of await claudeProjectsWith(this.scopeCtx(c), name)) {
              if (overrideOf(next, ch.key, p)) continue
              setOverride(p, ch.key, 'on')
              rec.plan.warnings.push(tr(`${name} è già definito per ${this.tilde(p, home)} in ~/.claude.json: lì resta acceso (eccezione registrata)`, `${name} is already defined for ${this.tilde(p, home)} in ~/.claude.json: it stays on there (exception recorded)`))
            }
          }
          continue
        }
        if (!(await isDir(ch.repo))) {
          rec.plan.warnings.push(tr(`${ch.repo}: cartella non trovata`, `${ch.repo}: folder not found`))
          continue
        }
        const repo = (await gitLayout(ch.repo)).project
        if ((overrideOf(next, ch.key, repo) ?? 'inherit') === ch.value) continue
        setOverride(repo, ch.key, ch.value)
        lines.push(`${this.tilde(repo, home)}: ${name} ${ch.value === 'inherit' ? tr('segue il default', 'follows the default') : ch.value === 'on' ? tr('acceso', 'on') : tr('spento', 'off')}`)
      }
      // Copie di Orca (sola lettura) che non hanno ancora i nuovi default: un avviso per copia.
      if (rec.plan.actions.some((a) => a.op === 'user')) rec.plan.warnings.push(...orcaWarnings(orca))
      if (!lines.length) {
        if (!rec.plan.actions.length) rec.plan.warnings.push(tr('Nessuna modifica da applicare', 'No changes to apply'))
        return rec.plan
      }
      const manifestPath = path.join(c.root, MANIFEST_FILE)
      this.push(rec, { op: 'scope', itemKey: 'scope', path: manifestPath, detail: tr(`Registra nell'archivio: ${lines.join('; ')}`, `Record in the library: ${lines.join('; ')}`), auto: false, backup: false }, { manifest: next, manifestFp: await fingerprint(manifestPath) })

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
            this.push(rec, { op: 'unlink', itemKey: `skill:${name}`, target: t, path: p, detail: tr(`Togli il collegamento globale ${short}: ${name} si accende solo nei repo scelti`, `Remove the global link ${short}: ${name} turns on only in the chosen repos`), auto: false, backup: false }, { fp: await fingerprint(p) })
          else if (now === 'off' && o.kind !== 'missing') rec.plan.warnings.push(tr(`${short} non è un collegamento all'archivio: resta com'è`, `${short} is not a link to the library: it stays as it is`))
          else if (now === 'on' && o.kind === 'missing')
            this.push(rec, { op: 'link', itemKey: `skill:${name}`, target: t, path: p, detail: tr(`Ricrea ${short} collegato all'archivio: ${name} torna accesa ovunque`, `Recreate ${short} linked to the library: ${name} is on everywhere again`), auto: false, backup: false }, { fp: 'missing' })
        }
      }
      for (const [name, e] of Object.entries(next.mcp)) {
        const was = prev.mcp[name]?.default ?? 'on'
        const now = e.default ?? 'on'
        if (was === now) continue
        for (const t of e.targets) {
          if (!this.hasTarget(c.paths, t)) {
            rec.plan.warnings.push(this.noOpenCode(name))
            continue
          }
          const p = targetPath(c.paths, t, name)
          const cur = await readEntry(t, p, name).catch(() => undefined)
          const int: Internal = { fp: entryFp(cur), mcp: { t, name } }
          const short = this.tilde(p, home)
          if (t === 'mcp-claude') {
            if (now === 'off' && cur) this.push(rec, { op: 'unlink', itemKey: `mcp:${name}`, target: t, path: p, detail: tr(`Togli ${name} dai server utente di Claude (${short}): resta solo nei progetti che lo accendono`, `Remove ${name} from Claude's user servers (${short}): it stays only in the projects that turn it on`), auto: false, backup: true }, int)
            if (now === 'on' && !cur) this.push(rec, { op: 'link', itemKey: `mcp:${name}`, target: t, path: p, detail: tr(`Aggiungi ${name} ai server utente di Claude (${short})`, `Add ${name} to Claude's user servers (${short})`), auto: false, backup: false }, int)
          } else {
            const app = TARGET_APP_NAMES[targetApp(t)]
            const how = t === 'mcp-codex' ? 'enabled = false' : 'disabled'
            this.push(rec, { op: 'push', itemKey: `mcp:${name}`, target: t, path: p, detail: now === 'off' ? tr(`Spegni ${name} per ${app} a livello utente (${how} in ${short})`, `Turn off ${name} for ${app} at the user level (${how} in ${short})`) : tr(`Accendi ${name} per ${app} a livello utente (${short})`, `Turn on ${name} for ${app} at the user level (${short})`), auto: false, backup: true }, int)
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
            if (a.state === 'unsupported' || a.state === 'conflict') rec.plan.warnings.push(`${this.tilde(status.repo, home)}: ${i.name} (${TARGET_APP_NAMES[a.app]}) ${a.detail}`)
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
      rec.plan.warnings.push(tr(`${repo}: cartella non trovata`, `${repo}: folder not found`))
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
          rec.plan.warnings.push(tr(`${name}: per Codex resta accesa, perché Codex non ha un interruttore per repo per le skill (serve una skill dell'archivio spenta di default)`, `${name}: it stays on for Codex, because Codex has no per-repo switch for skills (it needs a library skill that is off by default)`))
          break
        }
    }
    if (want === 'on' && (await readSkillToggle(path.join(c.paths.codex.home, 'config.toml'), name).catch(() => undefined)) === false)
      rec.plan.warnings.push(tr(`${name}: per Codex resta spenta, perché [[skills.config]] in ~/.codex/config.toml la spegne per l'utente in tutti i repo`, `${name}: it stays off for Codex, because [[skills.config]] in ~/.codex/config.toml turns it off for the user in all repos`))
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
          const where = this.whereList(c, m.targets, name)
          this.push(rec, {
            op: 'unmanage',
            itemKey: key,
            path: mcpFile(c.root, name),
            detail: tr(`Smetti di gestire il server MCP ${name}: le voci in ${where} restano come sono, l'archivio pure`, `Stop managing the MCP server ${name}: the entries in ${where} stay as they are, and so does the library`),
            auto: false,
            backup: false
          })
          continue
        }
        const entry = kind === 'skill' ? c.manifest.skills[name] : c.manifest.instructions[name]
        if (!entry) continue
        const where = this.whereList(c, entry.targets, name)
        this.push(rec, {
          op: 'unmanage',
          itemKey: key,
          path: kind === 'skill' ? path.join(c.root, 'skills', name) : path.join(c.root, entry && 'file' in entry ? entry.file : INSTR_FILE),
          detail: tr(`Smetti di gestire ${kind === 'skill' ? `la skill ${name}` : 'le istruzioni globali'}: i collegamenti (${where}) diventano copie normali, l'archivio resta com'è`, `Stop managing ${kind === 'skill' ? `the skill ${name}` : 'the global instructions'}: the links (${where}) become regular copies, the library stays as it is`),
          auto: false,
          backup: false
        })
        if (kind === 'instructions' && entry.targets.includes('claude-md' as never))
          rec.plan.warnings.push(tr("CLAUDE.md continua a importare il file dell'archivio: toglilo a mano se non serve più", "CLAUDE.md keeps importing the library file: remove it by hand if it's no longer needed"))
      }
      return rec.plan
    })
  }

  /**
   * Rimozione di server MCP dell'archivio da tutte le app: il file dell'archivio e le eccezioni nel manifest,
   * le voci utente di Claude, Codex e OpenCode, le voci per progetto e le eccezioni nei repo scritte da PolyContext.
   * Tutto va nel backup. Le copie di Orca (sola lettura) e le definizioni locali diverse restano, con un avviso.
   */
  planRemove(keys: string[]): Promise<SyncPlan> {
    return this.exclusive(async () => {
      const c = await this.ctx()
      const home = c.paths.home
      const rec = this.newPlan('remove')
      const projects = (await this.opts.getProjects?.()) ?? []
      for (const key of keys) {
        let kind: SyncItemKind
        let name: string
        try {
          ;({ kind, name } = parseKey(key))
        } catch {
          rec.plan.warnings.push(tr(`${key}: chiave non valida`, `${key}: invalid key`))
          continue
        }
        if (kind !== 'mcp') {
          rec.plan.warnings.push(tr(`${name}: si rimuovono dalle app solo i server MCP; per skill e istruzioni c'è Smetti di gestire`, `${name}: only MCP servers can be removed from the apps; for skills and instructions use Stop managing`))
          continue
        }
        const m = c.manifest.mcp[name]
        if (!m) {
          rec.plan.warnings.push(tr(`${name}: non è gestito dall'archivio`, `${name}: not managed by the library`))
          continue
        }
        const ssot = mcpFile(c.root, name)
        const def = await readDef(ssot).catch(() => undefined)
        const fp = await fingerprint(ssot)
        this.push(
          rec,
          {
            op: 'remove',
            itemKey: key,
            path: ssot,
            detail: tr(`Togli il server MCP ${name} dall'archivio, con le sue eccezioni per repo`, `Remove the MCP server ${name} from the library, with its per-repo exceptions`),
            auto: false,
            backup: fp !== 'missing'
          },
          { fp }
        )
        for (const t of MCP_TARGETS) {
          if (!this.hasTarget(c.paths, t)) {
            if (m.targets.includes(t)) rec.plan.warnings.push(this.noOpenCode(name))
            continue
          }
          const file = targetPath(c.paths, t, name)
          const short = this.tilde(file, home)
          let cur: Record<string, unknown> | undefined
          try {
            cur = await readEntry(t, file, name)
          } catch (e) {
            rec.plan.warnings.push(tr(`${short} non leggibile: ${(e as Error).message}`, `${short} unreadable: ${(e as Error).message}`))
            continue
          }
          if (!cur) continue
          if (!m.targets.includes(t)) {
            rec.plan.warnings.push(tr(`${name}: resta in ${short}, dove l'archivio non lo gestisce`, `${name}: stays in ${short}, where the library doesn't manage it`))
            continue
          }
          rec.plan.warnings.push(...this.shadowWarning(c, t, name))
          this.push(rec, { op: 'unlink', itemKey: key, target: t, path: file, detail: tr(`Togli ${name} da ${short}`, `Remove ${name} from ${short}`), auto: false, backup: true }, { fp: entryFp(cur), mcp: { t, name } })
        }
        const r = await mcpRemovalEdits(this.scopeCtx(c), name, def, projects)
        for (const e of r.edits) await this.pushEdit(rec, e)
        rec.plan.warnings.push(...r.warnings)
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
        rec.plan.warnings.push(tr(`installed_plugins.json non leggibile: ${(e as Error).message}`, `installed_plugins.json unreadable: ${(e as Error).message}`))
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
              ? tr(`${r.id} non è installato per Claude${where}`, `${r.id} is not installed for Claude${where}`)
              : codex.has(r.id)
                ? tr(`${r.id} è un plugin di Codex: PolyContext disinstalla solo i plugin di Claude`, `${r.id} is a Codex plugin: PolyContext uninstalls only Claude plugins`)
                : tr(`${r.id} non è installato per Claude`, `${r.id} is not installed for Claude`)
          )
          continue
        }
        for (const i of found) if (!chosen.some((x) => sameInstall(x, i))) chosen.push(i)
      }
      const pluginsFile = installedPluginsFile(c.paths)
      for (const i of chosen) {
        const settings = scopeSettingsFile(c.paths, i)
        if (!settings) {
          rec.plan.warnings.push(tr(`${i.id}: installazione di progetto senza cartella del progetto in installed_plugins.json`, `${i.id}: project installation without a project folder in installed_plugins.json`))
          continue
        }
        const cwd = i.scope === 'user' ? home : i.projectPath!
        if (!(await isDir(cwd))) {
          rec.plan.warnings.push(tr(`${i.id}: la cartella del progetto ${this.tilde(cwd, home)} non c'è più`, `${i.id}: the project folder ${this.tilde(cwd, home)} no longer exists`))
          continue
        }
        const files = [settings, pluginsFile]
        const kept = (await Promise.all(files.map(async (f) => ((await exists(f)) ? this.tilde(f, home) : undefined)))).filter(Boolean)
        const where = i.scope === 'user' ? scopeLabel('user') : `${scopeLabel(i.scope)}: ${this.tilde(i.projectPath!, home)}`
        this.push(
          rec,
          {
            id: `uninstall:${i.id}:${i.scope}:${i.projectPath ?? ''}`,
            op: 'uninstall',
            itemKey: `plugin:${i.id}`,
            path: settings,
            detail: tr(`Disinstalla il plugin ${i.id}${i.version ? ` ${i.version}` : ''} da Claude (${where}) con claude plugin uninstall --scope ${i.scope} --keep-data. Prima copia nel backup ${kept.join(' e ')}`, `Uninstall the plugin ${i.id}${i.version ? ` ${i.version}` : ''} from Claude (${where}) with claude plugin uninstall --scope ${i.scope} --keep-data. First copy ${kept.join(' and ')} to the backup`),
            auto: false,
            backup: true
          },
          { uninstall: { inst: i, files, cwd } }
        )
        if (i.scope === 'project') rec.plan.warnings.push(tr(`${this.tilde(settings, home)} è il file condiviso del progetto: la modifica arriva ai colleghi quando la committi`, `${this.tilde(settings, home)} is the project's shared file: the change reaches your teammates when you commit it`))
      }
      if (!rec.plan.actions.length) return rec.plan
      const ids = [...new Set(chosen.map((i) => i.id))]
      for (const id of ids)
        if (all.filter((i) => i.id === id).every((i) => chosen.some((x) => sameInstall(x, i))))
          rec.plan.warnings.push(
            tr(`${id}: è l'ultima installazione. Claude Code cancella anche le opzioni e i segreti salvati del plugin, che il ripristino non rimette; i dati in ~/.claude/plugins/data restano (--keep-data). La cartella della versione resta in cache per 14 giorni, poi Claude Code la cancella: dopo, per tornare indietro serve reinstallarlo`, `${id}: it's the last installation. Claude Code also deletes the plugin's saved options and secrets, which a restore doesn't bring back; the data in ~/.claude/plugins/data stays (--keep-data). The version folder stays in the cache for 14 days, then Claude Code deletes it: after that, going back requires reinstalling it`)
          )
      rec.plan.warnings.push(
        tr("Applicare avvia Claude Code, una volta per operazione (claude plugin uninstall). Vale anche per Orca·Claude, che usa la stessa cartella dei plugin. Se Claude Code è aperto, il plugin resta caricato fino alla prossima sessione", 'Applying starts Claude Code, once per operation (claude plugin uninstall). This also applies to Orca·Claude, which uses the same plugin folder. If Claude Code is open, the plugin stays loaded until the next session')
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
      if (info.error) rec.plan.warnings.push(tr(`${shown} attuale non è valido (${info.error}): si riparte dalla regola predefinita e il file di adesso va nel backup`, `The current ${shown} is not valid (${info.error}): starting over from the default rule, and the current file goes to the backup`))
      const ed = editRules(info.rules, change)
      if (ed.missing.length) rec.plan.warnings.push(tr(`Regole non trovate: ${[...new Set(ed.missing)].join(', ')}`, `Rules not found: ${[...new Set(ed.missing)].join(', ')}`))
      if (!ed.added.length && !ed.changed.length && !ed.removed.length && !ed.reordered && !info.error) return rec.plan
      let rules: Rule[]
      try {
        rules = parseRules(rulesYaml(ed.rules))
      } catch (e) {
        rec.plan.warnings.push(tr(`Le regole proposte non sono valide: ${(e as Error).message}`, `The proposed rules are not valid: ${(e as Error).message}`))
        return rec.plan
      }
      if (!rules.length) {
        rec.plan.warnings.push(tr('Senza regole il file non sarebbe valido e varrebbe la regola predefinita: tienine almeno una', 'Without rules the file would not be valid and the default rule would apply: keep at least one'))
        return rec.plan
      }
      const text = rulesYaml(rules)
      const q = (l: string[]) => l.map((n) => `«${n}»`).join(', ')
      const what = [
        ed.added.length && tr(`aggiunge ${q(ed.added)}`, `adds ${q(ed.added)}`),
        ed.changed.length && tr(`cambia ${q(ed.changed)}`, `changes ${q(ed.changed)}`),
        ed.removed.length && tr(`toglie ${q(ed.removed)}`, `removes ${q(ed.removed)}`),
        ed.reordered && tr(`ordine: ${q(rules.map((r) => r.name))}`, `order: ${q(rules.map((r) => r.name))}`)
      ].filter(Boolean)
      this.push(
        rec,
        {
          id: `rules:${RULES_FILE}`,
          op: 'rules',
          itemKey: 'rules',
          path: file,
          detail: tr(
            `${info.exists ? 'Riscrivi' : 'Crea'} ${shown}: ${what.join('; ') || 'riscrive il file non valido'}${info.exists ? '. La versione attuale va nel backup' : ''}`,
            `${info.exists ? 'Rewrite' : 'Create'} ${shown}: ${what.join('; ') || 'rewrites the invalid file'}${info.exists ? '. The current version goes to the backup' : ''}`
          ),
          auto: false,
          backup: info.exists,
          preview: text
        },
        { fp: await fingerprint(file), rulesText: text }
      )
      if (!info.exists) rec.plan.warnings.push(tr(`${shown} non c'è: finora valeva la regola predefinita «${info.rules.map((r) => r.name).join('», «')}», che resta solo se è fra quelle proposte`, `${shown} doesn't exist: until now the default rule «${info.rules.map((r) => r.name).join('», «')}» applied, and it stays only if it's among the proposed ones`))
      if (effect) rec.plan.notes = await effect(info.rules, rules, [...ed.added, ...ed.changed]).catch((e) => [tr(`Effetto sui suggerimenti non calcolato: ${(e as Error).message}`, `Effect on suggestions not calculated: ${(e as Error).message}`)])
      return rec.plan
    })
  }

  /**
   * Modifiche ai file di configurazione proposte dal copilota (proponi_modifica): un'operazione per file, con il diff.
   * Solo nei percorsi che il copilota può leggere, mai nei profili di Orca; il backup tiene le chiavi toccate o il file intero.
   */
  planEdit(ops: EditOp[], access?: RepoAccess): Promise<SyncPlan> {
    return this.exclusive(async () => {
      const c = await this.ctx()
      const home = c.paths.home
      const rec = this.newPlan('edit')
      const scope = configScope(c.paths, (await this.opts.getProjects?.()) ?? [], c.root)
      if (access) scope.access = (root, file) => {
        rec.repoAccessRequested = true
        return access(root, file)
      }
      const groups = new Map<string, EditOp[]>()
      for (const o of ops) {
        const k = normalize(path.resolve(expandHome(o.file.trim(), home)))
        groups.set(k, [...(groups.get(k) ?? []), o])
      }
      for (const list of groups.values()) {
        const file = list[0].file
        let fe: FileEdit | undefined
        try {
          fe = await planFileEdit(scope, file, list)
        } catch (e) {
          if (e instanceof ConfigPathError) rec.plan.warnings.push(e.message)
          else if (e instanceof DocEditError) rec.plan.warnings.push(`${file}: ${e.message}`)
          else rec.plan.warnings.push(tr(`${file}: non riuscito (${(e as Error).message})`, `${file}: failed (${(e as Error).message})`))
          continue
        }
        if (!fe) {
          rec.plan.warnings.push(tr(`${file}: nessuna modifica, è già così`, `${file}: no change, it is already like that`))
          continue
        }
        const shown = this.tilde(fe.path, home)
        const via = normalize(fe.real) !== normalize(fe.path) ? tr(` (porta a ${this.tilde(fe.real, home)})`, ` (leads to ${this.tilde(fe.real, home)})`) : ''
        const detail =
          fe.kind === 'delete'
            ? tr(`Elimina ${shown}${via}: il file va nel backup`, `Delete ${shown}${via}: the file goes to the backup`)
            : fe.kind === 'write'
              ? fe.creates
                ? tr(`Crea ${shown}${via}`, `Create ${shown}${via}`)
                : tr(`Riscrivi ${shown}${via}: la versione di adesso va nel backup`, `Rewrite ${shown}${via}: the current version goes to the backup`)
              : tr(`${fe.creates ? 'Crea' : 'Modifica'} ${shown}${via}: ${describeOps(list).join('; ')}`, `${fe.creates ? 'Create' : 'Change'} ${shown}${via}: ${describeOps(list).join('; ')}`)
        this.push(rec, { id: `edit:${fe.path}`, op: 'edit', itemKey: '', path: fe.path, detail, auto: false, backup: true, diff: fe.diff }, { fileEdit: fe })
      }
      return rec.plan
    })
  }

  /**
   * Perché un piano in anteprima non si può applicare senza chiedere (undefined: si può). Basso rischio: ogni operazione
   * spuntata ha il backup e riguarda file non versionati in git, niente da installare o disinstallare, e nelle modifiche
   * ai file nessuna chiave che esegue comandi, dà permessi o aggiunge server. Un piano che aggiunge o cambia un server MCP
   * aspetta sempre l'utente: la voce avvia un programma o si collega a un indirizzo.
   */
  async autoApplyBlock(planId: string): Promise<string | undefined> {
    const rec = this.plans.get(planId)
    if (!rec) return tr('l’anteprima è scaduta', 'the preview has expired')
    const kind = rec.plan.kind
    if (kind === 'install' || kind === 'uninstall') return tr('installa o disinstalla qualcosa', 'it installs or uninstalls something')
    if (kind === 'restore') return tr('è un ripristino', 'it is a restore')
    if (rec.repoAccessRequested) return tr('la modifica richiede il tuo consenso sul progetto', 'this project change needs your approval')
    if (rec.references) return tr('la condivisione delle skill richiede conferma', 'skill sharing requires confirmation')
    const ids = defaultChecks(rec.plan)
    const chosen = rec.plan.actions.filter((a) => ids.has(a.id))
    if (!chosen.length) return tr('nessuna operazione', 'no operations')
    const home = (await this.opts.getPaths()).home
    for (const a of chosen) {
      if (!a.backup) return tr(`«${a.detail}» non ha un backup`, `“${a.detail}” has no backup`)
      const int = rec.internals.get(a.id) ?? {}
      if (int.mcp && a.op !== 'unlink') return tr(`cambia il server MCP ${int.mcp.name} in ${this.tilde(a.path, home)}`, `it changes the MCP server ${int.mcp.name} in ${this.tilde(a.path, home)}`)
      const real = int.fileEdit?.real
      if ((await isTracked(a.path)) || (real && normalize(real) !== normalize(a.path) && (await isTracked(real))))
        return tr(`${this.tilde(a.path, home)} è versionato in git`, `${this.tilde(a.path, home)} is versioned in git`)
      if (int.fileEdit?.risky) return `${this.tilde(a.path, home)}: ${int.fileEdit.risky}`
    }
    return undefined
  }

  planRestore(backupId: string): Promise<SyncPlan> {
    return this.exclusive(async () => {
      const b = await readBackup(this.backupsRoot, backupId)
      const rec = this.newPlan('restore')
      if (!b) {
        rec.plan.warnings.push(tr('Backup non trovato', 'Backup not found'))
        return rec.plan
      }
      const home = (await this.opts.getPaths()).home
      for (const [i, e] of b.entries.entries()) {
        if (e.bridgeHooks) {
          const { previous, next } = e.bridgeHooks
          if (previous) rec.plan.items = [{ key: 'bridge:hooks', title: tr('Ripristina gli hook di Poly Bridge', 'Restore Poly Bridge hooks'), checked: false, risk: 'high' }]
          this.push(rec, {
            id: 'restore:' + b.id + ':' + i, op: 'restore', itemKey: 'bridge:hooks', path: e.originalPath, auto: false, backup: true,
            detail: tr('Ripristina gli hook di Poly Bridge · ', 'Restore Poly Bridge hooks · ') + this.tilde(e.originalPath, home),
            diff: unifiedDiff(next ?? '', previous ?? '')
          }, { restoreHooks: { target: e.originalPath, previous: next, next: previous, adapters: [] } })
          continue
        }
        if (e.reference) {
          this.push(rec, {
            id: `restore:${b.id}:${i}`, op: 'restore', itemKey: '', path: e.originalPath, auto: false, backup: true,
            detail: tr(`Ripristina il collegamento di Poly Bridge in ${this.tilde(e.originalPath, home)}`, `Restore Poly Bridge link state at ${this.tilde(e.originalPath, home)}`)
          }, { restoreReference: { expected: e.reference.expected, next: e.linkTarget } })
          continue
        }
        if (e.kind === 'value' && (e.format === 'doc' || e.format === 'text')) {
          const stored = (await this.backupMcpEntry(b.dir, e.stored)) ?? {}
          const shown = this.tilde(e.originalPath, home)
          const key = e.keyPath ?? []
          const repo = typeof stored.repo === 'string' ? stored.repo : undefined
          const mode = typeof stored.mode === 'number' ? stored.mode & 0o777 : undefined
          const edit: RepoEdit =
            e.format === 'doc'
              ? { kind: 'doc', file: e.originalPath, key, value: 'v' in stored ? { v: stored.v } : undefined, repo }
              : { kind: 'text', file: e.originalPath, text: typeof stored.text === 'string' ? stored.text : undefined, repo, mode }
          const back = e.format === 'doc' ? 'v' in stored : typeof stored.text === 'string'
          const detail =
            e.format === 'doc'
              ? back
                ? tr(`Rimetti ${key.join('.')} in ${shown} com'era`, `Put ${key.join('.')} in ${shown} back as it was`)
                : tr(`Togli ${key.join('.')} da ${shown}: prima non c'era`, `Remove ${key.join('.')} from ${shown}: it wasn't there before`)
              : back
                ? tr(`Rimetti ${shown} com'era (la versione di adesso va in un nuovo backup)`, `Put ${shown} back as it was (the current version goes to a new backup)`)
                : tr(`Togli ${shown}: prima non c'era (va in un nuovo backup)`, `Remove ${shown}: it wasn't there before (it goes to a new backup)`)
          this.push(rec, { id: `restore:${b.id}:${i}`, op: 'restore', itemKey: '', path: e.originalPath, detail, auto: false, backup: true }, { backupId: b.id, entryIndex: i, edit, editFp: await editFp(edit) })
          continue
        }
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
              detail: tr(`Rimetti ${(e.keyPath ?? []).join(' › ')} in ${this.tilde(e.originalPath, home)} com'era${prevValue === undefined ? ' (prima non c’era)' : ''}`, `Put ${(e.keyPath ?? []).join(' › ')} in ${this.tilde(e.originalPath, home)} back as it was${prevValue === undefined ? ' (it wasn’t there before)' : ''}`),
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
          if (orphan && !(await isDir(dir))) rec.plan.warnings.push(tr(`${this.tilde(dir, home)} non c'è più: Claude Code l'ha già cancellata, per riavere il plugin va reinstallato`, `${this.tilde(dir, home)} no longer exists: Claude Code has already deleted it, to get the plugin back you need to reinstall it`))
          else if (await exists(e.originalPath))
            this.push(
              rec,
              {
                id: `restore:${b.id}:${i}`,
                op: 'restore',
                itemKey: '',
                path: e.originalPath,
                detail: orphan
                  ? tr(`Togli .orphaned_at da ${this.tilde(dir, home)}: Claude Code non cancella più la cartella del plugin`, `Remove .orphaned_at from ${this.tilde(dir, home)}: Claude Code no longer deletes the plugin folder`)
                  : tr(`Togli ${this.tilde(e.originalPath, home)}: prima non c'era (ciò che c'è ora va in un nuovo backup)`, `Remove ${this.tilde(e.originalPath, home)}: it wasn't there before (what's there now goes to a new backup)`),
                auto: false,
                backup: !orphan
              },
              { backupId: b.id, entryIndex: i, fp: await fingerprint(e.originalPath) }
            )
          continue
        }
        if (e.kind === 'mcp') {
          const t = e.mcpTarget!
          if (!this.hasTarget(await this.opts.getPaths(), t)) {
            rec.plan.warnings.push(this.noOpenCode(e.mcpName!))
            continue
          }
          const prev = await this.backupMcpEntry(b.dir, e.stored)
          this.push(
            rec,
            {
              id: `restore:${b.id}:${i}`,
              op: 'restore',
              itemKey: `mcp:${e.mcpName}`,
              path: e.originalPath,
              detail:
                prev === undefined
                  ? tr(`Togli ${e.mcpName} da ${this.tilde(e.originalPath, home)} (prima non c'era) e smetti di sincronizzarlo lì`, `Remove ${e.mcpName} from ${this.tilde(e.originalPath, home)} (it wasn't there before) and stop syncing it there`)
                  : tr(`Rimetti in ${this.tilde(e.originalPath, home)} la voce ${e.mcpName} com'era e smetti di sincronizzarla lì`, `Put the ${e.mcpName} entry in ${this.tilde(e.originalPath, home)} back as it was and stop syncing it there`),
              auto: false,
              backup: true
            },
            { backupId: b.id, entryIndex: i, fp: entryFp(await readEntry(t, e.originalPath, e.mcpName!).catch(() => undefined)), mcp: { t, name: e.mcpName! } }
          )
          continue
        }
        const occ = await inspect(e.originalPath)
        const what = e.kind === 'link' ? tr(`il link verso ${this.tilde(e.linkTarget ?? '?', home)}`, `the link to ${this.tilde(e.linkTarget ?? '?', home)}`) : e.kind === 'dir' ? tr('la cartella', 'the folder') : tr('il file', 'the file')
        this.push(
          rec,
          {
            id: `restore:${b.id}:${i}`,
            op: 'restore',
            itemKey: '',
            path: e.originalPath,
            detail: tr(`Rimetti in ${this.tilde(e.originalPath, home)} ${what}${occ.kind !== 'missing' ? ' (ciò che c’è ora va in un nuovo backup)' : ''}`, `Put ${what} back in ${this.tilde(e.originalPath, home)}${occ.kind !== 'missing' ? ' (what’s there now goes to a new backup)' : ''}`),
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
      if (!rec) throw new Error(tr("Anteprima scaduta: rigenerala prima di applicare", 'Preview expired: regenerate it before applying'))
      this.plans.delete(planId)
      const res = await this.applyRecord(rec, new Set(actionIds), 'utente')
      await this.restartWatcher()
      return res
    })
  }

  private async applyRecord(rec: PlanRecord, ids: Set<string>, source: Source): Promise<SyncApplyResult> {
    const fields = { plan: rec.plan.id, kind: rec.plan.kind, source }
    const started = Date.now()
    this.opts.diagnostics?.record('sync.apply', 'start', fields)
    try {
      const result = await this.executeRecord(rec, ids, source)
      const outcome = result.failed.length && !result.applied ? 'error' : result.failed.length || result.skipped.length ? 'partial' : 'ok'
      this.opts.diagnostics?.record('sync.apply', outcome, {
        ...fields, durationMs: Date.now() - started, applied: result.applied, failed: result.failed.length, skipped: result.skipped.length
      })
      return result
    } catch (error) {
      this.opts.diagnostics?.record('sync.apply', 'error', { ...fields, durationMs: Date.now() - started, error })
      throw error
    }
  }

  private async executeRecord(rec: PlanRecord, ids: Set<string>, source: Source): Promise<SyncApplyResult> {
    const result: SyncApplyResult = { applied: 0, skipped: [], failed: [], committed: false }
    const c = await this.ctx()
    if (rec.plan.targetChange) {
      for (const a of rec.plan.actions) {
        const int = rec.internals.get(a.id)!
        if (!ids.has(a.id) || await this.isStale(c, a, int))
          throw new Error(tr('Conferma il piano completo con una nuova anteprima.', 'Confirm the entire plan with a new preview.'))
      }
    }
    if (rec.references) {
      const { changes } = await this.referenceChanges(c, rec.references)
      const current = new Map(changes.map(r => [r.target, r]))
      for (const a of rec.plan.actions) if (ids.has(a.id) &&
        JSON.stringify(current.get(a.path)) !== JSON.stringify(rec.internals.get(a.id)?.reference))
        throw new Error(tr('Sorgente, destinazione o plugin cambiati. Ripeti l’anteprima.', 'Source, target or plugins changed. Preview again.'))
    }
    if (rec.libraryRoot) {
      const adoption = rec.plan.actions.find(a => a.op === 'adopt')
      if (!adoption || !ids.has(adoption.id) || !samePath(rec.libraryRoot, c.root) || (await inspect(adoption.path)).kind !== 'missing')
        throw new Error(tr('Verifica l’archivio e conferma l’adozione con una nuova anteprima.', 'Check the library and confirm adoption with a new preview.'))
    }
    const label = {
      adopt: tr('adozione', 'adoption'),
      realign: tr('riallineamento', 'realignment'),
      unmanage: tr('fine gestione', 'stop managing'),
      restore: tr('ripristino backup', 'backup restore'),
      scope: tr('interruttori per repo', 'per-repo switches'),
      uninstall: tr('disinstallazione plugin', 'plugin uninstall'),
      rules: tr('regole dei suggerimenti', 'suggestion rules'),
      remove: tr('rimozione dalle app', 'removal from the apps'),
      install: tr('installazione di skill', 'skill installation'),
      edit: tr('modifica dei file', 'file changes')
    }[rec.plan.kind]
    if (rec.plan.kind === 'scope' && rec.plan.actions.some((a) => a.op === 'scope') && !rec.plan.actions.some((a) => a.op === 'scope' && ids.has(a.id)))
      throw new Error(tr("Serve anche la modifica dell'archivio: senza, il riallineamento annullerebbe le altre", "The library change is needed too: without it, the realignment would undo the others"))
    if (rec.plan.kind === 'adopt' || rec.plan.kind === 'install') await ensureArchive(c.root)
    this.applying = true
    this.emit('status', { ...(this.last ?? (await this.computeStatus())), busy: true })
    const session = new BackupSession(this.backupsRoot, `${label}${source === 'utente' ? '' : ` (${source === 'scansione' ? tr('scansione', 'scan') : source})`}`)
    const logs: SyncLogEntry[] = []
    const appliedTargets = new Map<string, Set<SyncTargetId>>()
    const groupsDone = new Set<string>()
    try {
      // Fotografia dell'archivio prima di toccarlo.
      const localReferences = !!rec.references || [...rec.internals.values()].every(i => i.restoreReference || i.restoreHooks)
      if (!localReferences) await commitAll(c.root, tr('PolyContext: modifiche nell’archivio prima di applicare un piano', 'PolyContext: library changes before applying a plan')).catch(() => false)
      const actions = rec.plan.actions.filter((a) => ids.has(a.id)).sort((a, b) => OP_ORDER[a.op] - OP_ORDER[b.op])
      for (const a of actions) {
        const int = rec.internals.get(a.id) ?? {}
        const entry: SyncLogEntry = { at: new Date().toISOString(), source, op: a.op, itemKey: a.itemKey, path: a.path, ok: true, detail: a.detail }
        try {
          if (int.group) {
            if (groupsDone.has(int.group)) {
              result.skipped.push({ id: a.id, reason: tr('scelta alternativa già applicata', 'alternative choice already applied') })
              continue
            }
            groupsDone.add(int.group)
          }
          // Adozione: eccezioni nei progetti e copie da togliere hanno senso solo se l'elemento entra davvero nell'archivio.
          if ((rec.libraryRoot && a.op !== 'adopt') || ((rec.plan.kind === 'adopt' || rec.plan.kind === 'install') && (a.op === 'repo' || a.op === 'trust' || a.op === 'retire'))) {
            const ok = (x: SyncAction) => x.op === 'adopt' && !result.failed.some((f) => f.id === x.id) && !result.skipped.some((k) => k.id === x.id)
            if (!actions.some((x) => ok(x) && (x.itemKey === a.itemKey || (a.op === 'trust' && !!rec.internals.get(x.id)?.repos?.length)))) {
              result.skipped.push({ id: a.id, reason: tr("serve anche l'adozione nell'archivio", 'adoption into the library is needed too') })
              continue
            }
          }
          // Rimozione: le voci nelle app si tolgono solo se il server esce davvero dall'archivio, che altrimenti le rimetterebbe.
          if (rec.plan.kind === 'remove' && a.op !== 'remove') {
            const ok = (x: SyncAction) => x.op === 'remove' && x.itemKey === a.itemKey && !result.failed.some((f) => f.id === x.id) && !result.skipped.some((k) => k.id === x.id)
            if (!actions.some(ok)) {
              result.skipped.push({ id: a.id, reason: tr("serve anche la rimozione dall'archivio: senza, il riallineamento rimetterebbe la voce", 'removal from the library is needed too: without it, realignment would put the entry back') })
              continue
            }
          }
          if (rec.plan.targetChange && (result.failed.length || result.skipped.length)) {
            result.skipped.push({ id: a.id, reason: tr('Piano interrotto', 'Plan interrupted') })
            continue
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
          this.opts.diagnostics?.record('sync.action', 'error', { plan: rec.plan.id, source, op: a.op, error: e })
          entry.ok = false
          entry.detail = tr(`${a.detail} — errore: ${(e as Error).message}`, `${a.detail} — error: ${(e as Error).message}`)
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
        (!rec.plan.targetChange || (!result.failed.length && !result.skipped.length)) &&
        !localReferences && actions.some((a) => a.op === 'adopt' || a.op === 'unmanage' || a.op === 'remove' || a.op === 'restore' || (a.op === 'scope' && !result.failed.some((f) => f.id === a.id) && !result.skipped.some((x) => x.id === a.id))) &&
        (await isDir(c.root))
      )
        await saveManifest(c.root, c.manifest)
      if (session.used) result.backupId = session.id
      const summary = actions
        .filter((a) => !result.failed.some((f) => f.id === a.id) && !result.skipped.some((s) => s.id === a.id))
        .map((a) => `- ${a.detail}`)
      // Un piano di soli plugin scrive nei repo e può girare senza archivio: niente commit in quel caso.
      if (!localReferences && summary.length && (await isDir(c.root))) {
        try {
          result.committed = await commitAll(c.root, tr(`PolyContext: ${label}${source === 'utente' ? '' : ` automatico (${source})`}\n\n${summary.join('\n')}`, `PolyContext: ${label}${source === 'utente' ? '' : ` automatic (${source === 'scansione' ? 'scan' : source})`}\n\n${summary.join('\n')}`))
          if (result.committed) logs.push({ at: new Date().toISOString(), source, op: 'commit', itemKey: '', path: c.root, ok: true, detail: tr(`Commit nell'archivio: ${label}`, `Commit in the library: ${label}`) })
        } catch (e) {
          this.opts.diagnostics?.record('sync.commit', 'error', { plan: rec.plan.id, source, error: e })
          logs.push({ at: new Date().toISOString(), source, op: 'commit', itemKey: '', path: c.root, ok: false, detail: tr(`Commit non riuscito: ${(e as Error).message}`, `Commit failed: ${(e as Error).message}`) })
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
    if (int.fileEdit) return (await fileEditFp(int.fileEdit)) !== int.fileEdit.fp ? tr('il file è cambiato dopo l’anteprima', 'the file changed after the preview') : undefined
    if (int.uninstall) {
      const now = await claudeInstallations(c.paths).catch(() => undefined)
      if (!now) return tr('installed_plugins.json non è più leggibile', 'installed_plugins.json is no longer readable')
      return now.some((i) => sameInstall(i, int.uninstall!.inst)) ? undefined : tr('il plugin non è più installato in quello scope', 'the plugin is no longer installed in that scope')
    }
    if (int.manifestFp !== undefined && (!samePath(a.path, path.join(c.root, MANIFEST_FILE)) || await fingerprint(a.path) !== int.manifestFp))
      return tr('l’archivio è cambiato dopo l’anteprima', 'the library changed after the preview')
    if (int.edit) return (await editFp(int.edit)) !== int.editFp ? tr('il valore è cambiato dopo l’anteprima', 'the value changed after the preview') : undefined
    if (int.mcpSrc) {
      const name = parseKey(a.itemKey).name
      const src = (await this.mcpSources(c)).get(name)?.find((s) => s.copy.realPath === int.mcpSrc!.realPath)
      if (!src || defHash(src.def) !== int.mcpSrc.hash) return tr('la definizione sorgente è cambiata dopo l’anteprima', 'the source definition changed after the preview')
      return undefined
    }
    if (int.mcp) {
      if (!this.hasTarget(c.paths, int.mcp.t)) return this.noOpenCode(int.mcp.name)
      if (int.mcp.t === 'mcp-opencode' && a.op !== 'restore' && !samePath(a.path, targetPath(c.paths, int.mcp.t, int.mcp.name)))
        return tr('OpenCode ora usa un altro file per questo server', 'OpenCode now uses another file for this server')
      const cur = await readEntry(int.mcp.t, a.path, int.mcp.name).catch(() => undefined)
      return entryFp(cur) !== int.fp ? tr('la voce è cambiata dopo l’anteprima', 'the entry changed after the preview') : undefined
    }
    if (int.sourceFp !== undefined && int.source && (await fingerprint(int.source)) !== int.sourceFp) return tr('la sorgente è cambiata dopo l’anteprima', 'the source changed after the preview')
    if (int.fp !== undefined && (await fingerprint(a.path)) !== int.fp) return tr('il percorso è cambiato dopo l’anteprima', 'the path changed after the preview')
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
    if ((await inspect(ssot)).kind === 'missing') throw new Error(tr("l'elemento non è nell'archivio", 'the item is not in the library'))
    const mode = kind === 'skill' ? await linkDir(ssot, p) : await linkFile(ssot, p)
    await this.recordTarget(key, t, mode, ssot)
  }

  private async execute(c: Ctx, a: SyncAction, int: Internal, session: BackupSession): Promise<void> {
    if (int.restoreHooks) await this.checkReferenceRepo(c, hookRepo(a.path).repo)
    if (int.reference?.hooks || int.restoreHooks) return applyHooks(this.opts.userData, int.reference?.hooks ?? int.restoreHooks!, session)
    if (int.reference) return applyReference(this.opts.userData, int.reference, session)
    if (int.restoreReference) {
      await this.checkReferenceRepo(c, path.dirname(path.dirname(path.dirname(a.path))))
      return replaceReference(this.opts.userData, a.path, int.restoreReference.expected, int.restoreReference.next, session)
    }
    if (a.op === 'edit') return executeFileEdit(int.fileEdit!, session)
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
        if (int.dropSkill) {
          const k = `skill:${int.dropSkill}`
          delete c.manifest.skills[int.dropSkill]
          for (const r of Object.values(c.manifest.repos ?? {})) {
            r.on = r.on?.filter((x) => x !== k)
            r.off = r.off?.filter((x) => x !== k)
          }
          delete this.state.items[k]
        }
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
        if (!b || !e) throw new Error(tr('voce di backup non trovata', 'backup entry not found'))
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
    if (!run) throw new Error(tr('Claude Code non è disponibile in questa app', 'Claude Code is not available in this app'))
    for (const f of u.files) await session.keepCopy(f)
    if (u.inst.installPath && (await isDir(u.inst.installPath))) {
      const mark = path.join(u.inst.installPath, '.orphaned_at')
      if (!(await exists(mark))) await session.keepAbsent(mark)
    }
    const r = await run(['plugin', 'uninstall', u.inst.id, '--scope', u.inst.scope, '--keep-data'], u.cwd)
    const out = r.out.replace(/\s+/g, ' ').trim().slice(-600)
    if (!r.ok) throw new Error(tr(`claude plugin uninstall non è riuscito${out ? `: ${out}` : ''}`, `claude plugin uninstall failed${out ? `: ${out}` : ''}`))
    const left = await claudeInstallations(c.paths).catch(() => undefined)
    if (left?.some((i) => sameInstall(i, u.inst))) throw new Error(tr(`il comando è terminato ma ${u.inst.id} risulta ancora installato${out ? `: ${out}` : ''}`, `the command finished but ${u.inst.id} still shows as installed${out ? `: ${out}` : ''}`))
  }

  private async backupMcpEntry(dir: string, stored?: string): Promise<Record<string, unknown> | undefined> {
    if (!stored) return undefined
    const v = JSON.parse(await fs.readFile(path.join(dir, stored), 'utf8')) as Record<string, unknown> | null
    return v ?? undefined
  }

  /** def è la versione dell'archivio; nella destinazione si scrive quella con il default applicato (Codex: enabled, OpenCode: disabled). */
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
        if (!def) throw new Error(tr("il server non è nell'archivio", 'the server is not in the library'))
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
        if (!cur) throw new Error(tr('la voce non esiste più', 'the entry no longer exists'))
        if (t === 'mcp-opencode' && openCodeOnly(cur)) throw new Error(openCodeOnlyText())
        const dflt = c.manifest.mcp[name]?.default
        const incoming = fromTarget(t, cur)
        // Con un default esplicito enabled e disabled li decide PolyContext, non fanno parte della definizione.
        if (dflt && incoming.codex) delete incoming.codex.enabled
        if (dflt && incoming.opencode) delete incoming.opencode.disabled
        const secrets = literalSecrets(incoming)
        if (secrets.length) throw new Error(tr(`contiene un segreto in chiaro (${secrets.join(', ')})`, `contains a plain-text secret (${secrets.join(', ')})`))
        const old = await readDef(ssot)
        const merged = normalizeDef({
          ...viewFor(incoming, 'core'),
          // Claude non ha cwd: modificando da Claude non lo si perde.
          cwd: t === 'mcp-claude' ? old?.cwd : incoming.cwd,
          claude: t === 'mcp-claude' ? incoming.claude : old?.claude,
          codex: t === 'mcp-codex' ? incoming.codex : old?.codex,
          opencode: t === 'mcp-opencode' ? incoming.opencode : old?.opencode
        })
        await session.stash(ssot)
        await writeDef(ssot, merged)
        this.recordMcp(a.itemKey, t, merged, dflt)
        // Le altre app allineate alla versione precedente ricevono subito quella nuova (come fanno i link per le skill).
        for (const other of c.manifest.mcp[name]?.targets ?? []) {
          if (other === t || !this.hasTarget(c.paths, other)) continue
          const file = targetPath(c.paths, other, name)
          if (dflt === 'off' && other === 'mcp-claude') continue
          const e = await readEntry(other, file, name).catch(() => undefined)
          if (old && e && !sameEntry(other, e, withDefault(old, other, dflt))) continue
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
      case 'remove': {
        if ((await inspect(ssot)).kind !== 'missing') await session.stash(ssot)
        delete c.manifest.mcp[name]
        for (const r of Object.values(c.manifest.repos ?? {})) {
          r.on = r.on?.filter((x) => x !== a.itemKey)
          r.off = r.off?.filter((x) => x !== a.itemKey)
        }
        delete this.state.items[a.itemKey]
        return
      }
      default:
        throw new Error(tr(`operazione ${a.op} non prevista per un server MCP`, `operation ${a.op} not supported for an MCP server`))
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
      const started = Date.now()
      let issues = 0
      let error: unknown
      try {
        const settings = this.opts.getSettings()
        let st = await this.computeStatus()
        if (!st.ssotExists) return await this.computeAndEmit()
        const paths = await this.opts.getPaths()
        const rec = await this.buildRealign(st, paths)
        let autos = rec.plan.actions.filter((a) => a.auto)
        if (autos.length && settings.sync.autoRealign) {
          const { ok, stuck } = this.throttleAuto(autos)
          issues += stuck.length
          if (stuck.length)
            this.notice('warn', tr('Configurazione riscritta di continuo', 'Configuration keeps being rewritten'), tr(`${stuck.map((a) => a.detail).join('\n')}\nUn'app sta annullando la modifica: chiudila e usa Riallinea.`, `${stuck.map((a) => a.detail).join('\n')}\nAn app is undoing the change: close it and use Realign.`), stuck.map((a) => a.id).join())
          autos = ok
        }
        if (autos.length && settings.sync.autoRealign) {
          const res = await this.applyRecord(rec, new Set(autos.map((a) => a.id)), source)
          issues += res.failed.length + res.skipped.length
          if (res.applied)
            this.notice('info', tr(`Riallineati ${res.applied} elementi`, `Realigned ${res.applied} items`), autos.map((a) => a.detail).slice(0, 4).join('\n'))
          if (res.failed.length) this.notice('warn', tr('Riallineamento non completo', 'Realignment incomplete'), res.failed.map((f) => f.error).join('\n'))
          st = this.last ?? (await this.computeStatus())
        } else if (autos.length) {
          this.notice('warn', tr(`${autos.length} collegamenti da riallineare`, `${autos.length} links to realign`), tr('Il riallineamento automatico è spento: apri Elementi → Archivio e backup.', 'Automatic realignment is off: open Items → Library and backups.'), autos.map((a) => a.id).join())
        }
        const conflicts = st.items.flatMap((i) => i.targets.filter((t) => t.state === 'conflict').map((t) => `${i.name}: ${this.tilde(t.path, paths.home)}`))
        if (conflicts.length) this.notice('warn', tr('Conflitto da risolvere', 'Conflict to resolve'), conflicts.join('\n'), conflicts.join())
        // Installatori rieseguiti che hanno scritto nell'archivio attraverso un collegamento: si segnala una volta sola.
        const { rewrites } = await this.installerChecks(await this.ctx()).catch(() => ({ rewrites: [] as { key: string; link: string; label: string; at: number }[] }))
        if (rewrites.length) {
          const lines = rewrites.map((r) => tr(`${r.key.slice(6)}: ${r.label} ha riscritto la skill attraverso il collegamento ${this.tilde(r.link, paths.home)}`, `${r.key.slice(6)}: ${r.label} rewrote the skill through the link ${this.tilde(r.link, paths.home)}`))
          this.notice('warn', tr("Skill dell'archivio riscritta da un installatore", 'Library skill rewritten by an installer'), tr(`${lines.join('\n')}\nOra tutti i progetti che la usano hanno questa versione. Quella di prima è nella cronologia git dell'archivio.`, `${lines.join('\n')}\nNow every project that uses it has this version. The previous one is in the library's git history.`))
          await this.log.append(rewrites.map((r, i) => ({ at: new Date().toISOString(), source, op: 'conflict' as const, itemKey: r.key, path: r.link, ok: false, detail: lines[i] })))
          for (const r of rewrites) {
            const rec = (this.state.items[r.key] ??= { targets: {} })
            ;(rec.rewrites ??= {})[r.link.toLowerCase()] = r.at
          }
          await this.state.save()
        }
        // Modifiche fatte direttamente nell'archivio (o tramite le junction).
        const message = rewrites.length ? `PolyContext: ${[...new Set(rewrites.map((r) => tr(`${r.key.slice(6)} riscritta da ${r.label}`, `${r.key.slice(6)} rewritten by ${r.label}`)))].join(', ')}` : tr('PolyContext: modifiche nell’archivio', 'PolyContext: library changes')
        issues += conflicts.length + rewrites.length
        const committed = await commitAll(this.root, message).catch((error) => {
          issues++
          this.opts.diagnostics?.record('sync.commit', 'error', { source, error })
          return false
        })
        if (committed) await this.log.append([{ at: new Date().toISOString(), source, op: 'commit', itemKey: '', path: this.root, ok: true, detail: tr("Commit delle modifiche nell'archivio", 'Commit of the library changes') }])
        return await this.computeAndEmit()
      } catch (e) {
        error = e
        return await this.computeAndEmit((e as Error).message)
      } finally {
        this.opts.diagnostics?.record('sync.verify', error ? 'error' : issues ? 'partial' : 'ok', {
          source, issues, error, durationMs: Date.now() - started
        })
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
    if (this.hasTarget(paths, 'mcp-opencode')) add(paths.tools!.opencode!, false, (f) => /^opencode\.jsonc?$/.test(f))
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
    case 'doc':
      if (e.repo) await checkRepoTarget(e.repo, e.file)
      return docValueFp(e.file, e.key)
    case 'text':
      if (e.repo) await checkRepoTarget(e.repo, e.file)
      return docTextFp(e.file)
  }
}

async function executeEdit(e: RepoEdit, session: BackupSession): Promise<void> {
  switch (e.kind) {
    case 'link': {
      const mode = await linkDir(e.ssot, e.path)
      if (mode === 'copy') {
        await fs.rm(e.path, { recursive: true, force: true })
        throw new Error(tr('impossibile creare il collegamento (junction o symlink) in questa cartella', 'unable to create the link (junction or symlink) in this folder'))
      }
      if (e.exclude) await setExcluded(e.exclude, true)
      return
    }
    case 'unlink':
      if ((await inspect(e.path)).kind !== 'link') throw new Error(tr('non è più un collegamento', 'it is no longer a link'))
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
    case 'doc':
      return restoreDocValue(e.file, e.key, e.value, session, e.repo)
    case 'text':
      return restoreDocText(e.file, e.text, session, e.repo, e.mode)
  }
}
