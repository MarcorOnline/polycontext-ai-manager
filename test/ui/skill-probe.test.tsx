// @vitest-environment happy-dom
// Sonda · Skill: nessuna CLI parte senza conferma, i motori sono solo quelli mostrati e abilitati, un errore non diventa uno zero.
import { act } from 'react'
import { beforeAll, describe, expect, it } from 'vitest'
import { App } from '../../src/renderer/src/App'
import { SkillProbeView } from '../../src/renderer/src/views/SkillProbeView'
import { setLang } from '../../src/shared/i18n'
import type { AppId, Inventory, Settings, SkillProbeResult } from '../../src/shared/types'
import { context, settings, smallInventory } from './fixtures'
import { button, buttons, click, fakeApi, mount, text } from './helpers'

const DEMO = '/finto/repos/demo'
const ALTRO = '/finto/repos/altro'
const label = (id: string, app: AppId) => ({ id, label: id, level: 'user' as const, path: `/finto/${id}`, consumers: [app], readonly: true })

/** Due progetti; oltre a Claude e Codex sono installati OpenCode e Cursor. */
const inventory = (patch: Partial<Inventory> = {}): Inventory => {
  const inv = smallInventory()
  return {
    ...inv,
    locations: [...inv.locations, label('opencode', 'opencode'), label('cursor', 'cursor')],
    projects: [...inv.projects, { ...inv.projects[0], path: ALTRO, name: 'altro', locationIds: [] }],
    ...patch
  }
}

const result = (family: SkillProbeResult['family'], patch: Partial<SkillProbeResult> = {}): SkillProbeResult => ({ family, cwd: DEMO, t: '2026-01-01T00:00:00Z', names: [], ...patch })

async function openApp(patch: Partial<Settings> = {}) {
  const { api } = fakeApi()
  api.getSettings.mockResolvedValue(settings(patch))
  api.getInventory.mockResolvedValue(inventory())
  api.probeSkills.mockImplementation(async (cwd, family) => result(family, { cwd, names: ['revisione'] }))
  await mount(<App />)
  await click(button('Sonda', document.querySelector<HTMLElement>('nav.side')!))
  return api
}

const main = () => document.querySelector<HTMLElement>('main')!
const dialog = () => document.querySelector<HTMLElement>('[role=dialog]')
const listed = () => [...dialog()!.querySelectorAll('li')].map(text)
/** Riga di un motore in un progetto: installate, disponibili, iniettate. */
const row = (name: string) => button(name).closest('tr')!
const cells = (name: string) => [...row(name).querySelectorAll('td.center')].map(text)

