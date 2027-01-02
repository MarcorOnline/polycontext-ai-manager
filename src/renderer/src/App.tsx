import { useCallback, useEffect, useMemo, useReducer, useState } from 'react'
import type { CloudState } from '@shared/cloud'
import { tr } from '@shared/i18n'
import type { AppInfo, CopilotSignal, Inventory, McpProfileResult, ScanStatus, Settings, SkillUsage, SyncNotice, UpdateStatus } from '@shared/types'
import { CopilotPanel } from './copilot/CopilotPanel'
import { scoutExamples, starters } from './copilot/prompts'
import { isFault, relTime, type ProfileMap } from './lib/model'
import { engines, jobProjects, pendingProbes, type PendingProbes } from './lib/probe'
import { useProbes, type Probes } from './lib/useProbes'
import { AgentSkillOffer } from './views/AgentSkill'
import { AgentsView } from './views/AgentsView'
import { cloudTodo, CloudView } from './views/CloudView'
import { Guide } from './views/Guide'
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
  // Le stesse skill, plugin, MCP e istruzioni viste per agente o una per una.
  agents: tr('Agenti', 'Agents'),
  inventory: tr('Elementi', 'Items'),
  probe: tr('Sonda', 'Probe'),
  projects: tr('Progetti', 'Projects'),
  cloud: tr('I tuoi PC', 'Your computers'),
  sync: tr('Archivio e backup', 'Library and backups'),
  scout: tr('Valutatore di skill', 'Skill evaluator'),
  settings: tr('Impostazioni', 'Settings')
}
type Tab = keyof typeof LABELS | 'mcp'
const ICONS: Record<keyof typeof LABELS, string> = {
  agents: 'M3 4h5v16H3z M9.5 4h5v16h-5z M16 4h5v16h-5z',
  inventory: 'M8 6h13 M8 12h13 M8 18h13 M3.5 6h.01 M3.5 12h.01 M3.5 18h.01',
  probe: 'M3 17a9 9 0 1 1 18 0 M12 17l4-6 M3 17h2 M19 17h2 M12 8v2 M10.8 17a1.2 1.2 0 1 0 2.4 0 1.2 1.2 0 1 0-2.4 0',
  projects: 'M3 19V5h7l2 3h9v11z M3 11h18',
  cloud: 'M17 9V4H2v11h9 M7 19h4 M14 12h8v8h-8z M14 17h8',
  sync: 'M3 10a9 9 0 0 1 16-3l1 2 M15 9h5V4 M21 14a9 9 0 0 1-16 3l-1-2 M9 15H4v5',
  scout: 'M8 3h8 M10 3v6L4 19q-1 2 2 2h12q3 0 2-2L14 9V3 M7 14h10',
  settings: 'M3 6h4m4 0h10 M3 12h10m4 0h4 M3 18h4m4 0h10 M7 6a2 2 0 1 0 4 0 2 2 0 1 0-4 0 M13 12a2 2 0 1 0 4 0 2 2 0 1 0-4 0 M7 18a2 2 0 1 0 4 0 2 2 0 1 0-4 0'
}
const HINTS: Partial<Record<keyof typeof LABELS, string>> = {
  agents: tr('Cosa ha ogni agente: istruzioni, skill e server MCP', 'What each agent has: instructions, skills and MCP servers'),
  inventory: tr('Ogni skill, plugin e server MCP: dove è acceso e quanto pesa', 'Every skill, plugin and MCP server: where it is on and how much it weighs'),
  cloud: tr('Il tuo archivio su GitHub: backup e stesse skill su ogni PC', 'Your library on GitHub: a backup, and the same skills on every computer'),
  probe: tr('Avvia agenti e server MCP per leggere quali skill sono disponibili e quanto pesano gli strumenti', 'Starts agents and MCP servers to read which skills are available and how much the tools weigh')
}
/** Viste su agenti e progetti; sotto, gli strumenti. */
const VIEWS = ['agents', 'inventory', 'projects'] as const

type Toast = SyncNotice & { tab?: Tab; filter?: string }

