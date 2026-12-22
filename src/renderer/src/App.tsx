import { useCallback, useEffect, useMemo, useReducer, useState } from 'react'
import { tr } from '@shared/i18n'
import type { AppInfo, CopilotSignal, Inventory, McpProfileResult, ScanStatus, Settings, SkillUsage, SyncNotice, UpdateStatus } from '@shared/types'
import { CopilotPanel } from './copilot/CopilotPanel'
import { scoutExamples, starters } from './copilot/prompts'
import { relTime, type ProfileMap } from './lib/model'
import { AgentSkillOffer } from './views/AgentSkill'
import { Dashboard } from './views/Dashboard'
import { InventoryView } from './views/InventoryView'
import { McpView } from './views/McpView'
import { SkillProbeView } from './views/SkillProbeView'
import { Onboarding } from './views/Onboarding'
import { Projects } from './views/Projects'
import { ScoutView } from './views/ScoutView'
import { SettingsView } from './views/SettingsView'
import { SyncView } from './views/SyncView'
import { UpdateCard } from './views/UpdateCard'

const LABELS = {
  dashboard: 'Dashboard',
  inventory: tr('Inventario', 'Inventory'),
  probe: tr('Verifiche', 'Checks'),
  projects: tr('Progetti', 'Projects'),
  sync: tr('Archivio e backup', 'Library and backups'),
  scout: tr('Valutatore di skill', 'Skill evaluator'),
  settings: tr('Impostazioni', 'Settings')
}
type Tab = keyof typeof LABELS | 'mcp'
const ICONS: Record<keyof typeof LABELS, string> = {
  dashboard: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  inventory: 'M3 4h18v5H3z M5 9v11h14V9 M10 13h4',
  probe: 'M20 11a8.5 8.5 0 1 1-17 0 8.5 8.5 0 0 1 17 0z M18 17l4 4 M8 11l2.5 2.5L15 9',
  projects: 'M3 19V5h7l2 3h9v11z M3 11h18',
  sync: 'M3 10a9 9 0 0 1 16-3l1 2 M15 9h5V4 M21 14a9 9 0 0 1-16 3l-1-2 M9 15H4v5',
  scout: 'M8 3h8 M10 3v6L4 19q-1 2 2 2h12q3 0 2-2L14 9V3 M7 14h10',
  settings: 'M3 6h4m4 0h10 M3 12h10m4 0h4 M3 18h4m4 0h10 M7 6a2 2 0 1 0 4 0 2 2 0 1 0-4 0 M13 12a2 2 0 1 0 4 0 2 2 0 1 0-4 0 M7 18a2 2 0 1 0 4 0 2 2 0 1 0-4 0'
}
const ADVANCED = ['inventory', 'probe', 'projects'] as const

export interface Ctx {
  info: AppInfo
  settings: Settings
  inventory: Inventory | null
  status: ScanStatus
  profiles: ProfileMap
  running: Set<string>
  /** Uso delle skill negli ultimi 30 giorni; undefined finché non è pronto. */
  usage?: SkillUsage
  saveSettings: (p: Partial<Settings>) => Promise<void>
  profile: (hashes: string[], force: boolean) => void
  goto: (t: Tab, filter?: string) => void
  filter?: string
  /** Apre l'assistente AI con il testo già scritto nella casella: lo manda l'utente. */
  ask: (text: string) => void
  /** Cosa è aperto nella scheda (progetto, elemento): va all'assistente AI col messaggio. Si azzera cambiando scheda. */
  setFocus: (text: string | undefined) => void
}

