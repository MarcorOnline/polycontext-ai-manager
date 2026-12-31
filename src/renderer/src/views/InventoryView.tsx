import { NativeAction } from './NativeAction'
import { Fragment, useEffect, useMemo, useState } from 'react'
import { tr } from '@shared/i18n'
import { APP_LABELS, bridgeAvailable, isMcpToolApp, isToolTarget, presentApps, TARGET_APP_NAMES, targetApp, TOOL_TARGETS, type AppId, type Entity, type Instance, type Inventory, type ItemKind, type Level, type Location } from '@shared/types'
import type { Ctx } from '../App'
import { useInventoryPlan } from './useInventoryPlan'
import { activeText, claudePluginState, claudePluginStates, entityCopies, entityWeight, fmtTokens, instanceWeight, instMap, isLoaded, KIND_LABEL, locMap, mcpSchemas, mcpUseCounts, mcpUseOf, reasonText, relTime, shadowText, skillUseCounts, STATUS_LABEL, toolSearchMode, usageName } from '../lib/model'
import { Connectors } from './ClaudeMcpStatus'
import { AskButton } from '../copilot/AskButton'
import { askEntity, askStatus } from '../copilot/prompts'
import { pluginOf, pluginText, projectExceptions, shareRoute, syncedWarnings } from '@shared/inventorySets'
import { ProjectPicker, SetIcon, useSyncStatus } from './InventorySets'
import './inventory.css'

