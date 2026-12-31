// I file scritti dall'archivio letti da Cursor CLI e GitHub Copilot CLI veri: home temporanee, server MCP e modello finti, nessun account.
// Si avvia solo con POLYCONTEXT_E2E=1; un client che manca è saltato. Verificato con Cursor CLI 2026.12.23 e Copilot CLI 1.0.129 il 31/12/2026.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, promises as fs, readdirSync } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ToolAppId } from '../src/shared/types'
import { DEFAULT_SETTINGS } from '../src/main/core/settings'
import { findCopilot, type ResolvedPaths } from '../src/main/paths/resolver'
import { SyncEngine } from '../src/main/sync/engine'

const e2e = !!process.env.POLYCONTEXT_E2E
const win = process.platform === 'win32'
const FIXTURE = path.resolve('test/fixtures/mcp-env.mjs')

/** Cursor CLI senza il suo launcher, che può installare un aggiornamento. */
function findCursor(): [string, string[]] | undefined {
  const root = win ? path.join(process.env.LOCALAPPDATA ?? '', 'cursor-agent') : path.join(os.homedir(), '.local', 'share', 'cursor-agent')
  const versions = path.join(root, 'versions')
  if (!existsSync(versions)) return undefined
  const newest = readdirSync(versions).filter((v) => /^\d{4}\.\d/.test(v)).sort().at(-1)
  const dir = newest && path.join(versions, newest)
  const node = dir && path.join(dir, win ? 'node.exe' : 'node')
  return node && existsSync(node) ? [node, [path.join(dir, 'index.js')]] : undefined
}
const copilotBin = e2e ? findCopilot(process.env) : undefined
const copilot: [string, string[]] | undefined = !copilotBin ? undefined : copilotBin.endsWith('.js') ? [process.execPath, [copilotBin]] : [copilotBin, []]
const cursor = e2e ? findCursor() : undefined

let dir: string
let web: http.Server
let base: string
/** Le richieste arrivate al server MCP remoto finto: percorso, Authorization. */
const hits: string[] = []

