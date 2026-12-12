import { EventEmitter } from 'node:events'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { AdoptCandidate, CopilotEvent, CopilotPlanRequest, CopilotSignal, SyncApplyResult, SyncPlan, Inventory, McpProfileResult, McpServerDef, ProfileProgress, Rule, ScanPhase, ScanStatus, Settings, SkillUsage, SuggestionsResult } from '@shared/types'
import { copilotWorkDir, createCopilot, type Copilot, type CopilotDeps } from './copilot/chat'
import { runClaudeCommand } from './copilot/claudeCode'
import { startCopilotMcp, type CopilotMcp } from './copilot/mcpServer'
import { analysisPrompt, computeSignal, readLastAnalysis, writeLastAnalysis } from './copilot/signal'
import { copilotTools, type CopilotSource } from './copilot/tools'
import { normalize } from './core/fsutil'
import { SettingsStore } from './core/settings'
import { setClaudeEstimateFactor } from './core/tokens'
import { ProfileCache } from './profiler/cache'
import { profileServer } from './profiler/mcpProfiler'
import { resolvePaths, transcriptDirs } from './paths/resolver'
import { RepoFacts } from './rules/facts'
import { loadRules } from './rules/rules'
import { suggest } from './rules/suggest'
import { scan } from './scanner'
import { SyncEngine } from './sync/engine'
import { loadManifest } from './sync/store'
import { collectSkillUsage, emptyUsageCache, type UsageCache } from './usage/skillUsage'
import { pickLang, setLang, tr } from '@shared/i18n'

/** Finestra dell'uso delle skill. */
const USAGE_DAYS = 30

export interface ServiceEvents {
  scanStatus: [ScanStatus]
  scanPhase: [ScanPhase]
  inventory: [Inventory]
  profileProgress: [ProfileProgress]
  skillUsage: [SkillUsage]
  copilot: [CopilotEvent]
}

/** Stato applicativo del main process: settings, ultima scansione, scheduler e coda del profiler. */
export class AppService extends EventEmitter<ServiceEvents> {
  readonly settings: SettingsStore
  readonly profiles: ProfileCache
  readonly sync: SyncEngine
  readonly copilot: Copilot
  private mcp?: Promise<CopilotMcp>
  private inventory: Inventory | null = null
  private mcpDefs = new Map<string, McpServerDef>()
  private status: ScanStatus = { running: false }
  private newsSeen?: Set<string>
  private timer?: NodeJS.Timeout
  private scanPromise?: Promise<void>
  private profiling = new Set<string>()
  private usage: SkillUsage | null = null
  private usagePromise?: Promise<SkillUsage>
  /** Fatti dei repo per le regole (file, estensioni, parole chiave): valgono fino alla scansione successiva. */
  private facts?: RepoFacts

