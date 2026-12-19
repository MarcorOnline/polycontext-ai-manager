import { useRef, useState } from 'react'
import { tr } from '@shared/i18n'
import { Guide, type GuideProps } from './Guide'
import { AskButton } from '../copilot/AskButton'
import { askDrift, askIssues } from '../copilot/prompts'
import { InventorySets, SetIcon } from './InventorySets'
import { useInventoryPlan } from './useInventoryPlan'
import './inventory.css'

export function Dashboard(props: GuideProps) {
  const { ctx, inv } = props
  const [repo, setRepo] = useState<string>()
  const action = useInventoryPlan()
  return (
    <div className="inventory dashboard">
      <Guide {...props} notifications={<Notifications inv={inv} ctx={ctx} />} />
      {action.ui}
      <InventorySets inv={inv} ctx={ctx} repo={repo} setRepo={setRepo} busy={action.busy} preview={action.preview} />
    </div>
  )
}

function Notifications({ ctx, inv }: Pick<GuideProps, 'ctx' | 'inv'>) {
  const panel = useRef<HTMLDivElement>(null)
  const count = inv.issues.length + inv.drift.length
  const title = tr('Segnalazioni di Poly', 'Poly’s notifications')
  function ask(prompt: string) {
    panel.current?.hidePopover()
    ctx.ask(prompt)
  }
  return <>
    <button className="poly-bell" popoverTarget="poly-alerts" title={title} aria-label={title + ' (' + count + ')'}>
      <SetIcon icon="bell" />{count > 0 && <span>{count}</span>}
    </button>
    <div ref={panel} id="poly-alerts" popover="auto" aria-label={title} role="region">
      <header>
        <h2>{title}</h2>
        <button className="btn small" aria-label={tr('Chiudi', 'Close')} popoverTarget="poly-alerts" popoverTargetAction="hide"><SetIcon icon="close" /></button>
      </header>
      {!count && <p>{tr('Nessuna segnalazione dall’ultima scansione.', 'No issues in the last scan.')}</p>}
      {inv.drift.length > 0 && (
        <section>
          <h3>{tr('Differenze tra app', 'Differences between apps')} ({inv.drift.length})</h3>
          <div className="stack-sm">
            {inv.drift.map((d) => (
              <div className="drift" key={d.title + d.paths.join()}>
                <div className="drift-title row">
                  <span>{d.title}</span>
                  <AskButton onAsk={() => ask(askDrift(d))} label={tr('Chiedi a Poly di risolvere', 'Ask Poly to fix')} />
                </div>
                <pre className="drift-detail">{d.detail}</pre>
                <div className="paths">
                  {d.paths.map((p) => (
                    <button key={p} className="pathlink" onClick={() => void window.api.reveal(p)}>
                      {p}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
          <p className="muted small">{tr('I file interni di Orca sono in sola lettura: PolyContext segnala le differenze ma non li modifica.', "Orca's internal files are read-only: PolyContext reports the differences but doesn't change them.")}</p>
        </section>
      )}

      {inv.issues.length > 0 && (
        <section>
          <h3>{tr('Segnalazioni', 'Issues')} ({inv.issues.length})</h3>
          <AskButton onAsk={() => ask(askIssues(inv.issues))} label={tr('Chiedi a Poly', 'Ask Poly')} />
          <ul className="issues">
            {inv.issues.map((i, n) => (
              <li key={n}>
                {i.message}<button className="pathlink" onClick={() => void window.api.reveal(i.path)}>{i.path}</button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  </>
}
