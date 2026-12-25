import { createHash } from 'node:crypto'
import { Tiktoken } from 'js-tiktoken/lite'
import o200k from 'js-tiktoken/ranks/o200k_base'
import type { TokenWeight } from '@shared/types'

let enc: Tiktoken | undefined
function encoder(): Tiktoken {
  enc ??= new Tiktoken(o200k)
  return enc
}

// Le ri-scansioni periodiche rileggono gli stessi file: si tokenizza solo il contenuto nuovo.
const memo = new Map<string, number>()
const MEMO_MAX = 50_000

/**
 * Sequenze senza spazi (o di soli spazi) più lunghe di così si contano a blocchi di RUN_CHUNK.
 * Il tokenizer le tratta come un pezzo unico, con un costo che cresce col quadrato della lunghezza:
 * 10.000 caratteri di fila (un'immagine in base64, una riga minificata) richiedevano 7 s, 20.000 circa 28.
 * A blocchi il conto cambia di pochi token per sequenza, ed è comunque una stima.
 */
const LONG_RUN = /\S{256,}|\s{256,}/g
const RUN_CHUNK = 128

function encodedLength(text: string): number {
  let n = 0
  let last = 0
  for (const m of text.matchAll(LONG_RUN)) {
    if (m.index > last) n += encoder().encode(text.slice(last, m.index)).length
    for (let i = 0; i < m[0].length; i += RUN_CHUNK) n += encoder().encode(m[0].slice(i, i + RUN_CHUNK)).length
    last = m.index + m[0].length
  }
  if (last < text.length) n += encoder().encode(last ? text.slice(last) : text).length
  return n
}

/** Token o200k_base: tokenizer dei modelli OpenAI/Codex correnti. */
export function countOpenAI(text: string): number {
  if (!text) return 0
  if (text.length < 64) return encoder().encode(text).length
  const key = createHash('sha1').update(text).digest('base64')
  const hit = memo.get(key)
  if (hit !== undefined) return hit
  const n = encodedLength(text)
  if (memo.size >= MEMO_MAX) memo.clear()
  memo.set(key, n)
  return n
}

/**
 * Token di Claude per ogni token o200k. Misurato il 25/12/2026 sulle cronologie: di quanto cresce l'input dopo un risultato di
 * strumento lungo, in oltre 800 passi. Mediana 1,52-1,62 su Opus 5, 5.5 e 5.6 e Sonnet 5.5, 1,6 su Opus 5.6. Resta una stima.
 */
export const CLAUDE_FACTOR = 1.6
let claudeFactor = CLAUDE_FACTOR
export function setClaudeEstimateFactor(f: number): void {
  if (f > 0.5 && f < 3) claudeFactor = f
}
export const claudeEstimateFactor = (): number => claudeFactor

/** Rifà la stima di un peso salvato con un fattore diverso. */
export const reweigh = (w: TokenWeight): TokenWeight => (w.claudeExact ? w : { ...w, claude: Math.round(w.openai * claudeFactor) })

export function estimateWeight(text: string): TokenWeight {
  const openai = countOpenAI(text)
  return { openai, claude: Math.round(openai * claudeFactor), claudeExact: false }
}

export function addWeights(ws: (TokenWeight | undefined)[]): TokenWeight {
  let openai = 0
  let claude = 0
  let claudeExact = true
  let any = false
  for (const w of ws) {
    if (!w) continue
    any = true
    openai += w.openai
    claude += w.claude
    claudeExact &&= w.claudeExact
  }
  return { openai, claude, claudeExact: any && claudeExact }
}
