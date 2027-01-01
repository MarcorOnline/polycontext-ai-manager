import { useEffect, useState } from 'react'
import { BUILTIN_KEEP } from '@shared/keep'
import { tr, type LangSetting } from '@shared/i18n'
import { APP_LABELS, TOOL_CHOICES, VIDEO_COOKIE_BROWSERS, type CopilotState, type Settings, type UpdateStatus, type VideoCookieBrowser } from '@shared/types'
import { agentSkillLabel, useAgentSkill } from './AgentSkill'
import { PlanModal } from './SyncView'
import type { SyncPlan } from '@shared/types'
import type { Ctx } from '../App'

function AgentGuide({ ctx }: { ctx: Ctx }) {
  const { agentGuide, agentGuideStatus } = ctx.settings
  const [removing, setRemoving] = useState(false)
  const [plan, setPlan] = useState<SyncPlan>()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  async function preview(remove: boolean) {
    setBusy(true)
    setMessage('')
    try {
      setRemoving(remove)
      const next = await window.api.planAgentGuide(remove)
      if (!next.actions.length && !next.warnings.length)
        await ctx.saveSettings({ agentGuide: !remove, agentGuideStatus: 'ready' })
      if (next.actions.length || next.warnings.length) setPlan(next)
      else setMessage(remove ? tr('Nessuna guida da rimuovere.', 'No guide to remove.') : tr('Guida già installata.', 'Guide already installed.'))
    } catch {
      setMessage(tr('Anteprima non disponibile.', 'Preview unavailable.'))
    } finally {
      setBusy(false)
    }
  }
  async function apply(ids: string[]) {
    if (!plan || busy) return
    setBusy(true)
    try {
      const r = await window.api.applyPlan(plan.id, ids)
      const partial = !!(r.failed.length || r.skipped.length || plan.warnings.length || r.applied !== plan.actions.length)
      await ctx.saveSettings({ agentGuide: partial ? agentGuide : !removing, agentGuideStatus: partial ? 'partial' : 'ready' })
      void window.api.scanNow().catch(() => undefined)
      setMessage(partial
        ? tr('Alcune modifiche non sono state applicate. Controlla Elementi → Archivio e backup.', 'Some changes were not applied. Check Items → Library and backups.')
        : tr('Modifiche applicate. Apri una nuova sessione.', 'Changes applied. Start a new session.'))
    } catch {
      setMessage(tr('Verifica il risultato in Elementi → Archivio e backup.', 'Check the result in Items → Library and backups.'))
    } finally {
      setPlan(undefined)
      setBusy(false)
    }
  }
  return (
    <section>
      <h2>{tr('Fai conoscere PolyContext agli agenti', 'Introduce agents to PolyContext')}</h2>
      <label className="row">
        <input type="checkbox" checked={agentGuide} disabled={busy} onChange={() => void preview(agentGuide)} />
        {tr('Guida globale per skill, plugin e server MCP', 'Global guide for skills, plugins and MCP servers')}
      </label>
      {agentGuideStatus === 'partial' && <p className="warn-text">{tr('Configurazione parziale. Controlla i file in anteprima.', 'Partial setup. Review files in the preview.')}</p>}
      <p>{tr('Per le domande su skill, plugin e server MCP, gli agenti possono consultare la skill polycontext. Claude Code e Codex possono anche ricevere un breve promemoria globale.', 'For questions about skills, plugins and MCP servers, agents can consult the polycontext skill. Claude Code and Codex can also receive a short global reminder.')}</p>
      <p className="small muted">{tr('Codex condivide la skill con OpenCode, Cursor, GitHub Copilot e Antigravity. Orca usa i file che eredita dal profilo. Per escludere un repository vai in Progetti, apri i suoi interruttori e spegni polycontext.', 'Codex shares the skill with OpenCode, Cursor, GitHub Copilot and Antigravity. Orca uses files inherited by its profile. To exclude a repository, open its switches in Projects and turn off polycontext.')}</p>
      <div className="row">
        <button className="btn primary" disabled={busy} onClick={() => void preview(false)}>{tr('Anteprima installazione…', 'Preview installation…')}</button>
        <button className="btn ghost" disabled={busy} onClick={() => void preview(true)}>{tr('Anteprima rimozione…', 'Preview removal…')}</button>
      </div>
      {message && <p role="status">{message}</p>}
      {plan && <PlanModal plan={plan} busy={busy} onCancel={() => !busy && setPlan(undefined)} onApply={apply} />}
    </section>
  )
}

