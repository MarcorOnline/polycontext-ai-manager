import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { COPILOT_MAX_IMAGES, type CopilotArchived, type CopilotChoiceAction, type CopilotEffort, type CopilotEngine, type CopilotEvent, type CopilotImageInput, type CopilotItem, type CopilotModel, type CopilotSignal, type CopilotState, type SyncPlan } from '@shared/types'
import { locale, tr } from '@shared/i18n'
import { PLACEHOLDER } from './prompts'
import { checkGroup, defaultChecks, DiffView, PlanChecklist, RiskConfirm, riskyChecked, toggleCheck, type PlanChecks } from '../views/SyncView'
import { applyLabel, canUndo, checkedItems, checkHint, planLabel } from '@shared/plans'
import { SetIcon } from '../views/InventorySets'
import { Markdown } from './Markdown'
import type { ConsoleRun } from '@shared/console'

const EFFORT_LABEL: Record<CopilotEffort, string> = {
  low: tr('Basso', 'Low'),
  medium: tr('Medio', 'Medium'),
  high: tr('Alto', 'High'),
  xhigh: tr('Molto alto', 'Very high'),
  max: tr('Massimo', 'Max')
}
/** Il programma installato e chi lavora: «Cerco Claude Code», «Codex sta lavorando». */
const ENGINE: Record<CopilotEngine, { app: string; who: string; account: string }> = {
  claude: { app: 'Claude Code', who: 'Claude', account: 'Claude' },
  codex: { app: 'Codex', who: 'Codex', account: 'ChatGPT' }
}

type Result<T> = T | { error: string }
type Call = <T>(p: Promise<Result<T>>) => Promise<T | null>
const failed = <T,>(r: Result<T>): r is { error: string } => !!r && typeof r === 'object' && 'error' in r && typeof (r as { error: unknown }).error === 'string'

type PlanItem = Extract<CopilotItem, { kind: 'plan' }>
/** Conversazione archiviata: le spunte non si cambiano. */
const fixedChecks = (plan: SyncPlan): PlanChecks => ({ checked: defaultChecks(plan), toggle: () => {}, group: checkGroup })

/** Uno screenshot pronto da mandare: ridotto a 1568 px sul lato lungo (oltre, Claude lo riduce comunque), PNG o, se pesa troppo, JPEG. */
type Shot = CopilotImageInput & { url: string }
const MAX_SIDE = 1568
/** keep: la parte sinistra da tenere, da 0 a 1 (in proporzione, così zoom e densità dello schermo non contano). */
async function toShot(file: Blob, keep = 1): Promise<Shot> {
  const bmp = await createImageBitmap(file)
  const w = Math.max(1, Math.round(bmp.width * keep))
  const k = Math.min(1, MAX_SIDE / Math.max(w, bmp.height))
  const c = document.createElement('canvas')
  c.width = Math.max(1, Math.round(w * k))
  c.height = Math.max(1, Math.round(bmp.height * k))
  c.getContext('2d')!.drawImage(bmp, 0, 0, w, bmp.height, 0, 0, c.width, c.height)
  bmp.close()
  let url = c.toDataURL('image/png')
  if (url.length > 3_500_000) url = c.toDataURL('image/jpeg', 0.85)
  const comma = url.indexOf(',')
  return { mime: url.slice(5, url.indexOf(';')), data: url.slice(comma + 1), url }
}

const kTokens = (n: number) => (n >= 1000 ? `${Math.round(n / 1000).toLocaleString(locale())}k` : String(n))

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
  /** Esempi di richieste (scheda del valutatore), solo prima del primo messaggio: al posto delle domande iniziali, vanno nella casella con il segnaposto selezionato. */
  examples?: string[]
}

