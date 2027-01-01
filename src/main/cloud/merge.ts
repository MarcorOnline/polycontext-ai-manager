import { parse as parseYaml } from 'yaml'
import { cloudKind, type CloudChange, type CloudItem, type CloudKey } from '@shared/cloud'
import { tr } from '@shared/i18n'
import { stableStringify } from '../core/fsutil'
import { scopeParts } from './identity'
import { isDefaultSetting, makeItem, titleOf, type PluginValue } from './snapshot'

/**
 * Confronto a tre vie per elemento: ultima versione concordata, questo PC, GitHub. Funzioni pure.
 * Nessun merge di testo: un elemento cambiato da entrambe le parti è un conflitto, e sceglie l'utente.
 */

/** Chiave → versione concordata. */
export interface CloudBase {
  [key: CloudKey]: string
}

/** La «versione» di un elemento che non c'è. */
export const ABSENT = 'absent'

/** Cosa si vedeva quando l'utente ha scelto «Non ora»: se cambia una delle due parti, si torna a chiedere. */
export const heldAt = (remote: string | undefined, local: string | undefined): string => `${remote ?? ABSENT}|${local ?? ABSENT}`

/**
 * La versione su GitHub vista da qui. Di un plugin contano solo gli agenti che lo hanno su questo PC: dove manca un
 * agente non c'è nulla da decidere, e sarebbe un conflitto senza fine.
 */
function seen(local: CloudItem | undefined, remote: CloudItem | undefined): string | undefined {
  if (!local || !remote || cloudKind(remote.key) !== 'plugin') return remote?.hash
  const mine = local.meta.value as PluginValue
  return makeItem(remote.key, { value: Object.fromEntries(Object.entries(remote.meta.value as PluginValue).filter(([app]) => app in mine)) }).hash
}

/** L'elemento da scrivere su GitHub per un invio: conserva ciò che questo PC non può sapere (gli altri agenti di un plugin, i permessi di esecuzione su Windows). */
export function outgoing(local: CloudItem, remote: CloudItem | undefined): CloudItem {
  if (!remote) return local
  if (cloudKind(local.key) === 'plugin') return makeItem(local.key, { value: { ...(remote.meta.value as PluginValue), ...(local.meta.value as PluginValue) } })
  const exec = new Set(remote.files.filter((f) => f.exec).map((f) => f.path))
  return { ...local, files: local.files.map((f) => (f.exec === undefined && exec.has(f.path) ? { ...f, exec: true } : f)) }
}

/** I file aggiunti, tolti o cambiati fra due versioni. */
function changedFiles(a: CloudItem | undefined, b: CloudItem | undefined): string[] {
  const [x, y] = [a, b].map((i) => new Map(i?.files.map((f) => [f.path, f.sha])))
  return [...new Set([...x.keys(), ...y.keys()])].filter((p) => x.get(p) !== y.get(p)).sort()
}

const sameTargets = (a: CloudItem, b: CloudItem) => stableStringify(a.meta.targets) === stableStringify(b.meta.targets) && !!a.meta.sharedCodex === !!b.meta.sharedCodex

/** next: la versione che arriverebbe, o che partirebbe. */
function detailOf(key: CloudKey, prev: CloudItem | undefined, next: CloudItem | undefined): string | undefined {
  if (cloudKind(key) === 'scope') return next && (next.meta.value === 'on' ? tr('acceso', 'on') : tr('spento', 'off'))
  if (!prev || !next) return undefined
  const out = [
    ...(sameTargets(prev, next) ? [] : [tr('cambiano le destinazioni', 'the targets change')]),
    ...(prev.meta.default === next.meta.default ? [] : [next.meta.default === 'off' ? tr('spento di default', 'off by default') : tr('acceso di default', 'on by default')])
  ]
  return out.join(', ') || undefined
}

/**
 * agreed è la nuova base intera: si salva al posto di quella vecchia, senza unirle. Ne escono gli elementi eliminati da
 * entrambe le parti, che altrimenti, aggiunti di nuovo da una, sembrerebbero eliminati dall'altra.
 */
