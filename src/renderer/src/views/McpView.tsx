import { Fragment, useMemo, useState } from 'react'
import { tr } from '@shared/i18n'
import { APP_LABELS, type AppId, type Instance, type Inventory, type McpProfileResult } from '@shared/types'
import type { Ctx } from '../App'
import { AskButton } from '../copilot/AskButton'
import { askMcpError } from '../copilot/prompts'
import { fmtTokens, isFault, isLoaded, locMap, relTime, serverStart, shadowText } from '../lib/model'
import { ClaudeServerRows, ClaudeState, Connectors, useClaudeMcp } from './ClaudeMcpStatus'
import { deleteOffer } from '@shared/deletion'
import { useDelete } from './Delete'
import { shortPath } from './InventoryView'
import { useInventoryPlan } from './useInventoryPlan'

interface Server {
  hash: string
  name: string
  insts: Instance[]
  apps: AppId[]
  enabled: boolean
  local: boolean
  /** "utente", "macchina" o i nomi dei progetti che lo definiscono */
  where: string[]
}

const ERR_LABEL: Record<string, string> = {
  auth: tr('credenziali mancanti', 'missing credentials'),
  login: tr('richiede login, non misurabile', 'needs sign-in, not measurable'),
  timeout: 'timeout',
  spawn: tr('avvio fallito', 'failed to start'),
  protocol: tr('errore di protocollo', 'protocol error'),
  unsupported: tr('non supportato', 'not supported')
}

const START_HELP = tr('Token che entrano a ogni sessione: nomi degli strumenti (Claude) e istruzioni del server', 'Tokens added to every session: tool names (Claude) and server instructions')

