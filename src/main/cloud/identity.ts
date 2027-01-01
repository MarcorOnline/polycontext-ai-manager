import path from 'node:path'
import type { CloudKey, CloudRepoChoice } from '@shared/cloud'
import { isDir, normalize, readText } from '../core/fsutil'
import type { IgnoredStatus } from '../core/ignored'
import { tilde } from '../sync/context'
import { samePath } from '../sync/fsops'
import { gitLayout } from '../sync/repo'

/**
 * Percorso di un progetto ↔ id uguale su tutti i PC (docs/CLOUD.md › Identità dei progetti). Dentro il PC restano i
 * percorsi: si traduce solo qui. Legge i file di git, senza avviarlo.
 */

const PORTS: Record<string, string> = { http: '80', https: '443', ssh: '22', git: '9418' }

/** github.com/owner/nome da un indirizzo git; undefined per un percorso locale o una forma che non si riconosce. */
export function normalizeRemote(url: string): string | undefined {
  const raw = url.trim()
  let host: string
  let rest: string
  let port = ''
  const full = /^(?:git\+)?(https?|ssh|git):\/\/(?:[^/@\s]*@)?([^/:@\s]+)(?::(\d*))?\/(.+)$/i.exec(raw)
  if (full) {
    host = full[2]
    rest = full[4]
    if (full[3] && full[3] !== PORTS[full[1].toLowerCase()]) port = `:${full[3]}`
  } else {
    // git@host:percorso. Un host di una lettera è un'unità di Windows.
    const scp = /^(?:[^/@:\s]+@)?([^/@:\s\\]{2,}):(?!\/\/)(.+)$/.exec(raw)
    if (!scp) return undefined
    host = scp[1]
    rest = scp[2]
  }
  host = host.toLowerCase().replace(/^www\.(?=github\.com$)/, '')
  // L'accesso SSH di GitHub sulla porta 443.
  if (host === 'ssh.github.com') {
    host = 'github.com'
    port = ''
  }
  const p = rest.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase()
  const id = `${host}${port}/${p}`
  return REMOTE_ID.test(id) && cleanPath(p) ? id : undefined
}

