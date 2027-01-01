import { EventEmitter } from 'node:events'
import fsSync, { promises as fs } from 'node:fs'
import path from 'node:path'
import type { ExtraResult, ExtraTool, ScoutTools, AdoptCandidate, CopilotEvent, CopilotPlanRequest, CopilotSignal, InstallRequest, ScoutRisk, ScoutSkill, ScoutVerdict, SyncApplyResult, SyncPlan, Inventory, McpProfileResult, McpServerDef, ProfileProgress, Rule, ScanPhase, ScanStatus, Settings, SkillUsage, SuggestionsResult } from '@shared/types'
import type { ConsoleRequest } from '@shared/console'
import { SHARED_SETTINGS, type CloudState } from '@shared/cloud'
import { CloudService } from './cloud/cloud'
import { CommandConsole } from './console/console'
import { knownSecrets } from './console/mask'
import { copilotWorkDir, createCopilot, type Copilot, type CopilotDeps } from './copilot/chat'
import { claudeEnv, findClaude, runClaudeCommand } from './copilot/claudeCode'
import { runCodexCommand } from './copilot/codex'
import { approvalOps, ClaudeMcp } from './mcp/claudeMcp'
import { startCopilotMcp, type CopilotMcp } from './copilot/mcpServer'
import { analysisPrompt, computeSignal, readLastAnalysis, writeLastAnalysis } from './copilot/signal'
import { copilotTools, type CopilotSource } from './copilot/tools'
import { isDir, normalize, readText } from './core/fsutil'
import { IgnoredStore, markIgnored } from './core/ignored'
import { SettingsStore } from './core/settings'
import type { Diagnostics } from './core/diagnostics'
import { setClaudeEstimateFactor } from './core/tokens'
import { extraTools, installExtras } from './extras/extras'
import { ProfileCache } from './profiler/cache'
import { isLoaded } from '@shared/budget'
import { skillMatrix } from '@shared/skillProbe'
import { probeCatalog, SkillProbes } from './profiler/skillProbe'
import { profileServer } from './profiler/mcpProfiler'
import { resolvePaths, transcriptDirs } from './paths/resolver'
import { RepoFacts } from './rules/facts'
import { loadRules } from './rules/rules'
import { suggest } from './rules/suggest'
import { USAGE_DAYS } from '@shared/types'
import { keepMatcher } from '@shared/keep'
import { scan } from './scanner'
import { initializeAgentGuide } from './sync/agentGuide'
import { AGENT_SKILL, agentSkillText, inboxDir, OLD_AGENT_SKILL, parseInbox, stageAgentSkill } from './scout/agentSkill'
import { Scout } from './scout/scout'
import { findSpector, installSpector, runSpector } from './scout/spector'
import { analyzeVideo, findFfmpeg, findYtDlp } from './scout/video'
import { findWhisper, installWhisper } from './scout/whisper'
import { configScope } from './sync/configFiles'
import { SyncEngine, type InstallItem } from './sync/engine'
import { loadManifest } from './sync/store'
import { collectSkillUsage, emptyUsageCache, type UsageCache } from './usage/skillUsage'
import { pickLang, setLang, tr } from '@shared/i18n'
import { claudeMcpTarget, type ClaudeMcpReport } from '@shared/claudeMcp'

/** Finestra dell'uso delle skill. */

export interface ServiceEvents {
  scanStatus: [ScanStatus]
  scanPhase: [ScanPhase]
  inventory: [Inventory]
  profileProgress: [ProfileProgress]
  skillUsage: [SkillUsage]
  copilot: [CopilotEvent]
  claudeMcp: [ClaudeMcpReport]
  cloud: [CloudState]
  settings: [Settings]
}

/** Stato applicativo del main process: settings, ultima scansione, scheduler e coda del profiler. */
export class AppService extends EventEmitter<ServiceEvents> {
  readonly settings: SettingsStore
  readonly profiles: ProfileCache
  readonly skillProbes: SkillProbes
  readonly sync: SyncEngine
  readonly copilot: Copilot
  /** Valutatore di skill: quarantena delle skill scaricate (userData/scout). */
  readonly scout: Scout
  /** Stato e accesso dei server MCP in Claude Code. */
  readonly claudeMcp: ClaudeMcp
  /** Piani di approvazione in anteprima: applicati, lo stato di quel server si rilegge. */
  private approvals = new Map<string, string>()
  /** I comandi della chat, uno alla volta, sempre con conferma. */
  readonly console: CommandConsole
  /** «I tuoi PC»: l'archivio su GitHub. */
  readonly cloud: CloudService
  private mcp?: Promise<CopilotMcp>
  private inventory: Inventory | null = null
  private mcpDefs = new Map<string, McpServerDef>()
  /** Le definizioni MCP sono di una scansione fatta da quando l'app è aperta. */
  private defsRead = false
  private status: ScanStatus = { running: false }
  private newsSeen?: Set<string>
  private timer?: NodeJS.Timeout
  private scanPromise?: Promise<void>
  private profiling = new Set<string>()
  private usage: SkillUsage | null = null
  private usagePromise?: Promise<SkillUsage>
  private inboxWatch?: fsSync.FSWatcher
  private inboxTimer?: NodeJS.Timeout
  private inboxRun?: Promise<void>
  /** Fatti dei repo per le regole (file, estensioni, parole chiave): valgono fino alla scansione successiva. */
  private facts?: RepoFacts
  /** Suggerimenti, candidati, strumenti e segnalazioni di stato ignorati dall'utente. */
  private readonly ignored: IgnoredStore

