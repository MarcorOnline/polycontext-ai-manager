import { appBudget, type AppBudget, type ProfileMap } from './budget'
import { tr } from './i18n'
import { isToolApp, presentApps, type AppId, type Inventory, type ManagedItemStatus, type SyncStatus } from './types'

type Entry = AppBudget['items'][number]
export interface Package {
  key: string
  name: string
  kind: 'skill' | 'mcp' | 'instructions'
  entries: (Entry & { app: AppId })[]
  managed?: ManagedItemStatus
  native?: boolean
  shadow?: boolean
  differs?: boolean
  reason?: string
}

export const isBlueprints = (origin?: string) => /^(?:[\w.-]+-)?blueprints(?: |,|$)/i.test(origin ?? '')

export function adoptionBlock({ inst, loc }: Entry, app: AppId, repo?: string) {
  if (inst.source === 'poly-reference') return tr('Riferimento di Poly alla skill originale.', 'Poly reference to the original skill.')
  if (inst.synced || isBlueprints(inst.origin)) return tr('Per condividerla seleziona la repo e usa Poly Bridge.', 'To share it, select a repo and use Poly Bridge.')
  if (inst.native) return tr('Elemento nativo', 'Native item')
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
  const instructions = new Map<string, Package>()
  const targets = new Map<string, Package>()
  const projectServers = new Map<string, Package>()
  const scope = repo && status.repos.find(r => [r.repo, ...r.worktrees].some(dir => pathKey(dir) === pathKey(repo)))
  const names = new Set<string>()
  const nativeKeys = new Set<string>()
  const personalKeys = new Set<string>()
  const hashes = new Map<string, Set<string>>()
  const nameKey = (kind: string, name: string) => kind + ':' + name.toLowerCase()
  for (const managed of status.items) {
    const { key, kind, name } = managed
    const p: Package = { key, kind, name, managed, entries: [] }
    library.push(p)
    names.add(nameKey(kind, name))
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
  const byName = (a: Package, b: Package) =>
    Number(b.kind === 'instructions') - Number(a.kind === 'instructions') || a.name.localeCompare(b.name)
  const columns = presentApps(inv).map(app => {
    const budget = appBudget(inv, profiles, app, repo)
    const packages: Package[] = []
    const active = new Set<string>()
    // Nei profili di Orca i server li copia Orca: accesi con il nome di un pacchetto di Poly, ma non collegati da Poly.
    const viaOrca = new Set<string>()
    for (const entry of budget.items) {
      const { inst, loc } = entry
      const { kind, name } = inst
      if (kind === 'plugin') continue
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
        const reason = adoptionBlock(entry, app, repo) ?? (names.has(id)
          ? tr('Poly ha già un pacchetto con questo nome. Confronta le copie in Elementi → Archivio e backup.', 'A package in Poly has this name. Review the copies in Items → Library and backups.') : undefined)
        packages.push({ key: app + ':' + inst.id, kind, name, entries: [{ ...entry, app }], reason })
      }
    }
    return { app, packages: packages.sort(byName), active, viaOrca, budget }
  })
  for (const p of [...library, ...columns.flatMap(c => c.packages)]) {
    const key = nameKey(p.kind, p.name)
    p.native = !!p.entries.length && p.entries.every(e => e.inst.native)
    p.shadow = nativeKeys.has(key) && personalKeys.has(key)
    p.differs = (!p.native || p.shadow) && (hashes.get(key)?.size ?? 0) > 1
  }
  return { library: library.sort(byName), columns }
}