export interface Ctx {
  info: AppInfo
  settings: Settings
  inventory: Inventory | null
  status: ScanStatus
  profiles: ProfileMap
  running: Set<string>
  /** La coda della Sonda: continua anche cambiando scheda. */
  probes: Probes
  /** Uso delle skill negli ultimi 30 giorni; undefined finché non è pronto. */
  usage?: SkillUsage
  /** Restituisce le impostazioni salvate davvero: il main può correggere un valore fuori dai limiti. */
  saveSettings: (p: Partial<Settings>) => Promise<Settings>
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
  const [tab, setTab] = useState<Tab>('agents')
  // Ogni apertura con un filtro riparte da capo, anche se la vista è già aperta: la guida resta accanto.
  const [visit, setVisit] = useState(0)
  const [step, setStep] = useState<number>()
  const checks = tab === 'probe' || tab === 'mcp'
  const section = checks ? 'probe' : tab === 'sync' ? 'inventory' : tab
  const [filter, setFilter] = useState<string>()
  const [focus, setFocus] = useState<string>()
  const [notice, setNotice] = useState<Toast>()
  const [usage, setUsage] = useState<SkillUsage>()
  // L'assistente AI parte aperto; chiuso resta chiuso fino al prossimo avvio.
  const [copilot, setCopilot] = useState<boolean>()
  const [draft, setDraft] = useState<{ text: string; n: number }>()
  const [signal, setSignal] = useState<CopilotSignal | null>()
  const [cloud, setCloud] = useState<CloudState>()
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
    void window.api.cloudState().then(setCloud, () => undefined)
    const offs = [
      window.api.onUpdateStatus(setUpdates),
      window.api.onSettings(setSettings),
      window.api.onCloud(setCloud),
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

  const saveSettings = useCallback(async (p: Partial<Settings>) => {
    const next = await window.api.updateSettings(p)
    setSettings(next)
    return next
  }, [])
  const profile = useCallback((hashes: string[], force: boolean) => {
    setRunning((prev) => new Set([...prev, ...hashes]))
    return window.api.profileMcp(hashes, force)
  }, [])
  const measure = useCallback((hashes: string[]) => profile(hashes, false), [profile])
  const probes = useProbes(info?.platform ?? '', measure)
  const engine = settings?.skillProbe.engine
  const pending = useMemo(
    () => (inventory && engine && probes.results ? pendingProbes(inventory, profiles, running, probes.results, engine, settings) : undefined),
    [inventory, profiles, running, probes.results, engine, settings]
  )
  const atStart = info?.assistantAtStart ?? false
  const goto = useCallback((t: Tab, f?: string) => {
    setFilter(f)
    setFocus(undefined)
    setTab(t)
    if (f) setVisit((n) => n + 1)
    // Il valutatore si usa dalla chat di Poly: la scheda la apre, con gli esempi (non negli screenshot senza il copilota finto).
    if (t === 'scout' && atStart) setCopilot(true)
  }, [atStart])

  useEffect(() => {
    if (settings?.onboarded) void window.api.agentSkillState().then((s) => setSkillOutdated(s.enabled && s.state === 'outdated'), () => undefined)
  }, [settings?.onboarded, settings?.scout.agentSkill, tab])

  // Segnale locale dell'assistente AI, senza agente: si ricalcola con ogni scansione e con l'uso delle skill aggiornato.
  const [revision, refreshSignal] = useReducer((n: number) => n + 1, 0)
  useEffect(() => {
    if (!inventory || !settings?.onboarded) return
    let current = true
    void window.api.copilotSignal().then(
      (s) => { if (current) setSignal(s) },
      () => { if (current) setSignal(null) }
    )
    return () => { current = false }
  }, [inventory, usage, settings?.onboarded, settings?.keep, revision, tab])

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
    () => (info && settings ? { info, settings, inventory, status, profiles, running, probes, usage, saveSettings, profile: (hashes, force) => void profile(hashes, force), goto, filter, ask, setFocus } : undefined),
    [info, settings, inventory, status, profiles, running, probes, usage, saveSettings, profile, goto, filter, ask]
  )

