import { promises as fs } from 'node:fs'
import type { Entity, Inventory } from '@shared/types'
import { entityCopies, instMap } from '@shared/budget'
import { tr } from '@shared/i18n'
import { normalize, sha256 } from './fsutil'

/**
 * Ciò che l'utente ha scelto di ignorare, in userData/suggestions-ignored.json. Un elenco solo, con due tipi di voce:
 * - una stringa per i suggerimenti (repo|chiave|azione, user|chiave|azione), i candidati (adopt|chiave) e gli strumenti (extra|id);
 * - un oggetto per la segnalazione di stato di un elemento (status|chiave), con motivo, data e impronta.
 */
export interface IgnoredStatus {
  id: string
  reason: string
  at: string
  /** Impronta della situazione ignorata: se cambia, la segnalazione ricompare. Contiene percorsi di questo PC: una voce arrivata da un altro non ce l'ha. */
  print?: string
  /** Gli hash distinti delle copie al momento della scelta: su un altro PC valgono al posto di print. */
  hashes?: string[]
}

const statusId = (key: string) => `status|${key}`
const idOf = (v: unknown): string | undefined => (typeof v === 'string' ? v : typeof (v as IgnoredStatus | null)?.id === 'string' ? (v as IgnoredStatus).id : undefined)

/** Solo divergenti e duplicati sono segnalazioni: gli altri stati non chiedono nulla all'utente. */
export const canIgnoreStatus = (e: Entity): boolean => e.status === 'divergent' || e.status === 'duplicate'

/** Stato, posizioni e hash delle copie. Gli override di progetto non sono copie e non contano. */
export function statusPrint(inv: Inventory, e: Entity): string {
  const copies = entityCopies(e, instMap(inv)).map((i) => `${normalize(i.path)}|${i.locationId}|${i.contentHash}`)
  return sha256([e.status, ...copies.sort()].join('\n'))
}

/** Gli hash distinti delle copie. Vuoto se una copia non ne ha uno. */
function copyHashes(inv: Inventory, e: Entity): string[] {
  const all = entityCopies(e, instMap(inv)).map((i) => i.contentHash)
  return all.every(Boolean) ? [...new Set(all)].sort() : []
}

/** Vale se la situazione è quella ignorata qui oppure, per una voce di un altro PC, se le copie di qui hanno solo contenuti visti là. */
function holds(inv: Inventory, e: Entity, x: IgnoredStatus): boolean {
  if (x.print !== undefined) return x.print === statusPrint(inv, e)
  const here = copyHashes(inv, e)
  return here.length > 0 && here.every((h) => x.hashes?.includes(h))
}

/** Segna sull'inventario le segnalazioni ignorate che valgono ancora, e toglie il segno alle altre. */
export function markIgnored(inv: Inventory, list: IgnoredStatus[]): void {
  const byId = new Map(list.map((x) => [x.id, x]))
  for (const e of inv.entities) {
    const x = canIgnoreStatus(e) ? byId.get(statusId(e.key)) : undefined
    if (x && holds(inv, e, x)) e.ignored = { reason: x.reason, at: x.at }
    else delete e.ignored
  }
}

