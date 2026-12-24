import { memo, useMemo, useState } from 'react'
import { locale, tr } from '@shared/i18n'
import { skillMatrix, type SkillMatrix, type SkillRow } from '@shared/skillProbe'
import type { Inventory, ProjectInfo, Settings, SkillObservation, SkillProbeResult } from '@shared/types'
import type { Ctx } from '../App'
import { relTime } from '../lib/model'
import { probeEngines, jobProjects, probeKey as key, type Family, type Job } from '../lib/probe'
import { shortPath } from './InventoryView'
import './skillProbe.css'

const label = { claude: 'Claude', codex: 'Codex', opencode: 'OpenCode', copilot: 'GitHub Copilot', cursor: 'Cursor', antigravity: 'Antigravity' }
const hasProfiles = (f: Family): f is SkillObservation['family'] => f === 'claude' || f === 'codex'
const installed = tr('Installate', 'Installed')
const available = tr('Disponibili', 'Available')
const injected = tr('Iniettate', 'Injected')
const expected = tr('Previste', 'Expected')
const errors = {
  missing: tr('CLI assente', 'CLI missing'),
  untrusted: tr('Progetto non autorizzato in Cursor', 'Project not trusted in Cursor'),
  failed: tr('Lettura fallita', 'Read failed'),
  timeout: tr('Tempo scaduto', 'Timed out'),
  cancelled: tr('Interrotta', 'Stopped'),
  partial: tr('Lista parziale', 'Partial list')
}