  if (!ctx) return <div className="boot">{tr('Caricamento…', 'Loading…')}</div>
  if (!ctx.settings.onboarded) return <Onboarding ctx={ctx} />
  // skill-evaluator si propone una volta, al primo avvio dopo l'onboarding: in Impostazioni nessuno la cercherebbe.
  const offer = ctx.settings.scout.agentSkill && !ctx.settings.scout.agentSkillOffered

  async function probeAll({ jobs, servers }: PendingProbes) {
    const hashes = [...servers.keys()]
    const outcome = await probes.run(jobs, hashes)
    if (!outcome || outcome.end === 'stopped') return
    const bad = new Set((await window.api.getProfiles()).filter(isFault).map((p) => p.configHash))
    const failed = hashes.filter((h) => bad.has(h)).length
    const errors = outcome.errors + failed
    setNotice({
      level: errors || outcome.end === 'failed' ? 'warn' : 'info',
      title: outcome.end === 'failed' ? tr('Sonda interrotta da un errore', 'Probe stopped by an error') : tr('Sonda conclusa', 'Probe finished'),
      detail: outcome.end === 'failed' ? tr('Aggiorna la scansione e riprova.', 'Refresh the scan and try again.')
        : errors ? tr(`${probeCount(jobs, servers.size)}. Letture non riuscite: ${errors}. Apri per i dettagli.`, `${probeCount(jobs, servers.size)}. Failed reads: ${errors}. Open for details.`)
          : probeCount(jobs, servers.size),
      ...(failed ? { tab: 'mcp', filter: 'failed' } : { tab: 'probe' })
    })
  }

