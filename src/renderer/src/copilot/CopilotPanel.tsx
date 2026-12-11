import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { CopilotArchived, CopilotEffort, CopilotEngine, CopilotEvent, CopilotItem, CopilotModel, CopilotSignal, CopilotState } from '@shared/types'
import { PlanChecklist, usePlanChecks } from '../views/SyncView'
import { Markdown } from './Markdown'

const EFFORT_LABEL: Record<CopilotEffort, string> = { low: 'Basso', medium: 'Medio', high: 'Alto', xhigh: 'Molto alto', max: 'Massimo' }
/** Il programma installato e chi lavora: «Cerco Claude Code», «Codex sta lavorando». */
const ENGINE: Record<CopilotEngine, { app: string; who: string; account: string }> = {
  claude: { app: 'Claude Code', who: 'Claude', account: 'Claude' },
  codex: { app: 'Codex', who: 'Codex', account: 'ChatGPT' }
}

type Result<T> = T | { error: string }
type Call = <T>(p: Promise<Result<T>>) => Promise<T | null>
const failed = <T,>(r: Result<T>): r is { error: string } => !!r && typeof r === 'object' && 'error' in r && typeof (r as { error: unknown }).error === 'string'

const kTokens = (n: number) => (n >= 1000 ? `${Math.round(n / 1000).toLocaleString('it-IT')}k` : String(n))

/** La conversazione dal main: stato iniziale, righe aggiornate dagli eventi. */
function useCopilot() {
  const [state, setState] = useState<CopilotState | null>(null)
  const [error, setError] = useState<string | null>(null)
  // I modelli valgono per il motore che li ha dati: dopo un cambio di motore la lista vecchia non si usa più.
  const [loaded, setModels] = useState<{ engine: CopilotEngine; list: CopilotModel[] } | null>(null)
  const [modelsError, setModelsError] = useState<string | null>(null)

  useEffect(() => {
    void window.api.copilotState().then((s) => setState((prev) => prev ?? s))
    return window.api.onCopilot((ev: CopilotEvent) => {
      setState((prev) => {
        if ('reset' in ev) return ev.state
        if (!prev) return prev
        if ('state' in ev) return { ...prev, ...ev.state }
        const i = prev.items.findIndex((x) => x.id === ev.item.id)
        return { ...prev, items: i >= 0 ? prev.items.map((x, k) => (k === i ? ev.item : x)) : [...prev.items, ev.item] }
      })
    })
  }, [])

  /** Le risposte sono fotografie: le righe arrivano con gli eventi, quindi qui si tengono solo gli errori. */
  const call = useCallback(async <T,>(p: Promise<Result<T>>): Promise<T | null> => {
    setError(null)
    try {
      const r = await p
      if (failed(r)) {
        setError(r.error)
        return null
      }
      return r
    } catch (e) {
      setError((e as Error).message)
      return null
    }
  }, [])

  const fresh = !!state && !state.items.length && !state.sessionId
  const ready = state?.status === 'idle' || state?.status === 'running'
  // I modelli sono del motore: cambiandolo si rileggono, e una risposta per il motore di prima si scarta.
  const engine = state?.engine
  const models = loaded && loaded.engine === engine ? loaded.list : null
  const asked = useRef<CopilotEngine | undefined>(undefined)
  useEffect(() => setModelsError(null), [engine])
  useEffect(() => {
    if (!fresh || !ready || models || !engine || asked.current === engine) return
    asked.current = engine
    setModelsError(null)
    void window.api.copilotModels().then((r) => {
      if (asked.current !== engine) return
      asked.current = undefined
      if (failed(r)) setModelsError(r.error)
      else setModels({ engine, list: r })
    })
  }, [fresh, ready, models, engine])

  return { state, setState, error, setError, models, modelsError, call }
}

interface PanelProps {
  context: string
  onClose: () => void
  signal?: CopilotSignal
  onAnalyzed: () => void
  /** Domande iniziali, calcolate da quello che PolyContext vede installato (prompts.ts). */
  starters: string[]
  /** Testo da mettere nella casella (pulsanti «Chiedi a Poly»): n cambia a ogni richiesta. */
  draft?: { text: string; n: number }
}