export function compare(o: {
  base: CloudBase
  local: Map<CloudKey, CloudItem>
  remote: Map<CloudKey, CloudItem>
  held: Record<CloudKey, string>
  skip: Set<CloudKey>
  unresolved: Set<CloudKey>
}): { changes: CloudChange[]; agreed: CloudBase } {
  const agreed = new Map(Object.entries(o.base))
  const changes: CloudChange[] = []
  for (const key of [...new Set([...agreed.keys(), ...o.local.keys(), ...o.remote.keys()])].sort()) {
    // Non si sa com'è qui: né eliminato, né da aggiornare. La versione concordata resta.
    if (o.skip.has(key) || o.unresolved.has(key)) continue
    const remote = o.remote.get(key)
    let local = o.local.get(key)
    // Su un PC nuovo le impostazioni sono ai default: nessuno le ha scelte, quindi non sono in conflitto con nulla.
    if (local && !agreed.has(key) && local.hash !== remote?.hash && isDefaultSetting(local)) local = undefined
    const L = local?.hash
    const R = seen(local, remote)
    if (L === R) {
      if (L === undefined) agreed.delete(key)
      else agreed.set(key, L)
      continue
    }
    // Un plugin disinstallato altrove qui c'è ancora: l'elenco dice cosa reinstallare dopo una formattazione.
    if (cloudKind(key) === 'plugin' && L !== undefined && R === undefined) agreed.delete(key)
    const base = agreed.get(key)
    const direction = base === undefined ? (L === undefined ? 'pull' : R === undefined ? 'push' : 'conflict') : L === base ? 'pull' : R === base ? 'push' : 'conflict'
    const [prev, next] = direction === 'push' ? [remote, local] : [local, remote]
    const files = cloudKind(key) === 'skill' && prev && next ? changedFiles(prev, next).slice(0, 20) : []
    const detail = detailOf(key, prev, next)
    changes.push({
      key,
      kind: cloudKind(key),
      title: titleOf(key),
      direction,
      change: prev && next ? 'changed' : base === undefined ? 'added' : 'removed',
      ...(detail ? { detail } : {}),
      ...(remote ? { remoteHash: remote.hash } : {}),
      ...(files.length ? { files } : {}),
      ...(Object.hasOwn(o.held, key) && o.held[key] === heldAt(remote?.hash, o.local.get(key)?.hash) ? { held: true } : {})
    })
  }
  return { changes, agreed: Object.fromEntries(agreed) }
}

// ---------------- Applicazione automatica ----------------

/** Le chiavi del frontmatter che descrivono la skill e basta: tutte le altre possono dare permessi o avviare comandi. */
const PLAIN_KEYS = new Set(['name', 'description', 'license', 'metadata', 'version', 'argument-hint'])

/** Le altre chiavi del frontmatter. null: c'è qualcosa che non si legge con certezza. */
function powers(text: string): Map<string, string> | null {
  const t = text.replace(/^\uFEFF/, '')
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(t)
  if (!m) return /^\s*---/.test(t) ? null : new Map()
  try {
    const data: unknown = parseYaml(m[1])
    if (data === null) return new Map()
    if (typeof data !== 'object' || Array.isArray(data)) return null
    return new Map(Object.entries(data).filter(([k]) => !PLAIN_KEYS.has(k)).map(([k, v]) => [k, stableStringify(v)]))
  } catch {
    return null
  }
}

/** I comandi che Claude esegue caricando la skill: !`…` e i blocchi ```!, con il loro testo. */
function commands(text: string): string[] {
  const out: string[] = []
  for (let i = text.indexOf('!`'); i >= 0; i = text.indexOf('!`', i + 2)) {
    const end = text.indexOf('`', i + 2)
    out.push(text.slice(i, end < 0 ? undefined : end + 1))
  }
  for (const m of text.matchAll(/(`{3,}|~{3,})[ \t]*!/g)) {
    const end = text.indexOf(m[1], m.index + m[0].length)
    out.push(text.slice(m.index, end < 0 ? undefined : end))
  }
  return out
}

/** Un file di testo che cambia senza chiedere nulla di più alla skill. prev vuoto: file nuovo. */
function harmless(prev: string, next: string): boolean {
  const had = commands(prev)
  for (const c of commands(next)) {
    const i = had.indexOf(c)
    if (i < 0) return false
    had.splice(i, 1)
  }
  const [a, b] = [powers(prev), powers(next)]
  return !!a && !!b && a.size === b.size && [...b].every(([k, v]) => a.get(k) === v)
}

/**
 * Le novità che si applicano senza chiedere (docs/CLOUD.md › Applicazione automatica). Nel dubbio no: chi entra
 * nell'account GitHub non deve poter eseguire codice su questo PC.
 * text: il contenuto di un blob, di qui o di GitHub. has: l'elemento c'è già su questo PC.
 */
export function autoApplies(key: CloudKey, local: CloudItem | undefined, remote: CloudItem | undefined, o: { text: (sha: string) => string | undefined; has: (key: CloudKey) => boolean }): boolean {
  switch (cloudKind(key)) {
    case 'scope': {
      const item = scopeParts(key)?.item
      return !!item && !!(local || remote) && o.has(item)
    }
    // Anche tolta: fa solo ricomparire una segnalazione.
    case 'ignored':
      return !!(local || remote)
    case 'setting':
    case 'rules':
      return !!remote
    case 'mcp':
      return !!local && !!remote && sameTargets(local, remote) && !changedFiles(local, remote).length
    case 'skill': {
      if (!local || !remote || !sameTargets(local, remote)) return false
      const before = new Map(local.files.map((f) => [f.path, f.sha]))
      const after = new Map(remote.files.map((f) => [f.path, f.sha]))
      return changedFiles(local, remote).every((p) => {
        const sha = after.get(p)
        // Un file tolto può servire a uno script che resta. Un .txt può avviare qualcosa: requirements.txt, CMakeLists.txt.
        if (!sha || !/\.md$/i.test(p)) return false
        const old = before.get(p)
        const [prev, next] = [old === undefined ? '' : o.text(old), o.text(sha)]
        return prev !== undefined && next !== undefined && harmless(prev, next)
      })
    }
    default:
      return false
  }
}
