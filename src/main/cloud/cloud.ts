import { randomUUID } from 'node:crypto'
import fsSync, { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  cloudKind, type CloudChange, type CloudConnectRequest, type CloudErrorCode, type CloudIncoming, type CloudInstallRequest, type CloudItem, type CloudKey, type CloudPlugin,
  type CloudRepoChoice, type CloudSettings, type CloudSkipped, type CloudState
} from '@shared/cloud'
import { tr } from '@shared/i18n'
import type { Settings, SyncApplyResult, SyncNotice, SyncPlan } from '@shared/types'
import type { Diagnostics } from '../core/diagnostics'
import { exists, isDir } from '../core/fsutil'
import type { IgnoredStatus, IgnoredStore } from '../core/ignored'
import type { ResolvedPaths } from '../paths/resolver'
import type { SyncEngine } from '../sync/engine'
import { mcpFile, readDef } from '../sync/mcp'
import { installCommands } from '../sync/planPlugins'
import { ensureArchive, loadManifest, MANIFEST_FILE } from '../sync/store'
import { CloudError, type GitConfig } from './git'
import { type CommitFile, GitStore, type TreeEntry } from './gitStore'
import * as github from './github'
import { localIgnored, localIgnoredId, repoOfKey, type RepoRef, resolveKeys, scopeParts } from './identity'
import { ABSENT, autoApplies, type CloudBase, compare, heldAt, outgoing } from './merge'
import { type CloudPcs, decode, encode, localSnapshot, type LocalSnapshot, mergeSetting, type PluginValue, portableSetting, readmeShas, titleOf } from './snapshot'

/**
 * «I tuoi PC»: collega i pezzi dell'archivio su GitHub (docs/CLOUD.md). Scarica, confronta, applica ciò che si può
 * applicare da solo e manda. Qui non si scrive mai nell'archivio né nelle app: lo fa solo il piano `cloud` del motore.
 */

const POLL_MS = 15 * 60_000
/** Attesa dopo una modifica: una skill si scrive in più file. */
const PUSH_DELAY_MS = 30_000
/** Invii rifatti se intanto ha mandato un altro PC. */
const TRIES = 3

/** userData/cloud/state.json. Si può cancellare: il confronto riparte senza versioni concordate. */
interface Saved {
  /** Il repo di cui parla questo stato. */
  repo: string | null
  /** L'archivio di cui parlano le versioni concordate (LIBRARY_ID): un archivio rifatto o un'altra cartella non vuol dire «eliminato tutto». */
  library?: string
  pcId: string
  /** La prima revisione è stata chiusa dall'utente. */
  confirmed: boolean
  base: CloudBase
  /** «Non ora»: chiave → le due versioni in quel momento (heldAt). */
  held: Record<CloudKey, string>
  /** Progetti (repo:<id>) e plugin (plugin:<id>) che l'utente non vuole qui: non scade. */
  dismissed: string[]
  /**
   * Elementi annullati → versione di GitHub annullata: al prossimo confronto la versione di qui diventa quella concordata,
   * così quella di GitHub torna a essere una novità, e resta rinviata.
   */
  undone: Record<CloudKey, string | null>
  /** Spariti tutti insieme: restano su GitHub finché l'utente non dice altro. */
  gone: CloudKey[]
  repoMap: Record<string, string>
  known: RepoRef[]
  /** Novità già notificate: chiave → versione. */
  told: Record<CloudKey, string>
  checkedAt?: string
  pushedAt?: string
}

const fresh = (): Saved => ({ repo: null, pcId: randomUUID().slice(0, 8), confirmed: false, base: {}, held: {}, dismissed: [], undone: {}, gone: [], repoMap: {}, known: [], told: {} })

interface Remote {
  head: string | null
  tree: Map<string, TreeEntry>
  items: Map<CloudKey, CloudItem>
  pcs: CloudPcs
  empty: boolean
}

export interface CloudDeps {
  userData: string
  getSettings: () => Settings
  /** Salva solo la parte cloud; il resto passa da writeSetting. */
  saveCloud: (patch: Partial<CloudSettings>) => Promise<void>
  /** Un'impostazione condivisa arrivata da un altro PC, con gli stessi effetti di una scelta nella UI. */
  writeSetting: (patch: Partial<Settings>) => Promise<void>
  sync: Pick<SyncEngine, 'planCloud' | 'applyCloud' | 'installPlugins' | 'quiet'>
  ignored: IgnoredStore
  /** Un'esclusione è arrivata o è stata tolta: la UI va aggiornata. */
  ignoredChanged: () => Promise<void>
  projects: () => string[]
  paths: () => Promise<ResolvedPaths>
  changed: (s: CloudState) => void
  notice: (n: SyncNotice) => void
  openUrl: (url: string) => Promise<void>
  diagnostics?: Diagnostics
  env?: NodeJS.ProcessEnv
  /** Nelle prove: GitHub finto e un repo su disco. */
  github?: Partial<Pick<typeof github, 'tools' | 'createRepo' | 'checkPrivate' | 'repoUrl'>> & { allowLocal?: boolean }
  pushDelayMs?: number
}

/** Un nome casuale dentro l'archivio, per riconoscerlo. Resta qui. */
const LIBRARY_ID = '.polycontext-id'
async function libraryId(root: string): Promise<string> {
  const file = path.join(root, LIBRARY_ID)
  const id = (await fs.readFile(file, 'utf8').catch(() => '')).trim()
  if (id) return id
  const made = randomUUID()
  await fs.writeFile(file, `${made}\n`)
  return made
}

