import { Tiktoken } from 'js-tiktoken/lite'
import o200k from 'js-tiktoken/ranks/o200k_base'
import { describe, expect, it } from 'vitest'
import { countOpenAI } from '../src/main/core/tokens'

// Conteggio o200k: il testo normale resta esatto, le sequenze lunghe senza spazi non bloccano la scansione.

const exact = (t: string) => new Tiktoken(o200k).encode(t).length

describe('countOpenAI', () => {
  it('sul testo normale coincide con il tokenizer', () => {
    const text = '---\nname: pdf\ndescription: Legge e scrive PDF.\n---\n' + 'Una riga di istruzioni, con `codice` e numeri 12345.\n'.repeat(200)
    expect(countOpenAI(text)).toBe(exact(text))
  })

  it('conta in fretta le sequenze lunghe senza spazi o di soli spazi', () => {
    const runs = ['x'.repeat(50_000), 'iVBORw0KGgo'.repeat(5_000), ' '.repeat(50_000), '='.repeat(50_000)]
    const t0 = Date.now()
    for (const r of runs) expect(countOpenAI(`prima ${r} dopo`)).toBeGreaterThan(0)
    // Limite largo per i runner lenti (4 s sul Mac Intel della CI): senza i blocchi servono minuti.
    expect(Date.now() - t0).toBeLessThan(15_000)
  })

  it('a blocchi il conto resta vicino a quello esatto', () => {
    const text = `Immagine: ${'aGVsbG8gd29ybGQh'.repeat(200)} fine.\n`
    const n = countOpenAI(text)
    const e = exact(text)
    expect(Math.abs(n - e) / e).toBeLessThan(0.1)
  })
})
