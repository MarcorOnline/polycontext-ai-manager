import { useCallback, useEffect, useMemo, useState } from 'react'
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

type Tab = 'dashboard' | 'scout' | 'inventory' | 'mcp' | 'probe' | 'projects' | 'sync' | 'settings'
const TABS: { id: Tab; label: string }[] = [
  { id: 'dashboard', label: 'Dashboard' },
  { id: 'scout', label: tr('Valutatore di skill', 'Skill evaluator') },
  { id: 'inventory', label: tr('Inventario', 'Inventory') },
  { id: 'mcp', label: 'MCP Profiler' },
  { id: 'probe', label: tr('Sonda skill', 'Skill probe') },
  { id: 'projects', label: tr('Progetti', 'Projects') },
  { id: 'sync', label: tr('Sincronizzazione', 'Sync') },
  { id: 'settings', label: tr('Impostazioni', 'Settings') }
]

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
  const [filter, setFilter] = useState<string>()
  const [focus, setFocus] = useState<string>()
  const [notice, setNotice] = useState<SyncNotice>()
  const [usage, setUsage] = useState<SkillUsage>()
  // L'assistente AI parte aperto; chiuso resta chiuso fino al prossimo avvio.
  const [copilot, setCopilot] = useState<boolean>()
  const [draft, setDraft] = useState<{ text: string; n: number }>()
  const [signal, setSignal] = useState<CopilotSignal>()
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
    // Il valutatore si usa dalla chat di Poly: la scheda la apre, con gli esempi (non negli screenshot senza il copilota finto).
    if (t === 'scout' && atStart) setCopilot(true)
  }, [atStart])

  useEffect(() => {
    if (settings?.onboarded) void window.api.agentSkillState().then((s) => setSkillOutdated(s.enabled && s.state === 'outdated'), () => undefined)
  }, [settings?.onboarded, settings?.scout.agentSkill, tab])

  // Segnale locale dell'assistente AI, senza agente: si ricalcola con ogni scansione e con l'uso delle skill aggiornato.
  const refreshSignal = useCallback(() => void window.api.copilotSignal().then(setSignal, () => undefined), [])
  useEffect(() => {
    if (inventory && settings?.onboarded) refreshSignal()
  }, [inventory, usage, settings?.onboarded, refreshSignal])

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
  const projects = useMemo(() => (inventory?.projects ?? []).map((p) => ({ path: p.path, name: p.name })).sort((a, b) => a.name.localeCompare(b.name)), [inventory])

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
        {TABS.map((t) => (
          <button key={t.id} className={tab === t.id ? 'nav active' : 'nav'} onClick={() => goto(t.id)}>
            {t.label}
            {t.id === 'scout' && skillOutdated && <span className="signal-dot" title={tr('C’è una versione nuova di skill-evaluator', 'A new version of skill-evaluator is available')} />}
          </button>
        ))}
        <div className="side-foot">
          {updates.release && (
            <a className="update-link" href={updates.release.url} target="_blank" rel="noreferrer noopener">
              {tr(`${updates.release.tag} disponibile ↗`, `${updates.release.tag} available ↗`)}
            </a>
          )}
          <div className="muted small">v{info?.version}</div>
        </div>
      </nav>
      <main className="content">
        <header className="topbar">
          <div className="scanline">
            {status.running ? (
              <span className="pill run">{tr('Scansione in corso…', 'Scanning…')}</span>
            ) : (
              <span className="muted">
                {tr('Ultima scansione', 'Last scan')} {relTime(status.lastScanAt)}
                {inventory ? ` · ${inventory.durationMs} ms` : ''}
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
        <div className="page">
          {tab === 'settings' ? (
            <SettingsView ctx={ctx} updates={updates} />
          ) : tab === 'scout' ? (
            <ScoutView ctx={ctx} />
          ) : tab === 'sync' ? (
            <SyncView ctx={ctx} />
          ) : !inventory ? (
            <div className="empty">{status.running ? tr('Prima scansione in corso…', 'First scan in progress…') : tr('Nessuna scansione ancora disponibile. Avvia la prima con «Scansiona ora».', 'No scan available yet. Start the first one with “Scan now”.')}</div>
          ) : tab === 'dashboard' ? (
            <Dashboard ctx={ctx} inv={inventory} />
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
          context={`${tr('Scheda aperta', 'Open tab')}: ${TABS.find((t) => t.id === tab)?.label}${filter ? ` · ${tr('filtro', 'filter')}: ${filter}` : ''}${focus ? ` · ${focus}` : ''}`}
          onClose={() => setCopilot(false)}
          signal={signal}
          onAnalyzed={refreshSignal}
          starters={starts}
          draft={draft}
          projects={projects}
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