  /** copilot: in sviluppo, motore finto al posto di Claude Code (snapshot della UI). */
  constructor(
    private userData: string,
    private opts: { version: string; packaged?: boolean; diagnostics?: Diagnostics; copilot?: Partial<CopilotDeps>; systemLanguages?: string[]; confirmMcp?: (where: string, commands: string[]) => Promise<boolean>; openUrl?: (url: string) => Promise<void>; confirmCommand?: (req: ConsoleRequest) => Promise<boolean> } = { version: '0.0.0' }
  ) {
    super()
    this.ignored = new IgnoredStore(path.join(userData, 'suggestions-ignored.json'))
    this.settings = new SettingsStore(path.join(userData, 'settings.json'))
    this.profiles = new ProfileCache(path.join(userData, 'mcp-profile-cache.json'))
    this.skillProbes = new SkillProbes(() => this.inventory?.projects.map((p) => p.path) ?? [], (cwd, family, signal) => {
      if ((family !== 'antigravity' && family !== 'cursor') || !this.inventory) return probeCatalog(cwd, family, signal)
      const { rows } = skillMatrix(this.inventory, family, cwd)
      const known = new Set(rows.filter(r => r.installed).map(r => r.name.toLowerCase()))
      return probeCatalog(cwd, family, signal, undefined, undefined, known)
    }, path.join(userData, 'skill-probe-cache.json'))
    this.sync = new SyncEngine({
      userData,
      diagnostics: opts.diagnostics,
      getSettings: () => this.settings.get(),
      getPaths: () => resolvePaths(),
      getProjects: () => this.inventory?.projects.map((p) => p.path) ?? [],
      getProbes: () => this.skillProbes.recent(),
      getProfiles: () => this.getProfiles(),
      // Solo per installare o disinstallare un plugin applicando un piano, su clic dell'utente.
      runClaude: runClaudeCommand,
      runCodex: runCodexCommand,
      cloudLocal: { read: (key) => this.cloud.local.read(key), write: (key, value) => this.cloud.local.write(key, value) }
    })
    this.cloud = new CloudService({
      userData,
      getSettings: () => this.settings.get(),
      saveCloud: async (patch) => void (await this.updateSettings({ cloud: patch as Settings['cloud'] })),
      writeSetting: (patch) => this.cloudSettings(patch),
      sync: this.sync,
      ignored: this.ignored,
      ignoredChanged: () => this.refreshIgnored(),
      projects: () => this.inventory?.projects.map((p) => p.path) ?? [],
      paths: () => resolvePaths(),
      changed: (s) => this.emit('cloud', s),
      notice: (n) => this.sync.emit('notice', n),
      openUrl: async (url) => {
        if (!opts.openUrl) throw new Error(tr('Browser non disponibile', 'Browser not available'))
        await opts.openUrl(url)
      },
      diagnostics: opts.diagnostics
    })
    this.sync.on('cloudApplied', (keys, plan) => this.cloud.applied(keys, plan))
    this.sync.on('cloudUndone', (keys) => this.cloud.undone(keys))
    this.sync.on('status', (s) => !s.busy && this.cloud.localChanged())
    this.scout = new Scout(path.join(userData, 'scout'))
    this.claudeMcp = new ClaudeMcp({
      inventory: () => this.inventory,
      def: (hash) => this.mcpDefs.get(hash),
      confirm: opts.confirmMcp,
      openUrl: async (url) => {
        if (!opts.openUrl) throw new Error(tr('Browser non disponibile', 'Browser not available'))
        await opts.openUrl(url)
      },
      onChange: (r) => this.emit('claudeMcp', r),
      workDir: path.join(userData, 'mcp-login')
    })
    this.console = new CommandConsole({
      dir: path.join(userData, 'console'),
      env: () => claudeEnv(),
      secrets: () => this.commandSecrets(),
      confirm: opts.confirmCommand,
      onChange: (r) => this.emit('console', r),
      diagnostics: opts.diagnostics
    })
    this.copilot = createCopilot({
      dir: this.copilotDir,
      diagnostics: opts.diagnostics,
      version: opts.version,
      send: (e) => this.emit('copilot', e),
      log: (m) => console.log(m),
      getOptions: () => this.settings.get().copilot,
      saveOptions: async (o) => void (await this.updateSettings({ copilot: o })),
      // Il server MCP parte al primo messaggio e resta acceso finché l'app è aperta.
      startMcp: () => {
        if (this.mcp) return this.mcp
        const tools = copilotTools(this.copilotSource())
        opts.diagnostics?.registerTools(tools)
        this.mcp = startCopilotMcp(tools, { version: opts.version, log: (m) => console.log(m) }).catch((e) => {
          this.mcp = undefined
          throw e
        })
        return this.mcp
      },
      makePlan: (req) => this.copilotPlan(req, true),
      applyPlan: (id, ids) => this.applyCopilotPlan(id, ids),
      autoApplyBlock: (id) => this.sync.autoApplyBlock(id),
      undoPlan: (backupId) => this.undoCopilotPlan(backupId),
      ignoreStatus: (items, reason) => this.ignoreStatus(items, reason),
      restoreStatus: (keys) => this.restoreStatus(keys),
      mcpLogin: async (id) => {
        // Dopo l'avvio l'inventario viene dalla cache, senza le definizioni con i valori veri.
        if (!this.mcpDefs.size) await this.scanNow()
        return this.claudeMcp.signIn(id)
      },
      cancelMcpLogin: () => this.claudeMcp.cancel(),
      runCommand: (req, itemId) => this.console.run(req, itemId),
      installTool: async (tool) => void (tool === 'whisper' ? await installWhisper(claudeEnv()) : await installSpector(claudeEnv())),
      ...opts.copilot
    })
  }

  async init(): Promise<void> {
    const s = await this.settings.load()
    setLang(pickLang(s.language, this.opts.systemLanguages ?? []))
    setClaudeEstimateFactor(s.claudeEstimateFactor)
    // Le chiavi API non servono più (copilota con il Claude Code installato): si cancella il vecchio file cifrato.
    await fs.rm(path.join(this.userData, 'keys.json'), { force: true }).catch(() => undefined)
    await this.profiles.load()
    await this.skillProbes.load()
    await this.cloud.init()
    await this.sync.init()
    await this.setupAgentGuide(s)
    void this.scout.cleanup()
    this.watchInbox()
    // L'ultimo inventario rende la UI subito utile; le definizioni MCP (con segreti) non vengono mai salvate.
    try {
      this.inventory = JSON.parse(await fs.readFile(this.inventoryFile, 'utf8'))
      if (this.inventory?.instances.some(i => i.native === undefined)) this.inventory = null
      if (this.inventory) markIgnored(this.inventory, await this.ignored.statuses())
      this.status.lastScanAt = this.inventory?.scannedAt
    } catch {
      this.inventory = null
    }
  }

  /** I valori da mascherare nell'uscita dei comandi. Dopo l'avvio l'inventario viene dalla cache, senza le definizioni MCP: si rilegge. */
  private async commandSecrets(): Promise<string[]> {
    if (!this.defsRead && this.settings.get().onboarded) await this.scanNow()
    return knownSecrets(this.mcpDefs.values(), process.env)
  }

