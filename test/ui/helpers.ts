// Aiuto minimo per le prove delle viste: monta, clicca, scrive e un `window.api` finto.
// Nessun processo, rete o home: ogni metodo dell'API è un finto, tipizzato da src/preload/api.d.ts.
import type { CloudState } from '../../src/shared/cloud'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, vi, type Mock } from 'vitest'
import type { PolyApi } from '../../src/preload/api'
import type { CopilotEvent, CopilotState, SyncApplyResult, SyncPlan } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: { root: Root; host: HTMLElement }[] = []
let errors: Mock | undefined

/** Un errore di React o una promessa persa fanno fallire la prova: console.error è catturato. */
export async function mount(node: ReactNode): Promise<HTMLElement> {
  if (!errors) {
    errors = vi.fn()
    vi.spyOn(console, 'error').mockImplementation(errors)
  }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  roots.push({ root, host })
  await act(async () => root.render(node))
  return host
}

afterEach(async () => {
  for (const { root, host } of roots.splice(0)) {
    await act(async () => root.unmount())
    host.remove()
  }
  const calls = errors?.mock.calls ?? []
  errors = undefined
  vi.restoreAllMocks()
  expect(calls, 'console.error durante la prova').toEqual([])
})

export const text = (el: Element = document.body) => el.textContent ?? ''

const name = (el: Element) => (el.getAttribute('aria-label') ?? el.textContent ?? '').trim()
const matches = (el: Element, label: string | RegExp) => (typeof label === 'string' ? name(el) === label : label.test(name(el)))

export const buttons = (label: string | RegExp, scope: ParentNode = document.body) =>
  [...scope.querySelectorAll('button')].filter((b) => matches(b, label))

/** Il pulsante con quel nome (aria-label, altrimenti il testo): deve essercene uno solo. */
export function button(label: string | RegExp, scope?: ParentNode): HTMLButtonElement {
  const found = buttons(label, scope)
  if (found.length !== 1) throw new Error(`Pulsanti «${label}»: ${found.length}`)
  return found[0]
}

/** La casella la cui riga (label o aria-label) contiene il testo. */
export function checkbox(label: string | RegExp, scope: ParentNode = document.body): HTMLInputElement {
  const found = [...scope.querySelectorAll<HTMLInputElement>('input[type=checkbox], input[type=radio]')].filter((c) => {
    const n = (c.getAttribute('aria-label') ?? c.closest('label')?.textContent ?? '').trim()
    return typeof label === 'string' ? n.includes(label) : label.test(n)
  })
  if (found.length !== 1) throw new Error(`Caselle «${label}»: ${found.length}`)
  return found[0]
}

export async function click(el: HTMLElement): Promise<void> {
  await act(async () => el.click())
}

