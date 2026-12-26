import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { CONSOLE_MINUTES, consolePrompt, visibleText, type ConsoleOrigin, type ConsoleRequest, type ConsoleRun, type ConsoleState } from '@shared/console'
import { locale, tr } from '@shared/i18n'
import { SHELL_NAME, type ScriptShell } from '@shared/script'
import type { Ctx } from '../App'
import { AskButton } from '../copilot/AskButton'

/** Quello che c'è nel modulo: sta in App, così resta cambiando scheda. shell e cwd vuote: le predefinite. */
export interface ConsoleDraft {
  shell?: ScriptShell
  command: string
  cwd?: string
  minutes: number
  from?: ConsoleOrigin
}
export const EMPTY_DRAFT: ConsoleDraft = { command: '', minutes: 5 }

/**
 * La Console: un comando alla volta, con shell e cartella in vista. Ogni comando passa dalla finestra di conferma del main.
 * L'uscita arriva già mascherata e va a Poly solo se l'utente la manda.
 */
export function ConsoleView({ ctx, draft, setDraft }: { ctx: Ctx; draft: ConsoleDraft; setDraft: (d: ConsoleDraft) => void }) {
  const [state, setState] = useState<ConsoleState>()
  const [asking, setAsking] = useState(false)
  const [error, setError] = useState<string>()
  const projects = useMemo(() => [...(ctx.inventory?.projects ?? [])].sort((a, b) => a.name.localeCompare(b.name)), [ctx.inventory])

  useEffect(() => {
    // Gli eventi arrivati prima dello stato iniziale sono già compresi: il main manda sempre il comando intero.
    const off = window.api.onConsole((run) =>
      setState((s) => s && { ...s, runs: s.runs.some((r) => r.id === run.id) ? s.runs.map((r) => (r.id === run.id ? run : r)) : [run, ...s.runs] })
    )
    void window.api.consoleState().then(setState, (e: Error) => setError(e.message))
    return off
  }, [])

  if (!state) return error ? <p className="warn-text">{error}</p> : null
  const shell = draft.shell ?? state.shells[0]
  const missing = !!shell && !state.shells.includes(shell)
  const cwd = draft.cwd ?? state.home
  const running = state.runs.some((r) => r.status === 'running')
  const known = cwd === state.home || projects.some((p) => p.path === cwd)
  const hidden = visibleText(draft.command) !== draft.command.replace(/\r\n/g, '\n')
  const ready = !!shell && !missing && !!draft.command.trim() && !running && !asking

  const run = async () => {
    if (!ready) return
    setError(undefined)
    setAsking(true)
    const req: ConsoleRequest = { shell, command: draft.command, cwd, minutes: draft.minutes, from: draft.from }
    try {
      const r = await window.api.consoleRun(req)
      if ('error' in r) setError(r.error)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setAsking(false)
    }
  }
  const pick = async () => {
    const dir = (await window.api.pickFolders(true))[0]
    if (dir) setDraft({ ...draft, cwd: dir })
  }

  return (
    <div className="stack console-view">
      <p className="lead">
        {tr('Esegui un comando senza uscire da PolyContext. Prima di ogni comando una finestra ti mostra cosa parte e dove.', 'Run a command without leaving PolyContext. Before every command a dialog shows what runs and where.')}
      </p>
      <form
        className="console-form"
        onSubmit={(e) => {
          e.preventDefault()
          void run()
        }}
      >
        <div className="console-where">
          <label>
            {tr('Shell', 'Shell')}
            <select value={shell} onChange={(e) => setDraft({ ...draft, shell: e.target.value as ScriptShell })}>
              {missing && <option value={shell}>{SHELL_NAME[shell]} ({tr('non trovata', 'not found')})</option>}
              {state.shells.map((s) => (
                <option key={s} value={s}>{s === 'bash' && ctx.info.platform === 'win32' ? 'Git Bash' : SHELL_NAME[s]}</option>
              ))}
            </select>
          </label>
          <label className="console-folder">
            {tr('Cartella', 'Folder')}
            <select value={cwd} onChange={(e) => setDraft({ ...draft, cwd: e.target.value })} title={cwd}>
              <option value={state.home}>{tr('La tua home', 'Your home')} · {state.home}</option>
              {!known && <option value={cwd}>{visibleText(cwd)}</option>}
              {projects.map((p) => (
                <option key={p.path} value={p.path}>{p.name} · {p.path}</option>
              ))}
            </select>
          </label>
          <button type="button" className="btn" onClick={() => void pick()}>{tr('Sfoglia…', 'Browse…')}</button>
          <label>
            {tr('Tempo massimo', 'Time limit')}
            <select value={draft.minutes} onChange={(e) => setDraft({ ...draft, minutes: Number(e.target.value) })}>
              {CONSOLE_MINUTES.map((m) => (
                <option key={m} value={m}>{m} min</option>
              ))}
            </select>
          </label>
        </div>
        <label className="console-command">
          {tr('Comando', 'Command')}
          <textarea
            value={draft.command}
            spellCheck={false}
            autoCapitalize="off"
            autoFocus
            aria-describedby="console-hint"
            placeholder={ctx.info.platform === 'win32' ? 'claude mcp list' : 'git status'}
            onChange={(e) => setDraft({ ...draft, command: e.target.value, from: e.target.value.trim() ? draft.from : undefined })}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey) || e.nativeEvent.isComposing) return
              e.preventDefault()
              void run()
            }}
          />
        </label>
        {draft.from && (
          <p className={draft.from === 'poly-outside' ? 'note warn' : 'small muted'}>
            {draft.from === 'poly-outside'
              ? tr('L’ha scritto Poly in una chat che ha letto testi di terzi, che potrebbero averlo suggerito. Controllalo riga per riga.', 'Poly wrote it in a chat that read third-party text, which may have suggested it. Check it line by line.')
              : tr('L’ha scritto Poly: controllalo prima di eseguirlo.', 'Poly wrote it: check it before running it.')}
          </p>
        )}
        {hidden && <p className="note warn">{tr('Il comando contiene caratteri invisibili: li vedi segnati nella conferma.', 'The command contains invisible characters: the confirmation shows them marked.')}</p>}
        <div className="row between">
          <span id="console-hint" className="small muted">
            {tr('I comandi che fanno domande o aprono un’interfaccia nel terminale qui non funzionano.', 'Commands that ask questions or open a terminal interface don’t work here.')}
          </span>
          <button type="submit" className="btn primary" disabled={!ready} title={tr('Ctrl+Invio, poi la conferma', 'Ctrl+Enter, then the confirmation')}>
            {tr('Esegui…', 'Run…')}
          </button>
        </div>
        {error && <p className="note err" role="alert">{error}</p>}
      </form>

      {state.runs.length > 0 && (
        <section className="stack-sm">
          <div className="row between">
            <h2>{tr('Comandi eseguiti', 'Commands run')}</h2>
            <button className="btn link small" disabled={state.runs.every((r) => r.status === 'running')} onClick={() => void window.api.consoleClear().then(setState)}>
              {tr('Svuota', 'Clear')}
            </button>
          </div>
          {state.runs.map((r) => (
            <RunCard key={r.id} run={r} onAsk={() => ctx.ask(consolePrompt(r))} onReuse={() => setDraft({ shell: r.shell, command: r.command, cwd: r.cwd, minutes: r.minutes })} />
          ))}
          <p className="small muted">
            {tr('I segreti riconosciuti sono sostituiti da ***. L’elenco sparisce quando chiudi PolyContext e Poly non lo vede, a meno che tu non glielo mandi.', 'Recognized secrets are replaced with ***. The list disappears when you quit PolyContext, and Poly doesn’t see it unless you send it.')}
          </p>
        </section>
      )}
    </div>
  )
}

