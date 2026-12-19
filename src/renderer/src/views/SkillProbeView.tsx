import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { locale, tr } from '@shared/i18n'
import { projectKey, skillMatrix, type SkillMatrix, type SkillRow } from '@shared/skillProbe'
import type { Inventory, ProjectInfo, SkillObservation, SkillProbeResult } from '@shared/types'
import type { Ctx } from '../App'
import { relTime } from '../lib/model'
import { shortPath } from './InventoryView'
import './skillProbe.css'

type Family = SkillObservation['family']
type Job = { project: ProjectInfo; family: Family }
const engines: Family[] = ['claude', 'codex']
const label = { claude: 'Claude', codex: 'Codex' }
const installed = tr('Installate', 'Installed')
const available = tr('Disponibili', 'Available')
const injected = tr('Iniettate', 'Injected')
const expected = tr('Previste', 'Expected')
const errors = {
  missing: tr('CLI assente', 'CLI missing'),
  failed: tr('Verifica fallita', 'Check failed'),
  timeout: tr('Tempo scaduto', 'Timed out'),
  cancelled: tr('Interrotta', 'Stopped'),
  partial: tr('Lista parziale', 'Partial list')
}

function key(cwd: string, family: Family, platform: string) {
  return family + '|' + projectKey(cwd, platform)
}