  private get inventoryFile() {
    return path.join(this.userData, 'inventory.json')
  }

  getInventory(): Inventory | null {
    return this.inventory
  }

  getStatus(): ScanStatus {
    return this.status
  }

  private setStatus(patch: Partial<ScanStatus>) {
    this.status = { ...this.status, ...patch }
    this.emit('scanStatus', this.status)
  }

  /** Una sola scansione alla volta: le richieste concorrenti attendono quella in corso. */
  scanNow(): Promise<void> {
    this.scanPromise ??= this.doScan().finally(() => {
      this.scanPromise = undefined
    })
    return this.scanPromise
  }

  private async doScan(): Promise<void> {
    const s = this.settings.get()
    const started = Date.now()
    const log = this.opts.diagnostics
    let step: ScanPhase['step'] | undefined
    log?.record('scan', 'start')
    this.setStatus({ running: true, error: undefined })
    try {
      const { inventory, mcpDefs } = await scan({
        native: s.native, roots: s.projectRoots, excludeDirs: s.excludeDirs, maxDepth: s.maxDepth, hiddenTools: s.hiddenTools,
        onPhase: (p) => {
          step = p.step
          this.emit('scanPhase', p)
        }
      })
      step = undefined
      // Le esclusioni scritte prima di «I tuoi PC» ricevono gli hash, senza i quali non valgono altrove.
      await this.ignored.fillHashes(inventory).catch(() => undefined)
      markIgnored(inventory, await this.ignored.statuses())
      this.inventory = inventory
      this.mcpDefs = mcpDefs
      this.defsRead = true
      this.facts = undefined
      await fs.writeFile(this.inventoryFile, JSON.stringify(inventory))
      this.emit('inventory', inventory)
      this.setStatus({ running: false, lastScanAt: inventory.scannedAt })
      log?.record('scan', inventory.issues.length ? 'partial' : 'ok', {
        durationMs: Date.now() - started, projects: inventory.projects.length, issues: inventory.issues.length
      })
      // Ogni scansione periodica verifica anche l'archivio: copre le modifiche sfuggite al watcher.
      void this.sync.verifyAndHeal('scansione')
      void this.processInbox()
      void this.refreshUsage().catch((error) => log?.record('usage', 'error', { error }))
    } catch (e) {
      log?.record('scan', 'error', { durationMs: Date.now() - started, step, error: e })
      this.setStatus({ running: false, error: (e as Error).message })
    } finally {
      this.schedule()
    }
  }

  /** Prossima scansione periodica. delaySec sovrascrive l'intervallo (avvio ritardato). */
  schedule(delaySec?: number): void {
    clearTimeout(this.timer)
    const s = this.settings.get()
    if (!s.onboarded) {
      this.setStatus({ nextScanAt: undefined })
      return
    }
    const ms = (delaySec ?? s.scanIntervalMin * 60) * 1000
    this.timer = setTimeout(() => void this.scanNow(), ms)
    this.timer.unref?.()
    this.setStatus({ nextScanAt: new Date(Date.now() + ms).toISOString() })
  }

  private async setupAgentGuide(s: Settings): Promise<Settings> {
    if (!this.opts.packaged || !s.onboarded || s.agentGuideStatus !== 'pending') return s
    const agentGuideStatus = await initializeAgentGuide(this.sync, s)
    return (await this.settings.update({ agentGuideStatus })).next
  }

  async updateSettings(patch: Partial<Settings>): Promise<Settings> {
    const { prev, next: saved } = await this.settings.update(patch)
    const next = !prev.onboarded ? await this.setupAgentGuide(saved) : saved
    setClaudeEstimateFactor(next.claudeEstimateFactor)
    if (SHARED_SETTINGS.some((k) => JSON.stringify(prev[k]) !== JSON.stringify(next[k])) || (!prev.cloud.auto && next.cloud.auto)) this.cloud.localChanged()
    // Cambio di lingua: i testi calcolati dal main (note, suggerimenti, piani) si rifanno nella lingua nuova.
    const langChanged = prev.language !== next.language
    if (langChanged) setLang(pickLang(next.language, this.opts.systemLanguages ?? []))
    const rootsChanged = JSON.stringify(prev.projectRoots) !== JSON.stringify(next.projectRoots)
    const nativeChanged = JSON.stringify(prev.native) !== JSON.stringify(next.native)
    const hiddenChanged = JSON.stringify(prev.hiddenTools) !== JSON.stringify(next.hiddenTools)
    if ((nativeChanged || hiddenChanged) && this.scanPromise) await this.scanPromise
    const scanChanged = nativeChanged || hiddenChanged || rootsChanged || prev.maxDepth !== next.maxDepth || JSON.stringify(prev.excludeDirs) !== JSON.stringify(next.excludeDirs)
    if ((scanChanged || langChanged || (!prev.onboarded && next.onboarded)) && next.onboarded) void this.scanNow()
    else if (prev.scanIntervalMin !== next.scanIntervalMin) this.schedule()
    if (langChanged) void this.sync.refresh()
    // Nascondere o mostrare uno strumento cambia le destinazioni dell'archivio (sync/context.ts › hasTarget).
    if (prev.ssotPath !== next.ssotPath || prev.sync.watch !== next.sync.watch || hiddenChanged) {
      await this.sync.restartWatcher()
      void this.sync.refresh()
    }
    // Durante le attese può essere arrivata un'altra modifica: si risponde con lo stato attuale, non con quello di questa.
    return this.settings.get()
  }

  /** Le impostazioni arrivate da un altro PC: la finestra ha la sua copia, e salvando quella vecchia le annullerebbe ovunque. */
  private async cloudSettings(patch: Partial<Settings>): Promise<void> {
    await this.updateSettings(patch)
    this.emit('settings', this.settings.get())
  }

  // ---------------- Uso delle skill (cronologie delle chat, sola lettura) ----------------

  private get usageFile() {
    return path.join(this.userData, 'skill-usage-cache.json')
  }

  /** Ultimo risultato, o il primo calcolo se non c'è ancora. */
  getSkillUsage(): Promise<SkillUsage> {
    return this.usage ? Promise.resolve(this.usage) : this.refreshUsage()
  }