/** Il testo di un campo: segue il valore salvato finché l'utente non lo modifica. */
function useDraft(saved: string) {
  const [text, setText] = useState(saved)
  const [seed, setSeed] = useState(saved)
  if (saved !== seed) {
    setSeed(saved)
    if (text === seed) setText(saved)
  }
  return [text, setText] as const
}

export function SettingsView({ ctx, updates }: { ctx: Ctx; updates: UpdateStatus }) {
  const s = ctx.settings
  const [copilot, setCopilot] = useState<CopilotState>()
  const [native, setNative] = useDraft((s.native ?? []).join('\n'))
  const [keep, setKeep] = useDraft(s.keep.join('\n'))
  const [excludes, setExcludes] = useDraft(s.excludeDirs.join(', '))
  const [saved, setSaved] = useState<string>()
  const skill = useAgentSkill()
  const agentSkill = skill.state
  const refreshSkill = skill.refresh
  useEffect(refreshSkill, [s.scout.agentSkill, s.ssotPath, refreshSkill])
  useEffect(() => {
    if (!skill.result) return
    setSaved(skill.result)
    const t = setTimeout(() => setSaved(undefined), 1800)
    return () => clearTimeout(t)
  }, [skill.result])

  useEffect(() => {
    void window.api.copilotState(true).then(setCopilot)
    return window.api.onCopilot((e) => 'state' in e && setCopilot((prev) => (prev ? { ...prev, ...e.state } : prev)))
  }, [])

  const save = async (patch: Partial<Settings>, msg = tr('Salvato', 'Saved')) => {
    const next = await ctx.saveSettings(patch)
    setSaved(msg)
    setTimeout(() => setSaved(undefined), 1800)
    return next
  }
  /** Campi che si salvano uscendo: dopo il salvataggio mostrano il valore in uso, che il main può aver corretto. */
  const field = (k: 'maxDepth' | 'scanIntervalMin' | 'autostartDelaySec' | 'mcpTimeoutSec' | 'claudeEstimateFactor' | 'ssotPath') => ({
    defaultValue: s[k],
    onFocus: (e: React.FocusEvent<HTMLInputElement>) => void (e.currentTarget.dataset.was = e.currentTarget.value.trim()),
    onBlur: async (e: React.FocusEvent<HTMLInputElement>) => {
      const el = e.currentTarget
      const text = el.value.trim()
      // Un percorso vuoto torna a quello predefinito, un numero vuoto non dice niente.
      const same = text === String(s[k]) || text === el.dataset.was || (!text && k !== 'ssotPath')
      const next = same ? s : await save({ [k]: k === 'ssotPath' ? text : Number(text) })
      el.value = String(next[k])
    }
  })
  // La risposta del main può aspettare una scansione: i clic successivi partono dalla scelta già fatta, non da quella salvata.
  const [hidden, setHidden] = useState(s.hiddenTools)
  useEffect(() => setHidden(s.hiddenTools), [s.hiddenTools])
  const showTool = (t: Settings['hiddenTools'][number], on: boolean) => {
    const hiddenTools = on ? hidden.filter((x) => x !== t) : [...hidden, t]
    setHidden(hiddenTools)
    save({ hiddenTools }).catch(() => setHidden(s.hiddenTools))
  }

  const probes = {
    opencode: { key: 'openCodeProbe', warning: tr(
      'Anche solo per elencare le skill, OpenCode può eseguire i plugin globali e del progetto con i tuoi permessi. Il contatore Sonda può avviarlo in tutti i progetti senza altre conferme. Abilitalo solo se ti fidi di queste cartelle.',
      'Even when listing skills, OpenCode can run global and project plugins with your permissions. The Probe counter can start it in every project without further confirmation. Enable it only if you trust these folders.'
    ) },
    cursor: { key: 'cursorProbe', warning: tr(
      'Serve una CLI autenticata. Anche il contatore Sonda può aprire sessioni senza altre conferme nei progetti già autorizzati in Cursor. La CLI può leggere configurazioni e usare la rete. Il confronto per nome con i comandi è parziale.',
      'Requires a signed-in CLI. The Probe counter can also open sessions without further confirmation in projects already trusted by Cursor. The CLI may read settings and use the network. Matching skills to commands by name gives partial results.'
    ) },
    copilot: { key: 'copilotProbe', warning: tr(
      'Il contatore Sonda può avviare GitHub Copilot CLI in tutti i progetti senza altre conferme. La CLI legge la configurazione locale e può usare la rete. Abilitala solo per progetti di cui ti fidi.',
      'The Probe counter can start GitHub Copilot CLI in all projects without further confirmation. The CLI reads local configuration and may use the network. Enable it only for projects you trust.'
    ) },
    antigravity: { key: 'antigravityProbe', warning: tr(
      'Il contatore Sonda può aprire una sessione locale di Antigravity in ogni progetto senza altre conferme. La CLI può leggere le configurazioni e usare la rete. Abilitala solo per progetti di cui ti fidi. Il confronto per nome con i comandi è parziale.',
      'The Probe counter can open a local Antigravity session in every project without further confirmation. The CLI may read settings and use the network. Enable it only for projects you trust. Matching skills to commands by name gives partial results.'
    ) },
  } as const

  return (
    <div className="stack settings">
      {saved && <div className="toast">{saved}</div>}
      {skill.modal}

      <section>
        <h2>{tr('Generale', 'General')}</h2>
        <div className="form">
          <label>
            Lingua / Language
            <select
              value={s.language}
              onChange={async (e) => {
                await ctx.saveSettings({ language: e.target.value as LangSetting })
                location.reload()
              }}
            >
              <option value="auto">{tr('Automatica (lingua del sistema)', 'Automatic (system language)')}</option>
              <option value="it">Italiano</option>
              <option value="en">English</option>
            </select>
          </label>
        </div>
      </section>

      <AgentGuide ctx={ctx} />

      <section>
        <h2>{tr('Aggiornamenti', 'Updates')}</h2>
        <div className="row">
          <span>PolyContext v{ctx.info.version}</span>
          <button className="btn small" disabled={updates.state === 'checking'} onClick={() => void window.api.checkForUpdates()}>
            {updates.state === 'checking' ? tr('Verifica in corso…', 'Checking…') : tr('Verifica ora', 'Check now')}
          </button>
        </div>
        <div aria-live="polite">
          {updates.release && <p>{tr(`PolyContext ${updates.release.tag} è disponibile: lo scarichi dal riquadro in basso a sinistra, sopra la versione.`, `PolyContext ${updates.release.tag} is available: download it from the box at the bottom left, above the version.`)}</p>}
          {updates.state === 'current' && <p>{tr('PolyContext è aggiornato.', 'PolyContext is up to date.')}</p>}
          {updates.state === 'error' && <p>{tr('Verifica su GitHub non riuscita. Riprova più tardi.', 'Couldn’t check GitHub for updates. Try again later.')}</p>}
        </div>
        <div className="form">
          <label className="check">
            <input type="checkbox" checked={s.autoCheckUpdates} onChange={(e) => void save({ autoCheckUpdates: e.target.checked })} />
            {tr('Cerca aggiornamenti su GitHub all’avvio, ogni ora e quando torni su PolyContext', 'Check GitHub for updates on startup, every hour and when you return to PolyContext')}
          </label>
        </div>
        <p className="muted small">
          {tr('PolyContext segnala le nuove versioni stabili. Decidi tu quando scaricarle e installarle.', 'PolyContext shows new stable releases. You choose when to download and install them.')}
          {!ctx.info.isPackaged && tr(' La verifica automatica funziona solo nell’app installata.', ' Automatic checks only run in the installed app.')}
        </p>
      </section>

      <section>
        <h2>{tr('Cartelle dei progetti', 'Project folders')}</h2>
        <p className="muted small">
          {tr(
            'Esplorate ricorsivamente, senza seguire link e saltando le cartelle escluse. Ogni modifica avvia una nuova scansione.',
            'Explored recursively, without following links and skipping excluded folders. Every change starts a new scan.'
          )}
        </p>
        <ul className="rootlist">
          {s.projectRoots.map((r) => (
            <li key={r}>
              <code>{r}</code>
              <button className="btn small ghost" onClick={() => void save({ projectRoots: s.projectRoots.filter((x) => x !== r) }, tr('Cartella rimossa', 'Folder removed'))}>
                {tr('Rimuovi', 'Remove')}
              </button>
            </li>
          ))}
          {!s.projectRoots.length && <li className="muted">{tr('Nessuna cartella: vengono analizzate solo le configurazioni globali.', 'No folders: only global configurations are scanned.')}</li>}
        </ul>
        <button
          className="btn"
          onClick={async () => {
            const picked = await window.api.pickFolders()
            if (picked.length) await save({ projectRoots: [...s.projectRoots, ...picked] }, tr('Cartella aggiunta', 'Folder added'))
          }}
        >
          {tr('+ Aggiungi cartella…', '+ Add folder…')}
        </button>
        <div className="form">
          <label>
            {tr('Profondità massima', 'Max depth')}
            <input type="number" min={1} max={12} {...field('maxDepth')} />
          </label>
          <label className="wide">
            {tr('Cartelle escluse (separate da virgola)', 'Excluded folders (comma-separated)')}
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
            {tr('Salva esclusioni', 'Save exclusions')}
          </button>
        </div>
      </section>

      <section>
        <h2>{tr('Strumenti da mostrare', 'Tools to show')}</h2>
        <p className="muted small">
          {tr(
            'Togli la spunta agli strumenti che non vuoi gestire, anche se sono installati: spariscono da inventario, progetti, conto del contesto e Poly Bridge. I loro file restano come sono. Orca comprende entrambi i profili. La scelta del motore di Poly è indipendente.',
            'Clear the tools you don’t want to manage, even if they are installed: they disappear from inventory, projects, context estimates and Poly Bridge. Their files stay as they are. Orca includes both profiles. Poly’s engine is selected separately.'
          )}
        </p>
        <div className="form tool-choices">
          {TOOL_CHOICES.map((t) => {
            const visible = !hidden.includes(t)
            const extra = t !== 'orca' && t !== 'claude' && t !== 'codex'
            const name = extra ? APP_LABELS[t] : t === 'orca' ? 'Orca' : t === 'claude' ? 'Claude' : 'Codex'
            const probe = extra && visible && probes[t]
            return (
              <div key={t}>
                <label className="check">
                  <input
                    type="checkbox"
                    checked={visible}
                    onChange={(e) => showTool(t, e.target.checked)}
                  />
                  {name}
                  {extra && !ctx.info.installedTools.includes(t) && <span className="muted small">{tr('non rilevato su questo computer', 'not detected on this computer')}</span>}
                </label>
                {probe && <div className="tool-probe">
                  <label className="check">
                    <input type="checkbox" checked={s[probe.key]} aria-describedby={`${t}-warning`}
                      onChange={(e) => void save({ [probe.key]: e.target.checked })} />
                    {tr(`Abilita la sonda delle skill di ${name}`, `Enable the ${name} skill probe`)}
                  </label>
                  <p id={`${t}-warning`} className="small">{probe.warning}</p>
                </div>}
              </div>
            )
          })}
        </div>
        {hidden.some(t => t === 'opencode' || t === 'claude' || t === 'codex') && (
          <p className="muted small">
            {tr(
              'Le skill in mirroring, i collegamenti e gli hook che Poly Bridge ha già creato restano attivi. Per toglierli, mostra di nuovo gli strumenti coinvolti e usa Agenti.',
              'Mirrored skills, links and hooks Poly Bridge already created stay active. To remove them, show the tools involved again and use Agents.'
            )}
          </p>
        )}
      </section>

      <section>
        <h2>{tr('Elementi nativi', 'Native items')}</h2>
        <p>{tr('Una regola per riga. Usa una chiave (skill:esempio) o un percorso (~/team/*). Il prefisso ! esclude. Vince l’ultima regola valida.', 'One rule per line. Use a key (skill:example) or path (~/team/*). Prefix with ! to exclude. The last matching rule wins.')}</p>
        <div className="form">
          <label className="wide">{tr('Regole', 'Rules')}
            <textarea rows={7} value={native} onChange={e => setNative(e.target.value)} />
          </label>
          <button className="btn small" onClick={() => void save({ native: native.split('\n') })}>{tr('Salva nativi', 'Save native items')}</button>
        </div>
      </section>

      <section>
        <h2>{tr('Elementi protetti', 'Protected items')}</h2>
        <p>{tr('PolyContext non propone mai di spegnerli, anche se non risultano usati. Una chiave per riga (skill:esempio, plugin:esempio@marketplace, mcp:esempio), anche con *. Il prefisso ! toglie la protezione.', 'PolyContext never suggests turning these off, even with no recorded use. One key per line (skill:example, plugin:example@marketplace, mcp:example), wildcards allowed. Prefix with ! to remove protection.')}</p>
        <p className="muted small">{tr('Già protetti da PolyContext, aggiornati con l’app:', 'Already protected by PolyContext, updated with the app:')} {BUILTIN_KEEP.map((k) => <code key={k}>{k} </code>)}</p>
        <div className="form">
          <label className="wide">{tr('I tuoi', 'Yours')}
            <textarea rows={4} value={keep} onChange={e => setKeep(e.target.value)} />
          </label>
          <button className="btn small" onClick={() => void save({ keep: keep.split('\n') })}>{tr('Salva protetti', 'Save protected items')}</button>
        </div>
      </section>

      <section>
        <h2>{tr('Background e avvio', 'Background and startup')}</h2>
        <div className="form">
          <label>
            {tr('Ri-scansione ogni (minuti)', 'Rescan every (minutes)')}
            <input type="number" min={5} max={1440} {...field('scanIntervalMin')} />
          </label>
          <label className="check">
            <input type="checkbox" checked={s.autostart} onChange={(e) => void save({ autostart: e.target.checked })} />
            {tr('Avvia con il sistema (in tray, priorità bassa)', 'Start at login (in tray, low priority)')}
          </label>
          <label>
            {tr('Ritardo dopo l’accesso (secondi)', 'Delay after login (seconds)')}
            <input type="number" min={0} max={1800} {...field('autostartDelaySec')} />
          </label>
          <label className="check">
            <input type="checkbox" checked={s.mascot} onChange={(e) => void save({ mascot: e.target.checked })} />
            {tr('Mostra Poly durante le scansioni in background', 'Show Poly during background scans')}
          </label>
        </div>
        <p className="muted small">
          {tr(
            'Poly è la mascotte di PolyContext: quando una scansione parte con la finestra chiusa o dietro le altre, compare nell’angolo dello schermo, dice cosa sta guardando e se ha trovato novità, poi sparisce da solo. Un clic su Poly apre PolyContext.',
            'Poly is the PolyContext mascot: when a scan starts with the window closed or behind others, it shows up in the corner of the screen, says what it is looking at and whether it found anything new, then goes away on its own. Click Poly to open PolyContext.'
          )}
        </p>
        {!ctx.info.isPackaged && <p className="muted small">{tr('In sviluppo l’avvio automatico non viene registrato: vale per l’app installata.', 'In development, start at login is not registered: it applies to the installed app.')}</p>}
        <p className="muted small">{tr('Chiudere la finestra la nasconde nella tray. Per uscire usa «Esci» dal menu della tray.', 'Closing the window hides it in the tray. To quit, use “Quit” from the tray menu.')}</p>
      </section>

      <section>
        <h2>{tr('Misurazione MCP e token', 'MCP measurement and tokens')}</h2>
        <div className="form">
          <label>
            {tr('Timeout per server (secondi)', 'Timeout per server (seconds)')}
            <input type="number" min={2} max={60} {...field('mcpTimeoutSec')} />
          </label>
          <label>
            {tr('Fattore stima Claude', 'Claude estimate factor')}
            <input type="number" step={0.05} min={1} max={2} {...field('claudeEstimateFactor')} />
          </label>
        </div>
        <p className="muted small">
          {tr(
            'Token Codex con il tokenizer o200k; token Claude stimati come o200k × fattore, segnati con «≈».',
            'Codex tokens with the o200k tokenizer; Claude tokens estimated as o200k × factor, marked with “≈”.'
          )}
        </p>
      </section>

      <section>
        <h2>{tr('Poly · Assistente AI', 'Poly · AI Assistant')}</h2>
        <p className="muted small">
          {tr(
            'Poly usa Claude Code o Codex con il tuo abbonamento, senza chiavi API. Lavora in isolamento, legge i dati di PolyContext e i file di configurazione con i segreti mascherati e può cercare sul web. Per leggere altri file di un progetto ti chiede il permesso, valido solo per quel progetto e per la chat aperta. Per modificarli ti mostra le differenze e aspetta che tu prema Applica. Puoi ripristinare il backup da Elementi → Archivio e backup.',
            'Poly uses Claude Code or Codex with your subscription, without API keys. It works in isolation, reads PolyContext data and configuration files with secrets masked, and can search the web. For other project files, Poly asks for access to that project for the open chat only. It shows you the changes and waits for you to click Apply. You can restore the backup from Items → Library and backups.'
          )}
        </p>
        <div className="form">
          <label className="wide">
            {copilot?.engine === 'codex' ? 'Codex' : 'Claude Code'}
            <span className="muted">
              {!copilot || copilot.status === 'checking'
                ? tr('si cerca quando apri l’assistente AI', 'looked up when you open the AI assistant')
                : copilot.bin
                  ? `${copilot.bin.path}${copilot.bin.version ? ` · ${tr('versione', 'version')} ${copilot.bin.version}` : ''}${copilot.fix === 'login' ? ` · ${tr('accesso da fare', 'login needed')}` : ''}`
                  : copilot.engine === 'codex'
                    ? tr('non trovato: installa l’app Codex o la sua riga di comando', 'not found: install the Codex app or its command line')
                    : tr('non trovato: si installa dal pannello dell’assistente AI', 'not found: install it from the AI assistant panel')}
            </span>
          </label>
          <label className="wide">
            {tr('Motore e modello per le conversazioni nuove', 'Engine and model for new conversations')}
            <span className="muted">
              {s.copilot.engine === 'codex' ? 'Codex' : 'Claude Code'}
              {' · '}
              {s.copilot.model
                ? `${s.copilot.model}${s.copilot.effort ? ` · ${tr('ragionamento', 'reasoning')} ${s.copilot.effort}` : ''}`
                : tr(
                    `si sceglie nel pannello dell’assistente AI (${s.copilot.engine === 'codex' ? 'solo i modelli dell’ultima generazione' : 'solo Opus e Fable'})`,
                    `chosen in the AI assistant panel (${s.copilot.engine === 'codex' ? 'latest-generation models only' : 'Opus and Fable only'})`
                  )}
            </span>
          </label>
          <label className="check wide">
            {/* Solo la chiave cambiata: il main fonde `copilot`, e modello e ragionamento scelti nel pannello di Poly restano. */}
            <input type="checkbox" checked={s.copilot.autoApply} onChange={(e) => void save({ copilot: { autoApply: e.target.checked } as Settings['copilot'] })} />
            {tr('Applica senza chiedere i piani a basso rischio', 'Apply low-risk plans without asking')}
          </label>
        </div>
        <p className="muted small">
          {tr(
            'Vale solo per le modifiche che chiedi esplicitamente: le proposte di Poly aspettano il tuo clic. Basso rischio: ogni operazione ha il backup, nessun file è versionato in git, il piano non installa né disinstalla nulla e non tocca comandi, permessi, hook o server. Un piano nato in una conversazione che ha letto contenuti di terzi (pagine web, skill scaricate, video, screenshot) aspetta sempre il tuo clic. Ogni piano applicato così si annulla con Annulla nella chat.',
            'Only for changes you explicitly ask for: Poly’s suggestions wait for your click. Low risk: every operation has a backup, no file is versioned in git, the plan installs or uninstalls nothing and doesn’t touch commands, permissions, hooks or servers. A plan born in a conversation that read third-party content (web pages, downloaded skills, videos, screenshots) always waits for your click. Every plan applied this way can be undone with Undo in the chat.'
          )}
        </p>
        <p className="muted small">{tr('Le conversazioni stanno nella cartella dati dell’app, in «copilot».', 'Conversations are stored in the app data folder, under “copilot”.')}</p>
      </section>

      <section>
        <h2>{tr('Valutatore di skill', 'Skill evaluator')}</h2>
        <p className="muted small">
          {tr(
            'Dalla scheda Valutatore di skill: le skill trovate in rete si scaricano in quarantena (nella cartella dati, «scout», per 14 giorni) senza eseguirle, si confrontano con le tue e se ne controlla la sicurezza, con i controlli dell’app e con SkillSpector di NVIDIA se è installato. I video si guardano con yt-dlp e ffmpeg, se ci sono; l’audio senza sottotitoli si trascrive sul computer con Whisper, che Poly chiede di installare la prima volta.',
            'From the Skill evaluator tab: skills found online are downloaded into quarantine (in the app data folder, “scout”, for 14 days) without running them, compared with yours and checked for security, with the app’s checks and NVIDIA’s SkillSpector if installed. Videos are watched with yt-dlp and ffmpeg, if available; audio without subtitles is transcribed on the computer with Whisper, which Poly offers to install the first time.'
          )}
        </p>
        <div className="form">
          <label className="wide">
            {tr('Cookie per i video che chiedono l’accesso', 'Cookies for videos that require a login')}
            <select value={s.scout.videoCookies} onChange={(e) => void save({ scout: { ...s.scout, videoCookies: e.target.value as VideoCookieBrowser } })}>
              {VIDEO_COOKIE_BROWSERS.map((b) => (
                <option key={b} value={b}>
                  {b ? b[0].toUpperCase() + b.slice(1) : tr('nessuno', 'none')}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="form">
          <label className="wide row">
            <input type="checkbox" checked={s.scout.agentSkill} onChange={(e) => void save({ scout: { ...s.scout, agentSkill: e.target.checked } })} />
            {tr('Skill «skill-evaluator» in Claude Code e Codex', '“skill-evaluator” skill in Claude Code and Codex')}
          </label>
          {s.scout.agentSkill && agentSkill && (
            <label className="wide">
              <span className="muted">{agentSkillLabel(agentSkill.state)}</span>
              {agentSkill.state !== 'current' && (
                <button className="btn small" onClick={skill.propose}>
                  {agentSkill.state === 'outdated' ? tr('Aggiorna…', 'Update…') : tr('Installa…', 'Install…')}
                </button>
              )}
            </label>
          )}
        </div>
        <p className="muted small">
          {tr(
            'Lo stesso valutatore dentro gli agenti, al posto di skill-installer: quando chiedi a Claude Code o a Codex di installare o giudicare una skill, la valuta e lascia a PolyContext una richiesta, che compare qui nel pannello di Poly come piano da approvare. Pesa circa 100 token in ogni sessione.',
            'The same evaluator inside the agents, instead of skill-installer: when you ask Claude Code or Codex to install or judge a skill, it evaluates it and leaves PolyContext a request, which shows up in Poly’s panel as a plan to approve. It costs about 100 tokens in every session.'
          )}
        </p>
        <p className="muted small">
          {tr(
            'I video si scaricano sempre prima senza cookie. Se il sito chiede l’accesso (succede con Instagram), yt-dlp riprova con i cookie del browser scelto qui, solo per quel video. Su Windows Chrome ed Edge li proteggono: con Firefox funziona.',
            'Videos are always downloaded without cookies first. If the site asks for a login (common with Instagram), yt-dlp retries with the cookies of the browser chosen here, only for that video. On Windows Chrome and Edge protect them: Firefox works.'
          )}
        </p>
      </section>

      <section>
        <h2>{tr('Sincronizzazione', 'Sync')}</h2>
        <div className="form">
          <label className="wide">
            {tr('Repository centrale (Single Source of Truth)', 'Central repository (single source of truth)')}
            <input {...field('ssotPath')} />
          </label>
        </div>
        <p className="muted small">{tr('L’archivio delle skill, istruzioni e server MCP gestiti. Ogni scrittura passa da un piano con anteprima e backup.', 'The library of managed skills, instructions and MCP servers. Every write goes through a plan with preview and backup.')}</p>
      </section>

      <section>
        <h2>{tr('Dati dell’app', 'App data')}</h2>
        <button className="pathlink" onClick={() => void window.api.reveal(ctx.info.userDataPath)}>
          {ctx.info.userDataPath}
        </button>
        <p className="muted small">
          {tr(
            'Poly conserva su questo PC fino a 30 giorni di diagnostica. Registra operazioni, durate ed errori, senza il testo delle chat o dei file.',
            'Poly keeps up to 30 days of diagnostics on this computer. It records operations, durations and errors without chat or file contents.'
          )}
        </p>
        <button className="btn small" onClick={() => void window.api.reveal(`${ctx.info.userDataPath}/diagnostics`)}>
          {tr('Mostra cartella diagnostica', 'Show diagnostics folder')}
        </button>
      </section>
    </div>
  )
}