const fold = (s: string) => s.normalize('NFC').toLowerCase()
const isLibrary = (key: CloudKey) => /^(skill|mcp|instructions):/.test(key)
const sameRepo = (a: string | null | undefined, b: string | null | undefined) => (a ?? '').toLowerCase() === (b ?? '').toLowerCase()
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

export class CloudService {
  private saved: Saved = fresh()
  private readonly dir: string
  private readonly store: GitStore
  private readonly gh: Pick<typeof github, 'tools' | 'createRepo' | 'checkPrivate' | 'repoUrl'>
  private remote?: Remote
  private snap?: LocalSnapshot
  private dirs = new Map<string, string>()
  private view: CloudState
  private tools?: { git: boolean; ghLogin?: string }
  private chain: Promise<unknown> = Promise.resolve()
  private timer?: NodeJS.Timeout
  private delay?: NodeJS.Timeout
  /** Solo dopo start: durante gli scatti della UI l'app non contatta GitHub, anche se i dati sono quelli veri. */
  private running = false
  private closed = false
  /** Per ogni piano aperto la versione dei suoi elementi: applicati, diventa quella concordata. */
  private planned = new Map<string, Map<CloudKey, string | undefined>>()
  /** Novità sicure che non si sono potute applicare da sole: si chiede, senza riprovare a ogni giro. */
  private stuck = new Map<CloudKey, string>()

  constructor(private readonly deps: CloudDeps) {
    this.dir = path.join(deps.userData, 'cloud')
    this.gh = { tools: github.tools, createRepo: github.createRepo, checkPrivate: github.checkPrivate, repoUrl: github.repoUrl, ...deps.github }
    const local = deps.github?.allowLocal === true
    this.store = new GitStore(path.join(this.dir, 'repo.git'), { allowLocal: local, credentials: (): Promise<GitConfig> => (local ? Promise.resolve([]) : github.ghCredentials()) })
    this.view = this.blank()
  }

  // ---------------- Avvio e tempi ----------------

  async init(): Promise<void> {
    try {
      const raw = JSON.parse(await fs.readFile(this.file, 'utf8')) as Partial<Saved>
      this.saved = { ...fresh(), ...raw }
    } catch {
      // prima volta, o file rovinato: si riparte senza versioni concordate
    }
    const repo = this.settings.repo
    // Le versioni concordate con un altro repo farebbero sembrare eliminato tutto ciò che qui manca.
    if (!sameRepo(this.saved.repo, repo)) this.saved = { ...fresh(), pcId: this.saved.pcId, repoMap: this.saved.repoMap, repo }
    this.view = this.blank()
  }

  /** Primo controllo dopo l'avvio, poi ogni 15 minuti. */
  start(delayMs = 20_000): void {
    clearTimeout(this.timer)
    if (this.closed) return
    this.running = true
    this.timer = setTimeout(() => {
      void this.check().finally(() => this.start(POLL_MS))
    }, delayMs)
    this.timer.unref?.()
  }

  dispose(): void {
    this.closed = true
    clearTimeout(this.timer)
    clearTimeout(this.delay)
  }

  /** Si risolve quando le operazioni in coda sono finite. */
  idle(): Promise<void> {
    return this.exclusive(async () => undefined)
  }

  /** Giro in background: niente finestre di accesso. */
  async check(): Promise<void> {
    if (!this.settings.repo || this.closed) return
    await this.exclusive(() => this.cycle(false)).catch(() => undefined)
  }

  /** Qualcosa è cambiato su questo PC: dopo un po' di quiete si confronta e, se c'è da mandare, si manda. */
  localChanged(): void {
    if (!this.settings.repo || this.closed || !this.running) return
    clearTimeout(this.delay)
    this.delay = setTimeout(() => {
      void this.exclusive(async () => {
        if (!this.settings.repo) return
        if (this.remote) await this.guard(() => this.evaluate())
        if (this.saved.confirmed && (!this.remote || this.toPush().length || (this.automatic && this.toApply().length))) await this.cycle(false)
      }).catch(() => undefined)
    }, this.deps.pushDelayMs ?? PUSH_DELAY_MS)
    this.delay.unref?.()
  }

  // ---------------- Stato ----------------

  private get file(): string {
    return path.join(this.dir, 'state.json')
  }

  private get settings(): CloudSettings {
    return this.deps.getSettings().cloud
  }

  private get pcName(): string {
    return this.settings.pcName || os.hostname()
  }

  /** Le novità sicure si applicano senza chiedere. */
  private get automatic(): boolean {
    const s = this.deps.getSettings()
    return s.cloud.auto && s.sync.autoRealign
  }

  private toPush = () => this.view.changes.filter((c) => c.direction === 'push' && !c.held)
  private toApply = () => this.view.changes.filter((c) => c.direction === 'pull' && c.auto && !c.held)

  private blank(): CloudState {
    const repo = this.settings.repo
    return {
      phase: !repo ? 'off' : this.saved.confirmed ? 'ready' : 'review',
      git: this.tools?.git ?? true,
      ...(this.tools?.ghLogin ? { ghLogin: this.tools.ghLogin } : {}),
      ...(repo ? { repo, url: `https://github.com/${repo}` } : {}),
      pcName: this.pcName,
      pcs: [],
      ...(this.saved.checkedAt ? { checkedAt: this.saved.checkedAt } : {}),
      ...(this.saved.pushedAt ? { pushedAt: this.saved.pushedAt } : {}),
      ...(repo && !this.remote ? { stale: true } : {}),
      changes: [], skipped: [], repos: [], matched: [], synced: [], plugins: [], missingEnv: []
    }
  }

