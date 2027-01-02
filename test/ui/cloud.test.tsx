// @vitest-environment happy-dom
// «I tuoi PC»: cosa mostra ogni stato e quale azione parte da ogni pulsante. Nomi e repo inventati.
import { act } from 'react'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/src/App'
import { repoName } from '../../src/renderer/src/views/CloudView'
import type { CloudChange, CloudErrorCode, CloudState } from '../../src/shared/cloud'
import { setLang } from '../../src/shared/i18n'
import type { Settings } from '../../src/shared/types'
import { settings, smallInventory } from './fixtures'
import { action, button, buttons, checkbox, click, fakeApi, mount, plan, text, type } from './helpers'

const REPO = 'esempio/polycontext-library'
const state = (patch: Partial<CloudState> = {}): CloudState => ({ phase: 'off', git: true, pcName: 'Fisso', pcs: [], changes: [], skipped: [], repos: [], matched: [], synced: [], plugins: [], missingEnv: [], ...patch })
const linked = (patch: Partial<CloudState> = {}) => state({ phase: 'ready', repo: REPO, url: `https://github.com/${REPO}`, checkedAt: '2026-01-01T00:00:00Z', ...patch })
const change = (key: string, direction: CloudChange['direction'], patch: Partial<CloudChange> = {}): CloudChange => ({
  key, kind: key.split(':')[0] as CloudChange['kind'], title: key.split(':')[1] ?? key, direction, change: 'added', ...patch
})
const ready = { sync: { watch: true, autoRealign: true, notify: false } }

const side = () => document.querySelector<HTMLElement>('nav.side')!
const main = () => document.querySelector<HTMLElement>('main')!
const section = (title: string) => {
  const found = [...main().querySelectorAll<HTMLElement>('section')].filter((s) => text(s.querySelector('h2')!).startsWith(title))
  if (found.length !== 1) throw new Error(`Sezioni «${title}»: ${found.length}`)
  return found[0]
}
const dialog = () => document.querySelector<HTMLElement>('dialog')!

async function open(s: CloudState, patch: Partial<Settings> = ready) {
  const { api } = fakeApi()
  let current = settings(patch)
  api.getSettings.mockImplementation(async () => current)
  api.updateSettings.mockImplementation(async (p) => (current = { ...current, ...p, cloud: { ...current.cloud, ...p.cloud } }))
  api.getInventory.mockResolvedValue(smallInventory())
  for (const k of ['cloudState', 'cloudConnect', 'cloudConfirm', 'cloudDisconnect', 'cloudSync', 'cloudKeepMine', 'cloudHold', 'cloudExclude', 'cloudAllow', 'cloudRemoveRemote', 'cloudMapRepo'] as const)
    api[k].mockResolvedValue(s)
  let emit: (s: CloudState) => void = () => {}
  api.onCloud.mockImplementation((cb) => { emit = cb; return () => {} })
  await mount(<App />)
  await click(button(/^I tuoi PC/, side()))
  return { api, emit: (next: CloudState) => act(async () => emit(next)) }
}

beforeAll(() => setLang('it'))

describe('I tuoi PC: spento', () => {
  it('con l’accesso di gh crea e collega con un pulsante, senza mandare niente', async () => {
    const { api } = await open(state({ ghLogin: 'esempio' }))
    expect(text(main())).toContain('si può aprire il browser')
    api.cloudConnect.mockResolvedValue(linked({ phase: 'review', changes: [change('skill:ricette', 'push')] }))
    await click(button('Crea e collega'))
    expect(api.cloudConnect.mock.calls).toEqual([[{ repo: REPO, create: true, pcName: 'Fisso' }]])
    expect(api.cloudConfirm).not.toHaveBeenCalled()
    expect(text(main())).toContain('Niente è ancora stato mandato.')
  })

  it('«Ho già un archivio» usa lo stesso modulo e non crea', async () => {
    const { api } = await open(state({ ghLogin: 'esempio' }))
    await click(checkbox('Ho già un archivio su GitHub'))
    await click(button('Collega'))
    expect(api.cloudConnect.mock.calls).toEqual([[{ repo: REPO, create: false, pcName: 'Fisso' }]])
  })

  it('senza gh sono due passi, e il nome senza proprietario si ferma qui', async () => {
    const { api } = await open(state())
    await click(button(/Crea il repo su GitHub/))
    expect(api.cloudCreatePage).toHaveBeenCalledWith('polycontext-library')
    await click(button('Collega'))
    expect(api.cloudConnect).not.toHaveBeenCalled()
    const field = main().querySelector<HTMLInputElement>('input[type=text]')!
    expect(field.getAttribute('aria-invalid')).toBe('true')
    expect(text(main().querySelector('[role=alert]')!)).toContain('Manca il tuo nome utente GitHub')
    await type(field, `https://github.com/${REPO}/settings`)
    await click(button('Collega'))
    expect(api.cloudConnect).toHaveBeenCalledWith({ repo: REPO, create: false, pcName: 'Fisso' })
  })

  it('senza Git c’è solo il rimando per installarlo', async () => {
    await open(state({ git: false, error: { code: 'no-git', message: 'git' } }))
    expect(main().querySelector('a')!.href).toBe('https://git-scm.com/downloads')
    expect(main().querySelector('form')).toBeNull()
    expect(main().querySelectorAll('.callout')).toHaveLength(1)
  })

  it.each([
    [REPO, REPO],
    [`https://github.com/${REPO}.git`, REPO],
    [`git@github.com:${REPO}.git`, REPO],
    [` github.com/${REPO}/ `, REPO],
    ['polycontext-library', undefined],
    [`https://example.invalid/${REPO}`, undefined]
  ])('legge %s', (input, expected) => expect(repoName(input)).toBe(expected))
})

