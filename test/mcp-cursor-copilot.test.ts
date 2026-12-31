import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import YAML from 'yaml'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { McpTargetId, Settings, SyncPlan } from '../src/shared/types'
import { DEFAULT_SETTINGS } from '../src/main/core/settings'
import type { ResolvedPaths } from '../src/main/paths/resolver'
import { MCP_TARGETS } from '../src/main/sync/context'
import { SyncEngine } from '../src/main/sync/engine'
import { fromClaude, fromCopilot, fromCursor, literalSecrets, onlyThere, toClaude, toCopilot, toCursor, unsupported, viewHash, type McpDef } from '../src/main/sync/mcp'
import { editMcpServer, readMcpServers } from '../src/main/sync/serversFile'
import { loadManifest } from '../src/main/sync/store'
import { scan } from '../src/main/scanner'

// Home finta: nessun file reale viene letto o scritto.
let home: string
let settings: Settings
let engine: SyncEngine
let paths: ResolvedPaths

const OMS = { type: 'http', url: 'https://oms.example/mcp', headers: { Authorization: 'Bearer ${OMS_TOKEN}' } }
const APPS = [
  { app: 'cursor', t: 'mcp-cursor', file: ['.cursor', 'mcp.json'], name: 'Cursor', entry: { url: OMS.url, headers: { Authorization: 'Bearer ${env:OMS_TOKEN}' } } },
  { app: 'copilot', t: 'mcp-copilot', file: ['.copilot', 'mcp-config.json'], name: 'GitHub Copilot', entry: { ...OMS, tools: ['*'] } }
] as const

const claudeJson = () => path.join(home, '.claude.json')
const archived = (n: string) => path.join(home, 'polycontext', 'mcp', `${n}.yaml`)
const text = (f: string) => fs.readFile(f, 'utf8')
const apply = async (plan: SyncPlan, pick = plan.actions.map((a) => a.id)) => {
  const r = await engine.apply(plan.id, pick)
  expect(r.failed).toEqual([])
  expect(r.skipped).toEqual([])
  return r
}
const adopt = async (targets: McpTargetId[], name = 'oms', from: McpTargetId = 'mcp-claude') => {
  const c = (await engine.candidates()).find((x) => x.key === `mcp:${name}`)!
  return engine.planAdopt([{ key: c.key, sourcePath: c.copies.find((x) => x.target === from)!.realPath, targets }])
}

