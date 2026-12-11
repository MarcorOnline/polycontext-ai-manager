import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import {
  ALL_APPS,
  APP_LABELS,
  CODEX_BUNDLED_KEY,
  CODEX_BUNDLED_OFF,
  CODEX_SKILL_OFF,
  USER_SKILL_OFF,
  type AppId,
  type Inventory,
  type ProjectInfo,
  type ProjectOverride,
  type RepoScopeApp,
  type RepoScopeItem,
  type RepoScopeStatus,
  type RepoSuggestion,
  type ScopeChange,
  type ScopeValue,
  type SuggestionsResult,
  type SyncApplyResult,
  type SyncPlan
} from '@shared/types'
import type { Ctx } from '../App'
import { appBudget, type AppBudget, fmtFor, fmtTokens, instanceWeight, KIND_LABEL, locMap, relTime, sessionCounts, skillUseCounts, tokensFor, usageName, type ProfileMap } from '../lib/model'
import { shortPath } from './InventoryView'
import { PlanModal, ResultNote } from './SyncView'

export function Projects({ ctx, inv }: { ctx: Ctx; inv: Inventory }) {
  const [q, setQ] = useState('')
  const [onlyAgent, setOnlyAgent] = useState(true)
  const [open, setOpen] = useState<string>()
  const [sugg, setSugg] = useState<SuggestionsResult>()
  const locs = useMemo(() => locMap(inv), [inv])

  // Suggerimenti: ricalcolati dopo ogni scansione, ogni lettura delle cronologie e ogni cambio dell'archivio (rules.yaml compreso).
  const loadSugg = useCallback(() => window.api.getSuggestions().then(setSugg, () => undefined), [])
  const { setFocus } = ctx
  useEffect(() => setFocus(open ? `progetto aperto: ${open}` : undefined), [open, setFocus])
  useEffect(() => {
    void loadSugg()
  }, [loadSugg, inv, ctx.usage])
  useEffect(() => window.api.onSyncStatus(() => void loadSugg()), [loadSugg])

  const rows = useMemo(
    () =>
      inv.projects
        .map((p) => {
          const items = inv.instances.filter((i) => locs.get(i.locationId)?.project?.toLowerCase() === p.path.toLowerCase())
          return { p, items }
        })
        .filter(({ p, items }) => (!onlyAgent || items.length > 0) && (!q || p.path.toLowerCase().includes(q.toLowerCase())))
        .sort((a, b) => b.items.length - a.items.length || a.p.path.localeCompare(b.p.path)),
    [inv, locs, q, onlyAgent]
  )

  return (
    <div className="stack">
      <UserDefaults ctx={ctx} inv={inv} sugg={sugg} reload={loadSugg} />
      <div className="filters">
        <input placeholder="Filtra per percorso…" value={q} onChange={(e) => setQ(e.target.value)} />
        <label className="row">
          <input type="checkbox" checked={onlyAgent} onChange={(e) => setOnlyAgent(e.target.checked)} />
          Solo progetti con configurazione agenti
        </label>
        <span className="muted small">
          {rows.length} di {inv.projects.length} progetti in {ctx.settings.projectRoots.length} root
        </span>
      </div>
      <table className="table">
        <thead>
          <tr>
            <th>Progetto</th>
            <th>Marker</th>
            <th className="num">Elementi</th>
            {ALL_APPS.map((a) => (
              <th key={a} className="num" title="Contesto totale a inizio sessione in questa repo (utente + progetto)">
                {APP_LABELS[a].replace(' Desktop', '')}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ p, items }) => {
            const isOpen = open === p.path
            const budgets = ALL_APPS.map((a) => appBudget(inv, ctx.profiles, a, p.path))
            const todo = (sugg?.byRepo[p.path] ?? []).filter((s) => !s.ignored)
            const save = todo.length ? saving(inv, ctx.profiles, p.path, todo.flatMap((s) => s.simulate)) : undefined
            return (
              <Fragment key={p.path}>
                <tr className={isOpen ? 'trow open' : 'trow'} onClick={() => setOpen(isOpen ? undefined : p.path)}>
                  <td className="name">
                    <span className="caret">{isOpen ? '▾' : '▸'}</span> <b>{p.name}</b>
                    {save && (
                      <span className="tag sugg" title="Suggerimenti delle regole: apri il progetto per vederli e applicarli">
                        {todo.length} {todo.length === 1 ? 'suggerimento' : 'suggerimenti'}
                        {save.claude > 0 && ` · Claude −${fmtTokens(save.claude)}`}
                        {save.codex > 0 && ` · Codex −${fmtTokens(save.codex)}`}
                      </span>
                    )}
                    {todo.some((s) => s.duplicate) && (
                      <span className="tag dup" title="Skill del repo con lo stesso nome di skill di un plugin acceso qui: apri il progetto per vederle">
                        skill doppie
                      </span>
                    )}
                    <div className="muted small">{shortPath(p.path)}</div>
                  </td>
                  <td className="small">
                    {p.markers
                      .filter((m) => m !== '.git')
                      .map((m) => (
                        <span key={m} className="tag">
                          {m}
                        </span>
                      ))}
                  </td>
                  <td className="num">{items.length}</td>
                  {budgets.map((b) => (
                    <td key={b.app} className="num" title={budgetTitle(b)}>
                      {fmtFor(b.total, b.app)}
                    </td>
                  ))}
                </tr>
                {isOpen && (
                  <tr className="detail">
                    <td colSpan={3 + ALL_APPS.length}>
                      <SuggestionsPanel ctx={ctx} inv={inv} repo={p.path} all={sugg?.byRepo[p.path] ?? []} sugg={sugg} reload={loadSugg} />
                      <RepoSwitches repo={p.path} />
                      <SkillUsePanel ctx={ctx} inv={inv} p={p} />
                      <h3 className="h3 spaced">Elementi trovati nel progetto</h3>
                      {items.length === 0 ? (
                        <div className="muted">Nessuna skill, MCP o istruzione di progetto.</div>
                      ) : (
                        <table className="table inner">
                          <tbody>
                            {items.map((i) => {
                              const l = locs.get(i.locationId)!
                              const w = instanceWeight(i, ctx.profiles)
                              return (
                                <tr key={i.id}>
                                  <td>
                                    <span className={`tag ${i.kind}`}>{KIND_LABEL[i.kind]}</span> {i.name}
                                  </td>
                                  <td className="small">{l.label}</td>
                                  <td className="small">{l.consumers.map((c) => APP_LABELS[c]).join(', ')}</td>
                                  <td>{i.enabled ? '' : <span className="muted small">off — {i.disabledReason}</span>}</td>
                                  <td className="num">{w ? fmtTokens(w.openai) : i.kind === 'mcp' ? <span className="muted">da misurare</span> : '—'}</td>
                                </tr>
                              )
                            })}
                          </tbody>
                        </table>
                      )}
                    </td>
                  </tr>
                )}
              </Fragment>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

/** Token risparmiati per Claude e Codex (app desktop) applicando le eccezioni simulate; senza repo, a livello utente. */
function saving(inv: Inventory, profiles: ProfileMap, repo: string | undefined, extra: ProjectOverride[]): { claude: number; codex: number } {
  const d = (app: 'claude' | 'codex') => (tokensFor(appBudget(inv, profiles, app, repo).total, app)?.n ?? 0) - (tokensFor(appBudget(inv, profiles, app, repo, extra).total, app)?.n ?? 0)
  return { claude: d('claude'), codex: d('codex') }
}

const ACTION_LABEL = (s: RepoSuggestion) =>
  s.repo
    ? s.action === 'on'
      ? 'accendi qui'
      : s.kind === 'plugin'
        ? 'spegni il plugin qui'
        : 'spegni qui'
    : s.kind === 'plugin'
      ? "spegni il plugin per l'utente"
      : s.changes.some((c) => !c.app)
        ? "spegni di default nell'archivio"
        : "spegni per l'utente"

/** Sessioni nella finestra dell'uso, in tutte le cartelle. */
function allSessions(ctx: Ctx): { claude: number; codex: number } {
  const out = { claude: 0, codex: 0 }
  for (const s of ctx.usage?.sessions ?? []) out[s.family]++
  return out
}

/**
 * Suggerimenti delle regole per un repo, o per l'utente (repo assente: elementi mai usati in nessun repo).
 * Si scelgono e si applicano con un solo piano (anteprima e backup come sempre). Le regole non scrivono nulla da sole.
 */
function SuggestionsPanel({ ctx, inv, repo, all, sugg, reload }: { ctx: Ctx; inv: Inventory; repo?: string; all: RepoSuggestion[]; sugg?: SuggestionsResult; reload: () => Promise<void> }) {
  const [showIgnored, setShowIgnored] = useState(false)
  const [unchecked, setUnchecked] = useState<Set<string>>(new Set())
  const [plan, setPlan] = useState<SyncPlan>()
  const [result, setResult] = useState<SyncApplyResult>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const per = useMemo(() => new Map(all.map((s) => [s.id, saving(inv, ctx.profiles, repo, s.simulate)])), [all, inv, ctx.profiles, repo])
  const weight = (s: RepoSuggestion) => (per.get(s.id)?.claude ?? 0) + (per.get(s.id)?.codex ?? 0)
  const visible = all
    .filter((s) => showIgnored || !s.ignored)
    .sort((a, b) => Number(!!a.ignored) - Number(!!b.ignored) || Number(!!b.duplicate) - Number(!!a.duplicate) || weight(b) - weight(a) || a.name.localeCompare(b.name))
  const selected = visible.filter((s) => !s.ignored && !unchecked.has(s.id))
  const before = { claude: appBudget(inv, ctx.profiles, 'claude', repo).total, codex: appBudget(inv, ctx.profiles, 'codex', repo).total }
  const extra = selected.flatMap((s) => s.simulate)
  const after = { claude: appBudget(inv, ctx.profiles, 'claude', repo, extra).total, codex: appBudget(inv, ctx.profiles, 'codex', repo, extra).total }
  const ignoredCount = all.filter((s) => s.ignored).length
  const stuck = repo ? (sugg?.stuck[repo]?.names ?? []) : []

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

  if (!sugg) return <div className="muted small">Calcolo dei suggerimenti…</div>
  const rules = sugg.rules
  const ses = repo ? sessionCounts(ctx.usage, repo) : allSessions(ctx)
  const rulesLine = rules.error ? (
    <div className="note warn small">{rules.error}: vale la regola predefinita sull'uso delle skill.</div>
  ) : (
    <span className="muted small" title={rules.file}>
      {rules.builtin
        ? `Regola predefinita: skill mai usate negli ultimi 30 giorni, con almeno 5 sessioni${repo ? ' nel repo' : ''} (rules.yaml non c'è)`
        : `rules.yaml: ${rules.rules.filter((r) => repo || (r.unused !== undefined && !r.when && !r.unless)).map((r) => r.name).join(', ') || 'nessuna regola sull’uso senza condizioni sul repo'}`}
    </span>
  )
  const fmtSave = (x?: { claude: number; codex: number }) =>
    x && (x.claude > 0 || x.codex > 0) ? [x.claude > 0 && `Claude −${fmtTokens(x.claude)}`, x.codex > 0 && `Codex −${fmtTokens(x.codex)}`].filter(Boolean).join(' · ') : '—'

  return (
    <div className="stack-sm spaced">
      <div className="row between">
        <h3 className="h3">{repo ? 'Suggerimenti' : 'Mai usati in nessun repo'}</h3>
        {rulesLine}
      </div>
      {!all.length ? (
        <div className="muted small">
          {repo ? 'Nessun suggerimento per questo repo. Sessioni qui' : 'Nessun elemento caricato per l’utente è rimasto inutilizzato. Sessioni'} negli ultimi 30 giorni: Claude {ses.claude}, Codex {ses.codex}.
        </div>
      ) : (
        <table className="table inner">
          <thead>
            <tr>
              <th />
              <th>Elemento</th>
              <th>Azione</th>
              <th>Perché</th>
              <th>Per app</th>
              <th className="num" title={repo ? 'Token risparmiati a ogni sessione in questo repo (Claude e Codex Desktop)' : 'Token risparmiati a ogni sessione, in ogni repo (Claude e Codex Desktop)'}>
                Risparmio
              </th>
              <th />
            </tr>
          </thead>
          <tbody>
            {visible.map((s) => (
              <tr key={s.id} className={s.ignored ? 'muted' : undefined}>
                <td>
                  <input
                    type="checkbox"
                    disabled={busy || s.ignored}
                    checked={!s.ignored && !unchecked.has(s.id)}
                    onChange={(e) => setUnchecked((u) => toggle(u, s.id, !e.target.checked))}
                  />
                </td>
                <td>
                  <span className={`tag ${s.kind}`}>{KIND_LABEL[s.kind]}</span> {s.name}
                  {s.duplicate && (
                    <div className="small warn-text" title="Claude carica sia le skill del repo sia quelle del plugin con lo stesso nome: quando sceglie da solo può prendere quella del plugin">
                      skill doppie nel repo
                    </div>
                  )}
                  {s.repo && s.unusedEverywhere && (
                    <div className="small warn-text" title="Nessuna sessione l'ha usata, in nessuna cartella: conviene spegnerla per l'utente (Default per l'utente, in cima a Progetti) invece che repo per repo">
                      mai usata in nessun repo
                    </div>
                  )}
                </td>
                <td className="small">{ACTION_LABEL(s)}</td>
                <td className="small">
                  {s.reason}
                  <div className="muted">regola: {s.rule}</div>
                </td>
                <td className="small">
                  {s.effects.map((e) => (
                    <span key={e.app} className={`status ${e.ok ? 'ok' : 'warn'}`} title={e.detail}>
                      {e.app === 'claude' ? 'Claude' : 'Codex'}: {e.ok ? (s.action === 'on' ? 'si accende' : 'si spegne') : 'resta com’è'}
                    </span>
                  ))}
                  {s.effects
                    .filter((e) => !e.ok)
                    .map((e) => (
                      <div key={e.app} className="muted">
                        {e.detail}
                      </div>
                    ))}
                </td>
                <td className="num small">{fmtSave(per.get(s.id))}</td>
                <td>
                  <button className="btn link small" disabled={busy} onClick={() =>
                      void run(async () => {
                        await window.api.ignoreSuggestion(s.id, !s.ignored)
                        await reload()
                      })
                    }>
                    {s.ignored ? 'ripristina' : 'ignora'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {stuck.length > 0 && (
        <div className="small muted">
          Codex: {stuck.length} skill mai usate qui restano accese, perché sono fuori dall'archivio e Codex non ha un interruttore per repo per le skill: {stuck.slice(0, 12).join(', ')}
          {stuck.length > 12 && ` e altre ${stuck.length - 12}`}. Quelle che non usi da nessuna parte si spengono per l'utente, in cima a Progetti.
        </div>
      )}
      {error && <div className="note err">{error}</div>}
      {result && <ResultNote r={result} onClose={() => setResult(undefined)} />}
      {(all.length > 0 || ignoredCount > 0) && (
        <div className="row between">
          <span className="small">
            {selected.length > 0 && (
              <>
                A ogni sessione {repo ? 'qui' : 'fuori dai repo (in ogni repo si somma a ciò che il repo aggiunge)'}: Claude {fmtFor(before.claude, 'claude')} → {fmtFor(after.claude, 'claude')} · Codex{' '}
                {fmtFor(before.codex, 'codex')} → {fmtFor(after.codex, 'codex')}
              </>
            )}
          </span>
          <div className="row">
            {ignoredCount > 0 && (
              <button className="btn ghost small" onClick={() => setShowIgnored(!showIgnored)}>
                {showIgnored ? 'Nascondi ignorati' : `Mostra ignorati (${ignoredCount})`}
              </button>
            )}
            <button
              className="btn primary small"
              disabled={busy || !selected.length}
              onClick={() =>
                void run(async () => {
                  setResult(undefined)
                  setPlan(await window.api.planScope(selected.flatMap((s) => s.changes)))
                })
              }
            >
              Anteprima{selected.length ? ` (${selected.length})` : ''}…
            </button>
          </div>
        </div>
      )}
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
              setUnchecked(new Set())
              // Le eccezioni scritte nei file del repo entrano nell'inventario con la scansione: poi si ricalcolano conti e suggerimenti.
              await window.api.scanNow()
              await reload()
            })
          }
        />
      )}
    </div>
  )
}

/** Anteprima e applicazione di un piano di interruttori, con errori e risultato: dopo, scansione e ricarica. */
function usePlan(after: () => Promise<void>) {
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
  const preview = (changes: ScopeChange[]) =>
    void run(async () => {
      setResult(undefined)
      setPlan(await window.api.planScope(changes))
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
              // I valori scritti nei file delle app entrano nell'inventario con la scansione.
              await window.api.scanNow()
              await after()
            })
          }
        />
      )}
    </>
  )
  return { busy, preview, ui }
}

/**
 * Default per l'utente di ciò che non passa dall'archivio: plugin (app per app) e skill fuori dall'archivio.
 * Si scrive in ~/.claude/settings.json e ~/.codex/config.toml, sempre con anteprima e backup; le eccezioni per repo restano negli interruttori del progetto.
 */
function UserDefaults({ ctx, inv, sugg, reload }: { ctx: Ctx; inv: Inventory; sugg?: SuggestionsResult; reload: () => Promise<void> }) {
  const [open, setOpen] = useState(false)
  const { busy, preview, ui } = usePlan(reload)
  const todo = (sugg?.user ?? []).filter((s) => !s.ignored)
  const save = todo.length ? saving(inv, ctx.profiles, undefined, todo.flatMap((s) => s.simulate)) : undefined
  return (
    <div className="card userdefaults">
      <div className="row between">
        <div className="card-head">
          Default per l'utente
          {save && (
            <span className="tag sugg" title="Elementi mai usati in nessun repo negli ultimi 30 giorni">
              {todo.length} mai {todo.length === 1 ? 'usato' : 'usati'}
              {save.claude > 0 && ` · Claude −${fmtTokens(save.claude)}`}
              {save.codex > 0 && ` · Codex −${fmtTokens(save.codex)}`}
            </span>
          )}
        </div>
        <button className="btn ghost small" onClick={() => setOpen(!open)}>
          {open ? 'Chiudi' : 'Apri'}
        </button>
      </div>
      <div className="muted small">
        Plugin e skill fuori dall'archivio, accesi o spenti in ogni sessione e in ogni repo: <code>~/.claude/settings.json</code> per Claude, <code>~/.codex/config.toml</code> per
        Codex. Le eccezioni di un repo restano nei suoi interruttori.
      </div>
      {open && (
        <>
          <SuggestionsPanel ctx={ctx} inv={inv} all={sugg?.user ?? []} sugg={sugg} reload={reload} />
          <PluginDefaults ctx={ctx} inv={inv} busy={busy} preview={preview} />
          <UserOffSkills inv={inv} busy={busy} preview={preview} />
          <div className="muted small">
            Orca · Claude e Orca · Codex hanno copie proprie di questi file, che PolyContext non scrive: Orca le aggiorna da sé (le voci nuove arrivano in pochi minuti); quello che resta
            diverso compare in Dashboard.
          </div>
          {ui}
        </>
      )}
    </div>
  )
}

type PluginRow = {
  id: string
  on: { claude?: boolean; codex?: boolean }
  orca: { claude: boolean[]; codex: boolean[] }
  skills: Set<string>
  mcp: Set<string>
  w: { claude: number; codex: number }
}

/** Plugin installati per l'utente, con lo stato per app (e per le copie di Orca), le skill, i server MCP e il peso a ogni sessione. */
function pluginRows(inv: Inventory, profiles: ProfileMap): PluginRow[] {
  const locs = locMap(inv)
  const rows = new Map<string, PluginRow>()
  const get = (id: string) => rows.get(id) ?? rows.set(id, { id, on: {}, orca: { claude: [], codex: [] }, skills: new Set(), mcp: new Set(), w: { claude: 0, codex: 0 } }).get(id)!
  for (const i of inv.instances) {
    const loc = locs.get(i.locationId)
    if (!loc || loc.level !== 'user') continue
    const app: AppId = loc.consumers[0]
    if (i.kind === 'plugin') {
      const r = get(i.name)
      if (app === 'claude' || app === 'codex') r.on[app] = i.enabled
      else r.orca[app === 'orca-claude' ? 'claude' : 'codex'].push(i.enabled)
      continue
    }
    if (!i.source?.startsWith('plugin:') || (app !== 'claude' && app !== 'codex')) continue
    const r = get(i.source.slice(7))
    if (i.kind === 'skill') r.skills.add(i.name)
    if (i.kind === 'mcp') r.mcp.add(i.name)
    r.w[app] += tokensFor(instanceWeight(i, profiles), app)?.n ?? 0
  }
  const on = (r: PluginRow) => Number(!!(r.on.claude || r.on.codex))
  return [...rows.values()].filter((r) => r.on.claude !== undefined || r.on.codex !== undefined).sort((a, b) => on(b) - on(a) || b.w.claude + b.w.codex - (a.w.claude + a.w.codex) || a.id.localeCompare(b.id))
}

function PluginDefaults({ ctx, inv, busy, preview }: { ctx: Ctx; inv: Inventory; busy: boolean; preview: (c: ScopeChange[]) => void }) {
  const rows = useMemo(() => pluginRows(inv, ctx.profiles), [inv, ctx.profiles])
  const uses = useMemo(() => skillUseCounts(ctx.usage), [ctx.usage])
  if (!rows.length) return null
  const cell = (r: PluginRow, app: 'claude' | 'codex') => {
    const v = r.on[app]
    if (v === undefined) return <span className="muted">non installato</span>
    const orca = r.orca[app].filter((x) => x !== v)
    return (
      <>
        <select value={v ? 'on' : 'off'} disabled={busy} onChange={(e) => preview([{ key: `plugin:${r.id}`, value: e.target.value as 'on' | 'off', app }])}>
          <option value="on">acceso</option>
          <option value="off">spento</option>
        </select>
        {orca.length > 0 && <div className="small warn-text">Orca: {v ? 'spento' : 'acceso'}</div>}
      </>
    )
  }
  return (
    <div className="stack-sm">
      <h3 className="h3">Plugin</h3>
      <table className="table inner">
        <thead>
          <tr>
            <th>Plugin</th>
            <th>Claude</th>
            <th>Codex</th>
            <th title={ctx.usage ? `Sessioni che hanno usato le sue skill negli ultimi ${ctx.usage.days} giorni, in qualunque cartella` : undefined}>Contenuto · usi</th>
            <th className="num" title="Token a ogni sessione quando è acceso (nome e descrizione delle skill, schema dei tool MCP misurati)">
              Peso
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const n = [...r.skills].reduce((t, s) => t + (uses.get(usageName(s))?.n ?? 0), 0)
            return (
              <tr key={r.id}>
                <td>
                  <span className="tag plugin">plugin</span> {r.id}
                </td>
                <td className="small">{cell(r, 'claude')}</td>
                <td className="small">{cell(r, 'codex')}</td>
                <td className="small">
                  {[r.skills.size && `${r.skills.size} skill`, r.mcp.size && `${r.mcp.size} MCP`].filter(Boolean).join(' · ') || '—'}
                  {r.skills.size > 0 && ctx.usage && <span className={n ? '' : 'warn-text'}> · {n ? `${n} usi` : 'mai usate'}</span>}
                </td>
                <td className="num small">
                  {[r.on.claude !== undefined && `Claude ${fmtTokens(r.w.claude)}`, r.on.codex !== undefined && `Codex ${fmtTokens(r.w.codex)}`].filter(Boolean).join(' · ')}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
      <div className="muted small">Cambiare un valore apre l'anteprima. Spento per l'utente, un plugin resta acceso nei repo che lo accendono (interruttori del progetto).</div>
    </div>
  )
}

/**
 * Skill fuori dall'archivio spente per l'utente (skillOverrides di Claude, [[skills.config]] di Codex) e skill incluse con Codex
 * spente tutte insieme ([skills.bundled]): si riaccendono da qui.
 */
function UserOffSkills({ inv, busy, preview }: { inv: Inventory; busy: boolean; preview: (c: ScopeChange[]) => void }) {
  const { rows, bundled } = useMemo(() => {
    const locs = locMap(inv)
    const out = new Map<string, Set<string>>()
    const bundled: string[] = []
    const add = (name: string, app: string) => out.set(name, (out.get(name) ?? new Set()).add(app))
    for (const i of inv.instances) {
      const loc = locs.get(i.locationId)
      if (i.kind !== 'skill' || i.source?.startsWith('plugin:') || loc?.level !== 'user') continue
      if (i.disabledReason === USER_SKILL_OFF && loc.consumers.includes('claude')) add(i.name, 'Claude')
      if (i.disabledReason === CODEX_SKILL_OFF && loc.consumers.includes('codex')) add(i.name, 'Codex')
      if (i.disabledReason === CODEX_BUNDLED_OFF && loc.consumers.includes('codex')) bundled.push(i.name)
    }
    return { rows: [...out].sort(([a], [b]) => a.localeCompare(b)), bundled: bundled.sort() }
  }, [inv])
  if (!rows.length && !bundled.length) return null
  return (
    <div className="stack-sm">
      <h3 className="h3">Skill spente per l'utente</h3>
      <table className="table inner">
        <tbody>
          {bundled.length > 0 && (
            <tr>
              <td>
                <span className="tag skill">skill</span> skill incluse con Codex ({bundled.length})
                <div className="small muted">{bundled.join(', ')}</div>
              </td>
              <td className="small">spente per Codex ([skills.bundled])</td>
              <td className="num">
                <button className="btn ghost small" disabled={busy} onClick={() => preview([{ key: CODEX_BUNDLED_KEY, value: 'on' }])}>
                  Riaccendi…
                </button>
              </td>
            </tr>
          )}
          {rows.map(([name, apps]) => (
            <tr key={name}>
              <td>
                <span className="tag skill">skill</span> {name}
              </td>
              <td className="small">spenta per {[...apps].join(' e ')}</td>
              <td className="num">
                <button className="btn ghost small" disabled={busy} onClick={() => preview([{ key: `skill:${name}`, value: 'on' }])}>
                  Riaccendi…
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="muted small">Per Claude un repo può riaccenderla da sé, dagli interruttori del progetto; per Codex lo spegnimento vale in tutti i repo.</div>
    </div>
  )
}

type UseRow = { name: string; origin: string; claude?: { n: number; w: number; exact: boolean }; codex?: { n: number; w: number }; last?: string }

/** Skill caricate in questo repo e quante sessioni le hanno usate negli ultimi 30 giorni. */
function SkillUsePanel({ ctx, inv, p }: { ctx: Ctx; inv: Inventory; p: ProjectInfo }) {
  const [all, setAll] = useState(false)
  const data = useMemo(() => {
    if (!ctx.usage) return undefined
    const rows = new Map<string, UseRow>()
    const sums = { claude: { loaded: 0, used: 0, idle: 0, exact: true }, codex: { loaded: 0, used: 0, idle: 0, exact: true } }
    for (const fam of ['claude', 'codex'] as const) {
      const counts = skillUseCounts(ctx.usage, fam, p.path)
      const b = appBudget(inv, ctx.profiles, fam, p.path)
      for (const it of b.items) {
        if (it.inst.kind !== 'skill') continue
        const k = usageName(it.inst.name)
        const c = counts.get(k)
        const t = tokensFor(it.weight, fam)
        const r = rows.get(k) ?? { name: it.inst.name, origin: it.inst.source?.replace(/^plugin:/, 'plugin ') ?? it.loc.label }
        r[fam] = { n: c?.n ?? 0, w: t?.n ?? 0, exact: t?.exact ?? true }
        if (c && (!r.last || c.last > r.last)) r.last = c.last
        rows.set(k, r)
        const s = sums[fam]
        s.loaded++
        if (c) s.used++
        else {
          s.idle += t?.n ?? 0
          s.exact &&= t?.exact ?? true
        }
      }
    }
    const uses = (r: UseRow) => (r.claude?.n ?? 0) + (r.codex?.n ?? 0)
    const weight = (r: UseRow) => Math.max(r.claude?.w ?? 0, r.codex?.w ?? 0)
    const list = [...rows.values()].sort((a, b) => uses(b) - uses(a) || weight(b) - weight(a) || a.name.localeCompare(b.name))
    return { list, sums, used: list.filter((r) => uses(r) > 0).length }
  }, [ctx.usage, ctx.profiles, inv, p.path])

  if (!ctx.usage) return <div className="muted small spaced">Lettura delle cronologie delle chat per l'uso delle skill…</div>
  if (!data || !data.list.length) return null
  const shown = all ? data.list : data.list.slice(0, Math.max(data.used, 0) + 8)
  const cell = (x: { n: number } | undefined) => (x === undefined ? <span className="muted">non caricata</span> : x.n ? x.n : <span className="warn-text">mai</span>)
  const line = (fam: 'claude' | 'codex', label: string) => {
    const s = data.sums[fam]
    if (!s.loaded) return null
    return (
      <div className="small">
        <b>{label}</b>: {s.loaded} skill caricate, {s.used} usate qui.
        {s.loaded > s.used && ` Le altre ${s.loaded - s.used} pesano ${s.exact ? '' : '≈'}${fmtTokens(s.idle)} token a ogni sessione.`}
      </div>
    )
  }
  return (
    <div className="stack spaced">
      <div className="row between">
        <h3 className="h3">Uso delle skill negli ultimi {ctx.usage.days} giorni</h3>
        <span className="muted small" title="Cronologie lette in sola lettura: si salvano solo nomi di skill, cartelle e orari.">
          aggiornato {relTime(ctx.usage.computedAt)} · {ctx.usage.files} cronologie
        </span>
      </div>
      {line('claude', 'Claude e Orca · Claude')}
      {line('codex', 'Codex e Orca · Codex')}
      <table className="table inner">
        <thead>
          <tr>
            <th>Skill</th>
            <th>Da dove</th>
            <th className="num" title="Sessioni di Claude Code o della chat di Orca in questo repo che l'hanno usata (strumento Skill o /nome)">
              Claude
            </th>
            <th className="num" title="Sessioni di Codex in questo repo che l'hanno usata ($nome o lettura del suo SKILL.md)">
              Codex
            </th>
            <th>Ultimo uso</th>
            <th className="num" title="Token a ogni sessione (nome e descrizione)">
              Peso
            </th>
          </tr>
        </thead>
        <tbody>
          {shown.map((r) => (
            <tr key={r.name}>
              <td>{r.name}</td>
              <td className="small muted">{r.origin}</td>
              <td className="num">{cell(r.claude)}</td>
              <td className="num">{cell(r.codex)}</td>
              <td className="small">{r.last ? relTime(r.last) : '—'}</td>
              <td className="num">{fmtTokens(Math.max(r.claude?.w ?? 0, r.codex?.w ?? 0))}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="row between">
        <span className="muted small">
          Contano le sessioni aperte in questa cartella o sotto; quelle dei worktree in altre cartelle non sono incluse. Le skill che qui non usi
          compaiono fra i suggerimenti qui sopra, da spegnere in un clic.
        </span>
        {data.list.length > shown.length || all ? (
          <button className="btn ghost small" onClick={() => setAll(!all)}>
            {all ? 'Mostra meno' : `Mostra tutte (${data.list.length})`}
          </button>
        ) : null}
      </div>
    </div>
  )
}

function toggle(s: Set<string>, k: string, on: boolean): Set<string> {
  const n = new Set(s)
  if (on) n.add(k)
  else n.delete(k)
  return n
}

/** Da cosa è composto il numero della riga: utente + macchina + progetto, comprese le skill dei plugin e quelle collegate. */
function budgetTitle(b: AppBudget): string {
  const k = b.byKind
  return [
    `${APP_LABELS[b.app]}, a inizio sessione in questo repo:`,
    `istruzioni (testo intero, con gli @import): ${k.instructions.count} file, ${fmtFor(k.instructions, b.app)}`,
    `skill (solo nome e descrizione; il corpo si carica quando servono): ${k.skill.count}, ${fmtFor(k.skill, b.app)}`,
    `MCP (schema dei tool): ${k.mcp.count}, ${fmtFor(k.mcp, b.app)}${b.mcpUnprofiled ? ` — ${b.mcpUnprofiled} da misurare, esclusi` : ''}`,
    b.overridesApplied ? `eccezioni del repo (plugin, skill, MCP accesi o spenti qui): ${b.overridesApplied} elementi` : ''
  ]
    .filter(Boolean)
    .join('\n')
}

const APP_STATE: Record<RepoScopeApp['state'], { label: string; cls: string }> = {
  ok: { label: 'allineato', cls: 'ok' },
  align: { label: 'da allineare', cls: 'warn' },
  unsupported: { label: 'non disponibile', cls: 'warn' },
  conflict: { label: 'da verificare', cls: 'divergent' }
}

/** Interruttori del progetto: per ogni skill e MCP dell'archivio, default o eccezione di questo repo. */
function RepoSwitches({ repo }: { repo: string }) {
  const [st, setSt] = useState<RepoScopeStatus>()
  const [draft, setDraft] = useState<Record<string, ScopeValue>>({})
  const [force, setForce] = useState<Set<string>>(new Set())
  const [plan, setPlan] = useState<SyncPlan>()
  const [result, setResult] = useState<SyncApplyResult>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const load = useCallback(() => window.api.getRepoScope(repo).then(setSt, (e: Error) => setError(e.message)), [repo])
  useEffect(() => {
    void load()
    return window.api.onSyncStatus(() => void load())
  }, [load])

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

  if (error && !st) return <div className="note err">{error}</div>
  if (!st) return <div className="muted small">Lettura degli interruttori…</div>

  // Un plugin può essere da allineare senza che cambi la scelta (es. spento per Claude, acceso per Codex): lo si chiede con "allinea".
  const changes = st.items
    .filter((i) => (draft[i.key] !== undefined && draft[i.key] !== (i.override ?? 'inherit')) || force.has(i.key))
    .map((i) => ({ key: i.key, repo: st.repo, value: draft[i.key] ?? i.override ?? 'inherit' }))
  const archived = st.items.filter((i) => i.kind !== 'plugin' && !i.outside)
  const outside = st.items.filter((i) => i.outside)
  // Plugin con un'eccezione qui in cima, poi gli altri.
  const plugins = st.items.filter((i) => i.kind === 'plugin').sort((a, b) => Number(!!b.override) - Number(!!a.override) || a.name.localeCompare(b.name))

  const rows = (list: RepoScopeItem[]) => (
    <table className="table inner">
      <tbody>
        {list.map((i) => {
          const value = draft[i.key] ?? i.override ?? 'inherit'
          return (
            <tr key={i.key}>
              <td>
                <span className={`tag ${i.kind}`}>{KIND_LABEL[i.kind]}</span> {i.name}
              </td>
              <td className="small">
                <select value={value} disabled={busy} onChange={(e) => setDraft((d) => ({ ...d, [i.key]: e.target.value as ScopeValue }))}>
                  <option value="inherit">come il default ({i.defaultLabel ?? (i.default === 'on' ? 'acceso' : 'spento')})</option>
                  <option value="on">acceso qui</option>
                  <option value="off">spento qui</option>
                </select>
              </td>
              <td className="small">
                {i.active ? <span className="status ok">attivo</span> : <span className="muted">spento</span>}
                {i.kind === 'plugin' && i.apps.some((a) => a.state === 'align') && (
                  <label className="row small" title="Porta tutte le app e i worktree alla scelta di questa riga">
                    <input type="checkbox" disabled={busy} checked={force.has(i.key)} onChange={(e) => setForce((s) => toggle(s, i.key, e.target.checked))} />
                    allinea
                  </label>
                )}
              </td>
              <td className="small">
                {i.apps.map((a) => (
                  <span key={a.app} className={`status ${APP_STATE[a.state].cls}`} title={a.detail}>
                    {a.app === 'claude' ? 'Claude' : 'Codex'}: {i.kind === 'plugin' && a.state === 'ok' && a.detail ? a.detail : APP_STATE[a.state].label}
                  </span>
                ))}
                {i.apps
                  .filter((a) => a.detail && a.state !== 'ok')
                  .map((a) => (
                    <div key={a.app} className="muted">
                      {a.detail}
                    </div>
                  ))}
              </td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )

  return (
    <div className="stack">
      <div className="row between">
        <h3 className="h3">Interruttori</h3>
        <span className="muted small">
          {st.worktrees.length > 0 && `vale anche per ${st.worktrees.length} worktree · `}
          {st.codexTrusted === false ? <span className="warn-text">Codex: repo non fidato</span> : st.codexTrusted ? 'Codex: repo fidato' : ''}
        </span>
      </div>
      {archived.length ? (
        rows(archived)
      ) : (
        <p className="muted small">Nessuna skill o server MCP nell'archivio: adottali da Sincronizzazione per accenderli o spegnerli repo per repo.</p>
      )}
      {plugins.length > 0 && (
        <>
          <div className="muted small">
            Plugin: il default è quello di ogni app; l'eccezione si scrive nei file del repo (<code>.claude/settings.local.json</code> o, se è già dichiarata
            lì, <code>.claude/settings.json</code>; <code>.codex/config.toml</code>).
          </div>
          {rows(plugins)}
        </>
      )}
      {outside.length > 0 && (
        <>
          <div className="muted small">
            Skill fuori dall'archivio accese o spente in questo repo (<code>skillOverrides</code> nei settings del repo; per Codex non c'è un interruttore per repo).
          </div>
          {rows(outside)}
        </>
      )}
      {st.notes.map((n) => (
        <div key={n} className="small muted">
          {n}
        </div>
      ))}
      {error && <div className="note err">{error}</div>}
      {result && <ResultNote r={result} onClose={() => setResult(undefined)} />}
      <div className="row end">
        {changes.length > 0 && (
          <button
            className="btn ghost small"
            disabled={busy}
            onClick={() => {
              setDraft({})
              setForce(new Set())
            }}
          >
            Annulla modifiche
          </button>
        )}
        <button
          className="btn primary small"
          disabled={busy || !changes.length}
          onClick={() =>
            void run(async () => {
              setResult(undefined)
              setPlan(await window.api.planScope(changes))
            })
          }
        >
          Anteprima{changes.length ? ` (${changes.length})` : ''}…
        </button>
      </div>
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
              setDraft({})
              setForce(new Set())
              await load()
              // Le eccezioni nei file del repo entrano nel conto dei token con la scansione.
              void window.api.scanNow()
            })
          }
        />
      )}
    </div>
  )
}
