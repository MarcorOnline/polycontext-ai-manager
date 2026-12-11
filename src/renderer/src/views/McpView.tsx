import { Fragment, useMemo, useState } from 'react'
import { APP_LABELS, type AppId, type Instance, type Inventory, type McpProfileResult } from '@shared/types'
import type { Ctx } from '../App'
import { fmtTokens, locMap, relTime } from '../lib/model'
import { shortPath } from './InventoryView'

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
  auth: 'credenziali mancanti',
  timeout: 'timeout',
  spawn: 'avvio fallito',
  protocol: 'errore di protocollo',
  unsupported: 'non supportato'
}

export function McpView({ ctx, inv }: { ctx: Ctx; inv: Inventory }) {
  const [open, setOpen] = useState<string>()
  const [scope, setScope] = useState<'active' | 'all'>('active')
  const [confirm, setConfirm] = useState<string[] | null>(null)
  const [q, setQ] = useState('')
  const locs = useMemo(() => locMap(inv), [inv])

  // Un server = una configurazione (hash): la stessa config in più app si misura una volta sola.
  const servers = useMemo(() => {
    const m = new Map<string, Server>()
    for (const i of inv.instances) {
      if (i.kind !== 'mcp' || !i.mcpConfigHash) continue
      const s = m.get(i.mcpConfigHash) ?? { hash: i.mcpConfigHash, name: i.name, insts: [], apps: [], enabled: false, local: i.mcp?.transport === 'stdio', where: [] }
      s.insts.push(i)
      s.enabled ||= i.enabled
      const l = locs.get(i.locationId)
      const w = l?.level === 'project' ? (l.project?.split(/[\\/]/).pop() ?? 'progetto') : l?.level === 'machine' ? 'macchina' : 'utente'
      if (!s.where.includes(w)) s.where.push(w)
      if (i.enabled) for (const a of locs.get(i.locationId)?.consumers ?? []) if (!s.apps.includes(a)) s.apps.push(a)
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
  const shown = servers
    .filter((s) => (scope === 'all' || s.enabled) && matches(s))
    .sort((a, b) => (ctx.profiles.get(b.hash)?.total.openai ?? -1) - (ctx.profiles.get(a.hash)?.total.openai ?? -1) || a.name.localeCompare(b.name))
  const measured = shown.filter((s) => ctx.profiles.get(s.hash)?.ok)
  const totalOpenai = measured.reduce((n, s) => n + (ctx.profiles.get(s.hash)?.total.openai ?? 0), 0)
  const totalClaude = measured.reduce((n, s) => n + (ctx.profiles.get(s.hash)?.total.claude ?? 0), 0)
  const allExact = measured.every((s) => ctx.profiles.get(s.hash)?.total.claudeExact)

  const askRun = (hashes: string[]) => setConfirm(hashes)
  const run = (hashes: string[], force: boolean) => {
    setConfirm(null)
    ctx.profile(hashes, force)
  }

  return (
    <div className="stack">
      <section className="callout neutral">
        <div>
          <b>Profiler MCP.</b> Avvia ogni server, esegue <code>initialize → tools/list</code>, misura lo schema dei tool e chiude subito l’intero albero
          processi (timeout {ctx.settings.mcpTimeoutSec} s). I risultati restano in cache finché la configurazione non cambia. I segreti in env e
          header sono mascherati in log e UI.
        </div>
        <div className="row">
          <button className="btn primary" onClick={() => askRun(shown.filter((s) => !ctx.profiles.has(s.hash)).map((s) => s.hash))}>
            Calcola Token MCP
          </button>
          <button className="btn ghost" onClick={() => askRun(shown.map((s) => s.hash))} title="Ignora la cache e rimisura tutto">
            Rimisura tutti
          </button>
        </div>
      </section>

      {confirm && (
        <ConfirmRun
          servers={servers.filter((s) => confirm.includes(s.hash))}
          onCancel={() => setConfirm(null)}
          onRun={(force) => run(confirm, force)}
        />
      )}

      <div className="filters">
        <input placeholder="Cerca server o tool…" title="Cerca per nome, progetto, comando, URL o nome di un tool misurato" value={q} onChange={(e) => setQ(e.target.value)} />
        <select value={scope} onChange={(e) => setScope(e.target.value as 'active' | 'all')}>
          <option value="active">Solo server attivi</option>
          <option value="all">Tutti (anche disattivati)</option>
        </select>
        <span className="muted small">
          {measured.length}/{shown.length} misurati · Codex {fmtTokens(totalOpenai)} · Claude {allExact ? '' : '≈'}
          {fmtTokens(totalClaude)} token
        </span>
      </div>

      <table className="table">
        <thead>
          <tr>
            <th>Server</th>
            <th>Trasporto</th>
            <th>App</th>
            <th>Stato</th>
            <th className="num">Tool</th>
            <th className="num">Codex</th>
            <th className="num">Claude</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {shown.map((s) => {
            const p = ctx.profiles.get(s.hash)
            const running = ctx.running.has(s.hash)
            const isOpen = open === s.hash
            const def = s.insts[0].mcp!
            return (
              <Fragment key={s.hash}>
                <tr className={isOpen ? 'trow open' : 'trow'} onClick={() => setOpen(isOpen ? undefined : s.hash)}>
                  <td className="name">
                    <span className="caret">{isOpen ? '▾' : '▸'}</span> {s.name}
                    {!s.enabled && <span className="tag ro">disattivato</span>}
                    <div className="muted small">{s.where.slice(0, 3).join(', ') + (s.where.length > 3 ? ` +${s.where.length - 3}` : '')}</div>
                  </td>
                  <td>
                    <span className={`tag ${def.transport === 'stdio' ? 'local' : 'remote'}`}>{def.transport}</span>
                  </td>
                  <td className="small">{s.apps.map((a) => APP_LABELS[a]).join(', ') || '—'}</td>
                  <td>
                    {running ? (
                      <span className="pill run">in corso…</span>
                    ) : !p ? (
                      <span className="muted">da misurare</span>
                    ) : p.ok ? (
                      <span className="status ok" title={`misurato ${relTime(p.profiledAt)} in ${p.durationMs} ms`}>
                        ok · {relTime(p.profiledAt)}
                      </span>
                    ) : (
                      <span className="status divergent" title={p.error}>
                        {ERR_LABEL[p.errorKind ?? 'protocol']}
                      </span>
                    )}
                  </td>
                  <td className="num">{p?.ok ? p.tools.length : '—'}</td>
                  <td className="num">{p?.ok ? fmtTokens(p.total.openai) : '—'}</td>
                  <td className="num">{p?.ok ? `${p.total.claudeExact ? '' : '≈'}${fmtTokens(p.total.claude)}` : '—'}</td>
                  <td className="num">
                    <button
                      className="btn small"
                      disabled={running}
                      onClick={(e) => {
                        e.stopPropagation()
                        askRun([s.hash])
                      }}
                    >
                      {p ? 'Rimisura' : 'Calcola'}
                    </button>
                  </td>
                </tr>
                {isOpen && (
                  <tr className="detail">
                    <td colSpan={8}>
                      <div className="mono small">
                        {def.url ?? [def.command, ...(def.args ?? [])].join(' ')}
                        {def.env && Object.keys(def.env).length > 0 && (
                          <div className="muted">env: {Object.entries(def.env).map(([k, v]) => `${k}=${v}`).join('  ')}</div>
                        )}
                        {def.envPassthrough?.length ? <div className="muted">env_vars: {def.envPassthrough.join(', ')}</div> : null}
                      </div>
                      <div className="muted small">
                        Definito in:{' '}
                        {s.insts.map((i) => (
                          <button key={i.id} className="pathlink" onClick={() => void window.api.reveal(i.path)}>
                            {locs.get(i.locationId)?.label} ({shortPath(i.path)})
                          </button>
                        ))}
                      </div>
                      {p && !p.ok && (
                        <div className="note err">
                          <b>{ERR_LABEL[p.errorKind ?? 'protocol']}:</b> {p.error}
                          {p.errorKind === 'auth' && def.transport !== 'stdio' && (
                            <div className="small">Server remoto con OAuth o token: PolyContext non riusa le sessioni di login di Claude o Codex.</div>
                          )}
                          {p.stderrTail && <pre className="stderr">{p.stderrTail}</pre>}
                        </div>
                      )}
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
  )
}

function ToolTable({ p }: { p: McpProfileResult }) {
  const max = Math.max(1, ...p.tools.map((t) => t.weight.openai))
  return (
    <table className="table inner">
      <thead>
        <tr>
          <th>Tool ({p.tools.length})</th>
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
              {p.serverInfo.name} {p.serverInfo.version} · {p.durationMs} ms{p.promptsCount ? ` · ${p.promptsCount} prompt` : ''}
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
        <h3>Misurare {servers.length} server MCP?</h3>
        {servers.length === 0 ? (
          <p>Sono già tutti in cache. Usa «Rimisura tutti» per forzare.</p>
        ) : (
          <>
            <p>
              {local.length > 0 && (
                <>
                  Verranno <b>avviati {local.length} processi locali</b> con il loro command, args ed env, ciascuno chiuso entro il timeout.{' '}
                </>
              )}
              {remote > 0 && <>Verranno contattati {remote} server remoti.</>}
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
            Annulla
          </button>
          {servers.length > 0 && (
            <button className="btn primary" onClick={() => onRun(true)}>
              Avvia misurazione
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
