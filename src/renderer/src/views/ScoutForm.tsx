import { useEffect, useMemo, useState } from 'react'
import { tr } from '@shared/i18n'
import type { Ctx } from '../App'
import { scoutPrompt } from '../copilot/prompts'

/**
 * Il modulo del valutatore di skill: cosa valutare (link, testo, video) e per dove (in generale o un progetto).
 * Prepara la richiesta nella casella della chat di Poly; la manda l'utente. Se c'è già una conversazione chiede
 * prima se aprirne una nuova o continuare quella.
 */
export function ScoutForm({ ctx }: { ctx: Ctx }) {
  const [material, setMaterial] = useState('')
  const [scope, setScope] = useState('')
  const [choosing, setChoosing] = useState(false)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string>()
  const projects = useMemo(() => [...(ctx.inventory?.projects ?? [])].sort((a, b) => a.name.localeCompare(b.name)), [ctx.inventory])

  // Una conversazione nuova chiuderebbe il turno in corso: finché Poly risponde si può solo continuare quella aperta.
  useEffect(
    () =>
      window.api.onCopilot((e) => {
        if ('state' in e) setRunning(e.state.status === 'running')
      }),
    []
  )

  const inject = () => {
    ctx.ask(scoutPrompt(material, projects.find((p) => p.path === scope)))
    setMaterial('')
  }
  const prepare = async () => {
    setError(undefined)
    const s = await window.api.copilotState(true)
    setRunning(s.status === 'running')
    if (s.items.length || s.sessionId) setChoosing(true)
    else inject()
  }
  const chosen = async (where: string) => {
    setChoosing(false)
    if (where === 'new') {
      const r = await window.api.copilotReset()
      if ('error' in r) return setError(r.error)
    }
    if (where) inject()
  }

  return (
    <div className="scout-form">
      <label htmlFor="scout-material">
        <b>{tr('Valuta skill trovate in rete', 'Evaluate skills found online')}</b>
      </label>
      <textarea
        id="scout-material"
        rows={4}
        value={material}
        onChange={(e) => setMaterial(e.target.value)}
        placeholder={tr(
          'Incolla link (repo GitHub, skills.sh, un post, un video di Instagram, TikTok o YouTube) o il testo che le consiglia…',
          'Paste links (GitHub repo, skills.sh, a post, an Instagram, TikTok or YouTube video) or the text recommending them…'
        )}
      />
      <div className="row between">
        <label className="row small">
          {tr('Per', 'For')}
          <select value={scope} onChange={(e) => setScope(e.target.value)}>
            <option value="">{tr('tutti i progetti (in generale)', 'all projects (in general)')}</option>
            {projects.map((p) => (
              <option key={p.path} value={p.path}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <button className="btn primary" disabled={!material.trim()} onClick={() => void prepare()}>
          {tr('Prepara la richiesta', 'Prepare the request')}
        </button>
      </div>
      {error && <p className="warn-text small">{error}</p>}
      <p className="small muted">
        {tr(
          'La richiesta va nella chat di Poly qui a destra: la controlli e la mandi tu. Per uno screenshot, incollalo nella chat con Ctrl+V.',
          'The request goes to Poly’s chat on the right: you check it and send it. For a screenshot, paste it in the chat with Ctrl+V.'
        )}
      </p>
      {choosing && (
        <dialog
          className="modal"
          aria-labelledby="scout-where"
          ref={(d) => {
            if (d && !d.open) d.showModal()
          }}
          onClose={(e) => void chosen(e.currentTarget.returnValue)}
        >
          <h3 id="scout-where">{tr('Dove metto la richiesta?', 'Where should the request go?')}</h3>
          <p>{tr('Con Poly hai già una conversazione aperta.', 'You already have a conversation open with Poly.')}</p>
          <form method="dialog" className="scout-where">
            <button className="btn primary" value="new" autoFocus={!running} disabled={running}>
              <b>{tr('In una chat nuova (consigliato)', 'In a new chat (recommended)')}</b>
              <span className="small">
                {running
                  ? tr('Disponibile quando Poly finisce di rispondere.', 'Available when Poly finishes replying.')
                  : tr('Poly parte senza il contesto di prima. La conversazione di adesso resta in Cronologia.', 'Poly starts without the earlier context. The current conversation stays in History.')}
              </span>
            </button>
            <button className="btn" value="append" autoFocus={running}>
              <b>{tr('Nella chat aperta', 'In the open chat')}</b>
              <span className="small">{tr('Utile se valuti più skill di seguito e vuoi tenere il filo.', 'Useful when you evaluate several skills in a row and want to keep the thread.')}</span>
            </button>
            <div className="row end">
              <button className="btn ghost" value="">
                {tr('Annulla', 'Cancel')}
              </button>
            </div>
          </form>
        </dialog>
      )}
    </div>
  )
}
