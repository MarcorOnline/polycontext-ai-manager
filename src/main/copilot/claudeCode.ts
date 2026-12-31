import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tr } from '@shared/i18n'
import { killTree } from '../profiler/killTree'

/**
 * Il Claude Code installato sul PC, con il login dell'utente.
 * Si cerca e si interroga solo quando l'utente apre il copilota, scrive o preme Installa / Accedi:
 * lo scanner non avvia mai processi.
 */
export interface ClaudeBin {
  path: string
  version: string | null
  /** false se Claude Code dice di non avere un accesso; null se non si sa. */
  loggedIn: boolean | null
}

export interface SetupRun {
  /** Finisce sempre: ok se il programma è uscito con 0. */
  done: Promise<{ ok: boolean; out: string }>
  kill(): void
}

/**
 * Ambiente dei processi di Claude Code: quello dell'app senza CLAUDE_CONFIG_DIR e CODEX_HOME.
 * Da un terminale Orca puntano al profilo di Orca: il copilota usa invece ~/.claude e il login dell'utente
 * (verificato l'11/12/2026: `claude auth status` risulta collegato anche senza).
 */
export function claudeEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const drop = new Set(['CLAUDE_CONFIG_DIR', 'CODEX_HOME'])
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(base)) if (v !== undefined && !drop.has(k.toUpperCase())) env[k] = v
  return env
}