  /** Legge solo le parti nuove delle cronologie; un calcolo alla volta. */
  refreshUsage(): Promise<SkillUsage> {
    this.usagePromise ??= (async () => {
      let cache: UsageCache = emptyUsageCache()
      try {
        const c = JSON.parse(await fs.readFile(this.usageFile, 'utf8')) as UsageCache
        // Una cache di versione diversa si scarta: la prima lettura dopo l'aggiornamento rilegge tutto (circa 4 s).
        if (c?.v === cache.v && c.files) cache = c
      } catch {
        // primo calcolo
      }
      const r = await collectSkillUsage(transcriptDirs(await resolvePaths()), cache, USAGE_DAYS)
      const tmp = `${this.usageFile}.tmp`
      await fs.writeFile(tmp, JSON.stringify(r.cache))
      await fs.rename(tmp, this.usageFile)
      // Le sessioni del copilota (cartella di lavoro dedicata) non sono uso dell'utente.
      const work = normalize(copilotWorkDir(this.copilotDir))
      const mine = (cwd: string) => normalize(cwd) === work || normalize(cwd).startsWith(work + path.sep)
      this.usage = {
        ...r.usage,
        uses: r.usage.uses.filter((u) => !mine(u.cwd)),
        mcp: r.usage.mcp?.filter((u) => !mine(u.cwd)),
        sessions: r.usage.sessions.filter((x) => !mine(x.cwd)),
        contexts: r.usage.contexts?.filter((x) => !mine(x.cwd)),
        observations: r.usage.observations?.filter((o) => !mine(o.cwd))
      }
      this.emit('skillUsage', this.usage)
      return this.usage
    })().finally(() => {
      this.usagePromise = undefined
    })
    return this.usagePromise
  }

  // ---------------- Strumenti mancanti (campanella) ----------------

  /** Installati in questa sessione dell'app: il PATH ricevuto all'avvio può non vederli ancora. */
  private extrasDone = new Set<string>()
  private extrasRun?: Promise<ExtraResult>

  /** Strumenti che agli agenti sono mancati più volte. Legge le cronologie già analizzate e guarda i file, non avvia nulla. */
  async getExtras(): Promise<ExtraTool[]> {
    const usage = await this.getSkillUsage().catch(() => undefined)
    return extraTools(usage, new Set([...(await this.ignored.ids()), ...[...this.extrasDone].map((id) => `extra|${id}`)]), { env: claudeEnv() })
  }

  /** Installa su clic dell'utente, un'installazione alla volta e solo ciò che la campanella sta proponendo. */
  installExtras(ids: string[]): Promise<ExtraResult> {
    this.extrasRun ??= (async () => {
      const offered = new Set((await this.getExtras()).map((x) => x.id))
      const r = await installExtras(ids.filter((id) => offered.has(id)), { env: claudeEnv() })
      for (const id of r.installed) this.extrasDone.add(id)
      return r
    })().finally(() => {
      this.extrasRun = undefined
    })
    return this.extrasRun
  }

  // ---------------- Regole e suggerimenti per progetto (M3) ----------------

  /** Suggerimenti di tutti i progetti: regole dell'archivio (o la predefinita), ultimo inventario, uso delle skill. Non scrive nulla. */
  async getSuggestions(rules?: Rule[]): Promise<SuggestionsResult> {
    const s = this.settings.get()
    const info = rules ? { file: '', exists: true, rules, builtin: false } : await loadRules(s.ssotPath)
    const inv = this.inventory
    if (!inv) return { computedAt: new Date().toISOString(), rules: info, byRepo: {}, user: [], align: [], stuck: {} }
    const usage = await this.getSkillUsage().catch(() => undefined)
    const manifest = await loadManifest(s.ssotPath).catch(() => null)
    const facts = (this.facts ??= new RepoFacts(s.excludeDirs))
    return suggest({ inv, usage, manifest, rules: info, evidence: (repo, w) => facts.evidence(repo, w), ignored: await this.ignored.ids(), keep: keepMatcher(s.keep) })
  }

  /** Anteprima di un piano delle regole: quanti suggerimenti darebbero le regole proposte, rispetto a quelle di adesso. */
  private async rulesEffect(before: Rule[], after: Rule[], names: string[]): Promise<string[]> {
    if (!this.inventory) return [tr('Nessuna scansione ancora: effetto sui suggerimenti non calcolato', 'No scan yet: effect on suggestions not computed')]
    const [a, b] = await Promise.all([this.getSuggestions(before), this.getSuggestions(after)])
    const count = (r: SuggestionsResult, rule?: string) => {
      const list = Object.values(r.byRepo)
        .flat()
        .filter((x) => !x.ignored && !x.duplicate && (!rule || x.rule === rule))
      const repos = [...new Set(list.map((x) => x.repo))]
      return { n: list.length, repos, user: r.user.filter((x) => !x.ignored && (!rule || x.rule === rule)).length }
    }
    const was = count(a)
    const now = count(b)
    const notes = [
      tr(
        `Suggerimenti per progetto con le regole proposte: ${now.n} in ${now.repos.length} progetti (ora ${was.n} in ${was.repos.length}); per l'utente ${now.user} (ora ${was.user})`,
        `Per-project suggestions with the proposed rules: ${now.n} in ${now.repos.length} projects (now ${was.n} in ${was.repos.length}); for the user ${now.user} (now ${was.user})`
      )
    ]
    for (const n of names) {
      const r = count(b, n)
      const where = r.repos.slice(0, 4).map((x) => path.basename(x)).join(', ')
      const at = where ? ` (${where}${r.repos.length > 4 ? '…' : ''})` : ''
      notes.push(
        r.n || r.user
          ? tr(
              `«${n}»: ${r.n} suggerimenti in ${r.repos.length} progetti${at}${r.user ? `, ${r.user} per l'utente` : ''}`,
              `«${n}»: ${r.n} suggestions in ${r.repos.length} projects${at}${r.user ? `, ${r.user} for the user` : ''}`
            )
          : tr(
              `«${n}»: nessun suggerimento con i dati di adesso. Può darsi che un'altra regola prima di questa decida gli stessi elementi, o che condizioni e nomi non trovino nulla`,
              `«${n}»: no suggestions with the current data. Maybe an earlier rule decides the same items, or the conditions and names match nothing`
            )
      )
    }
    return notes
  }

  // ---------------- Segnale locale e Analizza (M4, senza agente) ----------------

