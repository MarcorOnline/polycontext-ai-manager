import { promises as fs } from 'node:fs'
import path from 'node:path'
import { tr } from '@shared/i18n'
import type { AdoptCandidate, CopilotSignal, SuggestionsResult } from '@shared/types'

/**
 * Segnale locale del copilota (M4): calcolato senza agente da quello che PolyContext ha già trovato
 * (suggerimenti per progetto e per l'utente, skill doppie, candidati all'adozione). Conta solo le cose nuove
 * rispetto all'ultima analisi, così non insiste su quello che l'utente ha già visto con il copilota.
 */

/** Suggerimenti nuovi oltre i quali un'analisi vale l'abbonamento. Skill doppie e candidati bastano da soli. */
export const WORTH_SUGGESTIONS = 5

const FILE = 'analysis.json'

interface LastAnalysis {
  at: string
  ids: string[]
}

export async function readLastAnalysis(dir: string): Promise<LastAnalysis | null> {
  try {
    const v = JSON.parse(await fs.readFile(path.join(dir, FILE), 'utf8')) as LastAnalysis
    return typeof v?.at === 'string' && Array.isArray(v.ids) ? v : null
  } catch {
    return null
  }
}

/** Solo identificativi (repo|chiave|azione, adopt|chiave): niente testo delle conversazioni. */
export async function writeLastAnalysis(dir: string, ids: string[]): Promise<void> {
  await fs.mkdir(dir, { recursive: true })
  const file = path.join(dir, FILE)
  await fs.writeFile(`${file}.tmp`, JSON.stringify({ at: new Date().toISOString(), ids: [...new Set(ids)].sort() }))
  await fs.rename(`${file}.tmp`, file)
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

export function computeSignal(sugg: SuggestionsResult, cands: AdoptCandidate[], last: LastAnalysis | null, now = new Date()): CopilotSignal & { ids: string[] } {
  const seen = new Set(last?.ids ?? [])
  const repoList = Object.values(sugg.byRepo)
    .flat()
    .filter((x) => !x.ignored)
  const dup = repoList.filter((x) => x.duplicate)
  const repo = repoList.filter((x) => !x.duplicate)
  const user = sugg.user.filter((x) => !x.ignored)
  const adopt = cands.filter((c) => !c.ignored && !c.blocked)
  const groups = [
    { ids: dup.map((x) => x.id), fresh: dup.filter((x) => !seen.has(x.id)) },
    { ids: repo.map((x) => x.id), fresh: repo.filter((x) => !seen.has(x.id)) },
    { ids: user.map((x) => x.id), fresh: user.filter((x) => !seen.has(x.id)) },
    { ids: adopt.map((c) => `adopt|${c.key}`), fresh: adopt.filter((c) => !seen.has(`adopt|${c.key}`)) }
  ]
  const ids = groups.flatMap((g) => g.ids)
  const [fDup, fRepo, fUser, fAdopt] = groups.map((g) => g.fresh.length)
  const tag = (fresh: number, all: number) => (last && fresh < all ? tr(` (${fresh} nuovi)`, ` (${fresh} new)`) : '')
  const reasons: string[] = []
  if (dup.length) {
    const n = plural(dup.length, tr('skill doppia', 'duplicate skill'), tr('skill doppie', 'duplicate skills'))
    reasons.push(tr(`${n} nei progetti, con lo stesso nome di una skill di un plugin acceso lì`, `${n} in projects, with the same name as a skill of a plugin that is on there`) + tag(fDup, dup.length))
  }
  if (repo.length) {
    const repos = new Set(repo.map((x) => x.repo)).size
    reasons.push(`${plural(repo.length, tr('suggerimento', 'suggestion'), tr('suggerimenti', 'suggestions'))} in ${plural(repos, tr('progetto', 'project'), tr('progetti', 'projects'))}${tag(fRepo, repo.length)}`)
  }
  if (user.length) {
    const n = plural(user.length, tr('elemento mai usato', 'item never used'), tr('elementi mai usati', 'items never used'))
    reasons.push(tr(`${n} in nessun repo: da valutare, non per forza da spegnere`, `${n} in any repo: to evaluate, not necessarily to turn off`) + tag(fUser, user.length))
  }
  if (adopt.length) {
    const n = plural(adopt.length, tr('candidato', 'adoption candidate'), tr('candidati', 'adoption candidates'))
    reasons.push(tr(`${n} all'adozione, copie dello stesso elemento in più posti`, `${n}, copies of the same item in several places`) + tag(fAdopt, adopt.length))
  }
  const fresh = fDup + fRepo + fUser + fAdopt
  const level = fDup > 0 || fAdopt > 0 || fRepo + fUser >= WORTH_SUGGESTIONS ? 'worth' : fresh > 0 ? 'low' : 'none'
  const guide: CopilotSignal['guide'] = {}
  for (const { id, kind, name, repo: scope, action, duplicate } of [...dup, ...user, ...repo]) {
    const group = duplicate ? 'skill' : kind
    if (group !== 'plugin' && !guide[group]) guide[group] = { id, name, repo: scope, action, duplicate }
    if (guide.skill && guide.mcp) break
  }
  return { level, guide, items: ids.length, fresh, reasons, ...(last ? { lastAnalysis: last.at } : {}), computedAt: now.toISOString(), ids }
}

/** Il messaggio del pulsante Analizza: lo vede anche l'utente, nella chat. */
export function analysisPrompt(s: CopilotSignal): string {
  return [
    tr('Analizza la mia configurazione e dimmi quali ottimizzazioni valgono di più.', 'Analyze my configuration and tell me which optimizations are worth the most.'),
    s.reasons.length
      ? tr(`PolyContext ha già trovato, senza agente:\n${s.reasons.map((r) => `- ${r}`).join('\n')}`, `PolyContext already found, without an agent:\n${s.reasons.map((r) => `- ${r}`).join('\n')}`)
      : tr('PolyContext non ha trovato suggerimenti nuovi: guarda tu pesi, uso e duplicati.', 'PolyContext found no new suggestions: look at weights, usage and duplicates yourself.'),
    tr(
      'Mettile in ordine di utilità (token risparmiati, rischio, quanto spesso uso quei progetti) e per ognuna di\' cosa faresti e perché. Se vedi uno schema che torna in più progetti, proponi una regola per rules.yaml invece di tanti interruttori. Un elemento poco usato può servire comunque: prima di proporre di spegnerlo esaminalo con esamina_skill. Prepara subito in anteprima i piani che puoi raccomandare con sicurezza.',
      'Rank them by usefulness (tokens saved, risk, how often I use those projects) and for each one say what you would do and why. If you see a pattern that repeats across projects, propose a rule for rules.yaml instead of many switches. A rarely used item can still be useful: examine it with esamina_skill before proposing to turn it off. Prepare previews now for the changes you can confidently recommend.'
    )
  ].join('\n\n')
}
