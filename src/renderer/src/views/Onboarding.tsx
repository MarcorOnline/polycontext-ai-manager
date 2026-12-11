import { useState } from 'react'
import type { Ctx } from '../App'

const INTERVALS = [10, 15, 30, 60, 120]

export function Onboarding({ ctx }: { ctx: Ctx }) {
  const suggested = ctx.info.suggestedRoots
  const [roots, setRoots] = useState<string[]>(ctx.settings.projectRoots.length ? ctx.settings.projectRoots : [])
  const [interval, setInterval] = useState(ctx.settings.scanIntervalMin)
  const [autostart, setAutostart] = useState(ctx.settings.autostart)
  const [saving, setSaving] = useState(false)

  const toggle = (p: string) => setRoots((r) => (r.includes(p) ? r.filter((x) => x !== p) : [...r, p]))
  const add = async () => {
    const picked = await window.api.pickFolders()
    setRoots((r) => [...r, ...picked.filter((p) => !r.includes(p))])
  }
  const extra = roots.filter((r) => !suggested.includes(r))

  return (
    <div className="onboard">
      <div className="onboard-card">
        <h1>Benvenuto in PolyContext</h1>
        <p className="lead">
          Dimmi dove tieni i progetti. PolyContext le esplora in background per trovare skill, server MCP e file di istruzioni di Claude, Codex e
          Orca in ogni repo. Non avvia nulla e non modifica nulla senza una tua azione.
        </p>

        <h3>Cartelle dei progetti</h3>
        {suggested.length > 0 && <div className="muted small">Trovate su questo PC:</div>}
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
          + Aggiungi cartella…
        </button>

        <h3>In background</h3>
        <div className="row">
          <label>
            Ri-scansiona ogni{' '}
            <select value={interval} onChange={(e) => setInterval(Number(e.target.value))}>
              {INTERVALS.map((m) => (
                <option key={m} value={m}>
                  {m < 60 ? `${m} minuti` : `${m / 60} ${m === 60 ? 'ora' : 'ore'}`}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="row">
          <input type="checkbox" checked={autostart} onChange={(e) => setAutostart(e.target.checked)} />
          Avvia con il sistema, in tray, con {ctx.settings.autostartDelaySec / 60} minuti di ritardo e priorità bassa
        </label>

        <div className="onboard-actions">
          <button
            className="btn primary"
            disabled={!roots.length || saving}
            onClick={async () => {
              setSaving(true)
              await ctx.saveSettings({ projectRoots: roots, scanIntervalMin: interval, autostart, onboarded: true })
            }}
          >
            {roots.length ? `Inizia con ${roots.length} ${roots.length === 1 ? 'cartella' : 'cartelle'}` : 'Seleziona almeno una cartella'}
          </button>
          <button className="btn link" disabled={saving} onClick={() => void ctx.saveSettings({ projectRoots: [], autostart, onboarded: true })}>
            Salta: solo configurazioni globali
          </button>
        </div>
      </div>
    </div>
  )
}
