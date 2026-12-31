// @vitest-environment happy-dom
// Mirroring nella vista Agenti e in Elementi: si trascina una skill installata in archivio e parte subito, i file locali passano
// dall'anteprima, e le tre provenienze (locale, installata, in mirroring) si distinguono.
import { act } from 'react'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/src/App'
import { setLang } from '../../src/shared/i18n'
import type { Inventory, SyncStatus } from '../../src/shared/types'
import { emptyInventory, settings, smallInventory } from './fixtures'
import { action, button, buttons, click, fakeApi, mount, plan, text } from './helpers'

const skill = (id: string, name: string, patch: Partial<Inventory['instances'][number]>) => ({
  id, kind: 'skill' as const, name, locationId: 'claude', path: `/finto/${id}`, realPath: `/finto/${id}`, linked: false, contentHash: id.repeat(8), enabled: true, ...patch
})

/** Claude: due skill di un plugin, una di claude.ai e una locale. Codex: una skill con lo stesso nome della seconda. */
const inventory = (): Inventory => {
  const instances = [
    skill('a', 'bozze', { source: 'plugin:officina@negozio' }),
    skill('b', 'listino', { source: 'plugin:officina@negozio' }),
    skill('c', 'verbali', { source: 'claude.ai', synced: true }),
    skill('d', 'mie-note', {}),
    skill('e', 'listino', { locationId: 'codex' }),
    skill('f', 'rilievi', { source: 'plugin:officina@negozio' })
  ]
  return {
    ...emptyInventory(),
    locations: [
      { id: 'claude', label: 'Claude · utente', level: 'user', path: '/finto/claude', consumers: ['claude'], readonly: false },
      { id: 'codex', label: 'Codex · utente', level: 'user', path: '/finto/codex', consumers: ['codex'], readonly: false },
      { id: 'user:agents:skills', label: '~/.agents/skills', level: 'user', path: '/finto/agents', consumers: ['codex', 'orca-codex', 'cursor'], readonly: false }
    ],
    instances,
    entities: ['bozze', 'listino', 'verbali', 'mie-note', 'rilievi'].map((name) => {
      const own = instances.filter((i) => i.name === name)
      return { key: `skill:${name}`, kind: 'skill' as const, name, status: 'ok' as const, apps: [...new Set(own.map((i) => i.locationId as 'claude' | 'codex'))], instanceIds: own.map((i) => i.id) }
    }),
    projects: smallInventory().projects
  }
}

const mirrored: SyncStatus['items'][number] = {
  key: 'skill:bozze', kind: 'skill', name: 'bozze', ssotPath: '/finto/polycontext/skills/bozze', ssotMissing: false, duplicates: [], default: 'on',
  destinations: ['agents'], targets: [{ target: 'agents', path: '/finto/agents/bozze', state: 'ok' }],
  mirror: { from: 'claude', source: 'plugin:officina@negozio', label: 'officina', path: '/finto/a', note: 'hook del plugin esclusi' }
}

async function open(view: 'Agenti' | 'Elementi', items: SyncStatus['items'] = [], inv = inventory()) {
  const { api } = fakeApi()
  api.getSettings.mockResolvedValue(settings())
  api.getInventory.mockResolvedValue(inv)
  api.getSyncStatus.mockResolvedValue({ ssotPath: '/finto/polycontext', ssotExists: true, git: true, watching: false, items, fileLinkMode: 'symlink', busy: false, repos: [] })
  api.applyPlan.mockResolvedValue({ applied: 2, skipped: [], failed: [], committed: true })
  await mount(<App />)
  await click(button(view, document.querySelector<HTMLElement>('nav.side')!))
  return api
}

const tile = (name: string, scope = '.inv-agent.claude') =>
  [...document.querySelectorAll<HTMLElement>(`${scope} .inv-package`)].find((b) => b.querySelector('span')!.firstChild!.textContent === name)!

async function fire(el: Element, type: string) {
  const e = new Event(type, { bubbles: true, cancelable: true })
  Object.assign(e, { dataTransfer: { setData: () => undefined, effectAllowed: '', dropEffect: '' } })
  await act(async () => void el.dispatchEvent(e))
}
const library = () => document.querySelector('#inv-library')!
const mirrorPlan = (patch = {}) => plan({ kind: 'adopt', mirror: true, actions: [action('uno', { op: 'adopt', itemKey: 'skill:bozze' }), action('due', { itemKey: 'skill:bozze' })], ...patch })

