import { useRef } from 'react'
import { tr } from '@shared/i18n'
import { polySvg } from '@shared/poly'
import type { CopilotSignal, GuideSuggestion, Inventory } from '@shared/types'
import type { Ctx } from '../App'
import { AskButton } from '../copilot/AskButton'
import { askDrift, askIssues } from '../copilot/prompts'
import { fmtTokens } from '../lib/model'
import { guideFindings } from '../lib/guide'
import { SetIcon } from './InventorySets'

const poly = 'data:image/svg+xml,' + encodeURIComponent(polySvg(true))
const steps = [tr('Skill', 'Skills'), 'MCP', tr('Consigli', 'Tips')]

interface GuideProps {
  ctx: Ctx
  inv: Inventory
  signal?: CopilotSignal | null
  step?: number
  setStep: (n?: number) => void
}

interface Tip {
  title: string
  /** Qualche nome, nel suggerimento al passaggio del mouse. */
  names?: string
  advice: string
  open: () => void
}

function suggestion(ctx: Ctx, s: GuideSuggestion): Tip {
  const project = ctx.inventory?.projects.find((p) => p.path === s.repo)
  const where = project?.name ?? (s.repo || tr('Impostazioni utente', 'User defaults'))
  return {
    title: s.name + ' · ' + where,
    advice: s.duplicate
      ? tr('Questo plugin e il progetto hanno skill con lo stesso nome. Verifica quali ti servono.', 'This plugin and the project have skills with the same name. Check which ones you need.')
      : !s.repo
        ? tr('Non ho rilevato utilizzi recenti. Valuta se disattivare questo elemento per impostazione predefinita.', 'I found no recent usage. Consider turning it off by default.')
        : s.action === 'on'
          ? tr('Controlla perché le regole suggeriscono di attivare questo elemento qui.', 'See why the rules suggest enabling this item here.')
          : tr('Controlla se puoi disattivare questo elemento solo qui.', 'Check whether you can turn this item off just here.'),
    open: () => ctx.goto('projects', s.id)
  }
}

