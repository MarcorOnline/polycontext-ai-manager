import { PROBE_ENGINES, TOOL_APPS, type ProbeProfile, type ToolChoice } from '@shared/types'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { exists, isDir, listDirs, readJson } from '../core/fsutil'

// Solo per la UI della sonda. Gli indirizzi non entrano nell'inventario, nei log o nel copilota.
async function orcaProfileEmails(orca: ResolvedPaths['orca']): Promise<Record<string, string>> {
  if (!orca.root) return {}
  const index = await readJson<{ activeProfileId?: string }>(path.join(orca.root, 'orca-profile-index.json'))
  const id = index?.activeProfileId
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id)) return {}
  const emails: Record<string, string> = {}
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(path.join(orca.root, 'profiles', id, 'profile-state.db'), { readOnly: true })
    try {
      const query = db.prepare(`SELECT a.value ->> 'id' AS id, a.value ->> 'email' AS email
        FROM profile_state_documents d, json_each(d.payload, ?) a WHERE d.domain = 'settings'`)
      for (const family of PROBE_ENGINES) {
        for (const row of query.all(`$.${family}ManagedAccounts`)) {
          if (profileId(row.id) && typeof row.email === 'string' &&
            row.email.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(row.email)) emails[`${family}:${row.id}`] = row.email
        }
      }
    } finally {
      db.close()
    }
  } catch {
    // Versione di Orca diversa o database occupato. Restano disponibili i profili numerati.
  }
  return emails
}

const profileId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id) && id !== 'selected-host'

export async function orcaProfilePaths(orca: ResolvedPaths['orca'], hidden: ToolChoice[]) {
  const profiles = new Map<string, ProbeProfile & { dirs?: string[] }>()
  if (!orca.root || hidden.includes('orca')) return []
  const emails = await orcaProfileEmails(orca)
  for (const family of ['claude', 'codex'] as const) {
    if (hidden.includes(family)) continue
    for (const home of orca[`${family}Homes`]) {
      const id = path.basename(path.dirname(home))
      const key = `${family}:${id}`
      profiles.set(key, { family, id, label: emails[key] })
    }
  }
  for (const family of TOOL_APPS) {
    if (hidden.includes(family)) continue
    const add = (id: string, label?: string, dirs?: string[]) => {
      const key = `${family}:${id}`
      profiles.set(key, { family, id, label: emails[key] || label || profiles.get(key)?.label, dirs })
    }
    // Gli account dati di Orca separano stato e dati, ma usano le skill della configurazione locale.
    const file = path.join(orca.root, 'managed-data-accounts', family, 'accounts.json')
    const data = await readJson<{ accounts?: { id: string; label?: string }[] }>(file)
    if (Array.isArray(data?.accounts)) for (const a of data.accounts) {
      if (profileId(a?.id)) add(a.id, typeof a.label === 'string' ? a.label.trim().slice(0, 120) : undefined)
    }
    for (const key of Object.keys(emails)) if (key.startsWith(family + ':')) add(key.slice(family.length + 1))
    for (const suffix of ['profiles', 'accounts']) {
      for (const dir of await listDirs(path.join(orca.root, `${family}-${suffix}`))) {
        const id = path.basename(dir)
        if (!profileId(id) || id === 'vault') continue
        const home = path.join(dir, 'home')
        const agy = family === 'antigravity' && suffix === 'profiles' && await isDir(path.join(dir, 'antigravity-cli'))
        if (!agy && !await isDir(home)) continue
        const names = agy ? ['skills', 'config/skills', 'antigravity-cli/skills']
          : family === 'opencode' ? ['skills', 'skill'] : family === 'antigravity' ? ['skills', 'config/skills'] : ['skills']
        const dirs: string[] = []
        for (const name of names) {
          const p = path.join(agy ? dir : home, name)
          if (await isDir(p)) dirs.push(p)
        }
        add(id, undefined, dirs.length ? dirs : undefined)
      }
    }
  }
  return [...profiles.values()]
}

