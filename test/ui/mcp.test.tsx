// @vitest-environment happy-dom
// Sonda · Server MCP: misure, verifiche in Claude e accessi partono solo da un clic; errori, accesso richiesto e segreti mascherati.
import { act } from 'react'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/src/App'
import type { ClaudeMcpReport } from '../../src/shared/claudeMcp'
import { setLang } from '../../src/shared/i18n'
import type { Instance, Inventory, McpProfileResult, McpServerDef, ProfileProgress } from '../../src/shared/types'
import { emptyInventory, settings, smallInventory } from './fixtures'
import { action, button, buttons, click, fakeApi, mount, plan, text } from './helpers'

const server = (name: string, def: Partial<McpServerDef>, patch: Partial<Instance> = {}): Instance => ({
  id: `i-${name}`, kind: 'mcp', name, locationId: 'utente', path: '/finto/claude.json', realPath: '/finto/claude.json', linked: false,
  contentHash: name, enabled: true, mcp: { name, transport: 'stdio', ...def }, mcpConfigHash: `h-${name}`, ...patch
})

/** Un server locale, uno remoto, uno spento e uno del .mcp.json di un progetto. */
const inventory = (): Inventory => ({
  ...emptyInventory(),
  locations: [
    { id: 'utente', label: 'Claude · utente', level: 'user', path: '/finto/claude.json', consumers: ['claude'], readonly: false },
    { id: 'demo', label: 'demo', level: 'project', path: '/finto/repos/demo/.mcp.json', consumers: ['claude'], readonly: false, project: '/finto/repos/demo' }
  ],
  instances: [
    server('appunti', { command: 'avvia-appunti' }),
    server('listino', { transport: 'http', url: 'https://listino.example.invalid/mcp' }),
    server('spento', { command: 'avvia-spento' }, { enabled: false }),
    server('officina', { command: 'avvia-officina' }, { locationId: 'demo' })
  ],
  projects: smallInventory().projects
})

const weight = (n: number) => ({ openai: n, claude: n, claudeExact: false })
const profile = (name: string, patch: Partial<McpProfileResult> = {}): McpProfileResult => ({
  configHash: `h-${name}`, serverName: name, ok: true, durationMs: 5, profiledAt: '2026-01-01T00:00:00Z', tools: [], total: weight(0), ...patch
})
const failed = (name: string, errorKind: McpProfileResult['errorKind'], error: string, patch: Partial<McpProfileResult> = {}) => profile(name, { ok: false, errorKind, error, ...patch })

async function open({ inv = inventory(), profiles = [], claude = [] }: { inv?: Inventory; profiles?: McpProfileResult[]; claude?: ClaudeMcpReport['servers'] } = {}) {
  const { api } = fakeApi()
  const progress = new Set<(p: ProfileProgress) => void>()
  const reports = new Set<(r: ClaudeMcpReport) => void>()
  api.getSettings.mockResolvedValue(settings())
  api.getInventory.mockResolvedValue(inv)
  api.getProfiles.mockResolvedValue(profiles)
  api.getClaudeMcp.mockResolvedValue({ servers: claude })
  api.onProfileProgress.mockImplementation((cb) => (progress.add(cb), () => void progress.delete(cb)))
  api.onClaudeMcp.mockImplementation((cb) => (reports.add(cb), () => void reports.delete(cb)))
  await mount(<App />)
  await click(button('Sonda', document.querySelector<HTMLElement>('nav.side')!))
  await click(button('Server MCP', document.querySelector<HTMLElement>('.check-tabs')!))
  // Aprire la scheda non avvia server, non interroga Claude e non apre accessi.
  for (const f of [api.profileMcp, api.checkClaudeMcp, api.listClaudeMcp, api.loginClaudeMcp, api.planMcpApproval]) expect(f).not.toHaveBeenCalled()
  return {
    api,
    /** Una misura e un rapporto di Claude come li manda il main. */
    measured: (result: McpProfileResult) => act(async () => progress.forEach((cb) => cb({ configHash: result.configHash, serverName: result.serverName, state: 'done', result }))),
    report: (r: ClaudeMcpReport) => act(async () => reports.forEach((cb) => cb(r)))
  }
}