/** Sta in testa al menu laterale: resta visibile mentre si aprono le voci che propone. */
export function Guide({ ctx, inv, signal, step, setStep }: GuideProps) {
  const f = guideFindings(inv, ctx.profiles, ctx.running, signal)
  const available = f.hasSkills || f.hasMcp
  const heading = tr('Guida di Poly', 'Poly’s guide')
  const intro = f.hasSkills && f.hasMcp
    ? tr('Ci sono skill e server MCP da controllare.', 'There are skills and MCP servers to review.')
    : f.hasSkills
      ? tr('Ci sono skill da controllare.', 'There are skills to review.')
      : tr('Ci sono server MCP da controllare.', 'There are MCP servers to review.')
  const empty = signal === null
    ? tr('Suggerimenti non disponibili. Riprova con una nuova scansione.', 'Suggestions unavailable. Try scanning again.')
    : !signal || ctx.status.running
      ? tr('Controllo le skill e i server MCP…', 'Checking skills and MCP servers…')
      : tr('Nessun suggerimento per skill o server MCP dai dati disponibili.', 'No skill or MCP suggestions based on the available data.')

  const head = (
    <header>
      <img src={poly} width="27" height="28" alt="" />
      <h2>{heading}</h2>
      <Notifications ctx={ctx} inv={inv} />
      {step !== undefined && <button className="guide-close" title={tr('Chiudi guida', 'Close guide')} aria-label={tr('Chiudi guida', 'Close guide')} onClick={() => setStep()}><SetIcon icon="close" /></button>}
    </header>
  )
  if (step === undefined) return (
    <section aria-busy={signal === undefined} className="guide" aria-label={heading}>
      {head}
      <p>{available ? intro : empty}</p>
      {available && <button className="btn small primary guide-start" onClick={() => setStep(0)}>{tr('Avvia la guida', 'Start guide')}</button>}
    </section>
  )

  const skills: Tip[] = []
  const servers: Tip[] = []
  const names = (list: string[]) => list.slice(0, 3).join(', ') + (list.length > 3 ? '…' : '')
  if (f.variants.length) skills.push({
    title: tr('Confronta le versioni', 'Compare versions') + ' (' + f.variants.length + ')',
    names: names(f.variants),
    advice: tr('Stesso nome, contenuti diversi.', 'Same name, different content.'),
    open: () => ctx.goto('inventory', 'skill:divergent')
  })
  if (f.skill) skills.push(suggestion(ctx, f.skill))
  if (f.copies.length) skills.push({
    title: tr('Controlla le copie identiche', 'Review identical copies') + ' (' + f.copies.length + ')',
    names: names(f.copies),
    advice: tr('Verifica se ogni progetto ha bisogno della sua.', 'Check whether each project needs its own.'),
    open: () => ctx.goto('inventory', 'skill:duplicate')
  })
  if (f.failed.length) servers.push({
    title: tr('Controlla le misurazioni fallite', 'Review failed measurements') + ' (' + f.failed.length + ')',
    names: names(f.failed),
    advice: tr('Espandi il server per leggere l’errore.', 'Expand the server to read the error.'),
    open: () => ctx.goto('mcp', 'failed')
  })
  if (f.mcp) servers.push(suggestion(ctx, f.mcp))
  if (f.pending.length) servers.push({
    title: tr('Server ancora da misurare', 'Unmeasured servers') + ' (' + f.pending.length + ')',
    names: names(f.pending),
    advice: tr('Il loro peso manca dalla stima. Avvia solo quelli di cui ti fidi.', 'Their cost is missing from the estimate. Only start ones you trust.'),
    open: () => ctx.goto('mcp', 'pending')
  })

  // Nel riepilogo una priorità per tipo, evitando di ripetere l’intera lista.
  const visible = step === 0 ? skills : step === 1 ? servers : [...skills.slice(0, 1), ...servers.slice(0, 1)]
  const title = step === 0 ? tr('Quali skill conviene controllare?', 'Which skills need a closer look?')
    : step === 1 ? tr('Quanto pesano gli strumenti MCP?', 'How much context do MCP tools use?')
    : tr('Da dove iniziare', 'Where to start')
  return (
    <section className="guide" aria-label={heading}>
      {head}
      <div className="guide-steps">
        {steps.map((s, i) => <button key={s} aria-current={step === i ? 'step' : undefined} onClick={() => setStep(i)}>{i + 1} {s}</button>)}
      </div>
      <div className="guide-body" aria-live="polite">
        <h3>{title}</h3>
        {step === 0 && <p>{tr(`Confrontate ${f.skillCount} skill per nome e contenuto.`, `${f.skillCount} skills compared by name and content.`)}</p>}
        {step === 1 && (
          <p>
            {f.measured
              ? tr(`Misurati ${f.measured} server attivi su ${f.serverCount}: ${fmtTokens(f.codexTokens)} token nel conteggio di Codex.`,
                `${f.measured} of ${f.serverCount} active servers measured: ${fmtTokens(f.codexTokens)} tokens as counted by Codex.`)
              : f.serverCount ? tr('Nessuna misura valida per i server attivi.', 'No successful measurements for active servers yet.')
                : tr('Nessun server attivo.', 'No active servers.')}
          </p>
        )}
        {step === 2 && available && <p>{tr('Partirei da qui. Apri una voce per i dettagli.', 'I’d start here. Open an item for details.')}</p>}
        {!visible.length && <p>{available && signal ? tr('Nessun intervento suggerito in questo passaggio.', 'No action suggested for this step.') : empty}</p>}
        {visible.map((item) => (
          <button key={item.title} className="guide-item" title={item.names} onClick={item.open}>
            <strong>{item.title}</strong><SetIcon icon="next" />
            <span>{item.advice}</span>
          </button>
        ))}
      </div>
        {step === 0 && !!inv.projects.length && <button className="guide-link" onClick={() => ctx.goto('probe')}>{tr('Verifica per progetto', 'Check by project')}</button>}
        {step === 1 && !!f.serverCount && <button className="guide-link" onClick={() => ctx.goto('mcp')}>{tr('Vedi tutti i server', 'View all servers')}</button>}
        {step === 2 && available && <button className="guide-link" onClick={() => ctx.ask(tr('Analizza le skill e i server MCP in base ai progetti e all’uso recente. Suggerisci fino a tre miglioramenti in ordine di priorità. Spiega vantaggi e rischi, senza creare piani.', 'Review skills and MCP servers by project and recent usage. Suggest up to three improvements in priority order. Explain benefits and risks without creating plans.'))}>{tr('Prepara domanda per Poly', 'Draft question for Poly')}</button>}
      <div className="row">
        {step > 0 && <button className="btn small" onClick={() => setStep(step - 1)}>{tr('Indietro', 'Back')}</button>}
        <button className="btn small primary" onClick={() => setStep(step < 2 ? step + 1 : undefined)}>
          {step < 2 ? tr('Avanti', 'Next') : tr('Fine', 'Finish')}
        </button>
      </div>
    </section>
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
      <SetIcon icon="bell" />{count > 0 && <span>{count > 99 ? '99+' : count}</span>}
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
