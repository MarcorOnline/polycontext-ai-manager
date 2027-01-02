import { useCallback, useEffect, useMemo, useState } from 'react'
import { actionText, actionVerb, applyLabel, checkGroup, checkHint, defaultChecks, riskyChecked } from '@shared/plans'
import {
  presentApps,
  BRIDGE_ROUTES,
  SYNC_TARGET_LABELS,
  TARGET_APP_NAMES,
  TOOL_TARGETS,
  type AdoptCandidate,
  type AdoptRequest,
  type BackupInfo,
  type McpToolTargetId,
  type PlanItemInfo,
  type ScoutRisk,
  type ScoutVerdict,
  type SyncAction,
  type SyncApplyResult,
  type SyncLogEntry,
  type SyncPlan,
  type SyncItemKind,
  type SyncStatus,
  type SyncTargetId,
  type TargetState
} from '@shared/types'
import { tr } from '@shared/i18n'
import { installerSkills } from '@shared/installers'
import { pluginText } from '@shared/inventorySets'
import type { Ctx } from '../App'
import { relTime } from '../lib/model'
import { useDelete } from './Delete'
import { shortPath } from './InventoryView'
import { OrcaMcp } from './OrcaMcp'

const STATE_LABEL: Record<TargetState, string> = {
  ok: tr('collegata', 'linked'),
  missing: tr('mancante', 'missing'),
  'wrong-link': tr('link errato', 'wrong link'),
  'copy-same': tr('copia identica', 'identical copy'),
  'external-edit': tr('modificata fuori', 'edited outside'),
  outdated: tr('da aggiornare', 'outdated'),
  conflict: tr('conflitto', 'conflict'),
  'no-import': tr('import mancante', 'import missing'),
  'off-default': tr('da spegnere', 'to turn off'),
  suspended: tr('mirroring fermo', 'mirroring paused')
}
const STATE_CLASS: Record<TargetState, string> = {
  ok: 'ok',
  missing: 'warn',
  'wrong-link': 'warn',
  'copy-same': 'warn',
  'external-edit': 'warn',
  outdated: 'warn',
  conflict: 'divergent',
  'no-import': 'warn',
  'off-default': 'warn',
  suspended: 'warn'
}
const KIND_LABEL: Record<SyncItemKind, string> = { skill: 'skill', instructions: tr('istruzioni', 'instructions'), mcp: 'MCP' }
const stateLabel = (kind: SyncItemKind, s: TargetState) =>
  kind === 'mcp' && s === 'ok' ? tr('allineato', 'aligned') : kind === 'mcp' && s === 'missing' ? tr('assente', 'absent') : STATE_LABEL[s]
const MODE_LABEL: Record<string, string> = { junction: 'junction', symlink: 'symlink', hardlink: 'hardlink', copy: tr('copia', 'copy'), import: 'import' }
const OP_LABEL: Record<string, string> = {
  adopt: tr('adozione', 'adoption'),
  link: tr('collegamento', 'link'),
  replace: tr('sostituzione', 'replacement'),
  pull: tr('modifica adottata', 'change adopted'),
  push: tr('aggiornamento', 'update'),
  stub: 'import',
  retire: tr('doppione rimosso', 'duplicate removed'),
  delete: tr('eliminato', 'deleted'),
  unmanage: tr('fine gestione', 'unmanaged'),
  restore: tr('ripristino', 'restore'),
  scope: tr('interruttori', 'switches'),
  unlink: tr('scollegamento', 'unlink'),
  repo: 'repo',
  trust: tr('fiducia Codex', 'Codex trust'),
  user: tr('utente', 'user'),
  install: tr('installazione', 'installation'),
  uninstall: tr('disinstallazione', 'uninstall'),
  rules: tr('regole', 'rules'),
  remove: tr('rimozione', 'removal'),
  edit: tr('modifica', 'change'),
  mirror: tr('mirroring aggiornato', 'mirroring refreshed'),
  commit: 'commit',
  conflict: tr('conflitto', 'conflict')
}
const PLAN_TITLE: Record<SyncPlan['kind'], string> = {
  adopt: tr('Anteprima adozione', 'Adoption preview'),
  realign: tr('Anteprima riallineamento', 'Realignment preview'),
  unmanage: tr('Smetti di gestire', 'Stop managing'),
  restore: tr('Ripristino backup', 'Restore backup'),
  cloud: tr('Novità dagli altri PC', 'News from your other computers'),
  scope: tr('Anteprima interruttori', 'Switches preview'),
  uninstall: tr('Disinstalla plugin', 'Uninstall plugin'),
  rules: tr('Regole dei suggerimenti', 'Suggestion rules'),
  remove: tr('Rimuovi dalle app', 'Remove from the apps'),
  delete: tr('Elimina', 'Delete'),
  install: tr('Installa skill', 'Install skills'),
  edit: tr('Modifica file', 'Edit files'),
  plugin: tr('Plugin su ogni agente', 'Plugin on every agent')
}

interface Draft {
  selected: boolean
  source: string
  targets: SyncTargetId[]
  /** Elemento definito solo in alcuni progetti: spento di default, acceso solo lì. */
  offExcept: boolean
}

function defaultDraft(c: AdoptCandidate): Draft {
  // Copie diverse: proponi la più recente, ma la scelta resta visibile e modificabile.
  const byDate = [...c.copies].sort((a, b) => b.mtime.localeCompare(a.mtime))
  const source = c.identical ? (c.copies.find((x) => !x.linked) ?? c.copies[0]).realPath : byDate[0].realPath
  return { selected: false, source, targets: c.defaultTargets, offExcept: !!c.projects?.length }
}

