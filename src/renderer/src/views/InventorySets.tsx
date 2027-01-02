import { NativeAction } from './NativeAction'
import { useDelete, type Deletable } from './Delete'
import { useEffect, useMemo, useRef, useState } from 'react'
import { tr } from '@shared/i18n'
import { APP_LABELS, bridgeAvailable, BRIDGE_ROUTES, isMcpToolApp, presentApps, type BridgeTarget, type SyncStatus, type AppId, type Inventory, type ProjectInfo, type SyncPlan } from '@shared/types'
import { deleteOffer } from '@shared/deletion'
import { installedFrom, inventorySets, pluginOf, syncedWarnings, techniqueText, type Package } from '@shared/inventorySets'
import { AskButton } from '../copilot/AskButton'
import { askDoubleLoaded } from '../copilot/prompts'
import { fmtFor, fmtTokens, KIND_LABEL, measuredStart, tokensFor, type AppBudget } from '../lib/model'
import { PluginAlignments } from './PluginAlignments'
import type { Ctx } from '../App'

const paths = {
  bell: 'M6 9a6 6 0 0 1 12 0c0 5 2 6 3 8H3c1-2 3-3 3-8Zm4 11a2.5 2.5 0 0 0 4 0M12 2v1',
  instructions: 'M5 2h9l5 5v15H5ZM14 2v6h5M9 12h6M9 16h6',
  skill: 'M3 7l9-5 9 5v10l-9 5-9-5ZM3 7l9 5 9-5M12 12v10M7.5 4.5l9 5',
  mcp: 'M5 8h14v4a7 7 0 0 1-14 0ZM9 8V3m6 5V3m-3 16v3',
  folder: 'M2 5h7l3 3h10v12H2Z',
  down: 'M6 9l6 6 6-6',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0ZM15 15l6 6',
  close: 'M5 5l14 14M19 5 5 19',
  plugin: 'M3 4h7v7H3ZM14 4h7v7h-7ZM6.5 11v6h11v-6M12 17v4',
  mirror: 'M12 3v3M12 10v4M12 18v3M8 6v12H3ZM16 6v12h5Z',
  drag: 'M9 5h.2M9 12h.2M9 19h.2M15 5h.2M15 12h.2M15 19h.2',
  warning: 'M12 3 2 21h20ZM12 10v4m0 3v.2',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 14h10l1-14M10 11v6M14 11v6',
  prev: 'M15 5l-7 7 7 7',
  next: 'M9 5l7 7-7 7',
  lock: 'M5 10h14v11H5ZM8 10V7a4 4 0 1 1 8 0v3',
  clip: 'M20 11l-8.5 8.5a5 5 0 0 1-7-7L13 4a3.3 3.3 0 0 1 4.7 4.7L9.3 17a1.7 1.7 0 0 1-2.4-2.4L14 7.5',
  image: 'M3 4h18v16H3ZM3 17l5-5 4 4 3-3 6 5M16 8.5h.2',
  screenshot: 'M3 8V4h4M17 4h4v4M21 16v4h-4M7 20H3v-4M15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0'
}

export function SetIcon({ icon }: { icon: keyof typeof paths }) {
  return <svg aria-hidden width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={icon === 'drag' ? 3 : 1.8} strokeLinecap="round" strokeLinejoin="round"><path d={paths[icon]} /></svg>
}

export function ProjectPicker({ projects, selected, choose, placeholder }: { placeholder?: string; projects: ProjectInfo[]; selected?: ProjectInfo; choose: (path?: string) => void }) {
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const [index, setIndex] = useState(0)
  const trigger = useRef<HTMLButtonElement>(null)
  const filter = query.trim().toLowerCase()
  const matches = projects.filter(p => p.path.toLowerCase().includes(filter) || p.name.toLowerCase().includes(filter))
  const options = filter ? matches : [undefined, ...matches]
  const clean = placeholder ?? tr('Nuovo progetto', 'New project')
  function close() {
    setOpen(false)
    trigger.current?.focus()
  }
  useEffect(() => {
    if (open) document.getElementById('inv-project-' + index)?.scrollIntoView({ block: 'nearest' })
  }, [open, index, query])
  return <div className="inv-picker" onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false) }}>
    <button className="btn" ref={trigger} aria-expanded={open} title={selected?.path ?? clean} onClick={() => {
      setQuery('')
      setIndex(selected ? projects.indexOf(selected) + 1 : 0)
      setOpen(!open)
    }}>
      <SetIcon icon="folder" /><span>{selected?.name ?? clean}</span><SetIcon icon="down" />
    </button>
    {open && <div className="inv-pop">
      <input type="search" autoFocus role="combobox" aria-expanded="true" aria-controls="inv-projects" aria-activedescendant={options.length ? 'inv-project-' + index : undefined}
        aria-label={tr('Cerca progetto', 'Search projects')} placeholder={tr('Cerca nome o percorso…', 'Search name or path…')} value={query}
        onChange={e => { setQuery(e.target.value); setIndex(0) }}
        onKeyDown={e => {
          if (e.key === 'Escape') { e.preventDefault(); close() }
          if (!options.length) return
          if (e.key === 'Enter') { choose(options[index]?.path); close() }
          if (['ArrowDown', 'ArrowUp'].includes(e.key)) {
            e.preventDefault()
            setIndex((index + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length)
          }
        }} />
      <div id="inv-projects" role="listbox" onMouseDown={e => e.preventDefault()}>
        {options.map((p, i) => <div key={p?.path ?? ''} id={'inv-project-' + i} role="option" aria-selected={i === index}
          onClick={() => { choose(p?.path); close() }}>
          <b>{p?.name ?? clean}</b>
          <div className="small">{p?.path ?? placeholder ?? tr('Impostazioni generali, senza eccezioni locali', 'User defaults without local overrides')}</div>
        </div>)}
        {!options.length && <p>{tr('Nessun progetto trovato.', 'No projects found.')}</p>}
      </div>
    </div>}
  </div>
}