const REMOTE_ID = /^[a-z0-9][a-z0-9._-]*(?::\d{1,5})?\/[^\s|#?\\]+$/

const cleanPath = (p: string) => p.split('/').every((s) => s && s !== '.' && s !== '..')

/** Un id che normalizeRemote o repoId possono aver prodotto. */
export function validRepoId(id: string): boolean {
  // eslint-disable-next-line no-control-regex
  if (id.length > 1000 || /[\x00-\x1f\x7f]/.test(id)) return false
  if (id === '~') return true
  if (id.startsWith('local:')) return id.length > 6
  const [remote, ...sub] = id.split('#')
  return REMOTE_ID.test(remote) && [remote, ...(sub.length ? [sub.join('#')] : [])].every(cleanPath)
}

/** L'indirizzo di origin o, se manca, dell'unico remoto presente. */
function remoteUrl(config: string): string | undefined {
  const urls = new Map<string, string>()
  let remote: string | undefined
  for (const line of config.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) remote = /^\s*\[\s*remote\s+"([^"]+)"\s*\]/i.exec(line)?.[1]
    const url = remote && /^\s*url\s*=\s*(.*)$/i.exec(line)?.[1]
    if (remote && url && !urls.has(remote)) urls.set(remote, url.replace(/\s+[#;].*$/, '').trim().replace(/^"(.*)"$/, '$1'))
  }
  return urls.get('origin') ?? (urls.size === 1 ? [...urls.values()][0] : undefined)
}

const localId = (dir: string, home: string) => `local:${tilde(dir, home).split(path.sep).join('/').replace(/^[a-z]:/, (d) => d.toUpperCase())}`

export interface Located {
  /** La cartella nel repo principale, anche se è stata indicata quella di un worktree. */
  main: string
  id: string
  exists: boolean
}

export async function locate(dir: string, home: string): Promise<Located> {
  const exists = await isDir(dir)
  if (samePath(dir, home)) return { main: home, id: '~', exists }
  if (!exists) return { main: path.resolve(dir), id: localId(dir, home), exists }
  const l = await gitLayout(dir)
  const main = samePath(l.project, dir) ? path.resolve(dir) : l.project
  const url = l.commonDir && remoteUrl((await readText(path.join(l.commonDir, 'config'))) ?? '')
  const remote = url ? normalizeRemote(url) : undefined
  if (!remote || !l.root) return { main, id: localId(main, home), exists }
  const sub = path.relative(l.root, l.project).split(path.sep).join('/')
  return { main, id: sub ? `${remote}#${sub}` : remote, exists }
}

export async function repoId(dir: string, home: string): Promise<string> {
  return (await locate(dir, home)).id
}

export interface RepoRef {
  dir: string
  id: string
}

/**
 * Gli id dei progetti di questo PC. Di due cloni dello stesso repo uno solo usa l'id del remoto, gli altri `local:…`:
 * così le eccezioni dell'uno non sovrascrivono quelle dell'altro. L'id va, nell'ordine, alla cartella scelta
 * dall'utente, a quella che lo aveva già e alla prima di `claims` (chi ha eccezioni). Senza eccezioni lo tengono tutte,
 * e resolveRepos chiede quale.
 */
export async function assignIds(o: { claims: string[]; others: string[]; home: string; map: Record<string, string>; previous: RepoRef[] }): Promise<{ repos: RepoRef[]; idOf: (dir: string) => string | undefined; missing: (dir: string) => boolean }> {
  const at = new Map<string, Located>()
  const find = async (dir: string): Promise<Located> => {
    const k = normalize(dir)
    return at.get(k) ?? at.set(k, await locate(dir, o.home)).get(k)!
  }
  const ids = new Map<string, string>()
  const taken = new Set<string>()
  const give = (l: Located, id: string) => {
    if (ids.has(normalize(l.main)) || taken.has(id)) return
    ids.set(normalize(l.main), id)
    taken.add(id)
  }
  for (const [id, dir] of Object.entries(o.map).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const l = await find(dir)
    if (l.exists) give(l, id)
  }
  for (const p of o.previous) {
    const l = await find(p.dir)
    // Una cartella che ora manca (disco scollegato) tiene il suo id: le sue eccezioni non sono eliminate.
    if ((!l.exists || l.id === p.id) && o.claims.some((c) => samePath(c, p.dir))) give(l, p.id)
  }
  const named = new Map<string, string>()
  const all = [...o.claims.map((dir) => ({ dir, claim: true })), ...[...o.others, ...Object.values(o.map), ...o.previous.map((p) => p.dir)].map((dir) => ({ dir, claim: false }))]
  for (const { dir, claim } of all) {
    const l = await find(dir)
    const k = normalize(l.main)
    if (!l.exists) continue
    if (claim) give(l, l.id)
    if (!ids.has(k)) ids.set(k, taken.has(l.id) ? localId(l.main, o.home) : l.id)
    // Il percorso come lo scrive la scansione: gli id delle esclusioni lo contengono alla lettera.
    if (!named.has(k) || o.others.includes(dir)) named.set(k, samePath(dir, l.main) ? dir : l.main)
  }
  return {
    repos: [...named].map(([k, dir]) => ({ dir, id: ids.get(k)! })),
    idOf: (dir) => {
      const l = at.get(normalize(dir))
      return l && ids.get(normalize(l.main))
    },
    missing: (dir) => at.get(normalize(dir))?.exists === false
  }
}

/** La cartella di un id `local:`, solo se su questo PC ha proprio quell'id. */
async function sameFolder(id: string, home: string): Promise<string | undefined> {
  const p = id.slice('local:'.length)
  if (p.split('/').includes('..')) return undefined
  // Mai percorsi di rete (//server/…): l'id arriva da GitHub e solo guardarli manderebbe le credenziali di Windows.
  const ok = p.startsWith('~/') || (process.platform === 'win32' ? /^[A-Za-z]:\/(?!\/)/.test(p) : /^\/(?!\/)/.test(p))
  if (!ok) return undefined
  const dir = p.startsWith('~/') ? path.join(home, p.slice(2)) : path.resolve(p)
  return (await isDir(dir)) && (await repoId(dir, home)) === id ? dir : undefined
}

/** La cartella di ogni id: la scelta dell'utente, poi i progetti conosciuti, poi lo stesso percorso. Nel dubbio resta una scelta. */
export async function resolveRepos(ids: string[], o: { map: Record<string, string>; known: RepoRef[]; home: string }): Promise<{ dirs: Map<string, string>; choices: { id: string; candidates: string[] }[] }> {
  const dirs = new Map<string, string>()
  const choices: { id: string; candidates: string[] }[] = []
  // Una cartella vale per un id solo, come in assignIds.
  const used = new Map<string, string>()
  for (const [id, dir] of Object.entries(o.map).sort(([a], [b]) => (a < b ? -1 : 1))) if (!used.has(normalize(dir)) && (await isDir(dir))) used.set(normalize(dir), id)
  for (const id of new Set(ids)) {
    const chosen = Object.hasOwn(o.map, id) ? o.map[id] : undefined
    if (chosen && used.get(normalize(chosen)) === id) {
      dirs.set(id, chosen)
      continue
    }
    if (id === '~') {
      dirs.set(id, o.home)
      continue
    }
    const found: string[] = []
    for (const k of o.known) if (k.id === id && !used.has(normalize(k.dir)) && !found.some((f) => samePath(f, k.dir)) && (await isDir(k.dir))) found.push(k.dir)
    if (!found.length && id.startsWith('local:')) {
      const dir = await sameFolder(id, o.home)
      if (dir && !used.has(normalize(dir)) && !o.known.some((k) => samePath(k.dir, dir) && k.id !== id)) found.push(dir)
    }
    if (found.length === 1) dirs.set(id, found[0])
    else choices.push({ id, candidates: found })
  }
  return { dirs, choices }
}

// ---------------- Chiavi con un progetto ----------------

/** scope:<id>|<elemento> */
export const scopeKey = (id: string, item: string): CloudKey => `scope:${id}|${item}`
export function scopeParts(key: CloudKey): { id: string; item: string } | undefined {
  const i = key.lastIndexOf('|')
  return key.startsWith('scope:') && i > 6 ? { id: key.slice(6, i), item: key.slice(i + 1) } : undefined
}

/** Le voci senza progetto: suggerimenti per l'utente, candidati, strumenti, allineamenti e segnalazioni di stato. */
const GLOBAL_IGNORED = /^(user|adopt|extra|align|status)\|/

/** Il progetto (percorso o id) e il resto, «|chiave|azione», di una voce come <progetto>|<chiave>|<azione>. */
export function ignoredParts(id: string): { repo?: string; rest: string } | undefined {
  if (GLOBAL_IGNORED.test(id)) return { rest: id }
  const i = id.lastIndexOf('|', id.lastIndexOf('|') - 1)
  return i > 0 ? { repo: id.slice(0, i), rest: id.slice(i) } : undefined
}

/** Il progetto di una chiave scope o ignored, se ne ha uno. */
export const repoOfKey = (key: CloudKey): string | undefined => (key.startsWith('scope:') ? scopeParts(key)?.id : key.startsWith('ignored:') ? ignoredParts(key.slice(8))?.repo : undefined)

/** L'id di un'esclusione nell'elenco di questo PC (IgnoredStore). dir: la cartella del progetto, se la chiave ne ha uno. */
export function localIgnoredId(key: CloudKey, dir?: string): string {
  const p = ignoredParts(key.slice(8))
  return p?.repo !== undefined && dir !== undefined ? dir + p.rest : key.slice(8)
}

/** La voce da dare a IgnoredStore.put per un elemento ignored: arrivato da GitHub. */
export function localIgnored(key: CloudKey, value: unknown, dir?: string): string | IgnoredStatus {
  const id = localIgnoredId(key, dir)
  return value === true ? id : { id, ...(value as Omit<IgnoredStatus, 'id'>) }
}

/**
 * Le cartelle per le chiavi con un progetto. unresolved: le chiavi che qui non ne hanno una, da passare a compare.
 * Si chiede la cartella solo per le eccezioni: per una sola esclusione non vale la domanda.
 */
export async function resolveKeys(keys: Iterable<CloudKey>, o: { map: Record<string, string>; known: RepoRef[]; home: string }): Promise<{ dirs: Map<string, string>; choices: CloudRepoChoice[]; unresolved: Set<CloudKey> }> {
  const by = new Map<string, CloudKey[]>()
  for (const key of keys) {
    const id = repoOfKey(key)
    if (id !== undefined) by.set(id, [...(by.get(id) ?? []), key])
  }
  const { dirs, choices } = await resolveRepos([...by.keys()], o)
  return {
    dirs,
    unresolved: new Set(choices.flatMap((c) => by.get(c.id)!)),
    choices: choices.map((c) => ({ ...c, keys: by.get(c.id)!.filter((k) => k.startsWith('scope:')).sort() })).filter((c) => c.keys.length)
  }
}
