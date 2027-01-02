// Il motore della sincronizzazione: coda delle operazioni, stato, applicazione dei piani, verifica automatica, watcher.
// Confronto, candidati, piani ed esecuzione di ogni operazione stanno nei moduli importati qui sotto.
import { EventEmitter } from 'node:events'
import fsSync from 'node:fs'
import path from 'node:path'
import type {
  AdoptCandidate,
  AdoptRequest,
  Inventory,
  BackupInfo,
  BridgeTarget,
  InstructionsTargetId,
  McpTargetId,
  OrcaMcpProfile,
  RepoScopeStatus,
  Rule,
  RulesChange,
  ScopeChange,
  SkillTargetId,
  SyncAction,
  SyncApplyResult,
  SyncLogEntry,
  SyncNotice,
  SyncOp,
  SyncPlan,
  SyncStatus,
  SyncTargetId,
  TargetAppId,
  DeleteRequest,
  UninstallRequest,
  EditOp
} from '@shared/types'
import { TOOL_TARGETS } from '@shared/types'
import type { CloudIncoming, CloudKey } from '@shared/cloud'
import { tr } from '@shared/i18n'
import { checkGroup, defaultChecks } from '@shared/plans'
import { exists, isDir } from '../core/fsutil'
import { fingerprint, inspect, probeFileLinkMode, samePath } from './fsops'
import type { RepoAccess } from './configFiles'
import { analyzeRepo, repoRulesKey } from './scope'
import { BackupSession, commitAll, ensureArchive, listBackups, saveManifest, StateFile, SyncLog, type Manifest } from './store'
import { SKILL_TARGETS, TOOL_TARGET_IDS, INSTR_FILE, parseKey, targetPath, tilde, hasTarget, ctx, scopeCtx, type SyncEngineOptions } from './context'
import { installerChecks, checkSkill, checkInstructions, checkMcp, recordClean } from './status'
import { orcaMcp, orcaNote } from './orcaMcp'
import { computeCandidates } from './candidates'
import { autoApplyBlock, type PlanRecord } from './plan'
import { referenceChanges, planReferences } from './planBridge'
import { planShare, planAdopt, planInstall, type InstallItem } from './planAdopt'
import { buildRealign } from './planRealign'
import { mirrorItem, readMirrors, suspendedMirrors, type Mirror } from './mirror'
import { planTarget, planScope } from './planScope'
import { isPluginKey, managedPlugins, type MissingPlugin, planMissingPlugins, planPlugin, waitingFor } from './planPlugins'
import { planUnmanage, planRemove, planUninstall } from './planRemove'
import { planDelete } from './planDelete'
import { planAgentGuide } from './agentGuide'
import { planRules, planEdit, planRestore } from './planFiles'
import { cloudRealign, inLibrary, planCloud, type CloudOp } from './planCloud'
import { isStale, execute } from './execute'
export { targetPath, type SyncEngineOptions } from './context'
export type { InstallItem } from './planAdopt'

const OP_ORDER: Record<SyncOp, number> = { install: -1, scope: 0, adopt: 0, pull: 1, restore: 2, retire: 3, unlink: 3, replace: 4, push: 4, link: 5, repo: 5, trust: 5, user: 5, stub: 6, unmanage: 7, uninstall: -1, rules: 0, remove: 0, delete: 3, edit: 5, mirror: 1, cloud: 0 }

/** La cartella di una skill esce dall'archivio per ultima, come con la fine di un mirroring: senza, i suoi collegamenti nei progetti sembrerebbero cambiati. */
const order = (a: SyncAction): number => (a.op === 'remove' && a.itemKey.startsWith('skill:') ? OP_ORDER.unmanage : OP_ORDER[a.op])

type Source = SyncLogEntry['source']

/** Le eccezioni MCP del repo che i profili Claude di Orca non hanno ancora. Per Codex conta la fiducia, che analyzeRepo segnala già. */
const repoNotes = (orca: OrcaMcpProfile[], repo: string): string[] =>
  orca.flatMap((p) => (p.app === 'orca-claude' ? p.rows.filter((r) => r.dir && r.state !== 'ok' && samePath(r.dir, repo)).map((r) => orcaNote(p, r)) : []))

/**
 * Archivio unico (Single Source of Truth) e destinazioni collegate.
 * Ogni scrittura passa da un piano mostrato in anteprima; ciò che verrebbe sovrascritto finisce in un backup.
 */
