import { describe, expect, it } from 'vitest'
// @ts-expect-error script JavaScript
import { section } from '../scripts/release-notes.mjs'

const log = '# Changelog\n\n## Unreleased\n\nwip\n\n## 0.29.0\n\n### English\n\n- nuovo\n\n## 0.2.0\n\n- vecchio\n'

describe('sezione di CHANGELOG.md per la release', () => {
  it('prende la sola sezione della versione, con o senza la v del tag', () => {
    expect(section(log, '0.29.0')).toBe('### English\n\n- nuovo')
    expect(section(log, 'v0.29.0')).toBe('### English\n\n- nuovo')
  })

  it('senza sezione, o con la sezione vuota, restituisce null', () => {
    expect(section(log, '0.30.0')).toBeNull()
    expect(section('## 0.30.0\n\n## 0.29.0\n- x\n', '0.30.0')).toBeNull()
  })

  it('non confonde 0.2.0 con 0.29.0 e arriva fino alla fine del file', () => {
    expect(section(log, '0.2.0')).toBe('- vecchio')
    expect(section(log, '0.2')).toBeNull()
  })

  it('legge anche un file con CRLF', () => {
    expect(section(log.replace(/\n/g, '\r\n'), '0.29.0')).toBe('### English\n\n- nuovo')
  })
})