export function SkillProbeView({ ctx }: { ctx: Ctx }) {
  const inv = ctx.inventory!
  const [query, setQuery] = useState(ctx.filter ?? '')
  const [view, setView] = useState(ctx.settings.skillProbe)
  const engines = probeEngines(inv, 'all', ctx.settings)
  const engine = view.engine !== 'all' && engines.includes(view.engine) ? view.engine : 'all'
  const [detail, setDetail] = useState<string>()
  const [confirm, setConfirm] = useState<Job[]>()
  const [unsaved, setUnsaved] = useState('')
  const { results, progress, left, stopping } = ctx.probes
  const busy = left !== undefined
  const notice = unsaved || ctx.probes.notice
  const { platform } = inv

  // Le tendine restano come le ha lasciate l'utente, anche dopo un riavvio o un aggiornamento.
  function choose(patch: Partial<Settings['skillProbe']>) {
    const next = { ...view, ...patch }
    setView(next)
    void ctx.saveSettings({ skillProbe: next }).catch(() => setUnsaved(tr('Scelta non salvata: vale fino alla chiusura della scheda.', 'Choice not saved: it lasts until you leave this tab.')))
  }

  function run(jobs: Job[]) {
    setConfirm(undefined)
    setUnsaved('')
    void ctx.probes.run(jobs)
  }

  const history = useMemo(() => new Map(ctx.usage?.observations?.map((o) => [key(o.cwd, o.family, platform), o])), [ctx.usage, platform])
  const families = useMemo(() => probeEngines(inv, engine, ctx.settings), [inv, engine, ctx.settings])
  const projects = useMemo(() => {
    const needle = query.trim().toLowerCase()
    const shown = inv.projects.filter((p) => query && query === ctx.filter ? p.path === query : p.path.toLowerCase().includes(needle))
    const last = (p: ProjectInfo) => Math.max(...families.map((f) => Date.parse(history.get(key(p.path, f, platform))?.t ?? '') || 0))
    return shown.sort((a, b) => last(b) - last(a) || a.name.localeCompare(b.name))
  }, [inv.projects, families, history, platform, query, ctx.filter])
  const jobsFor = (project: ProjectInfo) => families.map((family) => ({ project, family }))
  const jobs = projects.flatMap(jobsFor)
  const profiles = useMemo(() => {
    const ids = (f: SkillObservation['family']) => [...new Set(inv.locations.flatMap((l) => l.account && l.consumers.includes(`orca-${f}`) ? [l.account] : []))]
    return { claude: ids('claude'), codex: ids('codex') }
  }, [inv])
  const account = (f: Family) => hasProfiles(f) && profiles[f].includes(view[f]) ? view[f] : ''

  if (!engines.length) return <p className="muted">{tr(
    'Per sondare le skill, mostra Claude o Codex oppure abilita la sonda di OpenCode, Cursor, GitHub Copilot o Antigravity in Impostazioni. Puoi comunque misurare i server MCP degli altri strumenti.',
    'Show Claude or Codex or enable the OpenCode, Cursor, GitHub Copilot or Antigravity probe in Settings to probe skills. You can still measure MCP servers from other tools.'
  )}</p>

  return (
    <div className="stack-sm skill-probe">
      <section className="stack-sm">
        <div className="probe-key">
          <div><b>{installed}</b>{tr('Nell’inventario, anche se disattivate.', 'In the inventory, including disabled skills.')}</div>
          <div><b>{available}</b>{tr('Attive nel catalogo della CLI standard.', 'Enabled in the standard CLI catalog.')}</div>
          <div><b>{injected}</b>{tr('Nomi nel contesto della sessione, anche se mai usati.', 'Names in the session context, even if never used.')}</div>
        </div>
        {families.some(hasProfiles) && <>
          <fieldset className="probe-profiles">
            <legend>{tr('Profili per l’inventario', 'Inventory profiles')}</legend>
            {families.filter(hasProfiles).map((f) => (
              <label key={f} className={f}>
                <i className="dot" />
                {label[f]}
                <select value={account(f)} onChange={(e) => choose({ [f]: e.target.value })}>
                  <option value="">Desktop</option>
                  {profiles[f].map((id) => <option key={id} value={id} title={id}>Orca · {id.slice(0, 8)}</option>)}
                </select>
              </label>
            ))}
          </fieldset>
          <div className="small muted">
            {tr(
              'Il profilo cambia solo l’inventario e le previsioni. L’ultima lista registrata per cartella può provenire da un altro account o da Orca. La sonda aggiorna solo il catalogo CLI, senza inviare prompt.',
              'The profile only changes inventory and estimates. The latest list recorded for a folder may come from another account or Orca. The probe only refreshes the CLI catalog, without sending a prompt.'
            )}
          </div>
        </>}
      </section>
      <div className="stack-sm">
        <div className="filters">
          <input placeholder={tr('Filtra per percorso…', 'Filter by path…')} value={query} onChange={(e) => setQuery(e.target.value)} />
          <select hidden={engines.length < 2} aria-label={tr('Motore', 'Engine')} value={engine} onChange={(e) => choose({ engine: e.target.value as typeof engine })}>
            <option value="all">{tr('Tutti i motori', 'All engines')}</option>
            {engines.map((f) => <option key={f} value={f}>{label[f]}</option>)}
          </select>
          <button className="btn primary" disabled={!jobs.length || busy} onClick={() => setConfirm(jobs)}>
            {tr('Sonda i progetti visibili', 'Probe visible projects')} ({projects.length})
          </button>
        </div>
        {progress ? (
          <div className="callout neutral probe-progress" role="status">
            <div>
              <b>{progress.index}/{progress.total}</b> · {label[progress.job.family]} · {progress.job.project.name}
              <div className="small muted">{tr('Puoi cambiare scheda: la sonda continua.', 'You can switch tabs: the probe keeps running.')}</div>
            </div>
            <button className="btn" disabled={stopping} onClick={ctx.probes.stop}>{tr('Interrompi', 'Stop')}</button>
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
                      <button className="btn small" aria-label={tr(`Sonda ${p.name}`, `Probe ${p.name}`)} disabled={busy} onClick={() => setConfirm(jobsFor(p))}>{tr('Sonda', 'Probe')}</button>
                    </div>
                  </td>
                </tr>
                {families.map((f) => {
                  const id = key(p.path, f, platform)
                  return (
                    <EngineRow key={id} inv={inv} project={p} family={f} account={account(f)}
                      session={history.get(id)} cli={results?.get(id)} days={ctx.usage?.days}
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
            <h3 id="probe-title">{tr('Avviare la sonda?', 'Start the probe?')}</h3>
            <p>{tr(
              'PolyContext avvia le CLI una alla volta con il profilo utente standard, senza aprire una chat. Possono leggere le impostazioni del progetto, usare la rete e aggiornare le cache. Procedi solo per progetti di cui ti fidi.',
              'PolyContext starts each CLI in turn with the standard user profile, without opening a chat. They may read project settings, use the network and update caches. Only continue for projects you trust.'
            )}</p>
            {confirm.some(j => j.family === 'opencode') && <p><strong>{tr(
              'OpenCode può eseguire i plugin globali e del progetto con i tuoi permessi.',
              'OpenCode can run global and project plugins with your permissions.'
            )}</strong></p>}
            {confirm.some(j => j.family === 'cursor') && <p>{tr(
              'Cursor apre una sessione ACP senza prompt solo nei progetti già autorizzati. La sonda confronta i nomi dei comandi con le skill installate.',
              'Cursor opens a prompt-free ACP session only in trusted projects. The probe matches command names against installed skills.'
            )}</p>}
            {confirm.some(j => j.family === 'antigravity') && <p>{tr(
              'Antigravity apre una sessione ACP senza inviare prompt. La sonda confronta i nomi dei comandi con le skill installate.',
              'Antigravity opens an ACP session without sending prompts. The probe matches command names against installed skills.'
            )}</p>}
            <ul className="confirm-list mono">
              {confirm.map(({ project, family }) => <li key={family + project.path}>{label[family]} · {project.path}</li>)}
            </ul>
            <div className="row end">
              <button className="btn" autoFocus onClick={() => setConfirm(undefined)}>{tr('Annulla', 'Cancel')}</button>
              <button className="btn primary" onClick={() => run(confirm)}>{tr('Avvia', 'Start')} ({confirm.length})</button>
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
  const matrix = useMemo(() => skillMatrix(inv, account && hasProfiles(family) ? `orca-${family}` : family, project.path, cli, session, account || undefined),
    [inv, account, family, project, cli, session])
  const profile = !hasProfiles(family) ? label[family] : account ? `Orca · ${label[family]} · ${account.slice(0, 8)}` : `${label[family]} Desktop`
  const noSession = !hasProfiles(family) ? tr('Non rilevate', 'Not tracked') : days ? tr(`Nessuna lista in ${days} gg`, `No list in ${days} days`) : tr('Lettura…', 'Reading…')
  return (
    <>
      <tr className={`trow probe-row${open ? ' open' : ''}`} data-session={session ? 'yes' : undefined} onClick={toggle}>
        <td>
          <button className="probe-expand" aria-expanded={open} aria-label={`${project.name} · ${label[family]}`}>
            <span className="caret">{open ? '▾' : '▸'}</span>
            <i className="dot" style={{ background: `var(--${family}, var(--text))` }} />
            {label[family]}
          </button>
        </td>
        <td className="center" title={profile}><b>{matrix.installed}</b></td>
        <td className="center">
          {probing ? <span className="pill run">{tr('In corso…', 'Running…')}</span> :
            <Count n={matrix.available} t={cli?.t} partial={cli?.error === 'partial'} empty={cli?.error ? errors[cli.error] : tr('Da sondare', 'Not probed')} />}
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
            {(family === 'antigravity' || family === 'cursor') && <p className="small">{tr(
              'La sonda confronta le skill installate con i comandi ACP. Un comando omonimo può dare un falso positivo. Se il nome manca, la disponibilità resta sconosciuta.',
              'The probe matches installed skills against ACP commands. A command with the same name can give a false positive. Missing names have unknown availability.'
            )}</p>}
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
