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
        <h2>{tr('Contesto a inizio sessione (livello macchina + utente)', 'Context at session start (machine + user level)')}</h2>
        <p className="muted small">
          {tr(
            'Token che ogni app carica prima del tuo primo messaggio, senza contare le istruzioni di progetto. Skill: solo nome e descrizione. MCP: schemi dei tool misurati dal profiler. «≈» indica una stima.',
            'Tokens each app loads before your first message, not counting project instructions. Skills: name and description only. MCP: tool schemas measured by the profiler. “≈” marks an estimate.'
          )}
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
                    {tr(`${b.doubleLoaded.length} skill caricate due volte con lo stesso nome`, `${b.doubleLoaded.length} ${b.doubleLoaded.length === 1 ? 'skill' : 'skills'} loaded twice with the same name`)}
                    <AskButton onAsk={() => ctx.ask(askDoubleLoaded(inv, b.app, b.doubleLoaded))} label={tr('Chiedi a Poly di risolvere', 'Ask Poly to fix')} />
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
              'Divergente: stesso nome, contenuto diverso, e almeno una copia da allineare a mano (non conta lo stesso nome fra skill di claude.ai, incluse con Codex o dei plugin). Duplicato: copie identiche che la stessa app carica due volte (le copie di app o account diversi non contano). Collegato: junction o symlink verso la stessa sorgente.',
              'Diverged: same name, different content, and at least one copy to align by hand (the same name across claude.ai skills, skills bundled with Codex or plugins doesn’t count). Duplicate: identical copies the same app loads twice (copies in different apps or accounts don’t count). Linked: junction or symlink to the same source.'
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
                    {(e.status === 'divergent' || e.status === 'duplicate') && <AskButton compact onAsk={() => ctx.ask(askEntity(inv, e))} label={tr(`Chiedi a Poly di risolvere «${e.name}»`, `Ask Poly to fix “${e.name}”`)} />}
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
