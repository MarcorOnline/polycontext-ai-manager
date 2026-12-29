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
  /** Impronta della situazione ignorata: se cambia, la segnalazione ricompare. */
  print: string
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

/** Segna sull'inventario le segnalazioni ignorate che valgono ancora, e toglie il segno alle altre. */
export function markIgnored(inv: Inventory, list: IgnoredStatus[]): void {
  const byId = new Map(list.map((x) => [x.id, x]))
  for (const e of inv.entities) {
    const x = canIgnoreStatus(e) ? byId.get(statusId(e.key)) : undefined
    if (x && x.print === statusPrint(inv, e)) e.ignored = { reason: x.reason, at: x.at }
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
      const next = [...kept, ...add].sort((a, b) => (idOf(a) ?? '').localeCompare(idOf(b) ?? ''))
      const tmp = `${this.file}.tmp`
      await fs.writeFile(tmp, JSON.stringify(next, null, 1))
      await fs.rename(tmp, this.file)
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
        return !!v && typeof v === 'object' && !!v.id?.startsWith?.('status|') && [v.reason, v.at, v.print].every((s) => typeof s === 'string')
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
      if (!now) throw new Error(tr(`«${key}» non ha più una segnalazione da ignorare.`, `“${key}” no longer has a report to ignore.`))
      if (print !== undefined && print !== now) throw new Error(tr(`«${key}» è cambiato dopo questa proposta: ricontrollalo prima di ignorarlo.`, `“${key}” changed after this proposal: check it again before ignoring it.`))
      return { id: statusId(key), reason: why, at, print: now }
    })
    await this.change(list.map((x) => x.id), list)
  }

  restoreStatus(keys: string[]): Promise<void> {
    return this.change(keys.map(statusId), [])
  }
}
