import { useState } from 'react'
import { tr } from '@shared/i18n'
import type { Settings } from '@shared/types'
import type { Ctx } from '../App'

const INTERVALS = [10, 15, 30, 60, 120]

export function Onboarding({ ctx }: { ctx: Ctx }) {
  const suggested = ctx.info.suggestedRoots
  const [roots, setRoots] = useState<string[]>(ctx.settings.projectRoots.length ? ctx.settings.projectRoots : [])
  const [interval, setInterval] = useState(ctx.settings.scanIntervalMin)
  const [autostart, setAutostart] = useState(ctx.settings.autostart)
  const [agentGuide, setAgentGuide] = useState(ctx.settings.agentGuide)
  const [saving, setSaving] = useState(false)
  const [otherPc, setOtherPc] = useState(false)

  const toggle = (p: string) => setRoots((r) => (r.includes(p) ? r.filter((x) => x !== p) : [...r, p]))
  const add = async () => {
    const picked = await window.api.pickFolders()
    setRoots((r) => [...r, ...picked.filter((p) => !r.includes(p))])
  }
  // Le due strade salvano e chiudono; con un archivio già su GitHub la prima vista è «I tuoi PC», pronta per collegarlo.
  const finish = async (patch: Partial<Settings>) => {
    setSaving(true)
    if (otherPc) ctx.goto('cloud', 'existing')
    await ctx.saveSettings({ autostart, agentGuide, onboarded: true, ...patch })
  }
  const extra = roots.filter((r) => !suggested.includes(r))

  return (
    <div className="onboard">
      <div className="onboard-card">
        <h1>{tr('Benvenuto in PolyContext', 'Welcome to PolyContext')}</h1>
        <p className="lead">
          {tr(
            'Dimmi dove tieni i progetti. PolyContext le esplora in background per trovare skill, server MCP e file di istruzioni di Claude, Codex e Orca in ogni repo. Non avvia nulla e non modifica nulla senza una tua azione.',
            'Tell me where you keep your projects. PolyContext explores those folders in the background to find skills, MCP servers and instruction files for Claude, Codex and Orca in every repo. It starts nothing and changes nothing without your action.'
          )}
        </p>

        <h3>{tr('Cartelle dei progetti', 'Project folders')}</h3>
        {suggested.length > 0 && <div className="muted small">{tr('Trovate su questo PC:', 'Found on this PC:')}</div>}
        <ul className="checklist">
          {suggested.map((p) => (
            <li key={p}>
              <label>
                <input type="checkbox" checked={roots.includes(p)} onChange={() => toggle(p)} />
                <code>{p}</code>
              </label>
            </li>
          ))}
          {extra.map((p) => (
            <li key={p}>
              <label>
                <input type="checkbox" checked onChange={() => toggle(p)} />
                <code>{p}</code>
              </label>
            </li>
          ))}
        </ul>
        <button className="btn ghost" onClick={() => void add()}>
          {tr('+ Aggiungi cartella…', '+ Add folder…')}
        </button>

        <h3>{tr('In background', 'In the background')}</h3>
        <div className="row">
          <label>
            {tr('Ri-scansiona ogni', 'Rescan every')}{' '}
            <select value={interval} onChange={(e) => setInterval(Number(e.target.value))}>
              {INTERVALS.map((m) => (
                <option key={m} value={m}>
                  {m < 60 ? tr(`${m} minuti`, `${m} minutes`) : `${m / 60} ${m === 60 ? tr('ora', 'hour') : tr('ore', 'hours')}`}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="row">
          <input type="checkbox" checked={autostart} onChange={(e) => setAutostart(e.target.checked)} />
          {tr(
            `Avvia con il sistema, in tray, con ${ctx.settings.autostartDelaySec / 60} minuti di ritardo e priorità bassa`,
            `Start at login, in the tray, with a ${ctx.settings.autostartDelaySec / 60}-minute delay and low priority`
          )}
        </label>

        <label className="row">
          <input type="checkbox" checked={agentGuide} onChange={e => setAgentGuide(e.target.checked)} />
          {tr('Aggiungi la skill polycontext e i promemoria globali per Claude Code e Codex. Puoi spegnerli anche per progetto.', 'Add the polycontext skill and global reminders for Claude Code and Codex. You can also opt out by project.')}
        </label>

        <h3>{tr('Hai già PolyContext su un altro PC?', 'Do you already have PolyContext on another computer?')}</h3>
        <label className="row">
          <input type="checkbox" checked={otherPc} onChange={(e) => setOtherPc(e.target.checked)} />
          {tr('Collega il tuo archivio su GitHub subito dopo la configurazione', 'Connect your library on GitHub right after the setup')}
        </label>
        <div className="onboard-actions">
          <button
            className="btn primary"
            disabled={!roots.length || saving}
            onClick={() => void finish({ projectRoots: roots, scanIntervalMin: interval })}
          >
            {roots.length
              ? tr(`Inizia con ${roots.length} ${roots.length === 1 ? 'cartella' : 'cartelle'}`, `Start with ${roots.length} ${roots.length === 1 ? 'folder' : 'folders'}`)
              : tr('Seleziona almeno una cartella', 'Select at least one folder')}
          </button>
          <button className="btn link" disabled={saving} onClick={() => void finish({ projectRoots: [] })}>
            {tr('Salta: solo configurazioni globali', 'Skip: global configurations only')}
          </button>
        </div>
      </div>
    </div>
  )
}