const label = (id: AppId) => APP_LABELS[id].replace(' Desktop', '')
interface Props {
  repo?: string
  setRepo: (repo?: string) => void
  inv: Inventory
  ctx: Ctx
  busy: boolean
  preview: (prepare: () => Promise<SyncPlan>) => void
}

function AgentBudget({ budget, max, ctx, inv, repo }: Pick<Props, 'ctx' | 'inv' | 'repo'> & { budget: AppBudget; max: number }) {
  const { app, total, byKind, mcpUnprofiled, mcpOnDemand, doubleLoaded, account } = budget
  const panel = useRef<HTMLDivElement>(null)
  const id = 'context-' + app
  const title = tr('Contesto stimato a inizio sessione', 'Estimated context at session start')
  const tokens = fmtFor(total, app) + tr(' token', ' tokens')
  const real = measuredStart(ctx.usage, app, repo, inv)
  const parts = real?.parts
  const measured = (n: number) => (n ? fmtTokens(n) : '—')
  const pending = mcpUnprofiled ? tr(`${mcpUnprofiled} MCP da misurare`, `${mcpUnprofiled} unmeasured MCP`) : ''
  return <>
    <button className="agent-total" style={{ anchorName: '--' + id }} popoverTarget={id} title={[title, pending].filter(Boolean).join(' · ')}
      aria-label={[label(app), title, tokens, pending].filter(Boolean).join(' · ')}>
      <strong>{tokens}{real && <small>{tr(` su ${fmtTokens(real.tokens)} misurati`, ` of ${fmtTokens(real.tokens)} measured`)}</small>}</strong>
      {(mcpUnprofiled > 0 || doubleLoaded.length > 0) && <SetIcon icon="warning" />}
      <SetIcon icon="down" />
      <span className="bar thin"><span style={{ width: (tokensFor(total, app)!.n / max) * 100 + '%' }} /></span>
    </button>
    <div ref={panel} id={id} className="agent-context" style={{ positionAnchor: '--' + id }} popover="auto" role="region" aria-label={title}>
      <h3>{label(app)} · {tokens}</h3>
      <p>{title}{account && tr(' · Profilo con più token', ' · Largest profile')}</p>
      <table className="mini">
        <thead><tr><th>{tr('Tipo', 'Type')}</th><th>{tr('Attivi', 'Active')}</th><th>{parts ? tr('Stima', 'Estimate') : tr('Token', 'Tokens')}</th>{parts && <th>{tr('Misurati', 'Measured')}</th>}</tr></thead>
        <tbody>
          {(['instructions', 'skill', 'mcp'] as const).map(k =>
            <tr key={k}><td>{KIND_LABEL[k]}</td><td>{byKind[k].count}</td><td>{k === 'mcp' && mcpUnprofiled && mcpUnprofiled === byKind.mcp.count ? '—' : fmtFor(byKind[k], app)}</td>{parts && <td>{measured(parts[k])}</td>}</tr>
          )}
          {parts && ([
            [tr('Connettori e server dell’app', 'Connectors and app servers'), parts.connectors],
            [tr('Memoria', 'Memory'), parts.memory],
            ['Hook', parts.hooks],
            [tr('Prompt e strumenti integrati', 'System prompt and built-in tools'), parts.base],
            [tr('Primo messaggio', 'First message'), parts.message]
          ] as const).filter(([, n]) => n > 0).map(([name, n]) => <tr key={name}><td>{name}</td><td /><td>—</td><td>{measured(n)}</td></tr>)}
          {parts && <tr className="sum"><td>{tr('Totale', 'Total')}</td><td /><td>{fmtFor(total, app)}</td><td>{fmtTokens(real.tokens)}</td></tr>}
        </tbody>
      </table>
      <p>{mcpOnDemand.openai > 0
        ? tr(`La stima include istruzioni, nomi e descrizioni delle skill, nomi e istruzioni dei server MCP misurati. Gli schemi degli strumenti (${fmtFor(mcpOnDemand, app)} token) arrivano solo quando servono e restano fuori.`, `Includes instructions, skill names and descriptions, and the names and instructions of measured MCP servers. Tool schemas (${fmtFor(mcpOnDemand, app)} tokens) load only when needed and are left out.`)
        : tr('La stima include istruzioni, nomi e descrizioni delle skill e strumenti MCP misurati.', 'Includes instructions, skill names and descriptions, and measured MCP tools.')}{' '}
        {tr('I filtri di ricerca non cambiano il totale.', 'Search filters do not change the total.')}</p>
      {real && <p>
        <strong>{tr('Misurato', 'Measured')} · {fmtTokens(real.tokens)} {tr('token', 'tokens')}</strong><br />
        {tr(`Prima richiesta ${real.sessions === 1 ? 'dell’unica sessione recente' : `della sessione tipica fra le ultime ${real.sessions}`}${repo ? ' di questo progetto' : ', in qualunque progetto'}. La stima conta solo ciò che configuri qui: istruzioni, skill e server MCP.`,
          `First request of the ${real.sessions === 1 ? 'only recent session' : `typical session among the last ${real.sessions}`}${repo ? ' in this project' : ', in any project'}. The estimate only counts what you configure here: instructions, skills and MCP servers.`)}
        {real.cached > 0 && ' ' + tr(`Durante quelle sessioni il ${Math.round(real.cached * 100)}% dei token in ingresso è stato riletto dalla cache, a costo ridotto.`, `During those sessions ${Math.round(real.cached * 100)}% of input tokens were re-read from the cache, at a reduced cost.`)}
      </p>}
      {!!pending && <p className="warn-text">{pending}</p>}
      {!!doubleLoaded.length && <div>
        <p>{tr('Skill in più cartelle', 'Skills in multiple folders')} · {doubleLoaded.join(', ')}</p>
        <AskButton onAsk={() => { panel.current?.hidePopover(); ctx.ask(askDoubleLoaded(inv, app, doubleLoaded)) }} label={tr('Chiedi a Poly come verificare', 'Ask Poly how to check')} />
      </div>}
      <div className="row">
        <button className="btn small" onClick={() => ctx.goto('probe')}>{tr('Verifica skill', 'Check skills')}</button>
        <button className="btn small" onClick={() => ctx.goto('mcp')}>{tr('Verifica MCP', 'Check MCP')}</button>
      </div>
    </div>
  </>
}

