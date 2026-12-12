import path from 'node:path'
import { tr } from '@shared/i18n'
import type { ScanPhase } from '@shared/types'

/** Le frasi di Poly. Dopo il nome in grassetto: «Poly guarda…», «Poly ha trovato…». */

const norm = (p: string) => path.normalize(p).replace(/[\\/]+$/, '')
const isHome = (dir: string, home?: string) => !!home && norm(dir).toLowerCase() === norm(home).toLowerCase()

/** Ultime due parti di una cartella: «source\repos», non il percorso intero. */
export function shortDir(dir: string, home?: string): string {
  if (isHome(dir, home)) return tr('nella home', 'in the home folder')
  const parts = norm(dir).split(/[\\/]+/).filter(Boolean)
  return parts.slice(-2).join(path.sep)
}

export const startText = (): string => tr('si mette a cercare', 'starts looking')

export function phaseText(p: ScanPhase, home?: string): string {
  switch (p.step) {
    case 'claude':
      return tr('guarda skill e server MCP di Claude', 'looks at Claude’s skills and MCP servers')
    case 'orca':
      return tr('dà un’occhiata alle home di Orca', 'takes a peek at Orca’s homes')
    case 'codex':
      return tr('controlla la configurazione di Codex', 'checks Codex’s configuration')
    case 'tools':
      return tr('passa dagli altri strumenti di coding', 'drops by the other coding tools')
    case 'projects': {
      if (!p.root) return tr('cerca nei tuoi progetti', 'searches your projects')
      if (isHome(p.root, home)) return tr('cerca nei progetti nella home', 'searches the projects in the home folder')
      const where = shortDir(p.root, home)
      return where ? tr(`cerca nei progetti in ${where}`, `searches the projects in ${where}`) : tr('cerca nei tuoi progetti', 'searches your projects')
    }
  }
}

export interface ScanOutcome {
  error?: boolean
  /** Novità rispetto alla scansione precedente (suggerimenti, skill doppie, candidati all'adozione). */
  news: number
}

export type MascotState = 'search' | 'done' | 'news' | 'error'

export function outcomeState(o: ScanOutcome): MascotState {
  return o.error ? 'error' : o.news > 0 ? 'news' : 'done'
}

export function outcomeText(o: ScanOutcome): string {
  if (o.error) return tr('non è riuscito a finire la ricerca: apri PolyContext per i dettagli.', 'couldn’t finish the search: open PolyContext for details.')
  if (o.news === 1) return tr('ha trovato una novità da guardare. Clicca per aprire.', 'found something new to look at. Click to open.')
  if (o.news > 0) return tr(`ha trovato ${o.news} novità da guardare. Clicca per aprire.`, `found ${o.news} new things to look at. Click to open.`)
  return tr('ha finito: nessuna novità.', 'is done: nothing new.')
}
