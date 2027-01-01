import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import type { CloudErrorCode } from '@shared/cloud'
import { tr } from '@shared/i18n'
import { maskSecrets } from '../core/secrets'
import { killTree } from '../profiler/killTree'
import { findTool } from '../scout/proc'

/**
 * Esecuzione di git e gh per l'archivio su GitHub. La configurazione git dell'utente non si applica (hook, filtri,
 * insteadOf, firma, identità): da lì si prendono solo accesso e rete (`networkConfig`). Regole in docs/CLOUD.md.
 */

export class CloudError extends Error {
  constructor(
    readonly code: CloudErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'CloudError'
  }
}

export type GitConfig = [string, string][]

export interface GitRun {
  code: number | null
  out: Buffer
  err: string
  /** Fermato da noi: tempo scaduto o uscita oltre maxOut. */
  failed?: 'timeout' | 'too-big'
}

export interface RunOptions {
  cwd?: string
  input?: Buffer | string
  /** Un clic dell'utente: Git Credential Manager può aprire il browser. */
  interactive?: boolean
  timeoutMs?: number
  config?: GitConfig
  env?: Record<string, string>
  /** Byte di uscita oltre i quali il processo si chiude. */
  maxOut?: number
}

/** Basta anche per un invio grande su una linea lenta. */
const BACKGROUND_MS = 180_000
const INTERACTIVE_MS = 300_000
const ERR_CAP = 64_000
/** GIT_CONFIG_GLOBAL è della 2.32: con una versione più vecchia hook e filtri dell'utente resterebbero attivi. */
const MIN_GIT = [2, 32]