export function useSyncStatus(inv: Inventory) {
  const [status, setStatus] = useState<SyncStatus>()
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    let current = true
    const update = (s: SyncStatus) => { setStatus(s); setFailed(false) }
    const off = window.api.onSyncStatus(s => { current = false; update(s) })
    window.api.getSyncStatus().then(s => { if (current) update(s) }, () => { if (current) setFailed(true) })
    return () => { current = false; off() }
  }, [inv, retry])
  return { status, failed, retry: () => { setFailed(false); setRetry(retry + 1) } }
}

/** Skill e hook per un progetto solo: la strada di tutti i giorni è l'archivio, questa resta a portata di mano. */
function ProjectBridge({ project, routes, busy, preview }: { project: ProjectInfo; routes: BridgeTarget[]; busy: boolean; preview: Props['preview'] }) {
  const panel = useRef<HTMLDivElement>(null)
  const stale = project.staleByTarget
  const review = routes.reduce((sum, id) => sum + (stale?.[id] ?? 0), 0)
  const title = tr('Solo in questo progetto', 'Only in this project')
  const open = (target: BridgeTarget, remove: boolean) => {
    panel.current?.hidePopover()
    preview(() => window.api.planReferences(project.path, remove, target))
  }
  return <>
    <button className="btn" style={{ anchorName: '--project-bridge' }} popoverTarget="project-bridge">
      {title}{review > 0 && <span className="warn-text"> · {review} {tr('da verificare', 'to review')}</span>} <SetIcon icon="down" />
    </button>
    <div ref={panel} id="project-bridge" className="agent-context project-bridge" style={{ positionAnchor: '--project-bridge' }} popover="auto" role="region" aria-label={title}>
      <h3>Poly Bridge · {project.name}</h3>
      <p>{tr('Per dare una skill a tutti gli agenti trascinala nell’archivio. Qui colleghi skill e hook dei plugin solo a questo progetto.', 'To give a skill to every agent, drag it to the library. Here you link skills and plugin hooks to this project only.')}</p>
      <ul>
        {routes.map(id => <li key={id}>
          <span>{BRIDGE_ROUTES[id]}{!!stale?.[id] && <small className="warn-text">{stale[id]} {tr('da verificare', 'to review')}</small>}</span>
          <button className="btn small" disabled={busy} aria-label={tr('Collega', 'Link') + ' · ' + BRIDGE_ROUTES[id]} onClick={() => open(id, false)}>{tr('Collega…', 'Link…')}</button>
          <button className="btn small ghost" disabled={busy} aria-label={tr('Scollega', 'Unlink') + ' · ' + BRIDGE_ROUTES[id]} onClick={() => open(id, true)}>{tr('Scollega…', 'Unlink…')}</button>
        </li>)}
      </ul>
    </div>
  </>
}

/** Un plugin che ogni agente installa per conto suo: dove c'è, che versione ha e cosa porta. */
function PluginInfo({ p }: { p: Package }) {
  const { agents, notes, state } = p.plugin!
  const parts = (kind: 'skill' | 'mcp') => [...new Set(p.entries.filter(e => e.inst.kind === kind).map(e => e.inst.name))].sort()
  const list = (title: string, names: string[]) => !!names.length && <p>{title} ({names.length}) · {names.join(', ')}</p>
  return <>
    <p>{tr('Ogni agente installa il suo dal marketplace e se lo aggiorna. Poly non ne tiene copie.', 'Each agent installs its own from the marketplace and keeps it updated. Poly keeps no copies.')}</p>
    <p>{agents.map(a => <span key={a.app} className={a.installed && a.enabled ? undefined : 'warn-text'}>{label(a.app)} {a.installed ? a.enabled ? a.version ?? tr('installato', 'installed') : tr('spento', 'off') : tr('manca', 'missing')}{a !== agents.at(-1) && ' · '}</span>)}
      {state === 'versions' && ' ' + tr('Versioni diverse: ogni agente aggiorna la sua.', 'Different versions: each agent updates its own.')}</p>
    {notes.map(n => <p key={n}>{n}</p>)}
    {list('Skill', parts('skill'))}{list(tr('Server MCP', 'MCP servers'), parts('mcp'))}
  </>
}

