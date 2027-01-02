// «I tuoi PC»: collegamento, revisione e stato dell'archivio su GitHub (docs/CLOUD.md).
// Titoli, dettagli e comandi arrivano da un repo remoto: si mostrano sempre come testo.
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode, type Ref } from 'react'
import { cloudKind, CLOUD_REPO, CLOUD_REPO_NAME, type CloudChange, type CloudErrorCode, type CloudKey, type CloudKind, type CloudPlugin, type CloudRepoChoice, type CloudRepoMatch, type CloudSettings, type CloudSkipped, type CloudState } from '@shared/cloud'
import { fmtList, tr } from '@shared/i18n'
import type { Settings, SyncApplyResult, SyncPlan } from '@shared/types'
import type { Ctx } from '../App'
import { relTime } from '../lib/model'
import { shortPath } from './InventoryView'
import { PlanModal, ResultNote } from './SyncView'
import './cloud.css'

/** Nell'ordine in cui si mostrano. */
const KINDS: Record<CloudKind, string> = {
  skill: tr('Skill', 'Skills'),
  mcp: tr('Server MCP', 'MCP servers'),
  instructions: tr('Istruzioni globali', 'Global instructions'),
  plugin: 'Plugin' + tr('', 's'),
  scope: tr('Interruttori dei progetti', 'Project switches'),
  rules: tr('Regole dei suggerimenti', 'Suggestion rules'),
  ignored: tr('Segnalazioni ignorate', 'Ignored reports'),
  setting: tr('Impostazioni condivise', 'Shared settings')
}
const KIND_TAG: Record<CloudKind, string> = {
  skill: 'skill',
  mcp: 'MCP',
  instructions: tr('istruzioni', 'instructions'),
  plugin: 'plugin',
  scope: tr('interruttore', 'switch'),
  rules: tr('regole', 'rules'),
  ignored: tr('segnalazione', 'report'),
  setting: tr('impostazione', 'setting')
}
const CHANGE: Record<CloudChange['change'], string> = {
  added: tr('aggiunta', 'new'),
  changed: tr('modifica', 'change'),
  removed: tr('eliminazione', 'deletion')
}
const SKIPPED: Record<CloudSkipped['reason'], string> = {
  secret: tr('Sembra contenere una chiave o una password', 'It seems to contain a key or a password'),
  paths: tr('Contiene percorsi che valgono solo su questo PC', 'It contains paths that only work on this computer'),
  size: tr('È troppo grande', 'It is too large'),
  links: tr('Contiene collegamenti ad altre cartelle', 'It contains links to other folders'),
  unreadable: tr('Non riesco a leggere i suoi file', 'Its files can’t be read'),
  mirror: tr('Segue l’originale di un altro agente su questo PC', 'It follows another agent’s original on this computer'),
  excluded: tr('L’hai tenuto solo qui', 'You kept it here only')
}
const PLATFORM: Record<string, string> = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }
/** Righe visibili prima di «Mostra tutti» (nei gruppi stanno su più colonne), ed elementi oltre i quali compare la ricerca. */
const ROWS = 12
const GROUP_ROWS = 30
const SEARCH = 30

const things = (n: number) => tr(n === 1 ? '1 elemento' : `${n} elementi`, n === 1 ? '1 item' : `${n} items`)

/** Cosa aspetta l'utente. `auto` si applica da sé, quindi non conta. */
export function cloudTodo(s: CloudState, settings: Settings) {
  const alone = settings.cloud.auto && settings.sync.autoRealign
  // Un'eccezione senza cartella su questo PC si decide abbinando il progetto.
  const unmatched = new Set(s.repos.flatMap((r) => r.keys))
  const live = s.changes.filter((c) => c.direction !== 'push' && !c.held && !unmatched.has(c.key))
  const decide = live.filter((c) => c.direction === 'conflict' || c.change === 'removed')
  const incoming = live.filter((c) => !decide.includes(c))
  const auto = incoming.filter((c) => alone && c.auto)
  const news = incoming.filter((c) => !auto.includes(c))
  return { decide, news, auto, count: s.phase === 'ready' ? decide.length + news.length + s.repos.filter((r) => !r.held).length : 0 }
}

/** owner/nome da ciò che l'utente scrive o incolla; undefined se manca il proprietario. */
export function repoName(text: string): string | undefined {
  const link = /^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/|git@github\.com:)/i
  const t = text.trim()
  const path = t.replace(link, '').split(/[?#]/)[0]
  const name = (link.test(t) ? path.split('/').slice(0, 2).join('/') : path).replace(/\/+$/, '').replace(/\.git$/i, '')
  return CLOUD_REPO.test(name) ? name : undefined
}

interface Act {
  disabled: boolean
  run: (fn: () => Promise<CloudState | void>) => Promise<void>
  preview: (keys: CloudKey[]) => void
  ask: (q: Question) => void
}
interface Question {
  title: string
  body: string[]
  action: string
  danger?: boolean
  fn: () => Promise<CloudState>
}

export function CloudView({ ctx, state, onState }: { ctx: Ctx; state?: CloudState; onState: (s: CloudState) => void }) {
  const [working, setWorking] = useState(false)
  const [failure, setFailure] = useState<string>()
  const [plan, setPlan] = useState<SyncPlan>()
  const [result, setResult] = useState<SyncApplyResult>()
  const [question, setQuestion] = useState<Question>()
  const heading = useRef<HTMLHeadingElement>(null)
  const from = useRef<Element>(null)

  const fail = (e: unknown) => setFailure((e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''))
  const load = () => void window.api.cloudState().then((s) => { setFailure(undefined); onState(s) }, fail)
  useEffect(load, []) // eslint-disable-line react-hooks/exhaustive-deps
  const run = async (fn: () => Promise<CloudState | void>) => {
    from.current = document.activeElement
    setWorking(true)
    setFailure(undefined)
    try {
      const s = await fn()
      if (s) onState(s)
    } catch (e) {
      fail(e)
    } finally {
      setWorking(false)
    }
  }

  // Dopo un'azione il pulsante usato può essere sparito con la sua riga: il fuoco torna lì o al titolo, mai all'inizio della pagina.
  useEffect(() => {
    const el = from.current
    if (working || !el || el === document.body) return
    from.current = null
    if (document.activeElement && document.activeElement !== document.body) return
    if (el instanceof HTMLElement && el.isConnected && !(el as HTMLButtonElement).disabled) el.focus()
    else heading.current?.focus()
  }, [working])

  if (!state) return failure
    ? <div role="alert" className="note err">{failure} <button className="btn small" onClick={load}>{tr('Riprova', 'Try again')}</button></div>
    : <div className="empty">{tr('Caricamento…', 'Loading…')}</div>

  const act: Act = {
    disabled: working || !!state.busy,
    run,
    preview: (keys) =>
      void run(async () => {
        setResult(undefined)
        setPlan(await window.api.planCloud(keys))
      }),
    ask: setQuestion
  }
  const apply = (ids: string[]) =>
    void run(async () => {
      try {
        const r = await window.api.applyPlan(plan!.id, ids)
        setResult(r)
        void window.api.scanNow().catch(() => undefined)
        if (state.phase !== 'review' || !r.applied) return
        // PC nuovo: c'era solo da ricevere, quindi con l'installazione la revisione è finita.
        const s = await window.api.cloudState()
        return s.phase === 'review' && !s.changes.some((c) => c.direction === 'push') ? window.api.cloudConfirm([]) : s
      } finally {
        setPlan(undefined)
      }
    })

  return (
    <div className="stack settings cloud">
      {failure && <div role="alert" className="note err">{failure} <button className="btn small" onClick={() => setFailure(undefined)}>{tr('Chiudi', 'Close')}</button></div>}
      {state.error && <Problem ctx={ctx} state={state} act={act} />}
      {result && <ResultNote r={result} onClose={() => setResult(undefined)} />}
      {state.phase === 'off'
        ? <Connect ctx={ctx} state={state} act={act} heading={heading} />
        : state.phase === 'review'
          ? <Review state={state} act={act} heading={heading} />
          : <Ready ctx={ctx} state={state} act={act} heading={heading} />}
      {plan && (
        <Dialog label={tr('Anteprima delle novità', 'Preview of the news')} className="cloud-plan" onClose={() => setPlan(undefined)}>
          <PlanModal key={plan.id} plan={plan} busy={working} onCancel={() => setPlan(undefined)} onApply={apply} />
        </Dialog>
      )}
      {question && (
        <Dialog label={question.title} onClose={() => setQuestion(undefined)}>
          <h3>{question.title}</h3>
          {question.body.map((p) => <p key={p}>{p}</p>)}
          <div className="row end">
            <button className="btn ghost" autoFocus onClick={() => setQuestion(undefined)}>{tr('Annulla', 'Cancel')}</button>
            <button className={question.danger ? 'btn danger' : 'btn primary'} onClick={() => { setQuestion(undefined); void act.run(question.fn) }}>{question.action}</button>
          </div>
        </Dialog>
      )}
    </div>
  )
}

/** Finestra nativa: trattiene il fuoco, si chiude con Esc e poi torna al pulsante che l'ha aperta. */
function Dialog({ label, className = 'modal', onClose, children }: { label: string; className?: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const opener = document.activeElement
    if (!ref.current!.open) ref.current!.showModal()
    return () => { if (opener instanceof HTMLElement && opener.isConnected) opener.focus() }
  }, [])
  return <dialog ref={ref} className={className} aria-label={label} onCancel={(e) => { e.preventDefault(); onClose() }}>{children}</dialog>
}

