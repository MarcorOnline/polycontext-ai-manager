// @vitest-environment happy-dom
// Impostazioni: ogni scelta manda al main solo ciò che cambia, e la pagina mostra lo stato che torna.
import { act } from 'react'
import { beforeAll, describe, expect, it } from 'vitest'
import { App } from '../../src/renderer/src/App'
import { setLang } from '../../src/shared/i18n'
import type { Settings } from '../../src/shared/types'
import { settings, smallInventory } from './fixtures'
import { action, plan, button, buttons, checkbox, click, fakeApi, mount, text, typeAndLeave } from './helpers'

/** Come il main (src/main/core/settings.ts): fonde le parti e toglie il consenso alla sonda di uno strumento nascosto. */
const merge = (s: Settings, p: Partial<Settings>): Settings => {
  const next = { ...s, ...p, copilot: { ...s.copilot, ...p.copilot }, scout: { ...s.scout, ...p.scout } }
  return { ...next, cursorProbe: next.cursorProbe && !next.hiddenTools.includes('cursor') }
}

async function open(patch: Partial<Settings> = {}) {
  const { api } = fakeApi()
  let current = settings(patch)
  api.getSettings.mockResolvedValue(current)
  api.getInventory.mockResolvedValue(smallInventory())
  api.updateSettings.mockImplementation(async (p) => (current = merge(current, p)))
  await mount(<App />)
  await click(button('Impostazioni', document.querySelector<HTMLElement>('nav.side')!))
  expect(api.updateSettings).not.toHaveBeenCalled()
  return api
}

const page = () => document.querySelector<HTMLElement>('.settings')!
const tools = () => document.querySelector<HTMLElement>('.tool-choices')!
const probe = (name: string) => checkbox(`Abilita la sonda delle skill di ${name}`, tools())
const probes = () => [...tools().querySelectorAll('.tool-probe label')].map((l) => text(l).replace('Abilita la sonda delle skill di ', ''))

