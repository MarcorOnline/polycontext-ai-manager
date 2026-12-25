// Approvazione, accesso e stato dei server MCP con il Claude Code vero: home temporanea e server OAuth finto in locale, nessun account.
// Il browser è finto: segue il link e basta. Si avvia solo con POLYCONTEXT_E2E=1.
import { spawn, type ChildProcess } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { EditOp, Inventory, McpServerDef } from '../src/shared/types'
import { claudeEnv, command, findClaude } from '../src/main/copilot/claudeCode'
import { approvalOps, ClaudeMcp } from '../src/main/mcp/claudeMcp'
import type { ResolvedPaths } from '../src/main/paths/resolver'
import { scan } from '../src/main/scanner'
import { runTool } from '../src/main/scout/proc'

const bin = process.env.POLYCONTEXT_E2E ? findClaude() : null
let dir: string
let server: ChildProcess
let port: string

beforeAll(async () => {
  if (!bin) return
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-login-')))
  server = spawn(process.execPath, [path.resolve('test/fixtures/mcp-oauth.mjs')], { stdio: ['ignore', 'pipe', 'ignore'] })
  port = await new Promise<string>((r) => server.stdout!.once('data', (d) => r(String(d).trim())))
})
afterAll(async () => {
  server?.kill()
  if (dir) await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => undefined)
})

describe.skipIf(!bin)('accesso ai server MCP con Claude Code vero', () => {
  it('da approvare, poi accesso nel browser, poi collegato', async () => {
    const home = path.join(dir, '.claude')
    const repo = path.join(dir, 'repos', 'sito con spazi')
    const stateJson = path.join(home, '.claude.json')
    await fs.mkdir(path.join(repo, '.git'), { recursive: true })
    await fs.mkdir(home, { recursive: true })
    await fs.writeFile(path.join(repo, '.mcp.json'), JSON.stringify({ mcpServers: { figma: { type: 'http', url: 'http://127.0.0.1:${POLY_PORT}/mcp', headers: { 'X-Team': '${POLY_PORT}' } } } }))
    await fs.writeFile(stateJson, JSON.stringify({ projects: { [repo.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true } } }))
    const paths: ResolvedPaths = {
      platform: process.platform, home: dir, claude: { home, stateJson, desktopConfigs: [], desktopDataDirs: [] },
      codex: { home: path.join(dir, '.codex'), agentsSkills: path.join(dir, '.agents', 'skills') }, orca: { claudeHomes: [], codexHomes: [] }, machine: { claudeManaged: [], codex: [] }
    }
    const { inventory, mcpDefs }: { inventory: Inventory; mcpDefs: Map<string, McpServerDef> } = await scan({ roots: [path.join(dir, 'repos')], excludeDirs: [], maxDepth: 2 }, paths)
    const id = inventory.instances.find((i) => i.name === 'figma')!.id
    const env = Object.fromEntries(Object.entries(claudeEnv()).filter(([k]) => !/^(ORCA|CLAUDE|ANTHROPIC|MCP_)/.test(k)))
    Object.assign(env, { CLAUDE_CONFIG_DIR: home, POLY_PORT: port })
    const opened: string[] = []
    const api = new ClaudeMcp({
      inventory: () => inventory, def: (h) => mcpDefs.get(h), confirm: async () => true, onChange: () => undefined, env: () => env, workDir: path.join(dir, 'work'), loginTimeoutMs: 30_000,
      openUrl: async (url) => {
        opened.push(url)
        await fetch(url)
      }
    })
    expect(await api.check(id)).toBe('pending')
    // Senza approvazione l'accesso non parte.
    expect(await api.signIn(id)).toBe('pending')
    expect(opened).toHaveLength(0)

    const [op] = (await approvalOps(repo, 'figma', stateJson)) as Extract<EditOp, { op: 'push' }>[]
    await fs.mkdir(path.dirname(op.file), { recursive: true })
    await fs.writeFile(op.file, JSON.stringify({ [op.key[0]]: [op.value] }))
    expect(await api.check(id)).toBe('needs-auth')
    expect(await api.signIn(id)).toBe('connected')
    expect(opened).toHaveLength(1)
    expect(await api.list(repo)).toContainEqual({ name: 'figma', state: 'connected' })
  }, 90_000)

  it('claude mcp login vuole ancora un terminale: se cambia, si può usare quello', async () => {
    const home = path.join(dir, 'home2')
    await fs.mkdir(home, { recursive: true })
    await fs.writeFile(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { figma: { type: 'http', url: `http://127.0.0.1:${port}/mcp` } } }))
    const [cmd, args] = command(bin!, ['mcp', 'login', 'figma', '--no-browser'])
    const r = await runTool(cmd, args, { cwd: home, env: { ...claudeEnv(), CLAUDE_CONFIG_DIR: home }, timeoutMs: 20_000 })
    expect(r.out + r.err).toMatch(/interactive terminal/)
  }, 30_000)
})
