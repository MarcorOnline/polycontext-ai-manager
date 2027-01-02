// @vitest-environment happy-dom
// Cestino e tasto destro: in ogni vista aprono la stessa anteprima, e dove Poly non può eliminare il menu dice perché.
import { act } from 'react'
import { beforeAll, describe, expect, it } from 'vitest'
import { App } from '../../src/renderer/src/App'
import { setLang } from '../../src/shared/i18n'
import type { Instance, Inventory } from '../../src/shared/types'
import { emptyInventory, settings } from './fixtures'
import { action, button, click, fakeApi, mount, plan, text } from './helpers'

const inst = (id: string, kind: Instance['kind'], name: string, locationId: string, patch: Partial<Instance> = {}): Instance => ({
  id, kind, name, locationId, path: `/finto/${id}`, realPath: `/finto/${id}`, linked: false, contentHash: id.repeat(8), enabled: true, ...patch
})
const entity = (kind: Instance['kind'], name: string, ids: string[]) => ({ key: `${kind}:${name}`, kind, name, apps: ['claude' as const], instanceIds: ids, status: 'ok' as const })
const inventory = (): Inventory => ({
  ...emptyInventory(),
  locations: [
    { id: 'claude', label: 'Claude · utente', level: 'user', path: '/finto/claude', consumers: ['claude'], readonly: false },
    { id: 'user:claude:mcp:x', label: 'Claude · MCP', level: 'user', path: '/finto/.claude.json', consumers: ['claude'], readonly: false },
    { id: 'progetto', label: '.claude/skills', level: 'project', path: '/finto/repo', consumers: ['claude'], readonly: false, project: '/finto/repo' }
  ],
  instances: [
    inst('a', 'skill', 'bozza', 'claude'),
    inst('b', 'skill', 'mappe', 'claude', { source: 'plugin:atlante@negozio' }),
    inst('c', 'skill', 'nuvola', 'claude', { source: 'claude.ai', synced: true }),
    inst('d', 'mcp', 'meteo', 'user:claude:mcp:x', { mcpConfigHash: 'h', mcp: { name: 'meteo', transport: 'stdio', command: 'node' } }),
    inst('e', 'skill', 'bozza', 'progetto'),
    inst('f', 'instructions', 'CLAUDE.md', 'claude')
  ],
  entities: [entity('skill', 'bozza', ['a', 'e']), entity('skill', 'mappe', ['b']), entity('skill', 'nuvola', ['c']), entity('mcp', 'meteo', ['d']), entity('instructions', 'CLAUDE.md', ['f'])],
  projects: [{ path: '/finto/repo', name: 'repo', root: '/finto', isGit: true, markers: [], locationIds: ['progetto'], overrides: [] }]
})

async function open(view: string) {
  const { api } = fakeApi()
  api.getSettings.mockResolvedValue(settings())
  api.getInventory.mockResolvedValue(inventory())
  api.getSyncStatus.mockResolvedValue({ ssotPath: '/finto/polycontext', ssotExists: true, git: true, watching: false, items: [], fileLinkMode: 'symlink', busy: false, repos: [] })
  api.planDelete.mockResolvedValue(plan({ kind: 'delete', actions: [action('uno', { op: 'delete', detail: 'Elimina la cartella ~/finta' })] }))
  await mount(<App />)
  await click(button(view, document.querySelector<HTMLElement>('nav.side')!))
  return api
}
const row = (name: string) => [...document.querySelectorAll<HTMLElement>('tr.trow')].find((r) => text(r.querySelector('.name')!).includes(name))!
const tile = (name: string) => [...document.querySelectorAll<HTMLElement>('.inv-item')].find((r) => text(r.querySelector('.inv-package')!).includes(name))!
const trash = (el: HTMLElement) => el.querySelector<HTMLButtonElement>('.trash')
async function rightClick(el: Element) {
  const e = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
  await act(async () => void el.dispatchEvent(e))
  return e
}

describe('elimina', () => {
  beforeAll(() => setLang('it'))

  it('in Elementi il cestino apre l’anteprima senza aprire la riga, e niente parte prima della conferma', async () => {
    const api = await open('Elementi')
    await click(trash(row('bozza'))!)
    expect(api.planDelete).toHaveBeenCalledWith({ key: 'skill:bozza' })
    expect(row('bozza').classList.contains('open')).toBe(false)
    expect(api.applyPlan).not.toHaveBeenCalled()
    expect(text(document.querySelector('.modal')!)).toContain('la cartella ~/finta')
    await click(button('Applica 1 operazione'))
    expect(api.applyPlan).toHaveBeenCalledWith(expect.any(String), ['uno'])
    expect(api.scanNow).toHaveBeenCalled()
  })

  it('nel dettaglio si elimina una copia sola', async () => {
    const api = await open('Elementi')
    await click(row('bozza').querySelector('.inv-name')!)
    await click(document.querySelectorAll<HTMLElement>('tr.detail .trash')[1])
    expect(api.planDelete).toHaveBeenCalledWith({ instances: ['e'] })
  })

  it('il tasto destro chiede con il menu, e se si chiude non succede niente', async () => {
    const api = await open('Elementi')
    api.deleteMenu.mockResolvedValueOnce(false)
    expect((await rightClick(row('bozza'))).defaultPrevented).toBe(true)
    expect(api.deleteMenu).toHaveBeenCalledWith('Elimina bozza…', true)
    expect(api.planDelete).not.toHaveBeenCalled()
    await rightClick(row('mappe'))
    expect(api.deleteMenu).toHaveBeenLastCalledWith('Disinstalla il plugin atlante…', true)
    expect(api.planDelete).toHaveBeenCalledWith({ key: 'skill:mappe' })
  })

  it('dove non si può il cestino manca e il menu dice perché', async () => {
    const api = await open('Elementi')
    api.deleteMenu.mockResolvedValue(false)
    expect(trash(row('nuvola'))).toBeNull()
    await rightClick(row('nuvola'))
    expect(api.deleteMenu).toHaveBeenCalledWith(expect.stringContaining('claude.ai'), false)
    expect(trash(row('CLAUDE.md'))).toBeNull()
    expect((await rightClick(row('CLAUDE.md'))).defaultPrevented).toBe(false)
  })

  it('in Agenti dalla scheda si elimina ciò che carica quell’agente', async () => {
    const api = await open('Agenti')
    await click(trash(tile('bozza'))!)
    expect(api.planDelete).toHaveBeenCalledWith({ instances: ['a'] })
    await click(button('Annulla', document.querySelector<HTMLElement>('.modal')!))
    await rightClick(tile('meteo').querySelector('.inv-package')!)
    expect(api.planDelete).toHaveBeenLastCalledWith({ instances: ['d'] })
  })
})
