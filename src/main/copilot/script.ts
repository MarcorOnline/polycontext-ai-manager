import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { ScriptShell } from '@shared/script'
import { findTool, runTool, type RunResult } from '../scout/proc'

/**
 * Gli script dei blocchi di codice del copilota: partono solo dal tasto Esegui, dopo la conferma dell'utente,
 * da un file temporaneo, con un tempo massimo e la chiusura dell'intero albero.
 */

export const SCRIPT_TIMEOUT_MS = 5 * 60_000

interface ShellCmd {
  cmd: string
  args: (file: string) => string[]
  ext: string
}

/** L'eseguibile della shell; null se manca. Su Windows bash è quello di Git, mai quello di WSL in System32. */
export function findShell(shell: ScriptShell, env: NodeJS.ProcessEnv = process.env): ShellCmd | null {
  const win = process.platform === 'win32'
  if (shell === 'powershell') {
    const cmd = findTool(['pwsh'], { env }) ?? (win ? findTool(['powershell'], { env, dirs: [path.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0')] }) : null)
    return cmd ? { cmd, ext: '.ps1', args: (f) => ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', f] } : null
  }
  if (shell === 'cmd') {
    if (!win) return null
    return { cmd: env.ComSpec ?? path.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'), ext: '.cmd', args: (f) => ['/d', '/c', f] }
  }
  if (!win) {
    const cmd = ['/bin/bash', '/usr/bin/bash', '/bin/sh'].find((p) => existsSync(p))
    return cmd ? { cmd, ext: '.sh', args: (f) => [f] } : null
  }
  const pf = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')].filter((d): d is string => !!d)
  const git = pf.map((d) => path.join(d, 'Git', 'bin', 'bash.exe')).find((p) => existsSync(p))
  if (git) return { cmd: git, ext: '.sh', args: (f) => [f] }
  const onPath = findTool(['bash'], { env })
  return onPath && !/[\\/]system32[\\/]/i.test(onPath) ? { cmd: onPath, ext: '.sh', args: (f) => [f] } : null
}

export async function runScript(sh: ShellCmd, code: string, opts: { dir: string; env: Record<string, string>; cwd: string; timeoutMs?: number }): Promise<RunResult> {
  await fs.mkdir(opts.dir, { recursive: true })
  const file = path.join(opts.dir, `${randomUUID()}${sh.ext}`)
  // Windows PowerShell 5.1 legge i .ps1 senza BOM come ANSI: con il BOM le lettere accentate restano giuste.
  // L'uscita in UTF-8, salvo uno script con param(), che deve restare in cima.
  const utf8 = /^\s*(param\s*\(|\[CmdletBinding)/i.test(code) ? '' : '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n'
  const body = sh.ext === '.ps1' ? '\uFEFF' + utf8 + code : sh.ext === '.cmd' ? code.replace(/\r?\n/g, '\r\n') : code.replace(/\r\n/g, '\n')
  await fs.writeFile(file, body + (sh.ext === '.cmd' ? '\r\n' : '\n'), 'utf8')
  try {
    return await runTool(sh.cmd, sh.args(file), { timeoutMs: opts.timeoutMs ?? SCRIPT_TIMEOUT_MS, env: opts.env, cwd: opts.cwd })
  } finally {
    await fs.rm(file, { force: true }).catch(() => undefined)
  }
}