describe('sonda delle skill', () => {
  beforeAll(() => setLang('it'))

  it('avvia le CLI solo dopo la conferma, e solo quelle elencate', async () => {
    const api = await openApp({ openCodeProbe: true })
    await click(button('Sonda demo'))
    expect(listed()).toEqual([`Claude · ${DEMO}`, `Codex · ${DEMO}`, `OpenCode · ${DEMO}`])
    expect(text(dialog()!)).toContain('OpenCode può eseguire i plugin globali e del progetto con i tuoi permessi.')
    await click(button('Annulla', dialog()!))
    expect(dialog()).toBeNull()

    await click(button('Sonda i progetti visibili (2)'))
    expect(listed()).toHaveLength(6)
    await click(button('Annulla', dialog()!))
    expect(api.probeSkills).not.toHaveBeenCalled()

    await click(button('Sonda demo'))
    await click(button('Avvia (3)', dialog()!))
    expect(dialog()).toBeNull()
    expect(api.probeSkills.mock.calls).toEqual([[DEMO, 'claude'], [DEMO, 'codex'], [DEMO, 'opencode']])
    expect(text(main())).toContain('Sonda conclusa · 3/3')
    expect(cells('demo · Claude')[1]).toMatch(/^1/)
    expect(cells('altro · Claude')[1]).toBe('Da sondare')
  })

  it('Interrompi ferma la lettura in corso e non avvia le successive', async () => {
    const api = await openApp()
    let finish = (_: SkillProbeResult) => {}
    api.probeSkills.mockImplementation(() => new Promise((done) => (finish = done)))
    api.cancelSkillProbe.mockImplementation(async () => finish(result('claude', { error: 'cancelled' })))
    await click(button('Sonda demo'))
    await click(button('Avvia (2)', dialog()!))
    const progress = main().querySelector<HTMLElement>('.probe-progress')!
    expect(text(progress)).toContain('1/2 · Claude · demo')
    expect(button('Sonda altro').disabled).toBe(true)
    await click(button('Interrompi', progress))
    expect(api.cancelSkillProbe).toHaveBeenCalledOnce()
    expect(api.probeSkills.mock.calls).toEqual([[DEMO, 'claude']])
    expect(text(main())).toContain('Sonda interrotta · 0/2')
    expect(button('Sonda altro').disabled).toBe(false)
  })

  it.each<[string, Partial<Inventory>, Partial<Settings>, string[]]>([
    ['di partenza OpenCode e Cursor restano fuori', {}, {}, ['Claude', 'Codex']],
    ['con il suo consenso entra solo Cursor', {}, { cursorProbe: true }, ['Claude', 'Codex', 'Cursor']],
    ['uno strumento nascosto non c’è, nemmeno con il consenso', { hiddenTools: ['codex', 'cursor', 'orca'] }, { cursorProbe: true }, ['Claude']],
    ['senza motori spiega come averne uno', { hiddenTools: ['claude', 'codex'] }, {}, []]
  ])('motori: %s', async (_, inv, patch, names) => {
    const { api } = fakeApi()
    await mount(<SkillProbeView ctx={context({ inventory: inventory(inv), settings: settings(patch) })} />)
    expect(buttons(/^demo · /).map((b) => b.getAttribute('aria-label'))).toEqual(names.map((n) => `demo · ${n}`))
    if (names.length) {
      await click(button('Sonda demo'))
      expect(listed()).toEqual(names.map((n) => `${n} · ${DEMO}`))
    } else {
      expect(text()).toContain('mostra Claude o Codex oppure abilita la sonda')
      expect(buttons(/^Sonda/)).toEqual([])
    }
    // I profili di Orca non si leggono se Orca è nascosto.
    expect(api.probeProfiles).toHaveBeenCalledTimes(inv.hiddenTools?.includes('orca') ? 0 : 1)
  })

  it('l’avviso di scelta non salvata sparisce quando un salvataggio riesce', async () => {
    const api = await openApp()
    api.updateSettings.mockRejectedValueOnce(new Error('disco pieno')).mockResolvedValue(settings())
    const engine = async (value: string) => {
      const el = main().querySelector<HTMLSelectElement>('select[aria-label=Motore]')!
      await act(async () => {
        el.value = value
        el.dispatchEvent(new Event('change', { bubbles: true }))
      })
    }
    await engine('codex')
    expect(text(main())).toContain('Scelta non salvata')
    await engine('claude')
    expect(text(main())).not.toContain('Scelta non salvata')
  })

  it('distingue catalogo letto, lista parziale, errore e mai sondato', async () => {
    fakeApi()
    const results = new Map([
      result('claude', { names: ['revisione', 'bozze'] }),
      result('codex', { error: 'missing' }),
      result('opencode', { names: ['bozze'], error: 'partial' })
    ].map((r) => [`${r.family}|${DEMO}`, r]))
    const usage = {
      days: 90, computedAt: '2026-01-01T00:00:00Z', durationMs: 1, files: 1, uses: [], sessions: [],
      observations: [{ family: 'claude' as const, cwd: DEMO, t: '2026-01-01T00:00:00Z', names: ['revisione'] }]
    }
    const ctx = context({ inventory: inventory(), settings: settings({ openCodeProbe: true, cursorProbe: true }), usage })
    await mount(<SkillProbeView ctx={{ ...ctx, probes: { ...ctx.probes, results } }} />)
    const [installed, available, injected] = cells('demo · Claude')
    expect([installed, available[0], injected[0]]).toEqual(['1', '2', '1'])
    // Un errore non è «0 skill disponibili».
    expect(cells('demo · Codex')).toEqual(['1', 'CLI assente', 'Nessuna lista in 30 gg'])
    expect(cells('demo · OpenCode')).toEqual(['0', '≥1 · Lista parziale', 'Non rilevate'])
    expect(cells('demo · Cursor')).toEqual(['0', 'Da sondare', 'Non rilevate'])

    // Il dettaglio dice per nome da dove viene ogni sì: «bozze» è nel catalogo ma non fra le installate.
    await click(button('demo · Claude'))
    const names = [...document.querySelectorAll('.probe-matrix tbody tr')].map((r) => [...r.querySelectorAll('td')].map(text))
    expect(names).toEqual([['bozze', 'No', 'Sì', 'No', 'No'], ['revisione', 'Sì', 'Sì', 'Sì', 'Attiva']])
  })
})
