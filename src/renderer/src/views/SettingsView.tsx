import { useEffect, useState } from 'react'
import type { CopilotState, Settings } from '@shared/types'
import type { Ctx } from '../App'

export function SettingsView({ ctx }: { ctx: Ctx }) {
  const s = ctx.settings
  const [copilot, setCopilot] = useState<CopilotState>()
  const [excludes, setExcludes] = useState(s.excludeDirs.join(', '))
  const [saved, setSaved] = useState<string>()

  useEffect(() => {
    void window.api.copilotState(true).then(setCopilot)
    return window.api.onCopilot((e) => 'state' in e && setCopilot((prev) => (prev ? { ...prev, ...e.state } : prev)))
  }, [])

  const save = async (patch: Partial<Settings>, msg = 'Salvato') => {
    await ctx.saveSettings(patch)
    setSaved(msg)
    setTimeout(() => setSaved(undefined), 1800)
  }
  const num = (k: keyof Settings) => (e: React.ChangeEvent<HTMLInputElement>) => void save({ [k]: Number(e.target.value) } as Partial<Settings>)

  return (
    <div className="stack settings">
      {saved && <div className="toast">{saved}</div>}

      <section>
        <h2>Cartelle dei progetti</h2>
        <p className="muted small">Esplorate ricorsivamente, senza seguire link e saltando le cartelle escluse. Ogni modifica avvia una nuova scansione.</p>
        <ul className="rootlist">
          {s.projectRoots.map((r) => (
            <li key={r}>
              <code>{r}</code>
              <button className="btn small ghost" onClick={() => void save({ projectRoots: s.projectRoots.filter((x) => x !== r) }, 'Cartella rimossa')}>
                Rimuovi
              </button>
            </li>
          ))}
          {!s.projectRoots.length && <li className="muted">Nessuna cartella: vengono analizzate solo le configurazioni globali.</li>}
        </ul>
        <button
          className="btn"
          onClick={async () => {
            const picked = await window.api.pickFolders()
            if (picked.length) await save({ projectRoots: [...s.projectRoots, ...picked] }, 'Cartella aggiunta')
          }}
        >
          + Aggiungi cartella…
        </button>
        <div className="form">
          <label>
            Profondità massima
            <input type="number" min={1} max={12} defaultValue={s.maxDepth} onBlur={num('maxDepth')} />
          </label>
          <label className="wide">
            Cartelle escluse (separate da virgola)
            <textarea rows={2} value={excludes} onChange={(e) => setExcludes(e.target.value)} />
          </label>
          <button
            className="btn small"
            onClick={() =>
              void save({
                excludeDirs: excludes
                  .split(',')
                  .map((x) => x.trim())
                  .filter(Boolean)
              })
            }
          >
            Salva esclusioni
          </button>
        </div>
      </section>

      <section>
        <h2>Background e avvio</h2>
        <div className="form">
          <label>
            Ri-scansione ogni (minuti)
            <input type="number" min={5} max={1440} defaultValue={s.scanIntervalMin} onBlur={num('scanIntervalMin')} />
          </label>
          <label className="check">
            <input type="checkbox" checked={s.autostart} onChange={(e) => void save({ autostart: e.target.checked })} />
            Avvia con il sistema (in tray, priorità bassa)
          </label>
          <label>
            Ritardo dopo l’accesso (secondi)
            <input type="number" min={0} max={1800} defaultValue={s.autostartDelaySec} onBlur={num('autostartDelaySec')} />
          </label>
          <label className="check">
            <input type="checkbox" checked={s.mascot} onChange={(e) => void save({ mascot: e.target.checked })} />
            Mostra Poly durante le scansioni in background
          </label>
        </div>
        <p className="muted small">
          Poly è la mascotte di PolyContext: quando una scansione parte con la finestra chiusa o dietro le altre, compare nell’angolo dello schermo, dice cosa sta
          guardando e se ha trovato novità, poi sparisce da solo. Un clic su Poly apre PolyContext.
        </p>
        {!ctx.info.isPackaged && <p className="muted small">In sviluppo l’avvio automatico non viene registrato: vale per l’app installata.</p>}
        <p className="muted small">Chiudere la finestra la nasconde nella tray. Per uscire usa «Esci» dal menu della tray.</p>
      </section>

      <section>
        <h2>Profiler MCP e token</h2>
        <div className="form">
          <label>
            Timeout per server (secondi)
            <input type="number" min={2} max={60} defaultValue={s.mcpTimeoutSec} onBlur={num('mcpTimeoutSec')} />
          </label>
          <label>
            Fattore stima Claude
            <input type="number" step={0.05} min={1} max={2} defaultValue={s.claudeEstimateFactor} onBlur={num('claudeEstimateFactor')} />
          </label>
        </div>
        <p className="muted small">
          Token Codex con il tokenizer o200k; token Claude stimati come o200k × fattore, segnati con «≈».
        </p>
      </section>

      <section>
        <h2>Poly · Assistente AI</h2>
        <p className="muted small">
          L’assistente AI usa il Claude Code o il Codex installato su questo computer, con il tuo accesso e il tuo abbonamento: nessuna chiave API. Lavora isolato,
          senza le tue impostazioni, skill, plugin, hook o server MCP: legge solo i dati di PolyContext e può cercare sul web. Non modifica nulla.
        </p>
        <div className="form">
          <label className="wide">
            {copilot?.engine === 'codex' ? 'Codex' : 'Claude Code'}
            <span className="muted">
              {!copilot || copilot.status === 'checking'
                ? 'si cerca quando apri l’assistente AI'
                : copilot.bin
                  ? `${copilot.bin.path}${copilot.bin.version ? ` · versione ${copilot.bin.version}` : ''}${copilot.fix === 'login' ? ' · accesso da fare' : ''}`
                  : copilot.engine === 'codex'
                    ? 'non trovato: installa l’app Codex o la sua riga di comando'
                    : 'non trovato: si installa dal pannello dell’assistente AI'}
            </span>
          </label>
          <label className="wide">
            Motore e modello per le conversazioni nuove
            <span className="muted">
              {s.copilot.engine === 'codex' ? 'Codex' : 'Claude Code'}
              {' · '}
              {s.copilot.model
                ? `${s.copilot.model}${s.copilot.effort ? ` · ragionamento ${s.copilot.effort}` : ''}`
                : `si sceglie nel pannello dell’assistente AI (${s.copilot.engine === 'codex' ? 'solo i modelli dell’ultima generazione' : 'solo Opus e Fable'})`}
            </span>
          </label>
        </div>
        <p className="muted small">Le conversazioni stanno nella cartella dati dell’app, in «copilot».</p>
      </section>

      <section>
        <h2>Sincronizzazione</h2>
        <div className="form">
          <label className="wide">
            Repository centrale (Single Source of Truth)
            <input defaultValue={s.ssotPath} onBlur={(e) => void save({ ssotPath: e.target.value.trim() })} />
          </label>
        </div>
        <p className="muted small">L’archivio delle skill, istruzioni e server MCP gestiti. Ogni scrittura passa da un piano con anteprima e backup.</p>
      </section>

      <section>
        <h2>Dati dell’app</h2>
        <button className="pathlink" onClick={() => void window.api.reveal(ctx.info.userDataPath)}>
          {ctx.info.userDataPath}
        </button>
      </section>
    </div>
  )
}