beforeEach(async () => {
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-mcptools-')))
  settings = { ...DEFAULT_SETTINGS, ssotPath: path.join(home, 'polycontext'), sync: { watch: false, autoRealign: true, notify: false } }
  paths = {
    platform: process.platform,
    home,
    claude: { home: path.join(home, '.claude'), stateJson: claudeJson(), desktopConfigs: [], desktopDataDirs: [] },
    codex: { home: path.join(home, '.codex'), agentsSkills: path.join(home, '.agents', 'skills') },
    tools: { cursor: path.join(home, '.cursor'), copilot: path.join(home, '.copilot') },
    orca: { claudeHomes: [], codexHomes: [] },
    machine: { claudeManaged: [], codex: [] }
  }
  for (const d of ['.codex', '.cursor', '.copilot']) await fs.mkdir(path.join(home, d))
  await fs.writeFile(claudeJson(), JSON.stringify({ mcpServers: { oms: OMS } }, null, 2))
  engine = new SyncEngine({ userData: path.join(home, 'userData'), getSettings: () => settings, getPaths: async () => paths })
})
afterEach(async () => {
  engine.dispose()
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

describe('Cursor e Copilot: traduzione di un server', () => {
  const LOCAL: McpDef = {
    transport: 'stdio', command: 'npx', args: ['-y', 'srv', '--root=${ROOT}', '--port=${PORT:-80}'], cwd: 'C:/lavoro', env: { MODE: 'ok', OTHER: '${RENAMED}' }, envVars: ['API_KEY']
  }

  it('andata e ritorno: variabili, cartella, SSE e campi di una sola app', () => {
    const cursor = {
      command: 'npx', args: ['-y', 'srv', '--root=${env:ROOT}', '--port=${PORT:-80}'], env: { MODE: 'ok', OTHER: '${env:RENAMED}', API_KEY: '${env:API_KEY}' }, cwd: 'C:/lavoro'
    }
    const copilot = {
      type: 'stdio', command: 'npx', args: LOCAL.args, env: { MODE: 'ok', OTHER: '${RENAMED}', API_KEY: '${API_KEY}' }, cwd: 'C:/lavoro', tools: ['*']
    }
    expect(toCursor(LOCAL)).toEqual(cursor)
    expect(toCopilot(LOCAL)).toEqual(copilot)
    expect(fromCursor(cursor)).toEqual(LOCAL)
    expect(fromCopilot(copilot)).toEqual(LOCAL)
    for (const { entry, app } of APPS) {
      const [from, to] = app === 'cursor' ? [fromCursor, toCursor] : [fromCopilot, toCopilot]
      expect(to(fromClaude(OMS))).toEqual(entry)
      expect(toClaude(from(entry))).toEqual(OMS)
      const sse = { type: 'sse', url: 'https://x.example/sse' }
      expect(to(fromClaude(sse))).toEqual(app === 'cursor' ? sse : { ...sse, tools: ['*'] })
      expect(from(sse).transport).toBe('sse')
    }
    expect(fromCursor({ ...cursor, startupTimeoutSec: 9 }).cursor).toEqual({ startupTimeoutSec: 9 })
    expect(toCopilot(fromCopilot({ ...copilot, tools: ['small'], timeout: 5000 }))).toEqual({ ...copilot, tools: ['small'], timeout: 5000 })
    expect(fromCopilot({ type: 'local', command: 'x' })).toEqual({ transport: 'stdio', command: 'x' })
  })

  it('i campi di un’app non cambiano le altre, né le impronte già salvate', () => {
    const d = fromClaude(OMS)
    const more: McpDef = { ...d, cursor: { startupTimeoutSec: 9 }, copilot: { timeout: 1 } }
    for (const t of ['core', 'mcp-claude', 'mcp-codex', 'mcp-opencode'] as const) expect(viewHash(more, t)).toBe(viewHash(d, t))
    for (const { t } of APPS) expect(viewHash(more, t)).not.toBe(viewHash(d, t))
  })

  it('dice cosa non si rappresenta fedelmente', () => {
    const why = (d: McpDef, t: McpTargetId) => unsupported(d, t).join(' ')
    for (const { t } of APPS) {
      expect(why(fromClaude(OMS), t)).toBe('')
      expect(why({ transport: 'sse', url: 'https://x/sse' }, t)).toBe('')
      expect(why({ transport: 'http', url: 'https://x', claude: { oauth: {} } }, t)).toMatch(/oauth/)
    }
    // Copilot salta il server se host o porta vengono da una variabile, Cursor no.
    for (const url of ['${URL}', 'http://127.0.0.1:${PORT}/mcp', 'https://${HOST}/mcp']) {
      expect(why({ transport: 'http', url }, 'mcp-copilot'), url).toMatch(/host o nella porta/)
      expect(why({ transport: 'http', url }, 'mcp-cursor'), url).toBe('')
    }
    expect(why({ transport: 'http', url: 'https://x.example:8443/${TENANT}?a=1' }, 'mcp-copilot')).toBe('')
    expect(why({ transport: 'stdio', command: 'x', args: ['$HOME/a'] }, 'mcp-copilot')).toMatch(/\$NOME/)
    expect(why({ transport: 'stdio', command: 'x', args: ['$HOME/a'] }, 'mcp-cursor')).toBe('')
    expect(why({ transport: 'stdio', command: 'x', args: ['${userHome}/a'] }, 'mcp-cursor')).toMatch(/userHome/)
    expect(why({ transport: 'stdio', command: 'x', cwd: 'C:/a' }, 'mcp-cursor')).toMatch(/cwd/)
  })

  it('riconosce le voci che le altre app capirebbero in un altro modo', () => {
    const cur = (e: Record<string, unknown>) => onlyThere('mcp-cursor', e)
    const cop = (e: Record<string, unknown>) => onlyThere('mcp-copilot', e)
    for (const e of [{ command: 'x' }, { type: 'stdio', command: 'x', args: [], env: {} }, { url: 'https://x', type: 'http' }, { url: 'https://x' }, { type: 'sse', url: 'https://x' }]) {
      expect(cur(e), JSON.stringify(e)).toBe(false)
      expect(cop(e), JSON.stringify(e)).toBe(false)
    }
    expect(cur({ command: 'x', args: ['${A}', '${env:B}', '${C:-d}'] })).toBe(false)
    expect(cop({ type: 'local', command: 'x', args: ['${A}'], tools: [] })).toBe(false)
    for (const e of [{ command: 'x', args: ['${userHome}/a'] }, { command: 'x', args: ['${env:A:-b}'] }, { command: 'x', url: 'https://x' }, { command: ['x'] }, { type: 'local', command: 'x' }, { command: 'x', env: { A: 1 } }]) expect(cur(e), JSON.stringify(e)).toBe(true)
    for (const e of [{ command: 'x', args: ['$A'] }, { command: 'x', url: 'https://x' }, { command: 'x', env: { A: 1 } }, { type: 'ws', url: 'https://x' }]) expect(cop(e), JSON.stringify(e)).toBe(true)
  })

  it('riconosce i segreti in chiaro, anche nei campi di una sola app', () => {
    expect(literalSecrets(fromCursor({ url: 'https://x', auth: { CLIENT_SECRET: 'abcdefgh1234' } }))).toEqual(['cursor.auth.CLIENT_SECRET'])
    expect(literalSecrets(fromCursor({ command: 'x', env: { API_KEY: '${env:API_KEY}' } }))).toEqual([])
    expect(literalSecrets(fromCopilot({ command: 'x', env: { API_KEY: 'sk-live-123456' } }))).toHaveLength(1)
  })
})

describe('Cursor e Copilot: modifica del file', () => {
  it('cambia solo la voce, con commenti, virgole finali, BOM e a capo di Windows', () => {
    const raw = '\uFEFF{\r\n  // miei\r\n  "mcpServers": {\r\n    "a": { "command": "x", /* qui */ "args": ["1"] },\r\n    "b": { "url": "https://b" }, // resta\r\n  },\r\n  "altro": 1\r\n}\r\n'
    const out = editMcpServer(raw, 'a', { command: 'x', args: ['2'] })
    expect(out).toBe(raw.replace('["1"]', out.match(/"args": (\[[^\]]*\])/)![1]))
    expect(readMcpServers(out)).toEqual({ a: { command: 'x', args: ['2'] }, b: { url: 'https://b' } })
    const gone = editMcpServer(raw, 'b', undefined)
    expect(gone).toMatch(/\/\/ miei[\s\S]*\/\* qui \*\//)
    expect(Object.keys(readMcpServers(gone))).toEqual(['a'])
    expect(editMcpServer(raw, 'b', { url: 'https://b' })).toBe(raw)
  })

  it('file nuovo, ultima voce tolta e file rotto', () => {
    const one = editMcpServer('', 'a', { command: 'x' })
    expect(JSON.parse(one)).toEqual({ mcpServers: { a: { command: 'x' } } })
    // Copilot rifiuta un file senza mcpServers: la mappa vuota resta.
    expect(JSON.parse(editMcpServer(one, 'a', undefined))).toEqual({ mcpServers: {} })
    expect(() => editMcpServer('{ "mcpServers": { ', 'a', { command: 'x' })).toThrow(/JSON valido/)
    expect(() => editMcpServer('{ "mcpServers": [] }', 'a', { command: 'x' })).toThrow(/a mano/)
  })
})

describe.each(APPS)('$name: destinazione dell’archivio', ({ app, t, file, name, entry }) => {
  const f = () => path.join(home, ...file)
  const servers = async () => readMcpServers(await text(f()))
  const state = async () => (await engine.refresh()).items.find((i) => i.key === 'mcp:oms')!.targets.find((x) => x.target === t)?.state

  it('adozione: già spuntata, crea il file e resta allineata', async () => {
    const c = (await engine.candidates()).find((x) => x.key === 'mcp:oms')!
    expect(c.defaultTargets).toEqual(['mcp-claude', 'mcp-codex', 'mcp-cursor', 'mcp-copilot'])
    await apply(await adopt(['mcp-claude', t]))
    expect(JSON.parse(await text(f()))).toEqual({ mcpServers: { oms: entry } })
    expect(await state()).toBe('ok')
    expect((await engine.planRealign()).actions).toEqual([])
  })

  it('un server che c’è solo lì fa da sorgente, con i suoi campi', async () => {
    const extra = app === 'cursor' ? { startupTimeoutSec: 9 } : { timeout: 7000 }
    const raw = `{\n  "mcpServers": {\n    "gest": ${JSON.stringify({ ...entry, ...extra })} // mio\n  }\n}\n`
    await fs.writeFile(f(), raw)
    await apply(await adopt(['mcp-claude', t], 'gest', t))
    expect(await text(f())).toBe(raw)
    expect(JSON.parse(await text(claudeJson())).mcpServers.gest).toEqual(OMS)
    expect(YAML.parse(await text(archived('gest')))).toMatchObject({ bearerTokenEnvVar: 'OMS_TOKEN', [app]: extra })
  })

  it('segreti in chiaro e forme solo sue non entrano nell’archivio', async () => {
    const solo = app === 'cursor' ? '${userHome}/a' : '$HOME/a'
    await fs.writeFile(f(), JSON.stringify({ mcpServers: { seg: { command: 'x', env: { API_KEY: 'sk-live-123456' } }, solo: { command: 'x', args: [solo] } } }))
    const c = await engine.candidates()
    expect(c.find((x) => x.name === 'seg')!.blocked).toMatch(/API_KEY/)
    expect(c.find((x) => x.name === 'seg')!.blocked).not.toMatch(/sk-live/)
    expect(c.find((x) => x.name === 'solo')!.blocked).toContain(`solo ${name} capisce`)
    for (const n of ['seg', 'solo']) expect((await adopt([t], n, t)).actions).toEqual([])
  })

  it('un archivio esistente non cambia da solo; il cerchio aggiunge, registra una voce uguale, rifiuta una diversa e toglie', async () => {
    await apply(await adopt(['mcp-claude']))
    expect((await engine.planRealign()).actions).toEqual([])
    await expect(fs.stat(f())).rejects.toThrow()
    await fs.writeFile(f(), JSON.stringify({ mcpServers: { oms: { ...entry, url: 'https://altro.example' } } }))
    await expect(engine.planTarget('mcp:oms', app, true)).rejects.toThrow(/indipendente/)
    const same = `{ "mcpServers": { "oms": ${JSON.stringify(entry)} } } // mio`
    await fs.writeFile(f(), same)
    const known = await engine.planTarget('mcp:oms', app, true)
    expect(known.actions.map((a) => a.op)).toEqual(['scope'])
    await apply(known)
    expect(await text(f())).toBe(same)
    await apply(await engine.planTarget('mcp:oms', app, false))
    expect(await servers()).toEqual({})
    const add = await engine.planTarget('mcp:oms', app, true)
    expect(await engine.autoApplyBlock(add.id)).toBeTruthy()
    await apply(add)
    expect((await servers()).oms).toEqual(entry)
    expect(JSON.parse(await text(claudeJson())).mcpServers.oms).toEqual(OMS)
    await expect(engine.planTarget('skill:x', app, true)).rejects.toThrow()
  })

  it('riallineamento: voce mancante, archivio più recente, modifica fatta nell’app', async () => {
    await fs.writeFile(f(), '{\n  // mio\n  "mcpServers": {}\n}\n')
    await apply(await adopt(['mcp-claude', t]))
    await fs.writeFile(f(), editMcpServer(await text(f()), 'oms', undefined))
    expect(await state()).toBe('missing')
    await apply(await engine.planRealign())
    await fs.writeFile(archived('oms'), (await text(archived('oms'))).replace('oms.example', 'due.example'))
    expect(await state()).toBe('outdated')
    await apply(await engine.planRealign())
    expect((await servers()).oms.url).toBe('https://due.example/mcp')
    await fs.writeFile(f(), (await text(f())).replace('due.example', 'tre.example'))
    expect(await state()).toBe('external-edit')
    await apply(await engine.planRealign())
    expect(JSON.parse(await text(claudeJson())).mcpServers.oms.url).toBe('https://tre.example/mcp')
    expect(await text(f())).toContain('// mio')
  })

  it('spento per tutti: la voce si toglie, e torna quando si riaccende; le eccezioni dei progetti non si scrivono', async () => {
    await apply(await adopt(['mcp-claude', t]))
    const repo = path.join(home, 'repos', 'sito')
    await fs.mkdir(path.join(repo, '.git'), { recursive: true })
    const off = await engine.planScope([{ key: 'mcp:oms', repo, value: 'off' }])
    expect(off.warnings.join()).toContain(`${name} non applica le eccezioni per progetto: qui resta acceso`)
    expect(off.actions.some((a) => a.path.startsWith(path.dirname(f())))).toBe(false)
    await apply(await engine.planScope([{ key: 'mcp:oms', value: 'off' }]))
    expect(await servers()).toEqual({})
    expect(await state()).toBeUndefined()
    expect((await engine.planRealign()).actions).toEqual([])
    expect((await loadManifest(settings.ssotPath))!.mcp.oms.targets).toContain(t)
    await apply(await engine.planScope([{ key: 'mcp:oms', value: 'on' }]))
    expect((await servers()).oms).toEqual(entry)
    expect(await state()).toBe('ok')
  })

  it('il cerchio su un server spento per tutti: l’anteprima dice che la voce si toglie', async () => {
    await apply(await adopt(['mcp-claude']))
    await apply(await engine.planScope([{ key: 'mcp:oms', value: 'off' }]))
    await fs.writeFile(f(), JSON.stringify({ mcpServers: { oms: entry } }))
    const plan = await engine.planTarget('mcp:oms', app, true)
    expect(plan.actions.map((a) => [a.op, a.backup])).toEqual([['scope', false], ['unlink', true]])
    expect(plan.actions[1].detail).toContain(`server utente di ${name}`)
    await apply(plan)
    expect(await servers()).toEqual({})
    expect((await engine.planRealign()).actions).toEqual([])
  })

  it('trascinare un server in archivio lascia stare una voce diversa con lo stesso nome', async () => {
    const other = { mcpServers: { oms: { ...entry, url: 'https://altro.example' } } }
    await fs.writeFile(f(), JSON.stringify(other))
    await fs.mkdir(paths.claude.home, { recursive: true })
    const { inventory } = await scan({ native: settings.native, roots: [], excludeDirs: [], maxDepth: 1 }, paths)
    const plan = await engine.planShare(inventory, 'claude', inventory.instances.find((i) => i.kind === 'mcp' && i.name === 'oms' && i.path === claudeJson())!.id)
    expect(plan.notes!.join()).toContain(`${name} ha già una voce diversa`)
    await apply(plan)
    expect(await servers()).toEqual(other.mcpServers)
    expect((await loadManifest(settings.ssotPath))!.mcp.oms.targets).toEqual(MCP_TARGETS.filter((x) => ['mcp-claude', 'mcp-codex', ...APPS.map((a) => a.t)].includes(x) && x !== t))
  })

  it('Riallinea non offre di portare altrove una voce che capisce solo l’app, e dice a chi la toglie', async () => {
    await apply(await adopt(['mcp-claude', t]))
    await fs.writeFile(f(), JSON.stringify({ mcpServers: { oms: { command: 'x', args: [app === 'cursor' ? '${userHome}/a' : '$HOME/a'] } } }))
    expect((await engine.planRealign()).actions.map((a) => a.op)).toEqual(['push'])
    await fs.writeFile(f(), JSON.stringify({ mcpServers: { oms: entry } }))
    await apply(await engine.planScope([{ key: 'mcp:oms', value: 'off' }]))
    await fs.writeFile(f(), JSON.stringify({ mcpServers: { oms: entry } }))
    const [off] = (await engine.planRealign()).actions
    expect(off.op).toBe('unlink')
    expect(off.detail).toContain(`server utente di ${name}`)
  })

  it('ripristino, rimozione e strumento nascosto', async () => {
    const before = JSON.stringify({ mcpServers: { oms: { command: 'mio' }, x: { command: 'x' } } })
    await fs.writeFile(f(), before)
    const r = await apply(await adopt(['mcp-claude', t]))
    expect((await servers()).oms).toEqual(entry)
    const back = await engine.planRestore(r.backupId!)
    await apply(back, back.actions.filter((a) => a.path === f()).map((a) => a.id))
    expect(await servers()).toEqual(readMcpServers(before))

    await fs.writeFile(f(), JSON.stringify({ mcpServers: { x: { command: 'x' } } }))
    await apply(await engine.planTarget('mcp:oms', app, true))
    const written = await text(f())
    settings = { ...settings, hiddenTools: [app] }
    const plan = await engine.planRemove(['mcp:oms'])
    expect(plan.warnings.join()).toContain(`${name} è nascosto`)
    expect(plan.actions.some((a) => a.path === f())).toBe(false)
    settings = { ...settings, hiddenTools: [] }
    await apply(await engine.planRemove(['mcp:oms']))
    expect(written).toContain('oms.example')
    expect(await servers()).toEqual({ x: { command: 'x' } })
  })
})

it('Copilot: disabled nella voce non sopravvive ad «acceso per tutti»', async () => {
  const f = path.join(home, '.copilot', 'mcp-config.json')
  await fs.writeFile(f, JSON.stringify({ mcpServers: { oms: { ...OMS, disabled: true } } }))
  await apply(await adopt(['mcp-claude', 'mcp-copilot'], 'oms', 'mcp-copilot'))
  expect(readMcpServers(await text(f)).oms.disabled).toBe(true)
  await apply(await engine.planScope([{ key: 'mcp:oms', value: 'off' }]))
  await apply(await engine.planScope([{ key: 'mcp:oms', value: 'on' }]))
  expect(readMcpServers(await text(f)).oms).toEqual({ ...OMS, tools: ['*'] })
})