export function CopilotPanel({ context, onClose, signal, onAnalyzed, starters, draft, examples }: PanelProps) {
  const { state, setState, error, models, modelsError, call } = useCopilot()
  const [text, setText] = useState('')
  const [history, setHistory] = useState<CopilotArchived[] | null>(null)
  const [reading, setReading] = useState<(CopilotArchived & { items: CopilotItem[] }) | null>(null)
  const list = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const panel = useRef<HTMLElement>(null)
  const stick = useRef(true)
  // Le spunte dei piani stanno qui, non nelle schede: la scheda nella chat e il riepilogo in fondo ne condividono una sola.
  // Per id del piano: un piano rigenerato riparte dalle spunte predefinite.
  const [checks, setChecks] = useState<Record<string, Set<string>>>({})
  const [picked, setPicked] = useState<Set<string>>(() => new Set())
  const [bulk, setBulk] = useState(false)
  const [confirmBulk, setConfirmBulk] = useState<PlanItem[] | null>(null)
  // Screenshot incollati, trascinati o scelti: partono con il messaggio.
  const [shots, setShots] = useState<Shot[]>([])
  const [shotError, setShotError] = useState<string | null>(null)
  const picker = useRef<HTMLInputElement>(null)
  const addShots = async (files: File[]) => {
    const imgs = files.filter((f) => f.type.startsWith('image/'))
    if (!imgs.length) return
    setShotError(null)
    const room = COPILOT_MAX_IMAGES - shots.length
    if (imgs.length > room) setShotError(tr(`Al massimo ${COPILOT_MAX_IMAGES} immagini per messaggio.`, `At most ${COPILOT_MAX_IMAGES} images per message.`))
    const ready: Shot[] = []
    for (const f of imgs.slice(0, Math.max(0, room))) {
      try {
        ready.push(await toShot(f))
      } catch {
        setShotError(tr('Non riesco a leggere questa immagine.', 'Can’t read this image.'))
      }
    }
    if (ready.length) setShots((prev) => [...prev, ...ready].slice(0, COPILOT_MAX_IMAGES))
  }

  // Allega › Schermata: quello che si vede accanto alla chat, senza la chat. Resta nella casella come uno screenshot incollato.
  const captureView = async () => {
    setShotError(null)
    try {
      const keep = panel.current!.getBoundingClientRect().left / window.innerWidth
      const shot = await toShot(new Blob([await window.api.copilotCapture()], { type: 'image/png' }), keep)
      setShots((prev) => [...prev, shot].slice(0, COPILOT_MAX_IMAGES))
      input.current?.focus()
    } catch {
      setShotError(tr('Non riesco a catturare la schermata.', 'Can’t capture the view.'))
    }
  }

  // Testo nella casella, che non parte: cursore in fondo, o selezionato il segnaposto [ … ] di un esempio, per incollarci sopra.
  const fill = (t: string, example = false) => {
    setHistory(null)
    setReading(null)
    setText(t)
    requestAnimationFrame(() => {
      const el = input.current
      if (!el) return
      el.focus()
      const m = example && PLACEHOLDER.exec(el.value)
      if (m) el.setSelectionRange(m.index, m.index + m[0].length)
      else {
        el.setSelectionRange(el.value.length, el.value.length)
        el.scrollTop = el.scrollHeight
      }
    })
  }
  // «Chiedi a Poly»: il testo va nella casella, non parte. Si torna alla conversazione se era aperta la cronologia.
  useEffect(() => {
    if (draft) fill(draft.text)
  }, [draft]) // eslint-disable-line react-hooks/exhaustive-deps

  // Preseleziona una volta per chat, poi rispetta la scelta manuale.
  const initialized = useRef<CopilotEngine | null>(null)
  const options = state?.options
  useEffect(() => {
    const first = models?.[0]
    if (!first || !state || state.items.length || state.sessionId) {
      initialized.current = null
      return
    }
    const ok = models.find((m) => m.value === options?.model)?.efforts.includes(options?.effort as CopilotEffort)
    const prefer = /opus[ -]5[.-]6\b/i.test(first.value + ' ' + first.displayName) || first.value === 'gpt-6.3-astra'
    const initial = initialized.current !== state.engine
    initialized.current = state.engine
    if (ok && (!initial || !prefer || first.value === options?.model)) return
    const effort = first.efforts.includes('high') ? 'high' : first.efforts.at(-1)!
    void call(window.api.copilotSetOptions(first.value, effort)).then((r) => r && setState((prev) => (prev ? { ...prev, options: r.options } : prev)))
  }, [models, options?.model, options?.effort, state?.items.length, state?.sessionId]) // eslint-disable-line react-hooks/exhaustive-deps

  const items = state?.items ?? []
  useLayoutEffect(() => {
    const el = list.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [items, reading, text]) // text: la casella cresce e accorcia la chat, che resta in fondo

  if (!state) return <aside className="copilot"><div className="cp-empty muted">{tr('Caricamento…', 'Loading…')}</div></aside>

  const running = state.status === 'running'
  const fresh = !state.items.length && !state.sessionId
  const chosen = models?.find((m) => m.value === state.options.model)
  const effort = chosen && state.options.effort && chosen.efforts.includes(state.options.effort) ? state.options.effort : null
  const canSend = state.status === 'idle' && (!!text.trim() || shots.length > 0) && (!fresh || (!!chosen && !!effort))

  const noShots = state.status === 'unavailable' || state.status === 'checking' || shots.length >= COPILOT_MAX_IMAGES

  const canAnalyze = state.status === 'idle' && (!fresh || (!!chosen && !!effort))
  const analyze = async () => {
    stick.current = true
    if (await call(window.api.copilotAnalyze(context))) onAnalyzed()
  }
  const send = async () => {
    stick.current = true
    const imgs = shots.map(({ mime, data }) => ({ mime, data }))
    if (await call(window.api.copilotSay(text, context, imgs.length ? imgs : undefined))) {
      setText('')
      setShots([])
      setShotError(null)
    }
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

  const checksFor = (plan: SyncPlan): PlanChecks => ({
    checked: checks[plan.id] ?? defaultChecks(plan),
    group: checkGroup,
    toggle: (a, on) => setChecks((prev) => ({ ...prev, [plan.id]: toggleCheck(plan, prev[plan.id] ?? defaultChecks(plan), a, on) }))
  })
  const pending = state.items.filter((i): i is PlanItem => i.kind === 'plan' && i.status === 'ready')
  // Applicare dal riepilogo è come premere Applica su ogni scheda: uno dopo l'altro, nell'ordine della chat, con le operazioni spuntate.
  // Un piano che fallisce o è scaduto mostra l'errore sulla sua scheda e non ferma gli altri.
  const applyPlans = async (plans: PlanItem[]) => {
    setBulk(true)
    for (const p of plans) {
      const ids = [...checksFor(p.plan).checked]
      if (ids.length) await call(window.api.copilotApplyPlan(p.id, ids))
    }
    setPicked(new Set())
    setBulk(false)
  }
  // Dal riepilogo, come dalla scheda: con elementi a rischio alto spuntati serve la seconda conferma.
  const bulkRisky = (plans: PlanItem[]) => plans.flatMap((p) => riskyChecked(p.plan, checksFor(p.plan).checked))
  const showPlan = (id: string) => {
    stick.current = false
    document.getElementById(`cp-plan-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  const modelName = (v: string | null) => (v ? (models?.find((m) => m.value === v)?.displayName ?? v) : null)
  const eng = ENGINE[state.engine]
  const sub = !fresh ? [eng.app, modelName(state.model), state.effort && tr(`ragionamento ${EFFORT_LABEL[state.effort].toLowerCase()}`, `${EFFORT_LABEL[state.effort].toLowerCase()} reasoning effort`)].filter(Boolean).join(' · ') : ''
  const setEngine = async (e: CopilotEngine) => {
    if (e === state.engine) return
    const r = await call(window.api.copilotSetOptions(null, null, e))
    if (r) setState((prev) => (prev ? { ...prev, ...r, items: prev.items } : prev))
  }

  return (
    <aside className="copilot" ref={panel}>
      <header className="cp-head">
        <div className="cp-title">
          <b>{tr('Poly · Assistente AI', 'Poly · AI Assistant')}</b>
          {sub && <span className="muted small">{sub}</span>}
        </div>
        <div className="row">
          <button className="btn small ghost" disabled={running} onClick={() => void (history ? setHistory(null) : openHistory())}>
            {history ? tr('Chiudi cronologia', 'Close history') : tr('Cronologia', 'History')}
          </button>
          <button className="btn small ghost" disabled={running || fresh} onClick={() => void call(window.api.copilotReset())} title={tr('Archivia questa conversazione e ne apre una nuova', 'Archives this conversation and opens a new one')}>
            {tr('Nuova', 'New')}
          </button>
          <button className="btn small ghost" onClick={onClose} title={tr('Chiudi l’assistente AI', 'Close the AI assistant')} aria-label={tr('Chiudi l’assistente AI', 'Close the AI assistant')}>
            ✕
          </button>
        </div>
      </header>

      {state.context && !history && (
        <div className={`cp-context${state.context.percent >= 80 ? ' high' : ''}`} title={tr(
            `${state.context.tokens.toLocaleString(locale())} token su ${state.context.max.toLocaleString(locale())}: oltre, ${eng.who} riassume da solo la conversazione`,
            `${state.context.tokens.toLocaleString(locale())} of ${state.context.max.toLocaleString(locale())} tokens: beyond that, ${eng.who} summarizes the conversation on its own`
          )}>
          <span className="cp-meter" aria-hidden>
            <span style={{ width: `${Math.min(100, state.context.percent)}%` }} />
          </span>
          <span>
            {tr(
              `Contesto ${state.context.percent}% · ${kTokens(state.context.tokens)} di ${kTokens(state.context.max)}`,
              `Context ${state.context.percent}% · ${kTokens(state.context.tokens)} of ${kTokens(state.context.max)}`
            )}
          </span>
          <button className="btn small ghost" disabled={state.status !== 'idle'} onClick={() => void call(window.api.copilotCompact())}>
            {tr('Compatta', 'Compact')}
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
                  ← {tr('Cronologia', 'History')}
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
                  {tr('Riprendi questa conversazione', 'Resume this conversation')}
                </button>
              </div>
              {reading.items.map((i) => (
                <Item key={i.id} item={i} />
              ))}
            </>
          ) : !history.length ? (
            <div className="cp-empty muted">{tr('Nessuna conversazione archiviata.', 'No archived conversations.')}</div>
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
                <b>{h.title || tr('Senza titolo', 'Untitled')}</b>
                <span className="muted small">
                  {h.updated ? new Date(h.updated).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' }) : ''} ·{' '}
                  {tr(`${h.messages} messaggi`, h.messages === 1 ? '1 message' : `${h.messages} messages`)}
                  {` · ${ENGINE[h.engine ?? 'claude'].app}`}
                  {h.model ? ` · ${modelName(h.model)}` : ''}
                </span>
              </button>
            ))
          )
        ) : (
          <>
            {state.status === 'checking' && <div className="cp-empty muted">{tr(`Cerco ${eng.app} su questo computer…`, `Looking for ${eng.app} on this computer…`)}</div>}
            {state.status === 'unavailable' && <Setup state={state} call={call} />}
            {ready(state) && fresh && (
              <div className="cp-intro">
                <p>
                  {tr('Posso aiutarti a scegliere cosa tenere attivo. Uso', 'I can help you decide what to keep enabled. I use')} <b>{eng.app}</b> {tr('con il tuo account.', 'with your account.')}
                </p>
                <p className="small">{state.options.autoApply
                  ? tr('Le modifiche a basso rischio che mi chiedi si applicano subito, le mie proposte aspettano il tuo clic. Puoi annullarle dalla chat o disattivare l’automatismo in Impostazioni.', 'Low-risk changes you ask for apply immediately, my suggestions wait for your click. Undo them in chat or turn off automatic changes in Settings.')
                  : tr('Puoi controllare ogni piano prima di applicarlo.', 'You can review each plan before applying it.')}</p>
                <details>
                  <summary>{tr('A quali dati accede Poly?', 'What can Poly access?')}</summary>
                  {tr('Leggo l’inventario e le configurazioni con i segreti mascherati. Posso cercare sul web. Per gli altri file di un progetto ti chiedo accesso per questa chat. Ti mostro le differenze e scegli tu cosa applicare.', 'I read the inventory and configuration files with secrets masked. I can search the web. For other project files, I ask for access for this chat. I show you the diff and you choose what to apply.')}
                </details>
                {!examples && starters.length > 0 && <h3>{tr('Scegli una domanda da personalizzare', 'Pick a question to edit')}</h3>}
                <div className="cp-starters">
                  {(examples ? [] : starters).map((s) => (
                    <button key={s} className="cp-starter" disabled={!chosen || !effort || state.status !== 'idle'} onClick={() => fill(s)}>
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {state.items.map((i) => (
              <Item key={i.id} item={i} call={call} checks={checksFor} locked={bulk} runnable={state.status === 'idle'} write={() => input.current?.focus()} />
            ))}
            {running && <div className="cp-working muted small">{tr(`${eng.who} sta lavorando…`, `${eng.who} is working…`)}</div>}
          </>
        )}
      </div>

      {!history && pending.length > 0 && (
        <PlanQueue plans={pending} checksFor={checksFor} picked={picked} setPicked={setPicked} busy={bulk} onApply={(p) => (bulkRisky(p).length ? setConfirmBulk(p) : void applyPlans(p))} onShow={showPlan} />
      )}
      {confirmBulk && (
        <RiskConfirm
          items={bulkRisky(confirmBulk)}
          onCancel={() => setConfirmBulk(null)}
          onConfirm={() => {
            const p = confirmBulk
            setConfirmBulk(null)
            void applyPlans(p)
          }}
        />
      )}

      <RunningCommand />

      {!history && ready(state) && <SignalBar signal={signal} disabled={!canAnalyze} onAnalyze={() => void analyze()} />}

      {!history && (
        <footer className="cp-input">
          {fresh && (
            <div className="cp-options">
              <select className="cp-engine" value={state.engine} disabled={state.status === 'running' || !!state.setup?.running} onChange={(e) => void setEngine(e.target.value as CopilotEngine)} aria-label={tr('Motore', 'Engine')} title={tr('Il programma installato che fa da assistente: si sceglie per ogni conversazione nuova', 'The installed program that acts as the assistant: chosen for each new conversation')}>
                <option value="claude">Claude Code</option>
                <option value="codex">Codex</option>
              </select>
              {!ready(state) ? null : modelsError ? (
                <span className="warn-text small">{modelsError}</span>
              ) : !models ? (
                <span className="muted small">{tr(`Leggo i modelli di ${eng.app}…`, `Reading the ${eng.app} models…`)}</span>
              ) : (
                <>
                  <select value={chosen?.value ?? ''} onChange={(e) => void setOptions(e.target.value, effort)} aria-label={tr('Modello', 'Model')}>
                    {!chosen && <option value="">{tr('Scegli il modello…', 'Choose the model…')}</option>}
                    {models.map((m) => (
                      <option key={m.value} value={m.value}>
                        {m.displayName}
                      </option>
                    ))}
                  </select>
                  <select value={effort ?? ''} disabled={!chosen} onChange={(e) => chosen && void setOptions(chosen.value, e.target.value as CopilotEffort)} aria-label={tr('Ragionamento', 'Reasoning effort')}>
                    {!effort && <option value="">{tr('Ragionamento…', 'Reasoning effort…')}</option>}
                    {chosen?.efforts.map((e) => (
                      <option key={e} value={e}>
                        {tr(`Ragionamento ${EFFORT_LABEL[e].toLowerCase()}`, `${EFFORT_LABEL[e]} reasoning effort`)}
                      </option>
                    ))}
                  </select>
                </>
              )}
            </div>
          )}
          {examples && fresh && !text.trim() && !running && !history && state.status !== 'unavailable' && state.status !== 'checking' && (
            <div className="cp-examples">
              <div className="small muted">{tr('Esempi di richieste: scegline uno e completalo', 'Example requests: pick one and complete it')}</div>
              {examples.map((x) => (
                <button key={x} className="cp-starter" onClick={() => fill(x, true)}>
                  {x}
                </button>
              ))}
            </div>
          )}
          {shots.length > 0 && (
            <div className="cp-shots">
              {shots.map((s, k) => (
                <span key={k} className="cp-shot">
                  <img src={s.url} alt={tr(`Screenshot ${k + 1}`, `Screenshot ${k + 1}`)} />
                  <button className="cp-shot-x" onClick={() => setShots(shots.filter((_, j) => j !== k))} title={tr('Togli l’immagine', 'Remove the image')} aria-label={tr('Togli l’immagine', 'Remove the image')}>
                    ✕
                  </button>
                </span>
              ))}
            </div>
          )}
          <textarea
            ref={input}
            value={text}
            placeholder={
              state.status === 'unavailable'
                ? tr('L’assistente AI non è disponibile', 'The AI assistant is not available')
                : tr(
                    'Chiedi all’assistente… (Invio per inviare, Maiusc+Invio per andare a capo, Ctrl+V per incollare uno screenshot)',
                    'Ask the assistant… (Enter to send, Shift+Enter for a new line, Ctrl+V to paste a screenshot)'
                  )
            }
            disabled={state.status === 'unavailable' || state.status === 'checking'}
            onChange={(e) => setText(e.target.value)}
            onPaste={(e) => {
              const files = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'))
              if (!files.length) return
              // Solo immagine (uno screenshot): niente testo da incollare. Con anche del testo, il testo entra come sempre.
              if (!e.clipboardData.types.includes('text/plain')) e.preventDefault()
              void addShots(files)
            }}
            onDragOver={(e) => {
              if (e.dataTransfer.types.includes('Files')) e.preventDefault()
            }}
            onDrop={(e) => {
              const files = [...e.dataTransfer.files].filter((f) => f.type.startsWith('image/'))
              if (!files.length) return
              e.preventDefault()
              void addShots(files)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                if (canSend) void send()
              }
            }}
          />
          <div className="row end cp-actions">
            {(error || shotError) && <span className="warn-text small cp-error">{error ?? shotError}</span>}
            <input
              ref={picker}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              multiple
              hidden
              onChange={(e) => {
                void addShots([...(e.target.files ?? [])])
                e.target.value = ''
              }}
            />
            <div className="cp-attach">
              <span className="cp-attach-label muted small">
                <SetIcon icon="clip" />
                {tr('Allega', 'Attach')}
              </span>
              <button
                className="btn small ghost"
                disabled={noShots}
                onClick={() => picker.current?.click()}
                title={tr('Scegli un’immagine dal computer (o incollala nella casella con Ctrl+V, o trascinala)', 'Choose an image from your computer (or paste it in the box with Ctrl+V, or drag it)')}
                aria-label={tr('Allega immagine', 'Attach image')}
              >
                <SetIcon icon="image" />
                {tr('Immagine', 'Image')}
              </button>
              <button
                className="btn small ghost"
                disabled={noShots}
                onClick={() => void captureView()}
                title={tr('Allega quello che vedi accanto alla chat. Parte solo quando premi Invia.', 'Attach what you see next to the chat. It’s sent only when you press Send.')}
                aria-label={tr('Allega schermata', 'Attach screenshot')}
              >
                <SetIcon icon="screenshot" />
                {tr('Schermata', 'Screenshot')}
              </button>
            </div>
            {running ? (
              <button className="btn" onClick={() => void call(window.api.copilotStop())}>
                {tr('Interrompi', 'Stop')}
              </button>
            ) : (
              <button className="btn primary" disabled={!canSend} onClick={() => void send()}>
                {tr('Invia', 'Send')}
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
  worth: tr('Vale la pena un’analisi', 'Worth an analysis'),
  low: tr('Poco di nuovo dall’ultima analisi', 'Little new since the last analysis'),
  none: tr('Niente di nuovo dall’ultima analisi', 'Nothing new since the last analysis')
}

/** Segnale locale (senza agente) e pulsante Analizza: un messaggio preparato, che parte solo con il clic. */
/** Il comando in corso, con Ferma: resta qui anche se il blocco che l'ha lanciato non è più a schermo (chat nuova, storico, pannello riaperto). */
function RunningCommand() {
  const [run, setRun] = useState<ConsoleRun | null>(null)
  useEffect(() => {
    let heard = false
    const off = window.api.onConsole((r) => {
      heard = true
      setRun(r.status === 'running' ? r : null)
    })
    void window.api.consoleRunning().then((r) => {
      if (!heard) setRun(r)
    })
    return off
  }, [])
  if (!run) return null
  return (
    <div className="cp-command">
      <span role="status">{tr('Comando in corso', 'Command running')}</span>
      <code title={`${run.command}\n${run.cwd}`}>{run.command}</code>
      <button type="button" className="btn small danger" onClick={() => void window.api.consoleStop(run.id)}>{tr('Ferma', 'Stop')}</button>
    </div>
  )
}

function SignalBar({ signal, disabled, onAnalyze }: { signal?: CopilotSignal; disabled: boolean; onAnalyze: () => void }) {
  const title = !signal
    ? tr('Calcolo i suggerimenti…', 'Computing suggestions…')
    : signal.level === 'none' && !signal.lastAnalysis
      ? tr('Nessun suggerimento da PolyContext', 'No suggestions from PolyContext')
      : SIGNAL_TITLE[signal.level]
  const when = signal?.lastAnalysis ? new Date(signal.lastAnalysis).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' }) : ''
  const since = when ? tr(` · ultima analisi ${when}`, ` · last analysis ${when}`) : ''
  return (
    <div className={`cp-signal ${signal?.level ?? ''}`}>
      <div className="row">
        <span>
          {signal?.level === 'worth' && <span className="signal-dot" style={{ marginLeft: 0, marginRight: 6 }} aria-hidden />}
          <b>{title}</b>
          <span className="muted">{since}</span>
        </span>
        <button className="btn small" disabled={disabled} onClick={onAnalyze} title={tr(
            'Chiede all’assistente AI di analizzare la configurazione, partendo da quello che PolyContext ha già trovato. Usa il tuo abbonamento.',
            'Asks the AI assistant to analyze the configuration, starting from what PolyContext has already found. Uses your subscription.'
          )}
        >
          {tr('Analizza', 'Analyze')}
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
          <p className="muted small">{s.step === 'install'
              ? tr('Installo Claude Code con l’installer ufficiale…', 'Installing Claude Code with the official installer…')
              : tr(`Aspetto che tu entri con il tuo account ${ENGINE[state.engine].account} nel browser…`, `Waiting for you to sign in with your ${ENGINE[state.engine].account} account in the browser…`)}</p>
          {s.url && (
            <p className="small">
              {tr('Se il browser non si è aperto:', 'If the browser didn’t open:')}{' '}
              <a href={s.url} target="_blank" rel="noreferrer noopener">
                {tr('apri la pagina di accesso', 'open the sign-in page')}
              </a>
            </p>
          )}
          {s.step === 'login' && (
            <button className="btn small" onClick={() => void call(window.api.copilotSetup(true))}>
              {tr('Annulla', 'Cancel')}
            </button>
          )}
        </>
      ) : (
        <>
          {s?.error && <pre className="cp-errtext">{s.error}</pre>}
          {state.fix && (
            <button className="btn primary" onClick={() => void call(window.api.copilotSetup())}>
              {state.fix === 'install' ? tr('Installa Claude Code', 'Install Claude Code') : tr(`Accedi a ${ENGINE[state.engine].account}`, `Sign in to ${ENGINE[state.engine].account}`)}
            </button>
          )}
        </>
      )}
    </div>
  )
}

/** Riepilogo in fondo alla chat dei piani ancora da decidere, anche quelli scivolati in alto: si spuntano e si applicano insieme. */
function PlanQueue({ plans, checksFor, picked, setPicked, busy, onApply, onShow }: {
  plans: PlanItem[]
  checksFor: (plan: SyncPlan) => PlanChecks
  picked: Set<string>
  setPicked: (s: Set<string>) => void
  busy: boolean
  onApply: (plans: PlanItem[]) => void
  onShow: (id: string) => void
}) {
  // Un piano senza operazioni spuntate non si può applicare: resta in elenco ma non si seleziona.
  const count = (p: PlanItem) => checksFor(p.plan).checked.size
  const usable = plans.filter((p) => count(p) > 0)
  const chosen = usable.filter((p) => picked.has(p.id))
  const all = usable.length > 0 && chosen.length === usable.length
  const toggle = (id: string, on: boolean) => {
    const n = new Set(picked)
    if (on) n.add(id)
    else n.delete(id)
    setPicked(n)
  }
  // Niente selezionato: il pulsante applica tutti, e lo dice.
  const target = chosen.length ? chosen : usable
  const label = !target.length
    ? tr('Niente da applicare', 'Nothing to apply')
    : !chosen.length
      ? target.length === 1
        ? tr('Applica l’unico piano', 'Apply the only plan')
        : tr(`Applica tutti (${target.length})`, `Apply all (${target.length})`)
      : chosen.length === 1
        ? tr('Applica 1 piano selezionato', 'Apply 1 selected plan')
        : tr(`Applica ${chosen.length} piani selezionati`, `Apply ${chosen.length} selected plans`)
  return (
    <div className="cp-queue">
      <div className="row">
        <label className="row">
          <input
            type="checkbox"
            checked={all}
            ref={(el) => {
              if (el) el.indeterminate = chosen.length > 0 && !all
            }}
            disabled={busy || !usable.length}
            onChange={(e) => setPicked(new Set(e.target.checked ? usable.map((p) => p.id) : []))}
          />
          <b>{plans.length === 1 ? tr('1 piano da decidere', '1 plan to decide') : tr(`${plans.length} piani da decidere`, `${plans.length} plans to decide`)}</b>
        </label>
        <button className="btn small primary" disabled={busy || !target.length} onClick={() => onApply(target)} title={tr(
            'Come premere Applica su ogni piano, nell’ordine della chat, con le operazioni spuntate in ciascuno. Ogni piano fa il suo backup.',
            'Like pressing Apply on each plan, in chat order, with the operations checked in each one. Each plan makes its own backup.'
          )}
        >
          {busy ? tr('Applico…', 'Applying…') : label}
        </button>
      </div>
      <ul>
        {plans.map((p) => {
          const k = count(p)
          const m = p.plan.actions.length
          const title = planLabel(p.title, p.plan)
          const skills = p.plan.kind === 'install' ? p.plan.items?.length : undefined
          const on = skills ? checkedItems(p.plan, checksFor(p.plan).checked).length : k
          return (
            <li key={p.id} className="row">
              <input type="checkbox" checked={k > 0 && picked.has(p.id)} disabled={busy || !k} onChange={(e) => toggle(p.id, e.target.checked)} aria-label={title} />
              <button className="cp-queue-title" onClick={() => onShow(p.id)} title={tr('Mostra il piano nella chat', 'Show the plan in the chat')}>
                {title}
              </button>
              <span className="muted">
                {skills
                  ? on
                    ? tr(`${on} di ${skills} skill`, `${on} of ${skills} skills`)
                    : tr('nessuna skill spuntata', 'no skills checked')
                  : k
                    ? tr(`${k} di ${m}`, `${k} of ${m}`)
                    : tr('nessuna operazione spuntata', 'no operations checked')}
              </span>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

/** call assente: conversazione archiviata, in sola lettura. */
/** runnable: blocchi con il tasto Esegui (conversazione aperta in attesa, risposta finita). */
/** write: porta alla casella della chat («Altro…» di una scheda di scelta). */
function Item({ item, call, checks, locked, runnable, write }: { item: CopilotItem; call?: Call; checks?: (plan: SyncPlan) => PlanChecks; locked?: boolean; runnable?: boolean; write?: () => void }) {
  const [open, setOpen] = useState(false)
  switch (item.kind) {
    case 'plan':
      return <PlanCard key={item.plan.id} item={item} call={call} checks={checks ? checks(item.plan) : fixedChecks(item.plan)} locked={locked} />
    case 'user':
      return (
        <div className="cp-user">
          {item.images?.length ? <UserImages names={item.images} /> : null}
          {item.consoleOutput ? (
            <details>
              <summary>{tr('Uscita inviata a Poly', 'Output sent to Poly')}</summary>
              {item.text}
            </details>
          ) : item.text}
        </div>
      )
    case 'assistant':
      return (
        <div className="cp-assistant">
          <Markdown text={item.text} run={runnable && item.done ? item.id : undefined} />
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
    case 'setup':
      return <SetupCard item={item} call={call} />
    case 'mcp-login':
      return <McpLoginCard item={item} call={call} />
    case 'choice':
      return <ChoiceCard item={item} call={call} idle={!!runnable} write={write} />
    case 'info':
      return <div className="cp-info muted small">{item.text}</div>
    case 'error':
      return <pre className="cp-errtext">{item.text}</pre>
  }
}

/** Gli screenshot di un messaggio, letti dalla cartella dati. Un clic li ingrandisce. */
function UserImages({ names }: { names: string[] }) {
  const [urls, setUrls] = useState<(string | null)[]>([])
  const [big, setBig] = useState<number | null>(null)
  useEffect(() => {
    let live = true
    void Promise.all(names.map((n) => window.api.copilotImage(n))).then((u) => live && setUrls(u))
    return () => {
      live = false
    }
  }, [names])
  return (
    <div className="cp-user-shots">
      {names.map((n, k) =>
        urls[k] ? (
          <img key={n} src={urls[k]!} className={big === k ? 'big' : ''} alt={tr(`Screenshot ${k + 1}`, `Screenshot ${k + 1}`)} onClick={() => setBig(big === k ? null : k)} />
        ) : (
          <span key={n} className="muted small">
            {urls.length ? tr('immagine non più disponibile', 'image no longer available') : '…'}
          </span>
        )
      )}
    </div>
  )
}

/** Un programma che serve all'assistente e manca (SkillSpector, la trascrizione): l'utente decide se installarlo. */
function SetupCard({ item, call }: { item: Extract<CopilotItem, { kind: 'setup' }>; call?: Call }) {
  const [busy, setBusy] = useState(false)
  const act = async (choice: 'install' | 'skip') => {
    if (!call) return
    setBusy(true)
    await call(window.api.copilotToolSetup(item.id, choice))
    setBusy(false)
  }
  const t = SETUP_TEXT[item.tool]()
  return (
    <div className="cp-plan cp-setup">
      <div className="cp-plan-head">
        <b>{t.title}</b>
      </div>
      {item.status === 'ask' && <p className="small">{t.ask}</p>}
      {item.status === 'running' && <p className="small muted">{t.running}</p>}
      {item.status === 'done' && <p className="small">{t.done}</p>}
      {item.status === 'skipped' && <p className="small muted">{t.skipped}</p>}
      {item.status === 'error' && item.text && <pre className="cp-errtext">{item.text}</pre>}
      {call && (item.status === 'ask' || item.status === 'error') && (
        <div className="row end">
          <button className="btn small ghost" disabled={busy} onClick={() => void act('skip')}>
            {tr('Non ora', 'Not now')}
          </button>
          <button className="btn small primary" disabled={busy} onClick={() => void act('install')}>
            {item.status === 'error' ? tr('Riprova', 'Retry') : t.install}
          </button>
        </div>
      )}
    </div>
  )
}

/** Accesso a un server MCP di Claude: il browser si apre solo con il clic su Accedi. */
function McpLoginCard({ item, call }: { item: Extract<CopilotItem, { kind: 'mcp-login' }>; call?: Call }) {
  const act = (choice: 'login' | 'cancel' | 'skip') => call && void call(window.api.copilotMcpLogin(item.id, choice))
  const where = item.project?.split(/[\\/]/).pop()
  return (
    <div className="cp-plan cp-setup">
      <div className="cp-plan-head">
        <b>{tr(`Accesso a ${item.server}`, `Sign in to ${item.server}`)}</b>
      </div>
      {item.status === 'ask' && (
        <p className="small">
          {tr(`Claude Code deve accedere a ${item.where}${where ? ` per ${where}` : ''}. Premi Accedi e completa la pagina che si apre nel browser: poi PolyContext ricontrolla lo stato.`, `Claude Code needs to sign in to ${item.where}${where ? ` for ${where}` : ''}. Press Sign in and complete the page that opens in the browser: PolyContext then checks the status again.`)}
        </p>
      )}
      {item.status === 'running' && <p className="small muted">{tr('Completa l’accesso nel browser. Se l’hai rifiutato o chiuso, premi Annulla.', 'Complete the sign-in in the browser. If you refused or closed it, press Cancel.')}</p>}
      {item.status === 'done' && <p className="small">{tr('Fatto: Claude Code risulta collegato. Le sessioni già aperte lo vedono dopo /mcp o un riavvio.', 'Done: Claude Code is connected. Sessions already open see it after /mcp or a restart.')}</p>}
      {item.status === 'skipped' && <p className="small muted">{tr('Accesso non fatto.', 'Not signed in.')}</p>}
      {item.status === 'error' && item.text && <pre className="cp-errtext">{item.text}</pre>}
      {call && item.status === 'running' && (
        <div className="row end">
          <button className="btn small" onClick={() => act('cancel')}>{tr('Annulla', 'Cancel')}</button>
        </div>
      )}
      {call && (item.status === 'ask' || item.status === 'error') && (
        <div className="row end">
          <button className="btn small ghost" onClick={() => act('skip')}>{tr('Non ora', 'Not now')}</button>
          <button className="btn small primary" onClick={() => act('login')}>{item.status === 'error' ? tr('Riprova', 'Retry') : tr('Accedi', 'Sign in')}</button>
        </div>
      )}
    </div>
  )
}

/** Una scelta fra più interventi: ogni opzione è un pulsante. Un piano si apre in anteprima, non si applica. */
function ChoiceCard({ item, call, idle, write }: { item: Extract<CopilotItem, { kind: 'choice' }>; call?: Call; idle: boolean; write?: () => void }) {
  const [busy, setBusy] = useState(false)
  const act = async (p: () => Promise<Result<CopilotState>>) => {
    if (!call) return
    setBusy(true)
    await call(p())
    setBusy(false)
  }
  const done = item.status === 'done'
  const chosen = item.options.find((o) => o.id === item.chosen)
  const head = `cp-choice-${item.id}`
  return (
    <div className={`cp-plan cp-choice ${item.status}`} role="group" aria-labelledby={head}>
      <div className="cp-plan-head">
        <b id={head}>{item.question}</b>
        <span className="muted small">{done ? tr('scelto', 'chosen') : tr('da decidere', 'to decide')}</span>
      </div>
      <ul>
        {item.options.map((o) => (
          <li key={o.id}>
            <button className="cp-starter cp-option" aria-pressed={done ? o.id === item.chosen : undefined}
              disabled={!call || done || busy || (o.action.type === 'reply' && !idle)} onClick={() => void act(() => window.api.copilotChoose(item.id, o.id))}>
              <span className="cp-option-title">
                {o.id === item.chosen && <span aria-hidden>✓ </span>}
                <b>{o.title}</b>
                {o.recommended && <span className="tag auto">{tr('Consigliata', 'Recommended')}</span>}
              </span>
              <span>{o.effect}</span>
              {o.risk && <span className="warn-text">{tr('Rischio', 'Risk')}: {o.risk}</span>}
              <span className="muted">{choiceNote(o.action)}</span>
            </button>
          </li>
        ))}
      </ul>
      {item.error && <pre className="cp-errtext" role="alert">{item.error}</pre>}
      {item.status === 'skipped' && <p className="muted small">{tr('Rispondi nella casella qui sotto. Puoi ancora scegliere un’opzione.', 'Reply in the box below. You can still pick an option.')}</p>}
      {call && !done && (
        <div className="row end">
          <button className="btn small ghost" disabled={busy} onClick={() => {
            void act(() => window.api.copilotChoose(item.id, null))
            write?.()
          }}>{tr('Altro…', 'Other…')}</button>
        </div>
      )}
      {call && chosen?.action.type === 'ignore' && (
        <div className="row end">
          <button className="btn small" disabled={busy} onClick={() => void act(() => window.api.copilotUndoChoice(item.id))}>{tr('Annulla', 'Undo')}</button>
        </div>
      )}
    </div>
  )
}

/** Cosa succede al clic, in piccolo sotto l'opzione. */
function choiceNote(a: CopilotChoiceAction): string {
  switch (a.type) {
    case 'plan':
      return a.plans.length === 1
        ? tr('Apre l’anteprima: la applichi tu dopo averla vista.', 'Opens the preview: you apply it after reviewing it.')
        : tr(`Apre ${a.plans.length} anteprime: le applichi tu dopo averle viste.`, `Opens ${a.plans.length} previews: you apply them after reviewing them.`)
    case 'ignore':
      return tr(`Motivo: ${a.reason}`, `Reason: ${a.reason}`)
    case 'none':
      return tr('Lascia tutto com’è.', 'Leaves everything as it is.')
    case 'reply':
      return tr(`Manda a Poly: «${a.text}»`, `Sends to Poly: “${a.text}”`)
  }
}

/** I testi della scheda, per programma: funzioni, perché la lingua si sceglie dopo il caricamento. */
const SETUP_TEXT: Record<Extract<CopilotItem, { kind: 'setup' }>['tool'], () => Record<'title' | 'ask' | 'running' | 'done' | 'skipped' | 'install', string>> = {
  skillspector: () => ({
    title: tr('Controllo di sicurezza con SkillSpector', 'Security check with SkillSpector'),
    ask: tr(
      'Per controllare la sicurezza delle skill Poly vuole usare SkillSpector di NVIDIA (open source, Apache 2.0), che qui non c’è. Si installa una volta con uv (Python 3.13, circa 150 MB) e resta sul computer. L’analisi semantica usa il tuo Claude Code, con il tuo accesso.',
      'To check the security of skills Poly wants to use NVIDIA’s SkillSpector (open source, Apache 2.0), which isn’t installed. It is installed once with uv (Python 3.13, about 150 MB) and stays on the computer. The semantic analysis uses your Claude Code, with your sign-in.'
    ),
    running: tr('Installo SkillSpector… può volerci qualche minuto.', 'Installing SkillSpector… it may take a few minutes.'),
    done: tr('SkillSpector è installato. Chiedi a Poly di ripetere il controllo.', 'SkillSpector is installed. Ask Poly to run the check again.'),
    skipped: tr('Non installato: la valutazione usa solo i controlli dell’app.', 'Not installed: the evaluation uses only the app’s checks.'),
    install: tr('Installa SkillSpector', 'Install SkillSpector')
  }),
  whisper: () => ({
    title: tr('Trascrizione dei video con Whisper', 'Video transcription with Whisper'),
    ask: tr(
      'Il video non ha sottotitoli: per sapere cosa si dice Poly vuole trascrivere l’audio con Whisper (whisper-ctranslate2, open source, MIT), che qui non c’è. Gira sul computer, l’audio non esce. Si installa una volta con uv (Python 3.12, circa 280 MB); alla prima trascrizione scarica il modello (circa 480 MB).',
      'The video has no subtitles: to know what is said Poly wants to transcribe the audio with Whisper (whisper-ctranslate2, open source, MIT), which isn’t installed. It runs on the computer, the audio doesn’t leave it. It is installed once with uv (Python 3.12, about 280 MB); the first transcription downloads the model (about 480 MB).'
    ),
    running: tr('Installo Whisper… può volerci qualche minuto.', 'Installing Whisper… it may take a few minutes.'),
    done: tr('Whisper è installato. Chiedi a Poly di guardare di nuovo il video: la prima trascrizione scarica il modello.', 'Whisper is installed. Ask Poly to watch the video again: the first transcription downloads the model.'),
    skipped: tr('Non installato: Poly usa didascalia, sottotitoli e fotogrammi.', 'Not installed: Poly uses the caption, subtitles and frames.'),
    install: tr('Installa Whisper', 'Install Whisper')
  })
}

const PLAN_STATUS: Record<Extract<CopilotItem, { kind: 'plan' }>['status'], string> = {
  ready: tr('da decidere', 'to decide'),
  expired: tr('anteprima scaduta', 'preview expired'),
  applied: tr('applicato', 'applied'),
  discarded: tr('scartato', 'discarded')
}

/** Le operazioni eseguite di un piano applicato, con il diff dei file: si vede cosa è cambiato (anche senza aver chiesto). */
function AppliedList({ item }: { item: PlanItem }) {
  const r = item.result
  const ids = item.appliedIds ? new Set(item.appliedIds) : undefined
  const done = item.plan.actions.filter((a) => (!ids || ids.has(a.id)) && !r?.failed.some((f) => f.id === a.id) && !r?.skipped.some((x) => x.id === a.id))
  if (!done.length || !done.some((a) => a.diff)) return null
  return (
    <ul className="plan-list">
      {done.map((a) => (
        <li key={a.id}>
          <span className="small">{a.detail}</span>
          {a.diff && <DiffView diff={a.diff} />}
        </li>
      ))}
    </ul>
  )
}

/** Un piano proposto da Claude: le stesse operazioni da spuntare della finestra dei piani, applicate solo con un clic. */
function PlanCard({ item, call, checks, locked }: { item: PlanItem; call?: Call; checks: PlanChecks; locked?: boolean }) {
  const [working, setBusy] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const risky = riskyChecked(item.plan, checks.checked)
  const busy = working || !!locked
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
    <div className={`cp-plan ${item.status}`} id={`cp-plan-${item.id}`}>
      <div className="cp-plan-head">
        <b>{planLabel(item.title, item.plan)}</b>
        {item.from && <span className="tag">{tr(`da ${item.from}`, `from ${item.from}`)}</span>}
        <span className={`tag${item.auto && !item.undo?.result ? ' auto' : ''}`}>
          {item.undo?.result ? tr('annullato', 'undone') : item.auto ? tr('applicato senza chiedere', 'applied without asking') : PLAN_STATUS[item.status]}
        </span>
      </div>
      {item.status === 'ready' && item.notAuto && (
        <p className="small muted">{tr(`Da decidere anche con l’applicazione automatica: ${item.notAuto}.`, `To decide even with automatic apply: ${item.notAuto}.`)}</p>
      )}
      {(item.status === 'ready' || item.status === 'expired') && (
        <>
          {ready && (
            <p className="small muted">
              {checkHint(item.plan)}
              {backups > 0 && tr(backups === 1 ? ' 1 sposta qualcosa nel backup prima di scrivere.' : ` ${backups} spostano qualcosa nel backup prima di scrivere.`, backups === 1 ? ' 1 moves something to the backup before writing.' : ` ${backups} move something to the backup before writing.`)}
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
      {item.status === 'discarded' && (
        <p className="small muted">
          {tr(
            `${item.plan.actions.length} operazioni proposte, nessuna eseguita.`,
            item.plan.actions.length === 1 ? '1 operation proposed, none run.' : `${item.plan.actions.length} operations proposed, none run.`
          )}
        </p>
      )}
      {item.status === 'applied' && <AppliedList item={item} />}
      {r && (
        <div className="small">
          <b>
            {r.applied === 1 ? tr('1 operazione eseguita', '1 operation run') : tr(`${r.applied} operazioni eseguite`, `${r.applied} operations run`)}
          </b>
          {r.committed && tr(' · commit registrato nell’archivio', ' · commit recorded in the library')}
          {r.backupId && ` · backup ${r.backupId}`}
          {r.skipped.map((x) => (
            <div key={x.id} className="warn-text">
              {tr('Saltata:', 'Skipped:')} {x.reason}
            </div>
          ))}
          {r.failed.map((x) => (
            <div key={x.id} className="divergent">
              {tr('Errore:', 'Error:')} {x.error}
            </div>
          ))}
        </div>
      )}
      {item.undo && (
        <div className="small">
          {item.undo.result ? (
            <>
              <b>{tr('Annullato:', 'Undone:')}</b>{' '}
              {tr(`ripristinato il backup ${r?.backupId ?? ''}`, `backup ${r?.backupId ?? ''} restored`)}
              {item.undo.result.backupId && tr(` · lo stato di prima dell’annullamento è nel backup ${item.undo.result.backupId}`, ` · the state before undoing is in backup ${item.undo.result.backupId}`)}
              {item.undo.result.failed.map((x) => (
                <div key={x.id} className="divergent">
                  {tr('Errore:', 'Error:')} {x.error}
                </div>
              ))}
            </>
          ) : (
            <span className="divergent">{tr(`Annullamento non riuscito: ${item.undo.error}`, `Undo failed: ${item.undo.error}`)}</span>
          )}
        </div>
      )}
      {item.error && <p className="warn-text small">{item.error}</p>}
      {call && canUndo(item) && (
        <div className="row end">
          <button
            className="btn small"
            disabled={busy}
            title={tr('Rimette com’erano i file che il piano ha cambiato, dal suo backup', 'Puts the files the plan changed back as they were, from its backup')}
            onClick={() => void act(() => window.api.copilotUndoPlan(item.id))}
          >
            {tr('Annulla', 'Undo')}
          </button>
        </div>
      )}
      {confirm && (
        <RiskConfirm
          items={risky}
          onCancel={() => setConfirm(false)}
          onConfirm={() => {
            setConfirm(false)
            void act(() => window.api.copilotApplyPlan(item.id, [...checks.checked]))
          }}
        />
      )}
      {call && item.status !== 'applied' && (
        <div className="row end">
          {item.status === 'ready' ? (
            <>
              <button className="btn small ghost" disabled={busy} onClick={() => void act(() => window.api.copilotDiscardPlan(item.id))}>
                {tr('Scarta', 'Discard')}
              </button>
              <button
                className={`btn small ${risky.length ? 'danger' : 'primary'}`}
                disabled={busy || !n}
                title={risky.length ? tr(`Rischio alto: ${risky.map((i) => i.title).join(', ')}`, `High risk: ${risky.map((i) => i.title).join(', ')}`) : undefined}
                onClick={() => (risky.length ? setConfirm(true) : void act(() => window.api.copilotApplyPlan(item.id, [...checks.checked])))}
              >
                {risky.length ? '⚠ ' : ''}
                {applyLabel(item.plan, checks.checked)}
                {risky.length ? tr(' · rischio alto', ' · high risk') : ''}
              </button>
            </>
          ) : (
            <button className="btn small" disabled={busy} onClick={() => void act(() => window.api.copilotRefreshPlan(item.id))}>
              {item.status === 'expired' ? tr('Rigenera l’anteprima', 'Regenerate the preview') : tr('Riapri', 'Reopen')}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
