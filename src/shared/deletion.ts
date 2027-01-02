import { tr } from './i18n'
import { bundledPlugin, pluginOf } from './inventorySets'
import { APP_LABELS, isToolApp, type Instance, type Inventory, type Location } from './types'

/**
 * Come si elimina una copia trovata dalla scansione, scelto solo qui: folder sposta la cartella della skill nel backup, entry toglie la
 * voce del server dal file di configurazione, plugin lo disinstalla con il comando del suo agente, library esce dall'archivio.
 * blocked: il motivo per cui Poly non la tocca.
 */
export type DeleteRoute = { how: 'folder' | 'entry' | 'library' } | { how: 'plugin'; id: string; app: 'claude' | 'codex' } | { how: 'blocked'; reason: string }

export function deleteRoute(i: Instance, loc: Location): DeleteRoute {
  const no = (reason: string): DeleteRoute => ({ how: 'blocked', reason })
  if (i.kind === 'instructions') return no(tr('le istruzioni non si eliminano da qui', 'instructions are not deleted from here'))
  if (loc.level === 'machine') return no(tr('la gestisce chi amministra questo computer', 'whoever administers this computer manages it'))
  if (loc.readonly && loc.consumers.some((a) => a === 'orca-claude' || a === 'orca-codex')) return no(tr('è in un profilo di Orca, che Poly legge e non modifica', 'it is in an Orca profile, which Poly reads and does not change'))
  if (loc.consumers.every(isToolApp)) return no(tr(`Poly legge e non modifica i file di ${loc.consumers.map((a) => APP_LABELS[a]).join(', ')}`, `Poly reads and does not change the files of ${loc.consumers.map((a) => APP_LABELS[a]).join(', ')}`))
  const plugin = pluginOf(i)
  if (i.requiredPlugin) return no(tr('la impone la tua organizzazione', 'your organization requires it'))
  if (i.synced || i.source === 'claude.ai' || plugin?.endsWith('@synced')) return no(tr('si gestisce su claude.ai: toglila da lì', 'it is managed on claude.ai: remove it there'))
  if (i.source === 'system' || (plugin && bundledPlugin(plugin))) return no(tr('fa parte dell’app', 'it is part of the app'))
  if (/^user:claude-(desktop|ext):/.test(loc.id)) return no(tr('si toglie dalle impostazioni di Claude Desktop', 'it is removed from the Claude Desktop settings'))
  if (loc.readonly) return no(tr('è in sola lettura', 'it is read-only'))
  if (plugin) return { how: 'plugin', id: plugin, app: loc.consumers.includes('codex') ? 'codex' : 'claude' }
  if (i.override) return no(tr('è un interruttore del progetto: si cambia da Progetti', 'it is a project switch: change it from Projects'))
  if (i.source === 'poly-reference') return i.mirror ? { how: 'library' } : no(tr('è un collegamento di Poly Bridge: usa Scollega in Agenti', 'it is a Poly Bridge link: use Unlink in Agents'))
  return { how: i.kind === 'skill' ? 'folder' : 'entry' }
}

/** Cosa offre «Elimina» su un insieme di copie: blocked solo se non se ne può togliere nessuna. undefined: niente da eliminare (istruzioni). */
export interface DeleteOffer {
  /** I plugin da disinstallare, quando è l'unico modo per togliere l'elemento. */
  plugins?: string[]
  blocked?: string
}

export function deleteOffer(inv: Inventory, instanceIds: string[], managed = false): DeleteOffer | undefined {
  const routes = inv.instances.filter((i) => instanceIds.includes(i.id) && i.kind !== 'instructions').flatMap((i) => {
    const loc = inv.locations.find((l) => l.id === i.locationId)
    return loc ? [{ i, r: deleteRoute(i, loc) }] : []
  })
  if (managed) return {}
  if (!routes.length) return undefined
  const ok = routes.filter(({ r }) => r.how !== 'blocked')
  if (!ok.length) return { blocked: routes.map(({ r }) => (r.how === 'blocked' ? r.reason : ''))[0] }
  const plugins = ok.flatMap(({ r }) => (r.how === 'plugin' ? [r.id.split('@')[0]] : []))
  return plugins.length === ok.length ? { plugins: [...new Set(plugins)] } : {}
}
