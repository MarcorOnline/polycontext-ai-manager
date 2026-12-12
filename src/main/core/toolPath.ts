import { existsSync, readdirSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * Un'app avviata da Finder o dal Dock riceve un PATH minimo (/usr/bin:/bin:/usr/sbin:/sbin): Codex o Claude Code
 * installati con npm, node per gli script con #!/usr/bin/env node e npx o uvx dei server MCP non si troverebbero.
 * Si aggiungono in fondo le cartelle note che esistono, senza avviare la shell dell'utente: l'ordine del PATH
 * ricevuto resta quello. Su Windows il PATH arriva intero e non cambia.
 */
export function withToolDirs(current: string | undefined, home = os.homedir(), platform: NodeJS.Platform = process.platform): string {
  const sep = platform === 'win32' ? ';' : ':'
  const parts = (current ?? '').split(sep).filter(Boolean)
  if (platform === 'win32') return parts.join(sep)
  const p = path.posix
  const extra = [
    p.join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    npmPrefixBin(home),
    p.join(home, '.npm-global', 'bin'),
    nvmBin(home),
    p.join(home, '.volta', 'bin'),
    p.join(home, '.bun', 'bin'),
    p.join(home, '.cargo', 'bin')
  ]
  for (const d of extra) if (d && !parts.includes(d) && existsSync(d)) parts.push(d)
  return parts.join(sep)
}

/** prefix= di ~/.npmrc (la cartella globale di npm scelta dall'utente): i comandi installati con -g stanno in <prefix>/bin. */
function npmPrefixBin(home: string): string | undefined {
  try {
    const m = /^\s*prefix\s*=\s*(.+?)\s*$/m.exec(readFileSync(path.join(home, '.npmrc'), 'utf8'))
    if (!m) return undefined
    const prefix = m[1].replace(/^["']|["']$/g, '').replace(/^~(?=\/|$)/, home).replace(/\$\{HOME\}|\$HOME/g, home)
    return path.posix.join(prefix, 'bin')
  } catch {
    return undefined
  }
}

/** La versione più recente installata con nvm. */
function nvmBin(home: string): string | undefined {
  const dir = path.join(home, '.nvm', 'versions', 'node')
  try {
    const num = (v: string) => v.replace(/^v/, '').split('.').map((x) => Number.parseInt(x, 10) || 0)
    const newest = readdirSync(dir)
      .filter((v) => /^v\d/.test(v))
      .sort((a, b) => {
        const x = num(a)
        const y = num(b)
        for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return y[i] - x[i]
        return 0
      })[0]
    return newest ? path.posix.join(home, '.nvm', 'versions', 'node', newest, 'bin') : undefined
  } catch {
    return undefined
  }
}