describe('I tuoi PC: revisione', () => {
  it('conferma con le esclusioni e dice il motivo di ciò che resta qui', async () => {
    const { api } = await open(linked({
      phase: 'review',
      changes: [change('skill:ricette', 'push'), change('skill:preventivi', 'push'), change('mcp:meteo', 'push'), change('skill:orto', 'pull'), change('skill:viaggi', 'conflict', { change: 'changed', remoteHash: 'r' })],
      skipped: [{ key: 'skill:bot', title: 'bot', reason: 'secret', details: ['SKILL.md, riga 12: token GitHub'] }]
    }))
    const page = text(main())
    for (const t of ['Niente è ancora stato mandato.', 'contenuti di lavoro o dei clienti', 'SKILL.md, riga 12: token GitHub']) expect(page).toContain(t)
    expect(text(section('In arrivo dagli altri PC'))).toContain('orto')
    expect(text(section('Diversi qui e su GitHub'))).toContain('viaggi')
    await click(checkbox('preventivi'))
    expect(text(main())).toContain('1 di 2')
    await click(button('Manda 2 elementi'))
    expect(api.cloudConfirm.mock.calls).toEqual([[['skill:preventivi']]])
  })

  it('tolte tutte le spunte si continua senza mandare', async () => {
    const { api } = await open(linked({ phase: 'review', changes: [change('skill:ricette', 'push'), change('skill:orto', 'push')] }))
    await click(button('Togli la spunta a tutti: Skill'))
    await click(button('Continua senza mandare'))
    expect(api.cloudConfirm.mock.calls).toEqual([[['skill:ricette', 'skill:orto']]])
  })

  it('su un PC nuovo installa dall’anteprima e poi chiude la revisione', async () => {
    const { api } = await open(linked({ phase: 'review', changes: [change('skill:orto', 'pull'), change('mcp:meteo', 'pull')] }))
    expect(buttons(/^Manda/)).toEqual([])
    api.planCloud.mockResolvedValue(plan({ id: 'p', kind: 'cloud', actions: [action('orto', { op: 'cloud' }), action('meteo', { op: 'cloud' })] }))
    await click(button('Installa su questo PC…'))
    expect(api.planCloud.mock.calls).toEqual([[['skill:orto', 'mcp:meteo']]])
    expect(api.applyPlan).not.toHaveBeenCalled()
    api.cloudState.mockResolvedValue(linked({ phase: 'review' }))
    api.cloudConfirm.mockResolvedValue(linked())
    await click(button('Applica 2 operazioni', dialog()))
    expect(api.applyPlan).toHaveBeenCalledWith('p', ['orto', 'meteo'])
    expect(api.cloudConfirm.mock.calls).toEqual([[[]]])
    expect(document.querySelector('dialog')).toBeNull()
    expect(text(main())).toContain('Tutto in ordine')
  })

  it('300 elementi: pochi in vista, tutti contati, con la ricerca', async () => {
    await open(linked({ phase: 'review', changes: Array.from({ length: 300 }, (_, i) => change(`skill:s${i}`, 'push')) }))
    const boxes = () => main().querySelectorAll('input[type=checkbox]').length
    expect(boxes()).toBe(30)
    button('Manda 300 elementi')
    await click(button('Mostra tutti (300)'))
    expect(boxes()).toBe(300)
    await type(main().querySelector<HTMLInputElement>('input[type=search]')!, 's299')
    expect(boxes()).toBe(1)
  })
})