describe('impostazioni', () => {
  beforeAll(() => setLang('it'))

  it.each([
    ['OpenCode', 'openCodeProbe', 'può eseguire i plugin globali e del progetto con i tuoi permessi'],
    ['Cursor', 'cursorProbe', 'può aprire sessioni senza altre conferme'],
    ['GitHub Copilot', 'copilotProbe', 'può avviare GitHub Copilot CLI in tutti i progetti senza altre conferme'],
    ['Antigravity', 'antigravityProbe', 'può aprire una sessione locale di Antigravity in ogni progetto senza altre conferme']
  ] as const)('la sonda di %s parte spenta, dice cosa avvia e si accende da sola', async (name, key, warning) => {
    const api = await open()
    expect(probe(name).checked).toBe(false)
    expect(text(document.getElementById(probe(name).getAttribute('aria-describedby')!)!)).toContain(warning)
    await click(probe(name))
    expect(api.updateSettings.mock.calls).toEqual([[{ [key]: true }]])
    expect(['OpenCode', 'Cursor', 'GitHub Copilot', 'Antigravity'].filter((n) => probe(n).checked)).toEqual([name])
    // Accendere il consenso non avvia ancora niente.
    expect(api.probeSkills).not.toHaveBeenCalled()
  })

  it('nascondere uno strumento toglie la sua sonda, e rimostrandolo il consenso è da ridare', async () => {
    const api = await open({ hiddenTools: ['orca'], cursorProbe: true, openCodeProbe: true })
    expect(probe('Cursor').checked).toBe(true)
    await click(checkbox(/^Cursor/, tools()))
    expect(checkbox(/^Cursor/, tools()).checked).toBe(false)
    expect(probes()).toEqual(['OpenCode', 'GitHub Copilot', 'Antigravity'])
    await click(checkbox(/^Cursor/, tools()))
    // Orca era già nascosto e resta tale.
    expect(api.updateSettings.mock.calls).toEqual([[{ hiddenTools: ['orca', 'cursor'] }], [{ hiddenTools: ['orca'] }]])
    expect(checkbox(/^Orca/, tools()).checked).toBe(false)
    expect(probe('Cursor').checked).toBe(false)
    expect(probe('OpenCode').checked).toBe(true)
  })

  it('due strumenti nascosti di seguito restano nascosti entrambi, anche se il main risponde tardi', async () => {
    const api = await open({ hiddenTools: [] })
    const answers: (() => void)[] = []
    let current = settings({ hiddenTools: [] })
    // Come il main: salva subito, risponde quando la scansione in corso finisce, con lo stato di quel momento.
    api.updateSettings.mockImplementation((p) => {
      current = merge(current, p)
      return new Promise((done) => answers.push(() => done(current)))
    })
    await click(checkbox(/^Cursor/, tools()))
    await click(checkbox(/^OpenCode/, tools()))
    expect(api.updateSettings.mock.calls).toEqual([[{ hiddenTools: ['cursor'] }], [{ hiddenTools: ['cursor', 'opencode'] }]])
    await act(async () => answers.forEach((a) => a()))
    expect(checkbox(/^Cursor/, tools()).checked).toBe(false)
    expect(checkbox(/^OpenCode/, tools()).checked).toBe(false)
  })

  it('un campo mostra il valore salvato davvero, e svuotarlo non salva zero', async () => {
    const api = await open({ scanIntervalMin: 30 })
    const every = () => [...page().querySelectorAll('label')].find((l) => text(l).startsWith('Ri-scansione ogni'))!.querySelector('input')!
    api.updateSettings.mockImplementation(async (p) => settings({ ...p, scanIntervalMin: 5 }))
    await typeAndLeave(every(), '1')
    expect(api.updateSettings.mock.calls).toEqual([[{ scanIntervalMin: 1 }]])
    expect(every().value).toBe('5')
    await typeAndLeave(every(), '')
    expect(every().value).toBe('5')
    // Uscire senza aver cambiato niente non salva.
    await typeAndLeave(every(), '5')
    expect(api.updateSettings).toHaveBeenCalledOnce()
  })

  it('svuotare il percorso dell’archivio torna a quello predefinito', async () => {
    const api = await open({ ssotPath: '/finto/altrove' })
    const root = () => [...page().querySelectorAll('label')].find((l) => text(l).startsWith('Repository centrale'))!.querySelector('input')!
    api.updateSettings.mockImplementation(async () => settings({ ssotPath: '/finto/polycontext' }))
    await typeAndLeave(root(), '')
    expect(api.updateSettings.mock.calls).toEqual([[{ ssotPath: '' }]])
    expect(root().value).toBe('/finto/polycontext')
  })

  it('l’applicazione automatica manda solo la sua chiave: motore e modello scelti nella chat restano', async () => {
    const api = await open({ copilot: { engine: 'codex', model: 'modello-finto', effort: null, autoApply: true } })
    const auto = () => checkbox('Applica senza chiedere i piani a basso rischio', page())
    expect(auto().checked).toBe(true)
    await click(auto())
    expect(api.updateSettings.mock.calls).toEqual([[{ copilot: { autoApply: false } }]])
    expect(auto().checked).toBe(false)
    expect(text(page())).toContain('Codex · modello-finto')
  })

  it('le cartelle dei progetti si aggiungono e si tolgono una alla volta; annullare la scelta non salva', async () => {
    const api = await open({ projectRoots: ['/finto/repos', '/finto/altri'] })
    const roots = () => [...page().querySelectorAll('.rootlist code')].map(text)
    await click(button('+ Aggiungi cartella…', page()))
    expect(api.pickFolders).toHaveBeenCalledOnce()
    expect(api.updateSettings).not.toHaveBeenCalled()
    api.pickFolders.mockResolvedValue(['/finto/nuovi'])
    await click(button('+ Aggiungi cartella…', page()))
    expect(roots()).toEqual(['/finto/repos', '/finto/altri', '/finto/nuovi'])
    await click(buttons('Rimuovi', page())[0])
    expect(roots()).toEqual(['/finto/altri', '/finto/nuovi'])
    expect(api.updateSettings.mock.calls).toEqual([
      [{ projectRoots: ['/finto/repos', '/finto/altri', '/finto/nuovi'] }],
      [{ projectRoots: ['/finto/altri', '/finto/nuovi'] }]
    ])
  })
})

it('applica la guida solo dopo la conferma in anteprima', async () => {
  const api = await open()
  api.planAgentGuide.mockResolvedValue(plan({ kind: 'edit', actions: [action('guida', { op: 'edit', backup: true })] }))
  await click(button('Anteprima installazione…', page()))
  expect(api.planAgentGuide).toHaveBeenCalledWith(false)
  expect(api.applyPlan).not.toHaveBeenCalled()
  await click(button('Annulla', document.querySelector<HTMLElement>('.modal')!))
  const guide = checkbox('Guida globale per skill, plugin e server MCP', page())
  expect(guide.checked).toBe(true)
  await click(guide)
  expect(api.planAgentGuide).toHaveBeenCalledWith(true)
  expect(api.applyPlan).not.toHaveBeenCalled()
  await click(document.querySelector<HTMLButtonElement>('.modal .btn.primary')!)
  expect(api.applyPlan).toHaveBeenCalledWith('piano', ['guida'])
  expect(api.updateSettings).toHaveBeenCalledWith({ agentGuide: false, agentGuideStatus: 'ready' })
  expect(guide.checked).toBe(false)
  expect(text(page())).toContain('Apri una nuova sessione')
})
