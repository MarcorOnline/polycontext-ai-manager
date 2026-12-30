// Il file scritto dall'archivio letto da un OpenCode vero: home temporanea, server MCP finti, nessun account.
// Si avvia solo con POLYCONTEXT_E2E=1. Verificato con OpenCode 2.5.1 il 30/12/2026.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { promises as fs } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS } from '../src/main/core/settings'
import { findOpenCode, type ResolvedPaths } from '../src/main/paths/resolver'
import { SyncEngine } from '../src/main/sync/engine'

const bin = process.env.POLYCONTEXT_E2E ? findOpenCode(process.env) : undefined
const FIXTURE = path.resolve('test/fixtures/mcp-server.mjs')
const PASSWORD = 'prova'
let dir: string
let web: http.Server
/** Le richieste arrivate al server remoto finto: percorso, Authorization. */
const hits: string[] = []

beforeAll(async () => {
  if (!bin) return
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-ocmcp-')))
  web = http.createServer((q, r) => {
    hits.push(`${q.url} ${q.headers.authorization ?? '-'}`)
    r.writeHead(500).end()
  })
  await new Promise<void>((r) => web.listen(0, '127.0.0.1', r))
})
afterAll(async () => {
  web?.close()
  if (dir) await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
})

const killTree = async (child: ChildProcess) => {
  if (child.exitCode !== null || child.signalCode) return
  const closed = new Promise((r) => child.once('close', r))
  if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)])
  else process.kill(-child.pid!, 'SIGKILL')
  await closed
}

/** Avvia OpenCode sulla home finta e restituisce lo stato dei server, quando nessuno è più in avvio. */
async function mcpStatus(home: string, names: string[]): Promise<Record<string, string>> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(OPENAI|ORCA|CLAUDE|ANTHROPIC|CODEX|OPENCODE)/.test(k)))
  Object.assign(env, {
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, 'data'), XDG_STATE_HOME: path.join(home, 'state'), XDG_CACHE_HOME: path.join(home, 'cache'),
    OPENCODE_PASSWORD: PASSWORD, OPENCODE_SERVER_PASSWORD: PASSWORD, OPENCODE_SERVER_USERNAME: 'opencode', POLY_NODE: process.execPath, POLY_TOKEN: 'valore-finto'
  })
  const cwd = path.join(home, 'lavoro')
  await fs.mkdir(cwd, { recursive: true })
  const child = spawn(bin!, ['serve', '--port', '0', '--hostname', '127.0.0.1'], { cwd, env, windowsHide: true, detached: process.platform !== 'win32' })
  let out = ''
  child.stdout.on('data', (d) => (out += d))
  child.stderr.on('data', (d) => (out += d))
  try {
    const until = Date.now() + 40_000
    const wait = () => new Promise((r) => setTimeout(r, 200))
    let url: string | undefined
    while (!(url = /listening on (http:\S+)/.exec(out)?.[1])) {
      if (Date.now() > until || child.exitCode !== null) throw new Error(`OpenCode non parte: ${out.slice(-600)}`)
      await wait()
    }
    let got: Record<string, string> = {}
    while (Date.now() < until) {
      const r = await fetch(`${url}/api/mcp`, { headers: { Authorization: `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString('base64')}` } })
      const { data } = (await r.json()) as { data: { name: string; status: { status: string } }[] }
      got = Object.fromEntries(data.map((s) => [s.name, s.status.status]))
      if (names.every((n) => ['connected', 'disabled', 'failed'].includes(got[n]))) return got
      await wait()
    }
    throw new Error(`stato non definitivo: ${JSON.stringify(got)}`)
  } finally {
    await killTree(child)
  }
}

describe.skipIf(!bin)('server MCP dell’archivio in un OpenCode vero', () => {
  // Il file di partenza e la forma in cui PolyContext scrive.
  it.each([
    ['file nuovo', undefined, undefined],
    ['forma 1 con commenti', 'opencode.jsonc', '{\n  // mio\n  "mcp": {\n    "vecchio": { "type": "local", "command": ["{env:POLY_NODE}", "FIXTURE"], "enabled": false }, // spento\n  },\n}\n']
  ])('%s', async (label, file, raw) => {
    const home = path.join(dir, label)
    const oc = path.join(home, '.config', 'opencode')
    await fs.mkdir(oc, { recursive: true })
    if (file) await fs.writeFile(path.join(oc, file), raw!.replace('"FIXTURE"', JSON.stringify(FIXTURE)))
    const url = `http://127.0.0.1:${(web.address() as { port: number }).port}/${encodeURIComponent(label)}`
    await fs.writeFile(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: {
      finto: { type: 'stdio', command: '${POLY_NODE}', args: [FIXTURE], env: { MODE: 'ok', POLY_TOKEN: '${POLY_TOKEN}' } },
      remoto: { type: 'http', url, headers: { Authorization: 'Bearer ${POLY_TOKEN}' } }
    } }))
    const settings = { ...DEFAULT_SETTINGS, ssotPath: path.join(home, 'polycontext'), sync: { watch: false, autoRealign: false, notify: false } }
    const paths: ResolvedPaths = {
      platform: process.platform, home, claude: { home: path.join(home, '.claude'), stateJson: path.join(home, '.claude.json'), desktopConfigs: [], desktopDataDirs: [] },
      codex: { home: path.join(home, '.codex'), agentsSkills: path.join(home, '.agents', 'skills') }, tools: { opencode: oc }, orca: { claudeHomes: [], codexHomes: [] }, machine: { claudeManaged: [], codex: [] }
    }
    const engine = new SyncEngine({ userData: path.join(home, 'userData'), getSettings: () => settings, getPaths: async () => paths })
    try {
      const cands = (await engine.candidates()).filter((c) => c.name !== 'vecchio')
      const plan = await engine.planAdopt(cands.map((c) => ({ key: c.key, sourcePath: c.copies[0].realPath, targets: ['mcp-claude', 'mcp-opencode'] })))
      expect((await engine.apply(plan.id, plan.actions.map((a) => a.id))).failed).toEqual([])
      const written = await fs.readFile(path.join(oc, file ?? 'opencode.json'), 'utf8')
      expect(written).toContain('{env:POLY_TOKEN}')
      expect(written).not.toContain('valore-finto')
      if (raw) expect(written).toMatch(/\/\/ mio[\s\S]*\/\/ spento/)

      const names = ['finto', 'remoto', ...(raw ? ['vecchio'] : [])]
      const on = await mcpStatus(home, names)
      expect(on.finto).toBe('connected')
      if (raw) expect(on.vecchio).toBe('disabled')
      // Il server remoto è finto e risponde 500: conta che OpenCode gli mandi l'header con la variabile espansa.
      expect(hits).toContain(`/${encodeURIComponent(label)} Bearer valore-finto`)

      const off = await engine.planScope([{ key: 'mcp:finto', value: 'off' }])
      expect((await engine.apply(off.id, off.actions.map((a) => a.id))).failed).toEqual([])
      expect((await mcpStatus(home, names)).finto).toBe('disabled')
    } finally {
      engine.dispose()
    }
  }, 120_000)
})