export class SyncEngine extends EventEmitter<{
  status: [SyncStatus]
  notice: [SyncNotice]
  /** Elementi di GitHub scritti davvero da un piano cloud, e riportati indietro dal ripristino del suo backup. */
  cloudApplied: [keys: CloudKey[], planId: string]
  cloudUndone: [keys: CloudKey[]]
}> {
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
  /** Mirroring dell'ultimo controllo, con il testo dei riferimenti che il renderer non riceve. */
  private mirrors = new Map<string, Mirror>()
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

  /** Quello che ricevono i moduli dei piani e dell'esecuzione: ognuno dichiara nel suo tipo solo la parte che usa. */
  private get env() {
    return { opts: this.opts, plans: this.plans, state: this.state, backupsRoot: this.backupsRoot, mirrors: this.mirrors }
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

  // ---------------- Stato ----------------

  getStatus(): Promise<SyncStatus> {
    return this.last ? Promise.resolve(this.last) : this.refresh()
  }

  refresh(): Promise<SyncStatus> {
    return this.exclusive(() => this.computeAndEmit())
  }

  private async computeAndEmit(error?: string): Promise<SyncStatus> {
    const st = await this.computeStatus()
    await recordClean(this.state, st)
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
    this.mirrors = new Map()
    if (!manifestExists) return base
    const c = await ctx(this.opts)
    this.mirrors = await readMirrors(c, this.opts)
    for (const [name, e] of Object.entries(c.manifest.skills)) {
      const item = await checkSkill(this.state, c, name, e.targets ?? [], e.default)
      const mirror = this.mirrors.get(name)
      base.items.push(mirror ? mirrorItem(item, mirror) : item)
    }
    for (const [name, e] of Object.entries(c.manifest.instructions)) base.items.push(await checkInstructions(this.state, c, name, e.file ?? INSTR_FILE, e.targets ?? []))
    for (const [name, e] of Object.entries(c.manifest.mcp)) base.items.push(await checkMcp(this.state, c, name, e.targets ?? [], e.default))
    for (const repo of Object.keys(c.manifest.repos)) base.repos.push((await analyzeRepo({ ...scopeCtx(c), suspended: suspendedMirrors(this.mirrors) }, repo)).status)
    const orca = await orcaMcp(scopeCtx(c))
    if (orca.length) {
      base.orcaMcp = orca
      for (const item of base.items) {
        const notes = item.kind === 'mcp' ? orca.flatMap((p) => p.rows.filter((r) => !r.dir && r.name === item.name && r.state !== 'ok').map((r) => orcaNote(p, r))) : []
        if (notes.length) item.notes = [...(item.notes ?? []), ...notes]
      }
      for (const r of base.repos) r.notes.push(...repoNotes(orca, r.repo))
    }
    const plugins = await managedPlugins(c)
    if (plugins.length) base.plugins = plugins
    const { reinstalled } = await installerChecks(this.state, c)
    if (reinstalled.length) base.reinstalled = reinstalled
    return base
  }

  /** Stato degli interruttori di un progetto qualsiasi (anche senza eccezioni registrate). */
  repoScope(repo: string): Promise<RepoScopeStatus> {
    return this.exclusive(async () => {
      const sc = { ...scopeCtx(await ctx(this.opts)), suspended: suspendedMirrors(this.mirrors) }
      const { status } = await analyzeRepo(sc, repo)
      status.notes.push(...repoNotes(await orcaMcp(sc, { want: (_key, dir) => !!dir && samePath(dir, status.repo) }), status.repo))
      return status
    })
  }

  // ---------------- Candidati all'adozione ----------------

  candidates(): Promise<AdoptCandidate[]> {
    return this.exclusive(() => computeCandidates(this.opts))
  }

  // ---------------- Piani (anteprima) ----------------
  // Ogni piano è nel modulo della sua area (plan*.ts), con i suoi commenti: qui entra solo nella coda.

  planReferences(repo: string, only?: string[], remove?: boolean, target?: BridgeTarget, sourceIds?: string[]): Promise<SyncPlan> {
    return this.exclusive(() => planReferences(this.env, repo, only, remove, target, sourceIds))
  }

  planShare(inv: Inventory | null, app: string, ids: string | string[], repo?: string): Promise<SyncPlan> {
    return this.exclusive(() => planShare(this.env, inv, app, ids, repo))
  }

  planPlugin(inv: Inventory | null, id: string): Promise<SyncPlan> {
    return this.exclusive(() => planPlugin(this.env, inv, id))
  }

  planAdopt(reqs: AdoptRequest[]): Promise<SyncPlan> {
    return this.exclusive(() => planAdopt(this.env, reqs))
  }

  planInstall(items: InstallItem[]): Promise<SyncPlan> {
    return this.exclusive(() => planInstall(this.env, items))
  }

  planTarget(key: string, app: TargetAppId, on: boolean): Promise<SyncPlan> {
    return this.exclusive(() => planTarget(this.env, key, app, on))
  }

  planScope(changes: ScopeChange[]): Promise<SyncPlan> {
    return this.exclusive(() => planScope(this.env, changes))
  }

  planUnmanage(keys: string[]): Promise<SyncPlan> {
    return this.exclusive(() => planUnmanage(this.env, keys))
  }

  planRemove(keys: string[]): Promise<SyncPlan> {
    return this.exclusive(() => planRemove(this.env, keys))
  }

  planUninstall(reqs: UninstallRequest[]): Promise<SyncPlan> {
    return this.exclusive(() => planUninstall(this.env, reqs))
  }

  planDelete(inv: Inventory | null, req: DeleteRequest): Promise<SyncPlan> {
    return this.exclusive(() => planDelete(this.env, inv, req))
  }

  planRules(change: RulesChange, effect?: (before: Rule[], after: Rule[], names: string[]) => Promise<string[]>): Promise<SyncPlan> {
    return this.exclusive(() => planRules(this.env, change, effect))
  }

  planAgentGuide(remove: boolean): Promise<SyncPlan> {
    return this.exclusive(() => planAgentGuide(this.env, remove))
  }

  planEdit(ops: EditOp[], access?: RepoAccess): Promise<SyncPlan> {
    return this.exclusive(() => planEdit(this.env, ops, access))
  }

  planRestore(backupId: string): Promise<SyncPlan> {
    return this.exclusive(() => planRestore(this.env, backupId))
  }

  /** Una lettura dell'archivio senza piani a metà. fn non deve chiamare altri metodi del motore. */
  quiet<T>(fn: () => Promise<T>): Promise<T> {
    return this.exclusive(fn)
  }

  planCloud(items: CloudIncoming[]): Promise<SyncPlan> {
    return this.exclusive(() => planCloud(this.env, items))
  }

  planRealign(): Promise<SyncPlan> {
    return this.exclusive(async () => {
      const st = await this.computeStatus()
      return (await buildRealign(this.env, st, await this.opts.getPaths())).plan
    })
  }

  /** Perché un piano in anteprima non si può applicare senza chiedere (undefined: si può). */
  autoApplyBlock(planId: string): Promise<string | undefined> {
    return autoApplyBlock(this.env, planId)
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

  /** I plugin di un altro PC, installati dal clic dell'utente in «I tuoi PC»: il piano nasce e si applica qui, nessun altro lo può riusare. */
  installPlugins(list: MissingPlugin[]): Promise<SyncApplyResult> {
    return this.exclusive(async () => {
      const rec = await planMissingPlugins(this.env, list)
      this.plans.delete(rec.plan.id)
      return this.applyRecord(rec, new Set(rec.plan.actions.map((a) => a.id)), 'utente')
    })
  }

  /** Applicazione automatica delle novità da GitHub, con le spunte di partenza dell'anteprima. Cosa si può applicare così lo decide il servizio. */
  applyCloud(planId: string): Promise<SyncApplyResult> {
    return this.exclusive(async () => {
      const rec = this.plans.get(planId)
      if (!rec || rec.plan.kind !== 'cloud') throw new Error(tr("Anteprima scaduta: rigenerala prima di applicare", 'Preview expired: regenerate it before applying'))
      this.plans.delete(planId)
      const res = await this.applyRecord(rec, defaultChecks(rec.plan), 'cloud')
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
    const c = await ctx(this.opts)
    if (rec.plan.targetChange) {
      for (const a of rec.plan.actions) {
        const int = rec.internals.get(a.id)!
        if (!ids.has(a.id) || await isStale(c, a, int))
          throw new Error(tr('Conferma il piano completo con una nuova anteprima.', 'Confirm the entire plan with a new preview.'))
      }
    }
    if (rec.references) {
      const { changes } = await referenceChanges(this.opts, c, rec.references)
      const current = new Map(changes.map(r => [r.target, r]))
      for (const a of rec.plan.actions) if (ids.has(a.id) &&
        JSON.stringify(current.get(a.path)) !== JSON.stringify(rec.internals.get(a.id)?.reference))
        throw new Error(tr('Sorgente, destinazione o plugin cambiati. Ripeti l’anteprima.', 'Source, target or plugins changed. Preview again.'))
    }
    if (rec.libraryRoot) {
      // Contano solo le skill scelte: togliere la spunta a una non ferma le altre.
      const adoptions = rec.plan.actions.filter(a => a.op === 'adopt' && ids.has(a.id))
      const changed = await Promise.all(adoptions.map(async a => (await fingerprint(a.path)) !== (rec.internals.get(a.id)?.fp ?? 'missing')))
      if (!adoptions.length || !samePath(rec.libraryRoot, c.root) || changed.some(Boolean))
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
      delete: tr('eliminazione', 'deletion'),
      install: tr('installazione di skill', 'skill installation'),
      plugin: tr('plugin su più agenti', 'plugin on several agents'),
      edit: tr('modifica dei file', 'file changes'),
      cloud: tr('novità dagli altri PC', 'news from your other computers')
    }[rec.plan.kind]
    if (rec.plan.kind === 'scope' && rec.plan.actions.some((a) => a.op === 'scope') && !rec.plan.actions.some((a) => a.op === 'scope' && ids.has(a.id)))
      throw new Error(tr("Serve anche la modifica dell'archivio: senza, il riallineamento annullerebbe le altre", "The library change is needed too: without it, the realignment would undo the others"))
    const cloud = rec.plan.actions.flatMap((a) => (ids.has(a.id) ? (rec.internals.get(a.id)?.cloud ?? []) : []))
    const before = structuredClone(c.manifest)
    if (rec.plan.kind === 'adopt' || rec.plan.kind === 'install' || rec.plan.kind === 'plugin' || cloud.some(inLibrary)) await ensureArchive(c.root)
    this.applying = true
    this.emit('status', { ...(this.last ?? (await this.computeStatus())), busy: true })
    const session = new BackupSession(this.backupsRoot, `${label}${source === 'utente' ? '' : ` (${source === 'scansione' ? tr('scansione', 'scan') : source === 'cloud' ? tr('automatico', 'automatic') : source})`}`)
    const logs: SyncLogEntry[] = []
    const appliedTargets = new Map<string, Set<SyncTargetId>>()
    const groupsDone = new Set<string>()
    const done = new Set<string>()
    try {
      // Fotografia dell'archivio prima di toccarlo.
      const localReferences = !!rec.references || [...rec.internals.values()].every(i => i.restoreReference || i.restoreHooks)
      if (!localReferences) await commitAll(c.root, tr('PolyContext: modifiche nell’archivio prima di applicare un piano', 'PolyContext: library changes before applying a plan')).catch(() => false)
      const actions = rec.plan.actions.filter((a) => ids.has(a.id)).sort((a, b) => order(a) - order(b))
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
          if (int.with && !ids.has(int.with)) {
            result.skipped.push({ id: a.id, reason: tr("serve anche l'eliminazione dall'archivio: senza, il riallineamento la rimetterebbe", 'deletion from the library is needed too: without it, realignment would put it back') })
            continue
          }
          if (waitingFor(a, int, done)) {
            result.skipped.push({ id: a.id, reason: cloud.length ? tr(`${a.detail}: serve prima la modifica dell'archivio`, `${a.detail}: the library change is needed first`) : rec.plan.kind === 'delete' ? tr("serve prima l'eliminazione da cui dipende, che non è riuscita o non è stata scelta", 'the deletion it depends on is needed first, and it failed or was not chosen') : tr("serve prima l'installazione del plugin", 'the plugin has to be installed first') })
            continue
          }
          if (rec.plan.targetChange && (result.failed.length || result.skipped.length)) {
            result.skipped.push({ id: a.id, reason: tr('Piano interrotto', 'Plan interrupted') })
            continue
          }
          const stale = await isStale(c, a, int)
          if (stale) {
            result.skipped.push({ id: a.id, reason: stale })
            continue
          }
          session.cloudKey = int.cloudKey
          await execute(this.env, c, a, int, session)
          if (a.target) {
            const s = appliedTargets.get(a.itemKey) ?? new Set()
            s.add(a.target)
            appliedTargets.set(a.itemKey, s)
          }
          result.applied++
          done.add(a.id)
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
      for (const a of actions.filter((x) => x.op === 'adopt' && !isPluginKey(x.itemKey))) {
        const int = rec.internals.get(a.id)!
        if (result.failed.some((f) => f.id === a.id) || result.skipped.some((s) => s.id === a.id)) continue
        const { kind, name } = parseKey(a.itemKey)
        const done = appliedTargets.get(a.itemKey) ?? new Set()
        const targets = (int.targets ?? []).filter((t) => done.has(t) || int.satisfied?.includes(t))
        if (kind === 'skill' || kind === 'mcp') {
          const dflt = int.adoptDefault ? { default: int.adoptDefault } : {}
          if (kind === 'skill') c.manifest.skills[name] = { targets: targets as SkillTargetId[], ...dflt, ...(int.mirror ? { mirror: int.mirror.source } : {}) }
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
        // Con un'installazione non riuscita l'archivio non cambia, e intanto può averlo cambiato l'utente.
        (rec.plan.kind !== 'plugin' || actions.some((a) => a.op !== 'install' && done.has(a.id))) &&
        !localReferences && actions.some((a) => a.op === 'adopt' || a.op === 'unmanage' || a.op === 'remove' || a.op === 'restore' || (a.op === 'cloud' && done.has(a.id) && inLibrary(rec.internals.get(a.id)!.cloud!)) || (a.op === 'scope' && !result.failed.some((f) => f.id === a.id) && !result.skipped.some((x) => x.id === a.id))) &&
        (await isDir(c.root))
      )
        await saveManifest(c.root, c.manifest)
      const written = actions.flatMap((a) => (done.has(a.id) ? (rec.internals.get(a.id)?.cloud ?? []) : []))
      if (written.some(inLibrary)) await this.realignCloud(rec, before, written, { source, session, logs, result })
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
    // Un elemento è scritto se lo sono tutte le sue operazioni scelte (un plugin ne ha una per worktree).
    // Prima dello stato: chi lo ascolta deve già sapere che queste modifiche non sono sue.
    for (const undo of [false, true]) {
      const own = rec.plan.actions.filter((a) => ids.has(a.id) && rec.internals.get(a.id)?.cloudKey && !!rec.internals.get(a.id)!.undo === undo)
      const left = new Set(own.filter((a) => !done.has(a.id)).map((a) => rec.internals.get(a.id)!.cloudKey!))
      const keys = [...new Set(own.map((a) => rec.internals.get(a.id)!.cloudKey!))].filter((k) => !left.has(k))
      if (keys.length && undo) this.emit('cloudUndone', keys)
      else if (keys.length) this.emit('cloudApplied', keys, rec.plan.id)
    }
    await this.computeAndEmit()
    return result
  }

  /**
   * Dopo un piano cloud: porta nelle app solo gli elementi e i progetti appena scritti, con le sole correzioni automatiche.
   * Vale anche con il riallineamento automatico spento, perché il piano è già approvato. Il resto si segnala e aspetta l'utente.
   */
  private async realignCloud(rec: PlanRecord, before: Manifest, ops: CloudOp[], out: { source: Source; session: BackupSession; logs: SyncLogEntry[]; result: SyncApplyResult }): Promise<void> {
    const { result } = out
    try {
      // Prima lo stato: aggiorna anche i mirroring che this.env passa ai piani.
      const st = await this.computeStatus()
      const c = await ctx(this.opts)
      const next = await cloudRealign(this.env, c, st, before, ops)
      const told = new Set<string>()
      const unsettled = new Set<string>()
      for (const a of next.plan.actions.sort((x, y) => OP_ORDER[x.op] - OP_ORDER[y.op])) {
        const int = next.internals.get(a.id)!
        // Una modifica fatta nell'app (pull) cambierebbe la versione appena scelta: la decide l'utente, come i conflitti.
        if (!a.auto || a.op === 'pull') {
          const k = checkGroup(a) ?? a.id
          if (!told.has(k) && !rec.internals.has(a.id)) result.skipped.push({ id: a.id, reason: tr(`Da decidere in Archivio e backup · ${a.detail}`, `To be decided in Library and backups · ${a.detail}`) })
          told.add(k)
          if (a.target && (checkGroup(a) || !this.state.items[a.itemKey]?.targets[a.target])) unsettled.add(a.itemKey)
          continue
        }
        const entry: SyncLogEntry = { at: new Date().toISOString(), source: out.source, op: a.op, itemKey: a.itemKey, path: a.path, ok: true, detail: a.detail }
        try {
          const stale = await isStale(c, a, int)
          if (stale) {
            result.skipped.push({ id: a.id, reason: `${a.detail}: ${stale}` })
            continue
          }
          out.session.cloudKey = a.itemKey
          await execute(this.env, c, a, int, out.session)
        } catch (e) {
          this.opts.diagnostics?.record('sync.action', 'error', { plan: rec.plan.id, source: out.source, op: a.op, error: e })
          entry.ok = false
          entry.detail = tr(`${a.detail} — errore: ${(e as Error).message}`, `${a.detail} — error: ${(e as Error).message}`)
          result.failed.push({ id: a.id, error: entry.detail })
        }
        if (out.session.used) entry.backupId = out.session.id
        out.logs.push(entry)
      }
      // Collegando le altre destinazioni l'archivio risulterebbe concordato, e la copia in conflitto una modifica da importare da sola.
      for (const k of unsettled) delete this.state.items[k]?.ssotHash
      for (const [i, reason] of next.plan.warnings.entries()) result.skipped.push({ id: `cloud:warning:${i}`, reason })
    } catch (e) {
      // L'archivio è già scritto: il riallineamento normale riprende da qui.
      this.opts.diagnostics?.record('sync.action', 'error', { plan: rec.plan.id, source: out.source, op: 'cloud', error: e })
      result.failed.push({ id: 'cloud:realign', error: tr(`Riallineamento non riuscito: ${(e as Error).message}`, `Realignment failed: ${(e as Error).message}`) })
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
      // Le modifiche nei repo non hanno una destinazione: una per file, altrimenti tre worktree sembrerebbero una voce riscritta di continuo.
      const k = a.target ? `${a.itemKey}:${a.target}` : a.id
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
        const rec = await buildRealign(this.env, st, paths)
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
        const conflicts = st.items.flatMap((i) => i.targets.filter((t) => t.state === 'conflict').map((t) => `${i.name}: ${tilde(t.path, paths.home)}`))
        if (conflicts.length) this.notice('warn', tr('Conflitto da risolvere', 'Conflict to resolve'), conflicts.join('\n'), conflicts.join())
        // Installatori rieseguiti che hanno scritto nell'archivio attraverso un collegamento: si segnala una volta sola.
        const { rewrites } = await installerChecks(this.state, await ctx(this.opts)).catch(() => ({ rewrites: [] as { key: string; link: string; label: string; at: number }[] }))
        if (rewrites.length) {
          const lines = rewrites.map((r) => tr(`${r.key.slice(6)}: ${r.label} ha riscritto la skill attraverso il collegamento ${tilde(r.link, paths.home)}`, `${r.key.slice(6)}: ${r.label} rewrote the skill through the link ${tilde(r.link, paths.home)}`))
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
    // Le sorgenti in mirroring: claude.ai e i plugin le aggiornano o le spostano senza passare da PolyContext.
    const manifest = await ctx(this.opts).then((c) => c.manifest, () => undefined)
    const from = new Set(Object.values(manifest?.skills ?? {}).map((e) => e.mirror?.from))
    const dirs = [...(from.has('claude') ? ['plugins/synced', 'plugins/cache', 'skills/synced'].map((d) => path.join(paths.claude.home, d)) : []),
      ...(from.has('codex') ? [path.join(paths.codex.home, 'plugins', 'cache')] : [])]
    for (const dir of dirs) if (await isDir(dir)) add(dir, true, (f) => /(^|[\\/])(SKILL\.md|[^\\/]+\.json|[^\\/.]+)$/.test(f) && !/(^|[\\/])(\.git|node_modules)([\\/]|$)/.test(f))
    add(paths.codex.home, false, (f) => f === 'AGENTS.md' || f === 'config.toml')
    add(paths.claude.home, false, (f) => f === 'CLAUDE.md')
    for (const t of TOOL_TARGET_IDS)
      if (hasTarget({ opts: this.opts, paths }, t)) add(paths.tools![TOOL_TARGETS[t]]!, false, (f) => (t === 'mcp-opencode' ? /^opencode\.jsonc?$/.test(f) : f === path.basename(targetPath(paths, t, 'x'))))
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