describe('I tuoi PC: collegato', () => {
  it('niente da fare: uno stato breve e nessun contatore', async () => {
    const { api } = await open(linked())
    expect(text(section('Tutto in ordine'))).toContain('niente da decidere')
    button('I tuoi PC', side())
    await click(button('Controlla adesso'))
    expect(api.cloudSync).toHaveBeenCalledOnce()
  })

  it('conflitto: GitHub passa dall’anteprima, la mia si manda', async () => {
    const { api } = await open(linked({ changes: [change('skill:viaggi', 'conflict', { change: 'changed', remoteHash: 'r' })] }))
    api.planCloud.mockResolvedValue(plan({ kind: 'cloud', actions: [action('viaggi', { op: 'cloud' })] }))
    await click(button('Usa quella di GitHub viaggi'))
    expect(api.planCloud).toHaveBeenCalledWith(['skill:viaggi'])
    expect(text(dialog())).toContain('Novità dagli altri PC')
    await click(button('Annulla', dialog()))
    expect(document.querySelector('dialog')).toBeNull()
    await click(button('Tieni la mia viaggi'))
    expect(api.cloudKeepMine).toHaveBeenCalledWith(['skill:viaggi'])
    expect(api.applyPlan).not.toHaveBeenCalled()
  })

  it('un’eliminazione fatta altrove si propone, e un conflitto senza versione su GitHub lo dice', async () => {
    const { api } = await open(linked({ changes: [change('skill:orto', 'pull', { change: 'removed', auto: true }), change('mcp:meteo', 'conflict', { change: 'changed' })] }))
    expect(text(section('Da decidere'))).toContain('Cambiato qui, eliminato su un altro PC.')
    await click(button('Tieni qui orto'))
    expect(api.cloudKeepMine).toHaveBeenCalledWith(['skill:orto'])
    await click(button('Elimina anche qui orto'))
    expect(api.planCloud).toHaveBeenCalledWith(['skill:orto'])
    await click(button('Annulla', dialog()))
    await click(button('Tieni tutte le mie…'))
    expect(api.cloudKeepMine).toHaveBeenCalledOnce()
    await click(button('Tieni tutte le mie', dialog()))
    expect(api.cloudKeepMine).toHaveBeenLastCalledWith(['skill:orto', 'mcp:meteo'])
  })

  it('novità: le spunte valgono per anteprima e «Non ora»', async () => {
    const { api } = await open(linked({ changes: [change('skill:orto', 'pull'), change('skill:grafici', 'pull', { change: 'changed' }), change('skill:rinviata', 'pull', { held: true })] }))
    await click(checkbox('grafici'))
    await click(button('Non ora'))
    expect(api.cloudHold).toHaveBeenCalledWith(['skill:orto'], true)
    await click(button('Anteprima e installa (1)…'))
    expect(api.planCloud).toHaveBeenCalledWith(['skill:orto'])
    await click(button('Annulla', dialog()))
    await click(button('Riproponi rinviata'))
    expect(api.cloudHold).toHaveBeenLastCalledWith(['skill:rinviata'], false)
  })

  it('progetti: una cartella proposta, una scelta, o nessuna', async () => {
    const id = 'github.com/esempio/sito'
    const { api } = await open(linked({ repos: [{ id, candidates: ['/finto/a/sito', '/finto/b/sito'], keys: [`scope:${id}|skill:orto`] }] }))
    await click(button('/finto/b/sito'))
    expect(api.cloudMapRepo.mock.calls).toEqual([[id, '/finto/b/sito']])
    api.pickFolders.mockResolvedValue([])
    await click(button(`Scegli cartella per ${id}`))
    expect(api.cloudMapRepo).toHaveBeenCalledOnce()
    api.pickFolders.mockResolvedValue(['/finto/c'])
    await click(button(`Scegli cartella per ${id}`))
    expect(api.cloudMapRepo).toHaveBeenLastCalledWith(id, '/finto/c')
  })

  it('plugin: un clic ne installa uno o tutti, senza altre conferme, e l’esito resta dove si è premuto', async () => {
    const p = (id: string, source?: string) => ({ id, apps: [{ app: 'claude' as const, enabled: true, ...(source ? { source } : {}), commands: source ? [`${id}-uno`, `${id}-due`] : [] }] })
    const [orto, mappe, ignoto] = [p('orto@mercato', 'esempio/mercato'), p('mappe@mercato', 'esempio/mercato'), p('ignoto@altrove')]
    const { api } = await open(linked({ plugins: [orto, mappe, ignoto] }))
    expect(text(section('Plugin che qui mancano'))).toContain('Claude · da esempio/mercato')
    expect(buttons(/^Installa ignoto/)).toEqual([])
    api.cloudInstall.mockResolvedValueOnce({ result: { applied: 0, skipped: [], failed: [{ id: 'x', error: 'rete assente' }], committed: false }, state: linked({ plugins: [orto, mappe, ignoto] }) })
    await click(button('Installa orto@mercato'))
    expect(api.cloudInstall.mock.calls).toEqual([[[{ id: 'orto@mercato', commands: ['orto@mercato-uno', 'orto@mercato-due'] }]]])
    expect(text(section('Plugin che qui mancano'))).toContain('rete assente')
    api.cloudInstall.mockResolvedValueOnce({ result: { applied: 2, skipped: [], failed: [], committed: false }, state: linked() })
    await click(button('Installa tutti (2)'))
    expect((api.cloudInstall.mock.calls as unknown as { id: string }[][][])[1][0].map((x) => x.id)).toEqual(['orto@mercato', 'mappe@mercato'])
    expect(text(section('Plugin che qui mancano'))).toContain('2 operazioni eseguite')
    expect(document.querySelector('dialog')).toBeNull()
  })

  it('plugin e variabili: comandi da copiare e soli nomi', async () => {
    await open(linked({
      plugins: [{ id: 'giardino@mercato', apps: [{ app: 'claude', enabled: true, source: 'esempio/mercato', commands: ['comando-uno', 'comando-due'] }, { app: 'codex', enabled: false, commands: [] }] }],
      missingEnv: [{ name: 'METEO_KEY', servers: ['meteo'] }]
    }))
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    await click(button('Copia i comandi di giardino@mercato'))
    expect(writeText).toHaveBeenCalledWith('comando-uno\ncomando-due')
    expect(text(section('Plugin che qui mancano'))).toContain('non riconosco da dove si installa')
    expect(text(section('Da completare'))).toContain('METEO_KEY per meteo')
  })

  it('solo su questo PC: mandare lo stesso e togliere da GitHub chiedono conferma', async () => {
    const { api } = await open(linked({
      skipped: [
        { key: 'skill:bot', title: 'bot', reason: 'secret', details: ['SKILL.md, riga 12'], allow: 'impronta' },
        { key: 'skill:mia', title: 'mia', reason: 'excluded', details: [], onGithub: true }
      ]
    }))
    await click(button('Manda lo stesso bot'))
    expect(api.cloudAllow).not.toHaveBeenCalled()
    expect(text(dialog())).toContain('SKILL.md, riga 12')
    await click(button('Manda lo stesso', dialog()))
    expect(api.cloudAllow).toHaveBeenCalledWith('skill:bot', 'impronta')
    await click(button('Togli da GitHub mia'))
    expect(text(dialog())).toContain('la cronologia del repo conserva')
    await click(button('Togli da GitHub', dialog()))
    expect(api.cloudRemoveRemote).toHaveBeenCalledWith(['skill:mia'])
    await click(button('Torna a sincronizzare mia'))
    expect(api.cloudExclude).toHaveBeenCalledWith(['skill:mia'], false)
  })

  it('sincronizzati: chiusi, con la ricerca, e uno si può tenere solo qui', async () => {
    const { api } = await open(linked({ synced: [...Array.from({ length: 40 }, (_, i) => ({ key: `skill:s${i}`, title: `s${i}` })), { key: 'mcp:meteo', title: 'meteo' }] }))
    const box = section('Sincronizzati')
    expect(box.querySelector('details')!.open).toBe(false)
    expect(text(main())).toContain('Tutto in ordine')
    await type(box.querySelector<HTMLInputElement>('input[type=search]')!, 'meteo')
    await click(button(/^Tieni solo qui/, box))
    expect(api.cloudExclude.mock.calls).toEqual([[['mcp:meteo'], true]])
  })

  it('plugin e progetti si rinviano, non contano più e si ripropongono', async () => {
    const plugin = { id: 'giardino@mercato', apps: [] }
    const repo = { id: 'github.com/esempio/sito', candidates: [], keys: [] }
    const { api, emit } = await open(linked({ plugins: [plugin], repos: [repo] }))
    button('I tuoi PC, 1 da decidere', side())
    await click(button('Non su questo PC giardino@mercato'))
    await click(button('Non ora github.com/esempio/sito'))
    expect(api.cloudHold.mock.calls).toEqual([[['plugin:giardino@mercato'], true], [['repo:github.com/esempio/sito'], true]])
    const held = linked({ plugins: [{ ...plugin, held: true }], repos: [{ ...repo, held: true }] })
    api.cloudHold.mockResolvedValue(held)
    await emit(held)
    button('I tuoi PC', side())
    expect(text(main())).toContain('Tutto in ordine')
    expect(text(section('Rinviati').querySelector('h2')!)).toBe('Rinviati2')
    await click(button('Riproponi giardino@mercato'))
    await click(button('Riproponi github.com/esempio/sito'))
    expect(api.cloudHold.mock.calls.slice(2)).toEqual([[['plugin:giardino@mercato'], false], [['repo:github.com/esempio/sito'], false]])
  })

  it('progetti abbinati: si cambia cartella, e si toglie solo una scelta propria', async () => {
    const { api } = await open(linked({ matched: [{ id: 'github.com/esempio/sito', dir: '/finto/sito', chosen: true }, { id: 'github.com/esempio/orto', dir: '/finto/orto' }] }))
    expect(section('Progetti abbinati').querySelector('details')!.open).toBe(false)
    expect(buttons(/^Togli la scelta/)).toHaveLength(1)
    api.pickFolders.mockResolvedValue(['/finto/nuovo'])
    await click(button('Cambia cartella per github.com/esempio/orto'))
    await click(button('Togli la scelta per github.com/esempio/sito'))
    expect(api.cloudMapRepo.mock.calls).toEqual([['github.com/esempio/orto', '/finto/nuovo'], ['github.com/esempio/sito', null]])
  })

  it('scollega solo dopo la conferma', async () => {
    const { api } = await open(linked())
    await click(button('Scollega…'))
    expect(text(dialog())).toContain('resta tutto com’è')
    expect(api.cloudDisconnect).not.toHaveBeenCalled()
    api.cloudDisconnect.mockResolvedValue(state())
    await click(button('Scollega', dialog()))
    expect(text(main())).toContain('Ritrova tutto su ogni PC')
  })

  it('l’interruttore manda solo la sua voce: repo ed esclusioni li tiene il main', async () => {
    const { api } = await open(linked())
    await click(checkbox('Applica da solo le novità sicure'))
    expect(api.updateSettings.mock.calls).toEqual([[{ cloud: { auto: false } }]])
    expect(checkbox('Applica da solo le novità sicure').checked).toBe(false)
  })

  it('titoli e dettagli remoti restano testo', async () => {
    const evil = '<img src=x onerror=alert(1)>'
    await open(linked({ changes: [change('skill:x', 'pull', { title: evil, detail: evil })] }))
    expect(text(section('Novità'))).toContain(evil)
    expect(main().querySelector('img')).toBeNull()
  })
})