beforeAll(async () => {
  if (!e2e) return
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-toolsmcp-')))
  web = http.createServer((q, r) => {
    if (q.url!.endsWith('/chat/completions')) {
      // Il modello finto di Copilot: una risposta breve e basta.
      const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'finto', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
      r.writeHead(200, { 'content-type': 'text/event-stream' })
      r.end(chunk({ role: 'assistant', content: 'ok' }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n')
      return
    }
    hits.push(`${q.url} ${q.headers.authorization ?? '-'}`)
    r.writeHead(500).end()
  })
  await new Promise<void>((r) => web.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(web.address() as { port: number }).port}`
})
afterAll(async () => {
  web?.close()
  if (dir) await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
})

/** Solo variabili di sistema e una PATH senza gh: la CLI di Copilot ne userebbe l'account. */
function cleanEnv(home: string, extra: Record<string, string>): Record<string, string> {
  const keep = Object.entries(process.env).filter(([k]) => /^(SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PATHEXT|TEMP|TMP|TMPDIR|LANG|PROCESSOR_ARCHITECTURE)$/i.test(k)) as [string, string][]
  const sys = win ? [path.join(process.env.SystemRoot!, 'System32')] : ['/usr/bin', '/bin']
  return {
    ...Object.fromEntries(keep),
    PATH: [path.dirname(process.execPath), ...sys].join(path.delimiter),
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'roam'), LOCALAPPDATA: path.join(home, 'local'),
    XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, 'data'), XDG_STATE_HOME: path.join(home, 'state'), XDG_CACHE_HOME: path.join(home, 'cache'),
    POLY_NODE: process.execPath, POLY_TOKEN: 'valore-finto', POLY_HIDDEN: 'non elencata', ...extra
  }
}

function run([bin, pre]: [string, string[]], args: string[], cwd: string, env: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, [...pre, ...args], { cwd, env, windowsHide: true, detached: !win, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    const timer = setTimeout(() => {
      if (win) spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)])
      else process.kill(-child.pid!, 'SIGKILL')
      reject(new Error(`tempo scaduto: ${out.slice(-600)}`))
    }, 80_000)
    child.on('error', reject)
    child.on('close', () => (clearTimeout(timer), resolve(out)))
  })
}

/** Porta i server di una ~/.claude.json finta nello strumento, con un piano dell'archivio. */
async function setup(app: ToolAppId & ('cursor' | 'copilot')) {
  const home = path.join(dir, app)
  const conf = path.join(home, `.${app}`)
  const work = path.join(home, 'lavoro')
  const dump = path.join(home, 'dump.json')
  await Promise.all([conf, work].map((d) => fs.mkdir(d, { recursive: true })))
  await fs.writeFile(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: {
    finto: { type: 'stdio', command: '${POLY_NODE}', args: [FIXTURE, '--t=${POLY_TOKEN}', '${POLY_MANCA:-riserva}'], env: { MODE: 'ok', DUMP_FILE: dump, POLY_TOKEN: '${POLY_TOKEN}' } },
    remoto: { type: 'http', url: `${base}/${app}`, headers: { Authorization: 'Bearer ${POLY_TOKEN}' } }
  } }))
  const settings = { ...DEFAULT_SETTINGS, ssotPath: path.join(home, 'polycontext'), sync: { watch: false, autoRealign: false, notify: false } }
  const paths: ResolvedPaths = {
    platform: process.platform, home, claude: { home: path.join(home, '.claude'), stateJson: path.join(home, '.claude.json'), desktopConfigs: [], desktopDataDirs: [] },
    codex: { home: path.join(home, '.codex'), agentsSkills: path.join(home, '.agents', 'skills') }, tools: { [app]: conf }, orca: { claudeHomes: [], codexHomes: [] }, machine: { claudeManaged: [], codex: [] }
  }
  const engine = new SyncEngine({ userData: path.join(home, 'userData'), getSettings: () => settings, getPaths: async () => paths })
  const apply = async (plan: { id: string; actions: { id: string }[] }) => expect((await engine.apply(plan.id, plan.actions.map((a) => a.id))).failed).toEqual([])
  await apply(await engine.planAdopt((await engine.candidates()).map((c) => ({ key: c.key, sourcePath: c.copies[0].realPath, targets: ['mcp-claude', `mcp-${app}`] }))))
  expect(await fs.readFile(path.join(conf, app === 'cursor' ? 'mcp.json' : 'mcp-config.json'), 'utf8')).not.toContain('valore-finto')
  return { home, work, engine, apply, seen: async () => JSON.parse(await fs.readFile(dump, 'utf8')) as Record<string, unknown>, forget: () => fs.rm(dump, { force: true }) }
}

describe('server MCP dell’archivio nei client veri', () => {
  it.skipIf(!cursor)('Cursor CLI', async () => {
    const s = await setup('cursor')
    try {
      const list = () => run(cursor!, ['mcp', 'list'], s.work, cleanEnv(s.home, {}))
      expect(await list()).toMatch(/^finto: ready/m)
      // Cursor passa solo le variabili elencate: per questo l'archivio le scrive tutte.
      expect(await s.seen()).toEqual({ args: ['--t=valore-finto', 'riserva'], MODE: 'ok', POLY_TOKEN: 'valore-finto' })
      expect(hits).toContain('/cursor Bearer valore-finto')
      await s.forget()
      await s.apply(await s.engine.planScope([{ key: 'mcp:finto', value: 'off' }]))
      expect(await list()).not.toMatch(/^finto:/m)
      await expect(s.seen()).rejects.toThrow()
    } finally {
      s.engine.dispose()
    }
  }, 180_000)

  it.skipIf(!copilot)('GitHub Copilot CLI', async () => {
    const s = await setup('copilot')
    try {
      const env = cleanEnv(s.home, { COPILOT_OFFLINE: 'true', COPILOT_PROVIDER_BASE_URL: `${base}/v1`, COPILOT_MODEL: 'finto', COPILOT_MCP_TOOL_CACHE: 'false' })
      const session = () => run(copilot!, ['-p', 'x', '--no-auto-update', '--output-format', 'json'], s.work, env)
      const out = await session()
      expect(out).toMatch(/"serverName":"finto"[^\n]*"status":"connected"|"status":"connected"[^\n]*"serverName":"finto"/)
      expect(await s.seen()).toMatchObject({ args: ['--t=valore-finto', 'riserva'], MODE: 'ok', POLY_TOKEN: 'valore-finto' })
      expect(hits).toContain('/copilot Bearer valore-finto')
      await s.forget()
      await s.apply(await s.engine.planScope([{ key: 'mcp:finto', value: 'off' }]))
      expect(await session()).not.toMatch(/"serverName":"finto"/)
      await expect(s.seen()).rejects.toThrow()
    } finally {
      s.engine.dispose()
    }
  }, 180_000)
})