const view = () => document.querySelector<HTMLElement>('.mcp-view')!
const row = (name: string) => [...view().querySelectorAll<HTMLElement>('tr.trow')].find((r) => text(r.querySelector('.name')!).includes(name))!
const names = () => [...view().querySelectorAll('tr.trow .name')].map((n) => n.childNodes[2].textContent)
const detail = () => view().querySelector<HTMLElement>('tr.detail')!
const modal = () => document.querySelector<HTMLElement>('.modal')

async function filter(value: string) {
  const select = view().querySelector<HTMLSelectElement>('.filters select')!
  await act(async () => {
    select.value = value
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

describe('sonda dei server MCP', () => {
  beforeAll(() => setLang('it'))

  it('misura solo dopo la conferma, che dice quali processi avvia e chi contatta', async () => {
    const { api, measured } = await open()
    await click(button('Misura i nuovi (3)', view()))
    expect(text(modal()!)).toContain('avviati 2 processi locali')
    expect(text(modal()!)).toContain('Verranno contattati 1 server remoti.')
    // Il server spento resta fuori.
    expect([...modal()!.querySelectorAll('li')].map(text).sort()).toEqual([
      'appunti — avvia-appunti', 'listino — https://listino.example.invalid/mcp', 'officina — avvia-officina'
    ])
    await click(button('Annulla', modal()!))
    expect(modal()).toBeNull()
    expect(api.profileMcp).not.toHaveBeenCalled()

    await click(button('Misura', row('appunti')))
    expect([...modal()!.querySelectorAll('li')].map(text)).toEqual(['appunti — avvia-appunti'])
    expect(api.profileMcp).not.toHaveBeenCalled()
    await click(button('Avvia misurazione', modal()!))
    expect(api.profileMcp.mock.calls).toEqual([[['h-appunti'], true]])
    expect(text(row('appunti'))).toContain('in corso…')
    expect(button('Misura', row('appunti')).disabled).toBe(true)

    await measured(profile('appunti', { tools: [{ name: 'cerca_note', weight: weight(321) }], total: weight(321) }))
    expect(text(row('appunti'))).toContain('ok · ')
    await click(row('appunti'))
    expect(text(detail())).toContain('cerca_note')
    expect(text(detail())).toContain('321')
  })

  it('un errore si vede con la sua causa; un server che chiede l’accesso non è un errore', async () => {
    const { api } = await open({ profiles: [
      failed('appunti', 'spawn', 'comando non trovato', { stderrTail: 'riga finta di stderr' }),
      failed('listino', 'login', 'accesso nel browser')
    ] })
    expect(text(row('appunti').querySelector('.divergent')!)).toBe('avvio fallito')
    expect(text(row('listino'))).toContain('richiede login, non misurabile')
    expect(row('listino').querySelector('.divergent')).toBeNull()
    await click(row('appunti'))
    expect(text(detail().querySelector('.note.err')!)).toBe('avvio fallito: comando non trovatoriga finta di stderr')

    await filter('failed')
    expect(names()).toEqual(['appunti'])
    await filter('pending')
    expect(names()).toEqual(['officina'])

    // «Chiedi a Poly» scrive nella casella della chat e non manda.
    await filter('active')
    await click(button('Chiedi a Poly', row('appunti')))
    expect(document.querySelector<HTMLTextAreaElement>('textarea')!.value).toContain('riga finta di stderr')
    expect(api.copilotSay).not.toHaveBeenCalled()
  })

  it('l’accesso di un server parte dal clic, si può annullare e un rifiuto si legge', async () => {
    const needsAuth: ClaudeMcpReport['servers'] = [{ id: 'i-listino', state: 'needs-auth', checkedAt: '2026-01-01T00:00:00Z' }]
    const { api, report } = await open({ claude: needsAuth })
    expect(text(row('listino'))).toContain('Claude: richiede l’accesso')
    await click(row('listino'))
    expect(api.loginClaudeMcp).not.toHaveBeenCalled()
    await click(button('Accedi', detail()))
    expect(api.loginClaudeMcp.mock.calls).toEqual([['i-listino']])

    await report({ servers: needsAuth, login: 'i-listino' })
    expect(text(detail())).toContain('completa l’accesso nel browser…')
    expect(buttons('Accedi', detail())).toEqual([])
    expect(button('Verifica in Claude', view().querySelector('.filters')!).disabled).toBe(true)
    await click(button('Annulla', detail()))
    expect(api.cancelClaudeMcpLogin).toHaveBeenCalledOnce()

    await report({ servers: needsAuth })
    api.checkClaudeMcp.mockRejectedValue(new Error("Error invoking remote method 'mcp:check': Error: Verifica annullata"))
    await click(button('Verifica di nuovo', detail()))
    expect(api.checkClaudeMcp.mock.calls).toEqual([['i-listino']])
    expect(text(view().querySelector('[role=alert]')!)).toBe('Verifica annullata Chiudi')
  })

  it('l’approvazione di un server di progetto apre l’anteprima e si applica solo con Applica', async () => {
    const pending = (id: string) => ({ id, state: 'pending' as const, checkedAt: '2026-01-01T00:00:00Z' })
    const { api } = await open({ claude: [pending('i-officina'), pending('i-appunti')] })
    // Solo i server di .mcp.json si approvano: quello dell'utente non ha il pulsante.
    await click(row('appunti'))
    expect(buttons('Approva…', detail())).toEqual([])
    await click(row('officina'))
    api.planMcpApproval.mockResolvedValue(plan({ id: 'approva', kind: 'edit', actions: [action('consenso')] }))
    await click(button('Approva…', detail()))
    expect(api.planMcpApproval.mock.calls).toEqual([['i-officina']])
    expect(text(modal()!)).toContain('operazione consenso')
    expect(api.applyPlan).not.toHaveBeenCalled()
    await click(button(/^Applica/, modal()!))
    expect(api.applyPlan.mock.calls).toEqual([['approva', ['consenso']]])
    expect(modal()).toBeNull()
  })

  it('con i dati mascherati dal main nessun segreto finisce nella pagina, nella conferma o nella richiesta a Poly', async () => {
    // Il mascheramento vero del main. Non un import: qui il typecheck è quello del renderer, senza i tipi di Node.
    const { maskDef } = await vi.importActual<{ maskDef: (d: McpServerDef) => McpServerDef }>('../../src/main/core/secrets')
    const secret = 'valore-segretissimo-finto'
    const inv = inventory()
    inv.instances = [
      server('appunti', maskDef({ name: 'appunti', transport: 'stdio', command: 'avvia-appunti', args: ['--chiave', secret], env: { APPUNTI_TOKEN: secret, LIVELLO: 'info' } })),
      server('listino', maskDef({ name: 'listino', transport: 'http', url: `https://listino.example.invalid/mcp?token=${secret}`, headers: { 'X-Chiave': secret } }))
    ]
    await open({ inv, profiles: [failed('listino', 'auth', 'credenziali rifiutate')] })
    const clean = () => expect(document.body.innerHTML).not.toContain(secret)
    await click(row('appunti'))
    // I nomi e i valori innocui restano leggibili: si capisce cosa riceve il server.
    expect(text(detail())).toContain('avvia-appunti --chiave ***')
    expect(text(detail())).toMatch(/env: APPUNTI_TOKEN=•+.*LIVELLO=info/)
    clean()
    await click(row('listino'))
    expect(text(detail())).toContain('https://listino.example.invalid/mcp?token=***')
    clean()
    await click(button('Rimisura tutti (2)', view()))
    expect(text(modal()!)).toContain('https://listino.example.invalid/mcp?token=***')
    clean()
    await click(button('Annulla', modal()!))
    await click(button('Chiedi a Poly', row('listino')))
    const draft = document.querySelector<HTMLTextAreaElement>('textarea')!.value
    expect(draft).toContain('token=***')
    expect(draft).not.toContain(secret)
  })
})