  /** Quando vale la pena chiedere un'analisi al copilota: suggerimenti, skill doppie e candidati nuovi rispetto all'ultima. */
  async copilotSignal(): Promise<CopilotSignal> {
    const { ids: _ids, ...signal } = await this.signalState()
    return signal
  }

  /**
   * Per Poly, dopo una scansione: le novità (suggerimenti, skill doppie, candidati all'adozione) rispetto alla
   * scansione precedente; la prima volta, quelle nuove dall'ultima analisi del copilota.
   */
  async scanNews(): Promise<number> {
    const st = await this.signalState()
    const prev = this.newsSeen
    this.newsSeen = new Set(st.ids)
    return prev ? st.ids.filter((id) => !prev.has(id)).length : st.fresh
  }

  private async signalState(): Promise<CopilotSignal & { ids: string[] }> {
    if (!this.inventory) return { level: 'none', items: 0, fresh: 0, reasons: [], computedAt: new Date().toISOString(), ids: [] }
    const [sugg, cands, last] = await Promise.all([this.getSuggestions(), this.adoptCandidates(), readLastAnalysis(this.copilotDir)])
    return computeSignal(sugg, cands, last)
  }

  /** Il pulsante Analizza: un messaggio preparato al copilota, con il segnale come traccia; da qui il segnale riparte da zero. */
  async copilotAnalyze(context?: string) {
    const { ids, ...signal } = await this.signalState()
    const state = await this.copilot.say(analysisPrompt(signal), context)
    await writeLastAnalysis(this.copilotDir, ids)
    return state
  }

  /** Candidati all'adozione, con quelli ignorati segnati. Non scrive nulla. */
  async adoptCandidates(): Promise<AdoptCandidate[]> {
    const [cands, ignored] = await Promise.all([this.sync.candidates(), this.ignored.ids()])
    return cands.map((c) => (ignored.has(`adopt|${c.key}`) ? { ...c, ignored: true } : c))
  }

  async ignoreSuggestion(id: string, ignored: boolean): Promise<void> {
    await this.ignored.set(id, ignored)
    this.cloud.localChanged()
  }

  /**
   * Ignora la segnalazione di stato (divergente, duplicato) di questi elementi, con il motivo. Con print solo se la
   * situazione è ancora quella vista dall'utente.
   */
  async ignoreStatus(items: { key: string; print?: string }[], reason: string): Promise<void> {
    if (!this.inventory) throw new Error(tr('Nessuna scansione disponibile: premi «Scansiona ora».', 'No scan available: press “Scan now”.'))
    await this.ignored.ignoreStatus(this.inventory, items, reason)
    this.cloud.localChanged()
    await this.refreshIgnored()
  }

  async restoreStatus(keys: string[]): Promise<void> {
    await this.ignored.restoreStatus(keys)
    this.cloud.localChanged()
    await this.refreshIgnored()
  }

  private async refreshIgnored(): Promise<void> {
    const list = await this.ignored.statuses()
    if (!this.inventory) return
    markIgnored(this.inventory, list)
    this.emit('inventory', this.inventory)
  }

  // ---------------- Copilota (M4) ----------------

  private get copilotDir() {
    return path.join(this.userData, 'copilot')
  }

  /** Quello che il copilota legge, tramite il server MCP di PolyContext: solo dati già rilevati, nessuna scrittura. */
  copilotSource(): CopilotSource {
    return {
      inventory: () => this.inventory,
      skillUsage: () => this.getSkillUsage(),
      skillProbes: () => this.skillProbes.results(),
      suggestions: () => this.getSuggestions(),
      keep: () => this.settings.get().keep,
      profiles: () => this.getProfiles(),
      syncStatus: () => this.sync.getStatus(),
      repoScope: (repo) => this.sync.repoScope(repo),
      adoptCandidates: () => this.adoptCandidates(),
      scout: this.scout,
      spector: {
        installed: () => !!findSpector(claudeEnv()),
        ask: () => this.copilot.askSetup('skillspector'),
        check: async (id) => {
          const env = claudeEnv()
          const bin = findSpector(env)
          if (!bin) throw new Error(tr('SkillSpector non è installato', 'SkillSpector is not installed'))
          const s = await this.scout.skill(id)
          const r = await runSpector(bin, s.dir, { env, claude: findClaude(env) })
          await this.scout.update(id, (x) => ({ ...x, spector: r }))
          return r
        }
      },
      video: async (url) => {
        const dir = path.join(this.userData, 'scout', `video-${Date.now().toString(36)}`)
        const env = claudeEnv()
        const r = await analyzeVideo(url, dir, { env, cookies: this.settings.get().scout.videoCookies, whisper: findWhisper(env), diagnostics: this.opts.diagnostics })
        if (r.needsTranscriber) this.copilot.askSetup('whisper')
        const frames = await Promise.all(r.frames.map(async (f) => ({ data: (await fs.readFile(f)).toString('base64'), mimeType: 'image/jpeg' })))
        return {
          info: {
            link: r.url,
            ...(r.title ? { titolo: r.title } : {}),
            ...(r.uploader ? { autore: r.uploader } : {}),
            ...(r.duration ? { durataSecondi: r.duration } : {}),
            ...(r.description ? { didascalia: r.description } : {}),
            ...(r.subtitles ? { sottotitoli: r.subtitles } : { sottotitoli: 'nessuno' }),
            ...(r.transcript ? { trascrizioneAudio: r.transcript } : {}),
            ...(r.needsTranscriber
              ? {
                  trascrizioneAudio:
                    'non disponibile: la trascrizione (Whisper, in locale) non è installata. Se l’utente non l’ha già rifiutata, nella chat è comparsa la richiesta di installarla: non chiedere di nuovo. Dopo l’installazione può chiederti di guardare di nuovo il video.'
                }
              : {}),
            ...(r.links.length ? { linkTrovati: r.links } : {}),
            ...(r.warnings.length ? { avvisi: r.warnings } : {})
          },
          frames
        }
      },
      propose: async (title, req, requested) => {
        const plan = await this.copilotPlan(req)
        if (!plan.actions.length) return { plan }
        return { plan, ...(await this.copilot.addPlan(title, req, plan, requested)) }
      },
      choice: {
        preview: (req) => this.copilotPlan(req),
        ask: (question, options) => this.copilot.addChoice(question, options)
      },
      claudeMcp: {
        list: (project) => this.claudeMcp.list(project),
        check: (id) => this.claudeMcp.check(id),
        askLogin: (id) => {
          const { inst, target } = this.claudeMcp.target(id)
          this.copilot.askMcpLogin({ instance: id, server: target.name, project: target.project, where: hostOf(inst.mcp?.url) })
        }
      },
      configScope: async () => {
        const access = this.copilot.repoAccess()
        return configScope(await resolvePaths(), this.inventory?.projects.map((p) => p.path) ?? [], this.settings.get().ssotPath, access)
      }
    }
  }

