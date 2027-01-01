import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CLOUD_REPO } from '@shared/cloud'
import { tr } from '@shared/i18n'
import { cleanEnv, CloudError, findExe, type GitConfig, gitError, gitPath, type GitRun, networkConfig, runGit, runProcess } from './git'

/** L'accesso a GitHub: quello di git o di gh, mai un token letto o conservato da noi. Progetto in docs/CLOUD.md. */

/** Sostituibili nelle prove, che non devono toccare la rete né l'account vero. */
export interface GithubDeps {
  fetch?: typeof fetch
  /** gh con questi argomenti; null se non è installato. */
  gh?: (args: string[]) => Promise<GitRun | null>
  /** git ls-remote senza credenziali. */
  lsRemote?: (url: string) => Promise<GitRun>
  ghExe?: () => string | null
}

const findGh = () => findExe('gh', 'GitHub CLI')

async function runGh(args: string[]): Promise<GitRun | null> {
  const exe = findGh()
  if (!exe) return null
  const env = cleanEnv({ GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' })
  return runProcess(exe, args, env, { cwd: os.tmpdir(), timeoutMs: 60_000, maxOut: 1_000_000 })
}

export function parseRepo(text: string): string | null {
  const t = text.trim()
  let rest: string
  const ssh = /^(?:ssh:\/\/)?git@github\.com[:/](.+)$/i.exec(t)
  if (ssh) rest = ssh[1]
  else if (/^https?:\/\//i.test(t) || /^(www\.)?github\.com\//i.test(t)) {
    try {
      const u = new URL(/^https?:/i.test(t) ? t : `https://${t}`)
      if (!/^(www\.)?github\.com$/.test(u.hostname) || u.port) return null
      // Un link copiato dal browser può finire con /settings o /tree/main.
      rest = u.pathname.split('/').slice(1, 3).join('/')
    } catch {
      return null
    }
  } else rest = t
  const repo = rest.replace(/\/$/, '').replace(/\.git$/i, '')
  return CLOUD_REPO.test(repo) ? repo : null
}

export const repoUrl = (repo: string): string => `https://github.com/${repo}.git`
export const createPageUrl = (name: string): string => `https://github.com/new?name=${encodeURIComponent(name)}&visibility=private`

/** L'utente di gh, letto dalla sua configurazione: nessuna richiesta in rete e nessun token. */
async function ghLogin(d: GithubDeps): Promise<string | undefined> {
  const r = await (d.gh ?? runGh)(['config', 'get', '-h', 'github.com', 'user'])
  const login = r?.code === 0 ? r.out.toString('utf8').trim() : ''
  return /^[A-Za-z0-9_-]{1,80}$/.test(login) ? login : undefined
}

export async function tools(d: GithubDeps = {}): Promise<{ git: boolean; ghLogin?: string }> {
  const [git, login] = await Promise.all([
    gitPath().then(
      () => true,
      () => false
    ),
    ghLogin(d)
  ])
  return { git, ...(login ? { ghLogin: login } : {}) }
}

/** Configurazione che fa usare a git l'accesso di gh, solo per il comando a cui si passa. Vuota senza accesso. */
export async function ghCredentials(d: GithubDeps = {}): Promise<GitConfig> {
  const exe = (d.ghExe ?? findGh)()
  if (!exe || !(await ghLogin(d))) return []
  // git passa il valore a sh: barre in avanti e caratteri speciali protetti.
  const quoted = (process.platform === 'win32' ? exe.replaceAll('\\', '/') : exe).replace(/[\\"$`]/g, '\\$&')
  const key = 'credential.https://github.com.helper'
  return [
    [key, ''], // azzera gli altri
    [key, `!"${quoted}" auth git-credential`]
  ]
}

/** Crea il repo privato. Se c'è già va bene: chi lo collega ne controlla il contenuto. */
export async function createRepo(repo: string, d: GithubDeps = {}): Promise<void> {
  if (!CLOUD_REPO.test(repo)) throw new CloudError('invalid', tr('Nome del repository non valido.', 'Invalid repository name.'))
  const gh = d.gh ?? runGh
  const r = await gh(['repo', 'create', repo, '--private'])
  if (!r) throw new CloudError('auth', tr('GitHub CLI (gh) non è installato: crea il repository dal sito.', 'GitHub CLI (gh) is not installed: create the repository on the website.'))
  if (r.code !== 0 && !/already exists/i.test(r.err)) {
    if (/gh auth|HTTP 40[13]|permission|scope|not accessible/i.test(r.err))
      throw new CloudError('auth', tr("L'accesso di GitHub CLI non basta per creare questo repository.", 'The GitHub CLI sign-in cannot create this repository.'))
    if (/error connecting|dial tcp|no such host|timeout/i.test(r.err)) throw new CloudError('offline', tr('GitHub non è raggiungibile.', 'GitHub cannot be reached.'))
    // gh scrive «GraphQL: …» o «HTTP 422: …», senza il prefisso di git.
    throw gitError({ ...r, err: `error: ${r.err.trim().split(/\r?\n/)[0]}` }, false)
  }
  // Una regola dell'organizzazione può cambiare la visibilità richiesta.
  const v = await gh(['repo', 'view', repo, '--json', 'visibility', '--jq', '.visibility'])
  const visibility = v?.code === 0 ? v.out.toString('utf8').trim().toUpperCase() : ''
  if (visibility === 'PRIVATE') return
  if (visibility) throw new CloudError('public', tr(`${repo} esiste ma non è privato: non si invia nulla.`, `${repo} exists but is not private: nothing will be uploaded.`))
  throw new CloudError('unverified', tr(`${repo} esiste, ma non si riesce a verificare che sia privato.`, `${repo} exists, but it could not be verified as private.`))
}

/** ls-remote come un estraneo: nessun helper, nessuna intestazione dell'utente, nessun .netrc (home vuota). */
export async function anonymousLsRemote(url: string, extra: GitConfig = []): Promise<GitRun> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-anon-'))
  try {
    const config = [...(await networkConfig({ anonymous: true })), ...extra]
    return await runGit(['ls-remote', '--heads', url], { cwd: home, config, maxOut: 10_000_000, env: { HOME: home, USERPROFILE: home, NETRC: path.join(home, 'none') } })
  } finally {
    await fs.rm(home, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
}

/** Il repo si vede senza accesso? Un repo che non esiste risulta «private», come per GitHub. */
export async function checkPrivate(repo: string, d: GithubDeps = {}): Promise<'private' | 'public' | 'unknown'> {
  if (!CLOUD_REPO.test(repo)) return 'unknown'
  try {
    const res = await (d.fetch ?? fetch)(`https://api.github.com/repos/${repo}`, {
      headers: { 'User-Agent': 'PolyContext', Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(15_000)
    })
    void res.body?.cancel().catch(() => {})
    if (res.status === 200) return 'public'
    if (res.status === 404) return 'private'
  } catch {
    // senza risposta si prova con git, che conosce anche il proxy dell'utente
  }
  try {
    const r = await (d.lsRemote ?? anonymousLsRemote)(repoUrl(repo))
    if (r.code === 0 || r.failed === 'too-big') return 'public'
    // Solo una richiesta di accesso è chiara: un 403 può essere un limite o un proxy.
    if (/could not read username|authentication failed|repository .*not found|returned error: 40[14]/i.test(r.err)) return 'private'
  } catch {
    // git assente o configurazione rovinata
  }
  return 'unknown'
}
