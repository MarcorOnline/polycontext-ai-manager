import { afterEach, describe, expect, it } from 'vitest'
import { lang, locale, pickLang, setLang, tr } from '../src/shared/i18n'

describe('lingua', () => {
  afterEach(() => setLang('it'))

  it('automatica: italiano se è la prima lingua del sistema, altrimenti inglese', () => {
    expect(pickLang('auto', ['it-IT', 'en-US'])).toBe('it')
    expect(pickLang('auto', ['en-GB', 'it-IT'])).toBe('en')
    expect(pickLang('auto', ['de-DE'])).toBe('en')
    expect(pickLang('auto', [])).toBe('en')
    expect(pickLang(undefined, ['it'])).toBe('it')
  })

  it('la scelta esplicita vince sul sistema', () => {
    expect(pickLang('it', ['en-US'])).toBe('it')
    expect(pickLang('en', ['it-IT'])).toBe('en')
  })

  it('tr e locale seguono la lingua corrente; i test partono in italiano', () => {
    expect(lang()).toBe('it')
    expect(tr('Applica', 'Apply')).toBe('Applica')
    setLang('en')
    expect(tr('Applica', 'Apply')).toBe('Apply')
    expect(locale()).toBe('en-US')
  })
})