export function McpView({ ctx, inv }: { ctx: Ctx; inv: Inventory }) {
  const [open, setOpen] = useState<string>()
  const [scope, setScope] = useState<'active' | 'all' | 'failed' | 'pending'>(ctx.filter === 'failed' || ctx.filter === 'pending' ? ctx.filter : 'active')
  const [confirm, setConfirm] = useState<string[] | null>(null)
  const [q, setQ] = useState('')
  const locs = useMemo(() => locMap(inv), [inv])
  const claude = useClaudeMcp(inv)
  const plan = useInventoryPlan()
  const del = useDelete(plan.preview, plan.busy)

  // Un server = una configurazione (hash): la stessa config in più app si misura una volta sola.
  const servers = useMemo(() => {
    const m = new Map<string, Server>()
    for (const i of inv.instances) {
      // Un override di progetto non definisce un server: non c'è niente da misurare.
      if (i.kind !== 'mcp' || !i.mcpConfigHash || i.override) continue
      const s = m.get(i.mcpConfigHash) ?? { hash: i.mcpConfigHash, name: i.name, insts: [], apps: [], enabled: false, local: i.mcp?.transport === 'stdio', where: [] }
      s.insts.push(i)
      s.enabled ||= isLoaded(i)
      const l = locs.get(i.locationId)
      const w = l?.level === 'project' ? (l.project?.split(/[\\/]/).pop() ?? tr('progetto', 'project')) : l?.level === 'machine' ? tr('macchina', 'machine') : tr('utente', 'user')
      if (!s.where.includes(w)) s.where.push(w)
      if (isLoaded(i)) for (const a of locs.get(i.locationId)?.consumers ?? []) if (!s.apps.includes(a)) s.apps.push(a)
      m.set(i.mcpConfigHash, s)
    }
    return [...m.values()]
  }, [inv, locs])

  const needle = q.trim().toLowerCase()
  const matches = (s: Server): boolean => {
    if (!needle) return true
    const def = s.insts[0].mcp
    const tools = ctx.profiles.get(s.hash)?.tools.map((t) => t.name) ?? []
    return [s.name, ...s.where, def?.url ?? '', def?.command ?? '', ...(def?.args ?? []), ...tools].some((x) => x.toLowerCase().includes(needle))
  }
  const start = useMemo(() => new Map(servers.map((s) => [s.hash, { claude: serverStart(s.insts, inv, ctx.profiles, 'claude'), codex: serverStart(s.insts, inv, ctx.profiles, 'codex') }])), [servers, inv, ctx.profiles])
  // Prima chi pesa di più all'avvio; a parità, chi ha gli schemi più grandi.
  const heavy = (s: Server) => Math.max(start.get(s.hash)?.claude?.openai ?? -1, start.get(s.hash)?.codex?.openai ?? -1)
  const shown = servers
    .filter((s) => (scope === 'all' || s.enabled) && matches(s))
    .filter(s => scope === 'failed' ? isFault(ctx.profiles.get(s.hash)) : scope !== 'pending' || !ctx.profiles.has(s.hash))
    .sort((a, b) => heavy(b) - heavy(a) || (ctx.profiles.get(b.hash)?.total.openai ?? -1) - (ctx.profiles.get(a.hash)?.total.openai ?? -1) || a.name.localeCompare(b.name))
  const measured = shown.filter((s) => ctx.profiles.get(s.hash)?.ok)
  const totalOpenai = measured.reduce((n, s) => n + (start.get(s.hash)?.codex?.openai ?? 0), 0)
  const totalClaude = measured.reduce((n, s) => n + (start.get(s.hash)?.claude?.claude ?? 0), 0)
  const totalSchemas = measured.reduce((n, s) => n + (ctx.profiles.get(s.hash)?.total.openai ?? 0), 0)

  const idle = shown.filter((s) => !ctx.running.has(s.hash))
  const pending = idle.filter((s) => !ctx.profiles.has(s.hash))
  const askRun = (hashes: string[]) => setConfirm(hashes)
  const run = (hashes: string[], force: boolean) => {
    setConfirm(null)
    ctx.profile(hashes, force)
  }

  return (
    <div className="stack mcp-view">
      <section className="callout neutral">
        <div>
          <b>{tr('Quanto spazio occupano gli strumenti?', 'How much context do tools use?')}</b>{' '}
          {tr('Dopo la conferma, PolyContext avvia i server locali o contatta quelli remoti e misura in token i nomi, le istruzioni e gli schemi degli strumenti. Claude e Codex caricano gli schemi solo quando servono: a ogni sessione conta la colonna Avvio.', 'After confirmation, PolyContext starts local servers or contacts remote ones and measures tool names, instructions and schemas in tokens. Claude and Codex load schemas only when needed: what counts in every session is the Start column.')}
          <details>
            <summary>{tr('Come funziona la misurazione', 'How measurement works')}</summary>
            <code>initialize → tools/list</code> · {ctx.settings.mcpTimeoutSec} s {tr('di timeout. I processi locali vengono chiusi. I risultati restano validi finché la configurazione non cambia. I segreti sono mascherati.', 'timeout. Local processes are closed. Results stay cached until the configuration changes. Secrets are masked.')}
          </details>
        </div>
        <div className="row">
          {pending.length > 0 && (
            <button className="btn primary" onClick={() => askRun(pending.map((s) => s.hash))}>
              {tr('Misura i nuovi', 'Measure new servers')} ({pending.length})
            </button>
          )}
          {idle.length > pending.length && (
            <button className={pending.length ? 'btn' : 'btn primary'} onClick={() => askRun(idle.map((s) => s.hash))}>
              {tr('Rimisura tutti', 'Measure all again')} ({idle.length})
            </button>
          )}
        </div>
      </section>

      {confirm && (
        <ConfirmRun
          servers={servers.filter((s) => confirm.includes(s.hash))}
          onCancel={() => setConfirm(null)}
          onRun={(force) => run(confirm, force)}
        />
      )}

      {claude.ui}
      {plan.ui}
      <div className="filters">
        <input placeholder={tr('Cerca server o tool…', 'Search servers or tools…')} title={tr('Cerca per nome, progetto, comando, URL o nome di un tool misurato', 'Search by name, project, command, URL or name of a measured tool')} value={q} onChange={(e) => setQ(e.target.value)} />
        <select value={scope} onChange={(e) => setScope(e.target.value as typeof scope)}>
          <option value="active">{tr('Solo server attivi', 'Active servers only')}</option>
          <option value="failed">{tr('Attivi con errori', 'Active with errors')}</option>
          <option value="pending">{tr('Attivi da misurare', 'Active and unmeasured')}</option>
          <option value="all">{tr('Tutti (anche disattivati)', 'All (including disabled)')}</option>
        </select>
        <span className="muted small">
          {measured.length}/{shown.length} {tr('misurati', 'measured')} · {tr('all’avvio', 'at start')}: Codex {fmtTokens(totalOpenai)} · Claude ≈{fmtTokens(totalClaude)} {tr('token', 'tokens')} · {tr('schemi su richiesta', 'schemas on demand')} {fmtTokens(totalSchemas)}
        </span>
        <button className="btn small" disabled={!!claude.busy || !!claude.report.login} title={tr('Chiede a Claude Code quali server utente e connettori sono collegati, da approvare o in attesa di accesso. Prima ti chiede conferma: può avviare i server locali approvati.', 'Asks Claude Code which user servers and connectors are connected, pending approval or waiting for sign-in. It asks you first: it may start approved local servers.')} onClick={claude.checkAll}>
          {claude.busy === '*' ? tr('Verifico…', 'Checking…') : tr('Verifica in Claude', 'Check in Claude')}
        </button>
      </div>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Server</th>
              <th>{tr('Trasporto', 'Transport')}</th>
              <th>App</th>
              <th>{tr('Stato', 'Status')}</th>
              <th className="num">Tool</th>
              <th className="num" title={START_HELP}>{tr('Avvio Codex', 'Start Codex')}</th>
              <th className="num" title={START_HELP}>{tr('Avvio Claude', 'Start Claude')}</th>
              <th className="num" title={tr('Schemi di tutti gli strumenti: Claude e Codex li caricano quando servono, gli altri strumenti a ogni sessione', 'Schemas of all tools: Claude and Codex load them when needed, other tools in every session')}>{tr('Schemi', 'Schemas')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {!shown.length && <tr><td colSpan={9}>{tr('Nessun server corrisponde ai filtri.', 'No servers match these filters.')}</td></tr>}
            {shown.map((s) => {
              const p = ctx.profiles.get(s.hash)
              const running = ctx.running.has(s.hash)
              const isOpen = open === s.hash
              const def = s.insts[0].mcp!
              const shadow = s.insts.find((i) => i.enabled)?.shadowedBy
              const targets = claude.targets(s.insts)
              const live = targets.map((t) => claude.states.get(t.inst.id)).find((x) => x)
              const ids = s.insts.map((i) => i.id)
              const d = { name: s.name, req: { instances: ids }, offer: deleteOffer(inv, ids) }
              return (
                <Fragment key={s.hash}>
                  <tr className={isOpen ? 'trow open' : 'trow'} onClick={() => setOpen(isOpen ? undefined : s.hash)} onContextMenu={del.onContextMenu(d)}>
                    <td className="name">
                      <span className="caret">{isOpen ? '▾' : '▸'}</span> {s.name}
                      {!s.enabled && <span className="tag ro">{shadow ? shadowText(shadow) : tr('disattivato', 'disabled')}</span>}
                      <div className="muted small">{s.where.slice(0, 3).join(', ') + (s.where.length > 3 ? ` +${s.where.length - 3}` : '')}</div>
                    </td>
                    <td>
                      <span className={`tag ${def.transport === 'stdio' ? 'local' : 'remote'}`}>{def.transport}</span>
                    </td>
                    <td className="small">{s.apps.map((a) => APP_LABELS[a]).join(', ') || '—'}</td>
                    <td>
                      {running ? (
                        <span className="pill run">{tr('in corso…', 'running…')}</span>
                      ) : !p ? (
                        <span className="muted">{tr('da misurare', 'to measure')}</span>
                      ) : p.ok ? (
                        <span className="status ok" title={tr(`misurato ${relTime(p.profiledAt)} in ${p.durationMs} ms`, `measured ${relTime(p.profiledAt)} in ${p.durationMs} ms`)}>
                          ok · {relTime(p.profiledAt)}
                        </span>
                      ) : (
                        <span className={isFault(p) ? 'status divergent' : 'muted'} title={p.error}>
                          {ERR_LABEL[p.errorKind ?? 'protocol']}
                        </span>
                      )}
                      {live && <div className="small">Claude: <ClaudeState state={live.state} /></div>}
                    </td>
                    <td className="num">{p?.ok ? p.tools.length : '—'}</td>
                    <td className="num">{fmtTokens(start.get(s.hash)?.codex?.openai)}</td>
                    <td className="num">{start.get(s.hash)?.claude ? '≈' : ''}{fmtTokens(start.get(s.hash)?.claude?.claude)}</td>
                    <td className="num muted">{p?.ok ? fmtTokens(p.total.openai) : '—'}</td>
                    <td className="num">
                      <button
                        className="btn small"
                        disabled={running}
                        onClick={(e) => {
                          e.stopPropagation()
                          askRun([s.hash])
                        }}
                      >
                        {p ? tr('Rimisura', 'Remeasure') : tr('Misura', 'Measure')}
                      </button>
                      {del.trash(d)}
                      {p && !p.ok && !running && <AskButton onAsk={() => ctx.ask(askMcpError(inv, p))} />}
                    </td>
                  </tr>
                  {isOpen && (
                    <tr className="detail">
                      <td colSpan={9}>
                        <div className="mono small">
                          {def.url ?? [def.command, ...(def.args ?? [])].join(' ')}
                          {def.env && Object.keys(def.env).length > 0 && (
                            <div className="muted">env: {Object.entries(def.env).map(([k, v]) => `${k}=${v}`).join('  ')}</div>
                          )}
                          {def.envPassthrough?.length ? <div className="muted">env_vars: {def.envPassthrough.join(', ')}</div> : null}
                        </div>
                        <div className="muted small">
                          {tr('Definito in:', 'Defined in:')}{' '}
                          {s.insts.map((i) => (
                            <button key={i.id} className="pathlink" onClick={() => void window.api.reveal(i.path)}>
                              {locs.get(i.locationId)?.label} ({shortPath(i.path)})
                            </button>
                          ))}
                        </div>
                        {p && !p.ok && (
                          <div className={isFault(p) ? 'note err' : 'note'}>
                            <b>{ERR_LABEL[p.errorKind ?? 'protocol']}:</b> {p.error}
                            {p.errorKind === 'auth' && def.transport !== 'stdio' && (
                              <div className="small">{tr('Server remoto con OAuth o token: PolyContext non riusa le sessioni di login di Claude o Codex.', "Remote server with OAuth or token: PolyContext doesn't reuse Claude or Codex login sessions.")}</div>
                            )}
                            {p.stderrTail && <pre className="stderr">{p.stderrTail}</pre>}
                          </div>
                        )}
                        <ClaudeServerRows api={claude} rows={targets} />
                        {p?.ok && !p.instructions && <div className="muted small">{tr('Misura fatta da una versione precedente: mancano le istruzioni del server (al massimo circa 1k token). Premi Rimisura per contarle.', 'Measured by an earlier version: server instructions are missing (about 1k tokens at most). Press Remeasure to count them.')}</div>}
                        {p?.ok && <ToolTable p={p} />}
                      </td>
                    </tr>
                  )}
                </Fragment>
              )
            })}
          </tbody>
        </table>
      </div>
      <Connectors inv={inv} query={needle} report={claude.report} />
    </div>
  )
}

function ToolTable({ p }: { p: McpProfileResult }) {
  const max = Math.max(1, ...p.tools.map((t) => t.weight.openai))
  return (
    <table className="table inner">
      <thead>
        <tr>
          <th>Tool ({p.tools.length}) · {tr('peso dello schema, su richiesta', 'schema cost, on demand')}</th>
          <th className="num">Codex</th>
          <th className="num">Claude</th>
          <th style={{ width: '35%' }} />
        </tr>
      </thead>
      <tbody>
        {p.tools.map((t) => (
          <tr key={t.name}>
            <td>
              <b>{t.name}</b>
              {t.alwaysLoad && <span className="tag" title={tr('Il server chiede a Claude di caricare questo schema a ogni sessione', 'The server asks Claude to load this schema in every session')}>{tr('sempre caricato', 'always loaded')}</span>}
              {t.description && <div className="muted small clamp">{t.description}</div>}
            </td>
            <td className="num">{t.weight.openai}</td>
            <td className="num">
              {t.weight.claudeExact ? '' : '≈'}
              {t.weight.claude}
            </td>
            <td>
              <div className="bar thin">
                <span style={{ width: `${(t.weight.openai / max) * 100}%` }} />
              </div>
            </td>
          </tr>
        ))}
      </tbody>
      {p.serverInfo?.name && (
        <tfoot>
          <tr>
            <td colSpan={4} className="muted small">
              {p.serverInfo.name} {p.serverInfo.version} · {p.durationMs} ms{p.promptsCount ? ` · ${p.promptsCount} ${tr('prompt', p.promptsCount === 1 ? 'prompt' : 'prompts')}` : ''}
            </td>
          </tr>
        </tfoot>
      )}
    </table>
  )
}

function ConfirmRun({ servers, onCancel, onRun }: { servers: Server[]; onCancel: () => void; onRun: (force: boolean) => void }) {
  const local = servers.filter((s) => s.local)
  const remote = servers.length - local.length
  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h3>{tr(`Misurare ${servers.length} server MCP?`, `Measure ${servers.length} MCP ${servers.length === 1 ? 'server' : 'servers'}?`)}</h3>
        {servers.length === 0 ? (
          <p>{tr('Sono già tutti in cache. Usa «Rimisura tutti» per forzare.', 'They are all cached already. Use “Measure all again” to force it.')}</p>
        ) : (
          <>
            <p>
              {local.length > 0 && (
                <>
                  {tr('Verranno', 'This will')} <b>{tr(`avviati ${local.length} processi locali`, `start ${local.length} local ${local.length === 1 ? 'process' : 'processes'}`)}</b>{' '}
                  {tr('con il loro command, args ed env, ciascuno chiuso entro il timeout.', 'with their command, args and env, each closed within the timeout.')}{' '}
                </>
              )}
              {remote > 0 && <>{tr(`Verranno contattati ${remote} server remoti.`, `${remote} remote ${remote === 1 ? 'server' : 'servers'} will be contacted.`)}</>}
            </p>
            <ul className="small mono confirm-list">
              {servers.map((s) => (
                <li key={s.hash}>
                  {s.name} — {s.insts[0].mcp?.url ?? s.insts[0].mcp?.command}
                </li>
              ))}
            </ul>
          </>
        )}
        <div className="row end">
          <button className="btn ghost" onClick={onCancel}>
            {tr('Annulla', 'Cancel')}
          </button>
          {servers.length > 0 && (
            <button className="btn primary" onClick={() => onRun(true)}>
              {tr('Avvia misurazione', 'Start measuring')}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
