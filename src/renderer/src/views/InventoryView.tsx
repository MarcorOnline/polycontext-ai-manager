import { Fragment, useEffect, useMemo, useState } from 'react'
import { ALL_APPS, APP_LABELS, type AppId, type Entity, type Instance, type Inventory, type ItemKind, type Level, type Location, type SyncApplyResult, type SyncPlan } from '@shared/types'
import type { Ctx } from '../App'
import { PlanModal, ResultNote } from './SyncView'
import { entityWeight, fmtTokens, instanceWeight, instMap, KIND_LABEL, locMap, mcpUseCounts, mcpUseOf, relTime, skillUseCounts, STATUS_LABEL, usageName } from '../lib/model'
import { AskButton } from '../copilot/AskButton'
import { askEntity } from '../copilot/prompts'

const LEVEL_LABEL: Record<Level, string> = { machine: 'macchina', user: 'utente', project: 'progetto' }

export function InventoryView({ ctx, inv }: { ctx: Ctx; inv: Inventory }) {
  const initStatus = ctx.filter?.startsWith('status:') ? ctx.filter.slice(7) : ''
  const [kind, setKind] = useState<ItemKind | ''>('')
  const [status, setStatus] = useState(initStatus)
  const [app, setApp] = useState<AppId | ''>('')
  const [level, setLevel] = useState<Level | ''>('user')
  const [q, setQ] = useState('')
  const [spreadOnly, setSpreadOnly] = useState(false)
  const [open, setOpen] = useState<string>()
  const locs = useMemo(() => locMap(inv), [inv])
  const insts = useMemo(() => instMap(inv), [inv])
  const uses = useMemo(() => skillUseCounts(ctx.usage), [ctx.usage])
  const mcpUses = useMemo(() => mcpUseCounts(ctx.usage), [ctx.usage])
  const uninstall = useUninstall()
  const { setFocus } = ctx
  useEffect(() => {
    const e = open ? inv.entities.find((x) => x.key === open) : undefined
    setFocus(e ? `elemento aperto: ${KIND_LABEL[e.kind].toLowerCase()} ${e.kind === 'instructions' ? (insts.get(e.instanceIds[0])?.path ?? e.name) : e.name} (${STATUS_LABEL[e.status].toLowerCase()})` : undefined)
  }, [open, inv, insts, setFocus])

  const levelsOf = (e: Entity) => new Set(e.instanceIds.map((id) => locs.get(insts.get(id)?.locationId ?? '')?.level))
  const rows = inv.entities.filter((e) => {
    if (kind && e.kind !== kind) return false
    if (status && e.status !== status) return false
    if (app && !e.apps.includes(app)) return false
    if (spreadOnly) {
      if (!isSpread(e, insts, locs)) return false
    } else if (level && !levelsOf(e).has(level)) return false
    if (q && !e.name.toLowerCase().includes(q.toLowerCase())) return false
    return true
  })

  return (
    <div className="stack">
      {uninstall.ui}
      <div className="filters">
        <input placeholder="Cerca per nome…" value={q} onChange={(e) => setQ(e.target.value)} />
        <select value={kind} onChange={(e) => setKind(e.target.value as ItemKind | '')}>
          <option value="">Tutti i tipi</option>
          {Object.entries(KIND_LABEL).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">Tutti gli stati</option>
          {Object.entries(STATUS_LABEL).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
        <select value={app} onChange={(e) => setApp(e.target.value as AppId | '')}>
          <option value="">Tutte le app</option>
          {ALL_APPS.map((a) => (
            <option key={a} value={a}>
              {APP_LABELS[a]}
            </option>
          ))}
        </select>
        <select value={level} onChange={(e) => setLevel(e.target.value as Level | '')}>
          <option value="">Tutti i livelli</option>
          {Object.entries(LEVEL_LABEL).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
        <label className="row small" title="Skill e MCP locali copiati in più progetti, o generali con copie locali: da portare fuori">
          <input type="checkbox" checked={spreadOnly} onChange={(e) => setSpreadOnly(e.target.checked)} />
          copiati in più posti
        </label>
        <span className="muted small">{rows.length} elementi</span>
      </div>

      <table className="table">
        <thead>
          <tr>
            <th>Nome</th>
            <th>Tipo</th>
            <th>Stato</th>
            {ALL_APPS.map((a) => (
              <th key={a} className="center" title={APP_LABELS[a]}>
                {APP_LABELS[a].replace(' Desktop', '')}
              </th>
            ))}
            <th className="num">Token</th>
            <th className="num" title={ctx.usage ? `Sessioni di Claude, Orca e Codex che hanno usato la skill, o chiamato il server MCP, negli ultimi ${ctx.usage.days} giorni` : 'Lettura delle cronologie in corso…'}>
              Usi
            </th>
            <th className="num">Copie</th>
          </tr>
        </thead>
        <tbody>
          {rows.slice(0, 500).map((e) => {
            const w = entityWeight(e, inv, ctx.profiles)
            const isOpen = open === e.key
            return (
              <Fragment key={e.key}>
                <tr className={isOpen ? 'trow open' : 'trow'} onClick={() => setOpen(isOpen ? undefined : e.key)}>
                  <td className="name">
                    <span className="caret">{isOpen ? '▾' : '▸'}</span> {e.kind === 'instructions' ? shortPath(insts.get(e.instanceIds[0])?.path ?? e.name) : e.name}
                    {e.kind !== 'instructions' && <ScopeTags e={e} insts={insts} locs={locs} />}
                  </td>
                  <td>
                    <span className={`tag ${e.kind}`}>{KIND_LABEL[e.kind]}</span>
                  </td>
                  <td>
                    <span className={`status ${e.status}`}>{STATUS_LABEL[e.status]}</span>
                  </td>
                  {ALL_APPS.map((a) => (
                    <td key={a} className="center">
                      {e.apps.includes(a) ? (
                        <span className="check" title="accesa">●</span>
                      ) : presentIn(e, insts, locs).has(a) ? (
                        <span className="off" title="presente ma spenta">○</span>
                      ) : (
                        <span className="muted">·</span>
                      )}
                    </td>
                  ))}
                  <td className="num">{w ? fmtTokens(w.openai) :e.kind === 'mcp' ? <span className="muted">da misurare</span> : '—'}</td>
                  <td className="num">
                    {e.kind !== 'skill' && e.kind !== 'mcp' ? '' : !ctx.usage ? <span className="muted">…</span> : e.kind === 'skill' ? <UseCell u={uses.get(usageName(e.name))} /> : ctx.usage.mcp ? <UseCell u={mcpUseOf(mcpUses, e.name, e.instanceIds.map((id) => insts.get(id)?.source).find((x) => x?.startsWith('plugin:')))} /> : ''}
                  </td>
                  <td className="num">{e.instanceIds.length}</td>
                </tr>
                {isOpen && (
                  <tr className="detail">
                    <td colSpan={6 + ALL_APPS.length}>
                      <table className="table inner">
                        <thead>
                          <tr>
                            <th>Dove</th>
                            <th>Livello</th>
                            <th>Percorso</th>
                            <th>Attivo</th>
                            <th className="num">Sempre</th>
                            <th className="num">Su richiesta</th>
                            <th>Hash</th>
                          </tr>
                        </thead>
                        <tbody>
                          {e.instanceIds.map((id) => {
                            const i = insts.get(id)!
                            const l = locs.get(i.locationId)!
                            const iw = instanceWeight(i, ctx.profiles)
                            return (
                              <tr key={id}>
                                <td>
                                  {l.label}
                                  {l.readonly && <span className="tag ro">sola lettura</span>}
                                  {i.source && <div className="muted small">{i.source}</div>}
                                  {(i.origin || i.tracked) && (
                                    <div>
                                      {i.origin && <span className="tag">{i.origin}</span>}
                                      {i.tracked && <span className="tag" title="Versionata in git: toglierla dal repo è una modifica da committare">in git</span>}
                                    </div>
                                  )}
                                  <div className="muted small">{l.consumers.map((c) => APP_LABELS[c]).join(' · ')}</div>
                                </td>
                                <td>{LEVEL_LABEL[l.level]}{l.project ? <div className="muted small">{l.project.split(/[\\/]/).pop()}</div> : null}</td>
                                <td>
                                  <button className="pathlink" onClick={() => void window.api.reveal(i.path)}>
                                    {shortPath(i.path)}
                                  </button>
                                  {i.linked && <div className="muted small">→ {shortPath(i.realPath)}</div>}
                                  {i.imports && i.imports.length > 0 && <div className="muted small">importa: {i.imports.map(shortPath).join(' → ')}</div>}
                                  {i.mcp && (
                                    <div className="muted small mono">
                                      {i.mcp.transport} · {i.mcp.url ?? [i.mcp.command, ...(i.mcp.args ?? [])].join(' ')}
                                    </div>
                                  )}
                                </td>
                                <td>{i.enabled ? 'sì' : <span title={i.disabledReason}>no{i.disabledReason ? ` — ${i.disabledReason}` : ''}</span>}</td>
                                <td className="num">{iw ? fmtTokens(iw.openai) : '—'}</td>
                                <td className="num">{i.onDemandWeight ? fmtTokens(i.onDemandWeight.openai) : '—'}</td>
                                <td className="mono small">{i.contentHash.slice(0, 8)}</td>
                              </tr>
                            )
                          })}
                        </tbody>
                      </table>
                      {e.kind === 'plugin' && e.instanceIds.some((id) => insts.get(id)?.locationId.startsWith('user:claude:plugins:')) && (
                        <div className="row">
                          <button className="btn small ghost" disabled={uninstall.busy} onClick={() => uninstall.preview(e.name)}>
                            Disinstalla da Claude…
                          </button>
                          <span className="muted small">Anteprima con un'operazione per installazione. Applicandola PolyContext esegue claude plugin uninstall, dopo il backup dei file che cambia.</span>
                        </div>
                      )}
                      {(e.status === 'divergent' || e.status === 'duplicate') && (
                        <div className="row">
                          <AskButton onAsk={() => ctx.ask(askEntity(inv, e))} label="Chiedi a Poly di risolvere" />
                          <span className="muted small">{e.status === 'divergent' ? 'Confronta le copie e propone quale tenere.' : 'Valuta se portarlo nell’archivio e collegare le cartelle.'}</span>
                        </div>
                      )}
                      {e.kind === 'skill' && insts.get(e.instanceIds[0])?.description && (
                        <p className="desc">{insts.get(e.instanceIds[0])?.description}</p>
                      )}
                    </td>
                  </tr>
                )}
              </Fragment>
            )
          })}
        </tbody>
      </table>
      {rows.length > 500 && <div className="muted small">Mostrati i primi 500: restringi i filtri.</div>}
      <p className="muted small">Colonna Token: o200k (Codex); per Claude vedi la Dashboard e il profiler MCP.</p>
    </div>
  )
}

/** Copie locali in più progetti, o copie locali accanto a una versione generale. */
/** Disinstallazione di un plugin di Claude: anteprima del piano, applicazione solo con il clic, poi una scansione. */
function useUninstall() {
  const [plan, setPlan] = useState<SyncPlan>()
  const [result, setResult] = useState<SyncApplyResult>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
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
  const preview = (id: string) =>
    void run(async () => {
      setResult(undefined)
      setPlan(await window.api.planUninstall([{ id }]))
    })
  const ui = (
    <>
      {error && <div className="note err">{error}</div>}
      {result && <ResultNote r={result} onClose={() => setResult(undefined)} />}
      {plan && (
        <PlanModal
          plan={plan}
          busy={busy}
          onCancel={() => setPlan(undefined)}
          onApply={(ids) =>
            void run(async () => {
              const r = await window.api.applyPlan(plan.id, ids)
              setPlan(undefined)
              setResult(r)
              await window.api.scanNow()
            })
          }
        />
      )}
    </>
  )
  return { preview, busy, ui }
}

function isSpread(e: Entity, insts: Map<string, Instance>, locs: Map<string, Location>): boolean {
  if (e.kind === 'instructions') return false
  const ls = e.instanceIds.map((id) => locs.get(insts.get(id)?.locationId ?? ''))
  const projects = new Set(ls.filter((l) => l?.level === 'project').map((l) => l?.project))
  return projects.size > 1 || (projects.size > 0 && ls.some((l) => l && l.level !== 'project'))
}

/** App in cui l'elemento c'è, acceso o spento. */
function presentIn(e: Entity, insts: Map<string, Instance>, locs: Map<string, Location>): Set<AppId> {
  const out = new Set<AppId>()
  for (const id of e.instanceIds) for (const a of locs.get(insts.get(id)?.locationId ?? '')?.consumers ?? []) out.add(a)
  return out
}

/**
 * Portata: generale (utente, macchina, plugin) o locale (solo in alcuni progetti), con chi l'ha installata e se è in git.
 * Locale in più progetti, o generale con copie locali: è il caso da portare fuori (Sincronizzazione → Da adottare).
 */
function ScopeTags({ e, insts, locs }: { e: Entity; insts: Map<string, Instance>; locs: Map<string, Location> }) {
  const all = e.instanceIds.map((id) => insts.get(id)).filter((i): i is Instance => !!i)
  const local = all.filter((i) => locs.get(i.locationId)?.level === 'project')
  const general = all.filter((i) => locs.get(i.locationId)?.level !== 'project')
  const projects = [...new Set(local.map((i) => locs.get(i.locationId)?.project ?? ''))].filter(Boolean)
  const name = (p: string) => p.split(/[\/]/).pop()
  const plugins = [...new Set(general.map((i) => (i.source?.startsWith('plugin:') ? i.source.slice(7).split('@')[0] : '')))].filter(Boolean)
  const origins = [...new Set(local.map((i) => i.origin?.replace(/, modificata$/, '')).filter(Boolean))]
  const tracked = local.some((i) => i.tracked)
  let tag: { cls: string; label: string; title: string }
  if (!general.length)
    tag =
      projects.length > 1
        ? { cls: 'scope spread', label: `locale · ${projects.length} progetti`, title: `Copiata in ${projects.map(name).join(', ')}: si può portare fuori, una copia invece di ${projects.length}` }
        : { cls: 'scope local', label: `locale · ${name(projects[0] ?? '')}`, title: 'Solo in questo progetto' }
  else {
    const base = plugins.length && general.every((i) => i.source?.startsWith('plugin:')) ? `plugin ${plugins.join(', ')}` : 'generale'
    tag = projects.length
      ? { cls: 'scope spread', label: `${base} + ${projects.length} ${projects.length > 1 ? 'copie locali' : 'copia locale'}`, title: `Esiste anche in ${projects.map(name).join(', ')}: le app vedono più versioni con lo stesso nome` }
      : { cls: 'scope general', label: base, title: 'Installata per l’utente: vale in tutti i progetti' }
  }
  return (
    <>
      <span className={`tag ${tag.cls}`} title={tag.title}>
        {tag.label}
      </span>
      {origins.map((o) => (
        <span key={o} className="tag" title="Chi l'ha installata">
          {o}
        </span>
      ))}
      {tracked && (
        <span className="tag" title="Almeno una copia locale è versionata in git">
          in git
        </span>
      )}
    </>
  )
}

function UseCell({ u }: { u?: { n: number; last: string } }) {
  if (!u) return <span className="muted">0</span>
  return <span title={`ultimo uso ${relTime(u.last)}`}>{u.n}</span>
}

export function shortPath(p: string): string {
  return p
    .replace(/^.*[\\/]AppData[\\/]Roaming[\\/]orca/i, '%APPDATA%\\orca')
    .replace(/^.*[\\/]AppData[\\/]Local[\\/]/i, '%LOCALAPPDATA%\\')
    .replace(/^[A-Z]:\\Users\\[^\\]+/i, '~')
    .replace(/^\/(Users|home)\/[^/]+/, '~')
}
