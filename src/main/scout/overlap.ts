import type { Instance, Inventory, SkillUsage } from '@shared/types'
import { isLoaded } from '@shared/budget'

/**
 * Skill già presenti che somigliano a una candidata: stesso nome, o parole in comune fra nome e descrizione.
 * È un primo filtro per il copilota, che poi legge le descrizioni e decide se si sovrappongono davvero.
 */

const STOP = new Set(
  (
    'the and for with that this from when your you use using used into about over also any are can will not have has its their them they than then what which while where who how all one more most such only other some these those each very just like make made need needs skill skills ' +
    'file files code tool tools user users task tasks work working help helps should must want based create creates support supports ' +
    'per con che una uno del della delle degli dei nel nella nelle sul sulla come quando questo questa quello quella sono essere fare usa usare tutti tutte anche solo più dopo prima ogni'
  ).split(/\s+/)
)

export function words(text: string): Set<string> {
  const out = new Set<string>()
  for (const w of text.toLowerCase().split(/[^a-zà-ù0-9]+/)) {
    if (w.length < 3 || STOP.has(w) || /^\d+$/.test(w)) continue
    // plurali e forme in -ing ridotte alla radice più semplice
    out.add(w.replace(/(ing|ies|es|s)$/, '') || w)
  }
  return out
}

export interface Similar {
  key: string
  name: string
  description?: string
  score: number
  sameName: boolean
  apps: string[]
  active: boolean
  /** Sessioni negli ultimi giorni dell'uso (assente: mai usata nel periodo). */
  sessions?: number
  lastUse?: string
}

export function similarSkills(inv: Inventory, usage: SkillUsage | undefined, name: string, description = '', max = 5): Similar[] {
  const mine = words(`${name.replace(/[-_]/g, ' ')} ${description}`)
  const byId = new Map(inv.instances.map((i) => [i.id, i]))
  const counts = new Map<string, { n: number; last: string }>()
  for (const u of usage?.uses ?? []) {
    const k = u.skill.toLowerCase().replace(/^.*:/, '')
    const c = counts.get(k) ?? { n: 0, last: u.t }
    c.n++
    if (u.t > c.last) c.last = u.t
    counts.set(k, c)
  }
  const out: Similar[] = []
  for (const e of inv.entities) {
    if (e.kind !== 'skill') continue
    const insts = e.instanceIds.map((id) => byId.get(id)).filter((x): x is Instance => !!x)
    const desc = insts.find((i) => i.description)?.description ?? ''
    const short = e.name.replace(/^.*:/, '').toLowerCase()
    const sameName = short === name.toLowerCase()
    const theirs = words(`${short.replace(/[-_]/g, ' ')} ${desc}`)
    let common = 0
    for (const w of mine) if (theirs.has(w)) common++
    // Quanto delle parole della più corta si ritrova nell'altra: due descrizioni di lunghezza diversa restano confrontabili.
    const score = sameName ? 1 : common / Math.max(1, Math.min(mine.size, theirs.size))
    if (!sameName && (common < 2 || score < 0.25)) continue
    const c = counts.get(short)
    out.push({
      key: e.key,
      name: e.name,
      ...(desc ? { description: desc.length > 200 ? `${desc.slice(0, 199)}…` : desc } : {}),
      score: Math.round(score * 100) / 100,
      sameName,
      apps: e.apps,
      active: insts.some(isLoaded),
      ...(c ? { sessions: c.n, lastUse: c.last } : {})
    })
  }
  return out.sort((a, b) => Number(b.sameName) - Number(a.sameName) || b.score - a.score).slice(0, max)
}