describe('mirroring', () => {
  beforeAll(() => setLang('it'))

  it('trascinare una skill installata la porta in archivio subito, senza anteprima', async () => {
    const api = await open('Agenti')
    api.planShare.mockResolvedValue(mirrorPlan())
    await fire(tile('bozze'), 'dragstart')
    expect(text(library())).toContain('Resta in Claude. Arriva subito anche a Codex, Orca · Codex, Cursor.')
    await fire(library(), 'drop')
    expect(api.planShare).toHaveBeenCalledWith('claude', 'a', undefined)
    expect(api.applyPlan).toHaveBeenCalledWith('piano', ['uno', 'due'])
    expect(api.scanNow).toHaveBeenCalled()
    expect(document.querySelector('.modal')).toBeNull()
    expect(text(document.querySelector('[role=status].inv-done')!)).toContain('bozze · in archivio, in mirroring')
  })

  it('con un avviso, o per un file locale, prima si vede l’anteprima', async () => {
    const api = await open('Agenti')
    api.planShare.mockResolvedValueOnce(mirrorPlan({ warnings: ['officina esiste anche per Codex'] }))
    await fire(tile('bozze'), 'dragstart')
    await fire(library(), 'drop')
    expect(text(document.querySelector('.modal')!)).toContain('officina esiste anche per Codex')
    expect(api.applyPlan).not.toHaveBeenCalled()
    await click(button('Annulla', document.querySelector<HTMLElement>('.modal')!))

    api.planShare.mockResolvedValueOnce(plan({ kind: 'adopt', actions: [action('sposta', { op: 'adopt' })] }))
    await fire(tile('mie-note'), 'dragstart')
    expect(text(library())).toContain('Rilascia per spostarlo in archivio')
    await fire(library(), 'drop')
    expect(document.querySelector('.modal')).not.toBeNull()
    expect(api.applyPlan).not.toHaveBeenCalled()
  })

  it('un errore del motore si legge e non si perde', async () => {
    const api = await open('Agenti')
    api.planShare.mockResolvedValue(mirrorPlan())
    api.applyPlan.mockResolvedValue({ applied: 1, skipped: [], failed: [{ id: 'due', error: 'cartella occupata' }], committed: false })
    await fire(tile('bozze'), 'dragstart')
    await fire(library(), 'drop')
    expect(text(document.querySelector('main')!)).toContain('cartella occupata')
    expect(text(document.querySelector('.inv-done')!)).toBe('')
  })

  it('distingue locali, installate e in mirroring, e da una skill porta tutte quelle del plugin', async () => {
    const api = await open('Agenti')
    expect(tile('mie-note').className).toContain('local')
    expect(tile('verbali').className).toContain('installed')
    expect(text(tile('verbali'))).toContain('claude.ai')
    expect(text(tile('bozze'))).toContain('officina')
    // Codex ha già una skill con quel nome: resta dov'è.
    expect(tile('listino').getAttribute('draggable')).toBe('false')
    api.planShare.mockResolvedValue(mirrorPlan())
    await click(tile('bozze'))
    await click(button('Tutte le 2 skill di officina'))
    expect(api.planShare).toHaveBeenCalledWith('claude', ['a', 'f'], undefined)
  })

  it('in archivio la skill in mirroring dice da dove viene, e si toglie senza anteprima', async () => {
    const api = await open('Agenti', [mirrored])
    expect(tile('bozze')).toBeUndefined()
    const shown = tile('bozze', '#inv-library')
    expect(shown.className).toContain('mirror')
    expect(text(shown)).toContain('In mirroring da Claude · officina')
    expect(text(library())).toContain('1 in mirroring')
    await click(shown)
    expect(text(document.querySelector('.inv-info')!)).toContain('l’originale resta in Claude')
    api.planUnmanage.mockResolvedValue(plan({ kind: 'unmanage', mirror: true, actions: [action('togli', { op: 'unmanage', itemKey: 'skill:bozze' })] }))
    await click(button('Togli dall’archivio'))
    expect(api.planUnmanage).toHaveBeenCalledWith(['skill:bozze'])
    expect(api.applyPlan).toHaveBeenCalledWith('piano', ['togli'])
  })

  it('Poly Bridge per un solo progetto sta in un pannello, con le direzioni disponibili', async () => {
    // happy-dom non ha i popover.
    HTMLElement.prototype.hidePopover = vi.fn()
    const api = await open('Agenti')
    expect(document.querySelector('#project-bridge')).toBeNull()
    await click(button('Nuovo progetto'))
    await click([...document.querySelectorAll<HTMLElement>('.inv-pop [role=option]')][1])
    api.planReferences.mockResolvedValue(plan({ referenceRepo: '/finto/repos/demo', actions: [action('collega')] }))
    await click(button('Collega · Claude → Codex'))
    expect(api.planReferences).toHaveBeenCalledWith('/finto/repos/demo', false, 'codex')
    expect(HTMLElement.prototype.hidePopover).toHaveBeenCalled()
    expect(document.querySelector('.modal')).not.toBeNull()
  })

  it('in Elementi il pallino dell’altro agente fa la stessa cosa, e l’originale è bloccato', async () => {
    const api = await open('Elementi', [mirrored])
    api.planShare.mockResolvedValue(mirrorPlan())
    await click(button(/^verbali · Codex.*Porta in archivio in mirroring/))
    expect(api.planShare).toHaveBeenLastCalledWith('claude', ['c'])
    await click(button(/^rilievi · Codex.*Porta in archivio in mirroring/))
    expect(api.planShare).toHaveBeenLastCalledWith('claude', 'f')
    expect(api.applyPlan).toHaveBeenCalledTimes(2)
    expect(buttons(/^bozze · Claude/)).toHaveLength(0)
    expect(text(document.querySelector('main')!)).toContain('in mirroring da officina')
  })

  it('il pallino di un plugin non toglie il mirroring di una skill omonima di un altro', async () => {
    const inv = inventory()
    const plugin = (id: string, name: string) => ({ ...skill(id, name + '@synced', { synced: true }), kind: 'plugin' as const })
    inv.instances = [
      ...['officina', 'bottega'].flatMap((p) => [plugin('p-' + p, p), skill('s-' + p, 'bozze', { source: `plugin:${p}@synced`, synced: true })])
    ]
    inv.entities = ['officina', 'bottega'].map((p) => ({ key: `plugin:${p}@synced`, kind: 'plugin' as const, name: `${p}@synced`, status: 'ok' as const, apps: ['claude' as const], instanceIds: ['p-' + p] }))
    const api = await open('Elementi', [{ ...mirrored, mirror: { ...mirrored.mirror!, source: 'plugin:officina@synced' } }], inv)
    expect(buttons(/^bottega@synced · Codex.*Togli dall’archivio/)).toHaveLength(0)
    await click(button(/^officina@synced · Codex.*Togli dall’archivio/))
    expect(api.planUnmanage).toHaveBeenCalledWith(['skill:bozze'])
  })
})