export function SkillProbeView({ ctx }: { ctx: Ctx }) {
  const inv = ctx.inventory!
  const [query, setQuery] = useState(ctx.filter ?? '')
  const [engine, setEngine] = useState<Family | 'all'>('all')
  const [accounts, setAccounts] = useState({ claude: '', codex: '' })
  const [detail, setDetail] = useState<string>()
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
    }, () => { if (active) setNotice(tr('Ultime verifiche non disponibili.', 'Previous checks unavailable.')) })
    return () => {
      active = false
      if (running.current) stop()
    }
  }, [platform])

  function stop() {
    running.current = false
    void window.api.cancelSkillProbe().catch(() => setNotice(tr('Interruzione non riuscita. Attendo la fine della verifica.', 'Could not stop the check. Waiting for it to finish.')))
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
      setNotice(tr(`Verifiche concluse · ${completed}/${jobs.length}`, `Checks completed · ${completed}/${jobs.length}`))
    } catch {
      setNotice(tr('Avvio non riuscito. Aggiorna la scansione e riprova.', 'Could not start. Refresh the scan and try again.'))
    } finally {
      running.current = false
      setProgress(undefined)
    }
  }

  const history = useMemo(() => new Map(ctx.usage?.observations?.map((o) => [key(o.cwd, o.family, platform), o])), [ctx.usage, platform])
  const families = useMemo(() => engines.filter((f) => engine === 'all' || f === engine), [engine])
  const projects = useMemo(() => {
    const needle = query.trim().toLowerCase()
    const shown = inv.projects.filter((p) => query && query === ctx.filter ? p.path === query : p.path.toLowerCase().includes(needle))
    const last = (p: ProjectInfo) => Math.max(...families.map((f) => Date.parse(history.get(key(p.path, f, platform))?.t ?? '') || 0))
    return shown.sort((a, b) => last(b) - last(a) || a.name.localeCompare(b.name))
  }, [inv.projects, families, history, platform, query, ctx.filter])
  const jobsFor = (project: ProjectInfo) => families.map((family) => ({ project, family }))
  const jobs = projects.flatMap(jobsFor)
  const profiles = useMemo(() => {
    const ids = (f: Family) => [...new Set(inv.locations.flatMap((l) => l.account && l.consumers.includes(`orca-${f}`) ? [l.account] : []))]
    return { claude: ids('claude'), codex: ids('codex') }
  }, [inv])
  const account = (f: Family) => profiles[f].includes(accounts[f]) ? accounts[f] : ''

  return (
    <div className="stack-sm skill-probe">
      <section className="stack-sm">
        <div className="probe-key">
          <div><b>{installed}</b>{tr('Nell’inventario, anche se disattivate.', 'In the inventory, including disabled skills.')}</div>
          <div><b>{available}</b>{tr('Attive nel catalogo della CLI standard.', 'Enabled in the standard CLI catalog.')}</div>
          <div><b>{injected}</b>{tr('Nomi nel contesto della sessione, anche se mai usati.', 'Names in the session context, even if never used.')}</div>
        </div>
        <div className="filters small">
          {tr('Profili per l’inventario', 'Inventory profiles')}
          {families.map((f) => (
            <select key={f} aria-label={tr(`Profilo ${label[f]}`, `${label[f]} profile`)} value={account(f)} onChange={(e) => setAccounts({ ...accounts, [f]: e.target.value })}>
              <option value="">{label[f]} Desktop</option>
              {profiles[f].map((id) => <option key={id} value={id} title={id}>Orca · {label[f]} · {id.slice(0, 8)}</option>)}
            </select>
          ))}
        </div>
        <div className="small muted">
          {tr(
            'Il profilo cambia solo l’inventario e le previsioni. L’ultima lista registrata per cartella può provenire da un altro account o da Orca. La verifica aggiorna solo il catalogo CLI, senza inviare prompt.',
            'The profile only changes inventory and estimates. The latest list recorded for a folder may come from another account or Orca. A check only refreshes the CLI catalog, without sending a prompt.'
          )}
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
            {tr('Verifica i progetti visibili', 'Check visible projects')} ({projects.length})
          </button>
        </div>
        {progress ? (
          <div className="callout neutral probe-progress" role="status">
            <div>
              <b>{progress.index}/{progress.total}</b> · {label[progress.job.family]} · {progress.job.project.name}
              <div className="small muted">{tr('Uscire dalla scheda interrompe le verifiche.', 'Leaving this tab stops the checks.')}</div>
            </div>
            <button className="btn" onClick={stop}>{tr('Interrompi', 'Stop')}</button>
          </div>
        ) : notice && <div role="status">{notice}</div>}
        {!projects.length ? (
          <div className="empty">{inv.projects.length ? tr('Nessun progetto corrispondente.', 'No matching projects.') :
            <button className="btn" onClick={() => ctx.goto('settings')}>{tr('Aggiungi cartelle in Impostazioni', 'Add folders in Settings')}</button>}
          </div>
        ) : (
          <table className="table probe-overview">
            <thead>
              <tr>
                <th>{tr('Progetto e motore', 'Project and engine')}</th>
                <th className="center">{installed}</th>
                <th className="center">{available}</th>
                <th className="center">{injected}</th>
              </tr>
            </thead>
            {projects.map((p) => (
              <tbody key={p.path}>
                <tr>
                  <td colSpan={4} className="probe-project">
                    <div className="row">
                      <div title={p.path}>
                        <b>{p.name}</b>
                        <span className="small muted probe-path">{shortPath(p.path)}</span>
                      </div>
                      <button className="btn small" aria-label={tr(`Verifica ${p.name}`, `Check ${p.name}`)} disabled={!!progress} onClick={() => setConfirm(jobsFor(p))}>{tr('Verifica', 'Check')}</button>
                    </div>
                  </td>
                </tr>
                {families.map((f) => {
                  const id = key(p.path, f, platform)
                  return (
                    <EngineRow key={id} inv={inv} project={p} family={f} account={account(f)}
                      session={history.get(id)} cli={results.get(id)} days={ctx.usage?.days}
                      probing={progress?.job.project.path === p.path && progress.job.family === f}
                      open={detail === id} setDetail={setDetail} />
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
            <h3 id="probe-title">{tr('Avviare la verifica?', 'Start check?')}</h3>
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

type EngineProps = {
  inv: Inventory
  project: ProjectInfo
  family: Family
  account: string
  session?: SkillObservation
  cli?: SkillProbeResult
  days?: number
  probing: boolean
  open: boolean
  setDetail: (id?: string) => void
}

const stamp = (t: string) => new Date(t).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' })

const EngineRow = memo(function EngineRow({ inv, project, family, account, session, cli, days, probing, open, setDetail }: EngineProps) {
  const toggle = () => setDetail(open ? undefined : key(project.path, family, inv.platform))
  const matrix = useMemo(() => skillMatrix(inv, account ? `orca-${family}` : family, project.path, cli, session, account || undefined),
    [inv, account, family, project, cli, session])
  const profile = account ? `Orca · ${label[family]} · ${account.slice(0, 8)}` : `${label[family]} Desktop`
  const noSession = days ? tr(`Nessuna lista in ${days} gg`, `No list in ${days} days`) : tr('Lettura…', 'Reading…')
  return (
    <>
      <tr className={`trow probe-row${open ? ' open' : ''}`} data-session={session ? 'yes' : undefined} onClick={toggle}>
        <td>
          <button className="probe-expand" aria-expanded={open} aria-label={`${project.name} · ${label[family]}`}>
            <span className="caret">{open ? '▾' : '▸'}</span>
            <i className="dot" style={{ background: `var(--${family})` }} />
            {label[family]}
          </button>
        </td>
        <td className="center" title={profile}><b>{matrix.installed}</b></td>
        <td className="center">
          {probing ? <span className="pill run">{tr('In corso…', 'Running…')}</span> :
            <Count n={matrix.available} t={cli?.t} partial={cli?.error === 'partial'} empty={cli?.error ? errors[cli.error] : tr('Da verificare', 'Not checked')} />}
        </td>
        <td className="center"><Count n={matrix.injected} t={session?.t} partial={session?.partial} empty={noSession} /></td>
      </tr>
      {open && (
        <tr className="probe-detail">
          <td colSpan={4}>
            <div className="probe-sources small">
              <span title={account || profile}>{profile} · {stamp(inv.scannedAt)}</span>
              {cli && <span>CLI · {stamp(cli.t)}{cli.error && ` · ${errors[cli.error]}`}</span>}
              {session && <span>{tr('Sessione', 'Session')} · {stamp(session.t)}{session.partial && ` · ${errors.partial}`}</span>}
            </div>
            <Matrix matrix={matrix} />
          </td>
        </tr>
      )}
    </>
  )
})

function Count({ n, t, partial, empty }: { n: number | null; t?: string; partial?: boolean; empty: string }) {
  if (partial) return <span className="status warn" title={t && stamp(t)}>{n ? `≥${n} · ` : ''}{errors.partial}</span>
  if (n === null) return <span className={t ? 'status warn' : 'small muted'} title={t && stamp(t)}>{empty}</span>
  return <span title={t && stamp(t)}><b>{n}</b>{t && <span className="muted small probe-time">{relTime(t)}</span>}</span>
}

const filters: { title: string; matches: (row: SkillRow) => boolean }[] = [
  { title: tr('Tutte le skill', 'All skills'), matches: () => true },
  { title: tr('Differenze tra le tre liste', 'Differences across lists'), matches: (r) =>
    (r.available !== null && r.available !== r.installed) || (r.injected !== null && r.injected !== r.installed) },
  { title: tr('Iniettate fuori inventario', 'Injected outside inventory'), matches: (r) => !!r.injected && !r.installed },
  { title: tr('Iniettate fuori catalogo CLI', 'Injected outside CLI catalog'), matches: (r) => !!r.injected && r.available === false },
  { title: tr('Disponibili ma non iniettate', 'Available but not injected'), matches: (r) => !!r.available && r.injected === false },
  { title: tr('Differenze dalla previsione', 'Differences from estimate'), matches: (r) =>
    (r.available !== null && r.available !== r.expected) || (r.injected !== null && r.injected !== r.expected) },
  { title: tr('Nomi ripetuti', 'Repeated names'), matches: (r) => r.installedCopies > 1 || r.cliEntries > 1 || r.sessionEntries > 1 },
  { title: 'Curated', matches: (r) => r.origin === 'curated' },
  { title: 'Orca', matches: (r) => r.origin === 'orca' }
]

function Matrix({ matrix }: { matrix: SkillMatrix }) {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState(0)
  const needle = query.trim().toLowerCase()
  const rows = matrix.rows.filter((r) => r.name.toLowerCase().includes(needle) && filters[filter].matches(r))
  return (
    <div className="stack-sm">
      <div className="filters">
        <input type="search" placeholder={tr('Cerca skill…', 'Search skills…')} value={query} onChange={(e) => setQuery(e.target.value)} />
        <select value={filter} aria-label={tr('Confronto', 'Comparison')} onChange={(e) => setFilter(Number(e.target.value))}>
          {filters.map((f, index) => <option key={f.title} value={index}>{f.title}</option>)}
        </select>
        <span className="small muted">{rows.length}/{matrix.rows.length} {tr('nomi', 'names')}</span>
      </div>
      <div className="probe-legend small">
        <span>{tr(`Stima dai file · ${matrix.expected} skill attive`, `Estimate from files · ${matrix.expected} active skills`)}</span>
        <span>— {tr('dato ignoto', 'unknown')}</span>
        <span>×2 {tr('nome ripetuto', 'repeated name')}</span>
      </div>
      {!rows.length ? <div className="muted">{tr('Nessuna skill da mostrare.', 'No skills to show.')}</div> : (
        <div className="probe-scroll">
          <table className="table compact probe-matrix">
            <thead>
              <tr>
                <th>{tr('Nome', 'Name')}</th>
                <th className="center">{installed}</th>
                <th className="center">{available}</th>
                <th className="center">{injected}</th>
                <th className="center probe-expected">{expected}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.name}>
                  <td className="mono">
                    {r.name}
                    {r.origin && <span className="tag">{r.origin === 'curated' ? 'Curated' : 'Orca'}</span>}
                  </td>
                  <State value={r.installed} count={r.installedCopies} />
                  <State value={r.available} count={r.cliEntries} />
                  <State value={r.injected} count={r.sessionEntries} />
                  <td className="center small probe-expected">{r.expected ? tr('Attiva', 'Active') : tr('No', 'No')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

function State({ value, count }: { value: boolean | null; count: number }) {
  return (
    <td className="center small">
      {value ? <b className="probe-yes">{tr('Sì', 'Yes')}</b> : <span className="muted">{value === false ? 'No' : '—'}</span>}
      {count > 1 && <span className="probe-repeat"> ×{count}</span>}
    </td>
  )
}
