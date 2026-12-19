import { tr } from '@shared/i18n'
import { polySvg } from '@shared/poly'
import type { CopilotSignal, GuideSuggestion, Inventory } from '@shared/types'
import type { Ctx } from '../App'
import { fmtTokens } from '../lib/model'
import { guideFindings } from '../lib/guide'

const poly = 'data:image/svg+xml,' + encodeURIComponent(polySvg(true))
const steps = [tr('Skill', 'Skills'), tr('Server MCP', 'MCP servers'), tr('Consigli', 'Tips')]

export interface GuideProps {
  ctx: Ctx
  inv: Inventory
  signal?: CopilotSignal | null
  step?: number
  setStep: (n?: number) => void
}

interface Tip {
  title: string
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

export function Guide({ ctx, inv, signal, step, setStep, notifications }: GuideProps & { notifications: React.ReactNode }) {
  const f = guideFindings(inv, ctx.profiles, ctx.running, signal)
  const available = f.hasSkills || f.hasMcp
  const heading = tr('Guida di Poly', 'Poly’s guide')
  const intro = f.hasSkills && f.hasMcp
    ? tr('Ho trovato skill e server MCP da controllare. Ti mostro da dove iniziare.', 'I found skills and MCP servers to review. I’ll show you where to start.')
    : f.hasSkills
      ? tr('Ho trovato skill da controllare. Vediamo insieme quali tenere attive.', 'I found skills to review. Let’s see which ones to keep enabled.')
      : tr('Ho trovato server MCP da controllare. Vediamo insieme quali verifiche servono.', 'I found MCP servers to review. Let’s see which checks would help.')
  const empty = signal === null
    ? tr('Suggerimenti non disponibili. Riprova con una nuova scansione.', 'Suggestions unavailable. Try scanning again.')
    : !signal || ctx.status.running
      ? tr('Controllo le skill e i server MCP…', 'Checking skills and MCP servers…')
      : tr('Nessun suggerimento per skill o server MCP dai dati disponibili.', 'No skill or MCP suggestions based on the available data.')

  if (step === undefined) return (
    <section aria-busy={signal === undefined} className="guide guide-intro" aria-label={heading}>
      <img src={poly} width="44" height="46" alt="" />
      <div>
        <div className="guide-title"><h2>{heading}</h2>{notifications}</div>
        <p>{available ? intro : empty}</p>
      </div>
      {available && <button className="btn primary guide-start" onClick={() => setStep(0)}>{tr('Avvia la guida', 'Start guide')}</button>}
    </section>
  )

  const skills: Tip[] = []
  const servers: Tip[] = []
  const names = (list: string[]) => list.slice(0, 3).join(', ') + (list.length > 3 ? '…' : '')
  if (f.variants.length) skills.push({
    title: tr('Confronta le versioni', 'Compare versions') + ' (' + f.variants.length + ')',
    advice: names(f.variants) + tr(' · Stesso nome, contenuti diversi. Verifica le differenze prima di scegliere una copia.', ' · Same name, different content. Review differences before choosing a copy.'),
    open: () => ctx.goto('inventory', 'skill:divergent')
  })
  if (f.skill) skills.push(suggestion(ctx, f.skill))
  if (f.copies.length) skills.push({
    title: tr('Controlla le copie identiche', 'Review identical copies') + ' (' + f.copies.length + ')',
    advice: names(f.copies) + tr(' · Verifica se ogni progetto ha bisogno della sua copia.', ' · Check whether each project needs its own copy.'),
    open: () => ctx.goto('inventory', 'skill:duplicate')
  })
  if (f.failed.length) servers.push({
    title: tr('Controlla le misurazioni fallite', 'Review failed measurements') + ' (' + f.failed.length + ')',
    advice: names(f.failed) + tr(' · Espandi il server per leggere l’errore prima di riprovare.', ' · Expand the server to read the error before retrying.'),
    open: () => ctx.goto('mcp', 'failed')
  })
  if (f.mcp) servers.push(suggestion(ctx, f.mcp))
  if (f.pending.length) servers.push({
    title: tr('Server ancora da misurare', 'Unmeasured servers') + ' (' + f.pending.length + ')',
    advice: names(f.pending) + tr(' · Il loro peso manca dalla stima. Avvia solo i server di cui ti fidi.', ' · Their cost is missing from the estimate. Only start servers you trust.'),
    open: () => ctx.goto('mcp', 'pending')
  })

  // Nel riepilogo una priorità per tipo, evitando di ripetere l’intera lista.
  const visible = step === 0 ? skills : step === 1 ? servers : [...skills.slice(0, 1), ...servers.slice(0, 1)]
  const title = step === 0 ? tr('Quali skill conviene controllare?', 'Which skills need a closer look?')
    : step === 1 ? tr('Quanto pesano gli strumenti MCP?', 'How much context do MCP tools use?')
    : tr('Da dove iniziare', 'Where to start')
  return (
    <section className="guide" aria-label={heading}>
      <div className="guide-head">
        <img src={poly} width="36" height="38" alt="" />
        <div className="guide-title"><h2>{heading}</h2>{notifications}</div>
        <button className="btn ghost small" onClick={() => setStep()}>{tr('Chiudi guida', 'Close guide')}</button>
      </div>
      <div className="guide-steps">
        {steps.map((s, i) => <button key={s} aria-current={step === i ? 'step' : undefined} onClick={() => setStep(i)}>{i + 1}. {s}</button>)}
      </div>
      <div aria-live="polite">
        <h3>{title}</h3>
        {step === 0 && <p>{tr(`Ho confrontato ${f.skillCount} skill per nome e contenuto.`, `I compared the skills in your inventory (${f.skillCount}) by name and content.`)}</p>}
        {step === 1 && (
          <p>
            {f.measured
              ? tr(`Ho misurato ${f.measured} configurazioni attive su ${f.serverCount}. In totale gli schemi occupano ${fmtTokens(f.codexTokens)} token nel conteggio di Codex, contando ogni configurazione una volta.`,
                `I have measurements for ${f.measured} of ${f.serverCount} active configurations. Tool schemas total ${fmtTokens(f.codexTokens)} Codex tokens, counting each configuration once.`)
              : f.serverCount ? tr('Non ho ancora misure valide per i server attivi.', 'No successful measurements for active servers yet.')
                : tr('Non ho trovato server attivi.', 'I found no active servers.')}
            {' '}{tr('La guida usa i dati salvati e non avvia server.', 'The guide uses saved data without starting servers.')}
          </p>
        )}
        {step === 2 && available && <p>{tr('Partirei da questi controlli. Apri una voce per vedere i dettagli prima di decidere.', 'I’d start with these checks. Open an item to see the details before deciding.')}</p>}
        {!visible.length && <p>{available && signal ? tr('Nessun intervento suggerito in questo passaggio.', 'No action suggested for this step.') : empty}</p>}
        {visible.map((item) => (
          <button key={item.title} className="guide-item" onClick={item.open}>
            <span><strong>{item.title}</strong><span>{item.advice}</span></span>
            <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden><path d="M3 9h12m-5-5 5 5-5 5" fill="none" stroke="currentColor" strokeWidth="1.6" /></svg>
          </button>
        ))}
      </div>
      <div className="row">
        {step > 0 && <button className="btn" onClick={() => setStep(step - 1)}>{tr('Indietro', 'Back')}</button>}
        {step === 0 && !!inv.projects.length && <button className="btn link" onClick={() => ctx.goto('probe')}>{tr('Verifica per progetto', 'Check by project')}</button>}
        {step === 1 && !!f.serverCount && <button className="btn link" onClick={() => ctx.goto('mcp')}>{tr('Vedi tutti i server', 'View all servers')}</button>}
        {step === 2 && available && <button className="btn link" onClick={() => ctx.ask(tr('Analizza le skill e i server MCP in base ai progetti e all’uso recente. Suggerisci fino a tre miglioramenti in ordine di priorità. Spiega vantaggi e rischi, senza creare piani.', 'Review skills and MCP servers by project and recent usage. Suggest up to three improvements in priority order. Explain benefits and risks without creating plans.'))}>{tr('Prepara domanda per Poly', 'Draft question for Poly')}</button>}
        <button className="btn primary" onClick={() => setStep(step < 2 ? step + 1 : undefined)}>
          {step === 0 ? tr('Continua con gli MCP', 'Continue to MCP') : step === 1 ? tr('Vedi consigli', 'View tips') : tr('Fine', 'Finish')}
        </button>
      </div>
    </section>
  )
}