describe('I tuoi PC: contatore nel menu', () => {
  const changes = [
    change('skill:orto', 'pull'), change('skill:viaggi', 'conflict', { remoteHash: 'r' }), change('setting:language', 'pull', { auto: true }),
    change('skill:rinviata', 'pull', { held: true }), change('skill:mia', 'push'), change('scope:x|skill:orto', 'pull')
  ]
  const repos = [{ id: 'x', candidates: [], keys: ['scope:x|skill:orto'] }]

  it('conta novità, conflitti e progetti, e segue il main', async () => {
    const { emit } = await open(linked({ changes, repos }))
    button('I tuoi PC, 3 da decidere', side())
    expect(text(main())).toContain('Una novità sicura si applica da sola tra poco.')
    await emit(linked())
    button('I tuoi PC', side())
  })

  it('con l’applicazione automatica ferma contano anche le novità sicure', async () => {
    await open(linked({ changes, repos }), { sync: { ...ready.sync, autoRealign: false } })
    button('I tuoi PC, 4 da decidere', side())
    expect(text(main())).toContain('«Riallinea in automatico» è spento')
  })
})

describe('I tuoi PC: stati incerti', () => {
  it('non dice che è tutto in ordine finché non ha confrontato', async () => {
    await open(linked({ stale: true }))
    expect(text(main())).not.toContain('Tutto in ordine')
  })

  it('elementi spariti insieme: si tolgono da GitHub solo con una conferma', async () => {
    const gone = ['skill:uno', 'skill:due', 'skill:tre']
    const { api } = await open(linked({ gone }))
    await click(button('Togli anche da GitHub…'))
    expect(api.cloudRemoveRemote).not.toHaveBeenCalled()
    await click(button('Togli da GitHub', dialog()))
    expect(api.cloudRemoveRemote).toHaveBeenCalledWith(gone)
  })

  it('le impostazioni arrivate da un altro PC sostituiscono la copia della finestra', async () => {
    const { api } = await open(linked())
    const push = api.onSettings.mock.calls[0][0]
    await act(async () => push(settings({ ...ready, cloud: { ...settings(ready).cloud, auto: false } })))
    expect(checkbox('Applica da solo le novità sicure').checked).toBe(false)
  })
})