const link = (href: string, label: string) => <a className="update-link" href={href} target="_blank" rel="noreferrer noopener">{label} ↗</a>

// ---------------- Errori ----------------

function Problem({ ctx, state, act }: { ctx: Ctx; state: CloudState; act: Act }) {
  const { code, message } = state.error!
  const off = state.phase === 'off'
  // Senza git lo dice già il modulo, con il link per installarlo.
  if (off && code === 'no-git') return null
  const repo = state.repo ?? tr('scelto', 'you chose')
  const text: Record<CloudErrorCode, [string, string]> = {
    'no-git': [tr('Git non c’è più su questo PC', 'Git is no longer on this computer'), tr('Installalo di nuovo e riavvia PolyContext: il collegamento riparte da dove era.', 'Install it again and restart PolyContext: the connection picks up where it left off.')],
    offline: [tr('GitHub non risponde', 'GitHub is not responding'), tr('Intanto puoi continuare a lavorare: PolyContext riprova da solo e non si perde niente.', 'You can keep working in the meantime: PolyContext tries again on its own and nothing gets lost.')],
    auth: [tr('GitHub chiede di accedere di nuovo', 'GitHub asks you to sign in again'), off ? tr('Premi di nuovo il pulsante qui sotto e completa l’accesso nel browser.', 'Press the button below again and complete the sign-in in the browser.') : tr('Si può aprire il browser per l’accesso. Finché non è fatto, le modifiche restano su questo PC.', 'The browser may open for the sign-in. Until then, your changes stay on this computer.')],
    missing: [tr(`Il repo ${repo} non si trova`, `The repo ${repo} can’t be found`), tr('Controlla il nome, e che l’account GitHub con cui accedi possa vederlo.', 'Check the name, and that the GitHub account you sign in with can see it.')],
    public: [tr(`Il repo ${repo} è pubblico`, `The repo ${repo} is public`), state.phase === 'ready'
      ? tr('Quello che contiene lo può leggere chiunque, e finché resta pubblico non mando altro. Rendilo privato dalle impostazioni del repo, in fondo alla pagina, poi riprova.', 'Anyone can read what it contains, and nothing more is sent while it stays public. Make it private from the repo settings, at the bottom of the page, then try again.')
      : tr('Non ho mandato niente. Rendilo privato dalle impostazioni del repo, in fondo alla pagina, poi riprova.', 'Nothing was sent. Make it private from the repo settings, at the bottom of the page, then try again.')],
    unverified: [tr('Non so se il repo è privato', 'It’s unclear whether the repo is private'), tr('Nel dubbio non mando niente. Riprova tra poco.', 'When in doubt nothing is sent. Try again in a while.')],
    format: [tr('Serve una versione più nuova di PolyContext', 'A newer version of PolyContext is needed'), tr('Un altro PC ha già aggiornato l’archivio su GitHub. Aggiorna PolyContext anche qui per continuare.', 'Another computer has already upgraded the library on GitHub. Update PolyContext here too to continue.')],
    invalid: [tr('Qualcosa nell’archivio non è valido', 'Something in the library is not valid'), ''],
    busy: [tr('C’è già un’operazione in corso', 'Another operation is already running'), tr('Riprova tra qualche secondo.', 'Try again in a few seconds.')],
    git: [tr('Collegamento a GitHub non riuscito', 'The connection to GitHub failed'), ''],
    local: [tr('Non riesco a leggere l’archivio di questo PC', 'The library on this computer can’t be read'), tr('Su GitHub non ho cambiato niente.', 'Nothing was changed on GitHub.')]
  }
  const [title, body] = text[code]
  const calm = code === 'offline' || code === 'busy'
  return (
    <div role={calm ? 'status' : 'alert'} className={calm ? 'callout neutral' : 'callout'}>
      <div>
        <b>{title}</b>
        {body && <div className="small">{body}</div>}
        {!calm && message && <div className="small cloud-soft">{message}</div>}
        {code === 'public' && (state.url || state.repo) && <div className="small">{link(`${state.url ?? `https://github.com/${state.repo}`}/settings`, tr('Impostazioni del repo', 'Repo settings'))}</div>}
        {code === 'no-git' && <div className="small">{link('https://git-scm.com/downloads', tr('Scarica Git', 'Download Git'))}</div>}
      </div>
      {code === 'format'
        ? <button className="btn primary" onClick={() => { void window.api.checkForUpdates(); ctx.goto('settings') }}>{tr('Cerca aggiornamenti', 'Check for updates')}</button>
        : !off && <button className={code === 'auth' ? 'btn primary' : 'btn'} disabled={act.disabled} onClick={() => act.run(() => window.api.cloudSync())}>{code === 'auth' ? tr('Accedi di nuovo', 'Sign in again') : tr('Riprova', 'Try again')}</button>}
    </div>
  )
}

// ---------------- Spento ----------------

function Connect({ ctx, state, act, heading }: { ctx: Ctx; state: CloudState; act: Act; heading: Ref<HTMLHeadingElement> }) {
  const [existing, setExisting] = useState(ctx.filter === 'existing')
  const [repo, setRepo] = useState(state.repo ?? (state.ghLogin ? `${state.ghLogin}/${CLOUD_REPO_NAME}` : CLOUD_REPO_NAME))
  const [pcName, setPcName] = useState(state.pcName)
  const [invalid, setInvalid] = useState(false)
  const [connecting, setConnecting] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const id = useId()
  const create = !existing && !!state.ghLogin
  const byHand = !existing && !state.ghLogin

  const submit = (e: FormEvent) => {
    e.preventDefault()
    const name = repoName(repo)
    setInvalid(!name)
    if (!name) return input.current?.focus()
    setConnecting(true)
    void act.run(() => window.api.cloudConnect({ repo: name, create, pcName: pcName.trim() })).finally(() => setConnecting(false))
  }
  const openGithub = () =>
    act.run(async () => {
      await window.api.cloudCreatePage((repoName(repo) ?? repo.trim()).split('/').pop() || CLOUD_REPO_NAME)
      // Al ritorno basta incollare: l'indirizzo prende il posto del nome.
      input.current?.focus()
      input.current?.select()
    })

  return (
    <section>
      <h2 ref={heading} tabIndex={-1}>{tr('Ritrova tutto su ogni PC', 'Find everything on every computer')}</h2>
      <p className="cloud-text">
        {tr(
          'Skill, server MCP, istruzioni, regole e interruttori si conservano in un repo GitHub privato, tuo. Se formatti il PC li ritrovi tutti, e quello che installi su un PC arriva anche sugli altri.',
          'Skills, MCP servers, instructions, rules and switches are kept in a private GitHub repo that belongs to you. If you reinstall your computer you get them all back, and what you install on one computer reaches the others.'
        )}
      </p>
      <p className="cloud-text">
        {tr(
          'PolyContext non ha server e non conserva il tuo accesso a GitHub: usa quello di Git su questo PC. Se un elemento sembra contenere una chiave o una password, resta qui e decidi tu.',
          'PolyContext has no servers and doesn’t store your GitHub sign-in: it uses the one Git has on this computer. If an item seems to contain a key or a password, it stays here and you decide.'
        )}
      </p>
      {!state.git ? (
        <div className="callout">
          <div>
            <b>{tr('Su questo PC manca Git', 'Git is missing on this computer')}</b>
            <div className="small">{tr('PolyContext lo usa per parlare con GitHub. Installalo con le opzioni proposte, poi riavvia PolyContext.', 'PolyContext uses it to talk to GitHub. Install it with the suggested options, then restart PolyContext.')}</div>
          </div>
          {link('https://git-scm.com/downloads', tr('Scarica Git', 'Download Git'))}
        </div>
      ) : (
        <form className="cloud-form" onSubmit={submit}>
          <fieldset>
            <legend>{tr('Da dove parti?', 'Where do you start from?')}</legend>
            <label className="row"><input type="radio" name={id} checked={!existing} onChange={() => setExisting(false)} />{tr('Creo un archivio nuovo', 'I’m creating a new library')}</label>
            <label className="row"><input type="radio" name={id} checked={existing} onChange={() => setExisting(true)} />{tr('Ho già un archivio su GitHub', 'I already have a library on GitHub')}</label>
          </fieldset>
          {byHand && (
            <div className="cloud-step">
              <b>{tr('1. Crea il repo', '1. Create the repo')}</b>
              <p className="small cloud-soft">{tr('Si apre GitHub con la pagina già compilata: controlla che sia scelto Private e conferma.', 'GitHub opens with the page already filled in: check that Private is selected and confirm.')}</p>
              <button type="button" className="btn" disabled={act.disabled} onClick={openGithub}>{tr('Crea il repo su GitHub ↗', 'Create the repo on GitHub ↗')}</button>
            </div>
          )}
          <div className="cloud-step">
            {byHand && <b>{tr('2. Collega il repo', '2. Connect the repo')}</b>}
            <label>
              {tr('Repo su GitHub', 'GitHub repo')}
              <input ref={input} type="text" value={repo} spellCheck={false} autoComplete="off" aria-invalid={invalid} aria-describedby={`${id}-hint`} onChange={(e) => { setRepo(e.target.value); setInvalid(false) }} />
            </label>
            <p id={`${id}-hint`} role={invalid ? 'alert' : undefined} className={invalid ? 'small divergent' : 'small cloud-soft'}>
              {invalid
                ? tr(`Manca il tuo nome utente GitHub. Scrivi nome-utente/${CLOUD_REPO_NAME}, oppure incolla l’indirizzo della pagina del repo.`, `Your GitHub username is missing. Write username/${CLOUD_REPO_NAME}, or paste the address of the repo page.`)
                : create
                  ? tr('Lo creo privato. Se esiste già, lo collego soltanto.', 'It will be created as private. If it already exists, it will only be connected.')
                  : tr(`Incolla l’indirizzo della pagina del repo, oppure scrivi nome-utente/${CLOUD_REPO_NAME}.`, `Paste the address of the repo page, or write username/${CLOUD_REPO_NAME}.`)}
            </p>
            <label>
              {tr('Nome di questo PC', 'Name of this computer')}
              <input type="text" value={pcName} maxLength={60} autoComplete="off" onChange={(e) => setPcName(e.target.value)} />
            </label>
          </div>
          <p className="small cloud-soft">
            {tr(
              'Per l’accesso a GitHub si può aprire il browser. Dopo il collegamento vedi l’elenco di ciò che salirebbe: finché non confermi, non parte niente.',
              'The browser may open for the GitHub sign-in. Once connected you see the list of what would be uploaded: nothing leaves until you confirm.'
            )}
          </p>
          <div className="row">
            <button className="btn primary" disabled={act.disabled}>{create ? tr('Crea e collega', 'Create and connect') : tr('Collega', 'Connect')}</button>
            <span role="status" className="small cloud-soft">{(state.busy === 'connect' || connecting) && tr('Collegamento in corso. Se si apre il browser, completa lì l’accesso.', 'Connecting. If the browser opens, complete the sign-in there.')}</span>
          </div>
        </form>
      )}
    </section>
  )
}

// ---------------- Elenchi ----------------

/** Un elenco che oltre le prime righe si apre a richiesta. */
function Rows<T>({ items, limit = ROWS, children }: { items: T[]; limit?: number; children: (item: T) => ReactNode }) {
  const [all, setAll] = useState(false)
  const long = items.length > limit + 3
  return (
    <>
      <ul className="cloud-rows">{(all || !long ? items : items.slice(0, limit)).map(children)}</ul>
      {long && (
        <button type="button" className="btn small ghost" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? tr('Mostra meno', 'Show fewer') : tr(`Mostra tutti (${items.length})`, `Show all (${items.length})`)}
        </button>
      )}
    </>
  )
}

function Files({ files }: { files?: string[] }) {
  if (!files?.length) return null
  return (
    <details className="small cloud-soft">
      <summary>{tr(files.length === 1 ? '1 file' : `${files.length} file`, files.length === 1 ? '1 file' : `${files.length} files`)}</summary>
      {files.map((f) => <div key={f} className="mono">{f}</div>)}
    </details>
  )
}

function Row({ tag, title, actions, children }: { tag?: CloudKind; title: string; actions?: ReactNode; children?: ReactNode }) {
  return (
    <li>
      <div>
        {tag && <span className={`tag ${tag}`}>{KIND_TAG[tag]}</span>}
        <span className="name">{title}</span>
        {children}
      </div>
      {actions && <div className="row">{actions}</div>}
    </li>
  )
}

type Item = Pick<CloudChange, 'key' | 'kind' | 'title'> & Partial<CloudChange>

/** Elementi raggruppati per tipo. Con `off` hanno le spunte: dentro ci sono le chiavi senza spunta. */
function Groups({ items, off, setOff, quiet, disabled, action }: {
  items: Item[]
  off?: Set<CloudKey>
  setOff?: (next: Set<CloudKey>) => void
  /** Tutto è nuovo: dirlo a ogni riga non serve. */
  quiet?: boolean
  disabled?: boolean
  action?: (c: Item) => ReactNode
}) {
  const [query, setQuery] = useState('')
  const q = query.trim().toLowerCase()
  const shown = q ? items.filter((c) => `${c.title} ${c.detail ?? ''}`.toLowerCase().includes(q)) : items
  const check = (keys: CloudKey[], on: boolean) => {
    const next = new Set(off)
    for (const k of keys) on ? next.delete(k) : next.add(k)
    setOff?.(next)
  }
  const row = (c: Item) => {
    const text = (
      <span>
        <span className="name">{c.title}</span>
        {c.change && !(quiet && c.change === 'added') && <span className="tag">{CHANGE[c.change]}</span>}
        {c.detail && <span className="small cloud-soft">{c.detail}</span>}
      </span>
    )
    return (
      <li key={c.key}>
        <div>
          {off ? <label className="row"><input type="checkbox" disabled={disabled} checked={!off.has(c.key)} onChange={(e) => check([c.key], e.target.checked)} />{text}</label> : text}
          <Files files={c.files} />
        </div>
        {action?.(c)}
      </li>
    )
  }
  return (
    <div className="cloud-groups">
      {items.length > SEARCH && <input type="search" value={query} aria-label={tr('Cerca negli elementi', 'Search the items')} placeholder={tr('Cerca…', 'Search…')} onChange={(e) => setQuery(e.target.value)} />}
      {(Object.keys(KINDS) as CloudKind[]).map((kind) => {
        const list = shown.filter((c) => c.kind === kind)
        if (!list.length) return null
        const all = (n: number) => (n < list.length ? tr('Spunta tutti', 'Check all') : tr('Togli la spunta a tutti', 'Uncheck all'))
        const on = off ? list.filter((c) => !off.has(c.key)).length : list.length
        return (
          <details key={kind} open>
            <summary>{KINDS[kind]} <span className="small cloud-soft">{on === list.length ? on : tr(`${on} di ${list.length}`, `${on} of ${list.length}`)}</span></summary>
            {off && list.length > 1 && (
              <button type="button" className="btn link small" disabled={disabled} aria-label={`${all(on)}: ${KINDS[kind]}`} onClick={() => check(list.map((c) => c.key), on < list.length)}>
                {all(on)}
              </button>
            )}
            <Rows items={list} limit={GROUP_ROWS}>{row}</Rows>
          </details>
        )
      })}
      {!shown.length && <p className="cloud-soft">{tr('Nessun elemento con questo testo.', 'No items match this text.')}</p>}
    </div>
  )
}

function Skipped({ items, act }: { items: CloudSkipped[]; act: Act }) {
  const order = Object.keys(SKIPPED)
  const sorted = [...items].sort((a, b) => order.indexOf(a.reason) - order.indexOf(b.reason))
  return (
    <Rows items={sorted}>
      {(s) => (
        <Row
          key={s.key}
          tag={cloudKind(s.key)}
          title={s.title}
          actions={
            <>
              {s.reason === 'excluded' && <button className="btn small" disabled={act.disabled} aria-label={tr(`Torna a sincronizzare ${s.title}`, `Sync ${s.title} again`)} onClick={() => act.run(() => window.api.cloudExclude([s.key], false))}>{tr('Torna a sincronizzare', 'Sync it again')}</button>}
              {s.allow && (
                <button
                  className="btn small ghost"
                  disabled={act.disabled}
                  aria-label={tr(`Manda lo stesso ${s.title}`, `Send ${s.title} anyway`)}
                  onClick={() =>
                    act.ask({
                      title: tr(`Mandare «${s.title}» lo stesso?`, `Send “${s.title}” anyway?`),
                      body: [
                        [SKIPPED[s.reason], ...s.details].join(' · '),
                        s.reason === 'secret'
                          ? tr('Mandalo solo se hai controllato che non sia una chiave vera: su GitHub resterebbe nella cronologia anche dopo averla tolta.', 'Send it only if you have checked that it isn’t a real key: on GitHub it would stay in the history even after you remove it.')
                          : tr('Sugli altri PC potrebbe non funzionare finché non correggi i percorsi.', 'It may not work on your other computers until you fix the paths.'),
                        tr('Vale per il contenuto di adesso: se cambia, lo controllo di nuovo.', 'This applies to the current content: if it changes, it gets checked again.')
                      ],
                      action: tr('Manda lo stesso', 'Send anyway'),
                      danger: s.reason === 'secret',
                      fn: () => window.api.cloudAllow(s.key, s.allow!)
                    })
                  }
                >
                  {tr('Manda lo stesso…', 'Send anyway…')}
                </button>
              )}
              {s.onGithub && (
                <button
                  className="btn small ghost"
                  disabled={act.disabled}
                  aria-label={tr(`Togli da GitHub ${s.title}`, `Remove ${s.title} from GitHub`)}
                  onClick={() =>
                    act.ask({
                      title: tr(`Togliere «${s.title}» da GitHub?`, `Remove “${s.title}” from GitHub?`),
                      body: [
                        tr('Su questo PC resta. Agli altri PC verrà proposto di eliminarlo, e lì decidi tu.', 'It stays on this computer. Your other computers will be offered to delete it, and you decide there.'),
                        tr('La versione attuale sparisce, ma la cronologia del repo conserva quelle già mandate. Se contenevano una chiave, cambiala.', 'The current version disappears, but the repo history keeps the ones already sent. If they contained a key, replace it.')
                      ],
                      action: tr('Togli da GitHub', 'Remove from GitHub'),
                      danger: true,
                      fn: () => window.api.cloudRemoveRemote([s.key])
                    })
                  }
                >
                  {tr('Togli da GitHub…', 'Remove from GitHub…')}
                </button>
              )}
            </>
          }
        >
          <div className="small cloud-soft">{SKIPPED[s.reason]}</div>
          {s.details.map((d) => <div key={d} className="small cloud-soft">{d}</div>)}
        </Row>
      )}
    </Rows>
  )
}

/** Una sezione del pannello. Chiusa quando serve solo da consultare. */
function Section({ title, count, hint, closed, children }: { title: string; count?: number; hint?: string; closed?: boolean; children: ReactNode }) {
  const id = useId()
  const h2 = <h2 id={id}>{title}{count !== undefined && <span className="small cloud-soft">{count}</span>}</h2>
  const body = <>{hint && <p className="desc">{hint}</p>}{children}</>
  return <section aria-labelledby={id}>{closed ? <details><summary>{h2}</summary>{body}</details> : <>{h2}{body}</>}</section>
}

// ---------------- Revisione ----------------

function Review({ state, act, heading }: { state: CloudState; act: Act; heading: Ref<HTMLHeadingElement> }) {
  const [off, setOff] = useState<Set<CloudKey>>(new Set())
  const by = (d: CloudChange['direction']) => state.changes.filter((c) => c.direction === d)
  const [push, pull, conflicts] = [by('push'), by('pull'), by('conflict')]
  const kept = push.filter((c) => off.has(c.key)).map((c) => c.key)
  const n = push.length - kept.length
  const confirm = () => act.run(() => window.api.cloudConfirm(kept))
  const receive = !push.length && pull.length > 0

  return (
    <>
      <section>
        <h2 ref={heading} tabIndex={-1}>
          {push.length
            ? tr('Controlla cosa salirà su GitHub', 'Check what will be uploaded to GitHub')
            : receive ? tr('Ho trovato il tuo archivio', 'Your library is here') : tr('Il repo è collegato', 'The repo is connected')}
        </h2>
        <p className="cloud-text">
          <b>{tr('Niente è ancora stato mandato.', 'Nothing has been sent yet.')}</b>{' '}
          {push.length
            ? tr('Se togli la spunta a un elemento, resta solo su questo PC.', 'If you uncheck an item, it stays on this computer only.')
            : receive
              ? tr(`Contiene ${things(pull.length)} che qui ${pull.length === 1 ? 'manca' : 'mancano'}. Prima di installare vedi l’anteprima.`, `It has ${things(pull.length)} missing on this computer. You see a preview before installing.`)
              : tr('Da qui in poi quello che cambi arriva anche sugli altri PC.', 'From now on, what you change also reaches your other computers.')}
        </p>
        <p className="small cloud-soft">{link(state.url ?? `https://github.com/${state.repo}`, state.repo ?? 'GitHub')}{state.empty && ` · ${tr('ancora vuoto', 'still empty')}`}</p>
        {push.length > 0 && (
          <>
            <p className="cloud-text cloud-soft">
              {tr('Se il repo è sul tuo account personale, togli la spunta ai contenuti di lavoro o dei clienti.', 'If the repo is on your personal account, uncheck anything that belongs to your employer or your clients.')}
            </p>
            <Groups items={push} off={off} setOff={setOff} quiet disabled={act.disabled} />
          </>
        )}
      </section>
      {state.skipped.length > 0 && (
        <Section title={tr('Restano su questo PC', 'Staying on this computer')} count={state.skipped.length} hint={tr('Questi elementi non salgono, per il motivo indicato. Gli altri partono lo stesso.', 'These items are not uploaded, for the reason shown. The others go anyway.')}>
          <Skipped items={state.skipped} act={act} />
        </Section>
      )}
      {conflicts.length > 0 && (
        <Section title={tr('Diversi qui e su GitHub', 'Different here and on GitHub')} count={conflicts.length} hint={tr('Non li tocco: dopo questo passaggio scegli tu quale versione tenere, uno per uno.', 'They are left alone: after this step you choose which version to keep, one by one.')}>
          <Groups items={conflicts} />
        </Section>
      )}
      {pull.length > 0 && (
        <Section title={tr('In arrivo dagli altri PC', 'Coming from your other computers')} count={pull.length} hint={receive ? undefined : tr('Prima confermi cosa mandare. Poi queste novità restano in elenco e le installi quando vuoi.', 'First you confirm what to send. Then these stay in the list and you install them whenever you like.')}>
          <Groups items={pull} quiet />
        </Section>
      )}
      <div className="cloud-bar">
        <button className="btn link small" disabled={act.disabled} onClick={() => act.run(() => window.api.cloudDisconnect())}>{tr('Annulla il collegamento', 'Cancel the connection')}</button>
        <span role="status" className="small cloud-soft">{busyText(state)}</span>
        {receive ? (
          <>
            <button className="btn" disabled={act.disabled} onClick={confirm}>{tr('Scelgo dopo', 'I’ll choose later')}</button>
            <button className="btn primary" disabled={act.disabled} onClick={() => act.preview(pull.map((c) => c.key))}>{tr('Installa su questo PC…', 'Install on this computer…')}</button>
          </>
        ) : (
          <button className="btn primary" disabled={act.disabled} onClick={confirm}>{n ? tr(`Manda ${things(n)}`, `Send ${things(n)}`) : tr('Continua senza mandare', 'Continue without sending')}</button>
        )}
      </div>
    </>
  )
}

const busyText = (s: CloudState) =>
  s.busy === 'push' ? tr('Mando le modifiche a GitHub…', 'Sending changes to GitHub…')
    : s.busy === 'fetch' ? tr('Controllo le novità…', 'Checking for news…')
      : s.busy === 'connect' ? tr('Collegamento in corso…', 'Connecting…') : ''

// ---------------- Collegato ----------------

function Ready({ ctx, state, act, heading }: { ctx: Ctx; state: CloudState; act: Act; heading: Ref<HTMLHeadingElement> }) {
  const { decide, news, auto } = cloudTodo(state, ctx.settings)
  const push = state.changes.filter((c) => c.direction === 'push')
  const held = state.changes.filter((c) => c.direction !== 'push' && c.held)
  const [repos, heldRepos] = [state.repos.filter((r) => !r.held), state.repos.filter((r) => r.held)]
  const [plugins, heldPlugins] = [state.plugins.filter((p) => !p.held), state.plugins.filter((p) => p.held)]
  const postponed = held.length + heldRepos.length + heldPlugins.length
  const clear = !state.error && !state.stale && !decide.length && !news.length && !auto.length && !repos.length && !plugins.length && !state.missingEnv.length
  // Solo la voce cambiata: il main tiene repo ed esclusioni aggiornati, la copia di questa finestra può essere vecchia.
  const setAuto = (on: boolean) => act.run(async () => void (await ctx.saveSettings({ cloud: { auto: on } as CloudSettings })))

  const keepHere = (c: Item) => <button className="btn small ghost" disabled={act.disabled} aria-label={tr(`Tieni solo qui ${c.title}`, `Keep ${c.title} here only`)} onClick={() => act.run(() => window.api.cloudExclude([c.key], true))}>{tr('Tieni solo qui', 'Keep here only')}</button>
  const bringBack = (key: CloudKey, title: string) => <button className="btn small ghost" disabled={act.disabled} aria-label={tr(`Riproponi ${title}`, `Bring back ${title}`)} onClick={() => act.run(() => window.api.cloudHold([key], false))}>{tr('Riproponi', 'Bring back')}</button>

  return (
    <>
      <section>
        <div className="row between">
          <div>
            <h2 ref={heading} tabIndex={-1}>{link(state.url ?? `https://github.com/${state.repo}`, state.repo ?? 'GitHub')}</h2>
            <p role="status" className="small cloud-soft">
              {busyText(state) || (
                <>
                  {state.checkedAt ? tr(`Controllato ${relTime(state.checkedAt)}`, `Checked ${relTime(state.checkedAt)}`) : tr('Non ancora controllato', 'Not checked yet')}
                  {' · '}
                  {state.pushedAt ? tr(`ultimo invio ${relTime(state.pushedAt)}`, `last sent ${relTime(state.pushedAt)}`) : tr('nessun invio da questo PC', 'nothing sent from this computer')}
                </>
              )}
            </p>
          </div>
          <div className="row">
            <button className="btn" disabled={act.disabled} onClick={() => act.run(() => window.api.cloudSync())}>{tr('Controlla adesso', 'Check now')}</button>
            <button
              className="btn ghost"
              disabled={act.disabled}
              onClick={() =>
                act.ask({
                  title: tr('Scollegare questo PC?', 'Disconnect this computer?'),
                  body: [tr('Su GitHub e su questo PC resta tutto com’è. Le modifiche smettono di passare da qui agli altri PC, e puoi ricollegare il repo quando vuoi.', 'Everything stays as it is on GitHub and on this computer. Changes stop going between this computer and the others, and you can reconnect the repo whenever you like.')],
                  action: tr('Scollega', 'Disconnect'),
                  fn: () => window.api.cloudDisconnect()
                })
              }
            >
              {tr('Scollega…', 'Disconnect…')}
            </button>
          </div>
        </div>
        {state.pcs.length > 0 && (
          <ul className="cloud-pcs" aria-label={tr('PC collegati', 'Connected computers')}>
            {state.pcs.map((p) => (
              <li key={p.id}>
                <b>{p.name}</b>
                <span className="small cloud-soft">
                  {[p.current && tr('questo PC', 'this computer'), PLATFORM[p.platform] ?? p.platform, tr(`ha mandato ${relTime(p.lastPushAt)}`, `sent ${relTime(p.lastPushAt)}`)].filter(Boolean).join(' · ')}
                </span>
              </li>
            ))}
          </ul>
        )}
        <label className="row cloud-auto">
          <input type="checkbox" checked={ctx.settings.cloud.auto} disabled={act.disabled} onChange={(e) => setAuto(e.target.checked)} />
          {tr('Applica da solo le novità sicure', 'Apply safe news automatically')}
        </label>
        <p className="desc">
          {tr(
            'Sono sicuri gli interruttori dei progetti, le regole, le impostazioni condivise e le modifiche di solo testo alle skill che hai già. Skill nuove, script, server MCP, istruzioni globali ed eliminazioni chiedono sempre un clic.',
            'Safe means project switches, rules, shared settings and text-only changes to skills you already have. New skills, scripts, MCP servers, global instructions and deletions always ask for a click.'
          )}
        </p>
        {ctx.settings.cloud.auto && !ctx.settings.sync.autoRealign && (
          <p className="desc">
            {tr('Ora aspettano un clic anche quelle sicure, perché «Riallinea in automatico» è spento.', 'Right now the safe ones also wait for a click, because “Realign automatically” is off.')}{' '}
            <button className="btn link small" onClick={() => ctx.goto('sync')}>{tr('Apri Archivio e backup', 'Open Library and backups')}</button>
          </p>
        )}
      </section>

      {decide.length > 0 && <Decide items={decide} act={act} />}
      {!!state.gone?.length && (
        <div className="callout">
          <div>
            <b>{tr(`${state.gone.length} elementi non sono più nell’archivio di questo PC`, `${state.gone.length} items are no longer in this computer’s library`)}</b>
            <div className="small">{tr('Sono spariti tutti insieme, quindi su GitHub li ho lasciati. Puoi riportarli qui dalle novità.', 'They disappeared all at once, so they were left on GitHub. You can bring them back from the news.')}</div>
          </div>
          <button
            className="btn"
            disabled={act.disabled}
            onClick={() =>
              act.ask({
                title: tr('Togliere questi elementi da GitHub?', 'Remove these items from GitHub?'),
                body: [state.gone!.map((k) => k.slice(k.indexOf(':') + 1)).join(', '), tr('Gli altri PC li tengono finché non confermi l’eliminazione anche lì. Le versioni vecchie restano nella cronologia del repo.', 'Your other computers keep them until you confirm the deletion there too. Old versions stay in the repo history.')],
                action: tr('Togli da GitHub', 'Remove from GitHub'),
                danger: true,
                fn: () => window.api.cloudRemoveRemote(state.gone!)
              })
            }
          >
            {tr('Togli anche da GitHub…', 'Remove from GitHub too…')}
          </button>
        </div>
      )}
      {news.length > 0 && <News items={news} act={act} />}
      {auto.length > 0 && (
        <p className="cloud-soft cloud-line">{tr(`${auto.length === 1 ? 'Una novità sicura si applica' : `${auto.length} novità sicure si applicano`} da ${auto.length === 1 ? 'sola' : 'sole'} tra poco.`, `${auto.length === 1 ? 'One safe item' : `${auto.length} safe items`} will apply on ${auto.length === 1 ? 'its' : 'their'} own shortly.`)}</p>
      )}
      {clear && (
        <section>
          <h2>{tr('Tutto in ordine', 'All set')}</h2>
          <p className="cloud-text">{tr('Non c’è niente da decidere. Quello che cambi qui arriva da solo su GitHub, e da lì sugli altri PC.', 'There is nothing to decide. What you change here reaches GitHub on its own, and your other computers from there.')}</p>
        </section>
      )}
      {repos.length > 0 && <Projects items={repos} act={act} />}
      <Plugins items={plugins} act={act} />
      {state.missingEnv.length > 0 && (
        <Section title={tr('Da completare', 'To complete')} count={state.missingEnv.length} hint={tr('I server MCP dell’archivio usano queste variabili d’ambiente, che su questo PC non ci sono. I valori non passano da GitHub: impostali qui e riavvia gli agenti.', 'The MCP servers in the library use these environment variables, which are missing on this computer. Values don’t go through GitHub: set them here and restart the agents.')}>
          <Rows items={state.missingEnv}>
            {(v) => (
              <li key={v.name}>
                <div><code>{v.name}</code> <span className="small cloud-soft">{tr('per', 'for')} {fmtList(v.servers)}</span></div>
              </li>
            )}
          </Rows>
        </Section>
      )}
      {push.length > 0 && (
        <Section closed title={tr('In attesa di invio', 'Waiting to be sent')} count={push.length} hint={tr('Partono da soli entro un minuto, o con «Controlla adesso».', 'They go on their own within a minute, or with “Check now”.')}>
          <Groups items={push} action={keepHere} />
        </Section>
      )}
      {state.skipped.length > 0 && (
        <Section closed title={tr('Solo su questo PC', 'On this computer only')} count={state.skipped.length}>
          <Skipped items={state.skipped} act={act} />
        </Section>
      )}
      {postponed > 0 && (
        <Section closed title={tr('Rinviati', 'Postponed')} count={postponed} hint={tr('Le novità tornano in elenco da sole quando cambiano su questo PC o su GitHub. Progetti e plugin restano qui finché non li riproponi.', 'News come back on their own when they change on this computer or on GitHub. Projects and plugins stay here until you bring them back.')}>
          {held.length > 0 && <Groups items={held} action={(c) => bringBack(c.key, c.title)} />}
          {heldRepos.length > 0 && <Rows items={heldRepos}>{(r) => <Row key={r.id} title={r.id} actions={bringBack(`repo:${r.id}`, r.id)} />}</Rows>}
          {heldPlugins.length > 0 && <Rows items={heldPlugins}>{(p) => <Row key={p.id} tag="plugin" title={p.id} actions={bringBack(`plugin:${p.id}`, p.id)} />}</Rows>}
        </Section>
      )}
      {state.matched.length > 0 && <Matched items={state.matched} act={act} />}
      {state.synced.length > 0 && (
        <Section closed title={tr('Sincronizzati', 'In sync')} count={state.synced.length} hint={tr('Sono uguali qui e su GitHub. Se ne tieni uno solo qui, smette di aggiornarsi sugli altri PC. Poi puoi toglierlo da GitHub in «Solo su questo PC».', 'They are the same here and on GitHub. If you keep one here only, it stops updating on your other computers. You can then remove it from GitHub under “On this computer only”.')}>
          <Groups items={state.synced.map((x) => ({ ...x, kind: cloudKind(x.key) }))} action={keepHere} />
        </Section>
      )}
    </>
  )
}

/** Cosa è successo e cosa fanno i due pulsanti: GitHub a sinistra, questo PC a destra. */
function choice(c: CloudChange): { what: string; theirs: string; mine: string } {
  if (c.direction === 'pull') return { what: tr('Eliminato su un altro PC.', 'Deleted on another computer.'), theirs: tr('Elimina anche qui…', 'Delete here too…'), mine: tr('Tieni qui', 'Keep here') }
  if (c.remoteHash === undefined) return { what: tr('Cambiato qui, eliminato su un altro PC.', 'Changed here, deleted on another computer.'), theirs: tr('Elimina anche qui…', 'Delete here too…'), mine: tr('Tieni la mia', 'Keep mine') }
  if (c.change === 'removed') return { what: tr('Eliminato qui, cambiato su un altro PC.', 'Deleted here, changed on another computer.'), theirs: tr('Usa quella di GitHub…', 'Use the GitHub version…'), mine: tr('Elimina anche da GitHub', 'Delete on GitHub too') }
  return { what: tr('Cambiato sia qui sia su un altro PC.', 'Changed both here and on another computer.'), theirs: tr('Usa quella di GitHub…', 'Use the GitHub version…'), mine: tr('Tieni la mia', 'Keep mine') }
}

function Decide({ items, act }: { items: CloudChange[]; act: Act }) {
  const keys = items.map((c) => c.key)
  return (
    <Section title={tr('Da decidere', 'To decide')} count={items.length} hint={tr('Scegli quale versione vale per tutti i PC. L’anteprima mostra cosa cambia qui, e quello che viene sostituito va nel backup.', 'Choose which version counts for every computer. The preview shows what changes here, and anything replaced goes to the backup.')}>
      <Rows items={items}>
        {(c) => {
          const t = choice(c)
          return (
            <Row
              key={c.key}
              tag={c.kind}
              title={c.title}
              actions={
                <>
                  <button className="btn small" disabled={act.disabled} aria-label={`${t.theirs.replace('…', '')} ${c.title}`} onClick={() => act.preview([c.key])}>{t.theirs}</button>
                  <button className="btn small" disabled={act.disabled} aria-label={`${t.mine} ${c.title}`} onClick={() => act.run(() => window.api.cloudKeepMine([c.key]))}>{t.mine}</button>
                </>
              }
            >
              <div className="small cloud-soft">{t.what}{c.detail && ` ${c.detail}`}</div>
              <Files files={c.files} />
            </Row>
          )
        }}
      </Rows>
      {items.length > 1 && (
        <div className="row cloud-actions">
          <button className="btn small ghost" disabled={act.disabled} onClick={() => act.preview(keys)}>{tr('Usa GitHub per tutti…', 'Use GitHub for all…')}</button>
          <button
            className="btn small ghost"
            disabled={act.disabled}
            onClick={() =>
              act.ask({
                title: tr(`Tenere le versioni di questo PC per ${things(items.length)}?`, `Keep this computer’s versions for ${things(items.length)}?`),
                body: [tr('Prendono il posto di quelle su GitHub e arrivano sugli altri PC. Le versioni sostituite restano nella cronologia del repo.', 'They replace the ones on GitHub and reach your other computers. The replaced versions stay in the repo history.')],
                action: tr('Tieni tutte le mie', 'Keep all mine'),
                fn: () => window.api.cloudKeepMine(keys)
              })
            }
          >
            {tr('Tieni tutte le mie…', 'Keep all mine…')}
          </button>
        </div>
      )}
    </Section>
  )
}

function News({ items, act }: { items: CloudChange[]; act: Act }) {
  const [off, setOff] = useState<Set<CloudKey>>(new Set())
  const keys = items.filter((c) => !off.has(c.key)).map((c) => c.key)
  return (
    <Section title={tr('Novità', 'News')} count={items.length} hint={tr('Arrivano dagli altri PC e qui non sono ancora attive.', 'They come from your other computers and are not active here yet.')}>
      <Groups items={items} off={off} setOff={setOff} disabled={act.disabled} />
      <div className="row cloud-actions">
        <button className="btn primary" disabled={act.disabled || !keys.length} onClick={() => act.preview(keys)}>{tr('Anteprima e installa', 'Preview and install')}{keys.length ? ` (${keys.length})` : ''}…</button>
        <button className="btn ghost" disabled={act.disabled || !keys.length} title={tr('Gli elementi con la spunta passano fra i rinviati', 'Checked items move to the postponed ones')} onClick={() => act.run(() => window.api.cloudHold(keys, true))}>{tr('Non ora', 'Not now')}</button>
      </div>
    </Section>
  )
}

const pickRepo = (act: Act, id: string) =>
  act.run(async () => {
    const [path] = await window.api.pickFolders()
    return path ? window.api.cloudMapRepo(id, path) : undefined
  })

function Projects({ items, act }: { items: CloudRepoChoice[]; act: Act }) {
  return (
    <Section title={tr('Progetti da abbinare', 'Projects to match')} count={items.length} hint={tr('Su un altro PC questi progetti hanno interruttori propri. Indica la cartella di questo PC e valgono anche qui. Se il progetto qui non c’è, scegli «Non ora».', 'On another computer these projects have their own switches. Point to the folder on this computer and they apply here too. If the project isn’t here, choose “Not now”.')}>
      <Rows items={items}>
        {(r) => (
          <Row
            key={r.id}
            title={r.id}
            actions={
              <>
                <button className="btn small" disabled={act.disabled} aria-label={tr(`Scegli cartella per ${r.id}`, `Choose folder for ${r.id}`)} onClick={() => pickRepo(act, r.id)}>{tr('Scegli cartella…', 'Choose folder…')}</button>
                <button className="btn small ghost" disabled={act.disabled} aria-label={tr(`Non ora ${r.id}`, `Not now ${r.id}`)} onClick={() => act.run(() => window.api.cloudHold([`repo:${r.id}`], true))}>{tr('Non ora', 'Not now')}</button>
              </>
            }
          >
            <div className="small cloud-soft">{tr(r.keys.length === 1 ? '1 interruttore' : `${r.keys.length} interruttori`, r.keys.length === 1 ? '1 switch' : `${r.keys.length} switches`)}{r.candidates.length > 0 && tr(' · qui può essere:', ' · here it could be:')}</div>
            {r.candidates.map((p) => <div key={p}><button className="btn small mono cloud-path" title={p} disabled={act.disabled} onClick={() => act.run(() => window.api.cloudMapRepo(r.id, p))}>{shortPath(p)}</button></div>)}
          </Row>
        )}
      </Rows>
    </Section>
  )
}

function Matched({ items, act }: { items: CloudRepoMatch[]; act: Act }) {
  return (
    <Section closed title={tr('Progetti abbinati', 'Matched projects')} count={items.length} hint={tr('I loro interruttori valgono per queste cartelle. Se togli una tua scelta, PolyContext cerca di nuovo la cartella da solo.', 'Their switches apply to these folders. If you clear a choice of yours, PolyContext looks for the folder on its own again.')}>
      <Rows items={items}>
        {(r) => (
          <Row
            key={r.id}
            title={r.id}
            actions={
              <>
                <button className="btn small" disabled={act.disabled} aria-label={tr(`Cambia cartella per ${r.id}`, `Change folder for ${r.id}`)} onClick={() => pickRepo(act, r.id)}>{tr('Cambia cartella…', 'Change folder…')}</button>
                {r.chosen && <button className="btn small ghost" disabled={act.disabled} aria-label={tr(`Togli la scelta per ${r.id}`, `Clear the choice for ${r.id}`)} onClick={() => act.run(() => window.api.cloudMapRepo(r.id, null))}>{tr('Togli la scelta', 'Clear choice')}</button>}
              </>
            }
          >
            <div className="small cloud-soft mono" title={r.dir}>{shortPath(r.dir)}</div>
          </Row>
        )}
      </Rows>
    </Section>
  )
}

const installable = (p: CloudPlugin) => p.apps.some((a) => a.source)

/** Resta montato anche senza righe: l'esito dell'installazione si vede dove si è premuto. */
function Plugins({ items, act }: { items: CloudPlugin[]; act: Act }) {
  const [installing, setInstalling] = useState(false)
  const [result, setResult] = useState<SyncApplyResult>()
  if (!items.length && !result) return null
  const ready = items.filter(installable)
  const install = (list: CloudPlugin[]) => {
    setResult(undefined)
    setInstalling(true)
    void act
      .run(async () => {
        const r = await window.api.cloudInstall(list.map((p) => ({ id: p.id, commands: p.apps.flatMap((a) => a.commands) })))
        setResult(r.result)
        void window.api.scanNow().catch(() => undefined)
        return r.state
      })
      .finally(() => setInstalling(false))
  }
  const hint = [
    tr('Li hai su un altro PC. Installa solo quelli che riconosci: il loro codice viene dall’origine indicata.', 'You have them on another computer. Only install the ones you recognise: their code comes from the source shown.'),
    ...(items.some((p) => p.apps.some((a) => a.app === 'codex' && a.source)) ? [tr('In Codex gli eventuali hook partono dopo che li approvi con /hooks.', 'In Codex any hooks run after you approve them with /hooks.')] : [])
  ].join(' ')
  return (
    <Section title={tr('Plugin che qui mancano', 'Plugins missing here')} count={items.length || undefined} hint={items.length ? hint : undefined}>
      {result && <ResultNote r={result} onClose={() => setResult(undefined)} />}
      {/* Tutte le righe: «Installa tutti» non deve comprendere plugin che non si vedono. */}
      <Rows items={items} limit={items.length}>{(p) => <PluginRow key={p.id} plugin={p} act={act} install={() => install([p])} />}</Rows>
      <div className="row cloud-actions">
        {ready.length > 1 && <button className="btn primary" disabled={act.disabled} onClick={() => install(ready)}>{tr(`Installa tutti (${ready.length})`, `Install all (${ready.length})`)}</button>}
        <span role="status" className="small cloud-soft">{installing && tr('Installazione in corso. Può volerci qualche minuto.', 'Installing. It may take a few minutes.')}</span>
      </div>
    </Section>
  )
}

function PluginRow({ plugin, act, install }: { plugin: CloudPlugin; act: Act; install: () => void }) {
  return (
    <Row
      tag="plugin"
      title={plugin.id}
      actions={
        <>
          {installable(plugin) && <button className="btn small" disabled={act.disabled} aria-label={tr(`Installa ${plugin.id}`, `Install ${plugin.id}`)} onClick={install}>{tr('Installa', 'Install')}</button>}
          <button className="btn small ghost" disabled={act.disabled} aria-label={tr(`Non su questo PC ${plugin.id}`, `Not on this computer ${plugin.id}`)} onClick={() => act.run(() => window.api.cloudHold([`plugin:${plugin.id}`], true))}>{tr('Non su questo PC', 'Not on this computer')}</button>
        </>
      }
    >
      {plugin.apps.map((a) => (
        <div key={a.app} className="small cloud-soft">
          {[
            a.app === 'claude' ? 'Claude' : 'Codex',
            a.source ? tr(`da ${a.source}`, `from ${a.source}`) + (a.ref ? ` (${a.ref})` : '') : tr('non riconosco da dove si installa: cercalo nel marketplace di quell’agente', 'its source isn’t recognised: look for it in that agent’s marketplace'),
            !a.enabled && tr('sull’altro PC è spento', 'off on the other computer')
          ].filter(Boolean).join(' · ')}
        </div>
      ))}
      {installable(plugin) && (
        <details className="small cloud-soft">
          <summary>{tr('Comandi', 'Commands')}</summary>
          <Commands text={plugin.apps.flatMap((a) => a.commands).join('\n')} label={tr(`Copia i comandi di ${plugin.id}`, `Copy the commands of ${plugin.id}`)} />
        </details>
      )}
    </Row>
  )
}

function Commands({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const t = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(t)
  }, [copied])
  return (
    <div className="cloud-command">
      <pre className="stderr">{text}</pre>
      <button className="btn small" aria-label={label} onClick={() => void navigator.clipboard.writeText(text).then(() => setCopied(true), () => undefined)}>
        <span aria-live="polite">{copied ? tr('Copiato', 'Copied') : tr('Copia', 'Copy')}</span>
      </button>
    </div>
  )
}
