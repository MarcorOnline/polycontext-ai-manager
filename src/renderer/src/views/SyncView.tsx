import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  SYNC_TARGET_LABELS,
  type AdoptCandidate,
  type AdoptRequest,
  type BackupInfo,
  type SyncAction,
  type SyncApplyResult,
  type SyncLogEntry,
  type SyncPlan,
  type SyncItemKind,
  type SyncStatus,
  type SyncTargetId,
  type TargetState
} from '@shared/types'
import type { Ctx } from '../App'
import { relTime } from '../lib/model'
import { shortPath } from './InventoryView'

const STATE_LABEL: Record<TargetState, string> = {
  ok: 'collegata',
  missing: 'mancante',
  'wrong-link': 'link errato',
  'copy-same': 'copia identica',
  'external-edit': 'modificata fuori',
  outdated: 'da aggiornare',
  conflict: 'conflitto',
  'no-import': 'import mancante',
  'off-default': 'da spegnere'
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
  'off-default': 'warn'
}
const KIND_LABEL: Record<SyncItemKind, string> = { skill: 'skill', instructions: 'istruzioni', mcp: 'MCP' }
const stateLabel = (kind: SyncItemKind, s: TargetState) => (kind === 'mcp' && s === 'ok' ? 'allineato' : kind === 'mcp' && s === 'missing' ? 'assente' : STATE_LABEL[s])
const MODE_LABEL: Record<string, string> = { junction: 'junction', symlink: 'symlink', hardlink: 'hardlink', copy: 'copia', import: 'import' }
const OP_LABEL: Record<string, string> = {
  adopt: 'adozione',
  link: 'collegamento',
  replace: 'sostituzione',
  pull: 'modifica adottata',
  push: 'aggiornamento',
  stub: 'import',
  retire: 'doppione rimosso',
  unmanage: 'fine gestione',
  restore: 'ripristino',
  scope: 'interruttori',
  unlink: 'scollegamento',
  repo: 'repo',
  trust: 'fiducia Codex',
  user: 'utente',
  uninstall: 'disinstallazione',
  rules: 'regole',
  commit: 'commit',
  conflict: 'conflitto'
}
const PLAN_TITLE: Record<SyncPlan['kind'], string> = {
  adopt: 'Anteprima adozione',
  realign: 'Anteprima riallineamento',
  unmanage: 'Smetti di gestire',
  restore: 'Ripristino backup',
  scope: 'Anteprima interruttori',
  uninstall: 'Disinstalla plugin',
  rules: 'Regole dei suggerimenti'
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
      await Promise.all([reloadCands(), reloadSide()])
    })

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
  const ignoredCount = cands?.filter((c) => c.ignored).length ?? 0
  const ignore = (c: AdoptCandidate) =>
    void run(async () => {
      await window.api.ignoreSuggestion(`adopt|${c.key}`, !c.ignored)
      setCands((cs) => cs?.map((x) => (x.key === c.key ? { ...x, ignored: !c.ignored } : x)))
      upd(c.key, { selected: false })
    })
  const problems = status?.items.reduce((n, i) => n + i.targets.filter((t) => t.state !== 'ok').length + i.duplicates.length, 0) ?? 0

  const upd = (key: string, patch: Partial<Draft>) => setDrafts((d) => ({ ...d, [key]: { ...d[key], ...patch } }))

  return (
    <div className="stack">
      <section className="settings">
        <div className="row between">
          <div>
            <h2 className="h2">Archivio</h2>
            <button className="pathlink" onClick={() => status?.ssotExists && void window.api.reveal(status.ssotPath)}>
              {status?.ssotPath ?? ctx.settings.ssotPath}
            </button>
            {status && (
              <span className="muted small">
                {status.ssotExists ? (status.git ? 'versionato con git' : 'git non disponibile: nessuna cronologia') : 'non ancora creato'}
                {' · '}collegamenti a file: {MODE_LABEL[status.fileLinkMode]}
                {status.checkedAt && ` · verificato ${relTime(status.checkedAt)}`}
              </span>
            )}
          </div>
          <div className="row">
            <button className="btn" disabled={busy || !status?.ssotExists} onClick={() => void run(async () => setStatus(await window.api.verifySync()))}>
              Verifica ora
            </button>
            <button className="btn primary" disabled={busy || !problems} onClick={() => void openPlan(window.api.planRealign())}>
              Riallinea{problems ? ` (${problems})` : ''}…
            </button>
          </div>
        </div>
        <div className="form">
          <label className="row">
            <input type="checkbox" checked={sync.watch} onChange={(e) => setSync({ watch: e.target.checked })} />
            Osserva le modifiche in tempo reale {status?.ssotExists && <span className="muted small">({status.watching ? 'attivo' : 'fermo'})</span>}
          </label>
          <label className="row">
            <input type="checkbox" checked={sync.autoRealign} onChange={(e) => setSync({ autoRealign: e.target.checked })} />
            Riallinea in automatico
          </label>
          <label className="row">
            <input type="checkbox" checked={sync.notify} onChange={(e) => setSync({ notify: e.target.checked })} />
            Notifiche di sistema
          </label>
        </div>
        <p className="desc">
          Il riallineamento automatico ricrea i collegamenti mancanti e porta nell'archivio le modifiche fatte da un'app, quando l'archivio non è cambiato nel
          frattempo. Prima di sovrascrivere sposta tutto in un backup. I conflitti li decidi tu. Le cartelle interne di Orca restano in sola lettura: Orca
          riprende skill, istruzioni e server MCP dalle home di Claude e Codex.
        </p>
        {status?.fileLinkMode === 'hardlink' && (
          <p className="desc">
            Windows senza Modalità sviluppatore non crea symlink a file: AGENTS.md viene collegato con un hardlink. Se un editor lo salva sostituendo il file,
            PolyContext se ne accorge e riallinea.
          </p>
        )}
        {status?.error && <div className="note err">{status.error}</div>}
        {!!status?.reinstalled?.length && (
          <div className="note warn">
            <b>Skill dell'archivio di nuovo copiate nei progetti</b>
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

      <section>
        <h2 className="h2">Elementi gestiti {status && <span className="muted small">{status.items.length}</span>}</h2>
        {!status?.items.length ? (
          <div className="empty small">Nessun elemento gestito. Scegli qui sotto cosa portare nell'archivio.</div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Elemento</th>
                <th title="Acceso ovunque, oppure solo nei repo che lo accendono (vista Progetti)">Default</th>
                <th>Destinazioni</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {status.items.map((i) => (
                <tr key={i.key} className="trow">
                  <td>
                    <span className={`tag ${i.kind}`}>{KIND_LABEL[i.kind]}</span>
                    <span className="name">{i.name}</span>
                    {i.ssotMissing && <div className="small divergent">manca nell'archivio</div>}
                    {i.notes?.map((n) => (
                      <div key={n} className="small muted">
                        {n}
                      </div>
                    ))}
                  </td>
                  <td className="small">
                    {i.kind === 'instructions' ? (
                      <span className="muted">—</span>
                    ) : (
                      <>
                        <select
                          value={i.default ?? 'on'}
                          disabled={busy}
                          onChange={(e) => void openPlan(window.api.planScope([{ key: i.key, value: e.target.value as 'on' | 'off' }]))}
                        >
                          <option value="on">acceso ovunque</option>
                          <option value="off">spento di default</option>
                        </select>
                        {(() => {
                          const n = status.repos.filter((r) => r.items.some((x) => x.key === i.key && x.override)).length
                          return n > 0 && <div className="muted">eccezioni in {n} repo</div>
                        })()}
                      </>
                    )}
                  </td>
                  <td>
                    {i.targets.length === 0 && i.default === 'off' && <div className="small muted">nessun collegamento globale: si accende per repo</div>}
                    {i.targets.map((t) => (
                      <div key={t.target} className="small">
                        <span className={`status ${STATE_CLASS[t.state]}`}>{stateLabel(i.kind, t.state)}</span>
                        {t.mode && t.state === 'ok' && <span className="tag">{MODE_LABEL[t.mode]}</span>} {SYNC_TARGET_LABELS[t.target]}
                        {t.detail && t.state !== 'ok' && <span className="muted"> — {t.detail}</span>}
                      </div>
                    ))}
                    {i.duplicates.map((d) => (
                      <div key={d} className="small warn-text">
                        doppione: {shortPath(d)}
                      </div>
                    ))}
                  </td>
                  <td className="num">
                    <button className="btn small ghost" disabled={busy} onClick={() => void openPlan(window.api.planUnmanage([i.key]))}>
                      Smetti di gestire…
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section>
        <div className="row between">
          <h2 className="h2">Da adottare {cands && <span className="muted small">{cands.length - ignoredCount}</span>}</h2>
          <div className="filters">
            <input placeholder="Cerca…" value={query} onChange={(e) => setQuery(e.target.value)} />
            {ignoredCount > 0 && (
              <button className="btn ghost" onClick={() => setShowIgnored(!showIgnored)}>
                {showIgnored ? 'Nascondi ignorati' : `Mostra ignorati (${ignoredCount})`}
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
              Seleziona quelle senza differenze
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
              Anteprima adozione{selected.length ? ` (${selected.length})` : ''}…
            </button>
          </div>
        </div>
        <p className="desc">
          Ogni elemento viene copiato nell'archivio e le cartelle delle app diventano collegamenti all'archivio. Per i server MCP l'archivio tiene la definizione
          e PolyContext scrive solo quella voce in ~/.claude.json e ~/.codex/config.toml; i token restano nelle variabili d'ambiente. Quello che viene
          sostituito va nel backup. Prima vedi l'elenco esatto delle operazioni.
        </p>
        <p className="desc">
          Ci sono anche le skill copiate nei progetti (in almeno due, o accanto a una versione per l'utente): adottarle le porta fuori, una copia invece di
          tante. Le copie nei repo vanno nel backup; se sono versionate in git, la rimozione è una modifica da committare. Le sorgenti scritte nel repo
          (cartella skills/) restano dove sono.
        </p>
        <p className="desc warn-text">
          Codex dichiara di seguire le skill collegate, ma alcune versioni non le hanno caricate. Prova prima con una skill, riavvia Codex e controlla che
          compaia: se manca, ripristina il backup da qui sotto.
        </p>
        {!cands ? (
          <div className="empty small">Ricerca in corso…</div>
        ) : !visible.length ? (
          <div className="empty small">Niente da adottare.</div>
        ) : (
          <table className="table compact">
            <thead>
              <tr>
                <th />
                <th>Elemento</th>
                <th>Copie trovate (sorgente)</th>
                <th>Collega a</th>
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
                      <div className={`small ${c.identical ? 'muted' : 'divergent'}`}>{c.copies.length > 1 ? (c.identical ? 'copie identiche' : 'copie diverse: scegli la sorgente') : 'una copia'}</div>
                      {c.blocked && <div className="small divergent">{c.blocked}</div>}
                      {c.notes?.map((n) => (
                        <div key={n} className="small muted">
                          {n}
                        </div>
                      ))}
                      <button
                        className="btn link small"
                        disabled={busy}
                        title={c.ignored ? 'Torna fra i candidati' : 'Non proporlo più (es. copie volute da un installatore): resta fra gli ignorati'}
                        onClick={() => ignore(c)}
                      >
                        {c.ignored ? 'ripristina' : 'ignora'}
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
                          {x.origin && <span className="tag">{x.origin}</span>}
                          {x.tracked && !x.authored && (
                            <span className="tag" title="Versionata in git: dopo l'applicazione va committata la rimozione">
                              in git
                            </span>
                          )}
                          {x.authored && (
                            <span className="tag" title="Sorgente scritta nel repo: si legge, non si toglie">
                              sorgente
                            </span>
                          )}
                          {!c.identical && <span className="muted">modificata {relTime(x.mtime)}</span>}
                        </label>
                      ))}
                    </td>
                    <td>
                      <TargetPicker kind={c.kind} value={d.targets} onChange={(targets) => upd(c.key, { targets })} />
                      {!!c.projects?.length && (
                        <label
                          className="row small"
                          title={
                            c.kind === 'skill'
                              ? 'Nessun collegamento utente; nei progetti un collegamento all’archivio, escluso da git. Le eccezioni restano nel manifest'
                              : "Niente voce utente in Claude, enabled = false in Codex; l'eccezione accesa resta nel manifest"
                          }
                        >
                          <input type="checkbox" checked={d.offExcept} onChange={(e) => upd(c.key, { offExcept: e.target.checked })} />
                          {c.kind === 'skill' ? 'spenta di default, accesa solo in' : 'spento di default, acceso solo in'}{' '}
                          {c.projects.map((x) => (shortPath(x) === '~' ? '~ (la home)' : shortPath(x))).join(', ')}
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
          <h2 className="h2">Registro</h2>
          {!log.length ? (
            <div className="empty small">Nessuna operazione registrata.</div>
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
            <div className="empty small">Nessun backup.</div>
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
                        Ripristina…
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <button className="btn link small" onClick={() => void window.api.reveal(`${ctx.info.userDataPath}/backups`)}>
            Apri la cartella dei backup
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

function TargetPicker({ kind, value, onChange }: { kind: SyncItemKind; value: SyncTargetId[]; onChange: (v: SyncTargetId[]) => void }) {
  const toggle = (t: SyncTargetId, on: boolean) => onChange(on ? [...value, t] : value.filter((x) => x !== t))
  if (kind === 'mcp') {
    return (
      <div className="small">
        <label className="row">
          <input type="checkbox" checked={value.includes('mcp-claude')} onChange={(e) => toggle('mcp-claude', e.target.checked)} />
          Claude e Orca·Claude
        </label>
        <label className="row">
          <input type="checkbox" checked={value.includes('mcp-codex')} onChange={(e) => toggle('mcp-codex', e.target.checked)} />
          Codex e Orca·Codex
        </label>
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
        Claude e Orca·Claude
      </label>
      <label className="row">
        Codex:
        <select
          value={codex}
          onChange={(e) => onChange([...value.filter((x) => x !== 'agents' && x !== 'codex'), ...(e.target.value ? [e.target.value as SyncTargetId] : [])])}
        >
          <option value="agents">~/.agents/skills (anche Orca·Codex)</option>
          <option value="codex">~/.codex/skills (solo Codex)</option>
          <option value="">nessuno</option>
        </select>
      </label>
    </div>
  )
}

/** Operazioni spuntate di un piano: le scelte di conflitto partono vuote, nessuna versione si scarta senza una decisione esplicita. */
export function usePlanChecks(plan: SyncPlan) {
  const group = (a: SyncAction) => (a.id.startsWith('conflict:') ? a.id.replace(/:(push|pull)$/, '') : undefined)
  const [checked, setChecked] = useState<Set<string>>(() => new Set(plan.actions.filter((a) => !group(a)).map((a) => a.id)))
  const toggle = (a: SyncAction, on: boolean) =>
    setChecked((prev) => {
      const n = new Set(prev)
      const g = group(a)
      if (g) for (const x of plan.actions) if (group(x) === g) n.delete(x.id)
      if (on) n.add(a.id)
      else n.delete(a.id)
      return n
    })
  return { checked, toggle, group }
}

/** L'elenco delle operazioni di un piano, da spuntare: nella finestra dei piani e nella chat del copilota. */
export function PlanChecklist({ plan, checks, disabled }: { plan: SyncPlan; checks: ReturnType<typeof usePlanChecks>; disabled?: boolean }) {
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
                title={a.op === 'scope' ? 'Necessaria: le altre operazioni derivano da questa' : undefined}
                onChange={(e) => toggle(a, e.target.checked)}
              />
              <span>
                <span className="tag">{OP_LABEL[a.op]}</span>
                {a.detail}
                {a.auto && <span className="muted small"> · automatica</span>}
              </span>
            </label>
            {a.preview && (
              <details className="plan-preview">
                <summary className="small">Testo che verrà scritto</summary>
                <pre>{a.preview}</pre>
              </details>
            )}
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

export function PlanModal({ plan, busy, onCancel, onApply }: { plan: SyncPlan; busy: boolean; onCancel: () => void; onApply: (ids: string[]) => void }) {
  const checks = usePlanChecks(plan)
  const { checked } = checks
  const backups = plan.actions.filter((a) => checked.has(a.id) && a.backup).length
  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div className="modal wide" onClick={(e) => e.stopPropagation()}>
        <h3>{PLAN_TITLE[plan.kind]}</h3>
        {plan.actions.length === 0 ? (
          <p>Nessuna operazione da fare.</p>
        ) : (
          <>
            <p className="small muted">
              Niente è stato ancora modificato. Spunta le operazioni da eseguire.{backups > 0 && ` ${backups} spostano qualcosa nel backup prima di scrivere.`}
            </p>
            <PlanChecklist plan={plan} checks={checks} />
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
            Annulla
          </button>
          {plan.actions.length > 0 && (
            <button className="btn primary" disabled={busy || !checked.size} onClick={() => onApply([...checked])}>
              Applica {checked.size} {checked.size === 1 ? 'operazione' : 'operazioni'}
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
          {r.applied} {r.applied === 1 ? 'operazione eseguita' : 'operazioni eseguite'}
        </b>
        {r.committed && ' · commit registrato nell’archivio'}
        {r.backupId && ` · backup ${r.backupId}`}
        {r.skipped.map((s) => (
          <div key={s.id} className="warn-text">
            Saltata: {s.reason}
          </div>
        ))}
        {r.failed.map((f) => (
          <div key={f.id} className="divergent">
            Errore: {f.error}
          </div>
        ))}
      </div>
      <button className="btn small ghost" onClick={onClose}>
        Chiudi
      </button>
    </div>
  )
}
