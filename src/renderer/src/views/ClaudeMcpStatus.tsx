import { useEffect, useState } from 'react'
import { claudeMcpTarget, claudeMcpText, type ClaudeMcpReport, type ClaudeMcpState, type ClaudeMcpTarget } from '@shared/claudeMcp'
import { tr } from '@shared/i18n'
import { APP_LABELS, type Instance, type Inventory } from '@shared/types'
import { relTime } from '../lib/model'
import { useInventoryPlan } from './useInventoryPlan'

const TONE: Partial<Record<ClaudeMcpState, string>> = { connected: 'ok', failed: 'divergent', 'needs-auth': 'warn', pending: 'warn', rejected: 'warn', unchecked: 'warn' }
const message = (e: unknown) => (e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

/** Stati riferiti da Claude Code e azioni per cambiarli. Ogni azione parte da un clic. */
export function useClaudeMcp(inv: Inventory) {
  const [report, setReport] = useState<ClaudeMcpReport>({ servers: [] })
  const [busy, setBusy] = useState<string>()
  const [error, setError] = useState<string>()
  const plan = useInventoryPlan()
  useEffect(() => {
    void window.api.getClaudeMcp().then(setReport)
    return window.api.onClaudeMcp(setReport)
  }, [])
  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key)
    setError(undefined)
    try {
      await fn()
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(undefined)
    }
  }
  const states = new Map(report.servers.map((s) => [s.id, s]))
  return {
    report,
    states,
    busy,
    check: (id: string) => void run(id, () => window.api.checkClaudeMcp(id)),
    checkAll: () => void run('*', () => window.api.listClaudeMcp()),
    login: (id: string) => void run(id, () => window.api.loginClaudeMcp(id)),
    approve: (id: string) => plan.preview(() => window.api.planMcpApproval(id)),
    targets: (insts: Instance[]) => insts.flatMap((inst) => {
      const target = claudeMcpTarget(inv, inst)
      return target ? [{ inst, target }] : []
    }),
    ui: (
      <>
        {error && <div role="alert" className="note err">{error} <button className="btn small" onClick={() => setError(undefined)}>{tr('Chiudi', 'Close')}</button></div>}
        {plan.ui}
      </>
    )
  }
}

export type ClaudeMcpApi = ReturnType<typeof useClaudeMcp>

export function ClaudeState({ state }: { state: ClaudeMcpState }) {
  return <span className={`status ${TONE[state] ?? 'muted'}`}>{claudeMcpText(state)}</span>
}

/** Un server in Claude Code: una riga per ogni posto che lo definisce, con approvazione e accesso. */
export function ClaudeServerRows({ api, rows }: { api: ClaudeMcpApi; rows: { inst: Instance; target: ClaudeMcpTarget }[] }) {
  if (!rows.length) return null
  return (
    <div className="claude-mcp">
      <b className="small">{tr('In Claude Code', 'In Claude Code')}</b>
      {rows.map(({ inst, target }) => {
        const s = api.states.get(inst.id)
        const signing = api.report.login === inst.id
        const locked = !!api.busy || !!api.report.login
        return (
          <div key={inst.id} className="row small">
            <span title={target.project}>{target.project?.split(/[\\/]/).pop() ?? tr('utente', 'user')}</span>
            {signing ? <span className="pill run">{tr('completa l’accesso nel browser…', 'complete the sign-in in the browser…')}</span>
              : api.busy === inst.id ? <span className="pill run">{tr('verifico…', 'checking…')}</span>
                : s ? <span title={tr(`verificato ${relTime(s.checkedAt)}`, `checked ${relTime(s.checkedAt)}`)}><ClaudeState state={s.state} /></span>
                  : <span className="muted">{tr('stato non verificato', 'status not checked')}</span>}
            {signing ? <button className="btn small" onClick={() => void window.api.cancelClaudeMcpLogin()}>{tr('Annulla', 'Cancel')}</button> : (
              <>
                {(s?.state === 'pending' || s?.state === 'rejected') && target.needsApproval && <button className="btn small primary" disabled={locked} onClick={() => api.approve(inst.id)}>{tr('Approva…', 'Approve…')}</button>}
                {s?.state === 'needs-auth' && target.remote && <button className="btn small primary" disabled={locked} onClick={() => api.login(inst.id)}>{tr('Accedi', 'Sign in')}</button>}
                <button className="btn small" disabled={locked} onClick={() => api.check(inst.id)}>{s ? tr('Verifica di nuovo', 'Check again') : tr('Verifica in Claude', 'Check in Claude')}</button>
              </>
            )}
          </div>
        )
      })}
      <div className="muted small">{tr('Vale per Claude Code sul PC. In Orca e Codex l’accesso è separato: in Orca si fa con /mcp nella chat.', 'This applies to Claude Code on this computer. Orca and Codex sign in separately: in Orca use /mcp in the chat.')}</div>
    </div>
  )
}

/** I connettori di claude.ai che corrispondono alla ricerca: solo da vedere, si gestiscono su claude.ai. */
export function Connectors({ inv, query, report }: { inv: Inventory; query: string; report?: ClaudeMcpReport }) {
  const [all, setAll] = useState(false)
  const known = new Map((inv.connectors ?? []).map((c) => [c.name, c]))
  const live = new Map((report?.connectors ?? []).map((c) => [c.name, c.state]))
  for (const name of live.keys()) if (!known.has(name)) known.set(name, { name, apps: ['claude'], state: 'seen' })
  const list = [...known.values()].filter((c) => !query || c.name.toLowerCase().includes(query))
  if (!list.length) return null
  const open = all || !!query
  return (
    <section className="connectors small">
      <button className="btn small ghost" aria-expanded={open} disabled={!!query} onClick={() => setAll(!all)}>
        {open ? '▾' : '▸'} {tr('Connettori di claude.ai', 'claude.ai connectors')} ({list.length})
      </button>
      {open && (
        <>
          <ul>
            {list.map((c) => {
              const now = live.get(c.name)
              return (
                <li key={c.name}>
                  <b>{c.name.replace(/^claude\.ai /, '')}</b>{' '}
                  {now ? <ClaudeState state={now} />
                    : <span className="muted">{c.state === 'off' ? tr('spento nelle impostazioni di Claude', 'off in Claude settings') : c.state === 'needs-auth' ? tr('chiede l’accesso', 'asks for sign-in') : tr('già collegato in passato', 'connected before')}</span>}{' '}
                  <span className="muted">· {c.apps.map((a) => APP_LABELS[a]).join(', ')}</span>
                </li>
              )
            })}
          </ul>
          <div className="muted">
            {tr('Arrivano dal tuo account, senza una configurazione su questo PC.', 'They come from your account, with no configuration on this computer.')}{' '}
            <a href="https://claude.ai/settings/connectors" target="_blank" rel="noreferrer">{tr('Gestisci su claude.ai', 'Manage on claude.ai')}</a>
          </div>
        </>
      )}
    </section>
  )
}