/** React legge il valore dal setter nativo: assegnare `.value` e basta non genera onChange. */
export async function type(el: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

/** Scrive in un campo che si salva uscendo. */
export async function typeAndLeave(el: HTMLInputElement, value: string): Promise<void> {
  await type(el, value)
  await act(async () => void el.dispatchEvent(new FocusEvent('focusout', { bubbles: true })))
}

export const idleState = (patch: Partial<CopilotState> = {}): CopilotState => ({
  status: 'idle',
  problem: null,
  fix: null,
  setup: null,
  engine: 'claude',
  bin: null,
  options: { engine: 'claude', model: null, effort: null, autoApply: false },
  model: null,
  effort: null,
  sessionId: 'sessione',
  context: null,
  items: [],
  ...patch
})

export const plan = (patch: Partial<SyncPlan> = {}): SyncPlan => ({
  id: 'piano',
  kind: 'scope',
  createdAt: '2026-01-01T00:00:00Z',
  actions: [],
  warnings: [],
  ...patch
})

export const action = (id: string, patch: Partial<SyncPlan['actions'][number]> = {}): SyncPlan['actions'][number] => ({
  id,
  op: 'link',
  itemKey: id,
  path: '/finto/' + id,
  detail: `operazione ${id}`,
  auto: false,
  backup: false,
  ...patch
})

type Api = { [K in keyof PolyApi]: Mock<PolyApi[K]> }

/**
 * `window.api` finto. L'oggetto ha il tipo di PolyApi: un metodo aggiunto, tolto o cambiato rompe il typecheck.
 * Le letture rispondono «vuoto»; le scritture rispondono senza fare niente e si controllano con `toHaveBeenCalled`.
 */
export function fakeApi() {
  const copilot = new Set<(e: CopilotEvent) => void>()
  const off = () => () => {}
  const done = () => vi.fn(async () => {})
  const state = () => vi.fn(async () => idleState())
  const cloud = () => vi.fn(async (): Promise<CloudState> => ({ phase: 'off', git: true, pcName: 'pc', pcs: [], changes: [], skipped: [], repos: [], matched: [], synced: [], plugins: [], missingEnv: [] }))
  const api: Api = {
    probeProfiles: vi.fn(async () => []),
    getAppInfo: vi.fn(async () => ({
      version: '1.0.0', platform: 'linux', isPackaged: false, userDataPath: '/finto/dati', suggestedRoots: [],
      installedTools: [], assistantAtStart: true, lang: 'it' as const
    })),
    getUpdateStatus: vi.fn(async () => ({ state: 'idle' as const })),
    checkForUpdates: done(),
    downloadUpdate: done(),
    installUpdate: done(),
    onUpdateStatus: vi.fn(off),
    getSettings: vi.fn(),
    updateSettings: vi.fn(),
    pickFolders: vi.fn(async () => []),
    getInventory: vi.fn(async () => null),
    getScanStatus: vi.fn(async () => ({ running: false })),
    scanNow: done(),
    getProfiles: vi.fn(async () => []),
    getSkillProbes: vi.fn(async () => []),
    probeSkills: vi.fn(),
    cancelSkillProbe: done(),
    profileMcp: done(),
    getClaudeMcp: vi.fn(async () => ({ servers: [] })),
    checkClaudeMcp: done(),
    listClaudeMcp: done(),
    loginClaudeMcp: done(),
    cancelClaudeMcpLogin: done(),
    planMcpApproval: vi.fn(async () => plan()),
    onClaudeMcp: vi.fn(off),
    getSkillUsage: vi.fn(async () => ({ days: 30, computedAt: '2026-01-01T00:00:00Z', durationMs: 1, files: 0, uses: [], sessions: [] })),
    getSuggestions: vi.fn(async () => ({
      computedAt: '2026-01-01T00:00:00Z',
      rules: { file: '/finto/rules.yaml', exists: false, rules: [], builtin: true },
      byRepo: {}, user: [], align: [], stuck: {}
    })),
    ignoreSuggestion: done(),
    ignoreStatus: done(),
    getExtras: vi.fn(async () => []),
    installExtras: vi.fn(),
    consoleRunning: vi.fn(async () => null),
    consoleStop: done(),
    onConsole: vi.fn(off),
    reveal: done(),
    copilotState: state(),
    copilotModels: vi.fn(async () => []),
    copilotSetOptions: state(),
    copilotSay: state(),
    copilotImage: vi.fn(async () => null),
    copilotCapture: vi.fn(),
    copilotAnalyze: state(),
    copilotSignal: vi.fn(async () => ({ level: 'none' as const, items: 0, fresh: 0, reasons: [], computedAt: '2026-01-01T00:00:00Z' })),
    copilotStop: state(),
    copilotCompact: state(),
    copilotReset: state(),
    copilotHistory: vi.fn(async () => []),
    copilotArchived: vi.fn(),
    copilotResume: state(),
    copilotSetup: state(),
    copilotApplyPlan: state(),
    copilotDiscardPlan: state(),
    copilotRunScript: vi.fn(async () => false as const),
    copilotRefreshPlan: state(),
    copilotUndoPlan: state(),
    copilotChoose: state(),
    copilotUndoChoice: state(),
    copilotToolSetup: state(),
    copilotMcpLogin: state(),
    agentSkillState: vi.fn(async () => ({ state: 'current' as const, enabled: true })),
    planAgentGuide: vi.fn(async () => plan()),
    planAgentSkill: vi.fn(async () => plan()),
    scoutTools: vi.fn(async () => ({ ytdlp: false, ffmpeg: false, whisper: false, skillspector: false })),
    onCopilot: vi.fn((cb) => {
      copilot.add(cb)
      return () => void copilot.delete(cb)
    }),
    getSyncStatus: vi.fn(async () => ({ ssotPath: '/finto/polycontext', ssotExists: false, git: false, watching: false, items: [], fileLinkMode: 'symlink' as const, busy: false, repos: [] })),
    verifySync: vi.fn(),
    getAdoptCandidates: vi.fn(async () => []),
    planAdopt: vi.fn(async () => plan()),
    planShare: vi.fn(async () => plan()),
    planTarget: vi.fn(async () => plan()),
    planReferences: vi.fn(async () => plan()),
    planRealign: vi.fn(async () => plan()),
    planUnmanage: vi.fn(async () => plan()),
    planPlugin: vi.fn(async () => plan()),
    planRemove: vi.fn(async () => plan()),
    planRestore: vi.fn(async () => plan()),
    planUninstall: vi.fn(async () => plan()),
    planScope: vi.fn(async () => plan()),
    getRepoScope: vi.fn(async (repo) => ({ repo, isGit: true, worktrees: [], items: [], notes: [] })),
    applyPlan: vi.fn(async () => ({ applied: 1, skipped: [], failed: [], committed: false })),
    getSyncLog: vi.fn(async () => []),
    getBackups: vi.fn(async () => []),
    cloudState: cloud(),
    cloudConnect: cloud(),
    cloudCreatePage: done(),
    cloudConfirm: cloud(),
    cloudDisconnect: cloud(),
    cloudSync: cloud(),
    planCloud: vi.fn(async () => ({ id: 'cloud-1', kind: 'cloud' as const, createdAt: '2026-01-01T00:00:00Z', actions: [], warnings: [] })),
    cloudKeepMine: cloud(),
    cloudHold: cloud(),
    cloudExclude: cloud(),
    cloudAllow: cloud(),
    cloudRemoveRemote: cloud(),
    cloudMapRepo: cloud(),
    cloudInstall: vi.fn(async () => ({ result: { applied: 1, skipped: [], failed: [], committed: false } as SyncApplyResult, state: await cloud()() })),
    onSettings: vi.fn(off),
    onCloud: vi.fn(off),
    onSyncStatus: vi.fn(off),
    onSyncNotice: vi.fn(off),
    onScanStatus: vi.fn(off),
    onInventory: vi.fn(off),
    onProfileProgress: vi.fn(off),
    onSkillUsage: vi.fn(off)
  }
  window.api = api
  /** Un evento del copilota come lo manda il main. */
  const emit = (e: CopilotEvent) => act(async () => copilot.forEach((cb) => cb(e)))
  return { api, emit }
}