export function SyncView({ ctx }: { ctx: Ctx }) {
  const [status, setStatus] = useState<SyncStatus>()
  const [cands, setCands] = useState<AdoptCandidate[]>()
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const [log, setLog] = useState<SyncLogEntry[]>([])
  const [backups, setBackups] = useState<BackupInfo[]>([])
  const [plan, setPlan] = useState<SyncPlan>()
  const [result, setResult] = useState<SyncApplyResult>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [query, setQuery] = useState('')
  const [showIgnored, setShowIgnored] = useState(false)
  const tools = (Object.keys(TOOL_TARGETS) as McpToolTargetId[]).filter((t) => ctx.inventory && presentApps(ctx.inventory).includes(TOOL_TARGETS[t]))

  const reloadSide = useCallback(async () => {
    const [l, b] = await Promise.all([window.api.getSyncLog(), window.api.getBackups()])
    setLog(l)
    setBackups(b)
  }, [])

  const reloadCands = useCallback(async () => {
    const c = await window.api.getAdoptCandidates()
    setCands(c)
    setDrafts((prev) => Object.fromEntries(c.map((x) => [x.key, prev[x.key] && c.length ? { ...defaultDraft(x), ...prev[x.key], selected: false } : defaultDraft(x)])))
  }, [])

  useEffect(() => {
    void window.api.getSyncStatus().then(setStatus)
    void reloadCands()
    void reloadSide()
    const offs = [
      window.api.onSyncStatus((s) => {
        setStatus(s)
        void reloadSide()
      })
    ]
    return () => offs.forEach((f) => f())
  }, [reloadCands, reloadSide])

  const run = async (fn: () => Promise<void>) => {
    setBusy(true)
    setError(undefined)
    try {
      await fn()
    } catch (e) {
      setError((e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''))
    } finally {
      setBusy(false)
    }
  }

  const openPlan = (p: Promise<SyncPlan>) =>
    run(async () => {
      setResult(undefined)
      setPlan(await p)
    })

  const apply = (ids: string[]) =>
    run(async () => {
      if (!plan) return
      const r = await window.api.applyPlan(plan.id, ids)
      setPlan(undefined)
      setResult(r)
      // Un plugin disinstallato o una voce tolta fuori dall'archivio si vedono solo con una scansione.
      if (plan.kind === 'delete') await window.api.scanNow()
      await Promise.all([reloadCands(), reloadSide()])
    })
  const del = useDelete((prepare) => void openPlan(prepare()), busy)

  const sync = ctx.settings.sync
  const setSync = (patch: Partial<typeof sync>) => void ctx.saveSettings({ sync: { ...sync, ...patch } })

  const selected = Object.entries(drafts).filter(([, d]) => d.selected)
  const visible = useMemo(
    () =>
      (cands ?? [])
        .filter((c) => (showIgnored || !c.ignored) && (!query || c.name.toLowerCase().includes(query.toLowerCase())))
        .sort((a, b) => Number(!!a.ignored) - Number(!!b.ignored)),
    [cands, query, showIgnored]
  )
  const installers = useMemo(() => (ctx.inventory && status ? installerSkills(ctx.inventory, status.items) : []), [ctx.inventory, status])
  const ignoredCount = cands?.filter((c) => c.ignored).length ?? 0
  const ignore = (c: AdoptCandidate) =>
    void run(async () => {
      await window.api.ignoreSuggestion(`adopt|${c.key}`, !c.ignored)
      setCands((cs) => cs?.map((x) => (x.key === c.key ? { ...x, ignored: !c.ignored } : x)))
      upd(c.key, { selected: false })
    })
  // Anche le eccezioni dei repo ancora da scrivere: i plugin e le skill fuori dall'archivio si allineano da Progetti.
  const inRepos = status?.repos.reduce((n, r) => n + r.items.filter((i) => i.kind !== 'plugin' && !i.outside && i.apps.some((a) => a.state === 'align')).length, 0) ?? 0
  const problems = inRepos + (status?.items.reduce((n, i) => n + i.targets.filter((t) => t.state !== 'ok').length + i.duplicates.length, 0) ?? 0)

  const upd = (key: string, patch: Partial<Draft>) => setDrafts((d) => ({ ...d, [key]: { ...d[key], ...patch } }))

  return (
    <div className="stack">
      <section className="settings">
        <div className="row between">
          <div>
            <h2 className="h2">{tr('Archivio', 'Library')}</h2>
            <button className="pathlink" onClick={() => status?.ssotExists && void window.api.reveal(status.ssotPath)}>
              {status?.ssotPath ?? ctx.settings.ssotPath}
            </button>
            {status && (
              <span className="muted small">
                {status.ssotExists
                  ? status.git
                    ? tr('versionato con git', 'tracked in git')
                    : tr('git non disponibile: nessuna cronologia', 'git not available: no history')
                  : tr('non ancora creato', 'not created yet')}
                {' · '}
                {tr('collegamenti a file', 'file links')}: {MODE_LABEL[status.fileLinkMode]}
                {status.checkedAt && tr(` · verificato ${relTime(status.checkedAt)}`, ` · checked ${relTime(status.checkedAt)}`)}
              </span>
            )}
          </div>
          <div className="row">
            <button className="btn" disabled={busy || !status?.ssotExists} onClick={() => void run(async () => setStatus(await window.api.verifySync()))}>
              {tr('Verifica ora', 'Check now')}
            </button>
            <button className="btn primary" disabled={busy || !problems} onClick={() => void openPlan(window.api.planRealign())}>
              {tr('Riallinea', 'Realign')}
              {problems ? ` (${problems})` : ''}…
            </button>
          </div>
        </div>
        <div className="form">
          <label className="row">
            <input type="checkbox" checked={sync.watch} onChange={(e) => setSync({ watch: e.target.checked })} />
            {tr('Osserva le modifiche in tempo reale', 'Watch for changes in real time')}{' '}
            {status?.ssotExists && <span className="muted small">({status.watching ? tr('attivo', 'active') : tr('fermo', 'stopped')})</span>}
          </label>
          <label className="row">
            <input type="checkbox" checked={sync.autoRealign} onChange={(e) => setSync({ autoRealign: e.target.checked })} />
            {tr('Riallinea in automatico', 'Realign automatically')}
          </label>
          <label className="row">
            <input type="checkbox" checked={sync.notify} onChange={(e) => setSync({ notify: e.target.checked })} />
            {tr('Notifiche di sistema', 'System notifications')}
          </label>
        </div>
        <p className="desc">
          {tr(
            "Il riallineamento automatico ricrea i collegamenti mancanti e porta nell'archivio le modifiche fatte da un'app, quando l'archivio non è cambiato nel frattempo. Prima di sovrascrivere sposta tutto in un backup. I conflitti li decidi tu. Le cartelle interne di Orca restano in sola lettura: Orca riprende skill, istruzioni e server MCP dalle home di Claude e Codex, e quello che non riprende è elencato qui sotto.",
            "Automatic realignment recreates missing links and brings changes made by an app into the library, when the library hasn't changed in the meantime. Before overwriting, it moves everything to a backup. You decide conflicts. Orca's internal folders stay read-only: Orca picks up skills, instructions and MCP servers from the Claude and Codex homes, and what it doesn't pick up is listed below."
          )}
        </p>
        {status?.fileLinkMode === 'hardlink' && (
          <p className="desc">
            {tr(
              'Windows senza Modalità sviluppatore non crea symlink a file: AGENTS.md viene collegato con un hardlink. Se un editor lo salva sostituendo il file, PolyContext se ne accorge e riallinea.',
              'Windows without Developer Mode cannot create file symlinks: AGENTS.md is linked with a hardlink. If an editor saves it by replacing the file, PolyContext notices and realigns.'
            )}
          </p>
        )}
        {status?.error && <div className="note err">{status.error}</div>}
        {!!status?.reinstalled?.length && (
          <div className="note warn">
            <b>{tr("Skill dell'archivio di nuovo copiate nei progetti", 'Library skills copied into projects again')}</b>
            {status.reinstalled.map((r) => (
              <div key={r} className="small">
                {r}
              </div>
            ))}
          </div>
        )}
      </section>

      {error && <div className="note err">{error}</div>}
      {result && <ResultNote r={result} onClose={() => setResult(undefined)} />}

      {!!status?.orcaMcp?.length && <OrcaMcp profiles={status.orcaMcp} />}

      <details className="managed-details">
        <summary>
          {tr('Dettagli delle destinazioni e fine gestione', 'Destination details and removal')} {status && <span className="muted small">{status.items.length + (status.plugins?.length ?? 0)}</span>}
        </summary>
        {!status?.items.length && !status?.plugins?.length ? (
          <div className="empty small">{tr("Nessun elemento gestito. Scegli qui sotto cosa portare nell'archivio.", 'No managed items. Choose below what to bring into the library.')}</div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>{tr('Elemento', 'Item')}</th>
                <th>{tr('Destinazioni', 'Targets')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {status.plugins?.map((p) => (
                <tr key={p.key} className="trow" onContextMenu={del.onContextMenu({ name: p.name, req: { key: p.key }, offer: {} })}>
                  <td>
                    <span className="tag plugin">plugin</span>
                    <span className="name">{p.name}</span>
                    <div className="small muted">{pluginText(p)}</div>
                    {p.notes.map((n) => <div key={n} className="small muted">{n}</div>)}
                  </td>
                  <td>
                    {p.agents.map((a) => (
                      <div key={a.app} className="small">
                        <span className={`status ${STATE_CLASS[a.installed && a.enabled ? 'ok' : 'missing']}`}>{a.installed ? (a.enabled ? tr('installato', 'installed') : tr('spento', 'off')) : tr('manca', 'missing')}</span> {TARGET_APP_NAMES[a.app]}{a.version && ` ${a.version}`}
                      </div>
                    ))}
                  </td>
                  <td className="num">
                    {p.state === 'missing' && <button className="btn small" disabled={busy} onClick={() => void openPlan(window.api.planPlugin(p.id))}>{tr('Installa…', 'Install…')}</button>}{' '}
                    <button className="btn small ghost" disabled={busy} onClick={() => void openPlan(window.api.planUnmanage([p.key]))}>{tr('Smetti di gestire…', 'Stop managing…')}</button>
                    {del.trash({ name: p.name, req: { key: p.key }, offer: {} })}
                  </td>
                </tr>
              ))}
              {status.items.map((i) => (
                <tr key={i.key} className="trow" onContextMenu={del.onContextMenu({ name: i.name, req: { key: i.key }, offer: i.kind === 'instructions' ? undefined : {} })}>
                  <td>
                    <span className={`tag ${i.kind}`}>{KIND_LABEL[i.kind]}</span>
                    <span className="name">{i.name}</span>
                    {i.mirror && <div className="small muted">{tr('In mirroring da ', 'Mirrored from ')}{i.mirror.label}{i.mirror.problem && <span className="warn-text"> · {i.mirror.problem}</span>}</div>}
                    {i.ssotMissing && <div className="small divergent">{tr("manca nell'archivio", 'missing from the library')}</div>}
                    {i.notes?.map((n) => (
                      <div key={n} className="small muted">
                        {n}
                      </div>
                    ))}
                  </td>
                  <td>
                    {i.targets.length === 0 && i.default === 'off' && (
                      <div className="small muted">{tr('nessun collegamento globale: si accende per repo', 'no global link: turned on per repo')}</div>
                    )}
                    {i.targets.map((t) => (
                      <div key={t.target} className="small">
                        <span className={`status ${STATE_CLASS[t.state]}`}>{stateLabel(i.kind, t.state)}</span>
                        {t.mode && t.state === 'ok' && <span className="tag">{MODE_LABEL[t.mode]}</span>} {SYNC_TARGET_LABELS[t.target]}
                        {t.detail && t.state !== 'ok' && <span className="muted"> — {t.detail}</span>}
                      </div>
                    ))}
                    {i.duplicates.map((d) => (
                      <div key={d} className="small warn-text">
                        {tr('doppione', 'duplicate')}: {shortPath(d)}
                      </div>
                    ))}
                  </td>
                  <td className="num">
                    <button className="btn small ghost" disabled={busy} onClick={() => void openPlan(window.api.planUnmanage([i.key]))}>
                      {i.mirror ? tr('Togli dall’archivio…', 'Remove from the library…') : tr('Smetti di gestire…', 'Stop managing…')}
                    </button>
                    {del.trash({ name: i.name, req: { key: i.key }, offer: i.kind === 'instructions' ? undefined : {} })}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </details>

      <section>
        <div className="row between">
          <h2 className="h2">
            {tr('Da adottare', 'To adopt')} {cands && <span className="muted small">{cands.length - ignoredCount}</span>}
          </h2>
          <div className="filters">
            <input placeholder={tr('Cerca…', 'Search…')} value={query} onChange={(e) => setQuery(e.target.value)} />
            {ignoredCount > 0 && (
              <button className="btn ghost" onClick={() => setShowIgnored(!showIgnored)}>
                {showIgnored ? tr('Nascondi ignorati', 'Hide ignored') : tr(`Mostra ignorati (${ignoredCount})`, `Show ignored (${ignoredCount})`)}
              </button>
            )}
            <button
              className="btn"
              disabled={!visible.length}
              onClick={() =>
                setDrafts((d) => {
                  const n = { ...d }
                  for (const c of visible) if (c.identical && !c.blocked && !c.ignored) n[c.key] = { ...n[c.key], selected: true }
                  return n
                })
              }
            >
              {tr('Seleziona quelle senza differenze', 'Select those without differences')}
            </button>
            <button
              className="btn primary"
              disabled={busy || !selected.length}
              onClick={() =>
                void openPlan(
                  window.api.planAdopt(
                    selected.map(([key, d]): AdoptRequest => {
                      const projects = cands?.find((x) => x.key === key)?.projects
                      return { key, sourcePath: d.source, targets: d.targets, ...(d.offExcept && projects?.length ? { offExcept: projects } : {}) }
                    })
                  )
                )
              }
            >
              {tr('Anteprima adozione', 'Adoption preview')}
              {selected.length ? ` (${selected.length})` : ''}…
            </button>
          </div>
        </div>
        <p className="desc">
          {tr(
            "Ogni elemento viene copiato nell'archivio e le cartelle delle app diventano collegamenti all'archivio. Per i server MCP l'archivio tiene la definizione e PolyContext scrive solo quella voce in ~/.claude.json, ~/.codex/config.toml e, se ci sono, nelle configurazioni degli altri strumenti; i token restano nelle variabili d'ambiente. Quello che viene sostituito va nel backup. Prima vedi l'elenco esatto delle operazioni.",
            'Each item is copied into the library and the app folders become links to the library. For MCP servers the library keeps the definition and PolyContext writes only that entry in ~/.claude.json, ~/.codex/config.toml and, if present, the configuration of the other tools; tokens stay in environment variables. Anything replaced goes to the backup. You see the exact list of operations first.'
          )}
        </p>
        <p className="desc">
          {tr(
            "Ci sono anche le skill copiate nei progetti (in almeno due, o accanto a una versione per l'utente): adottarle le porta fuori, una copia invece di tante. Le copie nei repo vanno nel backup; se sono versionate in git, la rimozione è una modifica da committare. Le sorgenti scritte nel repo (cartella skills/) restano dove sono.",
            'This also includes skills copied into projects (in at least two, or next to a user version): adopting them moves them to the library, one copy instead of many. The copies in the repos go to the backup; if they are tracked in git, the removal is a change to commit. Sources written in the repo (skills/ folder) stay where they are.'
          )}
        </p>
        <p className="desc warn-text">
          {tr(
            'Codex dichiara di seguire le skill collegate, ma alcune versioni non le hanno caricate. Prova prima con una skill, riavvia Codex e controlla che compaia: se manca, ripristina il backup da qui sotto.',
            "Codex claims to follow linked skills, but some versions didn't load them. Try one skill first, restart Codex and check that it shows up: if it's missing, restore the backup from below."
          )}
        </p>
        {installers.map(({ installer, skills, projects }) => {
          const [s, p] = [skills.length, projects.length]
          return (
            <p key={installer} className="desc" title={skills.join(', ')}>
              {tr(
                `${s} skill ${s > 1 ? 'gestite' : 'gestita'} da ${installer} in ${p} ${p > 1 ? 'progetti' : 'progetto'}: ${s > 1 ? 'le aggiorna lui, non vanno' : 'la aggiorna lui, non va'} in archivio`,
                `${s} ${s > 1 ? 'skills' : 'skill'} managed by ${installer} in ${p} ${p > 1 ? 'projects' : 'project'}: it updates ${s > 1 ? 'them, they do' : 'it, it does'} not go into the library`
              )}
            </p>
          )
        })}
        {!cands ? (
          <div className="empty small">{tr('Ricerca in corso…', 'Searching…')}</div>
        ) : !visible.length ? (
          <div className="empty small">{tr('Niente da adottare.', 'Nothing to adopt.')}</div>
        ) : (
          <table className="table compact">
            <thead>
              <tr>
                <th />
                <th>{tr('Elemento', 'Item')}</th>
                <th>{tr('Copie trovate (sorgente)', 'Copies found (source)')}</th>
                <th>{tr('Collega a', 'Link to')}</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((c) => {
                const d = drafts[c.key] ?? defaultDraft(c)
                return (
                  <tr key={c.key} className={c.ignored ? 'trow muted' : 'trow'}>
                    <td>
                      <input type="checkbox" disabled={!!c.blocked || c.ignored} checked={d.selected && !c.ignored} onChange={(e) => upd(c.key, { selected: e.target.checked })} />
                    </td>
                    <td>
                      <span className={`tag ${c.kind}`}>{KIND_LABEL[c.kind]}</span>
                      <span className="name">{c.name}</span>
                      <div className={`small ${c.identical ? 'muted' : 'divergent'}`}>
                        {c.copies.length > 1
                          ? c.identical
                            ? tr('copie identiche', 'identical copies')
                            : tr('copie diverse: scegli la sorgente', 'different copies: choose the source')
                          : tr('una copia', 'one copy')}
                      </div>
                      {c.blocked && <div className="small divergent">{c.blocked}</div>}
                      {c.notes?.map((n) => (
                        <div key={n} className="small muted">
                          {n}
                        </div>
                      ))}
                      <button
                        className="btn link small"
                        disabled={busy}
                        title={
                          c.ignored
                            ? tr('Torna fra i candidati', 'Back among the candidates')
                            : tr('Non proporlo più: resta fra gli ignorati', "Don't suggest it again: it stays among the ignored")
                        }
                        onClick={() => ignore(c)}
                      >
                        {c.ignored ? tr('ripristina', 'restore') : tr('ignora', 'ignore')}
                      </button>
                    </td>
                    <td>
                      {dedupeReal(c.copies).map((x) => (
                        <label key={x.realPath + x.path} className="row small">
                          {!c.identical && c.copies.length > 1 && (
                            <input type="radio" name={`src-${c.key}`} checked={d.source === x.realPath} onChange={() => upd(c.key, { source: x.realPath })} />
                          )}
                          {x.label && <span className="tag">{x.label}</span>}
                          <span className="mono">{shortPath(x.path)}</span>
                          {x.linked && <span className="tag">link</span>}
                          {x.tracked && !x.authored && (
                            <span className="tag" title={tr("Versionata in git: dopo l'applicazione va committata la rimozione", 'Tracked in git: after applying, commit the removal')}>
                              in git
                            </span>
                          )}
                          {x.authored && (
                            <span className="tag" title={tr('Sorgente scritta nel repo: si legge, non si toglie', 'Source written in the repo: read, never removed')}>
                              {tr('sorgente', 'source')}
                            </span>
                          )}
                          {!c.identical && <span className="muted">{tr(`modificata ${relTime(x.mtime)}`, `modified ${relTime(x.mtime)}`)}</span>}
                        </label>
                      ))}
                    </td>
                    <td>
                      <TargetPicker kind={c.kind} tools={tools} value={d.targets} onChange={(targets) => upd(c.key, { targets })} />
                      {!!c.projects?.length && (
                        <label
                          className="row small"
                          title={
                            c.kind === 'skill'
                              ? tr(
                                  'Nessun collegamento utente; nei progetti un collegamento all’archivio, escluso da git. Le eccezioni restano nel manifest',
                                  'No user link; in the projects a link to the library, excluded from git. The exceptions stay in the manifest'
                                )
                              : tr(
                                  "Niente voce utente in Claude, enabled = false in Codex; l'eccezione accesa resta nel manifest. Gli altri strumenti non applicano le eccezioni: lì resta spento",
                                  'No user entry in Claude, enabled = false in Codex; the on exception stays in the manifest. The other tools do not apply exceptions: it stays off there'
                                )
                          }
                        >
                          <input type="checkbox" checked={d.offExcept} onChange={(e) => upd(c.key, { offExcept: e.target.checked })} />
                          {c.kind === 'skill' ? tr('spenta di default, accesa solo in', 'off by default, on only in') : tr('spento di default, acceso solo in', 'off by default, on only in')}{' '}
                          {c.projects.map((x) => (shortPath(x) === '~' ? tr('~ (la home)', '~ (home)') : shortPath(x))).join(', ')}
                        </label>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </section>

      <div className="grid2">
        <section>
          <h2 className="h2">{tr('Registro', 'Log')}</h2>
          {!log.length ? (
            <div className="empty small">{tr('Nessuna operazione registrata.', 'No operations logged.')}</div>
          ) : (
            <table className="table compact small">
              <tbody>
                {log.slice(0, 60).map((e, n) => (
                  <tr key={n} className="trow">
                    <td className="muted" title={e.at}>
                      {relTime(e.at)}
                    </td>
                    <td>
                      <span className="tag">{e.source}</span>
                      <span className={e.ok ? '' : 'divergent'}>{OP_LABEL[e.op] ?? e.op}</span>
                    </td>
                    <td>{e.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
        <section>
          <h2 className="h2">Backup</h2>
          {!backups.length ? (
            <div className="empty small">{tr('Nessun backup.', 'No backups.')}</div>
          ) : (
            <table className="table compact small">
              <tbody>
                {backups.slice(0, 40).map((b) => (
                  <tr key={b.id} className="trow">
                    <td className="muted" title={b.createdAt}>
                      {relTime(b.createdAt)}
                    </td>
                    <td>
                      {b.label}
                      <div className="muted">{b.entries.map((e) => shortPath(e.originalPath)).join(', ')}</div>
                    </td>
                    <td className="num">
                      <button className="btn small ghost" disabled={busy} onClick={() => void openPlan(window.api.planRestore(b.id))}>
                        {tr('Ripristina…', 'Restore…')}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <button className="btn link small" onClick={() => void window.api.reveal(`${ctx.info.userDataPath}/backups`)}>
            {tr('Apri la cartella dei backup', 'Open the backups folder')}
          </button>
        </section>
      </div>

      {plan && <PlanModal plan={plan} busy={busy} onCancel={() => setPlan(undefined)} onApply={apply} />}
    </div>
  )
}

function dedupeReal<T extends { realPath: string; linked: boolean }>(copies: T[]): T[] {
  // Mostra tutte le posizioni, ma i link verso la stessa cartella non sono una scelta a sé.
  return [...copies].sort((a, b) => Number(a.linked) - Number(b.linked))
}

function TargetPicker({ kind, tools, value, onChange }: { kind: SyncItemKind; tools: McpToolTargetId[]; value: SyncTargetId[]; onChange: (v: SyncTargetId[]) => void }) {
  const toggle = (t: SyncTargetId, on: boolean) => onChange(on ? [...value, t] : value.filter((x) => x !== t))
  if (kind === 'mcp') {
    return (
      <div className="small">
        <label className="row">
          <input type="checkbox" checked={value.includes('mcp-claude')} onChange={(e) => toggle('mcp-claude', e.target.checked)} />
          {tr('Claude e Orca·Claude', 'Claude and Orca·Claude')}
        </label>
        <label className="row">
          <input type="checkbox" checked={value.includes('mcp-codex')} onChange={(e) => toggle('mcp-codex', e.target.checked)} />
          {tr('Codex e Orca·Codex', 'Codex and Orca·Codex')}
        </label>
        {tools.map((t) => (
          <label key={t} className="row" title={tr('Segue solo il valore generale: le eccezioni per progetto qui non valgono', 'It only follows the general setting: per-project exceptions do not apply here')}>
            <input type="checkbox" checked={value.includes(t)} onChange={(e) => toggle(t, e.target.checked)} />
            {TARGET_APP_NAMES[TOOL_TARGETS[t]]}
          </label>
        ))}
      </div>
    )
  }
  if (kind === 'instructions') {
    return (
      <div className="small">
        {(['codex-agents', 'claude-md'] as const).map((t) => (
          <label key={t} className="row">
            <input type="checkbox" checked={value.includes(t)} onChange={(e) => toggle(t, e.target.checked)} />
            {SYNC_TARGET_LABELS[t]}
          </label>
        ))}
      </div>
    )
  }
  const codex = value.includes('agents') ? 'agents' : value.includes('codex') ? 'codex' : ''
  return (
    <div className="small">
      <label className="row">
        <input type="checkbox" checked={value.includes('claude')} onChange={(e) => toggle('claude', e.target.checked)} />
        {tr('Claude e Orca·Claude', 'Claude and Orca·Claude')}
      </label>
      <label className="row">
        Codex:
        <select
          value={codex}
          onChange={(e) => onChange([...value.filter((x) => x !== 'agents' && x !== 'codex'), ...(e.target.value ? [e.target.value as SyncTargetId] : [])])}
        >
          <option value="agents">{tr('~/.agents/skills (anche Orca·Codex)', '~/.agents/skills (also Orca·Codex)')}</option>
          <option value="codex">{tr('~/.codex/skills (solo Codex)', '~/.codex/skills (Codex only)')}</option>
          <option value="">{tr('nessuno', 'none')}</option>
        </select>
      </label>
    </div>
  )
}

export { checkGroup, defaultChecks, riskyChecked }

export const VERDICT_LABEL: Record<ScoutVerdict, string> = {
  recommended: tr('consigliata', 'recommended'),
  doubtful: tr('dubbia', 'doubtful'),
  discouraged: tr('sconsigliata', 'not recommended')
}
export const RISK_LABEL: Record<ScoutRisk, string> = {
  low: tr('rischio basso', 'low risk'),
  medium: tr('rischio medio', 'medium risk'),
  high: tr('rischio alto', 'high risk')
}

/** La seconda conferma per gli elementi a rischio alto. */
export function RiskConfirm({ items, onCancel, onConfirm }: { items: PlanItemInfo[]; onCancel: () => void; onConfirm: () => void }) {
  const hooks = items.some(i => i.key === 'bridge:hooks')
  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div className="modal" onClick={(e) => e.stopPropagation()} role="alertdialog" aria-modal="true">
        <h3 className="divergent">{tr('Sei proprio sicuro?', 'Are you really sure?')}</h3>
        <p>
          {hooks ? tr('Gli script selezionati verranno eseguiti nel progetto. A seconda dell’evento possono leggere i prompt, i comandi e gli argomenti MCP, bloccare azioni o inviare testo al modello.', 'The selected scripts will run in this project. Depending on the event, they can read prompts, commands and MCP arguments, block actions or send text to the model.') : items.length === 1
            ? tr('Stai installando una skill a rischio alto:', 'You are installing a high-risk skill:')
            : tr(`Stai installando ${items.length} skill a rischio alto:`, `You are installing ${items.length} high-risk skills:`)}
        </p>
        <ul className="small">
          {items.map((i) => (
            <li key={i.key}>
              <b>{i.title}</b>
              {i.riskReasons?.length ? `: ${i.riskReasons.join('; ')}` : ''}
            </li>
          ))}
        </ul>
        <p className="small muted">
          {hooks ? tr('Verifica tutti gli script e le loro dipendenze prima di confermare. OpenCode carica il plugin automaticamente. Puoi ripristinare il backup da Elementi → Archivio e backup.', 'Inspect all scripts and dependencies before confirming. OpenCode loads the plugin automatically. Restore the backup from Items → Library and backups.') : tr(
            'Una skill può far eseguire comandi all’agente con i tuoi permessi. Installala solo se hai letto i file segnalati e ti fidi di chi l’ha scritta. Si toglie ripristinando il backup dalla vista Elementi → Archivio e backup.',
            'A skill can make the agent run commands with your permissions. Install it only if you have read the flagged files and trust its author. You can remove it by restoring the backup from Items → Library and backups.'
          )}
        </p>
        <div className="row end">
          <button className="btn primary" autoFocus onClick={onCancel}>
            {tr('No, torna indietro', 'No, go back')}
          </button>
          <button className="btn danger" onClick={onConfirm}>
            {hooks ? tr('Sì, applica gli hook', 'Yes, apply the hooks') : tr('Sì, installa lo stesso', 'Yes, install anyway')}
          </button>
        </div>
      </div>
    </div>
  )
}
/** Spuntare un'alternativa di conflitto toglie le altre dello stesso gruppo. */
export function toggleCheck(plan: SyncPlan, prev: Set<string>, a: SyncAction, on: boolean): Set<string> {
  const n = new Set(prev)
  const g = checkGroup(a)
  if (g) for (const x of plan.actions) if (checkGroup(x) === g) n.delete(x.id)
  if (on) n.add(a.id)
  else n.delete(a.id)
  return n
}
export interface PlanChecks {
  checked: Set<string>
  toggle: (a: SyncAction, on: boolean) => void
  group: typeof checkGroup
}

/** Operazioni spuntate di un piano, tenute dalla scheda stessa. */
export function usePlanChecks(plan: SyncPlan): PlanChecks {
  const [checked, setChecked] = useState<Set<string>>(() => defaultChecks(plan))
  return { checked, toggle: (a, on) => setChecked((prev) => toggleCheck(plan, prev, a, on)), group: checkGroup }
}

/** L'elenco delle operazioni di un piano, da spuntare: nella finestra dei piani e nella chat del copilota. */
export function PlanChecklist({ plan, checks, disabled }: { plan: SyncPlan; checks: PlanChecks; disabled?: boolean }) {
  if (plan.items?.length) return <PlanItemsChecklist plan={plan} checks={checks} disabled={disabled} />
  const { checked, toggle, group } = checks
  return (
    <ul className="plan-list">
      {plan.actions.map((a) => {
        const g = group(a)
        return (
          <li key={a.id}>
            <label className="row">
              <input
                type={g ? 'radio' : 'checkbox'}
                name={g ? `${plan.id}:${g}` : undefined}
                checked={checked.has(a.id)}
                disabled={disabled || a.op === 'scope'}
                title={a.op === 'scope' ? tr('Necessaria: le altre operazioni derivano da questa', 'Required: the other operations derive from this one') : undefined}
                onChange={(e) => toggle(a, e.target.checked)}
              />
              <span>
                <span className="tag verb">{actionVerb(a)}</span>
                {actionText(a)}
                {a.auto && <span className="muted small"> · {tr('automatica', 'automatic')}</span>}
              </span>
            </label>
            {a.preview && (
              // Un'installazione avvia un processo e porta codice di terzi: cosa contiene si vede senza aprire niente.
              <details className="plan-preview" open={a.op === 'install' && plan.kind === 'plugin'}>
                <summary className="small">{a.op === 'install' ? tr('Cosa contiene e quali comandi partono', 'What it contains and which commands run') : tr('Testo che verrà scritto', 'Text to be written')}</summary>
                <pre>{a.preview}</pre>
              </details>
            )}
            {a.diff && <DiffView diff={a.diff} />}
          </li>
        )
      })}
      {plan.notes?.map((n) => (
        <li key={n} className="plan-note muted small">
          {n}
        </li>
      ))}
    </ul>
  )
}

/** Il diff di un file (righe -, + e @@), aperto se è breve. I segreti arrivano già mascherati dal main. */
export function DiffView({ diff }: { diff: string }) {
  const lines = diff.split('\n')
  const added = lines.filter((l) => l.startsWith('+')).length
  const removed = lines.filter((l) => l.startsWith('-')).length
  return (
    <details className="plan-preview plan-diff" open={lines.length <= 30}>
      <summary className="small">
        {tr('Modifiche al file', 'Changes to the file')} <span className="diff-add">+{added}</span> <span className="diff-del">−{removed}</span>
      </summary>
      <pre>
        {lines.map((l, i) => (
          <span key={i} className={l.startsWith('@@') ? 'diff-hunk' : l.startsWith('+') ? 'diff-add' : l.startsWith('-') ? 'diff-del' : undefined}>
            {l}
            {'\n'}
          </span>
        ))}
      </pre>
    </details>
  )
}

/** Poly Bridge: le skill che hanno una strada migliore del collegamento, in gruppi chiusi. */
function groupText(group: NonNullable<PlanItemInfo['group']>, target: SyncPlan['referenceTarget']) {
  const agent = target === 'claude' ? 'Claude' : 'Codex'
  return group === 'plugin'
    ? {
        title: tr(`Plugin disponibili anche per ${agent}`, `Plugins also available for ${agent}`),
        hint: tr(`Conviene installare il plugin in ${agent}: porta anche i suoi server MCP e segue i suoi aggiornamenti. Collega da qui solo le singole skill che ti servono.`, `Installing the plugin in ${agent} works better: it also brings its MCP servers and follows its updates. Link from here only the individual skills you need.`)
      }
    : {
        title: tr('Skill tue fuori dall’archivio', 'Your skills outside the library'),
        hint: tr('Conviene portarle nell’archivio da Elementi → Archivio e backup: valgono per tutti gli agenti, senza un collegamento per ogni repo.', 'Moving them to the library from Items → Library and backups works better: they serve every agent, with no link per repo.')
      }
}

/** Piano a elementi: una riga per elemento, con verdetto, rischio e una spunta per tutte le sue operazioni. */
function PlanItemsChecklist({ plan, checks, disabled }: { plan: SyncPlan; checks: PlanChecks; disabled?: boolean }) {
  const { checked, toggle } = checks
  const [query, setQuery] = useState('')
  const visible = plan.items!.filter(i => !query || (i.title + ' ' + i.reason).toLowerCase().includes(query.trim().toLowerCase()))
  const keys = new Set(plan.items!.map((i) => i.key))
  const rest = plan.actions.filter((a) => !keys.has(a.itemKey))
  const row = (a: SyncAction) => (
    <li key={a.id}>
      <label className="row">
        <input type="checkbox" checked={checked.has(a.id)} disabled={disabled} onChange={(e) => toggle(a, e.target.checked)} />
        <span>
          <span className="tag verb">{actionVerb(a)}</span>
          {actionText(a)}
        </span>
      </label>
      {a.diff && <DiffView diff={a.diff} />}
    </li>
  )
  const item = (it: PlanItemInfo) => {
    const acts = plan.actions.filter((a) => a.itemKey === it.key)
    const on = acts.filter((a) => checked.has(a.id)).length
    return (
      <li key={it.key} className={`plan-item${it.risk === 'high' ? ' risky' : ''}`}>
        <label className="row">
          <input
            type="checkbox"
            checked={on > 0 && on === acts.length}
            ref={(el) => {
              if (el) el.indeterminate = on > 0 && on < acts.length
            }}
            disabled={disabled || !acts.length}
            onChange={(e) => acts.forEach((a) => toggle(a, e.target.checked))}
          />
          <span>
            {it.verb && <span className="tag verb">{it.verb}</span>}
            <b>{it.title}</b>
            {it.verdict && <span className={`tag verdict-${it.verdict}`} title={tr('Il consiglio di Poly sull’installarla', 'Poly’s advice on installing it')}>{VERDICT_LABEL[it.verdict]}</span>}
            {it.risk && <span className={`tag risk-${it.risk}`}>{RISK_LABEL[it.risk]}</span>}
          </span>
        </label>
        {it.reason && <div className="small plan-item-reason">{it.reason}</div>}
        {it.riskReasons?.length ? (
          <ul className={`small plan-item-risks ${it.risk === 'high' ? 'divergent' : 'warn-text'}`}>
            {it.riskReasons.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        ) : null}
        <details className="plan-preview">
          <summary className="small muted">
            {acts.length === 1 ? tr('1 operazione', '1 operation') : tr(`${acts.length} operazioni`, `${acts.length} operations`)}
          </summary>
          <ul className="plan-list">{acts.map(row)}</ul>
        </details>
      </li>
    )
  }
  return (
    <>
    {plan.referenceRepo && <label className="row">
      <input type="search" style={{ flex: 1 }} aria-label={tr('Filtra Poly Bridge', 'Filter Poly Bridge')} placeholder={tr('Filtra per skill, plugin o dipendenza', 'Filter by skill, plugin or dependency')} value={query} onChange={e => setQuery(e.target.value)} />
      <span className="small">{visible.length} / {plan.items!.length} · {tr('Selezionate', 'Selected')} {checked.size}</span>
    </label>}
    <ul className="plan-list plan-items">
      {visible.filter(i => !i.group).map(item)}
      {(['plugin', 'library'] as const).map(g => {
        const list = visible.filter(i => i.group === g)
        const { title, hint } = groupText(g, plan.referenceTarget)
        return list.length > 0 && (
          <li key={g}>
            <details className="plan-group" open={query.trim() ? true : undefined}>
              <summary>{title} <span className="muted small">{list.length}</span></summary>
              <p className="small muted">{hint}</p>
              <ul>{list.map(item)}</ul>
            </details>
          </li>
        )
      })}
      {rest.map(row)}
      {plan.notes?.map((n) => (
        <li key={n} className="plan-note muted small">
          {n}
        </li>
      ))}
    </ul>
    </>
  )
}

export function PlanModal({ plan, busy, onCancel, onApply, moveToLibrary }: { plan: SyncPlan; busy: boolean; onCancel: () => void; onApply: (ids: string[]) => void; moveToLibrary?: boolean }) {
  const checks = usePlanChecks(plan)
  const { checked } = checks
  const [confirm, setConfirm] = useState(false)
  const risky = riskyChecked(plan, checked)
  if (confirm && risky.length) return <RiskConfirm items={risky} onCancel={() => setConfirm(false)} onConfirm={() => { setConfirm(false); onApply([...checked]) }} />
  const backups = plan.actions.filter((a) => checked.has(a.id) && a.backup).length
  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div className="modal wide" onClick={(e) => e.stopPropagation()}>
        <h3>{plan.targetChange ? tr('Modifica destinazione', 'Change destination') : plan.referenceRepo ? 'Poly Bridge · ' + BRIDGE_ROUTES[plan.referenceTarget ?? 'codex'] + ' · ' + plan.referenceRepo.split(/[\\/]/).pop() : plan.mirror && plan.kind === 'adopt' ? tr('Porta in archivio in mirroring', 'Mirror in Poly’s library') : moveToLibrary ? tr('Sposta nell’archivio di Poly', 'Move to Poly’s library') : PLAN_TITLE[plan.kind]}</h3>
        {plan.actions.length === 0 ? (
          <p>{tr('Nessuna operazione da fare.', 'Nothing to do.')}</p>
        ) : (
          <>
            <p className="small muted">
              {plan.targetChange ? tr('Queste operazioni si applicano insieme.', 'These operations apply together.') : checkHint(plan)}
              {plan.referenceRepo && tr(' Puoi ripristinare i collegamenti da Elementi → Archivio e backup.', ' You can restore links from Items → Library and backups.')}
              {!plan.referenceRepo && backups > 0 &&
                (backups === 1
                  ? tr(' 1 sposta qualcosa nel backup prima di scrivere.', ' 1 moves something to the backup before writing.')
                  : tr(` ${backups} spostano qualcosa nel backup prima di scrivere.`, ` ${backups} move something to the backup before writing.`))}
            </p>
            <PlanChecklist plan={plan} checks={checks} disabled={plan.targetChange} />
          </>
        )}
        {plan.warnings.length > 0 && (
          <ul className="issues warn-text">
            {plan.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        )}
        <div className="row end">
          <button className="btn ghost" onClick={onCancel}>
            {tr('Annulla', 'Cancel')}
          </button>
          {plan.actions.length > 0 && (
            <button className="btn primary" disabled={busy || !checked.size || (moveToLibrary && !plan.actions.some(a => a.op === 'adopt' && checked.has(a.id)))} onClick={() => risky.length ? setConfirm(true) : onApply([...checked])}>
              {applyLabel(plan, checked)}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

export function ResultNote({ r, onClose }: { r: SyncApplyResult; onClose: () => void }) {
  const bad = r.failed.length > 0
  return (
    <div className={`callout ${bad ? '' : 'neutral'}`}>
      <div className="small">
        <b>
          {r.applied} {r.applied === 1 ? tr('operazione eseguita', 'operation done') : tr('operazioni eseguite', 'operations done')}
        </b>
        {r.committed && tr(' · commit registrato nell’archivio', ' · commit recorded in the library')}
        {r.backupId && ` · backup ${r.backupId}`}
        {r.skipped.map((s) => (
          <div key={s.id} className="warn-text">
            {tr('Saltata', 'Skipped')}: {s.reason}
          </div>
        ))}
        {r.failed.map((f) => (
          <div key={f.id} className="divergent">
            {tr('Errore', 'Error')}: {f.error}
          </div>
        ))}
      </div>
      <button className="btn small ghost" onClick={onClose}>
        {tr('Chiudi', 'Close')}
      </button>
    </div>
  )
}