  /** Il piano di una proposta del copilota: lo stesso motore e le stesse anteprime della UI. */
  private copilotPlan(req: CopilotPlanRequest, refresh = false): Promise<SyncPlan> {
    switch (req.kind) {
      case 'references':
        return this.sync.planReferences(req.repo, req.only, req.remove, req.target)
      case 'scope':
        return this.sync.planScope(req.changes)
      case 'adopt':
        return this.sync.planAdopt(req.requests)
      case 'share':
        return this.sync.planShare(this.inventory, req.app, req.instances, req.repo)
      case 'plugin':
        return this.sync.planPlugin(this.inventory, req.id)
      case 'unmanage':
        return this.sync.planUnmanage(req.keys)
      case 'remove':
        return this.sync.planRemove(req.keys)
      case 'realign':
        return this.sync.planRealign()
      case 'target':
        return this.sync.planTarget(req.key, req.app, req.on)
      case 'uninstall':
        return this.sync.planUninstall(req.requests)
      case 'rules':
        return this.sync.planRules(req.change, (before, after, names) => this.rulesEffect(before, after, names))
      case 'install':
        return this.planInstall(req.requests)
      case 'edit':
        return this.sync.planEdit(req.ops, this.copilot.repoAccess(refresh))
      case 'approve-mcp':
        return this.planMcpApproval(req.instance)
    }
  }

  /**
   * Installazione di skill valutate: il rischio lo calcola l'app (controlli statici e SkillSpector), non il copilota.
   * Spuntate all'apertura solo le consigliate senza rischio alto.
   */
  private async planInstall(reqs: InstallRequest[]): Promise<SyncPlan> {
    const items: InstallItem[] = []
    const lost: string[] = []
    const names = new Set<string>()
    for (const r of reqs) {
      const s = await this.scout.skill(r.candidate).catch(() => undefined)
      if (!s || !(await isDir(s.dir))) {
        lost.push(r.candidate)
        continue
      }
      if (names.has(s.name)) continue
      names.add(s.name)
      const fetched = await this.scout.get(r.candidate.split(':')[0])
      const { risk, reasons } = skillRisk(s)
      const key = `skill:${s.name}`
      items.push({
        req: { key, sourcePath: s.dir, targets: r.targets, ...(r.offExcept?.length ? { offExcept: r.offExcept } : {}) },
        from: `${fetched?.source ?? ''}${s.rel !== '.' ? `/${s.rel}` : ''}`,
        info: { key, title: s.name, verdict: r.verdict, reason: r.reason, risk, riskReasons: reasons, checked: startsChecked(r.verdict, risk) }
      })
    }
    const plan = await this.sync.planInstall(items)
    if (plan.actions.length)
      plan.notes = [
        tr(
          'Le skill installate sono copie nell’archivio di Poly: restano anche se rimuovi il marketplace o il plugin da cui arrivano.',
          'Installed skills are copies in Poly’s library: they stay even if you remove the marketplace or plugin they come from.'
        )
      ]
    for (const it of items) {
      const short = it.info.title.toLowerCase()
      const same = this.inventory?.entities.filter((e) => e.kind === 'skill' && e.name.replace(/^.*:/, '').toLowerCase() === short && e.name.includes(':'))
      if (same?.length)
        plan.warnings.push(
          tr(
            `${it.info.title}: c'è già una skill con questo nome in un plugin (${same.map((e) => e.name).join(', ')}). Claude Code le carica tutte e due e può scegliere quella del plugin`,
            `${it.info.title}: a plugin already has a skill with this name (${same.map((e) => e.name).join(', ')}). Claude Code loads both and may pick the plugin one`
          )
        )
    }
    if (lost.length) plan.warnings.push(tr(`Non più in quarantena, da scaricare di nuovo: ${lost.join(', ')}`, `No longer in quarantine, download again: ${lost.join(', ')}`))
    return plan
  }

  /** Applicato su clic dell'utente nella chat; poi una scansione, perché inventario e conti tornino giusti. */
  private async applyCopilotPlan(planId: string, ids: string[]): Promise<SyncApplyResult> {
    const r = await this.applyPlan(planId, ids)
    void this.scanNow().catch(() => undefined)
    return r
  }

  /** Applica un piano approvato, dalla UI o dalla chat. */
  async applyPlan(planId: string, ids: string[]): Promise<SyncApplyResult> {
    const r = await this.sync.apply(planId, ids)
    const approved = this.approvals.get(planId)
    this.approvals.delete(planId)
    if (approved && r.applied) {
      this.claudeMcp.forget(approved)
      this.recheck(approved)
    }
    return r
  }

  // ---------------- Server MCP in Claude Code ----------------

  /** Rilegge lo stato di un server remoto, senza avviare processi del server. Per uno locale decide l'utente. */
  private recheck(id: string): void {
    try {
      if (this.claudeMcp.target(id).target.remote) void this.claudeMcp.check(id).catch(() => undefined)
    } catch {
      // non è più nell'inventario
    }
  }

  /**
   * Approva per l'utente un server del .mcp.json di un progetto, come farebbe la domanda di Claude Code: enabledMcpjsonServers in
   * .claude/settings.local.json. Passa da planEdit (diff, backup) e quella chiave è fra quelle che non si applicano mai da sole.
   */
  async planMcpApproval(id: string): Promise<SyncPlan> {
    const { inst, target } = this.claudeMcp.target(id)
    if (!target.needsApproval || !target.project) throw new Error(tr('Solo i server del .mcp.json di un progetto si approvano.', 'Only servers in a project’s .mcp.json need approval.'))
    const plan = await this.sync.planEdit(await approvalOps(target.project, inst.name, (await resolvePaths()).claude.stateJson))
    const what = inst.mcp?.url ?? [inst.mcp?.command, ...(inst.mcp?.args ?? [])].join(' ')
    if (plan.actions.length) {
      plan.notes = [
        target.remote
          ? tr(`Da qui in poi Claude si collega a ${what} quando apri ${path.basename(target.project)}. Approva solo se conosci il server.`, `From now on Claude connects to ${what} when you open ${path.basename(target.project)}. Approve only if you know the server.`)
          : tr(`Da qui in poi Claude esegue sul tuo PC, quando apri ${path.basename(target.project)}: ${what}. Approva solo se sai cosa fa.`, `From now on Claude runs this on your computer when you open ${path.basename(target.project)}: ${what}. Approve only if you know what it does.`)
      ]
      this.approvals.set(plan.id, id)
    }
    return plan
  }