export function cursorAcpCommand(env: NodeJS.ProcessEnv): [string, string[]] | undefined {
  const dirs = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(d => path.isAbsolute(d))
  if (process.platform !== 'win32') {
    dirs.push(path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin')
    const bin = dirs.map(d => path.join(d, 'cursor-agent')).find(existsSync)
    return bin ? [bin, ['acp']] : undefined
  }
  if (env.LOCALAPPDATA && path.isAbsolute(env.LOCALAPPDATA)) dirs.push(path.join(env.LOCALAPPDATA, 'cursor-agent'))
  const script = dirs.map(d => path.join(d, 'cursor-agent.ps1')).find(existsSync)
  const root = process.env.SystemRoot
  if (!script || !root || !path.isAbsolute(root)) return
  return [path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-File', script, 'acp']]
}

export function findAntigravity(env: NodeJS.ProcessEnv): string | undefined {
  const dirs = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(d => path.isAbsolute(d))
  const win = process.platform === 'win32'
  if (win && env.LOCALAPPDATA && path.isAbsolute(env.LOCALAPPDATA)) dirs.push(path.join(env.LOCALAPPDATA, 'agy', 'bin'))
  if (!win) dirs.push(path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin')
  return dirs.map(d => path.join(d, win ? 'agy.exe' : 'agy')).find(existsSync)
}

export function findCopilot(env: NodeJS.ProcessEnv): string | undefined {
  const dirs = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(d => path.isAbsolute(d))
  dirs.push(path.join(os.homedir(), '.local', 'bin'))
  if (process.platform !== 'win32') {
    return [...dirs, '/opt/homebrew/bin', '/usr/local/bin'].map(d => path.join(d, 'copilot')).find(existsSync)
  }
  // Il launcher di VS Code può proporre l’installazione al posto di elencare le skill.
  return dirs.filter(d => path.basename(d).toLowerCase() !== 'copilot-shim').flatMap(d => [
    path.join(d, 'copilot.exe'),
    path.join(d, 'node_modules', '@github', 'copilot-win32-' + process.arch, 'copilot.exe'),
    path.join(d, 'node_modules', '@github', 'copilot', 'npm-loader.js')
  ]).find(existsSync)
}

export function findOpenCode(env: NodeJS.ProcessEnv): string | undefined {
  const win = process.platform === 'win32'
  const dirs = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(d => path.isAbsolute(d))
  if (!win) dirs.push(path.join(os.homedir(), '.opencode', 'bin'), '/opt/homebrew/bin', '/usr/local/bin')
  return dirs.flatMap(d => win
    ? [path.join(d, 'opencode.exe'), path.join(d, 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe')]
    : [path.join(d, 'opencode')]).find(existsSync)
}

/**
 * I file di configurazione nella cartella utente di OpenCode, in ordine di lettura: con lo stesso server in entrambi
 * vale la voce di opencode.jsonc (verificato con OpenCode 2.5.1 il 30/12/2026).
 */
export const openCodeConfigFiles = (dir: string): [string, string] => [path.join(dir, 'opencode.json'), path.join(dir, 'opencode.jsonc')]

/**
 * Unico punto che conosce i percorsi reali per sistema operativo.
 * Restituisce solo candidati esistenti (tranne le home "canoniche", sempre presenti).
 */
export interface ResolvedPaths {
  platform: NodeJS.Platform
  home: string
  claude: {
    /** Claude Code (anche dentro Claude Desktop): CLAUDE_CONFIG_DIR o ~/.claude */
    home: string
    /** ~/.claude.json: MCP utente e per-progetto */
    stateJson: string
    /** claude_desktop_config.json trovati (MSIX, classico, varianti 3p) */
    desktopConfigs: string[]
    /** Cartella dati Desktop (per mcp-user-tool-toggles.json ecc.) */
    desktopDataDirs: string[]
  }
  codex: {
    home: string
    agentsSkills: string
  }
  orca: {
    root?: string
    claudeHomes: string[]
    /** CODEX_HOME delle sessioni Codex di Orca: una per account (codex-accounts/<id>/home) */
    codexHomes: string[]
  }
  machine: {
    claudeManaged: string[]
    codex: string[]
  }
  /**
   * Altri strumenti di coding installati (sola lettura, tranne i server MCP dell'archivio, vedi TOOL_TARGETS): presenti solo se esiste la loro cartella.
   * Come CLAUDE_CONFIG_DIR, anche OPENCODE_CONFIG_DIR e COPILOT_HOME descrivono questo processo, non le app: si ignorano.
   */
  tools?: {
    /** ~/.config/opencode (anche su Windows, verificato con OpenCode 2.4.1 il 12/12/2026). */
    opencode?: string
    /** ~/.cursor */
    cursor?: string
    /** ~/.copilot (Copilot CLI) */
    copilot?: string
    /** ~/.gemini: config/ per MCP e skill, GEMINI.md e AGENTS.md */
    antigravity?: string
  }
}

async function firstExisting(cands: string[]): Promise<string | undefined> {
  for (const c of cands) if (await exists(c)) return c
  return undefined
}

/** Solo eseguibili assoluti, mai la cartella di lavoro del progetto o l'alias WSL. */
export async function bridgeTools() {
  const win = process.platform === 'win32'
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(d => path.isAbsolute(d))
  const python = await firstExisting([
    ...dirs.filter(d => !/\\WindowsApps$/i.test(d)).map(d => path.join(d, win ? 'python.exe' : 'python3')),
    ...(win ? [] : ['/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3'])
  ])
  const bash = await firstExisting(win
    ? [process.env.ProgramFiles, process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')]
        .filter((d): d is string => !!d && path.isAbsolute(d)).map(d => path.join(d, 'Git', 'bin', 'bash.exe'))
    : ['/bin/bash', '/usr/bin/bash'])
  const system = process.env.SystemRoot
  const taskkill = win && system && path.isAbsolute(system) ? path.join(system, 'System32', 'taskkill.exe') : undefined
  return { python, bash, taskkill }
}

async function existing(cands: string[]): Promise<string[]> {
  const out: string[] = []
  for (const c of cands) if (await exists(c)) out.push(c)
  return out
}

export async function resolvePaths(env: NodeJS.ProcessEnv = process.env, platform = process.platform): Promise<ResolvedPaths> {
  const home = os.homedir()
  const appData = env.APPDATA ?? path.join(home, 'AppData', 'Roaming')
  const localAppData = env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local')
  const xdgConfig = env.XDG_CONFIG_HOME ?? path.join(home, '.config')
  const macSupport = path.join(home, 'Library', 'Application Support')

  // ---- Claude Desktop: il pacchetto MSIX reindirizza i dati in %LOCALAPPDATA%\Claude-Data\claude_<publisher>
  const desktopDataCands: string[] = []
  if (platform === 'win32') {
    const claudeData = path.join(localAppData, 'Claude-Data')
    for (const d of await listDirs(claudeData)) if (/^claude_/i.test(path.basename(d))) desktopDataCands.push(d)
    desktopDataCands.push(path.join(appData, 'Claude'))
    for (const pkg of await listDirs(path.join(localAppData, 'Packages'))) {
      if (/^Claude_/i.test(path.basename(pkg))) desktopDataCands.push(path.join(pkg, 'LocalCache', 'Roaming', 'Claude'))
    }
    // Variante "3p" (gateway di terze parti), separata dalla principale.
    desktopDataCands.push(path.join(localAppData, 'Claude-3p'))
  } else if (platform === 'darwin') {
    desktopDataCands.push(path.join(macSupport, 'Claude'), path.join(macSupport, 'Claude-3p'))
  } else {
    desktopDataCands.push(path.join(xdgConfig, 'Claude'))
  }
  const desktopDataDirs = (await existing(desktopDataCands)).filter(Boolean)
  const desktopConfigs = await existing(desktopDataDirs.map((d) => path.join(d, 'claude_desktop_config.json')))

  // ---- Orca: dati utente dell'app Electron (nome cartella "orca")
  const orcaRoot = await firstExisting(
    platform === 'win32'
      ? [path.join(appData, 'orca')]
      : platform === 'darwin'
        ? [path.join(macSupport, 'orca'), path.join(macSupport, 'Orca')]
        : [path.join(xdgConfig, 'orca'), path.join(xdgConfig, 'Orca')]
  )
  const claudeHomes: string[] = []
  const codexHomes: string[] = []
  if (orcaRoot) {
    for (const prof of await listDirs(path.join(orcaRoot, 'claude-profiles'))) {
      const h = path.join(prof, 'home')
      if (await isDir(h)) claudeHomes.push(h)
    }
    // Ogni account Codex di Orca ha la sua home (config.toml e skills/ propri, il resto collegato a ~/.codex).
    // codex-runtime-home contiene solo voci di fiducia: si usa solo se non ci sono account (Orca più vecchio).
    for (const acc of await listDirs(path.join(orcaRoot, 'codex-accounts'))) {
      const h = path.join(acc, 'home')
      if (await isDir(h)) codexHomes.push(h)
    }
    const runtime = path.join(orcaRoot, 'codex-runtime-home', 'home')
    if (!codexHomes.length && (await isDir(runtime))) codexHomes.push(runtime)
  }

  // ---- Livello macchina (policy enterprise): solo se presenti
  const programData = env.ProgramData ?? 'C:\\ProgramData'
  const programFiles = env.ProgramFiles ?? 'C:\\Program Files'
  const claudeManaged = await existing(
    platform === 'win32'
      ? [path.join(programFiles, 'ClaudeCode'), path.join(programData, 'ClaudeCode')]
      : platform === 'darwin'
        ? ['/Library/Application Support/ClaudeCode']
        : ['/etc/claude-code']
  )
  const codexMachine = await existing(
    platform === 'win32' ? [path.join(programData, 'OpenAI', 'Codex'), path.join(programData, 'codex')] : ['/etc/codex']
  )

  // ---- Altri strumenti di coding (sola lettura)
  const tools: NonNullable<ResolvedPaths['tools']> = {}
  const opencode = path.join(xdgConfig, 'opencode')
  if (await isDir(opencode)) tools.opencode = opencode
  if (await isDir(path.join(home, '.cursor'))) tools.cursor = path.join(home, '.cursor')
  if (await isDir(path.join(home, '.copilot'))) tools.copilot = path.join(home, '.copilot')
  if ((await isDir(path.join(home, '.gemini', 'config'))) || (await isDir(path.join(home, '.gemini', 'antigravity')))) tools.antigravity = path.join(home, '.gemini')

  // CLAUDE_CONFIG_DIR / CODEX_HOME volutamente ignorati: descrivono l'ambiente di *questo* processo
  // (es. lanciato da un terminale Orca), non quello delle app desktop, che usano sempre le home canoniche.
  return {
    platform,
    home,
    claude: {
      home: path.join(home, '.claude'),
      stateJson: path.join(home, '.claude.json'),
      desktopConfigs,
      desktopDataDirs
    },
    codex: {
      home: path.join(home, '.codex'),
      agentsSkills: path.join(home, '.agents', 'skills')
    },
    orca: { root: orcaRoot, claudeHomes, codexHomes },
    machine: { claudeManaged, codex: codexMachine },
    tools
  }
}

/**
 * Cartelle delle cronologie delle chat (sola lettura), per l'uso delle skill.
 * Orca collega le sue a quelle di Claude e Codex: i doppioni si tolgono risolvendo i link.
 */
export function transcriptDirs(P: ResolvedPaths): { family: 'claude' | 'codex'; dir: string }[] {
  return [
    { family: 'claude' as const, dir: path.join(P.claude.home, 'projects') },
    ...P.orca.claudeHomes.map((h) => ({ family: 'claude' as const, dir: path.join(h, 'projects') })),
    { family: 'codex' as const, dir: path.join(P.codex.home, 'sessions') },
    { family: 'codex' as const, dir: path.join(P.codex.home, 'archived_sessions') },
    ...P.orca.codexHomes.map((h) => ({ family: 'codex' as const, dir: path.join(h, 'sessions') }))
  ]
}

/** Cartelle progetto da proporre nel wizard del primo avvio. */
export async function suggestProjectRoots(): Promise<string[]> {
  const home = os.homedir()
  const cands = [
    path.join(home, 'source', 'repos'),
    path.join(home, 'Projects'),
    path.join(home, 'projects'),
    path.join(home, 'Code'),
    path.join(home, 'code'),
    path.join(home, 'dev'),
    path.join(home, 'Developer'),
    path.join(home, 'src'),
    path.join(home, 'repos'),
    path.join(home, 'git'),
    path.join(home, 'Documents', 'GitHub')
  ]
  if (process.platform === 'win32') {
    for (const drive of ['C:', 'D:', 'E:']) {
      cands.push(`${drive}\\server\\www`, `${drive}\\laragon\\www`, `${drive}\\Projects`, `${drive}\\dev`, `${drive}\\repos`, `${drive}\\xampp\\htdocs`)
    }
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const c of cands) {
    const k = process.platform === 'win32' ? c.toLowerCase() : c
    if (seen.has(k)) continue
    seen.add(k)
    if (await isDir(c)) out.push(c)
  }
  return out
}