export class IgnoredStore {
  /** Letture e scritture in fila: due clic ravvicinati non si sovrascrivono. */
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private file: string) {}

  private run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn)
    this.queue = next.catch(() => undefined)
    return next
  }

  private async load(): Promise<unknown[]> {
    try {
      const v = JSON.parse(await fs.readFile(this.file, 'utf8'))
      return Array.isArray(v) ? v : []
    } catch {
      return []
    }
  }

  /** Toglie le voci con questi id, aggiunge le nuove e riscrive il file. Le altre voci restano com'erano. */
  private change(remove: string[], add: (string | IgnoredStatus)[]): Promise<void> {
    return this.run(async () => {
      const kept = (await this.load()).filter((v) => !remove.includes(idOf(v) ?? ''))
      await this.save([...kept, ...add])
    })
  }

  private async save(list: unknown[]): Promise<void> {
    const next = list.sort((a, b) => (idOf(a) ?? '').localeCompare(idOf(b) ?? ''))
    const tmp = `${this.file}.tmp`
    await fs.writeFile(tmp, JSON.stringify(next, null, 1))
    await fs.rename(tmp, this.file)
  }

  /** L'elenco com'è nel file, per l'archivio su GitHub. Un file illeggibile è un errore: un elenco vuoto sembrerebbe «eliminate tutte». */
  raw(): Promise<unknown[]> {
    return this.run(async () => {
      let text: string
      try {
        text = await fs.readFile(this.file, 'utf8')
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
        throw e
      }
      const v: unknown = JSON.parse(text)
      if (!Array.isArray(v)) throw new Error(tr("L'elenco delle segnalazioni ignorate non è leggibile.", 'The list of ignored reports is not readable.'))
      return v
    })
  }

  /** Mette una voce arrivata da un altro PC, già tradotta nei percorsi di qui. */
  put(entry: string | IgnoredStatus): Promise<void> {
    return this.change([idOf(entry) ?? ''], [entry])
  }

  remove(id: string): Promise<void> {
    return this.change([id], [])
  }

  /** Aggiunge gli hash alle voci scritte prima che esistessero, se la situazione è ancora quella ignorata. */
  fillHashes(inv: Inventory): Promise<void> {
    return this.run(async () => {
      const list = await this.load()
      let changed = false
      for (const e of inv.entities) {
        const x = list.find((v) => typeof v === 'object' && idOf(v) === statusId(e.key)) as IgnoredStatus | undefined
        if (!x || x.hashes || x.print === undefined || !canIgnoreStatus(e) || !holds(inv, e, x)) continue
        const hashes = copyHashes(inv, e)
        if (!hashes.length) continue
        x.hashes = hashes
        changed = true
      }
      if (changed) await this.save(list)
    })
  }

  /** Suggerimenti, candidati e strumenti ignorati. */
  ids(): Promise<Set<string>> {
    return this.run(async () => new Set((await this.load()).filter((x): x is string => typeof x === 'string')))
  }

  set(id: string, on: boolean): Promise<void> {
    return this.change([id], on ? [id] : [])
  }

  statuses(): Promise<IgnoredStatus[]> {
    return this.run(async () =>
      (await this.load()).filter((x): x is IgnoredStatus => {
        const v = x as IgnoredStatus | null
        return !!v && typeof v === 'object' && !!v.id?.startsWith?.('status|') && [v.reason, v.at].every((s) => typeof s === 'string') && (typeof v.print === 'string' || (v.print === undefined && Array.isArray(v.hashes)))
      })
    )
  }

  /**
   * Ignora le segnalazioni di questi elementi, tutte o nessuna. Con print la situazione dev'essere ancora quella
   * che l'utente ha visto quando ha deciso.
   */
  async ignoreStatus(inv: Inventory, items: { key: string; print?: string }[], reason: string): Promise<void> {
    const why = reason.replace(/\s+/g, ' ').trim().slice(0, 300)
    if (!why) throw new Error(tr('Scrivi perché la ignori: serve quando la rileggerai.', 'Write why you ignore it: you will need it when you read it again.'))
    const at = new Date().toISOString()
    const list = items.map(({ key, print }): IgnoredStatus => {
      const e = inv.entities.find((x) => x.key === key)
      const now = e && canIgnoreStatus(e) ? statusPrint(inv, e) : undefined
      if (!e || !now) throw new Error(tr(`«${key}» non ha più una segnalazione da ignorare.`, `“${key}” no longer has a report to ignore.`))
      if (print !== undefined && print !== now) throw new Error(tr(`«${key}» è cambiato dopo questa proposta: ricontrollalo prima di ignorarlo.`, `“${key}” changed after this proposal: check it again before ignoring it.`))
      const hashes = copyHashes(inv, e)
      return { id: statusId(key), reason: why, at, print: now, ...(hashes.length ? { hashes } : {}) }
    })
    await this.change(list.map((x) => x.id), list)
  }

  restoreStatus(keys: string[]): Promise<void> {
    return this.change(keys.map(statusId), [])
  }
}
