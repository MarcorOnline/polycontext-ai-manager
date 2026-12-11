import { ALL_APPS, APP_LABELS, type AppId, type Inventory } from '@shared/types'
import type { Ctx } from '../App'
import { AskButton } from '../copilot/AskButton'
import { askDoubleLoaded, askDrift, askEntity, askIssues, askStatus } from '../copilot/prompts'
import { appBudget, entityWeight, fmtFor, fmtTokens, isClaudeApp, KIND_LABEL, STATUS_LABEL } from '../lib/model'

const APP_COLOR: Record<AppId, string> = {
  claude: 'var(--claude)',
  'orca-claude': 'var(--claude)',
  codex: 'var(--codex)',
  'orca-codex': 'var(--codex)'
}

export function Dashboard({ ctx, inv }: { ctx: Ctx; inv: Inventory }) {
  const budgets = ALL_APPS.map((a) => appBudget(inv, ctx.profiles, a))
  const maxTotal = Math.max(1, ...budgets.map((b) => (isClaudeApp(b.app) ? b.total.claude : b.total.openai)))
  const count = (pred: (s: string) => boolean) => inv.entities.filter((e) => pred(e.status)).length
  const divergent = count((s) => s === 'divergent')
  const duplicate = count((s) => s === 'duplicate')
  const unprofiled = new Set(
    inv.instances.filter((i) => i.kind === 'mcp' && i.enabled && i.mcpConfigHash && !ctx.profiles.has(i.mcpConfigHash)).map((i) => i.mcpConfigHash!)
  )
  const heaviest = inv.entities
    .filter((e) => e.kind !== 'plugin' && e.kind !== 'instructions')
    .map((e) => ({ e, w: entityWeight(e, inv, ctx.profiles) }))
    .filter((x) => x.w)
    .sort((a, b) => b.w!.openai - a.w!.openai)
    .slice(0, 10)

  return (
    <div className="stack">
      <section>
        <h2>Contesto a inizio sessione (livello macchina + utente)</h2>
        <p className="muted small">
          Token che ogni app carica prima del tuo primo messaggio, senza contare le istruzioni di progetto. Skill: solo nome e descrizione. MCP:
          schemi dei tool misurati dal profiler. «≈» indica una stima.
        </p>
        <div className="cards">
          {budgets.map((b) => {
            const main = isClaudeApp(b.app) ? b.total.claude : b.total.openai
            return (
              <div className="card" key={b.app}>
                <div className="card-head">
                  <span className="dot" style={{ background: APP_COLOR[b.app] }} />
                  {APP_LABELS[b.app]}
                </div>
                <div className="big">
                  {fmtFor(b.total, b.app)}
                  <span className="unit"> token</span>
                </div>
                <div className="bar">
                  <span style={{ width: `${(main / maxTotal) * 100}%`, background: APP_COLOR[b.app] }} />
                </div>
                <table className="mini">
                  <tbody>
                    <tr>
                      <td>Skill</td>
                      <td>{b.byKind.skill.count}</td>
                      <td>{fmtFor(b.byKind.skill, b.app)}</td>
                    </tr>
                    <tr>
                      <td>Istruzioni</td>
                      <td>{b.byKind.instructions.count}</td>
                      <td>{fmtFor(b.byKind.instructions, b.app)}</td>
                    </tr>
                    <tr>
                      <td>MCP</td>
                      <td>{b.byKind.mcp.count}</td>
                      <td>
                        {fmtFor(b.byKind.mcp, b.app)}
                        {b.mcpUnprofiled > 0 && <span className="warn-text"> +{b.mcpUnprofiled} da misurare</span>}
                      </td>
                    </tr>
                  </tbody>
                </table>
                {b.doubleLoaded.length > 0 && (
                  <div className="note warn small" title={b.doubleLoaded.join(', ')}>
                    {b.doubleLoaded.length} skill caricate due volte con lo stesso nome
                    <AskButton onAsk={() => ctx.ask(askDoubleLoaded(inv, b.app, b.doubleLoaded))} label="Chiedi a Poly di risolvere" />
                  </div>
                )}
              </div>
            )
          })}
        </div>
        {unprofiled.size > 0 && (
          <div className="callout">
            <div>
              <b>{unprofiled.size} server MCP attivi non ancora misurati.</b> Il loro peso manca dai totali qui sopra.
            </div>
            <button className="btn" onClick={() => ctx.goto('mcp')}>
              Vai al profiler
            </button>
          </div>
        )}
      </section>

      <section className="grid2">
        <div>
          <h2>Stato</h2>
          <div className="stats">
            <button className="stat" onClick={() => ctx.goto('inventory', 'status:divergent')}>
              <b className="divergent">{divergent}</b>
              <span>divergenti</span>
            </button>
            <button className="stat" onClick={() => ctx.goto('inventory', 'status:duplicate')}>
              <b className="duplicate">{duplicate}</b>
              <span>duplicati</span>
            </button>
            <button className="stat" onClick={() => ctx.goto('inventory', 'status:linked')}>
              <b className="linked">{count((s) => s === 'linked')}</b>
              <span>collegati</span>
            </button>
            <button className="stat" onClick={() => ctx.goto('projects')}>
              <b>{inv.projects.length}</b>
              <span>progetti</span>
            </button>
          </div>
          {(divergent > 0 || duplicate > 0) && (
            <div className="row ask-row">
              {divergent > 0 && <AskButton onAsk={() => ctx.ask(askStatus({ inv, profiles: ctx.profiles }, 'divergent'))} label={`Chiedi a Poly di risolvere i ${divergent} divergenti`} />}
              {duplicate > 0 && <AskButton onAsk={() => ctx.ask(askStatus({ inv, profiles: ctx.profiles }, 'duplicate'))} label={`Chiedi a Poly cosa fare dei ${duplicate} duplicati`} />}
            </div>
          )}
          <p className="muted small">
            Divergente: stesso nome, contenuto diverso. Duplicato: copie identiche in più cartelle. Collegato: junction o symlink verso la stessa
            sorgente.
          </p>
        </div>
        <div>
          <h2>Più pesanti</h2>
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
                    {(e.status === 'divergent' || e.status === 'duplicate') && <AskButton compact onAsk={() => ctx.ask(askEntity(inv, e))} label={`Chiedi a Poly di risolvere «${e.name}»`} />}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {inv.drift.length > 0 && (
        <section>
          <h2>Drift fra strumenti</h2>
          <div className="stack-sm">
            {inv.drift.map((d) => (
              <div className="drift" key={d.title}>
                <div className="drift-title row">
                  <span>⚠ {d.title}</span>
                  <AskButton onAsk={() => ctx.ask(askDrift(d))} label="Chiedi a Poly di risolvere" />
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
          <p className="muted small">I file interni di Orca sono in sola lettura: PolyContext segnala le differenze ma non li modifica.</p>
        </section>
      )}

      {inv.issues.length > 0 && (
        <section>
          <div className="row">
            <h2>Segnalazioni ({inv.issues.length})</h2>
            <AskButton onAsk={() => ctx.ask(askIssues(inv.issues))} label="Chiedi a Poly" />
          </div>
          <ul className="issues">
            {inv.issues.slice(0, 30).map((i, n) => (
              <li key={n}>
                {i.message} — <button className="pathlink" onClick={() => void window.api.reveal(i.path)}>{i.path}</button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}
