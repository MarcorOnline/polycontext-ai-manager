// Server MCP dell'archivio nei profili di Orca: stato voluto, stato effettivo e cosa fare. PolyContext non scrive in quei profili.
import { useEffect, useState } from 'react'
import { tr } from '@shared/i18n'
import type { OrcaMcpProfile, OrcaMcpRow, ProbeProfile } from '@shared/types'
import { shortPath } from './InventoryView'

const onOff = (v: OrcaMcpRow['want']) => (v === 'on' ? tr('acceso', 'on') : tr('spento', 'off'))
const TODO: Record<OrcaMcpRow['state'], { label: string; cls: string }> = {
  ok: { label: tr('allineato', 'aligned'), cls: 'ok' },
  waiting: { label: tr('ci pensa Orca', 'Orca handles it'), cls: 'muted' },
  plan: { label: tr('da riallineare', 'to realign'), cls: 'warn' },
  manual: { label: tr('da sistemare a mano', 'to fix by hand'), cls: 'warn' }
}

function Command({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false)
  const copy = () =>
    navigator.clipboard.writeText(text).then(
      () => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      },
      () => {}
    )
  return (
    <details className="small">
      <summary>
        {label}{' '}
        <button className="btn small ghost" onClick={(e) => (e.preventDefault(), void copy())}>
          {copied ? tr('Copiato', 'Copied') : tr('Copia', 'Copy')}
        </button>
      </summary>
      <pre className="stderr">{text}</pre>
    </details>
  )
}

function Profile({ p, email }: { p: OrcaMcpProfile; email?: string }) {
  const todo = p.rows.filter((r) => r.state !== 'ok')
  const ok = p.rows.filter((r) => r.state === 'ok')
  const name = (r: OrcaMcpRow) => `${r.name}${r.dir ? ` · ${shortPath(r.dir)}` : ''}`
  return (
    <div className="orca-mcp">
      <div className="row between">
        <b title={p.file}>
          {p.app === 'orca-claude' ? tr('Orca · Claude, profilo', 'Orca · Claude, profile') : 'Orca · Codex, account'} {email ? `${email} (${p.account})` : p.account}
        </b>
        {!p.error && !todo.length && <span className="status ok">{tr('tutto allineato', 'all aligned')}</span>}
      </div>
      {p.error && (
        <div className="small warn-text">
          {shortPath(p.file)}: {p.error}
        </div>
      )}
      {todo.length > 0 && (
        <table className="table">
          <thead>
            <tr>
              <th>{tr('Server', 'Server')}</th>
              <th>{tr('Voluto', 'Wanted')}</th>
              <th>{tr('Adesso', 'Now')}</th>
              <th>{tr('Cosa fare', 'What to do')}</th>
            </tr>
          </thead>
          <tbody>
            {todo.map((r) => (
              <tr key={`${r.name}|${r.dir ?? ''}`} className="trow">
                <td>
                  <span className="name">{r.name}</span>
                  <div className="small muted">{r.dir ? shortPath(r.dir) : tr('valore generale', 'general value')}</div>
                </td>
                <td className="small">{onOff(r.want)}</td>
                <td className="small">{onOff(r.now)}</td>
                <td>
                  <span className={`status ${TODO[r.state].cls}`}>{TODO[r.state].label}</span>
                  <div className="small muted">{r.detail}</div>
                  {r.command && <Command text={r.command} label={tr('Comando da terminale', 'Terminal command')} />}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {p.command && <Command text={p.command} label={tr('Tutti i comandi di questo profilo', 'All the commands for this profile')} />}
      {ok.length > 0 && (
        <details className="small muted">
          <summary>{tr(`${ok.length} già a posto`, `${ok.length} already aligned`)}</summary>
          {ok.map((r) => (
            <div key={`${r.name}|${r.dir ?? ''}`}>
              {name(r)}: {onOff(r.now)}
            </div>
          ))}
        </details>
      )}
    </div>
  )
}

export function OrcaMcp({ profiles }: { profiles: OrcaMcpProfile[] }) {
  // Le email degli account servono solo qui, per riconoscere il profilo: non entrano nello stato della sincronizzazione.
  const [accounts, setAccounts] = useState<ProbeProfile[]>([])
  useEffect(() => {
    let current = true
    void window.api.probeProfiles().then((a) => current && setAccounts(a), () => {})
    return () => {
      current = false
    }
  }, [])
  const email = (p: OrcaMcpProfile) => accounts.find((a) => `orca-${a.family}` === p.app && a.id.startsWith(p.account))?.label
  const rows = profiles.flatMap((p) => p.rows)
  const manual = rows.filter((r) => r.state === 'manual').length
  return (
    <section className="settings">
      <h2 className="h2">
        {tr('Server MCP in Orca', 'MCP servers in Orca')}{' '}
        {manual > 0 && <span className="status warn">{tr(`${manual} da sistemare a mano`, `${manual} to fix by hand`)}</span>}
      </h2>
      <p className="desc">
        {tr(
          'Ogni profilo di Orca ha una sua copia delle configurazioni, che PolyContext legge e non scrive. Orca aggiorna da sé quasi tutto, ma non toglie i server utente di Claude e non copia le credenziali: per quei casi qui trovi il comando pronto.',
          'Each Orca profile has its own copy of the configurations, which PolyContext reads and never writes. Orca updates almost everything itself, but it does not remove Claude user servers and does not copy credentials: for those cases the command is ready here.'
        )}
      </p>
      {manual > 0 && (
        <p className="desc">
          {tr(
            'Incolla il comando in un terminale fuori dalle sessioni di Claude, poi premi Verifica ora. Le sessioni Orca già aperte cambiano solo quando le riavvii.',
            'Paste the command in a terminal outside Claude sessions, then press Check now. Orca sessions that are already open change only when you restart them.'
          )}
        </p>
      )}
      {profiles.map((p) => (
        <Profile key={p.file} p={p} email={email(p)} />
      ))}
    </section>
  )
}
