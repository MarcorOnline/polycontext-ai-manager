import { appBudget, instMap, locMap, type AppBudget, type ProfileMap } from './budget'
import { fmtList, tr } from './i18n'
import { APP_LABELS, installerName, isToolApp, presentApps, TARGET_APP_NAMES, type AppId, type Instance, type Inventory, type ManagedItemStatus, type ManagedPluginStatus, type SyncStatus } from './types'

type Entry = AppBudget['items'][number]
export interface Package {
  key: string
  name: string
  kind: 'skill' | 'mcp' | 'instructions' | 'plugin'
  entries: (Entry & { app: AppId })[]
  managed?: ManagedItemStatus
  /** Plugin installato da ogni agente: entries sono le skill e i server che porta in ognuno, o il plugin stesso se ha solo hook. */
  plugin?: ManagedPluginStatus
  native?: boolean
  shadow?: boolean
  differs?: boolean
  reason?: string
  /** Colonne: la skill resta dov'è e in archivio va un riferimento. Archivio: collegata da Poly Bridge solo in questo progetto. */
  route?: ShareRoute
}

/**
 * Come una capacità arriva agli altri agenti, scelta solo qui (shareRoute), nell'ordine:
 * project: skill di team, con un collegamento nel solo progetto; install: il suo plugin esiste anche per l'altro agente, che lo
 * installa dal marketplace; mirror: in archivio va un riferimento all'originale; move: file locali, che passano all'archivio.
 */
export type ShareRoute = 'project' | 'install' | 'mirror' | 'move'

export const isBlueprints = (origin?: string) => /^(?:[\w.-]+-)?blueprints(?: |,|$)/i.test(origin ?? '')

/** Chi distribuisce una skill che non si può spostare: claude.ai o plugin:<id>. Gli esempi di Anthropic restano nativi. */
export const shareSource = (i: Instance): string | undefined =>
  i.kind === 'skill' && !isBlueprints(i.origin) && (i.source?.startsWith('plugin:') || (i.source === 'claude.ai' && i.synced)) ? i.source : undefined

/** Un plugin su ogni agente, oppure dove manca o è spento. */
export function pluginText({ state, agents }: ManagedPluginStatus): string {
  const names = (f: (a: ManagedPluginStatus['agents'][number]) => boolean) => fmtList(agents.filter(f).map((a) => TARGET_APP_NAMES[a.app]))
  if (state === 'missing') return tr(`Su ogni agente, ma manca in ${names((a) => !a.installed)}`, `On every agent, but missing in ${names((a) => !a.installed)}`)
  if (state === 'off') return tr(`Su ogni agente, ma spento in ${names((a) => !a.enabled)}`, `On every agent, but off in ${names((a) => !a.enabled)}`)
  return tr('Installato su ogni agente', 'Installed on every agent')
}

/** La tecnica di un elemento dell'archivio, in parole semplici. */
export const techniqueText = (p: Package): string =>
  p.plugin ? pluginText(p.plugin)
    : p.managed?.mirror ? tr(`In mirroring da ${TARGET_APP_NAMES[p.managed.mirror.from]}`, `Mirrored from ${TARGET_APP_NAMES[p.managed.mirror.from]}`)
      : p.managed ? tr('Custodito da Poly', 'Kept by Poly') : tr('Collegata solo in questo progetto', 'Linked in this project only')

/** I plugin che arrivano con le app: non si condividono e non si propongono. */
export const bundledPlugin = (id: string): boolean => /@(openai-bundled|openai-primary-runtime)$/.test(id)

/** L'id del plugin di cui fa parte, o che è. */
export const pluginOf = (i: Pick<Instance, 'kind' | 'name' | 'source'>): string | undefined =>
  i.kind === 'plugin' ? i.name : i.source?.startsWith('plugin:') ? i.source.slice(7) : undefined

export const shareRoute = (i: Instance): ShareRoute =>
  isBlueprints(i.origin) ? 'project' : pluginOf(i) && i.support && i.support.status !== 'absent' ? 'install' : shareSource(i) ? 'mirror' : 'move'

/** Un nome di skill che tutti gli agenti accettano, e che va bene anche come cartella su Windows. */
export const validSkillName = (name: string) => /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(name) && !/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(name)

