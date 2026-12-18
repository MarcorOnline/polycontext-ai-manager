import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { locale, tr } from '@shared/i18n'
import { compareSkills } from '@shared/skillProbe'
import type { Inventory, ProjectInfo, SkillObservation, SkillProbeResult } from '@shared/types'
import type { Ctx } from '../App'
import { relTime } from '../lib/model'
import { shortPath } from './InventoryView'
import './skillProbe.css'

type Family = SkillObservation['family']
type Job = { project: ProjectInfo; family: Family }
const engines: Family[] = ['claude', 'codex']
const label = { claude: 'Claude', codex: 'Codex' }
const errors = {
  missing: tr('CLI assente', 'CLI missing'),
  failed: tr('Sonda fallita', 'Probe failed'),
  timeout: tr('Tempo scaduto', 'Timed out'),
  cancelled: tr('Interrotta', 'Stopped'),
  partial: tr('Lista parziale', 'Partial list')
}

function key(cwd: string, family: Family, platform: string) {
  const dir = platform === 'win32' ? cwd.replaceAll('/', '\\').toLowerCase() : cwd
  return family + '|' + dir.replace(/[\\/]+$/, '')
}

export function SkillProbeView({ ctx }: { ctx: Ctx }) {
  const inv = ctx.inventory!
  const [query, setQuery] = useState(ctx.filter ?? '')
  const [engine, setEngine] = useState<Family | 'all'>('all')
  const [accounts, setAccounts] = useState({ claude: '', codex: '' })
  const [results, setResults] = useState(new Map<string, SkillProbeResult>())
  const [confirm, setConfirm] = useState<Job[]>()
  const [progress, setProgress] = useState<{ job: Job; index: number; total: number }>()
  const [notice, setNotice] = useState('')
  const running = useRef(false)
  const { platform } = inv
  useEffect(() => {
    let active = true
    void window.api.getSkillProbes().then((items) => {
      if (active) setResults((prev) => new Map([...items.map((r) => [key(r.cwd, r.family, platform), r] as const), ...prev]))
    }, () => { if (active) setNotice(tr('Ultime sonde non disponibili.', 'Previous probes unavailable.')) })
    return () => {
      active = false
      if (running.current) stop()
    }
  }, [platform])

  function stop() {
    running.current = false
    void window.api.cancelSkillProbe().catch(() => setNotice(tr('Interruzione non riuscita. Attendo la fine della sonda.', 'Could not stop the probe. Waiting for it to finish.')))
  }

  async function run(jobs: Job[]) {
    if (running.current) return
    running.current = true
    setConfirm(undefined)
    setNotice('')
    let completed = 0
    try {
      for (const job of jobs) {
        if (!running.current) break
        const { project, family } = job
        setProgress({ job, index: completed + 1, total: jobs.length })
        const result = await window.api.probeSkills(project.path, family)
        setResults((prev) => new Map(prev).set(key(project.path, family, platform), result))
        if (result.error === 'cancelled') break
        completed++
      }
      setNotice(tr(`Sonde concluse · ${completed}/${jobs.length}`, `Probes completed · ${completed}/${jobs.length}`))
    } catch {
      setNotice(tr('Avvio non riuscito. Aggiorna la scansione e riprova.', 'Could not start. Refresh the scan and try again.'))
    } finally {
      running.current = false
      setProgress(undefined)
    }
  }

  const history = useMemo(() => new Map(ctx.usage?.observations?.map((o) => [key(o.cwd, o.family, platform), o])), [ctx.usage, platform])
  const families = engines.filter((f) => engine === 'all' || f === engine)
  const needle = query.trim().toLowerCase()
  const projects = inv.projects.filter((p) => query && query === ctx.filter ? p.path === query : p.path.toLowerCase().includes(needle))
  const observed = (p: ProjectInfo) => families.some((f) => history.has(key(p.path, f, platform)))
  projects.sort((a, b) => Number(observed(b)) - Number(observed(a)) || a.name.localeCompare(b.name))
  const jobsFor = (project: ProjectInfo) => families.map((family) => ({ project, family }))
  const jobs = projects.flatMap(jobsFor)
  const profiles = useMemo(() => {
    const ids = (f: Family) => [...new Set(inv.locations.flatMap((l) => l.account && l.consumers.includes(`orca-${f}`) ? [l.account] : []))]
    return { claude: ids('claude'), codex: ids('codex') }
  }, [inv])
  const account = (f: Family) => profiles[f].includes(accounts[f]) ? accounts[f] : ''

  return (
    <div className="stack skill-probe">
      <section className="card">
        <div>
          <b>{tr('Skill nel contesto iniziale', 'Skills in the initial context')}</b>
          <div className="muted small">{tr(
            'Per ogni cartella, confronta l’ultima lista trovata nelle sessioni con la previsione attuale. L’app e l’account della sessione sono incerti. Le differenze possono dipendere anche da modifiche successive o da skill cloud.',
            'Compare the latest session list found in each folder with the current estimate. The session app and account are uncertain. Later changes or cloud skills can also explain differences.'
          )}</div>
        </div>
        <div className="filters small">
          {tr('Confronta le sessioni con', 'Compare sessions with')}
          {families.map((f) => (
            <select key={f} aria-label={tr(`Previsione ${label[f]}`, `${label[f]} estimate`)} value={account(f)} onChange={(e) => setAccounts({ ...accounts, [f]: e.target.value })}>
              <option value="">{label[f]} Desktop</option>
              {profiles[f].map((id) => <option key={id} value={id} title={id}>Orca · {label[f]} · {id.slice(0, 8)}</option>)}
            </select>
          ))}
        </div>
      </section>
      <div className="stack-sm">
        <div className="filters">
          <input placeholder={tr('Filtra per percorso…', 'Filter by path…')} value={query} onChange={(e) => setQuery(e.target.value)} />
          <select aria-label={tr('Motore', 'Engine')} value={engine} onChange={(e) => setEngine(e.target.value as typeof engine)}>
            <option value="all">{tr('Entrambi i motori', 'Both engines')}</option>
            {engines.map((f) => <option key={f} value={f}>{label[f]}</option>)}
          </select>
          <button className="btn primary" disabled={!jobs.length || !!progress} onClick={() => setConfirm(jobs)}>
            {tr('Sonda i progetti visibili', 'Probe visible projects')} ({projects.length})
          </button>
        </div>
        <div className="small muted">
          {tr('La sonda legge il catalogo della CLI standard e lo confronta con la previsione Desktop, senza inviare prompt. ', 'The probe reads the standard CLI catalog and compares it with the Desktop estimate without sending a prompt. ')}
          <b className="probe-extra">+</b> {tr('solo nella lista', 'only in list')} · <b className="probe-absent">−</b> {tr('solo nella previsione', 'only in estimate')}
        </div>
        {progress ? (
          <div className="callout neutral probe-progress" role="status">
            <div>
              <b>{progress.index}/{progress.total}</b> · {label[progress.job.family]} · {progress.job.project.name}
              <div className="small muted">{tr('Uscire dalla scheda interrompe le sonde.', 'Leaving this tab stops the probes.')}</div>
            </div>
            <button className="btn" onClick={stop}>{tr('Interrompi', 'Stop')}</button>
          </div>
        ) : notice && <div role="status">{notice}</div>}
        {!projects.length ? (
          <div className="empty">{inv.projects.length ? tr('Nessun progetto corrispondente.', 'No matching projects.') :
            <button className="btn" onClick={() => ctx.goto('settings')}>{tr('Aggiungi cartelle in Impostazioni', 'Add folders in Settings')}</button>}
          </div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>{tr('Progetto', 'Project')}</th>
                <th>{tr('Motore', 'Engine')}</th>
                <th>{tr('Sessione', 'Session')} {ctx.usage && <span className="unit">· {ctx.usage.days} {tr('gg', 'days')}</span>}</th>
                <th>{tr('Sonda CLI', 'CLI probe')}</th>
              </tr>
            </thead>
            {projects.map((p) => (
              <tbody key={p.path}>
                {families.map((f, index) => {
                  const id = key(p.path, f, platform)
                  return (
                    <tr key={f}>
                      {index === 0 && (
                        <td rowSpan={families.length} title={p.path}>
                          <b>{p.name}</b>
                          <div className="small muted probe-path">{shortPath(p.path)}</div>
                          <button className="btn small" aria-label={tr(`Sonda ${p.name}`, `Probe ${p.name}`)} disabled={!!progress} onClick={() => setConfirm(jobsFor(p))}>{tr('Sonda', 'Probe')}</button>
                        </td>
                      )}
                      <td><span className={`tag ${f === 'claude' ? 'skill' : 'mcp'}`}>{label[f]}</span></td>
                      <td><Reading inv={inv} project={p.path} data={history.get(id)} account={account(f)} empty={ctx.usage ? tr('Nessuna lista', 'No list') : tr('Lettura…', 'Reading…')} /></td>
                      <td>{progress?.job.project.path === p.path && progress.job.family === f
                        ? <span className="pill run">{tr('In corso…', 'Running…')}</span>
                        : <Reading inv={inv} project={p.path} data={results.get(id)} empty={tr('Da sondare', 'Not probed')} />}</td>
                    </tr>
                  )
                })}
              </tbody>
            ))}
          </table>
        )}
      </div>
      {confirm && (
        <div className="modal-backdrop" onClick={() => setConfirm(undefined)}>
          <div className="modal" role="dialog" aria-modal aria-labelledby="probe-title" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => { if (e.key === 'Escape') setConfirm(undefined) }}>
            <h3 id="probe-title">{tr('Avviare la sonda?', 'Start probing?')}</h3>
            <p>{tr(
              'PolyContext avvia le CLI una alla volta con il profilo utente standard, senza aprire una chat. Possono leggere le impostazioni del progetto, usare la rete e aggiornare le cache. Procedi solo per progetti di cui ti fidi.',
              'PolyContext starts each CLI in turn with the standard user profile, without opening a chat. They may read project settings, use the network and update caches. Only continue for projects you trust.'
            )}</p>
            <ul className="confirm-list mono">
              {confirm.map(({ project, family }) => <li key={family + project.path}>{label[family]} · {project.path}</li>)}
            </ul>
            <div className="row end">
              <button className="btn" autoFocus onClick={() => setConfirm(undefined)}>{tr('Annulla', 'Cancel')}</button>
              <button className="btn primary" onClick={() => void run(confirm)}>{tr('Avvia', 'Start')} ({confirm.length})</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

const Reading = memo(function Reading({ inv, project, data, account, empty }: { inv: Inventory; project: string; data?: SkillProbeResult; account?: string; empty: string }) {
  const [open, setOpen] = useState(false)
  const diff = useMemo(() => {
    if (!data || (data.error && (data.error !== 'partial' || !data.names.length))) return
    return compareSkills(inv, account ? `orca-${data.family}` : data.family, project, data.names, account || undefined)
  }, [inv, data, project, account])
  if (!data) return <span className="small muted">{empty}</span>
  const time = <div className="small muted" title={new Date(data.t).toLocaleString(locale())}>{relTime(data.t)}</div>
  if (!diff) return <><span className="status warn">{errors[data.error!]}</span>{time}</>
  const { both, onlyObserved, onlyExpected } = diff
  const partial = data.error === 'partial'
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        <b>{onlyObserved.length + both.length}</b>
        {!!onlyObserved.length && <span className="probe-extra"> +{onlyObserved.length}</span>}
        {!partial && !!onlyExpected.length && <span className="probe-absent"> −{onlyExpected.length}</span>}
        {partial && <div className="status warn">{errors.partial}</div>}
        {time}
      </summary>
      {open && <div className="probe-lists">
        <Names title={tr('Solo nella lista', 'Only in list')} names={onlyObserved} />
        {!partial && <Names title={tr('Solo nella previsione', 'Only in estimate')} names={onlyExpected} />}
        <Names title={tr('In entrambe', 'In both')} names={both} />
      </div>}
    </details>
  )
})

function Names({ title, names }: { title: string; names: string[] }) {
  if (!names.length) return null
  return (
    <div className="probe-names small">
      <b>{title} ({names.length})</b>
      {names.map((name) => <div key={name} className="mono">{name}</div>)}
    </div>
  )
}
