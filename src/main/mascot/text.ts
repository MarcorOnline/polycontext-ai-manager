import path from 'node:path'
import type { ScanPhase } from '@shared/types'

/** Le frasi di Poly. Dopo il nome in grassetto: «Poly guarda…», «Poly ha trovato…». */

/** Ultime due parti di una cartella: «source\repos», non il percorso intero. */
export function shortDir(dir: string, home?: string): string {
  const norm = (p: string) => path.normalize(p).replace(/[\\/]+$/, '')
  if (home && norm(dir).toLowerCase() === norm(home).toLowerCase()) return 'nella home'
  const parts = norm(dir).split(/[\\/]+/).filter(Boolean)
  return parts.slice(-2).join(path.sep)
}

export const START_TEXT = 'si mette a cercare'

export function phaseText(p: ScanPhase, home?: string): string {
  switch (p.step) {
    case 'claude':
      return 'guarda skill e server MCP di Claude'
    case 'orca':
      return 'dà un’occhiata alle home di Orca'
    case 'codex':
      return 'controlla la configurazione di Codex'
    case 'projects': {
      const where = p.root ? shortDir(p.root, home) : ''
      return !where ? 'cerca nei tuoi progetti' : where === 'nella home' ? 'cerca nei progetti nella home' : `cerca nei progetti in ${where}`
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
  if (o.error) return 'non è riuscito a finire la ricerca: apri PolyContext per i dettagli.'
  if (o.news > 0) return `ha trovato ${o.news === 1 ? 'una novità' : `${o.news} novità`} da guardare. Clicca per aprire.`
  return 'ha finito: nessuna novità.'
}
