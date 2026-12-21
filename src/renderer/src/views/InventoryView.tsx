import { NativeAction } from './NativeAction'
import { Fragment, useEffect, useMemo, useState } from 'react'
import { tr } from '@shared/i18n'
import { APP_LABELS, presentApps, type AppId, type Entity, type Instance, type Inventory, type ItemKind, type Level, type Location } from '@shared/types'
import type { Ctx } from '../App'
import { useInventoryPlan } from './useInventoryPlan'
import { entityWeight, fmtTokens, instanceWeight, instMap, KIND_LABEL, locMap, mcpUseCounts, mcpUseOf, reasonText, relTime, skillUseCounts, STATUS_LABEL, usageName } from '../lib/model'
import { AskButton } from '../copilot/AskButton'
import { askEntity, askStatus } from '../copilot/prompts'
import './inventory.css'

const LEVEL_LABEL: Record<Level, string> = { machine: tr('macchina', 'machine'), user: tr('utente', 'user'), project: tr('progetto', 'project') }

export function InventoryView({ ctx, inv }: { ctx: Ctx; inv: Inventory }) {
  const apps = presentApps(inv)
  const initStatus = ctx.filter?.startsWith('status:') ? ctx.filter.slice(7) : ''
  const skillFilter = ctx.filter?.startsWith('skill:')
  const [kind, setKind] = useState<ItemKind | ''>(skillFilter ? 'skill' : '')
  const [status, setStatus] = useState(skillFilter ? ctx.filter!.slice(6) : initStatus)
  const [app, setApp] = useState<AppId | ''>('')
  const [level, setLevel] = useState<Level | ''>(skillFilter || initStatus ? '' : 'user')
  const [q, setQ] = useState('')
  const [spreadOnly, setSpreadOnly] = useState(false)
  const [open, setOpen] = useState<string>()
  const locs = useMemo(() => locMap(inv), [inv])
  const insts = useMemo(() => instMap(inv), [inv])
  const uses = useMemo(() => skillUseCounts(ctx.usage), [ctx.usage])
  const mcpUses = useMemo(() => mcpUseCounts(ctx.usage), [ctx.usage])
  const action = useInventoryPlan()
  const { setFocus } = ctx
  useEffect(() => {
    const e = open ? inv.entities.find((x) => x.key === open) : undefined
    setFocus(e ? `${tr('elemento aperto', 'open item')}: ${KIND_LABEL[e.kind].toLowerCase()} ${e.kind === 'instructions' ? (insts.get(e.instanceIds[0])?.path ?? e.name) : e.name} (${STATUS_LABEL[e.status].toLowerCase()})` : undefined)
  }, [open, inv, insts, setFocus])

  const levelsOf = (e: Entity) => new Set(e.instanceIds.map((id) => locs.get(insts.get(id)?.locationId ?? '')?.level))
  const [showNative, setShowNative] = useState(false)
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

  const natives = rows.filter(e => e.native)
  const regular = rows.filter(e => !e.native)
  const total = natives.reduce((sum, e) => sum + (e.kind === 'plugin' ? 0 : entityWeight(e, inv, ctx.profiles)?.openai ?? 0), 0)
  return (
    <div className="inventory">
      <InventoryOverview ctx={ctx} inv={inv} filterByStatus={value => {
        setStatus(value)
        setApp('')
        setLevel('')
        setKind('')
        setQ('')
        setSpreadOnly(false)
        setOpen(undefined)
      }} />
      {action.ui}
      <div className="filters">
        <input placeholder={tr('Cerca per nome…', 'Search by name…')} value={q} onChange={(e) => setQ(e.target.value)} />
        <select value={kind} onChange={(e) => setKind(e.target.value as ItemKind | '')}>
          <option value="">{tr('Tutti i tipi', 'All types')}</option>
          {Object.entries(KIND_LABEL).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">{tr('Tutti gli stati', 'All statuses')}</option>
          {Object.entries(STATUS_LABEL).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
        <select value={app} onChange={(e) => setApp(e.target.value as AppId | '')}>
          <option value="">{tr('Tutte le app', 'All apps')}</option>
          {apps.map((a) => (
            <option key={a} value={a}>
              {APP_LABELS[a]}
            </option>
          ))}
        </select>
        <select value={level} onChange={(e) => setLevel(e.target.value as Level | '')}>
          <option value="">{tr('Tutti i livelli', 'All levels')}</option>
          {Object.entries(LEVEL_LABEL).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
        <label className="row small" title={tr('Skill e MCP locali copiati in più progetti, o generali con copie locali: da portare fuori', 'Local skills and MCP servers copied into several projects, or general ones with local copies: worth moving out')}>
          <input type="checkbox" checked={spreadOnly} onChange={(e) => setSpreadOnly(e.target.checked)} />
          {tr('copiati in più posti', 'copied in several places')}
        </label>
        <span className="muted small">{tr(`${rows.length} elementi`, `${rows.length} ${rows.length === 1 ? 'item' : 'items'}`)}</span>
      </div>

      <div className="inv-scroll">
      <table className="table inv-table">
        <thead>
          <tr>
            <th>{tr('Nome', 'Name')}</th>
            <th>{tr('Origine', 'Source')}</th>
            <th>{tr('Tipo', 'Type')}</th>
            <th>{tr('Stato', 'Status')}</th>
            {apps.map((a) => (
              <th key={a} className="center" title={APP_LABELS[a]}>
                {APP_LABELS[a].replace(' Desktop', '').replace('GitHub ', '')}
              </th>
            ))}
            <th className="num">{tr('Token', 'Tokens')}</th>
            <th className="num" title={ctx.usage ? tr(`Sessioni di Claude, Orca e Codex che hanno usato la skill, o chiamato il server MCP, negli ultimi ${ctx.usage.days} giorni`, `Claude, Orca and Codex sessions that used the skill, or called the MCP server, in the last ${ctx.usage.days} days`) : tr('Lettura delle cronologie in corso…', 'Reading chat histories…')}>
              {tr('Usi', 'Uses')}
            </th>
            <th className="num">{tr('Copie', 'Copies')}</th>
          </tr>
        </thead>
        <tbody>
          <tr><td colSpan={7 + apps.length}>
            <button className="btn small ghost" aria-expanded={showNative} onClick={() => setShowNative(!showNative)}>
              {showNative ? '▾' : '▸'} {tr('Nativi', 'Native')} ({natives.length}) · {fmtTokens(total)} {tr('token', 'tokens')}
            </button>
          </td></tr>
          {[...(showNative ? natives : []), ...regular.slice(0, 500)].map((e) => {
            const w = entityWeight(e, inv, ctx.profiles)
            const isOpen = open === e.key
            return (
              <Fragment key={e.key}>
                <tr className={isOpen ? 'trow open' : 'trow'} onClick={() => setOpen(isOpen ? undefined : e.key)}>
                  <td className="name" title={e.kind === 'instructions' ? insts.get(e.instanceIds[0])?.path : e.name}>
                    <div className="inv-name">
                    <span className="caret">{isOpen ? '▾' : '▸'}</span> {e.name}
                    </div>
                  </td>
                  <td className="inv-origin">
                    <ScopeTags e={e} insts={insts} locs={locs} />
                  </td>
                  <td>
                    <span className={`tag ${e.kind}`}>{KIND_LABEL[e.kind]}</span>
                  </td>
                  <td>
                    <span className={`status ${e.status}`}>{STATUS_LABEL[e.status]}</span>
                  </td>
                  {apps.map((a) => (
                    <td key={a} className="center">
                      {e.apps.includes(a) ? (
                        <span className="check" title={tr('accesa', 'on')}>●</span>
                      ) : presentIn(e, insts, locs).has(a) ? (
                        <span className="off" title={tr('presente ma spenta', 'present but off')}>○</span>
                      ) : (
                        <span className="muted">·</span>
                      )}
                    </td>
                  ))}
                  <td className="num">{w ? fmtTokens(w.openai) :e.kind === 'mcp' ? <span className="muted">{tr('da misurare', 'to measure')}</span> : '—'}</td>
                  <td className="num">
                    {e.kind !== 'skill' && e.kind !== 'mcp' ? '' : !ctx.usage ? <span className="muted">…</span> : e.kind === 'skill' ? <UseCell u={uses.get(usageName(e.name))} /> : ctx.usage.mcp ? <UseCell u={mcpUseOf(mcpUses, e.name, e.instanceIds.map((id) => insts.get(id)?.source).find((x) => x?.startsWith('plugin:')))} /> : ''}
                  </td>
                  <td className="num">{e.instanceIds.length}</td>
                </tr>
                {isOpen && (
                  <tr className="detail">
                    <td colSpan={7 + apps.length}>
                      <NativeAction ctx={ctx} entity={e} />
                      <table className="table inner">
                        <thead>
                          <tr>
                            <th>{tr('Dove', 'Where')}</th>
                            <th>{tr('Livello', 'Level')}</th>
                            <th>{tr('Percorso', 'Path')}</th>
                            <th>{tr('Attivo', 'Active')}</th>
                            <th className="num">{tr('Sempre', 'Always')}</th>
                            <th className="num">{tr('Su richiesta', 'On demand')}</th>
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
                                  {l.readonly && <span className="tag ro">{tr('sola lettura', 'read-only')}</span>}
                                  {i.native && <span className="tag">{tr('Nativo', 'Native')}</span>}
                                  {i.source && <div className="muted small">{i.source}</div>}
                                  {(i.origin || i.tracked) && (
                                    <div>
                                      {i.origin && <span className="tag">{i.origin}</span>}
                                      {i.tracked && <span className="tag" title={tr('Versionata in git: toglierla dal repo è una modifica da committare', 'Tracked in git: removing it from the repo is a change to commit')}>in git</span>}
                                    </div>
                                  )}
                                  <div className="muted small">{l.consumers.map((c) => APP_LABELS[c]).join(' · ')}</div>
                                </td>
                                <td>{LEVEL_LABEL[l.level]}{l.project ? <div className="muted small">{l.project.split(/[\\/]/).pop()}</div> : null}</td>
                                <td>
                                  <button className="pathlink" title={i.path} onClick={() => void window.api.reveal(i.path)}>
                                    {shortPath(i.path)}
                                  </button>
                                  {i.linked && <div className="muted small">→ {shortPath(i.realPath)}</div>}
                                  {i.imports && i.imports.length > 0 && <div className="muted small">{tr('importa', 'imports')}: {i.imports.map(shortPath).join(' → ')}</div>}
                                  {i.mcp && (
                                    <div className="muted small mono">
                                      {i.mcp.transport} · {i.mcp.url ?? [i.mcp.command, ...(i.mcp.args ?? [])].join(' ')}
                                    </div>
                                  )}
                                </td>
                                <td>{i.enabled ? tr('sì', 'yes') : <span title={reasonText(i.disabledReason)}>no{i.disabledReason ? ` — ${reasonText(i.disabledReason)}` : ''}</span>}</td>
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
                          <button className="btn small ghost" disabled={action.busy} onClick={() => action.preview(() => window.api.planUninstall([{ id: e.name }]))}>
                            {tr('Disinstalla da Claude…', 'Uninstall from Claude…')}
                          </button>
                          <span className="muted small">{tr("Anteprima con un'operazione per installazione. Applicandola PolyContext esegue claude plugin uninstall, dopo il backup dei file che cambia.", 'Preview with one operation per install. When applied, PolyContext runs claude plugin uninstall after backing up the files it changes.')}</span>
                        </div>
                      )}
                      {(e.status === 'divergent' || e.status === 'duplicate') && (
                        <div className="row">
                          <AskButton onAsk={() => ctx.ask(askEntity(inv, e))} label={tr('Chiedi a Poly di risolvere', 'Ask Poly to fix')} />
                          <span className="muted small">{e.status === 'divergent' ? tr('Confronta le copie e propone quale tenere.', 'Compares the copies and suggests which one to keep.') : tr('Valuta se portarlo nell’archivio e collegare le cartelle.', 'Checks whether to move it into the library and link the folders.')}</span>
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
      {!rows.length && <div className="empty">{tr('Nessun elemento con questi filtri.', 'No items match these filters.')}</div>}
      </div>
      {regular.length > 500 && <div className="muted small">{tr('Mostrati i primi 500: restringi i filtri.', 'Showing the first 500: narrow the filters.')}</div>}
      <p className="muted small">{tr('Colonna Token: o200k (Codex); per Claude vedi la Dashboard e Verifiche → Server MCP.', 'Tokens column: o200k (Codex); for Claude see the Dashboard and Checks → MCP servers.')}</p>
    </div>
  )
}

function InventoryOverview({ ctx, inv, filterByStatus }: { ctx: Ctx; inv: Inventory; filterByStatus: (value: string) => void }) {
  const [expanded, setExpanded] = useState(!ctx.filter)
  const count = (pred: (s: string) => boolean) => inv.entities.filter((e) => pred(e.status)).length
  const divergent = count((s) => s === 'divergent')
  const duplicate = count((s) => s === 'duplicate')
  const heaviest = inv.entities
    .filter((e) => !e.native && e.kind !== 'plugin' && e.kind !== 'instructions')
    .map((e) => ({ e, w: entityWeight(e, inv, ctx.profiles) }))
    .filter((x) => x.w)
    .sort((a, b) => b.w!.openai - a.w!.openai)
    .slice(0, 10)

  return (
    <details className="inventory-overview" open={expanded} onToggle={e => setExpanded(e.currentTarget.open)}>
      <summary>{tr('Stato dell’inventario e consumo per elemento', 'Inventory status and context by item')}</summary>
      <div className="grid2">
        <div>
          <h2>{tr('Stato', 'Status')}</h2>
          <div className="stats">
            <button className="stat" onClick={() => { filterByStatus('divergent'); setExpanded(false) }}>
              <b className="divergent">{divergent}</b>
              <span>{tr('divergenti', 'diverged')}</span>
            </button>
            <button className="stat" onClick={() => { filterByStatus('duplicate'); setExpanded(false) }}>
              <b className="duplicate">{duplicate}</b>
              <span>{tr('duplicati', 'duplicates')}</span>
            </button>
            <button className="stat" onClick={() => { filterByStatus('linked'); setExpanded(false) }}>
              <b className="linked">{count((s) => s === 'linked')}</b>
              <span>{tr('collegati', 'linked')}</span>
            </button>
            <button className="stat" onClick={() => ctx.goto('projects')}>
              <b>{inv.projects.length}</b>
              <span>{tr('progetti', 'projects')}</span>
            </button>
          </div>
          {(divergent > 0 || duplicate > 0) && (
            <div className="row ask-row">
              {divergent > 0 && <AskButton onAsk={() => ctx.ask(askStatus({ inv, profiles: ctx.profiles }, 'divergent'))} label={tr(`Chiedi a Poly di risolvere i ${divergent} divergenti`, `Ask Poly to fix the ${divergent} diverged ${divergent === 1 ? 'item' : 'items'}`)} />}
              {duplicate > 0 && <AskButton onAsk={() => ctx.ask(askStatus({ inv, profiles: ctx.profiles }, 'duplicate'))} label={tr(`Chiedi a Poly cosa fare dei ${duplicate} duplicati`, `Ask Poly what to do with the ${duplicate} ${duplicate === 1 ? 'duplicate' : 'duplicates'}`)} />}
            </div>
          )}
          <p className="muted small">
            {tr(
              'Gli elementi divergenti hanno lo stesso nome e contenuti diversi. I duplicati sono copie identiche che la stessa app potrebbe caricare insieme. I file da soli non confermano un doppio caricamento. Gli elementi collegati puntano alla stessa sorgente tramite junction o symlink.',
              'Diverged items share a name but differ in content. Duplicates are identical copies that the same app could load together. Files alone cannot confirm a double load. Linked items point to the same source through a junction or symlink.'
            )}
          </p>
        </div>
        <div>
          <h2>{tr('Più pesanti', 'Heaviest')}</h2>
          <table className="table compact">
            <tbody>
              {heaviest.map(({ e, w }) => (
                <tr key={e.key}>
                  <td>
                    <span className={`tag ${e.kind}`}>{KIND_LABEL[e.kind]}</span> {e.name}
                  </td>
                  <td className="num">{fmtTokens(w!.openai)}</td>
                  <td>
                    <span className={`status ${e.status}`}>{STATUS_LABEL[e.status]}</span>
                    {(e.status === 'divergent' || e.status === 'duplicate') && <AskButton compact onAsk={() => ctx.ask(askEntity(inv, e))} label={tr(`Chiedi a Poly di esaminare «${e.name}»`, `Ask Poly to review “${e.name}”`)} />}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </details>
  )
}

function isSpread(e: Entity, insts: Map<string, Instance>, locs: Map<string, Location>): boolean {
  if (e.native || e.kind === 'instructions') return false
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
  if (e.native) return <span className="muted">{tr('Nativo', 'Native')}</span>
  const all = e.instanceIds.map((id) => insts.get(id)).filter((i): i is Instance => !!i)
  const local = all.filter((i) => locs.get(i.locationId)?.level === 'project')
  const general = all.filter((i) => locs.get(i.locationId)?.level !== 'project')
  const projects = [...new Set(local.map((i) => locs.get(i.locationId)?.project ?? ''))].filter(Boolean)
  const name = (p: string) => p.split(/[\\/]/).pop()
  if (e.kind === 'instructions' && all[0]) {
    const loc = locs.get(all[0].locationId)
    if (!loc) return null
    const source = loc.project ? name(loc.project) : loc.account
      ? `${APP_LABELS[loc.consumers[0]]} · ${loc.account.slice(0, 8)}`
      : loc.label.split(' · ')[0]
    return <span className={`tag scope ${loc.project ? 'local' : 'general'}`} title={all[0].path}>{source}</span>
  }
  const plugins = [...new Set(general.map((i) => (i.source?.startsWith('plugin:') ? i.source.slice(7).split('@')[0] : '')))].filter(Boolean)
  const origins = [...new Set(local.map((i) => i.origin?.replace(/, (modificata|modified)$/, '')).filter(Boolean))]
  const tracked = local.some((i) => i.tracked)
  let tag: { cls: string; label: string; title: string }
  if (!general.length)
    tag =
      projects.length > 1
        ? {
            cls: 'scope spread',
            label: tr(`locale · ${projects.length} progetti`, `local · ${projects.length} projects`),
            title: tr(`Copiata in ${projects.map(name).join(', ')}: si può portare fuori, una copia invece di ${projects.length}`, `Copied into ${projects.map(name).join(', ')}: can be moved out, one copy instead of ${projects.length}`)
          }
        : { cls: 'scope local', label: `${tr('locale', 'local')} · ${name(projects[0] ?? '')}`, title: tr('Solo in questo progetto', 'Only in this project') }
  else {
    const base = plugins.length && general.every((i) => i.source?.startsWith('plugin:')) ? `plugin ${plugins.join(', ')}` : tr('generale', 'general')
    tag = projects.length
      ? {
          cls: 'scope spread',
          label: `${base} + ${projects.length} ${projects.length > 1 ? tr('copie locali', 'local copies') : tr('copia locale', 'local copy')}`,
          title: tr(`Esiste anche in ${projects.map(name).join(', ')}: le app vedono più versioni con lo stesso nome`, `Also in ${projects.map(name).join(', ')}: apps see several versions with the same name`)
        }
      : { cls: 'scope general', label: base, title: tr('Installata per l’utente: vale in tutti i progetti', 'Installed for the user: applies to all projects') }
  }
  return (
    <>
      <span className={`tag ${tag.cls}`} title={tag.title}>
        {tag.label}
      </span>
      {origins.map((o) => (
        <span key={o} className="tag" title={tr("Chi l'ha installata", 'Who installed it')}>
          {o}
        </span>
      ))}
      {tracked && (
        <span className="tag" title={tr('Almeno una copia locale è versionata in git', 'At least one local copy is tracked in git')}>
          in git
        </span>
      )}
    </>
  )
}

function UseCell({ u }: { u?: { n: number; last: string } }) {
  if (!u) return <span className="muted">0</span>
  return <span title={`${tr('ultimo uso', 'last used')} ${relTime(u.last)}`}>{u.n}</span>
}

export function shortPath(p: string): string {
  return p
    .replace(/^.*[\\/]AppData[\\/]Roaming[\\/]orca/i, '%APPDATA%\\orca')
    .replace(/^.*[\\/]AppData[\\/]Local[\\/]/i, '%LOCALAPPDATA%\\')
    .replace(/^[A-Z]:\\Users\\[^\\]+/i, '~')
    .replace(/^\/(Users|home)\/[^/]+/, '~')
}
