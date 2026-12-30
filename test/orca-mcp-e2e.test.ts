// Quello che orcaMcp.ts dà per scontato del Claude Code vero: i comandi da eseguire a mano, deniedMcpServers nel repo e la voce che vale
// nei worktree. Home temporanee, nessun account e nessun server raggiungibile. Si avvia solo con POLYCONTEXT_E2E=1.
import { execFile, execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { claudeEnv, command, findClaude } from '../src/main/copilot/claudeCode'
import { toClaude, writeDef, type McpDef } from '../src/main/sync/mcp'
import { orcaMcp } from '../src/main/sync/orcaMcp'
import type { ScopeCtx } from '../src/main/sync/scope'
import { runTool } from '../src/main/scout/proc'

const bin = process.env.POLYCONTEXT_E2E ? findClaude() : null
const win = process.platform === 'win32'
const defs: Record<string, McpDef> = {
  redesign: { transport: 'stdio', command: 'node', args: ['C:/un posto/s.js', '--porta', '1'] },
  brevo: { transport: 'http', url: 'http://127.0.0.1:9/mcp?a=1&b=2', bearerTokenEnvVar: 'BREVO_API_KEY' },
  aws: { transport: 'stdio', command: 'npx', args: ['-y', 'pkg'], envVars: ['AWS_PROFILE'], env: { ALTRO: 'uno due' } }
}
const altro = { type: 'http', url: 'http://127.0.0.1:9/altro', headers: { Authorization: 'Bearer valore-finto' } }
let dir: string
let repo: string
let env: Record<string, string>
const key = (p: string) => p.replace(/\\/g, '/')
const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...a], { cwd: repo })

beforeEach(async () => {
  if (!bin) return
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-orca-e2e-')))
  repo = path.join(dir, "repo d'uso")
  await fs.mkdir(repo)
  git('init', '-q')
  git('commit', '-q', '--allow-empty', '-m', 'primo')
  env = Object.fromEntries(Object.entries(claudeEnv()).filter(([k]) => !/^(ORCA|CLAUDE|ANTHROPIC|MCP_)/.test(k))) as Record<string, string>
})
afterEach(async () => {
  if (dir) await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => undefined)
})

