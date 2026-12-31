// «Hai X su Claude ma non su Codex»: plugin accesi in un agente e installabili anche nell'altro. Propone e non scrive:
// l'installazione è il piano di planPlugins.ts, che parte solo dall'utente. Quelli lasciati così stanno fra gli ignorati.
import { bundledPlugin } from '@shared/inventorySets'
import type { Inventory, PluginAlignment } from '@shared/types'
import type { Manifest } from '../sync/store'

const HOMES = [['claude', 'codex'], ['codex', 'claude']] as const

export function pluginAlignments(inv: Inventory, m: Manifest | null, ignored?: Set<string>): PluginAlignment[] {
  const out: PluginAlignment[] = []
  for (const [from, to] of HOMES)
    for (const p of inv.instances) {
      if (p.kind !== 'plugin' || !p.locationId.startsWith(`user:${from}:plugin`)) continue
      const s = p.support
      if (!p.enabled || !s?.loads || (s.status !== 'declared' && s.status !== 'compatible') || bundledPlugin(p.name)) continue
      // Voluto su tutti e due: se manca lo dice il suo stato in archivio.
      if (m?.plugins?.[p.name]) continue
      const mirrored = Object.entries(m?.skills ?? {}).filter(([, e]) => e.mirror?.source === `plugin:${p.name}`).map(([n]) => n).sort()
      // Un plugin nativo, per conto suo o perché lo sono tutte le sue skill, è una scelta dell'agente che lo ha:
      // si propone solo se le sue skill sono già condivise.
      const skills = inv.instances.filter((i) => i.kind === 'skill' && i.source === `plugin:${p.name}` && i.locationId.startsWith(`user:${from}:plugin`))
      if (!mirrored.length && (p.native || (skills.length > 0 && skills.every((i) => i.native)))) continue
      const id = `align|${p.name}`
      const { weight, ...loads } = s.loads
      out.push({
        id, plugin: p.name, name: p.name.split('@')[0], from, to, compatible: s.status === 'compatible', loads,
        tokens: (to === 'claude' ? weight?.claude : weight?.openai) ?? 0, mirrored, ...(ignored?.has(id) ? { ignored: true } : {})
      })
    }
  // Prima chi oggi è in mirroring: ha una strada migliore di quella che usa.
  return out.sort((a, b) => Number(b.mirrored.length > 0) - Number(a.mirrored.length > 0) || a.name.localeCompare(b.name))
}