export function App() {
  const [info, setInfo] = useState<AppInfo>()
  const [updates, setUpdates] = useState<UpdateStatus>({ state: 'idle' })
  const [settings, setSettings] = useState<Settings>()
  const [inventory, setInventory] = useState<Inventory | null>(null)
  const [status, setStatus] = useState<ScanStatus>({ running: false })
  const [profiles, setProfiles] = useState<ProfileMap>(new Map())
  const [running, setRunning] = useState<Set<string>>(new Set())
  const [tab, setTab] = useState<Tab>('dashboard')
  const [advanced, setAdvanced] = useState(true)
  const [step, setStep] = useState<number>()
  const checks = tab === 'probe' || tab === 'mcp'
  const section = checks ? 'probe' : tab === 'sync' ? 'inventory' : tab
  const [filter, setFilter] = useState<string>()
  const [focus, setFocus] = useState<string>()
  const [notice, setNotice] = useState<SyncNotice>()
  const [usage, setUsage] = useState<SkillUsage>()
  // L'assistente AI parte aperto; chiuso resta chiuso fino al prossimo avvio.
  const [copilot, setCopilot] = useState<boolean>()
  const [draft, setDraft] = useState<{ text: string; n: number }>()
  const [signal, setSignal] = useState<CopilotSignal | null>()
  // skill-evaluator installata ma con una versione nuova in questa app: un punto sulla voce del valutatore.
  const [skillOutdated, setSkillOutdated] = useState(false)

  useEffect(() => {
    void (async () => {
      const [i, s, inv, st, pr] = await Promise.all([
        window.api.getAppInfo(),
        window.api.getSettings(),
        window.api.getInventory(),
        window.api.getScanStatus(),
        window.api.getProfiles()
      ])
      setInfo(i)
      setSettings(s)
      setInventory(inv)
      setStatus(st)
      setProfiles(new Map(pr.map((p: McpProfileResult) => [p.configHash, p])))
      // Cronologie lette in background: la prima volta qualche secondo, poi solo le parti nuove.
      if (s.onboarded) window.api.getSkillUsage().then(setUsage, () => undefined)
    })()
    void window.api.getUpdateStatus().then(setUpdates)
    const offs = [
      window.api.onUpdateStatus(setUpdates),
      window.api.onScanStatus(setStatus),
      window.api.onInventory(setInventory),
      window.api.onSyncNotice(setNotice),
      window.api.onSkillUsage(setUsage),
      window.api.onProfileProgress((p) => {
        setRunning((prev) => {
          const n = new Set(prev)
          if (p.state === 'running') n.add(p.configHash)
          else n.delete(p.configHash)
          return n
        })
        const r = p.result
        if (r) setProfiles((prev) => new Map(prev).set(p.configHash, r))
      })
    ]
    return () => offs.forEach((f) => f())
  }, [])

  const saveSettings = useCallback(async (p: Partial<Settings>) => setSettings(await window.api.updateSettings(p)), [])
  const profile = useCallback((hashes: string[], force: boolean) => {
    setRunning((prev) => new Set([...prev, ...hashes]))
    void window.api.profileMcp(hashes, force)
  }, [])
  const atStart = info?.assistantAtStart ?? false
  const goto = useCallback((t: Tab, f?: string) => {
    setFilter(f)
    setFocus(undefined)
    setTab(t)
    if (t !== 'dashboard' && t !== 'scout' && t !== 'settings') setAdvanced(true)
    // Il valutatore si usa dalla chat di Poly: la scheda la apre, con gli esempi (non negli screenshot senza il copilota finto).
    if (t === 'scout' && atStart) setCopilot(true)
  }, [atStart])

  useEffect(() => {
    if (settings?.onboarded) void window.api.agentSkillState().then((s) => setSkillOutdated(s.enabled && s.state === 'outdated'), () => undefined)
  }, [settings?.onboarded, settings?.scout.agentSkill, tab])

  // Segnale locale dell'assistente AI, senza agente: si ricalcola con ogni scansione e con l'uso delle skill aggiornato.
  const [revision, refreshSignal] = useReducer((n: number) => n + 1, 0)
  const dashboard = tab === 'dashboard'
  useEffect(() => {
    if (!inventory || !settings?.onboarded) return
    let current = true
    void window.api.copilotSignal().then(
      (s) => { if (current) setSignal(s) },
      () => { if (current) setSignal(null) }
    )
    return () => { current = false }
  }, [inventory, usage, settings?.onboarded, revision, dashboard])

  // Una richiesta di installazione da Claude Code o Codex (skill skill-evaluator): si apre il pannello di Poly, dove c'è il piano.
  useEffect(
    () =>
      window.api.onCopilot((e) => {
        if ('item' in e && e.item?.kind === 'plan' && e.item.from && e.item.status === 'ready') setCopilot(true)
      }),
    []
  )

  const ask = useCallback((text: string) => {
    setDraft({ text, n: Date.now() })
    setCopilot(true)
  }, [])
  const open = copilot ?? info?.assistantAtStart ?? false
  const starts = useMemo(() => (inventory ? starters({ inv: inventory, profiles, usage }) : []), [inventory, profiles, usage])
  const examples = useMemo(() => (inventory ? scoutExamples({ inv: inventory, usage }) : undefined), [inventory, usage])

  useEffect(() => {
    if (!notice) return
    const t = setTimeout(() => setNotice(undefined), 8000)
    return () => clearTimeout(t)
  }, [notice])

  const ctx = useMemo<Ctx | undefined>(
    () => (info && settings ? { info, settings, inventory, status, profiles, running, usage, saveSettings, profile, goto, filter, ask, setFocus } : undefined),
    [info, settings, inventory, status, profiles, running, usage, saveSettings, profile, goto, filter, ask]
  )

  if (!ctx) return <div className="boot">{tr('Caricamento…', 'Loading…')}</div>
  if (!ctx.settings.onboarded) return <Onboarding ctx={ctx} />
  // skill-evaluator si propone una volta, al primo avvio dopo l'onboarding: in Impostazioni nessuno la cercherebbe.
  const offer = ctx.settings.scout.agentSkill && !ctx.settings.scout.agentSkillOffered

  const nav = (id: keyof typeof LABELS) => (
    <button key={id} aria-current={section === id ? 'page' : undefined} className="nav" onClick={() => goto(id)}>
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d={ICONS[id]} />
      </svg>
      {LABELS[id]}
      {id === 'scout' && skillOutdated && <span className="signal-dot" title={tr('C’è una versione nuova di skill-evaluator', 'A new version of skill-evaluator is available')} />}
    </button>
  )
  const title = LABELS[section]
  const detail = tab === 'sync' ? LABELS.sync : checks ? (tab === 'mcp' ? tr('Server MCP', 'MCP servers') : tr('Skill', 'Skills'))
    : dashboard && step !== undefined ? tr('Guida di Poly', 'Poly’s guide') : undefined

  return (
    <div className={open ? 'shell with-copilot' : 'shell'}>
      <nav className="side">
        <div className="brand">
          <span className="logo" aria-hidden>
            <i style={{ background: 'var(--claude)' }} />
            <i style={{ background: 'var(--codex)' }} />
            <i style={{ background: 'var(--orca)' }} />
          </span>
          PolyContext
        </div>
        {nav('dashboard')}
        <button className="nav disclosure" aria-expanded={advanced} aria-controls="advanced" onClick={() => setAdvanced(!advanced)}>
          {tr('Avanzate', 'Advanced')}
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden><path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" strokeWidth="1.6" /></svg>
        </button>
        <div id="advanced" hidden={!advanced}>{ADVANCED.map(nav)}</div>
        <div className="nav-scout">{nav('scout')}</div>
        <div className="side-foot">
          {nav('settings')}
          <UpdateCard updates={updates} mac={info?.platform === 'darwin'} />
          <div className="muted small">v{info?.version}</div>
        </div>
      </nav>
      <main className="content">
        <header className="topbar">
          <div className="scanline">
            {status.running ? (
              <span className="pill run">{tr('Scansione in corso…', 'Scanning…')}</span>
            ) : (
              <span className="muted" title={inventory ? inventory.durationMs + ' ms' : undefined}>
                {tr('Ultima scansione', 'Last scan')} {relTime(status.lastScanAt)}
                {status.nextScanAt ? ` · ${tr('prossima', 'next')} ${relTime(status.nextScanAt)}` : ''}
              </span>
            )}
            {status.error && <span className="pill err">{status.error}</span>}
          </div>
          <div className="row">
            <button className="btn" disabled={status.running} onClick={() => void window.api.scanNow()}>
              {tr('Scansiona ora', 'Scan now')}
            </button>
            {!open && (
              <button className="btn" onClick={() => setCopilot(true)} title={signal?.level === 'worth' ? `${tr("Vale la pena un'analisi", 'Worth an analysis')}:\n${signal.reasons.join('\n')}` : undefined}>
                {tr('Poly · Assistente AI', 'Poly · AI Assistant')}
                {signal?.level === 'worth' && <span className="signal-dot" aria-label={tr("vale la pena un'analisi", 'worth an analysis')} />}
              </button>
            )}
          </div>
        </header>
        <div className="page" key={tab + (filter ?? '')}>
          {!dashboard && step !== undefined && (
            <button className="btn small guide-return" onClick={() => goto('dashboard')}>{tr('Torna alla guida di Poly', 'Back to Poly’s guide')}</button>
          )}
          <h1>{title}</h1>
          {section === 'inventory' && <div className="check-tabs" role="group" aria-label={LABELS.inventory}>
            <button aria-pressed={tab === 'inventory'} onClick={() => goto('inventory')}>{tr('Elementi', 'Items')}</button>
            <button aria-pressed={tab === 'sync'} onClick={() => goto('sync')}>{LABELS.sync}</button>
          </div>}
          {checks && <div className="check-tabs" role="group" aria-label={tr('Verifiche', 'Checks')}>
            <button aria-pressed={tab === 'probe'} onClick={() => goto('probe')}>{tr('Skill', 'Skills')}</button>
            <button aria-pressed={tab === 'mcp'} onClick={() => goto('mcp')}>{tr('Server MCP', 'MCP servers')}</button>
          </div>}
          {tab === 'settings' ? (
            <SettingsView ctx={ctx} updates={updates} />
          ) : tab === 'scout' ? (
            <ScoutView ctx={ctx} />
          ) : tab === 'sync' ? (
            <SyncView ctx={ctx} />
          ) : !inventory ? (
            <div className="empty">{status.running ? tr('Prima scansione in corso…', 'First scan in progress…') : tr('Nessuna scansione ancora disponibile. Avvia la prima con «Scansiona ora».', 'No scan available yet. Start the first one with “Scan now”.')}</div>
          ) : dashboard ? (
            <Dashboard ctx={ctx} inv={inventory} step={step} setStep={setStep} signal={signal} />
          ) : tab === 'inventory' ? (
            <InventoryView ctx={ctx} inv={inventory} />
          ) : tab === 'mcp' ? (
            <McpView ctx={ctx} inv={inventory} />
          ) : tab === 'probe' ? (
            <SkillProbeView ctx={ctx} />
          ) : (
            <Projects ctx={ctx} inv={inventory} />
          )}
        </div>
      </main>
      {open && (
        <CopilotPanel
          context={`${tr('Scheda aperta', 'Open tab')}: ${title}${detail ? ' · ' + detail : ''}${filter ? ` · ${tr('filtro', 'filter')}: ${filter}` : ''}${focus ? ` · ${focus}` : ''}`}
          onClose={() => setCopilot(false)}
          signal={signal ?? undefined}
          onAnalyzed={refreshSignal}
          starters={starts}
          draft={draft}
          examples={tab === 'scout' ? examples : undefined}
        />
      )}
      {offer && <AgentSkillOffer onDone={() => void saveSettings({ scout: { ...ctx.settings.scout, agentSkillOffered: true } })} />}
      {notice && (
        <button className={`toast ${notice.level}`} onClick={() => goto('sync')}>
          <b>{notice.title}</b>
          <span>{notice.detail}</span>
        </button>
      )}
    </div>
  )
}
