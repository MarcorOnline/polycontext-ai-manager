// Plugin nell'altro agente con Codex e Claude Code veri: home temporanee, marketplace in una cartella locale, nessun account.
// Verifica che ciò che Poly legge dai file (pluginParts) sia ciò che i client caricano davvero. Si avvia solo con POLYCONTEXT_E2E=1.
import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { claudeEnv, command, findClaude, run, runClaudeCommand } from '../src/main/copilot/claudeCode'
import { findCodex, runCodexCommand } from '../src/main/copilot/codex'
import { DEFAULT_SETTINGS } from '../src/main/core/settings'
import type { ResolvedPaths } from '../src/main/paths/resolver'
import { scan } from '../src/main/scanner'
import { marketEntry, pluginContents, pluginParts } from '../src/main/scanner/pluginParts'
import { SyncEngine } from '../src/main/sync/engine'

const claude = process.env.POLYCONTEXT_E2E ? findClaude() : null
const codex = process.env.POLYCONTEXT_E2E ? findCodex() : null
let dir: string
let market: string
let env: Record<string, string>

const json = async (file: string, value: unknown) => {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, JSON.stringify(value, null, 2))
}
const text = async (file: string, value: string) => {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, value)
}
const skill = (d: string, name: string, extra = '') => text(path.join(d, 'SKILL.md'), `---\nname: ${name}\ndescription: Prova ${name}\n${extra}---\ntesto`)
const hooks = { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/a.js"' }] }], Notification: [{ hooks: [{ type: 'command', command: 'node b.js' }] }] } }
const server = { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/server.js'] }

async function fixtures() {
  const p = (...s: string[]) => path.join(market, 'plugins', ...s)
  for (const name of ['own', 'compat', 'nested', 'standard']) await json(p(name, '.claude-plugin', 'plugin.json'), { name, version: '1.0.0' })
  // own: un manifest per ciascuno.
  await json(p('own', '.codex-plugin', 'plugin.json'), { name: 'own', version: '1.0.0', skills: './team' })
  await skill(p('own', 'skills', 'solo-claude'), 'solo-claude')
  await skill(p('own', 'team', 'solo-codex'), 'solo-codex')
  await json(p('own', 'hooks', 'hooks.json'), hooks)
  await text(p('own', 'commands', 'fai.md'), '---\ndescription: fa\n---\nfai')
  // compat: solo il formato di Claude, con tutto.
  await json(p('compat', '.claude-plugin', 'plugin.json'), { name: 'compat', version: '1.0.0', skills: ['./skills/area/profonda'], mcpServers: { dati: server } })
  await skill(p('compat', 'skills', 'area', 'profonda'), 'profonda')
  await skill(p('compat', 'skills', 'piana'), 'piana')
  await json(p('compat', 'hooks', 'hooks.json'), hooks)
  await text(p('compat', 'commands', 'fai.md'), '---\ndescription: fa\n---\nfai')
  await text(p('compat', 'agents', 'revisore.md'), '---\nname: revisore\ndescription: rivede\n---\nrivedi')
  // nested: skill in sottocartelle senza elencarle.
  await skill(p('nested', 'skills', 'area', 'annidata'), 'annidata')
  await skill(p('nested', 'skills', 'manuale'), 'manuale', 'disable-model-invocation: true\n')
  // bare: nessun manifest, descritto solo dal marketplace.
  await skill(p('bare', 'extra', 'zeta'), 'zeta')
  await skill(p('bare', 'skills', 'alfa'), 'alfa')
  // standard: il formato comune in radice.
  await json(p('standard', 'plugin.json'), { $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'standard', version: '1.0.0' })
  await skill(p('standard', 'skills', 'comune'), 'comune')
  await skill(p('standard', 'skills', 'area', 'annidata'), 'annidata')
  await json(p('standard', 'hooks', 'hooks.json'), hooks)
  await json(p('standard', '.mcp.json'), { mcpServers: { dati: server } })
  await text(p('standard', 'commands', 'fai.md'), '---\ndescription: fa\n---\nfai')
  // Le forme insolite del manifest: i due client le leggono in modo diverso (vedi hookMaps in pluginParts.ts).
  const on = (event: string, command: string) => ({ [event]: [{ hooks: [{ type: 'command', command }] }] })
  const odd = async (name: string, more: object) => {
    ODD.push(name)
    await json(p(name, '.claude-plugin', 'plugin.json'), { name, version: '1.0.0', ...more })
  }
  await json(p('hfile', 'conf', 'h.json'), { hooks: on('Stop', 'node h.js') })
  await odd('hfile', { hooks: './conf/h.json' })
  await odd('hwrap', { hooks: { hooks: on('Stop', 'node w.js') } })
  await odd('hbare', { hooks: on('Stop', 'node b.js') })
  await odd('hlist', { hooks: [on('Stop', 'node l.js')] })
  await odd('hlistw', { hooks: [{ hooks: on('Stop', 'node lw.js') }] })
  for (const n of ['hfile', 'hwrap', 'hbare', 'hlist', 'hlistw']) await json(p(n, 'hooks', 'hooks.json'), { hooks: on('SessionStart', 'node s.js') })
  await odd('cartelle', { commands: ['./altri'], agents: ['./miei/uno.md'] })
  for (const [d, f] of [['commands', 'base'], ['altri', 'fuori'], ['agents', 'std'], ['miei', 'uno']]) await text(p('cartelle', d, `${f}.md`), `---\nname: ${f}\ndescription: x\n---\nx`)
  await odd('radice', { skills: ['.'] })
  await odd('nuda', {})
  for (const n of ['radice', 'nuda']) await skill(p(n), `${n}-skill`)
  await skill(p('radice', 'skills', 'interna'), 'interna')
  await odd('serverobj', { mcpServers: { dentro: server } })
  await odd('serverlist', { mcpServers: [{ dentro2: server }] })
  await json(p('serverobj', '.mcp.json'), { mcpServers: { fuori: server } })
  await json(p('serverlist', '.mcp.json'), { mcpServers: { fuori2: server } })
  // pezzi: la sorgente è la radice del marketplace, che sceglie le skill.
  for (const n of ['scelta', 'esclusa']) await skill(path.join(market, 'skills', n), n)
  ODD.push('pezzi')
  const entry = (name: string) => ({ name, source: `./plugins/${name}`, description: name })
  await json(path.join(market, '.claude-plugin', 'marketplace.json'), {
    name: 'acme', owner: { name: 'Acme' },
    plugins: [...['own', 'compat', 'nested', 'standard'].map(entry), { ...entry('bare'), strict: false, skills: ['./extra/zeta'] },
      ...ODD.filter((n) => n !== 'pezzi').map(entry), { name: 'pezzi', source: './', strict: false, skills: ['./skills/scelta'], description: 'x' }]
  })
}
const NAMES = ['own', 'compat', 'nested', 'standard', 'bare']
const ODD: string[] = []

const cli = async (bin: string, args: string[], extra: Record<string, string> = {}) => {
  const [cmd, a] = command(bin, args)
  const r = await run(cmd, a, { ...env, ...extra }, 90_000, undefined, dir).done
  expect(r.ok, `${args.join(' ')}\n${r.out}`).toBe(true)
  return r.out
}

/** Cosa ha caricato Codex, chiesto al suo app-server. */
async function codexLoads(cwd: string) {
  const [cmd, args] = command(codex!, ['app-server'])
  const child = spawn(cmd, args, { env, cwd, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
  const wait = new Map<number, (v: any) => void>()
  let buf = ''
  child.stdout.on('data', (d) => {
    buf += d
    for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
      const m = JSON.parse(buf.slice(0, i))
      if (m.id !== undefined && !m.method) wait.get(m.id)?.(m.result ?? m.error)
    }
  })
  let n = 0
  const call = (method: string, params: unknown) => new Promise<any>((ok) => {
    wait.set(++n, ok)
    child.stdin.write(JSON.stringify({ id: n, method, params }) + '\n')
  })
  try {
    await call('initialize', { clientInfo: { name: 'test', version: '1' }, capabilities: { experimentalApi: true } })
    child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n')
    const skills = (await call('skills/list', { cwds: [cwd], forceReload: true })).data.flatMap((d: any) => d.skills) as { name: string }[]
    const hook = (await call('hooks/list', { cwds: [cwd] })).data.flatMap((d: any) => d.hooks) as { pluginId?: string; eventName: string; trustStatus?: string }[]
    const mcp = (await call('mcpServerStatus/list', {})).data as { name: string }[]
    return { skills: skills.map((s) => s.name), hooks: hook, servers: mcp.map((s) => s.name) }
  } finally {
    child.kill()
  }
}

beforeAll(async () => {
  if (!claude && !codex) return
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-plugins-')))
  market = path.join(dir, 'market')
  env = Object.fromEntries(Object.entries(claudeEnv()).filter(([k]) => !/^(ORCA|CLAUDE|ANTHROPIC|MCP_|OPENAI|CODEX)/.test(k)))
  Object.assign(env, { CODEX_HOME: path.join(dir, '.codex'), CLAUDE_CONFIG_DIR: path.join(dir, '.claude'), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' })
  for (const d of ['.codex', '.claude', 'vuota']) await fs.mkdir(path.join(dir, d), { recursive: true })
  await fixtures()
})
afterAll(async () => {
  if (dir) await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => undefined)
})

const expected = async (name: string, app: 'claude' | 'codex') => {
  const e = await marketEntry(market, app, `${name}@acme`)
  if (typeof e === 'string') throw new Error(e)
  return pluginContents((await pluginParts(e.dir!, app, e.entry))!, app)
}

describe.skipIf(!codex)('Codex vero', () => {
  it('carica dai plugin quello che Poly legge dai file', async () => {
    await cli(codex!, ['plugin', 'marketplace', 'add', market, '--json'])
    for (const name of [...NAMES, ...ODD]) await cli(codex!, ['plugin', 'add', `${name}@acme`, '--json'])
    const real = await codexLoads(path.join(dir, 'vuota'))
    const snake = (s: string) => s[0].toLowerCase() + s.slice(1)
    for (const name of [...NAMES, ...ODD]) {
      const e = await expected(name, 'codex')
      expect({ name, skills: real.skills.filter((s) => s.startsWith(`${name}:`)).map((s) => s.slice(name.length + 1)).sort(), hooks: real.hooks.filter((h) => h.pluginId === `${name}@acme`).map((h) => h.eventName) })
        .toEqual({ name, skills: [...e.skills, ...e.commands.map((c) => `source-command-${c}`)].sort(), hooks: e.hooks.map(snake) })
    }
    expect(real.servers.filter((s) => s.includes('dati'))).toHaveLength(1)
    expect((await expected('serverobj', 'codex')).servers).toEqual(['dentro'])
    expect(real.servers.filter((s) => /dentro|fuori/.test(s)).sort()).toEqual(['dentro', 'fuori2'])
  }, 180_000)
})

describe.skipIf(!claude)('Claude Code vero', () => {
  it('carica dai plugin quello che Poly legge dai file', async () => {
    await cli(claude!, ['plugin', 'marketplace', 'add', market, '--json'])
    for (const name of [...NAMES, ...ODD]) await cli(claude!, ['plugin', 'install', `${name}@acme`, '--scope', 'user', '--json'])
    for (const name of [...NAMES, ...ODD]) {
      const e = await expected(name, 'claude')
      const out = await cli(claude!, ['plugin', 'details', `${name}@acme`])
      // «Skills (2)  a, b»: skill e comandi stanno nella stessa riga.
      const row = (label: string) => (new RegExp(`^\\s*${label} \\((\\d+)\\)[ \\t]*(.*)$`, 'm').exec(out)?.[2] ?? '').replace(/\(.*\)/, '').split(',').map((x) => x.trim()).filter(Boolean).sort()
      expect({ name, skills: row('Skills'), agents: row('Agents'), hooks: row('Hooks'), servers: row('MCP servers') }, out)
        .toEqual({ name, skills: [...e.skills, ...e.commands].sort(), agents: e.agents, hooks: [...e.hooks].sort(), servers: [...e.servers].sort() })
    }
  }, 180_000)
})

describe.skipIf(!codex || !claude)('Installazione con i client veri', () => {
  it.each([['claude', 'codex'], ['codex', 'claude']] as const)('da %s a %s, con il piano di Poly', async (from, to) => {
    const home = path.join(dir, `da-${from}`)
    const own = { ...env, CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude') }
    for (const d of ['.codex', '.claude']) await fs.mkdir(path.join(home, d), { recursive: true })
    await fs.writeFile(path.join(home, '.codex', 'config.toml'), 'model_reasoning_effort = "low"\n')
    const paths: ResolvedPaths = {
      platform: process.platform, home,
      claude: { home: own.CLAUDE_CONFIG_DIR, stateJson: path.join(own.CLAUDE_CONFIG_DIR, '.claude.json'), desktopConfigs: [], desktopDataDirs: [] },
      codex: { home: own.CODEX_HOME, agentsSkills: path.join(home, '.agents', 'skills') },
      orca: { claudeHomes: [], codexHomes: [] }, machine: { claudeManaged: [], codex: [] }
    }
    const settings = { ...DEFAULT_SETTINGS, ssotPath: path.join(home, 'polycontext'), sync: { watch: false, autoRealign: false, notify: false } }
    const engine = new SyncEngine({ userData: path.join(home, 'userData'), getSettings: () => settings, getProjects: () => [], getPaths: async () => paths,
      runClaude: (a, cwd, o) => runClaudeCommand(a, cwd, o, own), runCodex: (a, cwd, o) => runCodexCommand(a, cwd, o, own) })
    await engine.init()
    const inventory = async () => (await scan({ native: settings.native, roots: [], excludeDirs: [], maxDepth: 1 }, paths)).inventory
    try {
      const names = from === 'claude' ? NAMES : ['own', 'compat', 'nested']
      if (from === 'claude') {
        await cli(claude!, ['plugin', 'marketplace', 'add', market], own)
        for (const n of names) await cli(claude!, ['plugin', 'install', `${n}@acme`, '--scope', 'user'], own)
      } else {
        await cli(codex!, ['plugin', 'marketplace', 'add', market, '--json'], own)
        for (const n of names) await cli(codex!, ['plugin', 'add', `${n}@acme`, '--json'], own)
      }
      let backup: string | undefined
      for (const n of names) {
        const plan = await engine.planPlugin(await inventory(), `${n}@acme`)
        expect(plan.actions.map((a) => a.op), n).toEqual(['install', 'adopt'])
        const r = await engine.apply(plan.id, plan.actions.map((a) => a.id))
        expect({ n, failed: r.failed, skipped: r.skipped }).toEqual({ n, failed: [], skipped: [] })
        backup = r.backupId
      }
      const plugins = (await engine.refresh()).plugins!
      expect(plugins.map((p) => p.id).sort()).toEqual(names.map((n) => `${n}@acme`).sort())
      expect(plugins.map((p) => p.state)).toEqual(names.map(() => 'ok'))
      expect((await inventory()).instances.filter((i) => i.kind === 'plugin' && i.support?.status === 'installed')).toHaveLength(names.length * 2)
      // Il ripristino dell'ultima installazione toglie solo quella.
      const undo = await engine.planRestore(backup!)
      await engine.apply(undo.id, undo.actions.map((a) => a.id))
      const last = `${names.at(-1)}@acme`
      const active = async (app: 'claude' | 'codex') => {
        const list = await cli(app === 'codex' ? codex! : claude!, ['plugin', 'list', '--json'], own)
        const data = JSON.parse(list.slice(list.search(/^[[{]/m)))
        return ((data.installed ?? data) as { id?: string; pluginId?: string; enabled?: boolean }[]).filter((p) => p.enabled !== false).map((p) => p.id ?? p.pluginId)
      }
      expect(await active(to)).not.toContain(last)
      // Il cestino lo disinstalla da tutti e due con i loro comandi, e il ripristino lo rimette.
      const first = `${names[0]}@acme`
      const del = await engine.planDelete(await inventory(), { key: `plugin:${first}` })
      expect(del.actions.filter((a) => a.op === 'uninstall')).toHaveLength(2)
      const gone = await engine.apply(del.id, del.actions.map((a) => a.id))
      expect({ failed: gone.failed, skipped: gone.skipped }).toEqual({ failed: [], skipped: [] })
      for (const app of ['claude', 'codex'] as const) expect(await active(app), app).not.toContain(first)
      expect((await inventory()).instances.filter((i) => i.kind === 'plugin' && i.name === first && i.support?.status === 'installed')).toEqual([])
      const back = await engine.planRestore(gone.backupId!)
      expect((await engine.apply(back.id, back.actions.map((a) => a.id))).failed).toEqual([])
      for (const app of ['claude', 'codex'] as const) expect(await active(app), app).toContain(first)
      expect(await fs.readFile(path.join(home, '.codex', 'config.toml'), 'utf8')).toContain('model_reasoning_effort = "low"')
    } finally {
      engine.dispose()
    }
  }, 400_000)
})