  /** L'accesso dalla vista Server MCP, su clic. */
  async mcpSignIn(id: string): Promise<ClaudeMcpReport> {
    if (!this.mcpDefs.size) await this.scanNow()
    await this.claudeMcp.signIn(id)
    return this.claudeMcp.report()
  }

  /** Dopo una sonda ferma all'accesso: come sta quel server in Claude, chiesto a Claude. */
  private checkMeasured(hash: string): void {
    const inv = this.inventory
    const inst = inv?.instances.find((i) => i.mcpConfigHash === hash && isLoaded(i) && claudeMcpTarget(inv, i))
    if (inst) this.recheck(inst.id)
  }

  /** Il pulsante Annulla di un piano nella chat: ripristina tutto il suo backup, poi una scansione. */
  private async undoCopilotPlan(backupId: string): Promise<SyncApplyResult> {
    const plan = await this.sync.planRestore(backupId)
    if (!plan.actions.length) throw new Error(plan.warnings.join('; ') || tr('Niente da ripristinare', 'Nothing to restore'))
    const r = await this.sync.apply(
      plan.id,
      plan.actions.map((a) => a.id)
    )
    void this.scanNow().catch(() => undefined)
    return r
  }

  // ---------------- Valutatore di skill: la skill per gli agenti e le loro richieste ----------------

  /** La skill skill-evaluator nell'archivio: assente, uguale a quella di questa versione, o da aggiornare (anche se c'è ancora valuta-skill, il nome di prima). */
  async agentSkillState(): Promise<{ state: 'missing' | 'current' | 'outdated'; enabled: boolean }> {
    const skills = path.join(this.settings.get().ssotPath, 'skills')
    const cur = await readText(path.join(skills, AGENT_SKILL, 'SKILL.md'))
    const old = await readText(path.join(skills, OLD_AGENT_SKILL, 'SKILL.md'))
    const state = cur === undefined ? (old === undefined ? 'missing' : 'outdated') : cur.replace(/\r\n/g, '\n') === agentSkillText() && old === undefined ? 'current' : 'outdated'
    return { state, enabled: this.settings.get().scout.agentSkill }
  }

  /** Quali programmi del valutatore ci sono: cerca solo i file, non avvia nulla. */
  scoutTools(): ScoutTools {
    const env = claudeEnv()
    return { ytdlp: !!findYtDlp(env), ffmpeg: !!findFfmpeg(env), whisper: !!findWhisper(env), skillspector: !!findSpector(env) }
  }

  /** Il piano che installa (o aggiorna) skill-evaluator per Claude e Codex: come l'installazione di una skill valutata. Toglie valuta-skill, il nome di prima. */
  async planAgentSkill(): Promise<SyncPlan> {
    const dir = await stageAgentSkill(path.join(this.userData, 'scout', 'agent-skill'))
    const key = `skill:${AGENT_SKILL}`
    return this.sync.planInstall([
      {
        req: { key, sourcePath: dir, targets: ['claude', 'agents'] },
        from: tr('PolyContext (skill inclusa)', 'PolyContext (bundled skill)'),
        info: {
          key,
          title: AGENT_SKILL,
          reason: tr(
            'Il valutatore di skill dentro Claude Code e Codex: valuta le skill trovate in rete e chiede a PolyContext di installarle, al posto di skill-installer.',
            'The skill evaluator inside Claude Code and Codex: evaluates skills found online and asks PolyContext to install them, instead of skill-installer.'
          ),
          risk: 'low',
          checked: true
        },
        replaces: OLD_AGENT_SKILL
      }
    ])
  }

  private watchInbox(): void {
    const dir = inboxDir()
    // La cartella la crea la skill skill-evaluator; PolyContext solo se la skill è prevista.
    if (!this.settings.get().scout.agentSkill && !fsSync.existsSync(dir)) return
    try {
      fsSync.mkdirSync(dir, { recursive: true })
      this.inboxWatch = fsSync.watch(dir, () => {
        clearTimeout(this.inboxTimer)
        this.inboxTimer = setTimeout(() => void this.processInbox(), 1500)
      })
      this.inboxWatch.on('error', () => undefined)
    } catch {
      // senza watcher la inbox si legge comunque dopo ogni scansione
    }
    this.inboxTimer = setTimeout(() => void this.processInbox(), 5000)
  }

  /**
   * Le richieste di skill-evaluator (~/.polycontext/inbox/*.json): ogni richiesta diventa un piano di installazione
   * nel pannello di Poly, senza agente. Le skill si scaricano in quarantena; si installano solo con un clic.
   */
  processInbox(): Promise<void> {
    this.inboxRun ??= (async () => {
      const dir = inboxDir()
      const done = path.join(path.dirname(dir), 'processed')
      const files = (await fs.readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith('.json')).sort()
      for (const f of files) {
        const file = path.join(dir, f)
        let text: string
        try {
          text = await fs.readFile(file, 'utf8')
          await fs.mkdir(done, { recursive: true })
          await fs.rename(file, path.join(done, f))
        } catch {
          continue
        }
        try {
          await this.inboxRequest(parseInbox(f, text))
        } catch (e) {
          this.copilot.addExternal(tr(`Richiesta di installazione ${f} non valida: ${(e as Error).message}`, `Invalid installation request ${f}: ${(e as Error).message}`))
        }
      }
    })().finally(() => {
      this.inboxRun = undefined
    })
    return this.inboxRun
  }

