import { tr } from '@shared/i18n'
import { APP_LABELS, presentApps, type AppId, type Inventory } from '@shared/types'
import type { Ctx } from '../App'
import { AskButton } from '../copilot/AskButton'
import { askDoubleLoaded, askDrift, askEntity, askIssues, askStatus } from '../copilot/prompts'
import { appBudget, entityWeight, fmtFor, fmtTokens, isClaudeApp, KIND_LABEL, STATUS_LABEL } from '../lib/model'

const APP_COLOR: Record<AppId, string> = {
  claude: 'var(--claude)',
  'orca-claude': 'var(--claude)',
  codex: 'var(--codex)',
  'orca-codex': 'var(--codex)',
  opencode: 'var(--tool)',
  cursor: 'var(--tool)',
  copilot: 'var(--tool)',
  antigravity: 'var(--tool)'
}

export function Dashboard({ ctx, inv }: { ctx: Ctx; inv: Inventory }) {
  const budgets = presentApps(inv).map((a) => appBudget(inv, ctx.profiles, a))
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
        <h2>{tr('Contesto stimato a inizio sessione', 'Estimated context at session start')}</h2>
        <p className="muted small">
          {tr(
            'La stima si basa sui file di sistema e dell’utente. Esclude i progetti e conta solo nome e descrizione delle skill e gli schemi MCP misurati dal profiler.',
            'Estimates use system and user files and exclude projects. Skills count by name and description only. MCP totals include only tool schemas measured by the profiler.'
          )}{' '}
          <button className="btn link small" onClick={() => ctx.goto('probe')}>
            {tr('Verifica le skill con la sonda', 'Check skills with the probe')}
          </button>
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
                  <span className="unit"> {tr('token', 'tokens')}</span>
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
                      <td>{tr('Istruzioni', 'Instructions')}</td>
                      <td>{b.byKind.instructions.count}</td>
                      <td>{fmtFor(b.byKind.instructions, b.app)}</td>
                    </tr>
                    <tr>
                      <td>MCP</td>
                      <td>{b.byKind.mcp.count}</td>
                      <td>
                        {fmtFor(b.byKind.mcp, b.app)}
                        {b.mcpUnprofiled > 0 && <span className="warn-text"> +{b.mcpUnprofiled} {tr('da misurare', 'to measure')}</span>}
                      </td>
                    </tr>
                  </tbody>
                </table>
                {b.doubleLoaded.length > 0 && (
                  <div className="note warn small" title={b.doubleLoaded.join(', ')}>
                    {tr(`${b.doubleLoaded.length} skill in più cartelle`, `${b.doubleLoaded.length} ${b.doubleLoaded.length === 1 ? 'skill' : 'skills'} in multiple folders`)}
                    <AskButton onAsk={() => ctx.ask(askDoubleLoaded(inv, b.app, b.doubleLoaded))} label={tr('Chiedi a Poly come verificare', 'Ask Poly how to check')} />
                  </div>
                )}
              </div>
            )
          })}
        </div>
        {unprofiled.size > 0 && (
          <div className="callout">
            <div>
              <b>{tr(`${unprofiled.size} server MCP attivi non ancora misurati.`, `${unprofiled.size} active MCP ${unprofiled.size === 1 ? 'server' : 'servers'} not measured yet.`)}</b>{' '}
              {tr('Il loro peso manca dai totali qui sopra.', 'Their weight is missing from the totals above.')}
            </div>
            <button className="btn" onClick={() => ctx.goto('mcp')}>
              {tr('Vai al profiler', 'Go to profiler')}
            </button>
          </div>
        )}
      </section>

      <section className="grid2">
        <div>
          <h2>{tr('Stato', 'Status')}</h2>
          <div className="stats">
            <button className="stat" onClick={() => ctx.goto('inventory', 'status:divergent')}>
              <b className="divergent">{divergent}</b>
              <span>{tr('divergenti', 'diverged')}</span>
            </button>
            <button className="stat" onClick={() => ctx.goto('inventory', 'status:duplicate')}>
              <b className="duplicate">{duplicate}</b>
              <span>{tr('duplicati', 'duplicates')}</span>
            </button>
            <button className="stat" onClick={() => ctx.goto('inventory', 'status:linked')}>
              <b className="linked">{count((s) => s === 'linked')}</b>
              <span>{tr('collegati', 'linked')}</span>
            </button>
            <button className="stat" onClick={() => ctx.goto('projects')}>
              <b>{inv.projects.length}</b>
              <span>{tr('progetti', 'projects')}</span>
            </button>
          </div>
          {(divergent > 0 || duplicate > 0) && (
            <div className="row ask-row">
              {divergent > 0 && <AskButton onAsk={() => ctx.ask(askStatus({ inv, profiles: ctx.profiles }, 'divergent'))} label={tr(`Chiedi a Poly di risolvere i ${divergent} divergenti`, `Ask Poly to fix the ${divergent} diverged ${divergent === 1 ? 'item' : 'items'}`)} />}
              {duplicate > 0 && <AskButton onAsk={() => ctx.ask(askStatus({ inv, profiles: ctx.profiles }, 'duplicate'))} label={tr(`Chiedi a Poly cosa fare dei ${duplicate} duplicati`, `Ask Poly what to do with the ${duplicate} ${duplicate === 1 ? 'duplicate' : 'duplicates'}`)} />}
            </div>
          )}
          <p className="muted small">
            {tr(
              'Gli elementi divergenti hanno lo stesso nome e contenuti diversi. I duplicati sono copie identiche che la stessa app potrebbe caricare insieme. I file da soli non confermano un doppio caricamento. Gli elementi collegati puntano alla stessa sorgente tramite junction o symlink.',
              'Diverged items share a name but differ in content. Duplicates are identical copies that the same app could load together. Files alone cannot confirm a double load. Linked items point to the same source through a junction or symlink.'
            )}
          </p>
        </div>
        <div>
          <h2>{tr('Più pesanti', 'Heaviest')}</h2>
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
                    {(e.status === 'divergent' || e.status === 'duplicate') && <AskButton compact onAsk={() => ctx.ask(askEntity(inv, e))} label={tr(`Chiedi a Poly di esaminare «${e.name}»`, `Ask Poly to review “${e.name}”`)} />}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {inv.drift.length > 0 && (
        <section>
          <h2>{tr('Drift fra strumenti', 'Drift between tools')}</h2>
          <div className="stack-sm">
            {inv.drift.map((d) => (
              <div className="drift" key={d.title}>
                <div className="drift-title row">
                  <span>⚠ {d.title}</span>
                  <AskButton onAsk={() => ctx.ask(askDrift(d))} label={tr('Chiedi a Poly di risolvere', 'Ask Poly to fix')} />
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
          <div className="row">
            <h2>{tr('Segnalazioni', 'Issues')} ({inv.issues.length})</h2>
            <AskButton onAsk={() => ctx.ask(askIssues(inv.issues))} label={tr('Chiedi a Poly', 'Ask Poly')} />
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
