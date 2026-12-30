// @vitest-environment happy-dom
// Ogni vista principale si monta con un inventario vuoto e con uno piccolo, in italiano e in inglese.
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { App as AppType } from '../../src/renderer/src/App'
import type { Lang } from '../../src/shared/i18n'
import { emptyInventory, settings, smallInventory } from './fixtures'
import { button, click, fakeApi, mount, text } from './helpers'

/** Voci da cliccare per arrivare alla vista, e un testo che è solo suo. */
const VIEWS: { name: string; open: [string, string][]; shows: [string, string] }[] = [
  { name: 'Agenti', open: [['Agenti', 'Agents']], shows: ['Cosa ha ogni agente', 'What each agent has'] },
  { name: 'Elementi', open: [['Elementi', 'Items']], shows: ['Tutti i tipi', 'All types'] },
  { name: 'Archivio e backup', open: [['Elementi', 'Items'], ['Archivio e backup', 'Library and backups']], shows: ['Da adottare', 'To adopt'] },
  { name: 'Progetti', open: [['Progetti', 'Projects']], shows: ['Default per l\'utente', 'User defaults'] },
  { name: 'Sonda · Skill', open: [['Sonda', 'Probe']], shows: ['Sonda i progetti visibili', 'Probe visible projects'] },
  { name: 'Sonda · Server MCP', open: [['Sonda', 'Probe'], ['Server MCP', 'MCP servers']], shows: ['Come funziona la misurazione', 'How measurement works'] },
  { name: 'Valutatore di skill', open: [['Valutatore di skill', 'Skill evaluator']], shows: ['Come funziona', 'How it works'] },
  { name: 'Impostazioni', open: [['Impostazioni', 'Settings']], shows: ['Cartelle dei progetti', 'Project folders'] }
]

describe.each(['it', 'en'] as Lang[])('viste in %s', (lang) => {
  const n = lang === 'it' ? 0 : 1
  let App: typeof AppType

  // I testi a livello di modulo si fissano al caricamento: la lingua va impostata prima di importare la UI.
  beforeAll(async () => {
    vi.resetModules()
    ;(await import('../../src/shared/i18n')).setLang(lang)
    App = (await import('../../src/renderer/src/App')).App
  })

  async function app(inventory = smallInventory(), onboarded = true) {
    const { api } = fakeApi()
    api.getSettings.mockResolvedValue(settings({ onboarded }))
    api.getInventory.mockResolvedValue(inventory)
    await mount(<App />)
    return api
  }

  describe.each([['vuoto', emptyInventory], ['piccolo', smallInventory]] as const)('inventario %s', (_, inventory) => {
    it.each(VIEWS)('$name', async ({ open, shows }) => {
      await app(inventory())
      // La prima voce è nel menu a sinistra, la seconda nelle schede della pagina.
      for (const [i, label] of open.entries()) {
        await click(button(label[n], document.querySelector<HTMLElement>(i ? '.check-tabs' : 'nav.side')!))
      }
      expect(text(document.querySelector('main')!)).toContain(shows[n])
    })
  })

  it('primo avvio', async () => {
    await app(emptyInventory(), false)
    expect(text()).toContain(['Benvenuto in PolyContext', 'Welcome to PolyContext'][n])
  })

  it('aprire l’app non scarica, non installa e non applica niente', async () => {
    const api = await app()
    for (const f of [api.downloadUpdate, api.installUpdate, api.applyPlan, api.copilotApplyPlan, api.copilotRunScript, api.profileMcp, api.probeSkills])
      expect(f).not.toHaveBeenCalled()
  })
})