export function CopilotPanel({ context, onClose, signal, onAnalyzed, starters, draft }: PanelProps) {
  const { state, setState, error, models, modelsError, call } = useCopilot()
  const [text, setText] = useState('')
  const [history, setHistory] = useState<CopilotArchived[] | null>(null)
  const [reading, setReading] = useState<(CopilotArchived & { items: CopilotItem[] }) | null>(null)
  const list = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const stick = useRef(true)

  // «Chiedi a Poly»: il testo va nella casella, non parte. Si torna alla conversazione se era aperta la cronologia.
  useEffect(() => {
    if (!draft) return
    setHistory(null)
    setReading(null)
    setText(draft.text)
    requestAnimationFrame(() => {
      const el = input.current
      if (!el) return
      el.focus()
      el.setSelectionRange(el.value.length, el.value.length)
      el.scrollTop = el.scrollHeight
    })
  }, [draft])

  // Conversazione nuova senza un modello valido fra quelli ammessi: si preseleziona il primo (Opus, o il predefinito di Codex), ragionamento alto se c'è.
  const options = state?.options
  useEffect(() => {
    const first = models?.[0]
    if (!first || !state || state.items.length || state.sessionId) return
    const ok = models.find((m) => m.value === options?.model)?.efforts.includes(options?.effort as CopilotEffort)
    if (ok) return
    const effort = first.efforts.includes('high') ? 'high' : first.efforts.at(-1)!
    void call(window.api.copilotSetOptions(first.value, effort)).then((r) => r && setState((prev) => (prev ? { ...prev, options: r.options } : prev)))
  }, [models, options?.model, options?.effort, state?.items.length, state?.sessionId]) // eslint-disable-line react-hooks/exhaustive-deps

  const items = state?.items ?? []
  useLayoutEffect(() => {
    const el = list.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [items, reading])

  if (!state) return <aside className="copilot"><div className="cp-empty muted">Caricamento…</div></aside>

  const running = state.status === 'running'
  const fresh = !state.items.length && !state.sessionId
  const chosen = models?.find((m) => m.value === state.options.model)
  const effort = chosen && state.options.effort && chosen.efforts.includes(state.options.effort) ? state.options.effort : null
  const canSend = state.status === 'idle' && !!text.trim() && (!fresh || (!!chosen && !!effort))

  const canAnalyze = state.status === 'idle' && (!fresh || (!!chosen && !!effort))
  const analyze = async () => {
    stick.current = true
    if (await call(window.api.copilotAnalyze(context))) onAnalyzed()
  }
  const send = async (t = text) => {
    stick.current = true
    if (await call(window.api.copilotSay(t, context))) setText('')
  }
  const setOptions = async (model: string, e: CopilotEffort | null) => {
    const m = models?.find((x) => x.value === model)
    const next = e && m?.efforts.includes(e) ? e : (m?.efforts.includes('high') ? 'high' : m?.efforts.at(-1)) ?? null
    if (!m || !next) return
    const r = await call(window.api.copilotSetOptions(model, next))
    if (r) setState((prev) => (prev ? { ...prev, options: r.options } : prev))
  }
  const openHistory = async () => {
    setReading(null)
    setHistory(await call(window.api.copilotHistory()))
  }

  const modelName = (v: string | null) => (v ? (models?.find((m) => m.value === v)?.displayName ?? v) : null)
  const eng = ENGINE[state.engine]
  const sub = !fresh ? [eng.app, modelName(state.model), state.effort && `ragionamento ${EFFORT_LABEL[state.effort].toLowerCase()}`].filter(Boolean).join(' · ') : ''
  const setEngine = async (e: CopilotEngine) => {
    if (e === state.engine) return
    const r = await call(window.api.copilotSetOptions(null, null, e))
    if (r) setState((prev) => (prev ? { ...prev, ...r, items: prev.items } : prev))
  }

  return (
    <aside className="copilot">
      <header className="cp-head">
        <div className="cp-title">
          <b>Poly · Assistente AI</b>
          {sub && <span className="muted small">{sub}</span>}
        </div>
        <div className="row">
          <button className="btn small ghost" disabled={running} onClick={() => void (history ? setHistory(null) : openHistory())}>
            {history ? 'Chiudi cronologia' : 'Cronologia'}
          </button>
          <button className="btn small ghost" disabled={running || fresh} onClick={() => void call(window.api.copilotReset())} title="Archivia questa conversazione e ne apre una nuova">
            Nuova
          </button>
          <button className="btn small ghost" onClick={onClose} title="Chiudi l’assistente AI" aria-label="Chiudi l’assistente AI">
            ✕
          </button>
        </div>
      </header>

      {state.context && !history && (
        <div className={`cp-context${state.context.percent >= 80 ? ' high' : ''}`} title={`${state.context.tokens.toLocaleString('it-IT')} token su ${state.context.max.toLocaleString('it-IT')}: oltre, ${eng.who} riassume da solo la conversazione`}>
          <span className="cp-meter" aria-hidden>
            <span style={{ width: `${Math.min(100, state.context.percent)}%` }} />
          </span>
          <span>
            Contesto {state.context.percent}% · {kTokens(state.context.tokens)} di {kTokens(state.context.max)}
          </span>
          <button className="btn small ghost" disabled={state.status !== 'idle'} onClick={() => void call(window.api.copilotCompact())}>
            Compatta
          </button>
        </div>
      )}

      <div
        className="cp-list"
        ref={list}
        onScroll={(e) => {
          const el = e.currentTarget
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
        }}
      >
        {history ? (
          reading ? (
            <>
              <div className="row cp-reading">
                <button className="btn small ghost" onClick={() => setReading(null)}>
                  ← Cronologia
                </button>
                <button
                  className="btn small primary"
                  onClick={async () => {
                    if (await call(window.api.copilotResume(reading.id))) {
                      setHistory(null)
                      setReading(null)
                    }
                  }}
                >
                  Riprendi questa conversazione
                </button>
              </div>
              {reading.items.map((i) => (
                <Item key={i.id} item={i} />
              ))}
            </>
          ) : !history.length ? (
            <div className="cp-empty muted">Nessuna conversazione archiviata.</div>
          ) : (
            history.map((h) => (
              <button
                key={h.id}
                className="cp-archived"
                onClick={async () => {
                  const c = await call(window.api.copilotArchived(h.id))
                  if (c) setReading(c)
                }}
              >
                <b>{h.title || 'Senza titolo'}</b>
                <span className="muted small">
                  {h.updated ? new Date(h.updated).toLocaleString('it-IT', { dateStyle: 'short', timeStyle: 'short' }) : ''} · {h.messages} messaggi
                  {` · ${ENGINE[h.engine ?? 'claude'].app}`}
                  {h.model ? ` · ${modelName(h.model)}` : ''}
                </span>
              </button>
            ))
          )
        ) : (
          <>
            {state.status === 'checking' && <div className="cp-empty muted">Cerco {eng.app} su questo computer…</div>}
            {state.status === 'unavailable' && <Setup state={state} call={call} />}
            {ready(state) && fresh && (
              <div className="cp-intro">
                <p>
                  L’assistente AI è il <b>{eng.app}</b> installato su questo computer, con il tuo accesso. Legge quello che PolyContext ha rilevato e può cercare sul web.
                  Non modifica nulla da sé: se gli chiedi una modifica prepara un piano, che vedi qui in anteprima e applichi tu, con il backup.
                </p>
                <div className="cp-starters">
                  {starters.map((s) => (
                    <button key={s} className="cp-starter" disabled={!chosen || !effort || state.status !== 'idle'} onClick={() => void send(s)}>
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {state.items.map((i) => (
              <Item key={i.id} item={i} call={call} />
            ))}
            {running && <div className="cp-working muted small">{eng.who} sta lavorando…</div>}
          </>
        )}
      </div>

      {!history && ready(state) && <SignalBar signal={signal} disabled={!canAnalyze} onAnalyze={() => void analyze()} />}

      {!history && (
        <footer className="cp-input">
          {fresh && (
            <div className="cp-options">
              <select className="cp-engine" value={state.engine} disabled={state.status === 'running' || !!state.setup?.running} onChange={(e) => void setEngine(e.target.value as CopilotEngine)} aria-label="Motore" title="Il programma installato che fa da assistente: si sceglie per ogni conversazione nuova">
                <option value="claude">Claude Code</option>
                <option value="codex">Codex</option>
              </select>
              {!ready(state) ? null : modelsError ? (
                <span className="warn-text small">{modelsError}</span>
              ) : !models ? (
                <span className="muted small">Leggo i modelli di {eng.app}…</span>
              ) : (
                <>
                  <select value={chosen?.value ?? ''} onChange={(e) => void setOptions(e.target.value, effort)} aria-label="Modello">
                    {!chosen && <option value="">Scegli il modello…</option>}
                    {models.map((m) => (
                      <option key={m.value} value={m.value}>
                        {m.displayName}
                      </option>
                    ))}
                  </select>
                  <select value={effort ?? ''} disabled={!chosen} onChange={(e) => chosen && void setOptions(chosen.value, e.target.value as CopilotEffort)} aria-label="Ragionamento">
                    {!effort && <option value="">Ragionamento…</option>}
                    {chosen?.efforts.map((e) => (
                      <option key={e} value={e}>
                        Ragionamento {EFFORT_LABEL[e].toLowerCase()}
                      </option>
                    ))}
                  </select>
                </>
              )}
            </div>
          )}
          <textarea
            ref={input}
            rows={draft && text === draft.text ? 8 : 3}
            value={text}
            placeholder={state.status === 'unavailable' ? 'L’assistente AI non è disponibile' : 'Chiedi all’assistente… (Invio per inviare, Maiusc+Invio per andare a capo)'}
            disabled={state.status === 'unavailable' || state.status === 'checking'}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                if (canSend) void send()
              }
            }}
          />
          <div className="row end">
            {error && <span className="warn-text small cp-error">{error}</span>}
            {running ? (
              <button className="btn" onClick={() => void call(window.api.copilotStop())}>
                Interrompi
              </button>
            ) : (
              <button className="btn primary" disabled={!canSend} onClick={() => void send()}>
                Invia
              </button>
            )}
          </div>
        </footer>
      )}
    </aside>
  )
}

const ready = (s: CopilotState) => s.status === 'idle' || s.status === 'running'

const SIGNAL_TITLE: Record<CopilotSignal['level'], string> = {
  worth: 'Vale la pena un’analisi',
  low: 'Poco di nuovo dall’ultima analisi',
  none: 'Niente di nuovo dall’ultima analisi'
}

/** Segnale locale (senza agente) e pulsante Analizza: un messaggio preparato, che parte solo con il clic. */
function SignalBar({ signal, disabled, onAnalyze }: { signal?: CopilotSignal; disabled: boolean; onAnalyze: () => void }) {
  const title = !signal ? 'Calcolo i suggerimenti…' : signal.level === 'none' && !signal.lastAnalysis ? 'Nessun suggerimento da PolyContext' : SIGNAL_TITLE[signal.level]
  const since = signal?.lastAnalysis ? ` · ultima analisi ${new Date(signal.lastAnalysis).toLocaleString('it-IT', { dateStyle: 'short', timeStyle: 'short' })}` : ''
  return (
    <div className={`cp-signal ${signal?.level ?? ''}`}>
      <div className="row">
        <span>
          {signal?.level === 'worth' && <span className="signal-dot" style={{ marginLeft: 0, marginRight: 6 }} aria-hidden />}
          <b>{title}</b>
          <span className="muted">{since}</span>
        </span>
        <button className="btn small" disabled={disabled} onClick={onAnalyze} title="Chiede all’assistente AI di analizzare la configurazione, partendo da quello che PolyContext ha già trovato. Usa il tuo abbonamento.">
          Analizza
        </button>
      </div>
      {signal && signal.level !== 'none' && signal.reasons.length > 0 && (
        <ul>
          {signal.reasons.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      )}
    </div>
  )
}

function Setup({ state, call }: { state: CopilotState; call: Call }) {
  const s = state.setup
  return (
    <div className="cp-setup">
      <p>{state.problem}</p>
      {s?.running ? (
        <>
          <p className="muted small">{s.step === 'install' ? 'Installo Claude Code con l’installer ufficiale…' : `Aspetto che tu entri con il tuo account ${ENGINE[state.engine].account} nel browser…`}</p>
          {s.url && (
            <p className="small">
              Se il browser non si è aperto:{' '}
              <a href={s.url} target="_blank" rel="noreferrer noopener">
                apri la pagina di accesso
              </a>
            </p>
          )}
          {s.step === 'login' && (
            <button className="btn small" onClick={() => void call(window.api.copilotSetup(true))}>
              Annulla
            </button>
          )}
        </>
      ) : (
        <>
          {s?.error && <pre className="cp-errtext">{s.error}</pre>}
          {state.fix && (
            <button className="btn primary" onClick={() => void call(window.api.copilotSetup())}>
              {state.fix === 'install' ? 'Installa Claude Code' : `Accedi a ${ENGINE[state.engine].account}`}
            </button>
          )}
        </>
      )}
    </div>
  )
}

/** call assente: conversazione archiviata, in sola lettura. */
function Item({ item, call }: { item: CopilotItem; call?: Call }) {
  const [open, setOpen] = useState(false)
  switch (item.kind) {
    case 'plan':
      return <PlanCard key={item.plan.id} item={item} call={call} />
    case 'user':
      return <div className="cp-user">{item.text}</div>
    case 'assistant':
      return (
        <div className="cp-assistant">
          <Markdown text={item.text} />
        </div>
      )
    case 'tool':
      return (
        <div className={`cp-tool${item.error ? ' err' : ''}`}>
          <button className="cp-tool-line" onClick={() => setOpen(!open)} disabled={!item.result}>
            <span aria-hidden>{item.result === null ? '…' : item.error ? '✕' : '✓'}</span> {item.summary}
          </button>
          {open && item.result && <pre className="cp-tool-result">{item.result}</pre>}
        </div>
      )
    case 'info':
      return <div className="cp-info muted small">{item.text}</div>
    case 'error':
      return <pre className="cp-errtext">{item.text}</pre>
  }
}

const PLAN_STATUS: Record<Extract<CopilotItem, { kind: 'plan' }>['status'], string> = {
  ready: 'da decidere',
  expired: 'anteprima scaduta',
  applied: 'applicato',
  discarded: 'scartato'
}

/** Un piano proposto da Claude: le stesse operazioni da spuntare della finestra dei piani, applicate solo con un clic. */
function PlanCard({ item, call }: { item: Extract<CopilotItem, { kind: 'plan' }>; call?: Call }) {
  const checks = usePlanChecks(item.plan)
  const [busy, setBusy] = useState(false)
  const ready = item.status === 'ready' && !!call
  const n = checks.checked.size
  const backups = item.plan.actions.filter((a) => checks.checked.has(a.id) && a.backup).length
  const act = async (p: () => Promise<Result<CopilotState>>) => {
    if (!call) return
    setBusy(true)
    await call(p())
    setBusy(false)
  }
  const r = item.result
  return (
    <div className={`cp-plan ${item.status}`}>
      <div className="cp-plan-head">
        <b>{item.title}</b>
        <span className="tag">{PLAN_STATUS[item.status]}</span>
      </div>
      {(item.status === 'ready' || item.status === 'expired') && (
        <>
          {ready && (
            <p className="small muted">
              Niente è stato ancora modificato. Spunta le operazioni da eseguire.{backups > 0 && ` ${backups} spostano qualcosa nel backup prima di scrivere.`}
            </p>
          )}
          <PlanChecklist plan={item.plan} checks={checks} disabled={!ready || busy} />
          {item.plan.warnings.length > 0 && (
            <ul className="issues warn-text small">
              {item.plan.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          )}
        </>
      )}
      {item.status === 'discarded' && <p className="small muted">{item.plan.actions.length} operazioni proposte, nessuna eseguita.</p>}
      {r && (
        <div className="small">
          <b>
            {r.applied} {r.applied === 1 ? 'operazione eseguita' : 'operazioni eseguite'}
          </b>
          {r.committed && ' · commit registrato nell’archivio'}
          {r.backupId && ` · backup ${r.backupId}`}
          {r.skipped.map((x) => (
            <div key={x.id} className="warn-text">
              Saltata: {x.reason}
            </div>
          ))}
          {r.failed.map((x) => (
            <div key={x.id} className="divergent">
              Errore: {x.error}
            </div>
          ))}
        </div>
      )}
      {item.error && <p className="warn-text small">{item.error}</p>}
      {call && item.status !== 'applied' && (
        <div className="row end">
          {item.status === 'ready' ? (
            <>
              <button className="btn small ghost" disabled={busy} onClick={() => void act(() => window.api.copilotDiscardPlan(item.id))}>
                Scarta
              </button>
              <button className="btn small primary" disabled={busy || !n} onClick={() => void act(() => window.api.copilotApplyPlan(item.id, [...checks.checked]))}>
                Applica {n} {n === 1 ? 'operazione' : 'operazioni'}
              </button>
            </>
          ) : (
            <button className="btn small" disabled={busy} onClick={() => void act(() => window.api.copilotRefreshPlan(item.id))}>
              {item.status === 'expired' ? 'Rigenera l’anteprima' : 'Riapri'}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
