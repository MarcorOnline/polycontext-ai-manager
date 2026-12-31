// @vitest-environment happy-dom
// Plugin installati su ogni agente nella vista Agenti: il gesto vale per il plugin intero e passa dall'anteprima, in archivio
// c'è una voce sola per plugin, e quelli che ha un agente solo si propongono senza insistere.
import { act } from 'react'
import { beforeAll, describe, expect, it } from 'vitest'
import { App } from '../../src/renderer/src/App'
import { setLang } from '../../src/shared/i18n'
import type { Instance, Inventory, ManagedPluginStatus, PluginAlignment, PluginSupport } from '../../src/shared/types'
import { emptyInventory, settings } from './fixtures'
import { action, button, buttons, click, fakeApi, mount, plan, text } from './helpers'

const inst = (id: string, kind: Instance['kind'], name: string, plugin: string, app: 'claude' | 'codex', status: PluginSupport['status']): Instance => ({
  id, kind, name, locationId: app, path: `/finto/${id}`, realPath: `/finto/${id}`, linked: false, contentHash: id.repeat(8), enabled: true,
  ...(kind === 'plugin' ? {} : { source: `plugin:${plugin}` }), support: { status }
})
/** atlante: solo in Claude, con una versione per Codex. duo: in tutti e due. */
const inventory = (): Inventory => ({
  ...emptyInventory(),
  locations: [
    { id: 'claude', label: 'Claude · utente', level: 'user', path: '/finto/claude', consumers: ['claude'], readonly: false },
    { id: 'codex', label: 'Codex · utente', level: 'user', path: '/finto/codex', consumers: ['codex'], readonly: false }
  ],
  instances: [
    inst('a', 'plugin', 'atlante@negozio', '', 'claude', 'declared'),
    inst('b', 'skill', 'mappe', 'atlante@negozio', 'claude', 'declared'),
    inst('c', 'mcp', 'coordinate', 'atlante@negozio', 'claude', 'declared'),
    inst('d', 'plugin', 'duo@negozio', '', 'claude', 'installed'),
    inst('e', 'skill', 'coppia', 'duo@negozio', 'claude', 'installed'),
    inst('f', 'plugin', 'duo@negozio', '', 'codex', 'installed'),
    inst('g', 'skill', 'coppia', 'duo@negozio', 'codex', 'installed')
  ]
})
const entry = (patch: Partial<ManagedPluginStatus> = {}): ManagedPluginStatus => ({
  key: 'plugin:duo@negozio', id: 'duo@negozio', name: 'duo', state: 'ok', notes: [],
  agents: [{ app: 'claude', installed: true, enabled: true, version: '1.0.0' }, { app: 'codex', installed: true, enabled: true, version: '1.0.0' }], ...patch
})
const align = (patch: Partial<PluginAlignment> = {}): PluginAlignment => ({
  id: 'align|atlante@negozio', plugin: 'atlante@negozio', name: 'atlante', from: 'claude', to: 'codex', compatible: false, tokens: 42, mirrored: [],
  loads: { skills: ['mappe'], commands: [], agents: [], hooks: ['SessionStart'], servers: ['coordinate'] }, ...patch
})

async function open(plugins?: ManagedPluginStatus[], aligned: PluginAlignment[] = []) {
  const { api } = fakeApi()
  api.getSettings.mockResolvedValue(settings())
  api.getInventory.mockResolvedValue(inventory())
  api.getSyncStatus.mockResolvedValue({ ssotPath: '/finto/polycontext', ssotExists: true, git: true, watching: false, items: [], fileLinkMode: 'symlink', busy: false, repos: [], ...(plugins ? { plugins } : {}) })
  api.getSuggestions.mockResolvedValue({ computedAt: '', rules: { file: '', exists: false, rules: [], builtin: true }, byRepo: {}, user: [], align: aligned, stuck: {} })
  await mount(<App />)
  await click(button('Agenti', document.querySelector<HTMLElement>('nav.side')!))
  return api
}
const tiles = (scope: string) => [...document.querySelectorAll<HTMLElement>(`${scope} .inv-package`)]
const tile = (name: string, scope: string) => tiles(scope).find((b) => b.querySelector('span')!.firstChild!.textContent === name)!
async function fire(el: Element, type: string) {
  const e = new Event(type, { bubbles: true, cancelable: true })
  Object.assign(e, { dataTransfer: { setData: () => undefined, effectAllowed: '', dropEffect: '' } })
  await act(async () => void el.dispatchEvent(e))
}
const library = () => document.querySelector('#inv-library')!