  /** Lo stato com'è, senza contattare GitHub. */
  async state(): Promise<CloudState> {
    this.tools ??= await this.gh.tools()
    this.view = { ...this.view, git: this.tools.git, ...(this.tools.ghLogin ? { ghLogin: this.tools.ghLogin } : {}) }
    return this.view
  }

  private show(patch: Partial<CloudState>): void {
    this.view = { ...this.view, ...patch }
    if (!this.closed) this.deps.changed(this.view)
  }

  /** Sincrono: un annullamento deve essere sul disco prima che l'app si possa chiudere, altrimenti la versione vecchia risalirebbe. */
  private save(): void {
    fsSync.mkdirSync(this.dir, { recursive: true })
    const tmp = `${this.file}.tmp`
    fsSync.writeFileSync(tmp, JSON.stringify(this.saved, null, 1))
    fsSync.renameSync(tmp, this.file)
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn)
    this.chain = run.catch(() => undefined)
    return run
  }

  /** Un errore atteso diventa lo stato della vista. false: non riuscito. */
  private async guard(fn: () => Promise<unknown>): Promise<boolean> {
    try {
      await fn()
      return true
    } catch (e) {
      const code: CloudErrorCode = e instanceof CloudError ? e.code : 'local'
      this.show({ error: { code, message: message(e) } })
      return false
    } finally {
      if (this.view.busy) this.show({ busy: undefined })
    }
  }

  /** Un'azione dell'utente sullo stato salvato: confronto senza rete e poi, se serve, invio. */
  private act(fn: () => Promise<void> | void, send = true): Promise<CloudState> {
    return this.exclusive(async () => {
      if (!this.settings.repo) return this.view
      const ok = await this.guard(async () => {
        await fn()
        this.save()
        if (this.remote) await this.evaluate()
      })
      if (ok && send && this.saved.confirmed) await this.cycle(true)
      return this.view
    })
  }

  // ---------------- Collegamento ----------------

  connect(req: CloudConnectRequest): Promise<CloudState> {
    return this.exclusive(async () => {
      const before = { repo: this.settings.repo, saved: this.saved }
      const ok = await this.guard(async () => {
        const repo = github.parseRepo(req.repo)
        if (!repo) throw new CloudError('invalid', tr('Scrivi il repo come nome-utente/nome, oppure incolla il suo link.', 'Write the repo as username/name, or paste its link.'))
        this.show({ busy: 'connect', error: undefined })
        this.tools = await this.gh.tools()
        if (!this.tools.git) throw new CloudError('no-git', tr('Git non è installato su questo PC.', 'Git is not installed on this PC.'))
        if (req.create) await this.gh.createRepo(repo)
        await this.requirePrivate(repo)
        this.saved = sameRepo(before.saved.repo, repo) && before.repo ? before.saved : { ...fresh(), pcId: before.saved.pcId, repoMap: before.saved.repoMap, repo }
        await this.deps.saveCloud({ repo, ...(req.pcName !== undefined ? { pcName: req.pcName } : {}) })
        this.remote = undefined
        this.stuck.clear()
        this.view = { ...this.blank(), busy: 'connect' }
        await this.fetch(true)
        // Un PC nuovo non ha ancora un archivio. Solo adesso: dopo, un archivio che manca è un errore e non «eliminato tutto».
        const root = this.deps.getSettings().ssotPath
        if (!(await exists(path.join(root, MANIFEST_FILE)))) await ensureArchive(root)
        await this.evaluate()
        this.save()
      })
      if (!ok) {
        const { error } = this.view
        this.saved = before.saved
        await this.deps.saveCloud({ repo: before.repo })
        this.remote = undefined
        this.view = { ...this.blank(), error }
        this.deps.changed(this.view)
      }
      return this.state()
    })
  }

  createPage(name: string): Promise<void> {
    return this.deps.openUrl(github.createPageUrl(name))
  }

  /** Chiude la revisione: da qui si manda, e le novità sicure si applicano da sole. */
  confirm(excluded: CloudKey[]): Promise<CloudState> {
    return this.act(async () => {
      if (excluded.length) await this.deps.saveCloud({ excluded: [...this.settings.excluded, ...excluded] })
      this.saved.confirmed = true
      this.show({ phase: 'ready' })
    })
  }

  disconnect(): Promise<CloudState> {
    return this.exclusive(async () => {
      await this.deps.saveCloud({ repo: null })
      this.saved = { ...fresh(), pcId: this.saved.pcId, repoMap: this.saved.repoMap }
      this.remote = undefined
      this.snap = undefined
      this.planned.clear()
      this.stuck.clear()
      this.save()
      await this.store.clear().catch(() => undefined)
      this.view = this.blank()
      this.deps.changed(this.view)
      return this.state()
    })
  }

  /** «Controlla adesso». */
  sync(): Promise<CloudState> {
    return this.exclusive(async () => {
      this.stuck.clear()
      if (this.settings.repo) await this.cycle(true)
      return this.view
    })
  }

  // ---------------- Scelte dell'utente ----------------

  /** La versione di qui vale: quella di GitHub risulta già vista, quindi la nostra è una modifica da mandare. */
  keepMine(keys: CloudKey[]): Promise<CloudState> {
    return this.act(() => {
      for (const key of keys) {
        const r = this.remote?.items.get(key)?.hash
        if (r === undefined) delete this.saved.base[key]
        else this.saved.base[key] = r
        delete this.saved.held[key]
      }
    })
  }

  hold(keys: string[], hold: boolean): Promise<CloudState> {
    return this.act(() => {
      for (const key of keys) {
        if (/^(repo|plugin):/.test(key)) this.saved.dismissed = [...this.saved.dismissed.filter((x) => x !== key), ...(hold ? [key] : [])]
        else if (hold) this.saved.held[key] = heldAt(this.remote?.items.get(key)?.hash, this.snap?.items.get(key)?.hash)
        else delete this.saved.held[key]
      }
    }, false)
  }

  exclude(keys: CloudKey[], excluded: boolean): Promise<CloudState> {
    return this.act(async () => {
      const rest = this.settings.excluded.filter((k) => !keys.includes(k))
      // Eliminato qui mentre era tenuto solo qui: si riprende da GitHub, non si elimina anche lì.
      if (!excluded)
        for (const key of keys) {
          if (this.snap?.skipped.some((x) => x.key === key)) continue
          for (const k of Object.keys(this.saved.base)) if (k === key || scopeParts(k)?.item === key) delete this.saved.base[k]
        }
      await this.deps.saveCloud({ excluded: excluded ? [...rest, ...keys] : rest })
    })
  }

  allow(key: CloudKey, print: string): Promise<CloudState> {
    return this.act(() => this.deps.saveCloud({ allowed: { ...this.settings.allowed, [key]: print } }))
  }

  /** Solo elementi tenuti su questo PC o spariti da qui: per gli altri si passa prima da «Tieni solo qui». */
  removeRemote(keys: CloudKey[]): Promise<CloudState> {
    return this.exclusive(async () => {
      await this.guard(async () => {
        this.show({ error: undefined, busy: 'push' })
        for (let i = 0; ; i++) {
          await this.fetch(true)
          await this.evaluate()
          const held = new Set([...this.view.skipped.map((s) => s.key), ...(this.view.gone ?? [])].filter((k) => keys.includes(k)))
          const r = this.remote!
          const gone = [...r.items.keys()].filter((k) => held.has(k) || held.has(scopeParts(k)?.item ?? ''))
          if (!gone.length) return
          const items = new Map(r.items)
          for (const k of gone) items.delete(k)
          if (await this.send(items, new Map(), tr('tolti', 'removed'))) {
            for (const k of gone) delete this.saved.base[k]
            break
          }
          if (i + 1 >= TRIES) throw this.contended()
        }
        await this.fetch(true)
        await this.evaluate()
        this.save()
      })
      return this.view
    })
  }

  mapRepo(id: string, dir: string | null): Promise<CloudState> {
    return this.act(async () => {
      if (dir !== null && !(await isDir(dir))) throw new CloudError('invalid', tr('La cartella non c’è.', 'The folder does not exist.'))
      const { [id]: _old, ...rest } = this.saved.repoMap
      this.saved.repoMap = dir === null ? rest : { ...rest, [id]: path.resolve(dir) }
      this.saved.dismissed = this.saved.dismissed.filter((x) => x !== `repo:${id}`)
      // Quelle eccezioni qui non ci sono ancora: con la versione concordata sembrerebbero eliminate.
      for (const key of Object.keys(this.saved.base)) if (repoOfKey(key) === id) delete this.saved.base[key]
    })
  }

  /** Installa i plugin che qui mancano. Parte solo dal clic dell'utente, che vede origine e comandi: mai da un giro in background. */
  async install(shown: CloudInstallRequest): Promise<{ result: SyncApplyResult; state: CloudState }> {
    const list = await this.exclusive(async () =>
      shown.flatMap(({ id, commands }) => {
        const p = this.view.plugins.find((x) => x.id === id)
        if (!p || p.apps.flatMap((a) => a.commands).join('\n') !== commands.join('\n'))
          throw new Error(tr('L’elenco dei plugin è cambiato: controllalo e riprova.', 'The list of plugins changed: check it and try again.'))
        return p.apps.flatMap(({ app, source, ref }) => (source ? [{ id, app, source, ...(ref ? { ref } : {}) }] : []))
      })
    )
    // Fuori dalla coda: i comandi possono durare minuti.
    const result = await this.deps.sync.installPlugins(list)
    return { result, state: await this.act(() => undefined, false) }
  }

  // ---------------- Piano ----------------

  plan(keys: CloudKey[]): Promise<SyncPlan> {
    return this.exclusive(async () => {
      if (!this.settings.repo) throw new Error(tr('Nessun repo collegato.', 'No repo connected.'))
      if (!this.remote) await this.fetch(true).finally(() => this.show({ busy: undefined }))
      await this.evaluate()
      return this.makePlan(keys)
    })
  }

  private async makePlan(keys: CloudKey[]): Promise<SyncPlan> {
    const r = this.remote!
    const wanted = this.view.changes.filter((c) => c.direction !== 'push' || c.held).filter((c) => keys.includes(c.key))
    if (!wanted.length) throw new Error(tr('Queste novità non ci sono più: l’elenco è stato aggiornato.', 'These updates are gone: the list has been refreshed.'))
    const blobs = await this.store.blobs(wanted.flatMap((c) => r.items.get(c.key)?.files.map((f) => f.sha) ?? []))
    const items = wanted.map((c): CloudIncoming => {
      const item = r.items.get(c.key)
      const id = c.kind === 'scope' ? scopeParts(c.key)!.id : undefined
      return {
        key: c.key,
        title: c.title,
        ...(item ? {} : { removed: true }),
        meta: item?.meta ?? {},
        files: (item?.files ?? []).map((f) => ({ path: f.path, content: blobs.get(f.sha)!, ...(f.exec ? { exec: true } : {}) })),
        ...(id !== undefined && this.dirs.has(id) ? { repo: this.dirs.get(id) } : {})
      }
    })
    const plan = await this.deps.sync.planCloud(items)
    this.planned.set(plan.id, new Map(wanted.map((c) => [c.key, r.items.get(c.key)?.hash])))
    return plan
  }

  /** Dal motore: questi elementi hanno ora la versione dell'anteprima. Chiamato dentro la sua coda, quindi non aspetta nulla. */
  applied(keys: CloudKey[], planId: string): void {
    const plan = this.planned.get(planId)
    for (const key of keys) {
      if (!plan?.has(key)) continue
      const hash = plan.get(key)
      if (hash === undefined) delete this.saved.base[key]
      else this.saved.base[key] = hash
      delete this.saved.held[key]
      delete this.saved.undone[key]
      plan.delete(key)
    }
    this.refresh()
  }

  /** Dal motore: annullati. La versione di GitHub resta in sospeso e quella di qui non torna su da sola. */
  undone(keys: CloudKey[]): void {
    if (!this.settings.repo) return
    for (const key of keys) this.saved.undone[key] = (this.remote ? this.remote.items.get(key)?.hash : this.saved.base[key]) ?? null
    this.refresh()
  }

  /** Salva e aggiorna la vista appena la coda è libera. */
  private refresh(): void {
    try {
      this.save()
    } catch {
      // disco pieno: lo stato resta in memoria e si salva al prossimo giro
    }
    void this.exclusive(async () => {
      if (this.remote && this.settings.repo) await this.guard(() => this.evaluate())
      this.save()
    }).catch(() => undefined)
    this.localChanged()
  }

  /** Per il motore: esclusioni e impostazioni, in forma portabile. */
  readonly local = {
    read: async (key: CloudKey): Promise<unknown> => {
      if (cloudKind(key) === 'setting') {
        const name = key.slice(8) as Parameters<typeof portableSetting>[0]
        return portableSetting(name, this.deps.getSettings()[name])
      }
      const id = localIgnoredId(key, this.dirOf(key))
      const found = (await this.deps.ignored.raw()).find((v) => (typeof v === 'string' ? v : (v as IgnoredStatus | null)?.id) === id)
      if (found === undefined || typeof found === 'string') return found === undefined ? undefined : true
      const { reason, at, hashes } = found as IgnoredStatus
      return { reason, at, hashes: [...(hashes ?? [])].sort() }
    },
    write: async (key: CloudKey, value: unknown): Promise<void> => {
      if (cloudKind(key) === 'setting') {
        if (value === undefined) return
        const name = key.slice(8) as Parameters<typeof mergeSetting>[0]
        await this.deps.writeSetting({ [name]: mergeSetting(name, value, this.deps.getSettings()) })
        return
      }
      const dir = this.dirOf(key)
      if (repoOfKey(key) !== undefined && dir === undefined) throw new Error(tr('Il progetto non ha una cartella su questo PC.', 'The project has no folder on this PC.'))
      if (value === undefined) await this.deps.ignored.remove(localIgnoredId(key, dir))
      else await this.deps.ignored.put(localIgnored(key, value, dir))
      await this.deps.ignoredChanged()
    }
  }

  private dirOf(key: CloudKey): string | undefined {
    const id = repoOfKey(key)
    return id === undefined ? undefined : (this.dirs.get(id) ?? this.saved.known.find((k) => k.id === id)?.dir)
  }

  // ---------------- Giro: scarica, confronta, applica, manda ----------------

  private async cycle(interactive: boolean): Promise<void> {
    const started = Date.now()
    const ok = await this.guard(async () => {
      for (let i = 0; ; i++) {
        this.show({ busy: 'fetch', ...(interactive ? { error: undefined } : {}) })
        await this.fetch(interactive)
        await this.evaluate()
        if (!this.saved.confirmed) break
        if (await this.applySafe()) await this.evaluate()
        if (await this.pushAll()) break
        if (i + 1 >= TRIES) throw this.contended()
      }
      this.show({ error: undefined })
      if (this.saved.confirmed) this.tell()
      this.save()
    })
    this.deps.diagnostics?.record('cloud', ok ? 'ok' : 'error', { automatic: !interactive, durationMs: Date.now() - started })
  }

  private contended = () => new CloudError('busy', tr('Un altro PC sta inviando proprio ora: riprovo fra poco.', 'Another computer is uploading right now: trying again shortly.'))

  private async fetch(interactive: boolean): Promise<void> {
    const repo = this.settings.repo!
    const read = async () => {
      await this.store.open(this.gh.repoUrl(repo))
      const head = await this.store.fetch({ interactive })
      if (head && head === this.remote?.head) return
      const tree = head ? await this.store.tree(head) : new Map<string, TreeEntry>()
      this.remote = { head, tree, ...(await decode(tree, (shas) => this.store.blobs(shas))) }
    }
    try {
      await read()
    } catch (e) {
      // Una copia locale rovinata è già stata cancellata: basta riscaricarla.
      if (!(e instanceof CloudError) || e.code !== 'git') throw e
      this.remote = undefined
      await read()
    }
    this.saved.checkedAt = new Date().toISOString()
  }

  /** Confronta questo PC con l'ultima versione scaricata e aggiorna la vista. Nessuna rete. */
  private async evaluate(): Promise<void> {
    const r = this.remote!
    const settings = this.deps.getSettings()
    const paths = await this.deps.paths()
    const s = this.saved
    // Un repo svuotato o ricreato non vuol dire «elimina tutto»: si riparte senza versioni concordate.
    if (r.empty) s.base = {}
    // Nella coda del motore: a metà di un piano o di un annullamento una versione vecchia sembrerebbe una modifica da mandare.
    const { snap, resolved, changes } = await this.deps.sync.quiet(async () => {
      const snap = await localSnapshot({ root: settings.ssotPath, home: paths.home, settings, ignored: await this.deps.ignored.raw(), projects: this.deps.projects(), repoMap: s.repoMap, previous: s.known, paths })
      // Un archivio rifatto da zero nella stessa cartella: si riprende da GitHub, non si elimina lì.
      const library = await libraryId(settings.ssotPath)
      if (s.library && s.library !== library) s.base = {}
      s.library = library
      for (const [key, remote] of Object.entries(s.undone)) {
        const mine = snap.items.get(key)?.hash
        if (mine === undefined) delete s.base[key]
        else s.base[key] = mine
        s.held[key] = heldAt(remote ?? undefined, mine)
      }
      s.undone = {}
      // Una copia vecchia dell'archivio rimessa al suo posto: l'identità è la stessa, ma ciò che manca non l'ha eliminato l'utente.
      const agreedOn = Object.keys(s.base).filter(isLibrary)
      const lost = agreedOn.filter((k) => r.items.has(k) && !snap.items.has(k) && !snap.skips(k))
      if (lost.length > 2 && lost.length * 2 >= agreedOn.length) {
        // Anche il resto è vecchio: eccezioni che mancano e testi superati non devono risalire.
        s.base = {}
        s.gone = [...new Set([...s.gone, ...lost])]
      }
      s.gone = s.gone.filter((k) => r.items.has(k) && !snap.items.has(k) && !snap.skips(k))
      const resolved = await resolveKeys(new Set([...r.items.keys(), ...Object.keys(s.base)]), { map: s.repoMap, known: snap.repos, home: paths.home })
      const all = new Set([...Object.keys(s.base), ...snap.items.keys(), ...r.items.keys()])
      const { changes, agreed } = compare({ base: s.base, local: snap.items, remote: r.items, held: s.held, skip: new Set([...all].filter((k) => snap.skips(k, Object.hasOwn(s.base, k)))), unresolved: resolved.unresolved })
      s.base = agreed
      s.known = snap.repos
      return { snap, resolved, changes }
    })
    this.snap = snap
    this.dirs = resolved.dirs
    const open = new Set(changes.map((c) => c.key))
    for (const key of Object.keys(s.held)) if (!open.has(key) && !snap.skips(key) && !resolved.unresolved.has(key)) delete s.held[key]

    // I plugin si elencano a parte: acceso o spento è una scelta di ogni PC, e installarli tocca all'utente.
    const folded = new Map([...r.items.keys()].filter(isLibrary).map((k) => [fold(k), k]))
    const clashes = changes.filter((c) => c.direction === 'push' && isLibrary(c.key) && (folded.get(fold(c.key)) ?? c.key) !== c.key)
    const mine = changes.filter((c) => (c.kind !== 'plugin' || c.direction === 'push') && !clashes.includes(c))
    await this.markSafe(mine, snap, r)
    const scopes = new Set([...r.items.keys(), ...snap.items.keys()].flatMap((k) => scopeParts(k)?.id ?? []))
    this.show({
      ...this.blank(),
      ...(this.view.busy ? { busy: this.view.busy } : {}),
      ...(this.view.error ? { error: this.view.error } : {}),
      empty: r.empty,
      pcs: Object.entries(r.pcs).map(([id, p]) => ({ id, ...p, ...(id === s.pcId ? { current: true } : {}) })).sort((a, b) => b.lastPushAt.localeCompare(a.lastPushAt)),
      changes: mine,
      stale: undefined,
      gone: s.gone.length ? s.gone : undefined,
      skipped: [
        ...snap.skipped.map((x) => (r.items.has(x.key) ? { ...x, onGithub: true } : x)),
        // Un nome che si confonde con un altro già su GitHub fermerebbe l'invio di tutto.
        ...clashes.map((c): CloudSkipped => ({ key: c.key, title: c.title, reason: 'unreadable', details: [tr(`Su GitHub c'è già «${titleOf(folded.get(fold(c.key))!)}»: su Windows e macOS si confondono. Cambia uno dei due nomi`, `GitHub already has “${titleOf(folded.get(fold(c.key))!)}”: on Windows and macOS they clash. Change one of the two names`)] })),
        // Tenuto solo qui e poi eliminato qui: si può ancora riprendere, o togliere.
        ...settings.cloud.excluded.filter((k) => r.items.has(k) && !snap.skipped.some((x) => x.key === k)).map((k): CloudSkipped => ({ key: k, title: titleOf(k), reason: 'excluded', details: [], onGithub: true }))
      ],
      repos: resolved.choices.flatMap((c): CloudRepoChoice[] => {
        const keys = c.keys.filter((k) => r.items.has(k))
        return keys.length ? [{ ...c, keys, ...(s.dismissed.includes(`repo:${c.id}`) ? { held: true } : {}) }] : []
      }),
      matched: [...resolved.dirs].filter(([id]) => scopes.has(id) && id !== '~').map(([id, dir]) => ({ id, dir, ...(Object.hasOwn(s.repoMap, id) ? { chosen: true } : {}) })).sort((a, b) => (a.id < b.id ? -1 : 1)),
      synced: [...r.items.values()].filter((i) => cloudKind(i.key) !== 'plugin' && snap.items.get(i.key)?.hash === i.hash).map((i) => ({ key: i.key, title: titleOf(i.key) })),
      plugins: await this.missingPlugins(r, snap, paths),
      missingEnv: await this.missingEnv(settings.ssotPath)
    })
  }

  /** Segna le novità che si possono applicare senza chiedere. */
  private async markSafe(changes: CloudChange[], snap: LocalSnapshot, r: Remote): Promise<void> {
    const pulls = changes.filter((c) => c.direction === 'pull')
    const texts = new Map<string, string>()
    // I contenuti servono solo per le skill che cambiano in file di testo.
    const skills = pulls.filter((c) => c.kind === 'skill' && c.change === 'changed' && c.files?.every((f) => /\.md$/i.test(f)))
    const shas = skills.flatMap((c) => r.items.get(c.key)!.files.filter((f) => /\.md$/i.test(f.path)).map((f) => f.sha))
    for (const [sha, b] of await this.store.blobs(shas)) texts.set(sha, b.toString('utf8'))
    for (const c of skills) {
      const files = new Map(snap.items.get(c.key)!.files.map((f) => [f.path, f.sha]))
      for (const f of await snap.read(c.key).catch(() => [])) if (/\.md$/i.test(f.path)) texts.set(files.get(f.path)!, f.content.toString('utf8'))
    }
    const has = (key: CloudKey) => snap.items.has(key)
    for (const c of pulls) if (this.stuck.get(c.key) !== (c.remoteHash ?? ABSENT) && autoApplies(c.key, snap.items.get(c.key), r.items.get(c.key), { text: (sha) => texts.get(sha), has })) c.auto = true
  }

  /** Applica le novità sicure. true se ha applicato qualcosa. */
  private async applySafe(): Promise<boolean> {
    const safe = this.toApply()
    if (!this.automatic || !safe.length) return false
    const keys = safe.map((c) => c.key)
    let done: CloudChange[] = []
    try {
      const plan = await this.makePlan(keys)
      // L'anteprima fotografa i file adesso, ma la scelta è di prima: una modifica arrivata in mezzo la decide l'utente, al prossimo giro.
      for (const c of safe) if (this.snap!.items.has(c.key)) await this.snap!.read(c.key)
      const res = plan.actions.length ? await this.deps.sync.applyCloud(plan.id) : undefined
      // `applied` toglie ciò che è stato scritto.
      const left = this.planned.get(plan.id)!
      this.planned.delete(plan.id)
      done = safe.filter((c) => !left.has(c.key))
      // Un plugin che nel progetto è già come su GitHub, per un file del repo: non c'è nulla da scrivere né da chiedere.
      if (!res?.failed.length && !res?.skipped.length)
        for (const c of safe) if (left.has(c.key) && scopeParts(c.key)?.item.startsWith('plugin:')) this.saved.held[c.key] = heldAt(c.remoteHash, this.snap!.items.get(c.key)?.hash)
    } catch (e) {
      if (e instanceof CloudError && e.code === 'busy') return false
      this.deps.diagnostics?.record('cloud', 'error', { automatic: true, error: e })
    }
    for (const c of safe) if (!done.includes(c)) this.stuck.set(c.key, c.remoteHash ?? ABSENT)
    if (done.length)
      this.deps.notice({
        level: 'info',
        title: tr(`${done.length} novità dagli altri PC`, `${done.length} update${done.length === 1 ? '' : 's'} from your other computers`),
        detail: `${list(done)}\n${tr('Si annullano da Elementi → Archivio e backup.', 'You can undo them in Items → Library and backups.')}`
      })
    return true
  }

  /** Manda ciò che è cambiato qui. false: nel frattempo ha mandato un altro PC. */
  private async pushAll(): Promise<boolean> {
    const pushes = this.toPush()
    if (!pushes.length) return true
    const snap = this.snap!
    const items = new Map(this.remote!.items)
    const contents = new Map<string, Buffer>()
    const hashes = new Map<CloudKey, string | undefined>()
    for (const c of pushes) {
      const local = snap.items.get(c.key)
      hashes.set(c.key, local?.hash)
      if (!local) {
        items.delete(c.key)
        continue
      }
      items.set(c.key, outgoing(local, this.remote!.items.get(c.key)))
      const shas = new Map(local.files.map((f) => [f.path, f.sha]))
      const read = await snap.read(c.key)
      for (const f of read) contents.set(shas.get(f.path)!, f.content)
    }
    this.show({ busy: 'push' })
    if (!(await this.send(items, contents, pushes.length === 1 ? pushes[0].title : tr(`${pushes.length} elementi`, `${pushes.length} items`)))) return false
    for (const [key, hash] of hashes) {
      if (hash === undefined) delete this.saved.base[key]
      else this.saved.base[key] = hash
    }
    this.saved.pushedAt = new Date().toISOString()
    this.save()
    // Rilegge quello che è su GitHub: la vista mostra il risultato vero.
    await this.fetch(false)
    await this.evaluate()
    return true
  }

  /** Un commit con esattamente questi elementi. Prima si ricontrolla che il repo non sia pubblico. */
  private async send(items: Map<CloudKey, CloudItem>, contents: Map<string, Buffer>, what: string): Promise<boolean> {
    const r = this.remote!
    await this.requirePrivate(this.settings.repo!)
    const wanted = readmeShas(items.values())
    const known = await this.store.blobs(wanted.filter((sha) => !contents.has(sha)))
    const text = (sha: string) => (contents.get(sha) ?? known.get(sha))?.toString('utf8')
    const pcs: CloudPcs = { ...r.pcs, [this.saved.pcId]: { name: this.pcName.slice(0, 60), platform: process.platform, lastPushAt: new Date().toISOString() } }
    const files = new Map<string, CommitFile>()
    for (const [p, f] of encode(items.values(), pcs, text).files) {
      const content = 'sha' in f ? contents.get(f.sha) : undefined
      files.set(p, content ? { content, exec: (f as { exec?: boolean }).exec } : f)
    }
    const commit = await this.store.commit(files, r.head, `PolyContext · ${this.pcName.replace(/\s+/g, ' ').slice(0, 60)}: ${what.slice(0, 120)}\n`)
    // Anche in background: un invio grande su una linea lenta può durare minuti, e chi non ha l'accesso se n'è già accorto scaricando.
    return (await this.store.push(commit, { interactive: false })) === 'ok'
  }

  private async requirePrivate(repo: string): Promise<void> {
    const v = await this.gh.checkPrivate(repo)
    if (v === 'public') throw new CloudError('public', tr(`${repo} è pubblico: PolyContext usa solo repo privati.`, `${repo} is public: PolyContext only uses private repos.`))
    if (v === 'unknown') throw new CloudError('unverified', tr(`Non riesco a verificare che ${repo} sia privato, quindi non mando nulla.`, `I can't verify that ${repo} is private, so nothing is uploaded.`))
  }

  /** Avvisa una volta sola delle novità che aspettano l'utente. */
  private tell(): void {
    const runs = this.automatic
    const waiting = this.view.changes.filter((c) => c.direction !== 'push' && !c.held && !(c.auto && runs) && !this.saved.gone.includes(c.key))
    const news = waiting.filter((c) => this.saved.told[c.key] !== (c.remoteHash ?? ABSENT))
    this.saved.told = Object.fromEntries(waiting.map((c) => [c.key, c.remoteHash ?? ABSENT]))
    if (!news.length) return
    const conflicts = news.filter((c) => c.direction === 'conflict').length
    this.deps.notice({
      level: conflicts ? 'warn' : 'info',
      title: tr(`${news.length} novità da rivedere dagli altri PC`, `${news.length} update${news.length === 1 ? '' : 's'} to review from your other computers`),
      detail: `${list(news)}\n${tr('Apri «I tuoi PC».', 'Open “Your computers”.')}`
    })
  }

  // ---------------- Da completare su questo PC ----------------

  private async missingPlugins(r: Remote, snap: LocalSnapshot, paths: ResolvedPaths): Promise<CloudPlugin[]> {
    const there = { claude: await isDir(paths.claude.home), codex: await isDir(paths.codex.home) }
    const out: CloudPlugin[] = []
    for (const item of r.items.values()) {
      if (cloudKind(item.key) !== 'plugin' || (snap.skips(item.key) && !snap.noPlugins) || this.settings.excluded.includes(item.key)) continue
      const here = (snap.items.get(item.key)?.meta.value ?? {}) as PluginValue
      const id = item.key.slice(7)
      const apps = (['claude', 'codex'] as const).flatMap((app) => {
        const p = (item.meta.value as PluginValue)[app]
        if (!p || here[app] || !there[app]) return []
        // Id e sorgente sono già validati da decode: nessuno dei due può contenere spazi o caratteri della shell.
        const cmd = p.source ? installCommands(app, id, { source: p.source, ...(p.ref ? { ref: p.ref } : {}) }) : undefined
        return [{ app, enabled: p.enabled, ...(p.source ? { source: p.source, ...(p.ref ? { ref: p.ref } : {}) } : {}), commands: cmd ? [cmd.market!, cmd.install].map((a) => [app, ...a.filter((x) => x !== '--json')].join(' ')) : [] }]
      })
      if (apps.length) out.push({ id, apps, ...(this.saved.dismissed.includes(item.key) ? { held: true } : {}) })
    }
    return out
  }

  /** I nomi delle variabili citate dai server dell'archivio che questo PC non ha. */
  private async missingEnv(root: string): Promise<CloudState['missingEnv']> {
    const env = this.deps.env ?? process.env
    const out = new Map<string, string[]>()
    for (const name of Object.keys((await loadManifest(root))?.mcp ?? {})) {
      const def = await readDef(mcpFile(root, name)).catch(() => undefined)
      if (!def) continue
      const names = new Set([...(def.envVars ?? []), ...(def.bearerTokenEnvVar ? [def.bearerTokenEnvVar] : [])])
      // ${X} senza un valore di riserva.
      for (const m of JSON.stringify(def).matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) names.add(m[1])
      for (const n of names) if (!env[n]) out.set(n, [...(out.get(n) ?? []), name])
    }
    return [...out].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, servers]) => ({ name, servers }))
  }
}

const list = (cs: CloudChange[]): string => cs.slice(0, 5).map((c) => c.title).join(', ') + (cs.length > 5 ? '…' : '')