  /** copilot: in sviluppo, motore finto al posto di Claude Code (snapshot della UI). */
  constructor(
    private userData: string,
    private opts: { version: string; copilot?: Partial<CopilotDeps>; systemLanguages?: string[] } = { version: '0.0.0' }
  ) {
    super()
    this.settings = new SettingsStore(path.join(userData, 'settings.json'))
    this.profiles = new ProfileCache(path.join(userData, 'mcp-profile-cache.json'))
    this.sync = new SyncEngine({
      userData,
      getSettings: () => this.settings.get(),
      getPaths: () => resolvePaths(),
      getProjects: () => this.inventory?.projects.map((p) => p.path) ?? [],
      // Solo per applicare una disinstallazione di plugin, su clic dell'utente.
      runClaude: (args, cwd) => runClaudeCommand(args, cwd)
    })
    this.copilot = createCopilot({
      dir: this.copilotDir,
      version: opts.version,
      send: (e) => this.emit('copilot', e),
      log: (m) => console.log(m),
      getOptions: () => this.settings.get().copilot,
      saveOptions: async (o) => void (await this.updateSettings({ copilot: o })),
      // Il server MCP parte al primo messaggio e resta acceso finché l'app è aperta.
      startMcp: () => (this.mcp ??= startCopilotMcp(copilotTools(this.copilotSource()), { version: opts.version, log: (m) => console.log(m) }).catch((e) => {
        this.mcp = undefined
        throw e
      })),
      makePlan: (req) => this.copilotPlan(req),
      applyPlan: (id, ids) => this.applyCopilotPlan(id, ids),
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
    await this.sync.init()
    // L'ultimo inventario rende la UI subito utile; le definizioni MCP (con segreti) non vengono mai salvate.
    try {
      this.inventory = JSON.parse(await fs.readFile(this.inventoryFile, 'utf8'))
      this.status.lastScanAt = this.inventory?.scannedAt
    } catch {
      this.inventory = null
    }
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
    this.setStatus({ running: true, error: undefined })
    try {
      const { inventory, mcpDefs } = await scan({ roots: s.projectRoots, excludeDirs: s.excludeDirs, maxDepth: s.maxDepth, onPhase: (p) => this.emit('scanPhase', p) })
      this.inventory = inventory
      this.mcpDefs = mcpDefs
      this.facts = undefined
      await fs.writeFile(this.inventoryFile, JSON.stringify(inventory))
      this.emit('inventory', inventory)
      this.setStatus({ running: false, lastScanAt: inventory.scannedAt })
      // Ogni scansione periodica verifica anche l'archivio: copre le modifiche sfuggite al watcher.
      void this.sync.verifyAndHeal('scansione')
      void this.refreshUsage().catch(() => undefined)
    } catch (e) {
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

  async updateSettings(patch: Partial<Settings>): Promise<Settings> {
    const { prev, next } = await this.settings.update(patch)
    setClaudeEstimateFactor(next.claudeEstimateFactor)
    // Cambio di lingua: i testi calcolati dal main (note, suggerimenti, piani) si rifanno nella lingua nuova.
    const langChanged = prev.language !== next.language
    if (langChanged) setLang(pickLang(next.language, this.opts.systemLanguages ?? []))
    const rootsChanged = JSON.stringify(prev.projectRoots) !== JSON.stringify(next.projectRoots)
    const scanChanged = rootsChanged || prev.maxDepth !== next.maxDepth || JSON.stringify(prev.excludeDirs) !== JSON.stringify(next.excludeDirs)
    if ((scanChanged || langChanged || (!prev.onboarded && next.onboarded)) && next.onboarded) void this.scanNow()
    else if (prev.scanIntervalMin !== next.scanIntervalMin) this.schedule()
    if (langChanged) void this.sync.refresh()
    if (prev.ssotPath !== next.ssotPath || prev.sync.watch !== next.sync.watch) {
      await this.sync.restartWatcher()
      void this.sync.refresh()
    }
    return next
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
        if (c?.v === 3 && c.files) cache = c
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
      this.usage = { ...r.usage, uses: r.usage.uses.filter((u) => !mine(u.cwd)), mcp: r.usage.mcp?.filter((u) => !mine(u.cwd)), sessions: r.usage.sessions.filter((x) => !mine(x.cwd)) }
      this.emit('skillUsage', this.usage)
      return this.usage
    })().finally(() => {
      this.usagePromise = undefined
    })
    return this.usagePromise
  }

  // ---------------- Regole e suggerimenti per progetto (M3) ----------------

  /** Suggerimenti ignorati (repo|chiave|azione, user|chiave|azione) e candidati all'adozione ignorati (adopt|chiave). */
  private get ignoredFile() {
    return path.join(this.userData, 'suggestions-ignored.json')
  }

  private async loadIgnored(): Promise<Set<string>> {
    try {
      const v = JSON.parse(await fs.readFile(this.ignoredFile, 'utf8'))
      return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
    } catch {
      return new Set()
    }
  }

  /** Suggerimenti di tutti i progetti: regole dell'archivio (o la predefinita), ultimo inventario, uso delle skill. Non scrive nulla. */
  async getSuggestions(rules?: Rule[]): Promise<SuggestionsResult> {
    const s = this.settings.get()
    const info = rules ? { file: '', exists: true, rules, builtin: false } : await loadRules(s.ssotPath)
    const inv = this.inventory
    if (!inv) return { computedAt: new Date().toISOString(), rules: info, byRepo: {}, user: [], stuck: {} }
    const usage = await this.getSkillUsage().catch(() => undefined)
    const manifest = await loadManifest(s.ssotPath).catch(() => null)
    const facts = (this.facts ??= new RepoFacts(s.excludeDirs))
    return suggest({ inv, usage, manifest, rules: info, evidence: (repo, w) => facts.evidence(repo, w), ignored: await this.loadIgnored() })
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
    const [cands, ignored] = await Promise.all([this.sync.candidates(), this.loadIgnored()])
    return cands.map((c) => (ignored.has(`adopt|${c.key}`) ? { ...c, ignored: true } : c))
  }

  async ignoreSuggestion(id: string, ignored: boolean): Promise<void> {
    const set = await this.loadIgnored()
    if (ignored) set.add(id)
    else set.delete(id)
    const tmp = `${this.ignoredFile}.tmp`
    await fs.writeFile(tmp, JSON.stringify([...set].sort(), null, 1))
    await fs.rename(tmp, this.ignoredFile)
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
      suggestions: () => this.getSuggestions(),
      profiles: () => this.getProfiles(),
      syncStatus: () => this.sync.getStatus(),
      repoScope: (repo) => this.sync.repoScope(repo),
      adoptCandidates: () => this.adoptCandidates(),
      propose: async (title, req) => {
        const plan = await this.copilotPlan(req)
        if (plan.actions.length) this.copilot.addPlan(title, req, plan)
        return plan
      }
    }
  }

  /** Il piano di una proposta del copilota: lo stesso motore e le stesse anteprime della UI. */
  private copilotPlan(req: CopilotPlanRequest): Promise<SyncPlan> {
    switch (req.kind) {
      case 'scope':
        return this.sync.planScope(req.changes)
      case 'adopt':
        return this.sync.planAdopt(req.requests)
      case 'unmanage':
        return this.sync.planUnmanage(req.keys)
      case 'remove':
        return this.sync.planRemove(req.keys)
      case 'realign':
        return this.sync.planRealign()
      case 'uninstall':
        return this.sync.planUninstall(req.requests)
      case 'rules':
        return this.sync.planRules(req.change, (before, after, names) => this.rulesEffect(before, after, names))
    }
  }

  /** Applicato su clic dell'utente nella chat; poi una scansione, perché inventario e conti tornino giusti. */
  private async applyCopilotPlan(planId: string, ids: string[]): Promise<SyncApplyResult> {
    const r = await this.sync.apply(planId, ids)
    void this.scanNow().catch(() => undefined)
    return r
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
        this.emit('profileProgress', { configHash: hash, serverName: def.name, state: 'done', result })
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
    clearTimeout(this.timer)
    this.copilot.close()
    void this.mcp?.then((m) => m.close()).catch(() => undefined)
    this.sync.dispose()
  }
}