/** Chi ha installato un pacchetto: il plugin, claude.ai o l'organizzazione. Senza, sono file locali. */
export function installedFrom(i?: Instance): string | undefined {
  const plugin = i?.source?.startsWith('plugin:') ? i.source.slice(7).split('@')[0] : undefined
  const cloud = i?.synced ? (i.organization ? tr('Organizzazione', 'Organization') : 'claude.ai') : undefined
  return [plugin, cloud].filter(Boolean).join(' · ') || undefined
}

export function adoptionBlock({ inst, loc }: Entry, app: AppId, repo?: string) {
  if (inst.source === 'poly-reference') return tr('Riferimento di Poly alla skill originale.', 'Poly reference to the original skill.')
  const route = shareRoute(inst)
  if (route !== 'move' && app !== 'claude' && app !== 'codex') return tr('Sorgente in sola lettura.', 'Read-only source.')
  const plugin = pluginOf(inst)
  if (plugin && bundledPlugin(plugin)) return tr('Fa parte dell’app: non si condivide.', 'It is part of the app: it is not shared.')
  if (route === 'install') return undefined
  if (route === 'project') return repo ? undefined : tr('Per condividerla seleziona il progetto che la contiene.', 'To share it, select the project that contains it.')
  if (inst.native && !inst.synced) return tr('Elemento nativo', 'Native item')
  if (route === 'mirror') return loc.readonly || inst.linked ? tr('Sorgente in sola lettura.', 'Read-only source.')
    : validSkillName(inst.name) ? undefined : tr('Il nome della skill ha caratteri che gli altri agenti non accettano.', 'The skill name has characters that other agents do not accept.')
  if (inst.kind === 'skill' && inst.origin) return tr(`Gestita da ${installerName(inst.origin)} nel progetto: la aggiorna lui.`, `Managed by ${installerName(inst.origin)} in the project, which updates it.`)
  if (inst.kind === 'instructions') return loc.level === 'user' && !loc.readonly && (app === 'claude' || app === 'codex')
    ? tr('Puoi confrontare e centralizzare le istruzioni globali in Elementi → Archivio e backup.', 'Compare and centralize global instructions in Items → Library and backups.')
    : tr('File di istruzioni in sola lettura.', 'Read-only instruction file.')
  if (inst.source?.startsWith('plugin:')) return tr('Questo pacchetto è gestito dal suo plugin.', 'This package is managed by its plugin.')
  if ((app !== 'claude' && app !== 'codex') || inst.source === 'system' || inst.source === 'claude.ai' || loc.readonly || loc.level === 'machine')
    return tr('Sorgente in sola lettura.', 'Read-only source.')
  if (repo && loc.level !== 'project')
    return tr('Pacchetto generale. Seleziona «Nuovo progetto» per centralizzarlo.', 'User package. Choose “New project” to centralize it.')
  if (repo && inst.kind === 'mcp')
    return tr('Per i server locali controlla le copie in Elementi → Archivio e backup.', 'Review local server copies in Items → Library and backups.')
}

export function syncedWarnings(inv: Inventory, query: string) {
  if (!query) return []
  return [...new Set(inv.issues.map(i => i.message).filter(m => m.includes('@synced') && m.toLowerCase().includes(query)))]
}

/**
 * Progetti che scelgono il contrario del default: spenti se è acceso, accesi se è spento.
 * Le eccezioni stanno nell'archivio (skill e MCP gestiti) e nei file dei progetti; un repo con i suoi worktree conta una volta.
 */
export function projectExceptions(inv: Inventory, status: SyncStatus | undefined, item: { key: string; kind: string; name: string; managed: boolean }, enabled: boolean): string[] {
  const pathKey = (s: string) => inv.platform === 'win32' ? s.replaceAll('/', '\\').toLowerCase() : s
  const want = enabled ? 'off' : 'on'
  const repos = status?.repos ?? []
  const found = new Map<string, string>()
  const add = (dir: string) => {
    const repo = repos.find(r => [r.repo, ...r.worktrees].some(d => pathKey(d) === pathKey(dir)))?.repo ?? dir
    found.set(pathKey(repo), repo.split(/[\\/]/).pop() || repo)
  }
  if (item.managed) for (const r of repos) if (r.items.some(i => i.key.toLowerCase() === item.key.toLowerCase() && i.override === want)) add(r.repo)
  // Un elemento gestito e spento non ha collegamenti globali: un "on" scritto a mano in un progetto non basta ad accenderlo.
  if (!item.managed || enabled)
    for (const p of inv.projects)
      if (p.overrides?.some(o => o.kind === item.kind && o.name.toLowerCase() === item.name.toLowerCase() && o.value === want && o.apps.some(a => !isToolApp(a)))) add(p.path)
  return [...found.values()].sort((a, b) => a.localeCompare(b))
}

