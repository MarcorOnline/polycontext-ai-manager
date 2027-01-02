import type { MouseEvent, ReactNode } from 'react'
import type { DeleteOffer } from '@shared/deletion'
import { tr } from '@shared/i18n'
import type { DeleteRequest, SyncPlan } from '@shared/types'
import { SetIcon } from './InventorySets'

/** Cosa si elimina da una riga o da una scheda. offer: undefined se lì non c'è niente da eliminare. */
export interface Deletable {
  name: string
  req: DeleteRequest
  offer?: DeleteOffer
}

/**
 * «Elimina» dove si vede un elemento: il cestino e il menu del tasto destro aprono la stessa anteprima, che decide come toglierlo.
 * Quando Poly non può, il cestino non c'è e il menu dice perché.
 */
export function useDelete(preview: (prepare: () => Promise<SyncPlan>) => void, busy: boolean) {
  const label = ({ name, offer }: Deletable) => offer?.plugins
    ? tr(`Disinstalla il plugin ${offer.plugins.join(', ')}…`, `Uninstall the ${offer.plugins.join(', ')} plugin…`)
    : tr(`Elimina ${name}…`, `Delete ${name}…`)
  const run = (d: Deletable) => preview(() => window.api.planDelete(d.req))
  const button = (d: Deletable, className: string, content: ReactNode) => d.offer && !d.offer.blocked &&
    <button type="button" className={className} disabled={busy} aria-label={label(d)} title={label(d)} onClick={(e) => { e.stopPropagation(); run(d) }}>{content}</button>
  return {
    trash: (d: Deletable) => button(d, 'trash', <SetIcon icon="trash" />),
    /** Lo stesso, scritto per esteso: nei pannelli di dettaglio. */
    action: (d: Deletable) => button(d, 'btn small ghost', label(d)),
    onContextMenu: (d: Deletable) => !d.offer ? undefined : (e: MouseEvent) => {
      e.preventDefault()
      e.stopPropagation()
      const { blocked } = d.offer!
      void window.api.deleteMenu(blocked ? tr(`Non si elimina da qui: ${blocked}`, `Can't be deleted from here: ${blocked}`) : label(d), !blocked && !busy).then((ok) => ok && run(d), () => undefined)
    }
  }
}