/** Toglie le credenziali da un testo di git o gh. */
export const redact = (s: string): string =>
  maskSecrets(s, [])
    .replace(/(\w:\/\/)[^/\s'"]*@/g, '$1***@')
    .replace(/\b(gh[a-z]|github_pat)_[A-Za-z0-9_]{8,}/g, '$1_***')
    .replace(/((?:authorization|password|cookie)\s*[:=]\s*)[^\r\n]+/gi, '$1***')

/** Un processo senza shell e senza finestra, con tempo massimo e chiusura dell'intero albero. Non lancia mai. */
export function runProcess(cmd: string, args: string[], env: NodeJS.ProcessEnv, o: Pick<RunOptions, 'cwd' | 'input' | 'maxOut'> & { timeoutMs: number }): Promise<GitRun> {
  return new Promise((resolve) => {
    const out: Buffer[] = []
    let size = 0
    let err = ''
    let failed: GitRun['failed']
    let timer: NodeJS.Timeout | undefined
    const done = (code: number | null, more = '') => {
      clearTimeout(timer)
      resolve({ code: failed ? null : code, out: Buffer.concat(out), err: redact(err + more), ...(failed ? { failed } : {}) })
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(cmd, args, { cwd: o.cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (e) {
      done(null, (e as Error).message)
      return
    }
    const stop = (why: NonNullable<GitRun['failed']>) => {
      if (failed) return
      failed = why
      // Un nipote che tiene aperta l'uscita non deve bloccare la promessa.
      void killTree(child.pid).finally(() => done(null))
    }
    timer = setTimeout(() => stop('timeout'), o.timeoutMs)
    child.stdout?.on('data', (d: Buffer) => {
      if (failed) return
      size += d.length
      if (o.maxOut !== undefined && size > o.maxOut) return stop('too-big')
      out.push(d)
    })
    child.stderr?.on('data', (d: Buffer) => {
      err = (err + d.toString('utf8')).slice(-ERR_CAP)
    })
    child.on('error', (e) => done(null, e.message))
    child.on('close', (code) => {
      if (!failed) done(code)
    })
    // Il processo può chiudersi prima di aver letto tutto: l'errore vero è nel codice di uscita.
    child.stdin?.on('error', () => {})
    child.stdin?.end(o.input ?? '')
  })
}

/**
 * L'ambiente senza le variabili che cambiano repo, configurazione, domande o tracce (le tracce contengono i token).
 * Restano quelle di rete (certificati e proxy).
 */
export function cleanEnv(over: Record<string, string> = {}, keep?: RegExp): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  const replaced = new Set(Object.keys(over).map((k) => k.toUpperCase()))
  for (const [k, v] of Object.entries(process.env)) {
    const K = k.toUpperCase()
    if (replaced.has(K)) continue
    if (!keep?.test(K) && /^(GIT_(?!SSL_|PROXY_|HTTP_PROXY_)|GCM_(TRACE|INTERACTIVE)|SSH_ASKPASS|LC_ALL$|LANGUAGE$|GH_(DEBUG|HOST|REPO|FORCE_TTY)$)/.test(K)) continue
    env[k] = v
  }
  return { ...env, ...over }
}

/** Su Windows solo .exe: uno .cmd chiederebbe una shell. */
export const findExe = (name: string, dir: string): string | null => {
  const win = process.platform === 'win32'
  const names = [win ? `${name}.exe` : name]
  // Le cartelle standard servono quando il programma è stato installato dopo l'avvio dell'app.
  return findTool(names) ?? (win ? findTool(names, { dirs: [path.join(process.env.ProgramFiles ?? 'C:\\Program Files', dir)] }) : null)
}

const checked = new Set<string>()

/** Il percorso di git, oppure un errore `no-git`. */
export async function gitPath(): Promise<string> {
  const exe = findExe('git', 'Git\\cmd')
  if (!exe) throw new CloudError('no-git', tr('Git non è installato su questo PC.', 'Git is not installed on this PC.'))
  if (checked.has(exe)) return exe
  const r = await runProcess(exe, ['--version'], cleanEnv({ LC_ALL: 'C' }), { cwd: os.tmpdir(), timeoutMs: 15_000 })
  const v = /(\d+)\.(\d+)/.exec(r.out.toString('utf8'))
  if (r.code !== 0 || !v) throw new CloudError('no-git', tr('Git è installato ma non si avvia.', 'Git is installed but does not start.'))
  const [major, minor] = [Number(v[1]), Number(v[2])]
  if (major < MIN_GIT[0] || (major === MIN_GIT[0] && minor < MIN_GIT[1]))
    throw new CloudError('no-git', tr(`Serve Git ${MIN_GIT.join('.')} o più recente: qui c'è la ${v[0]}.`, `Git ${MIN_GIT.join('.')} or later is required: this PC has ${v[0]}.`))
  checked.add(exe)
  return exe
}

const BASE: GitConfig = [
  ['protocol.allow', 'never'],
  ['protocol.https.allow', 'always'],
  // Un repo rinominato o trasferito deve dare errore, non mandare i dati altrove.
  ['http.followRedirects', 'false'],
  ['transfer.fsckObjects', 'true'],
  ['gc.auto', '0'],
  ['maintenance.auto', 'false'],
  ['submodule.recurse', 'false']
]

const where = (cwd: string) => ({ GIT_CEILING_DIRECTORIES: path.dirname(cwd), GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', LC_ALL: 'C' })

export async function runGit(args: string[], o: RunOptions = {}): Promise<GitRun> {
  const exe = await gitPath()
  const cwd = o.cwd ?? os.tmpdir()
  const config = [...BASE, ...(o.config ?? [])]
  // La configurazione passa dall'ambiente: negli argomenti la vedrebbero gli altri processi.
  const env = cleanEnv({
    ...where(cwd),
    GCM_INTERACTIVE: o.interactive ? 'auto' : 'never',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: String(config.length),
    ...Object.fromEntries(config.flatMap(([k, v], i) => [[`GIT_CONFIG_KEY_${i}`, k], [`GIT_CONFIG_VALUE_${i}`, v]])),
    ...o.env
  })
  return runProcess(exe, args, env, { cwd, input: o.input, maxOut: o.maxOut, timeoutMs: o.timeoutMs ?? (o.interactive ? INTERACTIVE_MS : BACKGROUND_MS) })
}

/** Proxy e certificati: ciò che serve anche a una richiesta anonima. */
const ANONYMOUS = /^http\.(.*\.)?(proxy|proxyauthmethod|proxyssl\w+|sslbackend|sslverify|sslcainfo|sslcapath|sslversion|schannel\w+|version)$/i

/**
 * Accesso e rete dalla configurazione dell'utente (sistema, globale, con gli include), nell'ordine di git.
 * anonymous: senza nulla che possa identificare l'utente.
 */
export async function networkConfig(o: { gitDir?: string; anonymous?: boolean } = {}): Promise<GitConfig> {
  const exe = await gitPath()
  const cwd = o.gitDir ?? os.tmpdir()
  const env = cleanEnv(where(cwd), /^GIT_CONFIG/)
  const r = await runProcess(exe, [...(o.gitDir ? ['--git-dir', o.gitDir] : []), 'config', '--list', '-z', '--includes'], env, { cwd, timeoutMs: 15_000 })
  if (r.code !== 0) throw gitError(r)
  return r.out
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
    .map((e): [string, string] => {
      const nl = e.indexOf('\n')
      return nl < 0 ? [e, 'true'] : [e.slice(0, nl), e.slice(nl + 1)]
    })
    .filter(([k]) => (o.anonymous ? ANONYMOUS.test(k) : /^(credential|http)\./i.test(k) && !/\.followredirects$/i.test(k)))
}

/** Un oggetto del repo locale manca o è rovinato. Le righe «remote:» parlano dell'altro lato. */
export const isCorrupt = (r: GitRun): boolean =>
  r.err.split(/\r?\n/).some((l) => !l.startsWith('remote:') && /\bcorrupt|bad object|object file .* is empty|unable to read|unable to unpack|inflate:|invalid object|could not get object info|not a git repository|bad config/i.test(l))

/** L'errore di git per l'utente. `interactive` assente: comando locale, senza rete. */
export function gitError(r: GitRun, interactive?: boolean): CloudError {
  // Il nome del repo sta negli indirizzi e non deve decidere l'errore.
  const e = r.err.replace(/https?:\/\/[^\s']+/g, '')
  if (r.failed === 'timeout' && interactive !== undefined)
    return interactive
      ? new CloudError('auth', tr("L'operazione non è finita in cinque minuti: completa l'accesso a GitHub e riprova.", 'The operation did not finish in five minutes: complete the GitHub sign-in and try again.'))
      : new CloudError('offline', tr('GitHub non ha risposto in tempo.', 'GitHub did not respond in time.'))
  if (r.failed) return new CloudError('git', tr("Git non ha finito in tempo un'operazione su questo PC.", 'Git did not finish a local operation in time.'))
  if (/returned error: 30\d|redirection/i.test(e))
    return new CloudError('missing', tr('Il repository è stato rinominato o trasferito: collega il nuovo indirizzo.', 'The repository was renamed or transferred: connect its new address.'))
  if (/repository was archived/i.test(e)) return new CloudError('git', tr('Il repository è archiviato su GitHub: si può solo leggere.', 'The repository is archived on GitHub: it is read-only.'))
  if (/repository .*not found|returned error: 404|does not appear to be a git repository/i.test(e))
    return new CloudError('missing', tr("Il repository non esiste, o l'account usato non può vederlo.", 'The repository does not exist, or the account in use cannot see it.'))
  if (/returned error: 40[13]|authentication failed|could not read (username|password)|permission to .* denied|access to repository not granted|user cancelled/i.test(e))
    return new CloudError('auth', tr("Serve l'accesso a GitHub con un account che può usare questo repository.", 'Sign in to GitHub with an account that can use this repository.'))
  if (/GH0\d\d|rule violations|hook declined|protected branch/i.test(e))
    return new CloudError('git', tr("GitHub ha rifiutato l'invio per una regola del repository.", 'GitHub rejected the upload because of a repository rule.'))
  if (/fsck|error in (tree|commit|blob|tag)\b/i.test(e))
    return new CloudError('invalid', tr('Il repository su GitHub contiene dati non validi.', 'The repository on GitHub contains invalid data.'))
  if (/could not resolve|failed to connect|couldn't connect|could not connect|connection (was |timed |refused|reset|closed)|timed out|network is unreachable|recv failure|send failure|early EOF|unexpected disconnect|hung up|tunnel failed|empty reply|SSL_ERROR_SYSCALL|returned error: (429|5\d\d)/i.test(e))
    return new CloudError('offline', tr('GitHub non è raggiungibile.', 'GitHub cannot be reached.'))
  if (isCorrupt(r)) return new CloudError('git', tr('La copia locale del repository è rovinata: riprova, si riscarica da sola.', 'The local copy of the repository is damaged: try again, it will be downloaded again.'))
  const line = (r.err.split(/\r?\n/).find((l) => /^(fatal|error): /.test(l)) ?? '').replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').slice(0, 300)
  return new CloudError('git', line ? tr(`Errore di Git: ${line}`, `Git error: ${line}`) : tr('Git ha dato un errore.', 'Git reported an error.'))
}