describe('I tuoi PC: errori', () => {
  it.each([
    ['auth', 'GitHub chiede di accedere di nuovo', 'Accedi di nuovo'],
    ['public', 'è pubblico', 'Riprova'],
    ['offline', 'GitHub non risponde', 'Riprova'],
    ['unverified', 'Nel dubbio non mando niente', 'Riprova'],
    ['git', 'Collegamento a GitHub non riuscito', 'Riprova']
  ] as [CloudErrorCode, string, string][])('%s', async (code, shown, label) => {
    const { api } = await open(linked({ error: { code, message: 'dettaglio' } }))
    expect(text(main())).toContain(shown)
    expect(text(main())).not.toContain('Tutto in ordine')
    expect(main().querySelectorAll('[role=alert]')).toHaveLength(code === 'offline' ? 0 : 1)
    if (code === 'public') expect([...main().querySelectorAll('a')].map((a) => a.href)).toContain(`https://github.com/${REPO}/settings`)
    await click(button(label))
    expect(api.cloudSync).toHaveBeenCalledOnce()
  })

  it('un formato più nuovo porta agli aggiornamenti', async () => {
    const { api } = await open(linked({ error: { code: 'format', message: '' } }))
    await click(button('Cerca aggiornamenti'))
    expect(api.checkForUpdates).toHaveBeenCalledOnce()
    expect(text(main().querySelector('h1')!)).toBe('Impostazioni')
  })

  it('un errore inatteso si mostra e la vista resta usabile', async () => {
    const { api } = await open(linked())
    api.cloudSync.mockRejectedValue(new Error("Error invoking remote method 'cloud:sync': Error: disco pieno"))
    await click(button('Controlla adesso'))
    expect(text(main().querySelector('[role=alert]')!)).toMatch(/^disco pieno/)
    expect(button('Controlla adesso').disabled).toBe(false)
  })

  it('durante un’operazione i pulsanti sono fermi e lo stato lo dice', async () => {
    await open(linked({ busy: 'push' }))
    expect(button('Controlla adesso').disabled).toBe(true)
    expect(text(main().querySelector('[role=status]')!)).toBe('Mando le modifiche a GitHub…')
  })
})

describe('primo avvio con un archivio già su GitHub', () => {
  async function start(other: boolean) {
    const { api } = fakeApi()
    let current = settings({ onboarded: false })
    api.getSettings.mockResolvedValue(current)
    api.getInventory.mockResolvedValue(smallInventory())
    api.updateSettings.mockImplementation(async (p) => (current = { ...current, ...p }))
    await mount(<App />)
    if (other) await click(checkbox('Collega il tuo archivio su GitHub'))
    await click(button(/^Inizia con/))
    return api
  }

  it('dopo la configurazione apre «I tuoi PC» pronto a collegare', async () => {
    const api = await start(true)
    expect(api.updateSettings.mock.calls[0][0]).toMatchObject({ onboarded: true, projectRoots: ['/finto/repos'] })
    expect(text(main().querySelector('h1')!)).toBe('I tuoi PC')
    expect(checkbox('Ho già un archivio su GitHub').checked).toBe(true)
    expect(api.cloudConnect).not.toHaveBeenCalled()
  })

  it('per gli altri non cambia niente', async () => {
    await start(false)
    expect(text(main().querySelector('h1')!)).toBe('Agenti')
  })
})