/** Filtro di stato per le segnalazioni che l'utente ha scelto di ignorare. */
const IGNORED = 'ignored'
const errorText = (e: unknown) => (e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
const isReport = (e: Entity) => e.status === 'divergent' || e.status === 'duplicate'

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
  const { status: sync, failed, retry } = useSyncStatus(inv)
  const [repo, setRepo] = useState<string>()
  const [managedOnly, setManagedOnly] = useState(false)
  const project = inv.projects.find(p => p.path === repo)
  const busy = action.busy || !sync || sync.busy || !!sync.error || failed
  const managed = new Map(sync?.items.filter(i => i.kind !== 'instructions').map(i => [i.key.toLowerCase(), i]))
  /** Plugin che in archivio è voluto su ogni agente. */
  const wanted = (e: Entity) => (e.kind === 'plugin' ? sync?.plugins?.find(p => p.id === e.name) : undefined)
  const entities = [...inv.entities]
  const known = new Set(entities.map(e => e.key))
  for (const [key, i] of managed) {
    if (!known.has(key)) entities.push({ key, kind: i.kind, name: i.name, apps: [], instanceIds: [], status: 'ok' })
  }
  const query = q.trim().toLowerCase()
  const warnings = syncedWarnings(inv, query)
  const rows = entities.filter((e) => {
    const item = managed.get(e.key)
    if (managedOnly && !item && !wanted(e)) return false
    if (kind && e.kind !== kind) return false
    if (status && (status === IGNORED ? !e.ignored : e.status !== status || e.ignored)) return false
    if (app && !e.apps.includes(app) && !item?.destinations?.some(t => targetApp(t) === app)) return false
    if (spreadOnly) {
      if (!isSpread(e, insts, locs)) return false
    } else if (level && !(item && level === 'user') && !levelsOf(e).has(level)) return false
    if (query && !e.name.toLowerCase().includes(query) && !e.instanceIds.some(id => insts.get(id)?.source?.toLowerCase().includes(query))) return false
    return true
  })

  const natives = rows.filter(e => e.native && !managed.has(e.key))
  const regular = rows.filter(e => !e.native || managed.has(e.key)).sort((a, b) => Number(managed.has(b.key)) - Number(managed.has(a.key)))
  // Poly Bridge collega solo ciò che Claude carica davvero: niente skill di un plugin @synced oscurato nel progetto scelto.
  const plugins = useMemo(() => claudePluginStates(inv, 'claude', repo), [inv, repo])
  const cloud = inv.instances.filter(i => {
    const loc = locs.get(i.locationId)
    return i.synced && loc?.consumers.includes('claude') && !claudePluginState(plugins, i, loc)?.shadowedBy
  })
  const refs = inv.instances.filter(i => i.referenceTo && project && locs.get(i.locationId)?.project === project.path)
  const total = natives.reduce((sum, e) => sum + (e.kind === 'plugin' ? 0 : entityWeight(e, inv, ctx.profiles)?.openai ?? 0), 0)
  return (
    <div className="inventory">
      <InventoryOverview ctx={ctx} inv={inv} status={status} filterByStatus={value => {
        setStatus(value)
        setApp('')
        setLevel(value ? '' : 'user')
        setKind('')
        setQ('')
        setSpreadOnly(false)
        setManagedOnly(false)
        setOpen(undefined)
      }} />
      {action.ui}
      {action.busy && <div role="status" className="small">{tr('Preparazione del piano…', 'Preparing plan…')}</div>}
      <div className="filters">
        <input type="search" aria-label={tr('Cerca nome o plugin', 'Search name or plugin')} placeholder={tr('Cerca nome o plugin…', 'Search name or plugin…')} value={q} onChange={(e) => setQ(e.target.value)} />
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
          <option value={IGNORED}>{tr('Segnalazioni ignorate', 'Ignored reports')}</option>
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
        <label className="row small"><input type="checkbox" checked={managedOnly} onChange={e => setManagedOnly(e.target.checked)} />{tr('Gestiti da Poly', 'Managed by Poly')}</label>
        <span className="muted small">{tr(`${rows.length} elementi`, `${rows.length} ${rows.length === 1 ? 'item' : 'items'}`)}</span>
      </div>

      {warnings.map(msg => <div key={msg} className="warn-text small">{msg}</div>)}
      {failed && <button className="btn" onClick={retry}>{tr('Archivio non disponibile. Riprova', 'Library unavailable. Retry')}</button>}
      {sync?.error && <div role="alert">{sync.error}</div>}
      <div className="inv-tools distribution">
        <span className="dot-key"><i className="dist-dot" data-on="true" />{tr('Destinazione', 'Destination')}</span>
        <span className="dot-key"><i className="dist-dot" data-on="false" />{tr('Aggiungi', 'Add')}</span>
        <span className="dot-key"><SetIcon icon="lock" />{tr('Sorgente', 'Source')}</span>
        <span className="dot-key"><i className="observed" data-on="true" />{tr('Rilevato', 'Detected')}</span>
        <span>{tr('Nei progetti: vale per tutti, tranne quelli che scelgono diversamente', 'In projects: applies to all, except those that choose otherwise')}</span>
        <span className="bridge-picker">{tr('Collega in', 'Link in')}</span>
        <ProjectPicker placeholder={tr('Tutti i progetti', 'All projects')} projects={inv.projects} selected={project} choose={setRepo} />
      </div>
      {query && (!kind || kind === 'mcp') && !status && <Connectors inv={inv} query={query} />}
      <div className="inv-scroll">
      <table className="table inv-table">
        <thead>
          <tr>
            <th>{tr('Nome', 'Name')}</th>
            <th>{tr('Origine', 'Source')}</th>
            <th title={tr('In quali progetti è acceso. Vale per tutti, anche quelli nuovi, tranne quelli che scelgono diversamente', 'Which projects have it on. Applies to all of them, new ones included, except those that choose otherwise')}>{tr('Nei progetti', 'In projects')}</th>
            {apps.map((a) => (
              <th key={a} className="center" title={APP_LABELS[a]}>
                {APP_LABELS[a].replace(' Desktop', '').replace('GitHub ', '')}
              </th>
            ))}
            <th>{tr('Stato', 'Status')}</th>
            <th className="num">{tr('Token', 'Tokens')}</th>
            <th className="num" title={ctx.usage ? tr(`Sessioni di Claude, Orca e Codex che hanno usato la skill, o chiamato il server MCP, negli ultimi ${ctx.usage.days} giorni`, `Claude, Orca and Codex sessions that used the skill, or called the MCP server, in the last ${ctx.usage.days} days`) : tr('Lettura delle cronologie in corso…', 'Reading chat histories…')}>
              {tr('Usi', 'Uses')}
            </th>
            <th className="num">{tr('Copie', 'Copies')}</th>
          </tr>
        </thead>
        <tbody>
          {!!natives.length && !query && <tr><td colSpan={7 + apps.length}>
            <button className="btn small ghost" aria-expanded={showNative} onClick={() => setShowNative(!showNative)}>
              {showNative ? '▾' : '▸'} {tr('Nativi', 'Native')} ({natives.length}) · {fmtTokens(total)} {tr('token', 'tokens')}
            </button>
          </td></tr>}
          {[...(showNative && !query ? natives : []), ...regular.slice(0, 500), ...(query ? natives : [])].map((e) => {
            const w = entityWeight(e, inv, ctx.profiles)
            const isOpen = open === e.key
            const item = managed.get(e.key)
            const copies = e.instanceIds.map(id => insts.get(id)!)
            const everywhere = wanted(e)
            const source = e.kind === 'plugin' && e.name.endsWith('@synced')
            const skills = cloud.filter(i => source ? i.source === 'plugin:' + e.name : e.instanceIds.includes(i.id))
            const locked = !item && (source || skills.length > 0 || copies.some(i => i.source?.endsWith('@synced')))
            const user = copies.filter(i => {
              const loc = locs.get(i.locationId)
              return loc?.level === 'user' && !loc.readonly && !i.source?.startsWith('plugin:') && !i.native &&
                !i.requiredPlugin && i.source !== 'system' && i.source !== 'claude.ai'
            })
            const toggle = !locked && !item && (e.kind === 'plugin' || e.kind === 'skill') && user.length > 0
            const enabled = item ? item.default !== 'off' : user.some(i => i.enabled)
            const key = item?.key ?? e.kind + ':' + e.name
            const except = item || toggle ? projectExceptions(inv, sync, { key, kind: e.kind, name: e.name, managed: !!item }, enabled) : []
            const reach = enabled
              ? except.length ? tr(`Tutti tranne ${except.length}`, `All but ${except.length}`) : tr('Tutti', 'All')
              : except.length ? tr(`Solo ${except.length}`, `Only ${except.length}`) : tr('Nessuno', 'None')
            const follow = (item?.destinations ?? []).filter(isToolTarget).map(t => TOOL_TARGETS[t]).filter(a => apps.includes(a)).map(a => APP_LABELS[a])
            const exceptText = except.length ? (enabled ? tr('Spento in: ', 'Off in: ') : tr('Acceso in: ', 'On in: ')) + except.join(', ')
              + (follow.length ? tr(`. Seguono solo il valore generale: ${follow.join(', ')}.`, `. Only follow the general setting: ${follow.join(', ')}.`) : '') : ''
            const present = presentIn(e, insts, locs)
            // Skill distribuite da claude.ai o da un plugin e non ancora in archivio: si portano lì in mirroring, per tutti gli agenti.
            // Il nome non basta: un altro plugin può avere una skill omonima.
            const mirrors = skills.map(i => ({ i, m: managed.get('skill:' + i.name.toLowerCase()) })).filter(({ i, m }) => m?.mirror && m.mirror.source === i.source).map(({ m }) => m!)
            const shareable = (from: 'claude' | 'codex') => (e.kind === 'plugin' ? skills : copies)
              .filter(i => i.kind === 'skill' && isLoaded(i) && (!i.native || i.synced) && shareRoute(i) === 'mirror' && locs.get(i.locationId)?.consumers.includes(from) && !managed.has('skill:' + i.name.toLowerCase()))
            const scope = (on: boolean, app?: 'claude' | 'codex') => action.preview(() =>
              window.api.planScope((item || app ? [app] : (['claude', 'codex'] as const).filter(a => user.some(i => locs.get(i.locationId)?.consumers.includes(a))))
                .map(a => ({ key, value: on ? 'on' : 'off', app: a }))))
            return (
              <Fragment key={e.key}>
                <tr className={isOpen ? 'trow open' : 'trow'} onClick={() => setOpen(isOpen ? undefined : e.key)}>
                  <td className="name" title={e.kind === 'instructions' ? insts.get(e.instanceIds[0])?.path : e.name}>
                    <button className="inv-name" aria-expanded={isOpen}>
                      <SetIcon icon={isOpen ? 'down' : 'next'} /><span>{e.name}</span>
                    </button>
                  </td>
                  <td className="inv-origin">
                    <span className={`tag ${e.kind}`}>{KIND_LABEL[e.kind]}</span>
                    {everywhere ? <><strong>Poly</strong> · {pluginText(everywhere)}</> : item ? <><strong>Poly</strong>{item.mirror && tr(` · in mirroring da ${item.mirror.label}`, ` · mirrored from ${item.mirror.label}`)}</> : locked ? <span>{source ? 'claude.ai' : (skills[0] ?? copies.find(i => i.source?.startsWith('plugin:') && isLoaded(i)))?.source?.slice(7).split('@')[0] || 'claude.ai'}</span>
                      : <ScopeTags e={e} insts={insts} locs={locs} />}
                  </td>
                  <td onClick={ev => ev.stopPropagation()}>
                    {item || toggle ? <button className="default-switch" role="switch" aria-checked={enabled}
                      aria-label={e.name + ' · ' + tr('Nei progetti', 'In projects') + ' · ' + reach} disabled={busy || item?.ssotMissing}
                      title={[
                        enabled ? tr('Acceso in tutti i progetti, tranne quelli che lo spengono.', 'On in every project, except those that turn it off.')
                          : tr('Spento in tutti i progetti, tranne quelli che lo accendono.', 'Off in every project, except those that turn it on.'),
                        exceptText,
                        enabled ? tr('Premi per spegnerlo in tutti gli altri.', 'Click to turn it off in all the others.') : tr('Premi per accenderlo in tutti gli altri.', 'Click to turn it on in all the others.')
                      ].filter(Boolean).join('\n')}
                      onClick={() => scope(!enabled)}><i />{reach}</button>
                      : <span className="muted">{locked ? 'claude.ai' : '—'}</span>}
                  </td>
                  {apps.map(a => {
                    const active = e.apps.includes(a)
                    const shadow = copies.find(i => i.enabled && i.shadowedBy && locs.get(i.locationId)?.consumers.includes(a))?.shadowedBy
                    const off = shadow ? shadowText(shadow) : undefined
                    const label = e.name + ' · ' + APP_LABELS[a] + ' · '
                    const control = (on: boolean, text: string, run: () => void) =>
                      <button className="dist-dot" data-on={on} aria-pressed={on} title={text} aria-label={label + text}
                        disabled={busy} onClick={ev => { ev.stopPropagation(); run() }} />
                    let cell = <span className="observed" data-on={active} data-present={present.has(a)}
                      role="img" aria-label={label + (active ? tr('Attivo', 'Active') : off ?? (present.has(a) ? tr('Spento', 'Off') : tr('Assente', 'Absent')))}
                      title={active ? tr('Rilevato come attivo', 'Detected as active') : off ?? (present.has(a) ? tr('Presente ma spento', 'Present but off') : tr('Assente', 'Absent'))} />
                    if (item?.mirror?.from === a) {
                      const msg = tr(`Originale di ${item.mirror.label}, aggiornato da lì`, `Original from ${item.mirror.label}, updated there`)
                      cell = <span className={active ? 'check' : 'muted'} role="img" aria-label={label + msg} title={msg}><SetIcon icon="lock" /></span>
                    } else if (locked && a === 'claude' && !shadow) {
                      const msg = tr('Sorgente gestita su claude.ai', 'Source managed on claude.ai') + ' · ' + (active ? tr('attiva', 'active') : tr('spenta', 'off'))
                      cell = <span className={active ? 'check' : 'muted'} role="img" aria-label={label + msg} title={msg}><SetIcon icon="lock" /></span>
                    } else if (item && (a === 'claude' || a === 'codex' || (isMcpToolApp(a) && item.kind === 'mcp'))) {
                      const on = !!item.destinations?.some(t => targetApp(t) === a)
                      cell = control(on, on ? tr('Rimuovi destinazione', 'Remove destination') : tr('Aggiungi destinazione', 'Add destination'),
                        () => action.preview(() => window.api.planTarget(item.key, a, !on)))
                    } else if (skills.length && (a === 'codex' || a === 'opencode') && bridgeAvailable(a, ctx.settings.hiddenTools)) {
                      const linked = skills.filter(i => refs.some(r => r.referenceTo === i.id && locs.get(r.locationId)?.consumers[0] === a))
                      const on = project ? linked.length === skills.length : mirrors.length === skills.length
                      const chosen = skills.filter(i => on || !linked.includes(i))
                      const names = chosen.map(i => i.name)
                      const share = shareable('claude')
                      const msg = !project ? on ? tr('Togli dall’archivio', 'Remove from library')
                          : share.length ? tr('Porta in archivio in mirroring: la ricevono tutti gli agenti', 'Mirror in the library: every agent gets it') : tr('Scegli un progetto per collegarla solo lì', 'Choose a project to link it there only')
                        : (on ? tr('Scollega', 'Unlink') : tr('Collega', 'Link')) + ' · ' + names.join(', ') + ' · ' + project.name
                      cell = control(on, msg, () => {
                        if (!project && on) return action.preview(() => window.api.planUnmanage(mirrors.map(m => m.key)))
                        if (!project && share.length) return action.preview(() => window.api.planShare('claude', share.map(i => i.id)))
                        if (!project) {
                          document.querySelector<HTMLButtonElement>('.distribution .inv-picker button')?.click()
                          return
                        }
                        action.preview(() => window.api.planReferences(project.path, on, a, names, chosen.map(i => i.id)))
                      })
                    } else if (!locked && (a === 'claude' || a === 'codex')) {
                      const installed = user.find(i => locs.get(i.locationId)?.consumers.includes(a))
                      const other = a === 'claude' ? 'codex' : 'claude'
                      const origin = user.find(i => i.enabled && locs.get(i.locationId)?.consumers.includes(other))
                      const plugin = copies.find(i => isLoaded(i) && shareRoute(i) === 'install' && i.support?.status !== 'installed' && locs.get(i.locationId)?.consumers.includes(other))
                      if (toggle && installed) cell = control(installed.enabled, installed.enabled ? tr('Spegni', 'Turn off') : tr('Accendi', 'Turn on'), () => scope(!installed.enabled, a))
                      else if (!present.has(a) && plugin) {
                        const id = pluginOf(plugin)!
                        cell = control(false, tr(`Installa il plugin ${id.split('@')[0]} anche in ${TARGET_APP_NAMES[a]}`, `Install the ${id.split('@')[0]} plugin in ${TARGET_APP_NAMES[a]} too`), () => action.preview(() => window.api.planPlugin(id)))
                      } else if (!present.has(a) && origin && (e.kind === 'skill' || e.kind === 'mcp'))
                        cell = control(false, tr('Porta in Poly e condividi', 'Move to Poly and share'), () => action.preview(() => window.api.planShare(other, origin.id)))
                      else if (!present.has(a) && e.kind === 'skill' && shareable(other).length)
                        cell = control(false, tr('Porta in archivio in mirroring: la ricevono tutti gli agenti', 'Mirror in the library: every agent gets it'), () => action.preview(() => window.api.planShare(other, shareable(other)[0].id)))
                    }
                    return <td key={a} className="center">{cell}</td>
                  })}
                  <td>
                    <span className={`status ${e.ignored ? 'muted' : e.status}`} title={e.ignored && ignoredText(e.ignored)}>
                      {item?.ssotMissing || item?.targets.some(t => t.state !== 'ok') ? tr('Da verificare', 'Review') : STATUS_LABEL[e.status]}{e.ignored && ` · ${tr('ignorato', 'ignored')}`}
                    </span>
                  </td>
                  <td className="num">{w ? fmtTokens(w.openai) :e.kind === 'mcp' ? <span className="muted">{tr('da misurare', 'to measure')}</span> : '—'}</td>
                  <td className="num">
                    {e.kind !== 'skill' && e.kind !== 'mcp' ? '' : !ctx.usage ? <span className="muted">…</span> : e.kind === 'skill' ? <UseCell u={uses.get(usageName(e.name))} /> : ctx.usage.mcp ? <UseCell u={mcpUseOf(mcpUses, e.name, e.instanceIds.map((id) => insts.get(id)?.source).find((x) => x?.startsWith('plugin:')))} /> : ''}
                  </td>
                  <td className="num">{entityCopies(e, insts).length}</td>
                </tr>
                {isOpen && (
                  <tr className="detail">
                    <td colSpan={7 + apps.length}>
                      {item && <div className="row"><button className="pathlink" onClick={() => void window.api.reveal(item.ssotPath)}>{shortPath(item.ssotPath)}</button>
                        <button className="btn small" onClick={() => ctx.goto('sync')}>{tr('Archivio e backup', 'Library and backups')}</button></div>}
                      {exceptText && <p>{exceptText}</p>}
                      {item?.mirror?.problem && <p className="warn-text">{tr('Mirroring fermo', 'Mirroring paused')}: {item.mirror.problem}</p>}
                      {skills.length > 0 && !item && <p>{project ? tr('Con un progetto scelto, il collegamento vale solo lì. Per gli hook usa Agenti.', 'With a project selected, the link applies there only. Use Agents for hooks.')
                        : tr('Il pallino di Codex la porta in archivio in mirroring, per tutti gli agenti. Scegli un progetto per collegarla solo lì.', 'The Codex dot mirrors it in the library, for every agent. Choose a project to link it there only.')}</p>}
                      {!!copies.length && <NativeAction ctx={ctx} entity={e} />}
                      {!!copies.length && <table className="table inner">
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
                            const iw = instanceWeight(i, ctx.profiles, l.consumers[0], toolSearchMode(inv, l.consumers[0], l.project, l.account) === 'off')
                            const later = i.onDemandWeight ?? mcpSchemas(i, ctx.profiles)
                            return (
                              <tr key={id}>
                                <td>
                                  {l.label}
                                  {l.readonly && <span className="tag ro">{tr('sola lettura', 'read-only')}</span>}
                                  {i.override && <span className="tag" title={tr('Accende o spegne il server solo in questo progetto: non è una copia da confrontare', 'Turns the server on or off in this project only: not a copy to compare')}>override</span>}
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
                                  {i.mcp && !i.override && (
                                    <div className="muted small mono">
                                      {i.mcp.transport} · {i.mcp.url ?? [i.mcp.command, ...(i.mcp.args ?? [])].join(' ')}
                                    </div>
                                  )}
                                </td>
                                <td title={reasonText(i.disabledReason)}>{activeText(i)}</td>
                                <td className="num">{iw ? fmtTokens(iw.openai) : '—'}</td>
                                <td className="num">{later && later.openai !== iw?.openai ? fmtTokens(later.openai) : '—'}</td>
                                <td className="mono small">{i.override ? '—' : i.contentHash.slice(0, 8)}</td>
                              </tr>
                            )
                          })}
                        </tbody>
                      </table>}
                      {!locked && e.kind === 'plugin' && e.instanceIds.some((id) => insts.get(id)?.locationId.startsWith('user:claude:plugins:')) && (
                        <div className="row">
                          <button className="btn small ghost" disabled={action.busy} onClick={() => action.preview(() => window.api.planUninstall([{ id: e.name }]))}>
                            {tr('Disinstalla da Claude…', 'Uninstall from Claude…')}
                          </button>
                          <span className="muted small">{tr("Anteprima con un'operazione per installazione. Applicandola PolyContext esegue claude plugin uninstall, dopo il backup dei file che cambia.", 'Preview with one operation per install. When applied, PolyContext runs claude plugin uninstall after backing up the files it changes.')}</span>
                        </div>
                      )}
                      {e.ignored ? <IgnoredReport e={e} /> : isReport(e) && (
                        <div className="row">
                          <AskButton onAsk={() => ctx.ask(askEntity(inv, e))} label={tr('Chiedi a Poly di risolvere', 'Ask Poly to fix')} />
                          <span className="muted small">{e.status === 'divergent' ? tr('Confronta le copie e propone quale tenere.', 'Compares the copies and suggests which one to keep.') : tr('Valuta se portarlo nell’archivio e collegare le cartelle.', 'Checks whether to move it into the library and link the folders.')}</span>
                          <IgnoreReport e={e} />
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
      <p className="muted small">{tr('Colonna Token: o200k (Codex); per Claude vedi Agenti e Sonda → Server MCP.', 'Tokens column: o200k (Codex); for Claude see Agents and Probe → MCP servers.')}</p>
    </div>
  )
}

/** Scorciatoie sempre in vista: gli stati filtrano la lista sotto, dei più pesanti se ne vedono tre. */
function InventoryOverview({ ctx, inv, status, filterByStatus }: { ctx: Ctx; inv: Inventory; status: string; filterByStatus: (value: string) => void }) {
  const [all, setAll] = useState(false)
  const count = (s: string) => inv.entities.filter((e) => !e.ignored && e.status === s).length
  const ignored = inv.entities.filter((e) => e.ignored).length
  const divergent = count('divergent')
  const duplicate = count('duplicate')
  const heaviest = inv.entities
    .filter((e) => !e.native && e.kind !== 'plugin' && e.kind !== 'instructions')
    .map((e) => ({ e, w: entityWeight(e, inv, ctx.profiles) }))
    .filter((x) => x.w)
    .sort((a, b) => b.w!.openai - a.w!.openai)
    .slice(0, 10)
  const more = heaviest.length - 3
  const stat = (value: 'divergent' | 'duplicate' | 'linked', n: number, text: string, meaning: string) => (
    <button className="stat" aria-pressed={status === value} onClick={() => filterByStatus(status === value ? '' : value)}
      title={meaning + '\n' + (status === value ? tr('Premi per togliere il filtro.', 'Click to clear the filter.') : tr('Premi per vederli nella lista.', 'Click to see them in the list.'))}>
      <b className={value}>{n}</b>
      <span>{text}</span>
    </button>
  )

  return (
    <div className="inventory-overview">
      <section aria-labelledby="inv-status">
        <h2 id="inv-status">{tr('Stato', 'Status')}</h2>
        <div className="stats">
          {stat('divergent', divergent, tr(divergent === 1 ? 'divergente' : 'divergenti', 'diverged'), tr('Stesso nome, contenuti diversi.', 'Same name, different content.'))}
          {stat('duplicate', duplicate, tr(duplicate === 1 ? 'duplicato' : 'duplicati', duplicate === 1 ? 'duplicate' : 'duplicates'), tr('Copie identiche che la stessa app potrebbe caricare insieme. I file da soli non confermano un doppio caricamento.', 'Identical copies that the same app could load together. Files alone cannot confirm a double load.'))}
          {stat('linked', count('linked'), tr('collegati', 'linked'), tr('Puntano alla stessa sorgente tramite junction o symlink.', 'They point to the same source through a junction or symlink.'))}
          <button className="stat" title={tr('Apri Progetti', 'Open Projects')} onClick={() => ctx.goto('projects')}>
            <b>{inv.projects.length}</b>
            <span>{tr('progetti', 'projects')}</span>
          </button>
        </div>
        {(divergent > 0 || duplicate > 0 || ignored > 0) && (
          <div className="row ask-row">
            {divergent > 0 && <AskButton onAsk={() => ctx.ask(askStatus({ inv, profiles: ctx.profiles }, 'divergent'))} label={tr(`Chiedi a Poly di risolvere ${divergent === 1 ? 'il divergente' : `i ${divergent} divergenti`}`, `Ask Poly to fix the ${divergent} diverged ${divergent === 1 ? 'item' : 'items'}`)} />}
            {duplicate > 0 && <AskButton onAsk={() => ctx.ask(askStatus({ inv, profiles: ctx.profiles }, 'duplicate'))} label={tr(`Chiedi a Poly cosa fare ${duplicate === 1 ? 'del duplicato' : `dei ${duplicate} duplicati`}`, `Ask Poly what to do with the ${duplicate} ${duplicate === 1 ? 'duplicate' : 'duplicates'}`)} />}
            {ignored > 0 && (
              <button className="btn small ghost" aria-pressed={status === IGNORED} onClick={() => filterByStatus(status === IGNORED ? '' : IGNORED)}
                title={tr('Divergenti e duplicati che hai scelto di ignorare. Non entrano nei conteggi qui sopra.', 'Diverged and duplicate items you chose to ignore. They are not in the counts above.')}>
                {status === IGNORED ? tr('Nascondi ignorati', 'Hide ignored') : tr(`Mostra ignorati (${ignored})`, `Show ignored (${ignored})`)}
              </button>
            )}
          </div>
        )}
      </section>
      {heaviest.length > 0 && (
        <section aria-labelledby="inv-heaviest">
          <h2 id="inv-heaviest">{tr('Più pesanti, in token', 'Heaviest, in tokens')}</h2>
          <div className="heaviest">
            <table className="table compact" id="inv-heaviest-list">
              <tbody>
                {heaviest.slice(0, all ? undefined : 3).map(({ e, w }) => (
                  <tr key={e.key}>
                    <td>
                      <span className={`tag ${e.kind}`}>{KIND_LABEL[e.kind]}</span> {e.name}
                    </td>
                    <td className="num">{fmtTokens(w!.openai)}</td>
                    <td>
                      <span className={`status ${e.ignored ? 'muted' : e.status}`} title={e.ignored && ignoredText(e.ignored)}>{STATUS_LABEL[e.status]}{e.ignored && ` · ${tr('ignorato', 'ignored')}`}</span>
                      {!e.ignored && isReport(e) && <AskButton compact onAsk={() => ctx.ask(askEntity(inv, e))} label={tr(`Chiedi a Poly di esaminare «${e.name}»`, `Ask Poly to review “${e.name}”`)} />}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {more > 0 && (
              <button className="heaviest-more" aria-expanded={all} aria-controls="inv-heaviest-list" onClick={() => setAll(!all)}>
                {all ? tr('Mostra solo i primi 3', 'Show only the top 3') : tr(`Mostra ${more === 1 ? 'un altro' : `altri ${more}`}`, `Show ${more} more`)}
                <SetIcon icon="down" />
              </button>
            )}
          </div>
        </section>
      )}
    </div>
  )
}

const ignoredText = (x: NonNullable<Entity['ignored']>) =>
  tr(`Ignorato il ${new Date(x.at).toLocaleDateString('it-IT')}: ${x.reason}`, `Ignored on ${new Date(x.at).toLocaleDateString('en-US')}: ${x.reason}`)

/** Una segnalazione ignorata: motivo, data e il pulsante per riaverla. */
function IgnoredReport({ e }: { e: Entity }) {
  const [error, setError] = useState<string>()
  return (
    <div className="row">
      <button className="btn small ghost" onClick={() => void window.api.ignoreStatus(e.key, null).catch((x) => setError(errorText(x)))}>{tr('ripristina', 'restore')}</button>
      <span className="muted small">
        {ignoredText(e.ignored!)}. {tr('La segnalazione torna da sola se cambiano stato, cartelle o contenuti delle copie.', 'The report comes back by itself if the status, folders or contents of the copies change.')}
      </span>
      {error && <span role="alert" className="warn-text small">{error}</span>}
    </div>
  )
}

/** «Ignora…»: chiede il motivo, poi toglie la segnalazione da conteggi, filtri e domande. */
function IgnoreReport({ e }: { e: Entity }) {
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState('')
  const [error, setError] = useState<string>()
  if (!open) return <button className="btn small ghost" onClick={() => setOpen(true)}>{tr('ignora…', 'ignore…')}</button>
  return (
    <form className="row ignore-report" onSubmit={(ev) => {
      ev.preventDefault()
      void window.api.ignoreStatus(e.key, reason).catch((x) => setError(errorText(x)))
    }}>
      <input autoFocus maxLength={300} value={reason} onChange={(ev) => setReason(ev.target.value)} aria-label={tr('Perché la ignori', 'Why you ignore it')}
        placeholder={tr('Perché la ignori? Es. copie diverse volute', 'Why ignore it? E.g. different copies on purpose')}
        onKeyDown={(ev) => { if (ev.key === 'Escape') setOpen(false) }} />
      <button className="btn small" disabled={!reason.trim()}>{tr('Ignora', 'Ignore')}</button>
      <button type="button" className="btn small ghost" onClick={() => setOpen(false)}>{tr('Annulla', 'Cancel')}</button>
      {error && <span role="alert" className="warn-text small">{error}</span>}
    </form>
  )
}

function isSpread(e: Entity, insts: Map<string, Instance>, locs: Map<string, Location>): boolean {
  if (e.native || e.kind === 'instructions') return false
  const ls = entityCopies(e, insts).map((i) => locs.get(i.locationId))
  const projects = new Set(ls.filter((l) => l?.level === 'project').map((l) => l?.project))
  return projects.size > 1 || (projects.size > 0 && ls.some((l) => l && l.level !== 'project'))
}

/** App in cui l'elemento c'è, acceso o spento. */
function presentIn(e: Entity, insts: Map<string, Instance>, locs: Map<string, Location>): Set<AppId> {
  const out = new Set<AppId>()
  for (const i of entityCopies(e, insts)) for (const a of locs.get(i.locationId)?.consumers ?? []) out.add(a)
  return out
}

/**
 * Portata: generale (utente, macchina, plugin) o locale (solo in alcuni progetti), con chi l'ha installata e se è in git.
 * Locale in più progetti, o generale con copie locali: è il caso da portare fuori (Elementi → Archivio e backup → Da adottare).
 */
function ScopeTags({ e, insts, locs }: { e: Entity; insts: Map<string, Instance>; locs: Map<string, Location> }) {
  if (e.native) return <span className="muted">{tr('Nativo', 'Native')}</span>
  const all = entityCopies(e, insts)
  if (!all.length && e.instanceIds.length) return <span className="tag" title={tr('Acceso o spento in un progetto, ma non definito a livello utente', 'Turned on or off in a project, but not defined at user level')}>override</span>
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
            title: local.every((i) => i.origin)
              ? tr(`Copiata in ${projects.map(name).join(', ')} da un installatore, che la aggiorna lì`, `Copied into ${projects.map(name).join(', ')} by an installer, which updates it there`)
              : tr(`Copiata in ${projects.map(name).join(', ')}: si può portare fuori, una copia invece di ${projects.length}`, `Copied into ${projects.map(name).join(', ')}: can be moved out, one copy instead of ${projects.length}`)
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