  private async inboxRequest(r: import('./scout/agentSkill').InboxRequest): Promise<void> {
    const requests: InstallRequest[] = []
    const problems: string[] = []
    let project: string | undefined
    if (r.scope === 'project' && r.cwd) {
      const n = normalize(r.cwd)
      project = this.inventory?.projects
        .filter((p) => n === normalize(p.path) || n.startsWith(normalize(p.path) + path.sep))
        .sort((a, b) => b.path.length - a.path.length)[0]?.path
      if (!project) problems.push(tr(`${r.cwd} non è fra i progetti di PolyContext: la proposta è per tutti i progetti`, `${r.cwd} is not among PolyContext's projects: the proposal is for all projects`))
    }
    for (const s of r.skills) {
      try {
        const f = await this.scout.fetch(s.url, s.name ? [s.name] : undefined)
        const pick = s.name ? f.skills.filter((x) => x.name === s.name!.toLowerCase()) : f.skills
        if (!pick.length) problems.push(tr(`${s.url}: nessuna skill${s.name ? ` «${s.name}»` : ''} trovata`, `${s.url}: no skill${s.name ? ` “${s.name}”` : ''} found`))
        for (const x of pick.slice(0, 15))
          requests.push({ candidate: x.id, verdict: s.verdict, reason: s.reason, targets: ['claude', 'agents'], ...(project ? { offExcept: [project] } : {}) })
      } catch (e) {
        problems.push(`${s.url}: ${(e as Error).message}`)
      }
    }
    const who = r.from === 'codex' ? 'Codex' : r.from === 'claude-code' ? 'Claude Code' : r.from
    const where = project ? tr(` per ${path.basename(project)}`, ` for ${path.basename(project)}`) : ''
    const note = tr(
      `Richiesta di ${who} (skill ${AGENT_SKILL})${where}: ${r.skills.length === 1 ? '1 skill valutata' : `${r.skills.length} skill valutate`}. Il rischio nella scheda lo calcola PolyContext.`,
      `Request from ${who} (${AGENT_SKILL} skill)${where}: ${r.skills.length === 1 ? '1 skill evaluated' : `${r.skills.length} skills evaluated`}. The risk in the card is computed by PolyContext.`
    )
    if (!requests.length) {
      this.copilot.addExternal(`${note}\n${problems.join('\n')}`)
      return
    }
    const req: CopilotPlanRequest = { kind: 'install', requests }
    const plan = await this.planInstall(requests)
    plan.warnings.push(...problems)
    if (!plan.actions.length) {
      this.copilot.addExternal([note, ...plan.warnings].join('\n'))
      return
    }
    this.copilot.addExternal(note, { title: tr(`Installa skill da ${who}${where}`, `Install skills from ${who}${where}`), request: req, plan, from: who })
  }

  // ---------------- Profiler MCP (solo su richiesta esplicita) ----------------

  getProfiles(): McpProfileResult[] {
    return this.profiles.all()
  }

  async profile(hashes: string[], force: boolean): Promise<void> {
    if (!this.mcpDefs.size) await this.scanNow()
    const s = this.settings.get()
    const queue = [...new Set(hashes)].filter((h) => !this.profiling.has(h))
    const run = async (hash: string) => {
      const def = this.mcpDefs.get(hash)
      if (!def) return
      const cached = this.profiles.get(hash)
      if (cached && !force) {
        this.emit('profileProgress', { configHash: hash, serverName: def.name, state: 'done', result: cached })
        return
      }
      this.profiling.add(hash)
      this.emit('profileProgress', { configHash: hash, serverName: def.name, state: 'running' })
      try {
        const result = await profileServer(def, { timeoutMs: s.mcpTimeoutSec * 1000, configHash: hash })
        await this.profiles.set(result)
        this.opts.diagnostics?.record('profile', result.ok ? 'ok' : 'error', {
          durationMs: result.durationMs, profileError: result.errorKind, error: result.error
        })
        this.emit('profileProgress', { configHash: hash, serverName: def.name, state: 'done', result })
        if (result.errorKind === 'login') this.checkMeasured(hash)
      } catch (error) {
        this.opts.diagnostics?.record('profile', 'error', { error })
        throw error
      } finally {
        this.profiling.delete(hash)
      }
    }
    // Pochi server alla volta: ognuno può avviare node/python.
    const workers = Array.from({ length: Math.min(3, queue.length) }, async () => {
      while (queue.length) await run(queue.shift()!)
    })
    await Promise.all(workers)
  }

  dispose(): void {
    this.cloud.dispose()
    this.skillProbes.cancel()
    this.claudeMcp.cancel()
    this.console.dispose()
    clearTimeout(this.timer)
    this.copilot.close()
    this.inboxWatch?.close()
    clearTimeout(this.inboxTimer)
    void this.mcp?.then((m) => m.close()).catch(() => undefined)
    this.sync.dispose()
  }
}

const hostOf = (url?: string): string => {
  try {
    return new URL(url ?? '').host
  } catch {
    return url ?? ''
  }
}

/** Spuntata all'apertura della scheda: solo se è consigliata e il rischio non è alto. */
export const startsChecked = (verdict: ScoutVerdict | undefined, risk: ScoutRisk): boolean => verdict === 'recommended' && risk !== 'high'

/** Rischio di una skill scaricata: il peggiore fra controlli statici e SkillSpector, con i motivi principali. */
export function skillRisk(s: ScoutSkill): { risk: ScoutRisk; reasons: string[] } {
  const order: ScoutRisk[] = ['low', 'medium', 'high']
  let risk: ScoutRisk = s.risk
  const reasons = s.findings
    .filter((f) => f.severity !== 'low')
    .sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'high' ? -1 : 1))
    .slice(0, 4)
    .map((f) => `${f.text} (${f.file}${f.line ? `:${f.line}` : ''})`)
  const sp = s.spector
  if (sp && typeof sp.score === 'number') {
    const v = (sp.verdict ?? '').toUpperCase()
    const r: ScoutRisk = v === 'DO_NOT_INSTALL' || (sp.score ?? 0) > 50 ? 'high' : v === 'CAUTION' || (sp.score ?? 0) > 20 ? 'medium' : 'low'
    if (order.indexOf(r) > order.indexOf(risk)) risk = r
    if (r !== 'low') reasons.unshift(tr(`SkillSpector: ${sp.score ?? '?'} su 100 (${sp.band ?? v})`, `SkillSpector: ${sp.score ?? '?'} out of 100 (${sp.band ?? v})`))
  }
  return { risk, reasons }
}