describe.skipIf(!bin)('server MCP in Orca con Claude Code vero', () => {
  const shells: [string, (cmd: string) => [string, string[]]][] = win
    ? [
        ['PowerShell 7', (c) => ['pwsh', ['-NoProfile', '-NonInteractive', '-Command', c]]],
        ['Windows PowerShell 5.1', (c) => ['powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', c]]]
      ]
    : [['sh', (c) => ['sh', ['-c', c]]]]

  it.each(shells)('i comandi mostrati sistemano il profilo senza toccare il resto: %s', async (_, shell) => {
    const root = path.join(dir, 'polycontext')
    const prof = path.join(dir, "orca d'uso", 'p1', 'home')
    await fs.mkdir(prof, { recursive: true })
    const user: Record<string, any> = {}
    const copy: Record<string, any> = {}
    for (const [n, d] of Object.entries(defs)) {
      await writeDef(path.join(root, 'mcp', `${n}.yaml`), d)
      user[n] = toClaude(d)
      // Come le copia Orca: senza Authorization e senza variabili AWS.
      const { headers: _h, ...rest } = structuredClone(user[n])
      if (rest.env) delete rest.env.AWS_PROFILE
      copy[n] = rest
    }
    const stateJson = path.join(dir, '.claude.json')
    await fs.writeFile(stateJson, JSON.stringify({ projects: { [key(repo)]: { mcpServers: user } } }))
    await fs.writeFile(path.join(prof, '.claude.json'), JSON.stringify({ mcpServers: { ...user, altro }, projects: { [key(repo)]: { mcpServers: { ...copy, altro } } } }))
    await fs.writeFile(path.join(prof, '.credentials.json'), '{"mcpOAuth":{"altro":"finto"}}')
    const c = {
      root,
      manifest: { version: 1, skills: {}, instructions: {}, mcp: Object.fromEntries(Object.keys(defs).map((n) => [n, { targets: ['mcp-claude'], default: 'off' }])), repos: { [repo]: { on: Object.keys(defs).map((n) => `mcp:${n}`) } } },
      paths: { platform: process.platform, home: dir, claude: { home: path.join(dir, '.claude'), stateJson }, codex: { home: path.join(dir, '.codex') }, orca: { claudeHomes: [prof], codexHomes: [] } },
      short: (p: string) => p
    } as unknown as ScopeCtx
    const [before] = await orcaMcp(c)
    expect(before.rows.filter((r) => r.state === 'manual')).toHaveLength(5)
    const [exe, args] = shell(before.command!)
    // Il comando chiama `claude`: quello trovato dall'app deve essere nel PATH della shell.
    const PATH = [path.dirname(bin!), process.env.PATH].join(path.delimiter)
    await new Promise<void>((ok, no) => execFile(exe, args, { cwd: dir, env: { ...env, PATH, Path: PATH }, timeout: 60_000 }, (e, out, err) => (e ? no(new Error(`${out}${err}`)) : ok())))
    const [after] = await orcaMcp(c)
    expect(after.rows.filter((r) => r.state !== 'ok')).toEqual([])
    const j = JSON.parse(await fs.readFile(path.join(prof, '.claude.json'), 'utf8'))
    expect(j.mcpServers).toEqual({ altro })
    expect(j.projects[key(repo)].mcpServers.altro).toEqual(altro)
    expect(await fs.readFile(path.join(prof, '.credentials.json'), 'utf8')).toBe('{"mcpOAuth":{"altro":"finto"}}')
  }, 90_000)

  it('deniedMcpServers vale nella sua cartella, le voci di progetto sono quelle del repo principale', async () => {
    const wt = path.join(dir, 'worktree')
    git('worktree', 'add', '-q', wt, '-b', 'ramo')
    const home = path.join(dir, 'profilo')
    const s = (n: string) => ({ type: 'http', url: `http://127.0.0.1:9/${n}` })
    await fs.mkdir(home)
    await fs.writeFile(
      path.join(home, '.claude.json'),
      JSON.stringify({
        mcpServers: { acceso: s('acceso'), vietato: s('vietato'), pannello: s('pannello') },
        projects: {
          [key(repo)]: { hasTrustDialogAccepted: true, mcpServers: { principale: s('principale') }, disabledMcpServers: ['pannello'] },
          [key(wt)]: { hasTrustDialogAccepted: true, mcpServers: { solowt: s('solowt') }, disabledMcpServers: ['acceso'] }
        }
      })
    )
    const deny = async (d: string) => {
      await fs.mkdir(path.join(d, '.claude'), { recursive: true })
      await fs.writeFile(path.join(d, '.claude', 'settings.local.json'), JSON.stringify({ deniedMcpServers: [{ serverName: 'vietato' }] }))
    }
    const list = async (cwd: string) => {
      const [file, args] = command(bin!, ['mcp', 'list'])
      const r = await runTool(file, args, { cwd, env: { ...env, CLAUDE_CONFIG_DIR: home }, timeoutMs: 60_000 })
      return Object.fromEntries([...r.out.matchAll(/^(\w+): http\S+ .*$/gm)].map((m) => [m[1], /Disabled/.test(m[0]) ? 'spento' : 'acceso']))
    }
    await deny(repo)
    const [inMain, inWt] = await Promise.all([list(repo), list(wt)])
    expect(inMain).toEqual({ acceso: 'acceso', principale: 'acceso', pannello: 'spento' })
    expect(inWt).toEqual({ acceso: 'acceso', vietato: 'acceso', principale: 'acceso', pannello: 'spento' })
    await deny(wt)
    expect(await list(wt)).not.toHaveProperty('vietato')
  }, 150_000)

  it('i server di .mcp.json si spengono con i rifiuti, con /mcp e con deniedMcpServers, profilo per profilo', async () => {
    const home = path.join(dir, 'profilo')
    const write = async (f: string, v: unknown) => {
      await fs.mkdir(path.dirname(f), { recursive: true })
      await fs.writeFile(f, JSON.stringify(v))
    }
    const all = ['libero', 'voce', 'pannello', 'utente', 'locale', 'vietatoutente', 'vietatorepo']
    await write(path.join(repo, '.mcp.json'), { mcpServers: Object.fromEntries(all.map((n) => [n, { type: 'http', url: `http://127.0.0.1:9/${n}` }])) })
    await write(path.join(home, '.claude.json'), { projects: { [key(repo)]: { hasTrustDialogAccepted: true, disabledMcpjsonServers: ['voce'], disabledMcpServers: ['pannello'] } } })
    await write(path.join(home, 'settings.json'), { enableAllProjectMcpServers: true, disabledMcpjsonServers: ['utente'], deniedMcpServers: [{ serverName: 'vietatoutente' }] })
    await write(path.join(repo, '.claude', 'settings.local.json'), { disabledMcpjsonServers: ['locale'], deniedMcpServers: [{ serverName: 'vietatorepo' }] })
    const [file, args] = command(bin!, ['mcp', 'list'])
    const r = await runTool(file, args, { cwd: repo, env: { ...env, CLAUDE_CONFIG_DIR: home }, timeoutMs: 60_000 })
    // I rifiutati e i vietati spariscono dall'elenco, come li conta scanner/index.ts (claudeMcpOff).
    expect(Object.fromEntries([...r.out.matchAll(/^(\w+): http\S+ .*$/gm)].map((m) => [m[1], /Disabled/.test(m[0])]))).toEqual({ libero: false, pannello: true })
  }, 90_000)
})