export function inventorySets(inv: Inventory, profiles: ProfileMap, status: SyncStatus, repo?: string) {
  const pathKey = (s: string) => inv.platform === 'win32' ? s.replaceAll('/', '\\').toLowerCase() : s
  const library: Package[] = []
  const sources = new Map<string, Package>()
  // Skill in archivio ma tenute da un altro agente: percorso dell'originale → pacchetto.
  const mirrored = new Map<string, Package>()
  const instructions = new Map<string, Package>()
  const targets = new Map<string, Package>()
  const projectServers = new Map<string, Package>()
  const scope = repo && status.repos.find(r => [r.repo, ...r.worktrees].some(dir => pathKey(dir) === pathKey(repo)))
  const names = new Set<string>()
  const nativeKeys = new Set<string>()
  const personalKeys = new Set<string>()
  const hashes = new Map<string, Set<string>>()
  const nameKey = (kind: string, name: string) => kind + ':' + name.toLowerCase()
  const plugins = new Map<string, Package>()
  for (const plugin of status.plugins ?? []) {
    const p: Package = { key: plugin.key, kind: 'plugin', name: plugin.name, plugin, entries: [] }
    library.push(p)
    plugins.set(plugin.id, p)
  }
  for (const managed of status.items) {
    const { key, kind, name } = managed
    const p: Package = { key, kind, name, managed, entries: [] }
    library.push(p)
    names.add(nameKey(kind, name))
    if (managed.mirror?.path) mirrored.set(pathKey(managed.mirror.path), p)
    if (managed.ssotMissing) continue
    if (kind === 'skill') sources.set(pathKey(managed.ssotPath), p)
    if (kind === 'instructions') instructions.set(pathKey(managed.ssotPath), p)
    // When disabled by default, Claude has no user target. Only count the
    // project definition in its state file when Sync verified this override.
    if (kind === 'mcp' && scope && managed.default === 'off' &&
      scope.items.some(i => i.key === key && i.active && i.apps.some(a => a.app === 'claude' && a.state === 'ok')))
      projectServers.set(name, p)
    for (const t of managed.targets) {
      if (t.state !== 'ok') continue
      if (kind === 'skill') sources.set(pathKey(t.path), p)
      else if (kind === 'instructions') instructions.set(pathKey(t.path), p)
      else targets.set(name + '|' + pathKey(t.path), p)
    }
  }
  // I collegamenti di Poly Bridge valgono in un progetto: lì contano come archivio.
  if (repo) {
    const locs = locMap(inv)
    const insts = instMap(inv)
    const linked = new Map<string, Package>()
    for (const i of inv.instances) {
      const project = locs.get(i.locationId)?.project
      const source = i.referenceTo && insts.get(i.referenceTo)
      if (i.source !== 'poly-reference' || i.mirror || !source || !project || pathKey(project) !== pathKey(repo)) continue
      const p = linked.get(source.id) ?? { key: 'reference:' + source.id, kind: 'skill', name: i.name, route: 'project', entries: [] }
      if (!linked.has(source.id)) library.push(p)
      linked.set(source.id, p)
      mirrored.set(pathKey(source.path), p)
      mirrored.set(pathKey(i.path), p)
    }
  }
  const budgets = new Map(presentApps(inv).map(app => [app, appBudget(inv, profiles, app, repo)]))
  const skillsOf = (app: AppId) => new Set((budgets.get(app)?.items ?? []).filter(e => e.inst.kind === 'skill' && e.inst.source !== 'poly-reference').map(e => e.inst.name.toLowerCase()))
  const taken = { claude: skillsOf('codex'), codex: skillsOf('claude') }
  const byName = (a: Package, b: Package) =>
    Number(b.kind === 'instructions') - Number(a.kind === 'instructions') || a.name.localeCompare(b.name)
  const columns = [...budgets].map(([app, budget]) => {
    const packages: Package[] = []
    const active = new Set<string>()
    // Nei profili di Orca i server li copia Orca: accesi con il nome di un pacchetto di Poly, ma non collegati da Poly.
    const viaOrca = new Set<string>()
    for (const entry of budget.items) {
      const { inst, loc } = entry
      const { kind, name } = inst
      const plugin = plugins.get(pluginOf(inst) ?? '')
      if (plugin) {
        plugin.entries.push({ ...entry, app })
        active.add(plugin.key)
        continue
      }
      // Local and user files often share a name by design. Only a verified target
      // or a link to the source belongs in Poly. Keep project wrappers visible.
      if (kind === 'instructions') {
        const owner = instructions.get(pathKey(inst.path)) ?? instructions.get(pathKey(inst.realPath))
        if (owner) {
          owner.entries.push({ ...entry, app })
          active.add(owner.key)
        }
        if (!owner || inst.native) {
          packages.push({ key: app + ':' + inst.id, kind, name, entries: [{ ...entry, app }], reason: adoptionBlock(entry, app, repo) })
        }
        continue
      }
      const id = nameKey(kind, name)
      const mirror = kind === 'skill' ? mirrored.get(pathKey(inst.path)) ?? (inst.mirror ? sources.get(pathKey(inst.realPath)) : undefined) : undefined
      if (mirror) {
        mirror.entries.push({ ...entry, app })
        active.add(mirror.key)
        continue
      }
      if (inst.native) nativeKeys.add(id)
      else personalKeys.add(id)
      const variants = hashes.get(id) ?? new Set()
      variants.add(inst.contentHash)
      hashes.set(id, variants)
      // A matching name alone never proves that an agent uses Poly's version.
      const owner = inst.source?.startsWith('plugin:') ? undefined
        : kind === 'skill' ? sources.get(pathKey(inst.realPath)) ?? sources.get(pathKey(inst.path))
        : loc.id.startsWith('project:claude-local:') ? projectServers.get(name)
        : loc.level !== 'project' ? targets.get(name + '|' + pathKey(inst.path)) : undefined
      if (owner) {
        owner.entries.push({ ...entry, app })
        active.add(owner.key)
      }
      if (!owner && !inst.source?.startsWith('plugin:') && (app === 'orca-claude' || app === 'orca-codex'))
        for (const p of library) if (nameKey(p.kind, p.name) === id) viaOrca.add(p.key)
      if (!owner || inst.native) {
        const route = shareRoute(inst)
        // Con il plugin intero un nome già in archivio non lo blocca: lo dice l'anteprima.
        const reason = adoptionBlock(entry, app, repo) ?? (route !== 'install' && names.has(id)
          ? tr('Poly ha già un pacchetto con questo nome. Confronta le copie in Elementi → Archivio e backup.', 'A package in Poly has this name. Review the copies in Items → Library and backups.') : undefined)
        const twin = route === 'mirror' && (app === 'claude' || app === 'codex') && taken[app].has(name.toLowerCase())
          ? tr(`${app === 'claude' ? 'Codex' : 'Claude'} ha già una skill con questo nome.`, `${app === 'claude' ? 'Codex' : 'Claude'} already has a skill with this name.`) : undefined
        packages.push({ key: app + ':' + inst.id, kind, name, entries: [{ ...entry, app }], reason: reason ?? twin, route })
      }
    }
    const locs = locMap(inv)
    for (const [id, p] of plugins) {
      if (inv.instances.some(i => i.source === 'plugin:' + id)) continue
      const inst = inv.instances.find(i => i.kind === 'plugin' && i.name === id && i.enabled && locs.get(i.locationId)?.consumers.includes(app))
      if (!inst) continue
      p.entries.push({ inst, loc: locs.get(inst.locationId)!, app })
      active.add(p.key)
    }
    return { app, packages: packages.sort(byName), active, viaOrca, budget }
  })
  for (const p of [...library, ...columns.flatMap(c => c.packages)]) {
    const key = nameKey(p.kind, p.name)
    if (p.managed?.mirror || p.plugin || p.key.startsWith('reference:')) continue
    p.native = !!p.entries.length && p.entries.every(e => e.inst.native)
    p.shadow = nativeKeys.has(key) && personalKeys.has(key)
    p.differs = (!p.native || p.shadow) && (hashes.get(key)?.size ?? 0) > 1
  }
  return { library: library.sort(byName), columns }
}