describe('plugin su ogni agente', () => {
  beforeAll(() => setLang('it'))

  it.each(['mappe', 'coordinate'])('trascinare %s vale per il plugin intero e apre sempre l’anteprima', async (name) => {
    const api = await open()
    api.planShare.mockResolvedValue(plan({ kind: 'plugin', warnings: ['Applicare avvia Codex'], actions: [action('uno', { op: 'install', detail: 'Installa atlante anche in Codex', preview: 'Comandi:\n  codex plugin add atlante@negozio' }), action('due', { op: 'retire', detail: 'Copia nel progetto', optional: true })] }))
    await fire(tile(name, '.inv-agent.claude'), 'dragstart')
    expect(text(library())).toContain('atlante · Rilascia per installarlo anche in Codex')
    expect(text(library())).toContain('Vale per il plugin intero')
    await fire(library(), 'drop')
    expect(api.applyPlan).not.toHaveBeenCalled()
    const modal = document.querySelector<HTMLElement>('.modal')!
    expect(text(modal)).toContain('Applicare avvia Codex')
    expect(modal.querySelector<HTMLDetailsElement>('details.plan-preview')!.open).toBe(true)
    expect(text(modal)).toContain('codex plugin add atlante@negozio')
    expect([...modal.querySelectorAll<HTMLInputElement>('input[type=checkbox]')].map((c) => c.checked)).toEqual([true, false])
  })

  it('se è già in tutti e due dice che Poly se lo segna e basta', async () => {
    await open()
    await fire(tile('coppia', '.inv-agent.claude'), 'dragstart')
    expect(text(library())).toContain('duo · Rilascia per tenerlo su Claude e Codex')
  })

  it('in archivio c’è una voce sola, con la tecnica, le versioni e cosa porta', async () => {
    const api = await open([entry({ state: 'missing', notes: ['Scrivi /hooks in Codex.'], agents: [{ app: 'claude', installed: true, enabled: true, version: '1.0.0' }, { app: 'codex', installed: false }] })])
    expect(tiles('#inv-library')).toHaveLength(1)
    expect(tiles('.inv-agent.codex')).toHaveLength(0)
    const t = tile('duo', '#inv-library')
    expect(text(t)).toContain('Su ogni agente, ma manca in Codex')
    expect(t.getAttribute('draggable')).toBe('false')
    await click(t)
    const info = document.querySelector<HTMLElement>('.inv-info')!
    for (const s of ['Poly non ne tiene copie', 'Claude 1.0.0', 'Codex manca', 'Scrivi /hooks in Codex.', 'Skill (1) · coppia']) expect(text(info)).toContain(s)
    await click(button('Installa dove manca…', info))
    expect(api.planPlugin).toHaveBeenCalledWith('duo@negozio')
    await click(button('Annulla'))
    await click(button('Smetti di gestire…', info))
    expect(api.planUnmanage).toHaveBeenCalledWith(['plugin:duo@negozio'])
  })

  it('propone quelli che ha un agente solo, con il peso, e «Va bene così» li mette via', async () => {
    const api = await open(undefined, [align(), align({ id: 'align|x@negozio', plugin: 'x@negozio', name: 'xilo', mirrored: ['bozze'], compatible: true }), align({ id: 'align|y@negozio', name: 'yucca', ignored: true })])
    const box = document.querySelector<HTMLElement>('.inv-align')!
    expect(text(box.querySelector('summary')!)).toBe('Plugin presenti in un agente solo (2)')
    expect(text(box)).toContain('atlante · è in Claude ma non in Codex')
    expect(text(box)).toContain('1 skill · hook SessionStart · 1 server MCP · ~42 token in più a sessione in Codex')
    expect(text(box)).toContain('Il mirroring di bozze finisce solo a installazione verificata')
    expect(text(box)).not.toContain('yucca')
    await click(button('Installa atlante anche in Codex', box))
    expect(api.planPlugin).toHaveBeenCalledWith('atlante@negozio')
    await click(button('Va bene così · atlante', box))
    expect(api.ignoreSuggestion).toHaveBeenCalledWith('align|atlante@negozio', true)
    await click(button('Mostra 1 lasciati così', box))
    await click(button('Proponi di nuovo · yucca', box))
    expect(api.ignoreSuggestion).toHaveBeenCalledWith('align|y@negozio', false)
  })

  it('senza plugin da allineare il riquadro non c’è', async () => {
    await open()
    expect(document.querySelector('.inv-align')).toBeNull()
    expect(buttons('Va bene così')).toHaveLength(0)
  })
})
