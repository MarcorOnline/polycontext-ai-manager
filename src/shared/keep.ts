/**
 * Elementi protetti: PolyContext non propone mai di spegnerli, anche se non risultano usati.
 * L'elenco di base è nel codice e si aggiorna con l'app; `settings.keep` contiene solo le righe dell'utente,
 * che vengono dopo e quindi vincono (`!skill:x` toglie la protezione di base).
 */
export const BUILTIN_KEEP = ['skill:skill-evaluator', 'skill:skill-creator']

/** Una riga senza tipo è il nome di una skill. */
const full = (rule: string) => (rule.includes(':') ? rule : `skill:${rule}`)
const glob = (rule: string) => new RegExp(`^${full(rule).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`, 'i')

export type Keep = (key: string) => boolean

/** Vince l'ultima riga che corrisponde alla chiave (skill:x, mcp:x, plugin:x, anche con *). */
export function keepMatcher(rules: string[] = []): Keep {
  const tests = [...BUILTIN_KEEP, ...rules].map((raw) => ({ value: !raw.startsWith('!'), re: glob(raw.replace(/^!\s*/, '')) })).reverse()
  return (key) => tests.find((t) => t.re.test(key))?.value ?? false
}
