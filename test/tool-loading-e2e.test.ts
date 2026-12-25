// Cosa mettono Claude Code e Codex nella prima richiesta per un server MCP: il conto del contesto (mcpWeight) si basa su questo.
// Client veri, modello finto in locale, home temporanee: nessun account. Si avvia solo con POLYCONTEXT_E2E=1.
import { spawn, spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { CLAUDE_INSTRUCTIONS_MAX, CODEX_INSTRUCTIONS_MAX } from '../src/main/profiler/mcpProfiler'
// @ts-expect-error fixture JavaScript
import { mock } from './fixtures/mock-model.mjs'

const has = (cli: string) => !!process.env.POLYCONTEXT_E2E && spawnSync(cli, ['--version'], { shell: true, timeout: 20000 }).status === 0
const TOOLS = 60

/** La prima richiesta al modello, ridotta a ciò che conta. */
async function first(cli: 'claude' | 'codex', opts: { marked?: boolean; server?: object; env?: Record<string, string> } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-load-'))
  const home = path.join(dir, 'home')
  const repo = path.join(dir, 'repo')
  await fs.mkdir(home)
  await fs.mkdir(repo)
  const model = mock()
  const url = `http://127.0.0.1:${await model.listen()}`
  model.script([])
  const server = { command: process.execPath, args: [path.resolve('test/fixtures/mcp-many.mjs'), String(TOOLS), ...(opts.marked ? ['marked'] : [])], ...opts.server }
  const q = JSON.stringify
  let args: string[]
  let extra: Record<string, string>
  if (cli === 'claude') {
    await fs.writeFile(path.join(dir, 'mcp.json'), q({ mcpServers: { many: server } }))
    args = ['-p', 'hello', '--strict-mcp-config', '--mcp-config', path.join(dir, 'mcp.json')]
    extra = { CLAUDE_CONFIG_DIR: home, ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'test', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ...opts.env }
  } else {
    await fs.writeFile(path.join(home, 'config.toml'), ['model = "gpt-6.2-sol"', 'model_provider = "mock"', 'approval_policy = "never"',
      '[model_providers.mock]', 'name = "mock"', `base_url = "${url}/v1"`, 'wire_api = "responses"',
      '[mcp_servers.many]', `command = ${q(server.command)}`, `args = ${q(server.args)}`].join('\n'))
    args = ['exec', '--skip-git-repo-check', '-C', repo, 'hello']
    extra = { CODEX_HOME: home }
  }
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra }
  for (const k of Object.keys(env)) if (/^(OPENAI|ORCA|CLAUDE|ANTHROPIC|CODEX|VITEST|NODE_ENV|ENABLE_TOOL|MCP_)/.test(k) && !(k in extra)) delete env[k]
  const out = await new Promise<string>((resolve) => {
    const child = spawn([cli, ...args.map((a) => (/\s/.test(a) ? `"${a}"` : a))].join(' '), { cwd: repo, env, shell: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let text = ''
    child.stdout.on('data', (d) => { text += d })
    child.stderr.on('data', (d) => { text += d })
    const timer = setTimeout(() => { spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)]); child.kill() }, 60000)
    child.on('close', () => { clearTimeout(timer); resolve(text) })
  })
  model.close()
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
  const body = q(model.seen.map((r: { body: unknown }) => r.body))
  expect(body, out).toContain('hello')
  // Istruzioni del server: parole numerate, si vede dove si fermano.
  const last = Math.max(-1, ...[...body.matchAll(/\bw(\d+)\b/g)].map((m) => Number(m[1])))
  return {
    names: new Set(body.match(/mcp__many__tool\d+/g) ?? []).size,
    schemas: (body.match(/POLYSCHEMA/g) ?? []).length,
    server: body.includes('mcp__many'),
    instructions: Array.from({ length: last + 1 }, (_, i) => 'w' + i).join(' ').length
  }
}

describe.concurrent('caricamento degli strumenti MCP con i client veri', () => {
  it.skipIf(!has('claude'))('Claude: nomi e istruzioni, schemi solo dove richiesto', async () => {
    const [plain, always, marked, off] = await Promise.all([
      first('claude'), first('claude', { server: { alwaysLoad: true } }), first('claude', { marked: true }), first('claude', { env: { ENABLE_TOOL_SEARCH: 'false' } })
    ])
    expect(plain).toMatchObject({ names: TOOLS, schemas: 0 })
    expect(plain.instructions).toBeGreaterThan(CLAUDE_INSTRUCTIONS_MAX - 20)
    expect(plain.instructions).toBeLessThanOrEqual(CLAUDE_INSTRUCTIONS_MAX)
    expect(always.schemas).toBe(TOOLS)
    expect(marked.schemas).toBe(1)
    expect(off.schemas).toBe(TOOLS)
  }, 90000)

  it.skipIf(!has('codex'))('Codex: una riga per server con le istruzioni tagliate', async () => {
    const plain = await first('codex')
    expect(plain).toMatchObject({ server: true, names: 0, schemas: 0 })
    expect(plain.instructions).toBeGreaterThan(CODEX_INSTRUCTIONS_MAX - 20)
    expect(plain.instructions).toBeLessThanOrEqual(CODEX_INSTRUCTIONS_MAX)
  }, 90000)
})
