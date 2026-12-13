import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { killTree } from '../profiler/killTree'

/**
 * Programmi esterni del valutatore di skill (yt-dlp, ffmpeg, uv, SkillSpector): partono solo per una richiesta
 * dell'utente al copilota o per un clic, con argomenti fissi scritti qui, un tempo massimo e la chiusura dell'intero albero.
 */

export interface RunResult {
  code: number | null
  out: string
  err: string
  timedOut: boolean
}

const CAP = 400_000

export function runTool(cmd: string, args: string[], opts: { timeoutMs: number; env?: Record<string, string>; cwd?: string }): Promise<RunResult> {
  return new Promise((resolve) => {
    let out = ''
    let err = ''
    let timedOut = false
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      resolve({ code: null, out: '', err: (e as Error).message, timedOut: false })
      return
    }
    const timer = setTimeout(() => {
      timedOut = true
      void killTree(child.pid)
    }, opts.timeoutMs)
    child.stdout?.on('data', (d: Buffer) => {
      if (out.length < CAP) out += d.toString('utf8')
    })
    child.stderr?.on('data', (d: Buffer) => {
      if (err.length < CAP) err += d.toString('utf8')
    })
    child.on('error', (e) => {
      clearTimeout(timer)
      resolve({ code: null, out, err: err + e.message, timedOut })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, out, err, timedOut })
    })
  })
}

/** Un eseguibile: variabile d'ambiente, cartelle note, PATH. */
export function findTool(names: string[], opts: { envVar?: string; env?: NodeJS.ProcessEnv; dirs?: string[] } = {}): string | null {
  const env = opts.env ?? process.env
  const forced = opts.envVar ? env[opts.envVar]?.trim() : undefined
  if (forced) return existsSync(forced) ? forced : null
  const win = process.platform === 'win32'
  const home = os.homedir()
  const known = [
    path.join(home, '.local', 'bin'),
    ...(win ? [path.join(env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local'), 'Microsoft', 'WinGet', 'Links')] : ['/opt/homebrew/bin', '/usr/local/bin']),
    ...(opts.dirs ?? [])
  ]
  const exts = win ? ['.exe', '.cmd', '.bat', ''] : ['']
  for (const dir of [...known, ...(env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean)])
    for (const n of names)
      for (const x of exts) {
        const f = path.join(dir, n + x)
        if (existsSync(f)) return f
      }
  return null
}

/** Le ultime righe di un'uscita, per un messaggio d'errore. */
export const tail = (s: string, n = 6) => s.trim().split(/\r?\n/).slice(-n).join('\n')