export function InventorySets({ inv, ctx, busy, preview, repo, setRepo }: Props) {
  const project = inv.projects.find(p => p.path === repo)
  const [query, setQuery] = useState('')
  const routes = (Object.keys(BRIDGE_ROUTES) as BridgeTarget[]).filter(t => bridgeAvailable(t, ctx.settings.hiddenTools) && (t !== 'opencode' || presentApps(inv).includes(t)))
  const [kind, setKind] = useState('')
  const [active, setActive] = useState<string>()
  const [agent, setAgent] = useState<AppId>()
  const [drag, setDrag] = useState<Package>()
  const [over, setOver] = useState(false)
  const agents = useRef<HTMLDivElement>(null)
  const [scroll, setScroll] = useState({ left: false, right: false })
  const { status, failed, retry } = useSyncStatus(inv)
  const data = useMemo(() => status && inventorySets(inv, ctx.profiles, status, repo), [inv, ctx.profiles, status, repo])
  const filter = query.trim().toLowerCase()
  const matches = (p: Package) => (!kind || p.kind === kind || (!!p.plugin && p.entries.some(({ inst }) => inst.kind === kind))) && (p.name.toLowerCase().includes(filter) ||
    p.managed?.mirror?.source.toLowerCase().includes(filter) || p.entries.some(({ inst }) => inst.name.toLowerCase().includes(filter) || inst.source?.toLowerCase().includes(filter)))
  const library = data?.library.filter(matches) ?? []
  const columns = data?.columns.map(c => ({
    ...c, packages: c.packages.filter(matches), enabled: library.filter(p => c.active.has(p.key)).length,
    orca: library.filter(p => c.viaOrca.has(p.key) && !c.active.has(p.key)).length
  })) ?? []
  const maxTokens = Math.max(1, ...columns.map(c => tokensFor(c.budget.total, c.app)!.n))
  const focus = library.length ? columns.find(c => c.app === agent) : undefined
  // Show exceptions first, including disabled packages. Keep the denominator in sync with the filters.
  const ordered = focus ? [...library].sort((a, b) => Number(focus.active.has(a.key)) - Number(focus.active.has(b.key))) : library
  const visibility = !library.length ? null
    : columns.every(c => c.enabled === library.length) ? tr('Visibili a tutti gli agenti', 'Visible to all agents')
    : columns.every(c => !c.enabled) ? tr('Nessun pacchetto attivo qui', 'No active packages here')
    : library.every(p => !p.entries.length || columns.every(c => c.active.has(p.key)))
      ? tr('I pacchetti attivi sono visibili a tutti gli agenti', 'Active packages are visible to all agents')
      : tr('La visibilità varia per agente', 'Visibility varies by agent')
  // Nelle colonne di Orca «collegati» sono quelli verificati da Poly: gli altri con lo stesso nome li ha portati Orca.
  const summary = ({ app, enabled: n, orca }: (typeof columns)[number]) => app !== 'orca-claude' && app !== 'orca-codex'
    ? tr(`${n} ${n === 1 ? 'attivo' : 'attivi'} su ${library.length}`, `${n} of ${library.length} active`)
    : tr(`${n} ${n === 1 ? 'collegato' : 'collegati'} su ${library.length}`, `${n} of ${library.length} linked`) +
      (orca ? tr(` · ${orca} ${orca === 1 ? 'attivo' : 'attivi'} tramite Orca`, ` · ${orca} active via Orca`) : '')
  const selected = [...library, ...columns.flatMap(c => c.packages)].find(p => p.key === active)
  const isReference = (p: Package) => p.key.startsWith('reference:')
  const mirrored = library.filter(p => p.managed?.mirror || isReference(p)).length
  const canAdopt = (p: Package) => !p.managed && !p.plugin && !isReference(p) && !p.reason && !busy && !status?.busy && !status?.error
  function adopt(p: Package, all = [p]) {
    if (!canAdopt(p)) return
    const [{ app, inst }] = p.entries
    preview(() => window.api.planShare(app, all.length > 1 ? all.map(x => x.entries[0].inst.id) : inst.id, repo))
  }
  /** Portare in archivio una parte di un plugin che esiste anche per l'altro agente: vale il plugin intero. */
  const pluginGesture = (p: Package) => {
    const { inst, app } = p.entries[0]
    const other = label(app === 'claude' ? 'codex' : 'claude')
    return { name: pluginOf(inst)?.split('@')[0] ?? p.name, other, both: inst.support?.status === 'installed' }
  }
  /** Le altre skill della stessa fonte che possono andare in mirroring con questa. */
  const siblings = (p: Package) => p.route === 'mirror' && !isReference(p)
    ? data?.columns.find(c => c.app === p.entries[0].app)?.packages.filter(x => x.route === 'mirror' && x.entries[0].inst.source === p.entries[0].inst.source && canAdopt(x)) ?? [] : []
  /** Chi riceve una skill in mirroring, oltre all'agente che ce l'ha già: chi legge la cartella dove Poly la collega. */
  const reach = (from: string) => {
    const readers = inv.locations.filter(l => from === 'claude' ? l.id === 'user:agents:skills' : l.id.startsWith('user:claude:skills:')).flatMap(l => l.consumers)
    return (data?.columns ?? []).map(c => c.app).filter(a => readers.includes(a) || a === (from === 'claude' ? 'codex' : 'claude') || (from === 'codex' && a === 'orca-claude')).map(label).join(', ')
  }
  /** Collegamenti di Poly Bridge a questa skill nel progetto scelto, uno per destinazione. */
  const bridged = (p: Package) => routes.filter(t => isReference(p) && inv.instances.some(i => i.referenceTo === p.key.slice(10) && !i.mirror &&
    inv.locations.some(l => l.id === i.locationId && l.project === repo && l.consumers[0] === t)))
  const del = useDelete(preview, busy || !!status?.busy)
  /** Dalla scheda dell'archivio si elimina ovunque, da quella di un agente solo ciò che carica lui. Un collegamento di Poly Bridge si scollega. */
  const deletable = (p: Package): Deletable => {
    const key = p.kind === 'instructions' || isReference(p) ? undefined : p.managed?.key ?? p.plugin?.key
    const ids = [...new Set(p.entries.map(e => e.inst.id))]
    return key ? { name: p.name, req: { key }, offer: deleteOffer(inv, [], true) }
      : { name: p.name, req: { instances: ids }, offer: p.managed || isReference(p) ? undefined : deleteOffer(inv, ids) }
  }
  const { setFocus } = ctx
  useEffect(() => {
    setFocus([repo ?? tr('Nuovo progetto', 'New project'), selected?.name].filter(Boolean).join(' · '))
  }, [repo, selected, setFocus])
  useEffect(() => { setActive(undefined); setDrag(undefined); setOver(false) }, [repo, inv])
  useEffect(() => { setAgent(undefined) }, [repo, query, kind])
  const info = useRef<HTMLDivElement>(null)
  useEffect(() => { info.current?.scrollIntoView({ block: 'nearest' }) }, [selected?.key])
  const central = useRef<HTMLDivElement>(null)
  useEffect(() => { central.current?.scrollTo(0, 0) }, [focus?.app, repo, query, kind])
  const missing = !!repo && !project
  useEffect(() => {
    const el = agents.current
    if (!el) return
    const update = () => setScroll({ left: el.scrollLeft > 1, right: el.scrollLeft + el.clientWidth < el.scrollWidth - 1 })
    const observer = new ResizeObserver(update)
    observer.observe(el)
    el.addEventListener('scroll', update)
    return () => { observer.disconnect(); el.removeEventListener('scroll', update) }
  }, [columns.length, missing])
  function move(direction: number) {
    const el = agents.current
    if (el) el.scrollBy({ left: direction * (el.clientWidth - 20) })
  }
  function tile(p: Package) {
    const issue = p.shadow || p.differs || p.plugin?.state === 'missing' || p.plugin?.state === 'off' || p.managed?.ssotMissing || p.managed?.targets.some(t => t.state !== 'ok')
    const mirror = p.managed?.mirror
    const linked = isReference(p)
    const from = p.managed || linked ? undefined : installedFrom(p.entries[0]?.inst)
    const origin = p.managed || p.plugin || linked ? techniqueText(p) + (mirror && mirror.label !== label(mirror.from) ? ` · ${mirror.label}` : '')
      : from ?? (p.entries[0]?.inst.source === 'poly-reference' ? 'Poly Bridge' : undefined)
    const look = p.plugin ? 'everywhere' : mirror || linked ? 'mirror' : p.native ? 'native' : from ? 'installed' : 'local'
    const hint = !canAdopt(p) ? undefined : p.route === 'mirror' ? tr('Trascina in archivio: resta dov’è e va in mirroring', 'Drag to the library: it stays where it is and gets mirrored')
      : p.route === 'install' ? (({ name, other, both }) => both ? tr(`Trascina in archivio: ${name} è già su Claude e Codex, Poly se lo segna`, `Drag to the library: ${name} is already on Claude and Codex, Poly records it`)
        : tr(`Trascina in archivio: ${name} si installa anche in ${other}, dopo l’anteprima`, `Drag to the library: ${name} gets installed in ${other} too, after a preview`))(pluginGesture(p))
      : p.route === 'project' ? tr('Trascina in archivio: si collega solo in questo progetto', 'Drag to the library: it is linked in this project only')
      : tr('Trascina in archivio: i file si spostano lì', 'Drag to the library: its files move there')
    const file = p.kind === 'instructions' && !p.managed ? p.entries[0] : undefined
    const scope = file && (file.loc.level === 'project' ? tr('Progetto', 'Project') : file.loc.level === 'machine' ? tr('Macchina', 'Machine') : tr('Utente', 'User'))
    const description = file?.inst.path ?? p.entries[0]?.inst.description
    const names = [...new Set(p.entries.map(e => label(e.app)))].join(', ')
    const count = new Set(p.entries.map(e => e.app)).size
    const enabled = focus?.active.has(p.key)
    const viaOrca = !enabled && focus?.viaOrca.has(p.key)
    const state = !p.managed && !p.plugin && !linked ? undefined : focus
      ? enabled ? tr('Attivo', 'Active') : viaOrca ? tr('Tramite Orca', 'Via Orca') : tr('Non attivo', 'Inactive')
      : count ? tr(`${count} ${count === 1 ? 'agente' : 'agenti'}`, `${count} ${count === 1 ? 'agent' : 'agents'}`) : tr('Inattivo', 'Inactive')
    const d = deletable(p)
    return <div key={p.key} className="inv-item" onContextMenu={del.onContextMenu(d)}><button type="button" className={'inv-package ' + look} data-route={canAdopt(p) ? p.route ?? 'move' : undefined} draggable={canAdopt(p)}
      aria-label={[KIND_LABEL[p.kind], p.name, origin, scope, state, names, p.reason].filter(Boolean).join(' · ')}
      title={[p.name, origin, names, mirror?.problem, p.reason ?? hint, description].filter(Boolean).join('\n')}
      aria-pressed={p === selected}
      onClick={() => setActive(p === selected ? undefined : p.key)}
      onDragStart={e => {
        if (!canAdopt(p)) return e.preventDefault()
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData('application/x-polycontext', p.key)
        setDrag(p)
      }}
      onDragEnd={() => { setDrag(undefined); setOver(false) }}>
      <SetIcon icon={look === 'mirror' ? 'mirror' : p.kind} />
      <span className={filter ? 'match' : undefined}>{p.name}{file && <small>{scope}</small>}
        {origin && <small>{origin}</small>}
      </span>
      {issue && <i title={tr('Da verificare', 'Review needed')}><SetIcon icon="warning" /></i>}
      {p.managed || p.plugin || linked ? <small className={enabled === false && !viaOrca ? 'inv-inactive' : undefined}>{state}</small>
        : ['claude', 'codex'].includes(p.entries[0].app) && <SetIcon icon={p.reason ? 'lock' : p.route === 'mirror' ? 'mirror' : p.route === 'install' ? 'plugin' : 'drag'} />}
    </button>{del.trash(d)}</div>
  }
  return <section className="inv-sets">
    <div className="inv-tools">
      <ProjectPicker projects={inv.projects} selected={project} choose={setRepo} />
      {project?.isGit && !!routes.length && <ProjectBridge project={project} routes={routes} busy={busy || !!status?.busy} preview={preview} />}
      <label className="inv-search"><SetIcon icon="search" />
        <input type="search" placeholder={tr('Cerca nome o plugin…', 'Search name or plugin…')} aria-label={tr('Cerca nome o plugin', 'Search name or plugin')} value={query} onChange={e => setQuery(e.target.value)} />
      </label>
      <select value={kind} aria-label={tr('Tipo', 'Type')} onChange={e => setKind(e.target.value)}>
        <option value="">{tr('Tutti i tipi', 'All types')}</option>
        <option value="instructions">{KIND_LABEL.instructions}</option>
        <option value="skill">{tr('Solo skill', 'Skills only')}</option>
        <option value="mcp">{tr('Solo MCP', 'MCP only')}</option>
      </select>
    </div>
    {syncedWarnings(inv, filter).map(msg => <div key={msg} className="warn-text small">{msg}</div>)}
    {missing ? <p>{tr('Progetto non più disponibile. Scegli un progetto per continuare.', 'Project unavailable. Choose a project to continue.')}</p>
      : failed ? <button className="btn" onClick={retry}>{tr('Archivio non disponibile. Riprova', 'Library unavailable. Retry')}</button>
      : !status ? <p>{tr('Lettura archivio…', 'Reading library…')}</p> : <>
      <section id="inv-library" className={'inv-library' + (drag ? ' dragging' : '') + (over ? ' over' : '')}
        onDragOver={e => {
          if (drag) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; setOver(true) }
        }}
        onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false) }}
        onDrop={e => {
          e.preventDefault()
          if (drag && columns.some(c => c.packages.includes(drag))) adopt(drag)
          setDrag(undefined)
          setOver(false)
        }}>
        <header>
          <SetIcon icon="folder" /><h2>{tr('Archivio di Poly', 'Poly’s library')}</h2>
          <span>({library.length})</span>
          {mirrored > 0 && <span className="inv-key mirror" title={tr('Le skill in mirroring restano di chi le distribuisce. In archivio c’è un riferimento, che Poly aggiorna da solo.', 'Mirrored skills still belong to whoever distributes them. The library holds a reference that Poly keeps up to date.')}><SetIcon icon="mirror" />{mirrored} {tr('in mirroring', 'mirrored')}</span>}
          <div className="inv-visibility" aria-live="polite">
            {focus ? <button onClick={() => setAgent(undefined)} aria-label={tr('Mostra tutti gli agenti', 'Show all agents')} title={tr('Mostra tutti gli agenti', 'Show all agents')}>
              {label(focus.app)} · {summary(focus)} <SetIcon icon="close" />
            </button> : visibility}
          </div>
          <button disabled={!status.ssotExists} className="pathlink" title={status.ssotPath} onClick={() => void window.api.reveal(status.ssotPath)}>{status.ssotExists ? tr('Mostra cartella', 'Show folder') : tr('Da creare', 'Not created yet')}</button>
        </header>
        {status.error ? <div role="alert">{status.error}</div> :
          <div className="inv-central" ref={central}>
            {ordered.map(tile)}
            {!library.length && <div className="inv-empty">{kind === 'instructions' && !data?.library.some(p => p.kind === 'instructions')
              ? tr('Nessun file di istruzioni centralizzato.', 'No instruction files in the library.') : data?.library.length
              ? tr('Nessun risultato nell’archivio', 'No results in the library')
              : tr('Trascina qui una skill per darla a tutti gli agenti. Poly sposta i file locali, installa i plugin dove mancano e tiene in mirroring il resto.', 'Drag a skill here to give it to every agent. Poly moves local files, installs plugins where they are missing and mirrors the rest.')}</div>}
          </div>}
        {drag && <div className="inv-drop"><SetIcon icon={drag.route === 'mirror' ? 'mirror' : drag.route === 'install' ? 'plugin' : 'folder'} /><div>
          <b>{drag.route === 'install' ? pluginGesture(drag).name : drag.name}</b> · {drag.route === 'install' ? pluginGesture(drag).both ? tr('Rilascia per tenerlo su Claude e Codex', 'Drop to keep it on Claude and Codex') : tr(`Rilascia per installarlo anche in ${pluginGesture(drag).other}`, `Drop to install it in ${pluginGesture(drag).other} too`)
            : drag.route === 'mirror' ? tr('Rilascia per metterla in mirroring', 'Drop to mirror it')
            : drag.route === 'project' ? tr('Rilascia per collegarla in questo progetto', 'Drop to link it in this project') : tr('Rilascia per spostarlo in archivio', 'Drop to move it to the library')}
          <div className="small">{drag.route === 'mirror'
            ? tr(`Resta in ${label(drag.entries[0].app)}. Arriva subito anche a ${reach(drag.entries[0].app)}.`, `It stays in ${label(drag.entries[0].app)} and goes right away to ${reach(drag.entries[0].app)}.`)
            : drag.route === 'install' ? tr('Vale per il plugin intero. Prima vedi cosa contiene e cosa cambia.', 'It applies to the whole plugin. First you see what it contains and what changes.')
            : tr('Potrai verificare le modifiche prima di confermare.', 'Review changes before confirming.')}</div>
        </div></div>}
      </section>
      <PluginAlignments inv={inv} busy={busy || status.busy} preview={preview} />
      <div className="inv-agent-bar">
        <h2>{tr('Cosa ha ogni agente', 'What each agent has')}</h2>
        <span role="status">{busy ? tr('Preparo le modifiche…', 'Preparing changes…') : tr('Pacchetti specifici e token stimati a inizio sessione', 'Agent-specific packages and estimated tokens at session start')}</span>
        {(scroll.left || scroll.right) && <div className="row">
          <button className="btn small" disabled={!scroll.left} aria-label={tr('Agenti precedenti', 'Previous agents')} onClick={() => move(-1)}><SetIcon icon="prev" /></button>
          <button className="btn small" disabled={!scroll.right} aria-label={tr('Agenti successivi', 'Next agents')} onClick={() => move(1)}><SetIcon icon="next" /></button>
        </div>}
      </div>
      <div className="inv-agents" ref={agents}>
        {columns.map((column) => {
          const { app, packages, budget } = column
          const natives = packages.filter(p => p.native)
          const installed = packages.filter(p => !p.native && installedFrom(p.entries[0]?.inst))
          const local = packages.filter(p => !p.native && !installedFrom(p.entries[0]?.inst))
          const tokens = (list: Package[]) => list.reduce((sum, p) => sum + (tokensFor(p.entries[0]?.weight, app)?.n ?? 0), 0).toLocaleString()
          return <section key={app} className={'inv-agent ' + app} aria-label={APP_LABELS[app]}>
            <header><h3>{label(app)}</h3>
              {app !== 'claude' && app !== 'codex' && <i title={isMcpToolApp(app) ? tr('Sola lettura. Le skill dell’archivio arrivano qui da sole, i server MCP si aggiungono da Elementi.', 'Read-only. Library skills reach it on their own, MCP servers are added from Items.') : tr('Sola lettura', 'Read-only')}><SetIcon icon="lock" /></i>}
              <span title={tr('Elementi nella colonna', 'Items in this column')}>{packages.length}</span>
            </header>
            <AgentBudget ctx={ctx} inv={inv} repo={repo} budget={budget} max={maxTokens} />
            {!!library.length && <button className="inv-agent-note" aria-pressed={focus?.app === app} aria-controls="inv-library"
              onClick={() => setAgent(focus?.app === app ? undefined : app)}
              title={[tr(`Vedi quali pacchetti di Poly sono attivi in ${label(app)}`, `See which Poly packages are active in ${label(app)}`),
                budget.account && tr('Profilo con più token', 'Largest profile')].filter(Boolean).join('\n')}>
              {tr('Da Poly', 'From Poly')} · {summary(column)} <SetIcon icon="prev" />
            </button>}
            <div className="inv-packages" key={query + kind + repo}>
              {!!natives.length && <details className="inv-group native" open={!!filter}>
                <summary>{tr('Nativi', 'Native')} ({natives.length}) · {tokens(natives)} {tr('token', 'tokens')}</summary>
                {natives.map(tile)}
              </details>}
              {!!local.length && <details className="inv-group" open>
                <summary title={tr('File tuoi: in archivio si spostano', 'Your own files: they move to the library')}>{tr('Locali', 'Local')} ({local.length}) · {tokens(local)} {tr('token', 'tokens')}</summary>
                {local.map(tile)}
              </details>}
              {!!installed.length && <details className="inv-group installed" open>
                <summary title={tr('Da plugin e claude.ai: in archivio il plugin si installa su ogni agente, o le skill vanno in mirroring', 'From plugins and claude.ai: the library installs the plugin on every agent, or mirrors the skills')}>{tr('Installati', 'Installed')} ({installed.length}) · {tokens(installed)} {tr('token', 'tokens')}</summary>
                {installed.map(tile)}
              </details>}
              {!packages.length && <div className="inv-empty">{tr('Nessun elemento', 'No items')}</div>}
            </div>
          </section>
        })}
      </div>
      {selected ? <div ref={info} key={selected.key} className="inv-info" aria-live="polite">
        <div className="row">
          <b>{selected.name}</b>
          {canAdopt(selected) && <button className="btn primary small" onClick={() => adopt(selected)}>{selected.route === 'mirror' ? tr('Porta in archivio', 'Add to library')
            : selected.route === 'install' ? pluginGesture(selected).both ? tr('Porta in archivio…', 'Add to library…') : tr(`Installa anche in ${pluginGesture(selected).other}…`, `Install in ${pluginGesture(selected).other} too…`)
            : selected.route === 'project' ? tr('Collega in questo progetto…', 'Link in this project…') : tr('Sposta in Poly…', 'Move to Poly…')}</button>}
          {canAdopt(selected) && siblings(selected).length > 1 && <button className="btn small" onClick={() => adopt(selected, siblings(selected))}>
            {tr(`Tutte le ${siblings(selected).length} skill di ${installedFrom(selected.entries[0].inst)}`, `All ${siblings(selected).length} skills from ${installedFrom(selected.entries[0].inst)}`)}</button>}
          {selected.managed?.mirror && <button className="btn small" disabled={busy || status.busy} onClick={() => preview(() => window.api.planUnmanage([selected.key]))}>{tr('Togli dall’archivio', 'Remove from library')}</button>}
          {selected.plugin && <>
            {selected.plugin.state === 'missing' && <button className="btn primary small" disabled={busy || status.busy} onClick={() => preview(() => window.api.planPlugin(selected.plugin!.id))}>{tr('Installa dove manca…', 'Install where missing…')}</button>}
            <button className="btn small" disabled={busy || status.busy} onClick={() => preview(() => window.api.planUnmanage([selected.key]))}>{tr('Smetti di gestire…', 'Stop managing…')}</button>
          </>}
          {repo && bridged(selected).map(t => <button key={t} className="btn small" disabled={busy || status.busy}
            onClick={() => preview(() => window.api.planReferences(repo, true, t, [selected.name], [selected.key.slice(10)]))}>{tr('Scollega…', 'Unlink…')} {BRIDGE_ROUTES[t]}</button>)}
          {del.action(deletable(selected))}
          <button className="btn small" aria-label={tr('Chiudi', 'Close')} onClick={() => setActive(undefined)}><SetIcon icon="close" /></button>
        </div>
        {!selected.plugin && <NativeAction ctx={ctx} entity={inv.entities.find(e => e.instanceIds.includes(selected.entries[0]?.inst.id))} />}
        {selected.shadow && <p className="warn-text">{tr('Una copia personale può coprire la versione nativa.', 'A user copy can shadow the native version.')}</p>}
        {selected.reason && <p>{selected.reason}</p>}
        {canAdopt(selected) && selected.route === 'mirror' && <p>{tr(`Resta in ${label(selected.entries[0].app)}, che continua ad aggiornarla. In archivio va un riferimento e la skill arriva anche a ${reach(selected.entries[0].app)}.`,
          `It stays in ${label(selected.entries[0].app)}, which keeps updating it. The library gets a reference and the skill also reaches ${reach(selected.entries[0].app)}.`)}</p>}
        {canAdopt(selected) && selected.route === 'install' && <p>{pluginGesture(selected).both
          ? tr(`Fa parte di ${pluginGesture(selected).name}, già installato su Claude e Codex: in archivio va la voce, senza copie.`, `It is part of ${pluginGesture(selected).name}, already installed on Claude and Codex: the library gets the entry, with no copies.`)
          : tr(`Fa parte di ${pluginGesture(selected).name}, che si può installare anche in ${pluginGesture(selected).other}: ogni agente usa e aggiorna il suo.`, `It is part of ${pluginGesture(selected).name}, which can be installed in ${pluginGesture(selected).other} too: each agent uses and updates its own.`)}</p>}
        {selected.plugin && <PluginInfo p={selected} />}
        {isReference(selected) && <p>{tr('Collegata da Poly Bridge solo in questo progetto. L’originale resta dov’è.', 'Linked by Poly Bridge in this project only. The original stays where it is.')}</p>}
        {selected.managed?.mirror && <p>
          {tr(`In mirroring da ${selected.managed.mirror.label}: l’originale resta in ${label(selected.managed.mirror.from)} e Poly aggiorna il riferimento da solo.`, `Mirrored from ${selected.managed.mirror.label}: the original stays in ${label(selected.managed.mirror.from)} and Poly updates the reference on its own.`)}
          {selected.managed.mirror.path && <> <button className="pathlink" onClick={() => void window.api.reveal(selected.managed!.mirror!.path!)}>{selected.managed.mirror.path}</button></>}
          {selected.managed.mirror.problem ? <span className="warn-text"> {tr('Mirroring fermo', 'Mirroring paused')}: {selected.managed.mirror.problem}.</span> : selected.managed.mirror.note && <span> {selected.managed.mirror.note}</span>}
        </p>}
        {selected.differs && <p className="warn-text">{tr('Stesso nome, contenuti diversi. Confronta le versioni in Elementi.', 'Same name, different content. Compare versions in Items.')}</p>}
        {selected.managed && <>
          {!selected.managed.mirror && <p>{tr('Custodito da Poly: i file stanno in archivio e gli agenti li leggono da lì.', 'Kept by Poly: the files are in the library and the agents read them from there.')}</p>}
          <button className="pathlink" disabled={selected.managed.ssotMissing} onClick={() => void window.api.reveal(selected.managed!.ssotPath)}>{selected.managed.ssotPath}</button>
          {(selected.managed.ssotMissing || selected.managed.targets.some(t => t.state !== 'ok')) &&
            <button className="btn small" onClick={() => ctx.goto('sync')}>{tr('Verifica in Elementi → Archivio e backup', 'Review in Items → Library and backups')}</button>}
          <p>{selected.entries.length ? tr('Attivo in ', 'Active in ') + [...new Set(selected.entries.map(e => label(e.app)))].join(', ') : tr('Nessun agente lo carica qui.', 'No agent loads it here.')}</p>
          {selected.managed.default === 'off' && <p>{tr('Disattivato per impostazione predefinita. Puoi attivarlo per singoli progetti.', 'Off by default. You can enable it for individual projects.')}</p>}
        </>}
        {((!selected.managed && !selected.plugin) || selected.kind === 'instructions') && selected.entries.map(({ inst, loc, app, weight }) =>
          <div key={app + inst.id}><strong>{label(app)}</strong> · {weight ? fmtFor(weight, app) + tr(' token', ' tokens') : tr('da misurare', 'unmeasured')} · {loc.level === 'project' ? tr('Progetto', 'Project') : loc.label} · <button className="pathlink" onClick={() => void window.api.reveal(inst.path)}>{inst.path}</button>
            {inst.imports?.map(path => <div key={path}>{tr('Importa', 'Imports')} · <button className="pathlink" onClick={() => void window.api.reveal(path)}>{path}</button></div>)}
          </div>)}
        {selected.kind === 'instructions' && !selected.managed && selected.entries.some(e => e.loc.level === 'user' && !e.loc.readonly && ['claude', 'codex'].includes(e.app)) &&
          <button className="btn small" onClick={() => ctx.goto('sync')}>{tr('Apri Elementi → Archivio e backup', 'Open Items → Library and backups')}</button>}
        {!selected.plugin && selected.entries[0]?.inst.description && <p>{selected.entries[0].inst.description}</p>}
      </div> : <div className="inv-foot small">
        {kind === 'instructions' ? tr('Seleziona un file per vedere percorso e import.', 'Select a file to see its path and imports.') : <>
          <span className="inv-key local"><i />{project ? tr('Locale: trascinandola si sposta in archivio, attiva solo in questo progetto', 'Local: dragging moves it to the library, enabled only in this project') : tr('Locale: trascinandola si sposta in archivio, dopo l’anteprima', 'Local: dragging moves it to the library, after a preview')}</span>
          <span className="inv-key installed"><i />{tr('Installata: resta dov’è. In archivio il plugin si installa su ogni agente, o va in mirroring', 'Installed: it stays where it is. The library installs the plugin on every agent, or mirrors it')}</span>
          <span className="inv-key everywhere"><i />{tr('Su ogni agente: ognuno installa e aggiorna il suo plugin, in archivio c’è la voce', 'On every agent: each installs and updates its own plugin, the library holds the entry')}</span>
          <span className="inv-key mirror"><i />{tr('In mirroring: in archivio c’è un riferimento, aggiornato da solo', 'Mirrored: the library holds a reference, updated on its own')}</span>
        </>}
      </div>}
    </>}
  </section>
}