function RunCard({ run, onAsk, onReuse }: { run: ConsoleRun; onAsk: () => void; onReuse: () => void }) {
  const out = useRef<HTMLPreElement>(null)
  const stick = useRef(true)
  const [copied, setCopied] = useState(false)
  useLayoutEffect(() => {
    if (stick.current && out.current) out.current.scrollTop = out.current.scrollHeight
  }, [run.out])
  const live = run.status === 'running'
  const good = run.status === 'done' && run.code === 0
  const seconds = run.endedAt ? (Date.parse(run.endedAt) - Date.parse(run.startedAt)) / 1000 : 0
  const status = live
    ? tr('In corso…', 'Running…')
    : run.status === 'stopped'
      ? tr('Fermato', 'Stopped')
      : run.status === 'timeout'
        ? tr(`Fermato dopo ${run.minutes} min`, `Stopped after ${run.minutes} min`)
        : run.status === 'error'
          ? tr('Non è partito', 'Did not start')
          : good
            ? tr('Riuscito', 'Succeeded')
            : tr(`Uscito con codice ${run.code ?? '?'}`, `Exited with code ${run.code ?? '?'}`)
  return (
    <article className="console-run">
      <header className="row">
        <span role="status" className={`pill ${live ? 'run' : good ? 'ok' : 'err'}`}>{status}</span>
        <span className="small muted">
          {SHELL_NAME[run.shell]} · {new Date(run.startedAt).toLocaleTimeString(locale())}
          {run.endedAt && ` · ${seconds.toLocaleString(locale(), { maximumFractionDigits: 1 })} s`}
        </span>
        {live && <button className="btn small danger" onClick={() => void window.api.consoleStop()}>{tr('Ferma', 'Stop')}</button>}
      </header>
      <pre className="console-cmd"><code>{run.command}</code></pre>
      <div className="small muted console-cwd">{run.cwd}</div>
      {run.cut && <div className="small muted">{tr('Le prime righe non ci sono più: qui c’è la fine.', 'The first lines are gone: this is the end.')}</div>}
      {run.out ? (
        <pre
          ref={out}
          className="console-out"
          tabIndex={0}
          aria-label={tr('Uscita del comando', 'Command output')}
          onScroll={(e) => {
            const el = e.currentTarget
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 20
          }}
        >
          {run.out}
        </pre>
      ) : (
        !live && <div className="small muted">{tr('Nessuna uscita.', 'No output.')}</div>
      )}
      {!live && (
        <footer className="row">
          <AskButton onAsk={onAsk} />
          <button className="btn small ghost" onClick={onReuse}>{tr('Riusa', 'Reuse')}</button>
          {run.out && (
            <button
              className="btn small ghost"
              onClick={() =>
                void navigator.clipboard.writeText(run.out).then(() => {
                  setCopied(true)
                  setTimeout(() => setCopied(false), 1500)
                }, () => undefined)
              }
            >
              {copied ? tr('Copiata', 'Copied') : tr('Copia l’uscita', 'Copy output')}
            </button>
          )}
        </footer>
      )}
    </article>
  )
}
