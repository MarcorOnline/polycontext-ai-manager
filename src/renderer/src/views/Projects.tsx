import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import {
  isMcpToolApp,
  TARGET_APP_NAMES,
  APP_LABELS,
  presentApps,
  CODEX_BUNDLED_KEY,
  CODEX_BUNDLED_OFF,
  CODEX_SKILL_OFF,
  USER_SKILL_OFF,
  USAGE_DAYS,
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
import { historySince } from '@shared/budget'
import { locale, tr } from '@shared/i18n'
import type { Ctx } from '../App'
import { AskButton } from '../copilot/AskButton'
import { askEvaluate, askWiderWindow } from '../copilot/prompts'
import { appBudget, type AppBudget, fmtFor, fmtTokens, instanceWeight, KIND_LABEL, locMap, measuredStart, type MeasuredStart, activeText, reasonText, relTime, sessionCounts, shadowText, skillUseCounts, tokensFor, toolSearchMode, usageName, type ProfileMap } from '../lib/model'
import { deleteOffer } from '@shared/deletion'
import { useDelete } from './Delete'
import { shortPath } from './InventoryView'
import { useInventoryPlan } from './useInventoryPlan'
import { PlanModal, ResultNote } from './SyncView'

export function Projects({ ctx, inv }: { ctx: Ctx; inv: Inventory }) {
  const apps = presentApps(inv)
  const project = inv.projects.find((p) => ctx.filter?.startsWith(p.path + '|'))
  const [guided, setGuided] = useState(!!ctx.filter)
  const [q, setQ] = useState(project?.path ?? '')
  const [onlyAgent, setOnlyAgent] = useState(!project)
  const [open, setOpen] = useState(project?.path)
  const [loadError, setLoadError] = useState(false)
  const [sugg, setSugg] = useState<SuggestionsResult>()
  const locs = useMemo(() => locMap(inv), [inv])

  // Suggerimenti: ricalcolati dopo ogni scansione, ogni lettura delle cronologie e ogni cambio dell'archivio (rules.yaml compreso).
  const loadSugg = useCallback(() => window.api.getSuggestions().then((result) => {
    setSugg(result)
    setLoadError(false)
  }, () => setLoadError(true)), [])
  const guidePlan = usePlan(loadSugg)
  const deletion = useInventoryPlan()
  const del = useDelete(deletion.preview, deletion.busy)
  const { setFocus } = ctx
  useEffect(() => setFocus(open ? tr(`progetto aperto: ${open}`, `open project: ${open}`) : undefined), [open, setFocus])
  useEffect(() => {
    void loadSugg()
  }, [loadSugg, inv, ctx.usage, ctx.settings.keep])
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

  if (guided) {
    const list = project ? sugg?.byRepo[project.path] : sugg?.user
    const tip = list?.find((s) => s.id === ctx.filter && !s.ignored)
    const saved = tip && saving(inv, ctx.profiles, project?.path, tip.simulate)
    return (
      <section className="guided-project">
        <h2>{tr('Consiglio di Poly', 'Poly’s suggestion')} · {project?.name ?? tr('Impostazioni utente', 'User defaults')}</h2>
        {loadError ? <button className="btn" onClick={() => void loadSugg()}>{tr('Suggerimenti non disponibili. Riprova', 'Suggestions unavailable. Retry')}</button>
          : !sugg ? <p>{tr('Controllo il suggerimento…', 'Checking the suggestion…')}</p>
          : tip ? (
            <div className="guide-advice">
              <h3>{tip.name}</h3>
              <p>{tip.key === CODEX_BUNDLED_KEY
                ? tr('Puoi disattivare insieme le skill incluse con Codex. I file restano sul computer.', 'You can turn off the bundled Codex skills together. Their files stay on your computer.')
                : tip.action === 'on'
                ? tr('Valuta se attivare questo elemento nel progetto.', 'Consider enabling this item for this project.')
                : tip.repo ? tr('Valuta se disattivare questo elemento solo nel progetto.', 'Consider disabling this item for this project only.')
                : tr('Valuta se disattivare questo elemento per impostazione predefinita.', 'Consider disabling this item by default.')}</p>
              <h4>{tr('Perché', 'Why')}</h4>
              <p>{tip.reason}</p>
              <h4>{tr('Cosa cambia', 'What changes')}</h4>
              {tip.effects.map((effect) => {
                const tokens = isMcpToolApp(effect.app) ? 0 : (saved?.[effect.app] ?? 0)
                return (
                  <p key={effect.app}>
                    <b>{TARGET_APP_NAMES[effect.app]}</b> · {effect.ok
                      ? tip.key === CODEX_BUNDLED_KEY ? tr('Le skill vengono disattivate', 'Bundled skills disabled')
                        : tip.action === 'on' ? tr('Elemento attivato', 'Item enabled') : tr('Elemento disattivato', 'Item disabled')
                      : effect.detail}
                    {effect.ok && tokens > 0 && tr(` · Circa ${fmtTokens(tokens)} token in meno per sessione`, ` · About ${fmtTokens(tokens)} fewer tokens per session`)}
                  </p>
                )
              })}
              <button className="btn primary" disabled={guidePlan.busy} onClick={() => guidePlan.preview(tip.changes)}>
                {tr('Anteprima della modifica', 'Preview change')}
              </button>
              {fromUsage(tip, sugg) && <AskButton onAsk={() => ctx.ask(askEvaluate([tip], project))} label={tr('Fai valutare a Poly', 'Have Poly evaluate it')} />}
            </div>
          )
          : <p>{tr('Questo consiglio non è più attivo.', 'This suggestion is no longer active.')}</p>}
        {guidePlan.ui}
        <button className="btn small" onClick={() => setGuided(false)}>{tr('Mostra tutti i suggerimenti', 'Show all suggestions')}</button>
      </section>
    )
  }

  return (
    <div className="stack">
      <UserDefaults ctx={ctx} inv={inv} sugg={sugg} reload={loadSugg} />
      <div className="filters">
        <input placeholder={tr('Filtra per percorso…', 'Filter by path…')} value={q} onChange={(e) => setQ(e.target.value)} />
        <label className="row">
          <input type="checkbox" checked={onlyAgent} onChange={(e) => setOnlyAgent(e.target.checked)} />
          {tr('Solo progetti con configurazione agenti', 'Only projects with agent configuration')}
        </label>
        <span className="muted small">
          {tr(
            `${rows.length} di ${inv.projects.length} progetti in ${ctx.settings.projectRoots.length} root`,
            `${rows.length} of ${inv.projects.length} projects in ${ctx.settings.projectRoots.length} project folders`
          )}
        </span>
      </div>
      <table className="table">
        <thead>
          <tr>
            <th>{tr('Progetto', 'Project')}</th>
            <th>{tr('Marker', 'Markers')}</th>
            <th className="num">{tr('Elementi', 'Items')}</th>
            {apps.map((a) => (
              <th key={a} className="num" title={tr('Contesto stimato a inizio sessione in questo repo (utente + progetto)', 'Estimated context at session start in this repo (user + project)')}>
                {APP_LABELS[a].replace(' Desktop', '').replace('GitHub ', '')}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ p, items }) => {
            const isOpen = open === p.path
            const budgets = apps.map((a) => appBudget(inv, ctx.profiles, a, p.path))
            const todo = (sugg?.byRepo[p.path] ?? []).filter((s) => !s.ignored)
            const save = todo.length ? saving(inv, ctx.profiles, p.path, todo.flatMap((s) => s.simulate)) : undefined
            return (
              <Fragment key={p.path}>
                <tr className={isOpen ? 'trow open' : 'trow'} onClick={() => setOpen(isOpen ? undefined : p.path)}>
                  <td className="name">
                    <span className="caret">{isOpen ? '▾' : '▸'}</span> <b>{p.name}</b>
                    {save && (
                      <span className="tag sugg" title={tr('Suggerimenti delle regole: apri il progetto per vederli e applicarli', 'Rule suggestions: open the project to see and apply them')}>
                        {todo.length} {todo.length === 1 ? tr('suggerimento', 'suggestion') : tr('suggerimenti', 'suggestions')}
                        {save.claude > 0 && ` · Claude −${fmtTokens(save.claude)}`}
                        {save.codex > 0 && ` · Codex −${fmtTokens(save.codex)}`}
                      </span>
                    )}
                    {todo.some((s) => s.duplicate) && (
                      <span className="tag dup" title={tr('Skill del repo con lo stesso nome di skill di un plugin acceso qui: apri il progetto per vederle', 'Repo skills with the same name as skills of a plugin that is on here: open the project to see them')}>
                        {tr('skill doppie', 'duplicate skills')}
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
                  {budgets.map((b) => {
                    const real = measuredStart(ctx.usage, b.app, p.path)
                    return (
                      <td key={b.app} className="num" title={budgetTitle(b, real)}>
                        {fmtFor(b.total, b.app)}
                        {real && <div className="muted small">{tr('misurato', 'measured')} {fmtTokens(real.tokens)}</div>}
                      </td>
                    )
                  })}
                </tr>
                {isOpen && (
                  <tr className="detail">
                    <td colSpan={3 + apps.length}>
                      <button className="btn" onClick={() => ctx.goto('probe', p.path)}>{tr('Verifica le skill', 'Check skills')}</button>
                      <SuggestionsPanel ctx={ctx} inv={inv} repo={p.path} all={sugg?.byRepo[p.path] ?? []} sugg={sugg} reload={loadSugg} />
                      <RepoSwitches repo={p.path} />
                      <SkillUsePanel ctx={ctx} inv={inv} p={p} />
                      <h3 className="h3 spaced">{tr('Elementi trovati nel progetto', 'Items found in the project')}</h3>
                      {deletion.ui}
                      {items.length === 0 ? (
                        <div className="muted">{tr('Nessuna skill, MCP o istruzione di progetto.', 'No project skills, MCP servers or instructions.')}</div>
                      ) : (
                        <table className="table inner">
                          <tbody>
                            {items.map((i) => {
                              const l = locs.get(i.locationId)!
                              const w = instanceWeight(i, ctx.profiles, l.consumers[0], toolSearchMode(inv, l.consumers[0], p.path, l.account) === 'off')
                              const d = { name: i.name, req: { instances: [i.id] }, offer: deleteOffer(inv, [i.id]) }
                              return (
                                <tr key={i.id} onContextMenu={del.onContextMenu(d)}>
                                  <td>
                                    <span className={`tag ${i.kind}`}>{KIND_LABEL[i.kind]}</span> {i.name}
                                  </td>
                                  <td className="small">{l.label}</td>
                                  <td className="small">{l.consumers.map((c) => APP_LABELS[c]).join(', ')}</td>
                                  <td>{i.enabled ? '' : <span className="muted small">{i.override ? activeText(i) : `off — ${reasonText(i.disabledReason)}`}</span>}</td>
                                  <td className="num">{w ? fmtTokens(w.openai) : i.kind === 'mcp' && !i.override ? <span className="muted">{tr('da misurare', 'not measured')}</span> : '—'}</td>
                                  <td className="num">{del.trash(d)}</td>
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
      ? tr('accendi qui', 'turn on here')
      : s.kind === 'plugin'
        ? tr('spegni il plugin qui', 'turn off the plugin here')
        : tr('spegni qui', 'turn off here')
    : s.kind === 'plugin'
      ? tr("spegni il plugin per l'utente", 'turn off the plugin for the user')
      : s.changes.some((c) => !c.app)
        ? tr("spegni di default nell'archivio", 'turn off by default in the library')
        : tr("spegni per l'utente", 'turn off for the user')

/** Viene da una regola sull'uso: è un indizio da valutare, non una scelta dell'utente. */
const fromUsage = (s: RepoSuggestion, sugg?: SuggestionsResult) => !s.duplicate && !!sugg?.rules.rules.some((r) => r.name === s.rule && r.unused !== undefined)

/** Sessioni nella finestra dell'uso, in tutte le cartelle. */
function allSessions(ctx: Ctx): { claude: number; codex: number } {
  const out = { claude: 0, codex: 0 }
  for (const s of ctx.usage?.sessions ?? []) out[s.family]++
  return out
}

/**
 * Suggerimenti delle regole per un repo, o per l'utente (repo assente: elementi mai usati in nessun repo).
 * Si scelgono e si applicano con un solo piano (anteprima e backup come sempre). Le regole non scrivono nulla da sole.
 * Quelli dovuti solo all'uso partono deselezionati: prima si valutano, anche con Poly.
 */
function SuggestionsPanel({ ctx, inv, repo, all, sugg, reload }: { ctx: Ctx; inv: Inventory; repo?: string; all: RepoSuggestion[]; sugg?: SuggestionsResult; reload: () => Promise<void> }) {
  const [showIgnored, setShowIgnored] = useState(false)
  /** Scelte dell'utente; per gli altri vale il default. */
  const [picked, setPicked] = useState<Map<string, boolean>>(new Map())
  const [plan, setPlan] = useState<SyncPlan>()
  const [result, setResult] = useState<SyncApplyResult>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const per = useMemo(() => new Map(all.map((s) => [s.id, saving(inv, ctx.profiles, repo, s.simulate)])), [all, inv, ctx.profiles, repo])
  const weight = (s: RepoSuggestion) => (per.get(s.id)?.claude ?? 0) + (per.get(s.id)?.codex ?? 0)
  const visible = all
    .filter((s) => showIgnored || !s.ignored)
    .sort((a, b) => Number(!!a.ignored) - Number(!!b.ignored) || Number(!!b.duplicate) - Number(!!a.duplicate) || weight(b) - weight(a) || a.name.localeCompare(b.name))
  const choosable = visible.filter((s) => !s.ignored)
  const isPicked = (s: RepoSuggestion) => !s.ignored && (picked.get(s.id) ?? !fromUsage(s, sugg))
  const selected = choosable.filter(isPicked)
  const toEvaluate = selected.length ? selected : choosable.filter((s) => fromUsage(s, sugg))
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

  if (!sugg) return <div className="muted small">{tr('Calcolo dei suggerimenti…', 'Computing suggestions…')}</div>
  const rules = sugg.rules
  const ses = repo ? sessionCounts(ctx.usage, repo) : allSessions(ctx)
  const since = Object.entries(historySince(ctx.usage, repo))
    .map(([f, t]) => `${f === 'claude' ? 'Claude' : 'Codex'} ${new Date(t).toLocaleDateString(locale(), { day: 'numeric', month: 'short' })}`)
    .join(', ')
  const narrow = rules.builtin ? [] : rules.rules.filter((r) => r.unused !== undefined && r.unused < USAGE_DAYS)
  const protect = (key: string) => ctx.saveSettings({ keep: [...ctx.settings.keep.filter((r) => r !== key && r !== '!' + key), key] })
  const rulesLine = rules.error ? (
    <div className="note warn small">
      {rules.error}
      {tr(": vale la regola predefinita sull'uso delle skill.", ': the default skill usage rule applies.')}
    </div>
  ) : (
    <span className="muted small" title={rules.file}>
      {rules.builtin
        ? tr(
            `Regola predefinita: skill mai usate negli ultimi ${USAGE_DAYS} giorni, con almeno 5 sessioni${repo ? ' nel repo' : ''} (rules.yaml non c'è)`,
            `Default rule: skills never used in the last ${USAGE_DAYS} days, with at least 5 sessions${repo ? ' in the repo' : ''} (no rules.yaml)`
          )
        : `rules.yaml: ${rules.rules.filter((r) => repo || (r.unused !== undefined && !r.when && !r.unless)).map((r) => r.name).join(', ') || tr('nessuna regola sull’uso senza condizioni sul repo', 'no usage rule without repo conditions')}`}
    </span>
  )
  const fmtSave = (x?: { claude: number; codex: number }) =>
    x && (x.claude > 0 || x.codex > 0) ? [x.claude > 0 && `Claude −${fmtTokens(x.claude)}`, x.codex > 0 && `Codex −${fmtTokens(x.codex)}`].filter(Boolean).join(' · ') : '—'

  return (
    <div className="stack-sm spaced">
      <div className="row between">
        <h3 className="h3">{repo ? tr('Suggerimenti', 'Suggestions') : tr('Mai usati in nessun repo', 'Never used in any repo')}</h3>
        {rulesLine}
      </div>
      {narrow.length > 0 && (
        <div className="row small muted">
          {tr(
            `rules.yaml guarda solo gli ultimi ${narrow[0].unused} giorni. PolyContext ora ne legge ${USAGE_DAYS}.`,
            `rules.yaml only looks at the last ${narrow[0].unused} days. PolyContext now reads ${USAGE_DAYS}.`
          )}
          <AskButton onAsk={() => ctx.ask(askWiderWindow(narrow, USAGE_DAYS))} label={tr(`Porta a ${USAGE_DAYS} giorni`, `Set to ${USAGE_DAYS} days`)} />
        </div>
      )}
      {toEvaluate.length > 0 && (
        <div className="row between">
          <span className="small muted">
            {tr(
              'Poco uso non vuol dire inutile. Fai valutare a Poly scopo, qualità e sovrapposizioni prima di spegnere.',
              'Rarely used does not mean useless. Have Poly check purpose, quality and overlaps before turning anything off.'
            )}
            {since && ' ' + tr(`Cronologie disponibili dal: ${since}.`, `Chat history available since: ${since}.`)}
          </span>
          <AskButton
            onAsk={() => ctx.ask(askEvaluate(toEvaluate, repo ? inv.projects.find((p) => p.path === repo) : undefined))}
            label={tr(`Fai valutare a Poly (${toEvaluate.length})`, `Have Poly evaluate (${toEvaluate.length})`)}
          />
        </div>
      )}
      {!all.length ? (
        <div className="muted small">
          {repo
            ? tr(
                `Nessun suggerimento per questo repo. Sessioni qui negli ultimi ${USAGE_DAYS} giorni: Claude ${ses.claude}, Codex ${ses.codex}.`,
                `No suggestions for this repo. Sessions here in the last ${USAGE_DAYS} days: Claude ${ses.claude}, Codex ${ses.codex}.`
              )
            : tr(
                `Nessun elemento caricato per l’utente è rimasto inutilizzato. Sessioni negli ultimi ${USAGE_DAYS} giorni: Claude ${ses.claude}, Codex ${ses.codex}.`,
                `Every item loaded for the user has been used. Sessions in the last ${USAGE_DAYS} days: Claude ${ses.claude}, Codex ${ses.codex}.`
              )}
        </div>
      ) : (
        <table className="table inner">
          <thead>
            <tr>
              <th>
                <input
                  type="checkbox"
                  aria-label={tr('Seleziona tutti i suggerimenti', 'Select all suggestions')}
                  title={selected.length === choosable.length ? tr('Deseleziona tutti', 'Deselect all') : tr('Seleziona tutti', 'Select all')}
                  disabled={busy || !choosable.length}
                  checked={choosable.length > 0 && selected.length === choosable.length}
                  ref={(el) => {
                    if (el) el.indeterminate = selected.length > 0 && selected.length < choosable.length
                  }}
                  onChange={(e) => setPicked(new Map(choosable.map((s) => [s.id, e.target.checked])))}
                />
              </th>
              <th>{tr('Elemento', 'Item')}</th>
              <th>{tr('Azione', 'Action')}</th>
              <th>{tr('Perché', 'Why')}</th>
              <th>{tr('Per app', 'By app')}</th>
              <th
                className="num"
                title={
                  repo
                    ? tr('Token risparmiati a ogni sessione in questo repo (Claude e Codex Desktop)', 'Tokens saved per session in this repo (Claude and Codex Desktop)')
                    : tr('Token risparmiati a ogni sessione, in ogni repo (Claude e Codex Desktop)', 'Tokens saved per session, in every repo (Claude and Codex Desktop)')
                }
              >
                {tr('Risparmio', 'Savings')}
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
                    aria-label={s.name}
                    checked={isPicked(s)}
                    onChange={(e) => setPicked((m) => new Map(m).set(s.id, e.target.checked))}
                  />
                </td>
                <td>
                  <span className={`tag ${s.kind}`}>{KIND_LABEL[s.kind]}</span> {s.name}
                  {s.duplicate && (
                    <div
                      className="small warn-text"
                      title={tr(
                        'Se entrambi i nomi compaiono nella sessione, Claude può scegliere la skill del plugin. Verifica le skill prima di spegnerlo.',
                        'If both names appear in the session, Claude might choose the plugin skill. Check the skills before disabling it.'
                      )}
                    >
                      {tr('skill omonime nel repo e nel plugin', 'same skill name in repo and plugin')}
                    </div>
                  )}
                  {s.repo && s.unusedEverywhere && (
                    <div
                      className="small warn-text"
                      title={tr(
                        "Nessuna sessione l'ha usata, in nessuna cartella: conviene spegnerla per l'utente (Default per l'utente, in cima a Progetti) invece che repo per repo",
                        'No session used it, in any folder: better to turn it off for the user (User defaults, at the top of Projects) than repo by repo'
                      )}
                    >
                      {tr('mai usata in nessun repo', 'never used in any repo')}
                    </div>
                  )}
                </td>
                <td className="small">{ACTION_LABEL(s)}</td>
                <td className="small">
                  {s.reason}
                  <div className="muted">
                    {tr('regola', 'rule')}: {rules.builtin ? tr('Skill mai usate', 'Skills never used') : s.rule}
                  </div>
                </td>
                <td className="small">
                  {s.effects.map((e) => (
                    <span key={e.app} className={`status ${e.ok ? 'ok' : 'warn'}`} title={e.detail}>
                      {TARGET_APP_NAMES[e.app]}:{' '}
                      {e.ok ? (s.action === 'on' ? tr('si accende', 'turns on') : tr('si spegne', 'turns off')) : tr('resta com’è', 'unchanged')}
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
                    {s.ignored ? tr('ripristina', 'restore') : tr('ignora', 'ignore')}
                  </button>
                  {s.action === 'off' && !s.ignored && (
                    <button
                      className="btn link small"
                      disabled={busy}
                      title={tr('Non proporre più di spegnerlo, in nessun progetto. Si cambia in Impostazioni › Elementi protetti.', 'Never suggest turning it off again, in any project. Change it in Settings › Protected items.')}
                      onClick={() => void run(async () => { await protect(s.key) })}
                    >
                      {tr('proteggi', 'protect')}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {stuck.length > 0 && (
        <div className="small muted">
          {tr(
            `Codex: ${stuck.length} skill mai usate qui restano accese, perché sono fuori dall'archivio e Codex non ha un interruttore per repo per le skill: `,
            `Codex: ${stuck.length} skills never used here stay on, because they are outside the library and Codex has no per-repo switch for skills: `
          )}
          {stuck.slice(0, 12).join(', ')}
          {stuck.length > 12 && tr(` e altre ${stuck.length - 12}`, ` and ${stuck.length - 12} more`)}
          {tr(". Quelle che non usi da nessuna parte si spengono per l'utente, in cima a Progetti.", '. Those you use nowhere can be turned off for the user, at the top of Projects.')}
        </div>
      )}
      {error && <div className="note err">{error}</div>}
      {result && <ResultNote r={result} onClose={() => setResult(undefined)} />}
      {(all.length > 0 || ignoredCount > 0) && (
        <div className="row between">
          <span className="small">
            {selected.length > 0 && (
              <>
                {repo
                  ? tr('A ogni sessione qui', 'Per session here')
                  : tr(
                      'A ogni sessione fuori dai repo (in ogni repo si somma a ciò che il repo aggiunge)',
                      'Per session outside repos (in each repo it adds to what the repo loads)'
                    )}
                : Claude {fmtFor(before.claude, 'claude')} → {fmtFor(after.claude, 'claude')} · Codex{' '}
                {fmtFor(before.codex, 'codex')} → {fmtFor(after.codex, 'codex')}
              </>
            )}
          </span>
          <div className="row">
            {ignoredCount > 0 && (
              <button className="btn ghost small" onClick={() => setShowIgnored(!showIgnored)}>
                {showIgnored ? tr('Nascondi ignorati', 'Hide ignored') : tr(`Mostra ignorati (${ignoredCount})`, `Show ignored (${ignoredCount})`)}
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
              {tr('Anteprima', 'Preview')}
              {selected.length ? ` (${selected.length})` : ''}…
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
              setPicked(new Map())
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
  const [open, setOpen] = useState(ctx.filter?.startsWith('user|') ?? false)
  const { busy, preview, ui } = usePlan(reload)
  const todo = (sugg?.user ?? []).filter((s) => !s.ignored)
  const save = todo.length ? saving(inv, ctx.profiles, undefined, todo.flatMap((s) => s.simulate)) : undefined
  return (
    <div className="card userdefaults">
      <div className="row between">
        <div className="card-head">
          {tr("Default per l'utente", 'User defaults')}
          {save && (
            <span className="tag sugg" title={tr('Elementi che non risultano usati in nessun repo', 'Items with no recorded use in any repo')}>
              {todo.length} {todo.length === 1 ? tr('mai usato', 'never used') : tr('mai usati', 'never used')}
              {save.claude > 0 && ` · Claude −${fmtTokens(save.claude)}`}
              {save.codex > 0 && ` · Codex −${fmtTokens(save.codex)}`}
            </span>
          )}
        </div>
        <button className="btn ghost small" onClick={() => setOpen(!open)}>
          {open ? tr('Chiudi', 'Close') : tr('Apri', 'Open')}
        </button>
      </div>
      <div className="muted small">
        {tr("Plugin e skill fuori dall'archivio, accesi o spenti in ogni sessione e in ogni repo: ", 'Plugins and skills outside the library, on or off in every session and every repo: ')}
        <code>~/.claude/settings.json</code> {tr('per Claude', 'for Claude')}, <code>~/.codex/config.toml</code> {tr('per Codex', 'for Codex')}.{' '}
        {tr('Le eccezioni di un repo restano nei suoi interruttori.', "A repo's exceptions stay in its switches.")}
      </div>
      {open && (
        <>
          <SuggestionsPanel ctx={ctx} inv={inv} all={sugg?.user ?? []} sugg={sugg} reload={reload} />
          <PluginDefaults ctx={ctx} inv={inv} busy={busy} preview={preview} />
          <UserOffSkills inv={inv} busy={busy} preview={preview} />
          <div className="muted small">
            {tr(
              'Orca · Claude e Orca · Codex hanno copie proprie di questi file, che PolyContext non scrive: Orca le aggiorna da sé (le voci nuove arrivano in pochi minuti); quello che resta diverso compare nelle segnalazioni di Poly.',
              'Orca · Claude and Orca · Codex have their own copies of these files, which PolyContext does not write: Orca updates them itself (new entries arrive within a few minutes); anything still different shows up in Poly’s notifications.'
            )}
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
  required?: boolean
  shadowedBy?: string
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
      if (app === 'claude' && i.requiredPlugin) r.required = true
      if (app === 'claude' && i.enabled) r.shadowedBy = i.shadowedBy
      if (app === 'claude' || app === 'codex') r.on[app] = i.enabled
      else r.orca[app === 'orca-claude' ? 'claude' : 'codex'].push(i.enabled)
      continue
    }
    if (!i.source?.startsWith('plugin:') || (app !== 'claude' && app !== 'codex')) continue
    const r = get(i.source.slice(7))
    if (i.kind === 'skill') r.skills.add(i.name)
    if (i.kind === 'mcp') r.mcp.add(i.name)
    r.w[app] += tokensFor(instanceWeight(i, profiles, app, toolSearchMode(inv, app) === 'off'), app)?.n ?? 0
  }
  const on = (r: PluginRow) => Number(!!((r.on.claude && !r.shadowedBy) || r.on.codex))
  return [...rows.values()].filter((r) => r.on.claude !== undefined || r.on.codex !== undefined).sort((a, b) => on(b) - on(a) || b.w.claude + b.w.codex - (a.w.claude + a.w.codex) || a.id.localeCompare(b.id))
}

function PluginDefaults({ ctx, inv, busy, preview }: { ctx: Ctx; inv: Inventory; busy: boolean; preview: (c: ScopeChange[]) => void }) {
  const rows = useMemo(() => pluginRows(inv, ctx.profiles), [inv, ctx.profiles])
  const uses = useMemo(() => skillUseCounts(ctx.usage), [ctx.usage])
  const deletion = useInventoryPlan()
  const del = useDelete(deletion.preview, busy || deletion.busy)
  if (!rows.length) return null
  const cell = (r: PluginRow, app: 'claude' | 'codex') => {
    const v = r.on[app]
    if (v === undefined) return <span className="muted">{tr('non installato', 'not installed')}</span>
    if (app === 'claude' && r.shadowedBy) return <span className="muted">{shadowText(r.shadowedBy)}</span>
    if (app === 'claude' && r.id.endsWith('@synced')) return <span className="muted">{tr('Gestito da claude.ai', 'Managed by claude.ai')}</span>
    if (app === 'claude' && r.required) return <span className="muted">{tr('obbligatorio per l’organizzazione', 'required by your organization')}</span>
    const orca = r.orca[app].filter((x) => x !== v)
    return (
      <>
        <select value={v ? 'on' : 'off'} disabled={busy} onChange={(e) => preview([{ key: `plugin:${r.id}`, value: e.target.value as 'on' | 'off', app }])}>
          <option value="on">{tr('acceso', 'on')}</option>
          <option value="off">{tr('spento', 'off')}</option>
        </select>
        {orca.length > 0 && <div className="small warn-text">Orca: {v ? tr('spento', 'off') : tr('acceso', 'on')}</div>}
      </>
    )
  }
  return (
    <div className="stack-sm">
      <h3 className="h3">Plugin</h3>
      {deletion.ui}
      <table className="table inner">
        <thead>
          <tr>
            <th>Plugin</th>
            <th>Claude</th>
            <th>Codex</th>
            <th
              title={
                ctx.usage
                  ? tr(
                      `Sessioni che hanno usato le sue skill negli ultimi ${ctx.usage.days} giorni, in qualunque cartella`,
                      `Sessions that used its skills in the last ${ctx.usage.days} days, in any folder`
                    )
                  : undefined
              }
            >
              {tr('Contenuto · usi', 'Contents · uses')}
            </th>
            <th
              className="num"
              title={tr(
                'Token a ogni sessione quando è acceso (nome e descrizione delle skill, schema dei tool MCP misurati)',
                'Tokens per session when on (skill names and descriptions, measured MCP tool schemas)'
              )}
            >
              {tr('Peso', 'Weight')}
            </th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const n = [...r.skills].reduce((t, s) => t + (uses.get(usageName(s))?.n ?? 0), 0)
            const d = { name: r.id, req: { key: `plugin:${r.id}` }, offer: deleteOffer(inv, inv.instances.filter((i) => i.kind === 'plugin' && i.name === r.id).map((i) => i.id)) }
            return (
              <tr key={r.id} onContextMenu={del.onContextMenu(d)}>
                <td>
                  <span className="tag plugin">plugin</span> {r.id}
                </td>
                <td className="small">{cell(r, 'claude')}</td>
                <td className="small">{cell(r, 'codex')}</td>
                <td className="small">
                  {[r.skills.size && tr(`${r.skills.size} skill`, `${r.skills.size} ${r.skills.size === 1 ? 'skill' : 'skills'}`), r.mcp.size && `${r.mcp.size} MCP`].filter(Boolean).join(' · ') || '—'}
                  {r.skills.size > 0 && ctx.usage && (
                    <span className={n ? '' : 'warn-text'}> · {n ? tr(`${n} usi`, `${n} ${n === 1 ? 'use' : 'uses'}`) : tr('mai usate', 'never used')}</span>
                  )}
                </td>
                <td className="num small">
                  {[r.on.claude !== undefined && `Claude ${fmtTokens(r.w.claude)}`, r.on.codex !== undefined && `Codex ${fmtTokens(r.w.codex)}`].filter(Boolean).join(' · ')}
                </td>
                <td className="num">{del.trash(d)}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
      <div className="muted small">
        {tr(
          "Cambiare un valore apre l'anteprima. Spento per l'utente, un plugin resta acceso nei repo che lo accendono (interruttori del progetto).",
          'Changing a value opens the preview. A plugin turned off for the user stays on in repos that turn it on (per-project switches).'
        )}
      </div>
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
      <h3 className="h3">{tr("Skill spente per l'utente", 'Skills off for the user')}</h3>
      <table className="table inner">
        <tbody>
          {bundled.length > 0 && (
            <tr>
              <td>
                <span className="tag skill">skill</span> {tr(`skill incluse con Codex (${bundled.length})`, `skills bundled with Codex (${bundled.length})`)}
                <div className="small muted">{bundled.join(', ')}</div>
              </td>
              <td className="small">{tr('spente per Codex ([skills.bundled])', 'off for Codex ([skills.bundled])')}</td>
              <td className="num">
                <button className="btn ghost small" disabled={busy} onClick={() => preview([{ key: CODEX_BUNDLED_KEY, value: 'on' }])}>
                  {tr('Riaccendi…', 'Turn on again…')}
                </button>
              </td>
            </tr>
          )}
          {rows.map(([name, apps]) => (
            <tr key={name}>
              <td>
                <span className="tag skill">skill</span> {name}
              </td>
              <td className="small">
                {tr(`spenta per ${[...apps].join(' e ')}`, `off for ${[...apps].join(' and ')}`)}
              </td>
              <td className="num">
                <button className="btn ghost small" disabled={busy} onClick={() => preview([{ key: `skill:${name}`, value: 'on' }])}>
                  {tr('Riaccendi…', 'Turn on again…')}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="muted small">
        {tr(
          'Per Claude un repo può riaccenderla da sé, dagli interruttori del progetto; per Codex lo spegnimento vale in tutti i repo.',
          'For Claude a repo can turn it back on itself, from the per-project switches; for Codex, off applies in every repo.'
        )}
      </div>
    </div>
  )
}

type UseRow = { name: string; origin: string; claude?: { n: number; w: number; exact: boolean }; codex?: { n: number; w: number }; last?: string }

/** Skill previste in questo repo e quante sessioni le hanno usate nella finestra delle cronologie. */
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

  if (!ctx.usage) return <div className="muted small spaced">{tr("Lettura delle cronologie delle chat per l'uso delle skill…", 'Reading chat histories for skill usage…')}</div>
  if (!data || !data.list.length) return null
  const shown = all ? data.list : data.list.slice(0, Math.max(data.used, 0) + 8)
  const cell = (x: { n: number } | undefined) =>
    x === undefined ? <span className="muted">{tr('non prevista', 'not expected')}</span> : x.n ? x.n : <span className="warn-text">{tr('mai', 'never')}</span>
  const line = (fam: 'claude' | 'codex', label: string) => {
    const s = data.sums[fam]
    if (!s.loaded) return null
    const idle = `${s.exact ? '' : '≈'}${fmtTokens(s.idle)}`
    return (
      <div className="small">
        <b>{label}</b> · {tr(`${s.loaded} skill previste attive dai file, ${s.used} con uso registrato qui.`, `${s.loaded} skills expected from files, ${s.used} with recorded use here.`)}
        {s.loaded > s.used &&
          tr(` Peso stimato delle altre ${s.loaded - s.used} skill per sessione · ${idle} token.`, ` Estimated cost of the other ${s.loaded - s.used} skills per session · ${idle} tokens.`)}
      </div>
    )
  }
  return (
    <div className="stack spaced">
      <div className="row between">
        <h3 className="h3">{tr(`Uso delle skill negli ultimi ${ctx.usage.days} giorni`, `Skill usage in the last ${ctx.usage.days} days`)}</h3>
        <span
          className="muted small"
          title={tr(
            'Le cronologie sono in sola lettura. Il testo delle chat resta fuori dalla cache.',
            'Histories are read-only. Chat text stays out of the cache.'
          )}
        >
          {tr(
            `aggiornato ${relTime(ctx.usage.computedAt)} · ${ctx.usage.files} cronologie`,
            `updated ${relTime(ctx.usage.computedAt)} · ${ctx.usage.files} histories`
          )}
        </span>
      </div>
      {line('claude', tr('Claude e Orca · Claude', 'Claude and Orca · Claude'))}
      {line('codex', tr('Codex e Orca · Codex', 'Codex and Orca · Codex'))}
      <table className="table inner">
        <thead>
          <tr>
            <th>Skill</th>
            <th>{tr('Da dove', 'From')}</th>
            <th
              className="num"
              title={tr(
                "Sessioni di Claude Code o della chat di Orca in questo repo che l'hanno usata (strumento Skill o /nome)",
                'Claude Code or Orca chat sessions in this repo that used it (Skill tool or /name)'
              )}
            >
              Claude
            </th>
            <th
              className="num"
              title={tr("Sessioni di Codex in questo repo che l'hanno usata ($nome o lettura del suo SKILL.md)", 'Codex sessions in this repo that used it ($name or reading its SKILL.md)')}
            >
              Codex
            </th>
            <th>{tr('Ultimo uso', 'Last used')}</th>
            <th className="num" title={tr('Stima dei token per sessione (nome e descrizione)', 'Estimated tokens per session (name and description)')}>
              {tr('Peso', 'Weight')}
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
          {tr(
            'Contano le sessioni aperte in questa cartella o sotto; quelle dei worktree in altre cartelle non sono incluse. Le skill che qui non usi compaiono fra i suggerimenti qui sopra, da valutare.',
            'Counts sessions opened in this folder or below; worktrees in other folders are not included. Skills you do not use here show up in the suggestions above, to evaluate.'
          )}
        </span>
        {data.list.length > shown.length || all ? (
          <button className="btn ghost small" onClick={() => setAll(!all)}>
            {all ? tr('Mostra meno', 'Show less') : tr(`Mostra tutte (${data.list.length})`, `Show all (${data.list.length})`)}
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
function budgetTitle(b: AppBudget, real?: MeasuredStart): string {
  const k = b.byKind
  return [
    tr(`${APP_LABELS[b.app]}, a inizio sessione in questo repo:`, `${APP_LABELS[b.app]}, at session start in this repo:`),
    tr(
      `istruzioni (testo intero, con gli @import): ${k.instructions.count} file, ${fmtFor(k.instructions, b.app)}`,
      `instructions (full text, with @imports): ${k.instructions.count} files, ${fmtFor(k.instructions, b.app)}`
    ),
    tr(
      `skill (solo nome e descrizione; il corpo si carica quando servono): ${k.skill.count}, ${fmtFor(k.skill, b.app)}`,
      `skills (name and description only; the body loads when needed): ${k.skill.count}, ${fmtFor(k.skill, b.app)}`
    ),
    tr(
      `MCP (${b.mcpOnDemand.openai ? 'nomi e istruzioni' : 'schemi degli strumenti'}): ${k.mcp.count}, ${fmtFor(k.mcp, b.app)}${b.mcpUnprofiled ? ` — ${b.mcpUnprofiled} da misurare, esclusi` : ''}`,
      `MCP (${b.mcpOnDemand.openai ? 'names and instructions' : 'tool schemas'}): ${k.mcp.count}, ${fmtFor(k.mcp, b.app)}${b.mcpUnprofiled ? ` — ${b.mcpUnprofiled} not measured, excluded` : ''}`
    ),
    b.mcpOnDemand.openai > 0 && tr(
      `schemi MCP su richiesta, non contati: ${fmtFor(b.mcpOnDemand, b.app)}`,
      `MCP schemas on demand, not counted: ${fmtFor(b.mcpOnDemand, b.app)}`
    ),
    b.overridesApplied
      ? tr(
          `eccezioni del repo (plugin, skill, MCP accesi o spenti qui): ${b.overridesApplied} elementi`,
          `repo exceptions (plugins, skills, MCP servers turned on or off here): ${b.overridesApplied} items`
        )
      : '',
    real && tr(
      `misurato: ${fmtTokens(real.tokens)} token nella prima richiesta (${real.sessions === 1 ? 'unica sessione recente' : `sessione tipica fra le ultime ${real.sessions}`} qui), compresi prompt di sistema, strumenti integrati, connettori, memoria, hook e primo messaggio`,
      `measured: ${fmtTokens(real.tokens)} tokens in the first request (${real.sessions === 1 ? 'only recent session' : `typical session among the last ${real.sessions}`} here), including system prompt, built-in tools, connectors, memory, hooks and first message`
    )
  ]
    .filter(Boolean)
    .join('\n')
}

const APP_STATE: Record<RepoScopeApp['state'], { label: string; cls: string }> = {
  ok: { label: tr('allineato', 'aligned'), cls: 'ok' },
  align: { label: tr('da allineare', 'to align'), cls: 'warn' },
  unsupported: { label: tr('non disponibile', 'not available'), cls: 'warn' },
  conflict: { label: tr('da verificare', 'to check'), cls: 'divergent' }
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
  if (!st) return <div className="muted small">{tr('Lettura degli interruttori…', 'Reading switches…')}</div>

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
                  <option value="inherit">
                    {tr('come il default', 'as default')} ({i.defaultLabel ?? (i.default === 'on' ? tr('acceso', 'on') : tr('spento', 'off'))})
                  </option>
                  <option value="on">{tr('acceso qui', 'on here')}</option>
                  <option value="off">{tr('spento qui', 'off here')}</option>
                </select>
              </td>
              <td className="small">
                {i.active ? <span className="status ok">{tr('attivo', 'active')}</span> : i.shadowedBy ? <span className="muted">{tr('non caricato', 'not loaded')}</span> : <span className="muted">{tr('spento', 'off')}</span>}
                {i.kind === 'plugin' && i.apps.some((a) => a.state === 'align') && (
                  <label className="row small" title={tr('Porta tutte le app e i worktree alla scelta di questa riga', 'Bring all apps and worktrees to the choice in this row')}>
                    <input type="checkbox" disabled={busy} checked={force.has(i.key)} onChange={(e) => setForce((s) => toggle(s, i.key, e.target.checked))} />
                    {tr('allinea', 'align')}
                  </label>
                )}
              </td>
              <td className="small">
                {i.apps.map((a) => (
                  <span key={a.app} className={`status ${APP_STATE[a.state].cls}`} title={a.detail}>
                    {TARGET_APP_NAMES[a.app]}: {i.kind === 'plugin' && a.state === 'ok' && a.detail ? a.detail : APP_STATE[a.state].label}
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
        <h3 className="h3">{tr('Interruttori', 'Switches')}</h3>
        <span className="muted small">
          {st.worktrees.length > 0 &&
            tr(`vale anche per ${st.worktrees.length} worktree · `, `also applies to ${st.worktrees.length} ${st.worktrees.length === 1 ? 'worktree' : 'worktrees'} · `)}
          {st.codexTrusted === false ? (
            <span className="warn-text">{tr('Codex: repo non fidato', 'Codex: repo not trusted')}</span>
          ) : st.codexTrusted ? (
            tr('Codex: repo fidato', 'Codex: repo trusted')
          ) : (
            ''
          )}
        </span>
      </div>
      {archived.length ? (
        rows(archived)
      ) : (
        <p className="muted small">
          {tr(
            "Nessuna skill o server MCP nell'archivio: adottali da Elementi → Archivio e backup per accenderli o spegnerli repo per repo.",
            'No skills or MCP servers in the library: adopt them from Items → Library and backups to turn them on or off repo by repo.'
          )}
        </p>
      )}
      {plugins.length > 0 && (
        <>
          <div className="muted small">
            {tr(
              "Plugin: il default è quello di ogni app; l'eccezione si scrive nei file del repo (",
              "Plugins: the default is each app's own; the exception is written in the repo files ("
            )}
            <code>.claude/settings.local.json</code>
            {tr(' o, se è già dichiarata lì, ', ' or, if already declared there, ')}
            <code>.claude/settings.json</code>; <code>.codex/config.toml</code>).
          </div>
          {rows(plugins)}
        </>
      )}
      {outside.length > 0 && (
        <>
          <div className="muted small">
            {tr("Skill fuori dall'archivio accese o spente in questo repo (", 'Skills outside the library turned on or off in this repo (')}
            <code>skillOverrides</code>
            {tr(" nei settings del repo; per Codex non c'è un interruttore per repo).", ' in the repo settings; Codex has no per-repo switch).')}
          </div>
          {outside.some(i => i.name === 'polycontext') && (
            <p className="small">{tr('Con polycontext spento, Claude disabilita la skill. Gli altri agenti possono ancora vederla e ricevono istruzioni di ignorarla qui.', 'With polycontext off, Claude disables the skill. Other agents may still see it and are instructed to ignore it here.')}</p>
          )}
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
            {tr('Annulla modifiche', 'Undo changes')}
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
          {tr('Anteprima', 'Preview')}
          {changes.length ? ` (${changes.length})` : ''}…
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
