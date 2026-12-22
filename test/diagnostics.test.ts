import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Diagnostics } from '../src/main/core/diagnostics'
import { UpdateChecker } from '../src/main/updates'

let home: string
let dir: string
let log: Diagnostics
const file = (name = '2026-12-18.jsonl') => path.join(dir, name)

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-18T23:59:59Z'))
  home = mkdtempSync(path.join(os.tmpdir(), 'poly-logs-'))
  dir = path.join(home, 'diagnostics')
  log = new Diagnostics(home, '0.8.9')
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  rmSync(home, { recursive: true, force: true })
})

describe('Diagnostica locale', () => {
  it('elimina solo i registri scaduti e cambia file a mezzanotte UTC anche a sessione aperta', () => {
    mkdirSync(dir)
    for (const name of ['2026-11-18.jsonl', '2026-11-18.1.jsonl', '2026-11-19.jsonl', 'appunti.jsonl', '2020-01-01.txt']) writeFileSync(file(name), '')
    log.record('app', 'start')
    expect(readdirSync(dir).sort()).toEqual(['2020-01-01.txt', '2026-11-19.jsonl', '2026-12-18.jsonl', 'appunti.jsonl'])
    vi.advanceTimersByTime(1000)
    log.record('app', 'done')
    expect(readdirSync(dir).sort()).toEqual(['2020-01-01.txt', '2026-12-18.jsonl', '2026-12-19.jsonl', 'appunti.jsonl'])
    const first = JSON.parse(readFileSync(file(), 'utf8'))
    const last = JSON.parse(readFileSync(file('2026-12-19.jsonl'), 'utf8'))
    expect(first.session).toBeTruthy()
    expect(last).toMatchObject({ version: '0.8.9', session: first.session, at: '2026-12-19T00:00:00.000Z' })
  })

  it('ruota anche dopo un riavvio e mantiene una sola copia giornaliera', () => {
    mkdirSync(dir)
    writeFileSync(file('2026-12-18.1.jsonl'), 'vecchio')
    writeFileSync(file(), 'x'.repeat(2 * 1024 * 1024))
    log.record('scan', 'start')
    expect(readdirSync(dir)).toHaveLength(2)
    expect(readFileSync(file('2026-12-18.1.jsonl')).length).toBe(2 * 1024 * 1024)
    expect(JSON.parse(readFileSync(file(), 'utf8')).event).toBe('scan')
  })

  it('non propaga errori del disco e ritenta alla prossima scrittura', () => {
    writeFileSync(dir, 'ostacolo')
    expect(() => log.record('app', 'start')).not.toThrow()
    expect(readFileSync(dir, 'utf8')).toBe('ostacolo')
    rmSync(dir)
    log.record('scan', 'start')
    expect(JSON.parse(readFileSync(file(), 'utf8')).event).toBe('scan')
  })

  it('esclude dati estranei, nomi arbitrari, stack, percorsi e segreti, conserva il codice tecnico', () => {
    const error = Object.assign(new Error('C:/riservato/token.txt Bearer riservato'), { code: 'EACCES' })
    error.stack = 'Error: riservato\n at fn (C:/riservato/out/main/index.js:431:8)'
    const fields = { error, conversation: 'riservato', call: 'riservato', tool: 'riservato', model: 'gpt-riservato', args: 'riservato' }
    log.record('chat.tool', 'error', fields)
    const raw = readFileSync(file(), 'utf8')
    expect(raw).not.toContain('riservato')
    expect(JSON.parse(raw)).toMatchObject({ cause: 'EACCES', tool: 'other', location: '431:8' })
  })

  it('distingue errori HTTP e timeout di GitHub senza copiare messaggi o risposte', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response('riservato', { status: 429 }))
      .mockRejectedValueOnce(new Error('timeout riservato')))
    const checker = new UpdateChecker('0.8.9', vi.fn(), path.join(dir, 'updates'), log)
    await checker.check(true)
    await checker.check()
    const raw = readFileSync(file(), 'utf8')
    expect(raw).not.toContain('riservato')
    expect(raw.trim().split('\n').map(l => JSON.parse(l))).toMatchObject([
      { event: 'updates', outcome: 'error', http: 429, automatic: true },
      { event: 'updates', outcome: 'error', cause: 'timeout', automatic: false }
    ])
  })
})
