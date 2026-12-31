/**
 * Lingue dell'app: italiano e inglese. Ogni testo per l'utente si scrive nelle due lingue, nello stesso punto:
 * `tr('Scansione in corso', 'Scanning')`. Con i valori: `tr(`${n} skill`, `${n} skills`)`.
 * La lingua si imposta all'avvio (main: `AppService.init`, renderer: `main.tsx`, prima di caricare la UI).
 * Cambiarla da Impostazioni ricarica il renderer e rifà la scansione. Nel main i moduli si caricano prima
 * delle impostazioni: lì `tr` va solo dentro funzioni, mai in costanti di modulo.
 */
export type Lang = 'it' | 'en'
export const LANG_SETTINGS = ['auto', 'it', 'en'] as const
export type LangSetting = (typeof LANG_SETTINGS)[number]

let current: Lang = 'it'

export const lang = (): Lang => current
export function setLang(l: Lang): void {
  current = l
}

/** Il testo nella lingua corrente. */
export const tr = (it: string, en: string): string => (current === 'en' ? en : it)

/** Locale per date e numeri (`toLocaleString`, `Intl`). */
export const locale = (): string => (current === 'en' ? 'en-US' : 'it-IT')

/** «a, b e c» nella lingua corrente. */
export const fmtList = (items: string[]): string => new Intl.ListFormat(locale(), { type: 'conjunction' }).format(items)

/** Automatica: italiano se è la prima lingua del sistema, altrimenti inglese. */
export function pickLang(setting: LangSetting | undefined, system: readonly string[]): Lang {
  if (setting === 'it' || setting === 'en') return setting
  return system[0]?.toLowerCase().startsWith('it') ? 'it' : 'en'
}
