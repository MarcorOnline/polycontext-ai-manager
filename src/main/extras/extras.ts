import { existsSync, readdirSync, realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tr } from '@shared/i18n'
import type { ExtraResult, ExtraTool, SkillUsage } from '@shared/types'
import { maskSecrets } from '../core/secrets'
import { findTool, runTool, tail, type RunResult } from '../scout/proc'
import { CATALOG, type CatalogItem } from './catalog'

/**
 * Strumenti che agli agenti sono mancati più volte: li riconosce dalle cronologie, controlla che manchino ancora guardando
 * solo i file (nessun processo) e li installa uno per uno solo su clic, con comandi scritti qui e pacchetti del catalogo.
 */

/** Sessioni diverse in cui deve essere mancato: una volta sola è un caso. */
export const EXTRA_MIN_SESSIONS = 3

export interface ExtrasEnv {
  env: Record<string, string>
  platform?: NodeJS.Platform
  home?: string
  run?: (cmd: string, args: string[]) => Promise<RunResult>
}

const os_ = (e: ExtrasEnv) => ({ platform: e.platform ?? process.platform, home: e.home ?? os.homedir() })

/** Il Python che risponde a "python" (o python3) in un terminale, senza il segnaposto del Microsoft Store. */
export function findPython(e: ExtrasEnv): string | undefined {
  const { platform } = os_(e)
  const names = platform === 'win32' ? ['python.exe'] : ['python3', 'python']
  const dirs = (e.env.PATH ?? e.env.Path ?? '').split(platform === 'win32' ? ';' : ':').filter((d) => d && !/[\\/]WindowsApps[\\/]?$/i.test(d))
  for (const n of names) for (const d of dirs) if (existsSync(path.join(d, n))) return path.join(d, n)
  return undefined
}

const list = (dir: string): string[] => {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

/** Le cartelle in cui quel Python cerca i pacchetti: le sue e quella dell'utente. */
export function sitePackages(python: string, e: ExtrasEnv): string[] {
  const { platform, home } = os_(e)
  if (platform === 'win32') {
    const base = path.dirname(python)
    const version = list(base).map((f) => /^python(3\d+)\.dll$/i.exec(f)?.[1]).find(Boolean)
    const roaming = e.env.APPDATA ?? path.join(home, 'AppData', 'Roaming')
    return [path.join(base, 'Lib', 'site-packages'), ...(version ? [path.join(roaming, 'Python', `Python${version}`, 'site-packages')] : [])]
  }
  let real = python
  try {
    real = realpathSync(python)
  } catch {
    // link rotto: si usa il percorso trovato
  }
  const out = ['/usr/lib/python3/dist-packages']
  for (const lib of [path.join(path.dirname(python), '..', 'lib'), path.join(path.dirname(real), '..', 'lib'), path.join(home, '.local', 'lib')])
    for (const v of list(lib).filter((x) => /^python3\.\d+$/.test(x))) out.push(path.join(lib, v, 'site-packages'), path.join(lib, v, 'dist-packages'))
  for (const v of list(path.join(home, 'Library', 'Python'))) out.push(path.join(home, 'Library', 'Python', v, 'lib', 'python', 'site-packages'))
  return out
}

/** Il comando che installa l'elemento su questo computer, se si può. */
function installer(item: CatalogItem, e: ExtrasEnv): { cmd: string; args: string[]; shown: string } | undefined {
  const { platform } = os_(e)
  if (item.pip) {
    const python = findPython(e)
    // Solo pacchetti già compilati: l'installazione non esegue script del pacchetto.
    return python ? { cmd: python, args: ['-m', 'pip', 'install', '--only-binary', ':all:', '--no-input', '--disable-pip-version-check', item.pip], shown: `python -m pip install --only-binary :all: ${item.pip}` } : undefined
  }
  if (platform === 'win32' && item.winget) {
    const winget = findTool(['winget'], { env: e.env, dirs: [path.join(e.env.LOCALAPPDATA ?? '', 'Microsoft', 'WindowsApps')] })
    return winget ? { cmd: winget, args: ['install', '--id', item.winget, '--exact', '--source', 'winget', '--silent', '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity'], shown: `winget install --id ${item.winget} --exact` } : undefined
  }
  if (platform === 'darwin' && item.brew) {
    const brew = findTool(['brew'], { env: e.env })
    return brew ? { cmd: brew, args: ['install', item.brew], shown: `brew install ${item.brew}` } : undefined
  }
  return undefined
}

export function isPresent(item: CatalogItem, e: ExtrasEnv): boolean {
  if (!item.pip) return !!findTool(item.finds, { env: e.env })
  const python = findPython(e)
  return !!python && sitePackages(python, e).some((d) => item.finds.some((m) => existsSync(path.join(d, m)) || existsSync(path.join(d, `${m}.py`))))
}

/** Gli strumenti da proporre: mancati in più sessioni, ancora assenti, installabili qui e non ignorati. */
export function extraTools(usage: Pick<SkillUsage, 'missing'> | undefined, ignored: Set<string>, e: ExtrasEnv): ExtraTool[] {
  const seen = new Map<string, { sessions: Set<string>; last: string }>()
  for (const m of usage?.missing ?? []) {
    const s = seen.get(m.id) ?? { sessions: new Set(), last: m.t }
    s.sessions.add(m.session)
    if (m.t > s.last) s.last = m.t
    seen.set(m.id, s)
  }
  const out: ExtraTool[] = []
  for (const item of CATALOG) {
    const s = seen.get(item.id)
    if (!s || s.sessions.size < EXTRA_MIN_SESSIONS || ignored.has(`extra|${item.id}`) || isPresent(item, e)) continue
    const how = installer(item, e)
    if (how) out.push({ id: item.id, name: item.name, about: item.about(), sessions: s.sessions.size, last: s.last, command: how.shown })
  }
  return out.sort((a, b) => b.sessions - a.sessions || a.name.localeCompare(b.name))
}

/** Installa gli elementi del catalogo indicati, uno alla volta: al massimo 10 minuti ciascuno. */
export async function installExtras(ids: string[], e: ExtrasEnv): Promise<ExtraResult> {
  const run = e.run ?? ((cmd, args) => runTool(cmd, args, { timeoutMs: 10 * 60_000, env: e.env }))
  const res: ExtraResult = { installed: [], failed: [] }
  for (const id of new Set(ids)) {
    const item = CATALOG.find((c) => c.id === id)
    const how = item && installer(item, e)
    if (!how) {
      res.failed.push({ id, error: tr('Non si può installare su questo computer', 'Cannot be installed on this computer') })
      continue
    }
    const r = await run(how.cmd, how.args)
    if (r.code === 0) res.installed.push(id)
    else res.failed.push({ id, error: r.timedOut ? tr('tempo scaduto', 'timed out') : maskSecrets(tail(r.err || r.out), []) || `exit ${r.code}` })
  }
  return res
}