  const todo = cloud ? cloudTodo(cloud, ctx.settings).count : 0
  const nav = (id: keyof typeof LABELS) => (
    <button key={id} aria-label={id === 'cloud' && todo ? `${LABELS.cloud}, ${tr(`${todo} da decidere`, `${todo} to decide`)}` : undefined} aria-current={section === id ? 'page' : undefined} className="nav" title={HINTS[id]} onClick={() => goto(id)}>
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d={ICONS[id]} />
      </svg>
      {LABELS[id]}
      {id === 'scout' && skillOutdated && <span className="signal-dot" title={tr('C’è una versione nuova di skill-evaluator', 'A new version of skill-evaluator is available')} />}
      {id === 'cloud' && todo > 0 && <span className="nav-count">{todo > 99 ? '99+' : todo}</span>}
      {id === 'cloud' && cloud?.phase === 'review' && <span className="signal-dot" title={tr('Il collegamento aspetta la tua conferma', 'The connection is waiting for your confirmation')} />}
    </button>
  )
  const title = LABELS[section]
  const detail = tab === 'sync' ? LABELS.sync : checks ? (tab === 'mcp' ? tr('Server MCP', 'MCP servers') : tr('Skill', 'Skills')) : undefined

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
        {inventory && <Guide ctx={ctx} inv={inventory} step={step} setStep={setStep} signal={signal} />}
        {VIEWS.map(nav)}
        <div className="nav-tools">
          <div className="nav-row">
            {nav('probe')}
            <ProbeButton probes={probes} pending={pending} onRun={(p) => void probeAll(p)} />
          </div>
          {nav('scout')}
          {nav('cloud')}
        </div>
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
        <div className="page" key={tab + (filter ?? '') + visit}>
          <h1>{title}</h1>
          {section === 'inventory' && <div className="check-tabs" role="group" aria-label={LABELS.inventory}>
            <button aria-pressed={tab === 'inventory'} onClick={() => goto('inventory')}>{tr('Elenco', 'List')}</button>
            <button aria-pressed={tab === 'sync'} onClick={() => goto('sync')}>{LABELS.sync}</button>
          </div>}
          {checks && <div className="check-tabs" role="group" aria-label={LABELS.probe}>
            <button aria-pressed={tab === 'probe'} onClick={() => goto('probe')}>{tr('Skill', 'Skills')}</button>
            <button aria-pressed={tab === 'mcp'} onClick={() => goto('mcp')}>{tr('Server MCP', 'MCP servers')}</button>
          </div>}
          {tab === 'settings' ? (
            <SettingsView ctx={ctx} updates={updates} />
          ) : tab === 'scout' ? (
            <ScoutView ctx={ctx} />
          ) : tab === 'sync' ? (
            <SyncView ctx={ctx} />
          ) : tab === 'cloud' ? (
            <CloudView ctx={ctx} state={cloud} onState={setCloud} />
          ) : !inventory ? (
            <div className="empty">{status.running ? tr('Prima scansione in corso…', 'First scan in progress…') : tr('Nessuna scansione ancora disponibile. Avvia la prima con «Scansiona ora».', 'No scan available yet. Start the first one with “Scan now”.')}</div>
          ) : tab === 'agents' ? (
            <AgentsView ctx={ctx} inv={inventory} />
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
      <div className="toast-area" role="status">
        {notice && (
          <button className={`toast ${notice.level}`} onClick={() => goto(notice.tab ?? 'sync', notice.filter)}>
            <b>{notice.title}</b>
            <span>{notice.detail}</span>
          </button>
        )}
      </div>
    </div>
  )
}

function probeCount(jobs: PendingProbes['jobs'], servers: number): string {
  const projects = jobProjects(jobs)
  return [
    projects && tr(`${projects} ${projects === 1 ? 'progetto' : 'progetti'}`, `${projects} ${projects === 1 ? 'project' : 'projects'}`),
    servers && tr(`${servers} server MCP`, `${servers} MCP ${servers === 1 ? 'server' : 'servers'}`)
  ].filter(Boolean).join(', ')
}

/** Accanto a «Sonda»: quanto resta da leggere. Un clic avvia tutto senza altre conferme, un altro interrompe. */
function ProbeButton({ probes, pending, onRun }: { probes: Probes; pending?: PendingProbes; onRun: (p: PendingProbes) => void }) {
  const running = probes.left !== undefined
  const n = running ? probes.left! : pending ? jobProjects(pending.jobs) + pending.servers.size : 0
  if (!running && (!pending || !n)) return null
  let title = probes.stopping ? tr('Interruzione in corso…', 'Stopping…') : tr(`Interrompi la sonda (ne mancano ${n})`, `Stop the probe (${n} left)`)
  if (!running && pending) {
    const names = [...new Set(pending.servers.values())]
    const clis = engines.filter((f) => pending.jobs.some((j) => j.family === f)).map((f) => (f === 'claude' ? 'Claude Code' : f === 'opencode' ? 'OpenCode' : f === 'copilot' ? 'GitHub Copilot' : f === 'cursor' ? 'Cursor' : f === 'antigravity' ? 'Antigravity' : 'Codex'))
    const starts = [...clis, ...(names.length ? [tr('i server MCP', 'the MCP servers')] : [])]
    title = tr('Sonda tutti: ', 'Probe all: ') + probeCount(pending.jobs, pending.servers.size) + '.\n' +
      tr(`Avvia subito ${starts.join(' e ')}. Usalo solo se ti fidi di queste cartelle.`, `Immediately starts ${starts.join(' and ')}. Only use it if you trust these folders.`) +
      (names.length ? `\nServer MCP: ${names.slice(0, 8).join(', ')}${names.length > 8 ? ` +${names.length - 8}` : ''}` : '')
  }
  return (
    <button className={running ? 'probe-all running' : 'probe-all'} title={title} aria-label={title} disabled={probes.stopping} onClick={() => (running ? probes.stop() : onRun(pending!))}>
      <svg width="9" height="10" viewBox="0 0 9 10" fill="currentColor" aria-hidden>
        <path d={running ? 'M0.5 1h8v8h-8z' : 'M0.5 0.4v9.2L8.6 5z'} />
      </svg>
      {n > 99 ? '99+' : n}
    </button>
  )
}