/** POLYCONTEXT_CLAUDE, i posti dell'installer ufficiale, il PATH. Un'installazione npm (claude.cmd) si usa tramite il suo cli.js. */
export function findClaude(env: NodeJS.ProcessEnv = process.env): string | null {
  const forced = env.POLYCONTEXT_CLAUDE?.trim()
  if (forced) return existsSync(forced) ? forced : null
  const home = os.homedir()
  const win = process.platform === 'win32'
  const known = win
    ? [path.join(home, '.local', 'bin', 'claude.exe')]
    : [path.join(home, '.local', 'bin', 'claude'), path.join(home, '.claude', 'local', 'claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude']
  const found = known.find((f) => existsSync(f))
  if (found) return found
  const names = win ? ['claude.exe', 'claude.cmd'] : ['claude']
  for (const dir of (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean)) {
    for (const n of names) {
      const f = path.join(dir, n)
      if (!existsSync(f)) continue
      if (!f.endsWith('.cmd')) return f
      const cli = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js')
      if (existsSync(cli)) return cli
    }
  }
  return null
}

/** Un'installazione npm si lancia tramite node e il suo cli.js. */
export const command = (bin: string, args: string[]): [string, string[]] => (bin.endsWith('.js') ? ['node', [bin, ...args]] : [bin, args])

function output(bin: string, args: string[], env: Record<string, string>): Promise<string> {
  const [cmd, a] = command(bin, args)
  return new Promise((resolve) => {
    execFile(cmd, a, { encoding: 'utf8', timeout: 20_000, windowsHide: true, env }, (_err, stdout) => resolve(stdout ?? ''))
  })
}

/** Percorso, versione e accesso. Due comandi brevi: `--version` e `auth status --json`. */
export async function probeClaude(env = claudeEnv()): Promise<ClaudeBin | null> {
  const bin = findClaude(env)
  if (!bin) return null
  const [ver, status] = await Promise.all([output(bin, ['--version'], env), output(bin, ['auth', 'status', '--json'], env)])
  let loggedIn: boolean | null = null
  try {
    const s = JSON.parse(status) as { loggedIn?: unknown; apiProvider?: unknown }
    // Un accesso all'API diretta o a un'altra piattaforma conta come accesso.
    if (s.loggedIn === true) loggedIn = true
    else if (s.loggedIn === false && (s.apiProvider === undefined || s.apiProvider === 'firstParty')) loggedIn = false
  } catch {
    // versione vecchia o errore: non si sa
  }
  return { path: bin, version: /(\d+\.\d+\.\d+)/.exec(ver)?.[1] ?? null, loggedIn }
}

/** Un processo breve con uscita raccolta (installazione, accesso, comandi): finisce sempre, entro timeout. */
export function run(cmd: string, args: string[], env: Record<string, string>, timeout: number, onOut?: (text: string) => void, cwd?: string): SetupRun {
  const child = spawn(cmd, args, { env, cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  const take = (d: Buffer) => {
    out = (out + d.toString('utf8')).slice(-8000)
    onOut?.(out)
  }
  child.stdout.on('data', take)
  child.stderr.on('data', take)
  let timer: NodeJS.Timeout
  const done = new Promise<{ ok: boolean; out: string }>((resolve) => {
    // Un processo figlio (git, per esempio) terrebbe aperto l'output anche a comando chiuso: si chiude tutto l'albero, e comunque si risponde.
    timer = setTimeout(() => void killTree(child.pid).finally(() => {
      timer = setTimeout(() => resolve({ ok: false, out: `${out}\n${tr('tempo scaduto', 'timed out')}` }), 2000)
    }), timeout)
    child.on('error', (e) => {
      clearTimeout(timer)
      resolve({ ok: false, out: `${out}\n${e.message}` })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ ok: code === 0, out })
    })
  })
  return { done, kill: () => void child.kill() }
}

/**
 * Installer ufficiale (claude.ai/install.ps1 o install.sh): mette Claude Code in ~/.local/bin, senza permessi di amministratore.
 * Su Windows il PowerShell di sistema parte senza PSModulePath: quello di un PowerShell 7 gli nasconderebbe i suoi moduli.
 */
export function installClaude(env = claudeEnv()): SetupRun {
  if (process.platform === 'win32') {
    const clean = Object.fromEntries(Object.entries(env).filter(([k]) => k.toUpperCase() !== 'PSMODULEPATH'))
    return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', 'irm https://claude.ai/install.ps1 | iex'], clean, 10 * 60_000)
  }
  return run('/bin/bash', ['-c', 'curl -fsSL https://claude.ai/install.sh | bash'], env, 10 * 60_000)
}

/** `claude auth login`: apre il browser e aspetta che l'utente entri; onUrl riceve il link appena si conosce. */
export function loginClaude(bin: string, env: Record<string, string>, onUrl: (url: string) => void): SetupRun {
  let sent = false
  const [cmd, args] = command(bin, ['auth', 'login'])
  return run(cmd, args, env, 10 * 60_000, (out) => {
    const url = /https:\/\/\S+/.exec(out)?.[0]
    if (url && !sent) {
      sent = true
      onUrl(url)
    }
  })
}

/**
 * Un comando del Claude Code installato nella cartella cwd, con lo stesso eseguibile e lo stesso ambiente del copilota.
 * Lo usa solo l'applicazione di un piano che installa o disinstalla plugin, su clic dell'utente.
 */
export async function runClaudeCommand(args: string[], cwd: string, opts: { install?: boolean } = {}, env = claudeEnv()): Promise<{ ok: boolean; out: string }> {
  const bin = findClaude(env)
  if (!bin) throw new Error(tr('Claude Code non trovato: installalo dal pannello dell’assistente AI', 'Claude Code not found: install it from the AI assistant panel'))
  return runClient(bin, args, cwd, opts, env)
}

/** Un comando breve di un client. install: scarica con git, quindi ha più tempo e non può aprire finestre per chiedere le credenziali. */
export function runClient(bin: string, args: string[], cwd: string, opts: { install?: boolean }, env: Record<string, string>): Promise<{ ok: boolean; out: string }> {
  const [cmd, a] = command(bin, args)
  return run(cmd, a, opts.install ? { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' } : env, (opts.install ? 5 : 2) * 60_000, undefined, cwd).done
}

/** Confronto di versioni a.b.c: true se v >= min. */
export function atLeast(v: string | null, min: string): boolean {
  if (!v) return false
  const a = v.split('.').map(Number)
  const b = min.split('.').map(Number)
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0)
  return true
}
