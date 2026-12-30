import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import YAML from 'yaml'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CopilotPlanRequest, Settings, SyncPlan } from '../src/shared/types'
import { copilotTools, type CopilotSource } from '../src/main/copilot/tools'
import { DEFAULT_SETTINGS } from '../src/main/core/settings'
import type { ResolvedPaths } from '../src/main/paths/resolver'
import { parseOpenCodeMcp } from '../src/main/scanner/parsers'
import { configScope } from '../src/main/sync/configFiles'
import { SyncEngine } from '../src/main/sync/engine'
import { fromClaude, fromOpenCode, literalSecrets, openCodeOnly, toClaude, toOpenCode, unsupported, viewHash, type McpDef } from '../src/main/sync/mcp'
import { editServer, openCodeFileOf, readServers } from '../src/main/sync/openCodeFile'
import { loadManifest } from '../src/main/sync/store'

// Home finta: nessun file reale viene letto o scritto.
let home: string
let oc: string
let settings: Settings
let engine: SyncEngine
let paths: ResolvedPaths

const claudeJson = () => path.join(home, '.claude.json')
const codexToml = () => path.join(home, '.codex', 'config.toml')
const archived = (n: string) => path.join(home, 'polycontext', 'mcp', `${n}.yaml`)
const text = (f: string) => fs.readFile(f, 'utf8')
const ocFile = (f = 'opencode.json') => path.join(oc, f)
const servers = async (f?: string) => readServers(await text(ocFile(f)))
const item = async (key = 'mcp:oms') => (await engine.refresh()).items.find((i) => i.key === key)!
const target = async (key?: string) => (await item(key)).targets.find((t) => t.target === 'mcp-opencode')
const apply = async (plan: SyncPlan, pick = plan.actions.map((a) => a.id)) => {
  const r = await engine.apply(plan.id, pick)
  expect(r.failed).toEqual([])
  expect(r.skipped).toEqual([])
  return r
}
const adopt = async (name = 'oms', targets = ['mcp-claude', 'mcp-codex', 'mcp-opencode'], from = 'mcp-claude') => {
  const c = (await engine.candidates()).find((x) => x.key === `mcp:${name}`)!
  return engine.planAdopt([{ key: c.key, sourcePath: c.copies.find((x) => x.target === from)!.realPath, targets: targets as never }])
}

const OMS = { type: 'http', url: 'https://oms.example/mcp', headers: { Authorization: 'Bearer ${OMS_TOKEN}' } }
const OMS_OC = { type: 'remote', url: 'https://oms.example/mcp', headers: { Authorization: 'Bearer {env:OMS_TOKEN}' } }

beforeEach(async () => {
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-mcpoc-')))
  oc = path.join(home, '.config', 'opencode')
  settings = { ...DEFAULT_SETTINGS, ssotPath: path.join(home, 'polycontext'), sync: { watch: false, autoRealign: true, notify: false } }
  paths = {
    platform: process.platform,
    home,
    claude: { home: path.join(home, '.claude'), stateJson: claudeJson(), desktopConfigs: [], desktopDataDirs: [] },
    codex: { home: path.join(home, '.codex'), agentsSkills: path.join(home, '.agents', 'skills') },
    tools: { opencode: oc },
    orca: { claudeHomes: [], codexHomes: [] },
    machine: { claudeManaged: [], codex: [] }
  }
  await fs.mkdir(oc, { recursive: true })
  await fs.mkdir(path.join(home, '.codex'))
  await fs.writeFile(claudeJson(), JSON.stringify({ mcpServers: { oms: OMS } }, null, 2))
  await fs.writeFile(codexToml(), 'model = "gpt-5"\n')
  engine = new SyncEngine({ userData: path.join(home, 'userData'), getSettings: () => settings, getPaths: async () => paths })
})
afterEach(async () => {
  engine.dispose()
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

describe('OpenCode: traduzione di un server', () => {
  it('andata e ritorno con variabili, cartella e campi solo di OpenCode', () => {
    const local = {
      type: 'local',
      command: ['node', 'srv.js', '--root={env:ROOT}'],
      cwd: 'C:/lavoro',
      environment: { API_KEY: '{env:API_KEY}', MODE: 'ok', OTHER: '{env:RENAMED}' },
      timeout: { startup: 5000, catalog: 2000, execution: 9000 },
      protocol: 'legacy'
    }
    const def = fromOpenCode(local)
    expect(def).toEqual({
      transport: 'stdio',
      command: 'node',
      args: ['srv.js', '--root=${ROOT}'],
      cwd: 'C:/lavoro',
      env: { MODE: 'ok', OTHER: '${RENAMED}' },
      envVars: ['API_KEY'],
      opencode: { timeout: { startup: 5000, catalog: 2000, execution: 9000 }, protocol: 'legacy' }
    })
    expect(toOpenCode(def)).toEqual(local)
    expect(fromOpenCode(OMS_OC)).toEqual({ transport: 'http', url: OMS.url, bearerTokenEnvVar: 'OMS_TOKEN' })
    expect(toOpenCode(fromClaude(OMS))).toEqual(OMS_OC)
    expect(toClaude(fromOpenCode(OMS_OC))).toEqual(OMS)
  })

  it('i campi di OpenCode non cambiano le altre app, né le impronte già salvate', () => {
    const d = fromClaude(OMS)
    const more: McpDef = { ...d, opencode: { timeout: { startup: 1, catalog: 1, execution: 1 } } }
    for (const t of ['core', 'mcp-claude', 'mcp-codex'] as const) expect(viewHash(more, t)).toBe(viewHash(d, t))
    expect(viewHash(more, 'mcp-opencode')).not.toBe(viewHash(d, 'mcp-opencode'))
  })

  it('dice cosa non si rappresenta fedelmente', () => {
    const why = (d: McpDef) => unsupported(d, 'mcp-opencode').join(' ')
    expect(why(fromClaude(OMS))).toBe('')
    expect(why({ transport: 'sse', url: 'https://x/sse' })).toMatch(/SSE/)
    expect(why({ transport: 'stdio', command: 'x', args: ['${A:-b}'] })).toMatch(/\{env:NOME\}/)
    expect(why({ transport: 'stdio', command: 'x', args: ['{file:a.txt}'] })).toMatch(/\{file:…\}/)
    expect(why({ transport: 'http', url: 'https://x', claude: { headersHelper: 'x.sh' } })).toMatch(/headersHelper/)
    // Al contrario: quello che le altre app leggerebbero come testo.
    for (const e of [
      { type: 'remote', url: 'https://x', headers: { 'x-a': '{file:~/.t}' } },
      { type: 'local', command: ['x', '${HOME}'] },
      { type: 'local', command: ['x'], environment: { A: '{env:A-B}' } },
      { type: 'local', command: 'x' },
      { command: ['x'] }
    ])
      expect(openCodeOnly(e), JSON.stringify(e)).toBe(true)
    expect(openCodeOnly({ type: 'local', command: ['x'], environment: {}, disabled: true })).toBe(false)
  })

  it('riconosce i segreti in chiaro anche nei campi di OpenCode', () => {
    expect(literalSecrets(fromOpenCode({ type: 'remote', url: 'https://x', oauth: { client_secret: 'abcdefgh1234' } }))).toEqual(['opencode.oauth.client_secret'])
    expect(literalSecrets(fromOpenCode({ type: 'remote', url: 'https://x', oauth: { client_secret: '{env:SECRET}' } }))).toEqual([])
    expect(literalSecrets(fromOpenCode({ type: 'local', command: ['x'], environment: { API_KEY: 'sk-live-123456' } }))).toHaveLength(1)
  })
})

describe('OpenCode: modifica del file', () => {
  const FLAT = `{
  // tema scelto a mano
  "theme": "nord",
  "mcp": {
    // gestionale
    "oms": {
      "type": "remote", // non cambiare
      "url": "https://old/mcp",
      "enabled": true,
      "timeout": 9000,
    }, // fine oms
    "altro": { "type": "local", "command": ["x"], "enabled": false },
  },
  "ultimo": [1, 2,],
}
`
  it('forma 1: resta mcp.<nome> con enabled, con commenti e virgole finali', () => {
    expect(readServers(FLAT)).toEqual({
      oms: { type: 'remote', url: 'https://old/mcp', timeout: { startup: 9000, catalog: 9000, execution: 9000 } },
      altro: { type: 'local', command: ['x'], disabled: true }
    })
    const timeout = { startup: 9000, catalog: 9000, execution: 9000 }
    expect(editServer(FLAT, 'oms', { type: 'remote', url: 'https://new/mcp', timeout })).toBe(FLAT.replace('old', 'new'))
    expect(editServer(FLAT, 'oms', { type: 'remote', url: 'https://old/mcp', timeout, disabled: true })).toBe(FLAT.replace('"enabled": true', '"enabled": false'))
    const added = editServer(FLAT, 'nuovo', { type: 'local', command: ['y'], disabled: true })
    expect(added).toContain('"enabled": false },\n    "nuovo": {\n      "type": "local",')
    expect(added).toMatch(/"enabled": false\n {4}\},\n {2}\},\n {2}"ultimo": \[1, 2,\],/)
    expect(editServer(added, 'nuovo', undefined)).toBe(FLAT)
    const gone = editServer(FLAT, 'oms', undefined)
    expect(gone).toContain('// gestionale\n    "altro"')
    expect(gone).toContain('// tema scelto a mano')
  })

  it('forma 1: ciò che quella forma non rappresenta va in mcp.servers', () => {
    const out = editServer(FLAT, 'oms', { type: 'remote', url: 'https://old/mcp', timeout: { startup: 1, catalog: 2, execution: 3 } })
    expect(out).toMatch(/"servers": \{\s+"oms"/)
    expect(Object.keys(readServers(out)).sort()).toEqual(['altro', 'oms'])
    expect(readServers(out).oms.timeout).toEqual({ startup: 1, catalog: 2, execution: 3 })
  })

  it('forma 2: resta mcp.servers.<nome> con disabled e vince sulla forma 1', () => {
    const raw = '{"mcp":{"timeout":{"startup":5},"a":{"type":"local","command":["flat"]},"servers":{"a":{"type":"local","command":["x"],"disabled":false}}}}'
    expect(readServers(raw)).toEqual({ a: { type: 'local', command: ['x'] } })
    expect(editServer(raw, 'a', { type: 'local', command: ['x'], disabled: true })).toBe(raw.replace('false', 'true'))
    const gone = editServer(raw, 'a', undefined)
    expect(JSON.parse(gone)).toEqual({ mcp: { timeout: { startup: 5 }, servers: {} } })
  })

  it('file nuovo o senza server: mcp.servers; non valido: rifiuto', () => {
    expect(JSON.parse(editServer('', 'a', OMS_OC))).toEqual({ mcp: { servers: { a: OMS_OC } } })
    const crlf = '{\r\n  "theme": "x"\r\n}\r\n'
    expect(editServer(crlf, 'a', { type: 'local', command: ['x'] }).replace(/\r\n/g, '')).not.toContain('\n')
    expect(() => editServer('{ "mcp": { oops } }', 'a', OMS_OC)).toThrow(/JSON valido/)
    expect(() => editServer('{ "mcp": [] }', 'a', OMS_OC)).toThrow(/a mano/)
  })

  it('con entrambi i file conta la voce di opencode.jsonc', async () => {
    const entry = (c: string) => JSON.stringify({ mcp: { servers: { a: { type: 'local', command: [c] } } } })
    expect(openCodeFileOf(oc, 'a')).toBe(ocFile())
    await fs.writeFile(ocFile('opencode.jsonc'), '{}')
    expect(openCodeFileOf(oc, 'a')).toBe(ocFile('opencode.jsonc'))
    await fs.writeFile(ocFile(), entry('json'))
    expect(openCodeFileOf(oc, 'a')).toBe(ocFile())
    await fs.writeFile(ocFile('opencode.jsonc'), entry('jsonc'))
    expect(openCodeFileOf(oc, 'a')).toBe(ocFile('opencode.jsonc'))
  })

  it('lo scanner vede le due forme insieme', () => {
    const got = parseOpenCodeMcp({ mcp: { a: { type: 'local', command: ['x'], enabled: false }, b: { type: 'local', command: ['x'], disabled: true }, servers: { c: { type: 'local', command: ['x'], enabled: false } } } })
    expect(got.map((x) => [x.name, x.enabled])).toEqual([['a', false], ['b', true], ['c', true]])
  })
})

describe('OpenCode: destinazione dell’archivio', () => {
  it('adozione: proposto già spuntato, crea il file e poi risulta allineato', async () => {
    const c = (await engine.candidates()).find((x) => x.key === 'mcp:oms')!
    expect(c.defaultTargets).toEqual(['mcp-claude', 'mcp-codex', 'mcp-opencode'])
    const plan = await adopt()
    expect(plan.actions.find((a) => a.target === 'mcp-opencode')).toMatchObject({ op: 'link', path: ocFile() })
    await apply(plan)
    expect(JSON.parse(await text(ocFile()))).toEqual({ mcp: { servers: { oms: OMS_OC } } })
    expect((await item()).targets.map((t) => t.state)).toEqual(['ok', 'ok', 'ok'])
  })

  it('SSE e campi che non si traducono: OpenCode non è spuntato', async () => {
    await fs.writeFile(claudeJson(), JSON.stringify({ mcpServers: { flusso: { type: 'sse', url: 'https://x/sse' }, aiuto: { type: 'http', url: 'https://x', headersHelper: 'x.sh' } } }))
    const c = await engine.candidates()
    expect(c.map((x) => [x.name, x.defaultTargets])).toEqual([['aiuto', ['mcp-claude', 'mcp-codex']], ['flusso', ['mcp-claude']]])
    const plan = await adopt('flusso')
    expect(plan.warnings.join()).toMatch(/OpenCode non supporta SSE/)
    expect(plan.actions.some((a) => a.target === 'mcp-opencode')).toBe(false)
  })

  it('un server di opencode.json fa da sorgente, e i suoi campi restano', async () => {
    const raw = '{\n  "mcp": {\n    "gest": { "type": "remote", "url": "https://g/mcp", "headers": { "Authorization": "Bearer {env:G}" }, "timeout": 7000 } // mio\n  }\n}\n'
    await fs.writeFile(ocFile('opencode.jsonc'), raw)
    await apply(await adopt('gest', undefined, 'mcp-opencode'))
    expect(await text(ocFile('opencode.jsonc'))).toBe(raw)
    expect(JSON.parse(await text(claudeJson())).mcpServers.gest).toEqual({ type: 'http', url: 'https://g/mcp', headers: { Authorization: 'Bearer ${G}' } })
    expect(YAML.parse(await text(archived('gest')))).toMatchObject({ bearerTokenEnvVar: 'G', opencode: { timeout: { startup: 7000 } } })
    expect((await target('mcp:gest'))!.state).toBe('ok')
  })

  it('segreti in chiaro e forme solo di OpenCode non entrano nell’archivio', async () => {
    await fs.writeFile(ocFile(), JSON.stringify({ mcp: { servers: { seg: { type: 'local', command: ['x'], environment: { API_KEY: 'sk-live-123456' } }, solo: { type: 'local', command: ['x', '{file:a}'] } } } }))
    const c = await engine.candidates()
    expect(c.find((x) => x.name === 'seg')!.blocked).toMatch(/API_KEY/)
    expect(c.find((x) => x.name === 'seg')!.blocked).not.toMatch(/sk-live/)
    expect(c.find((x) => x.name === 'solo')!.blocked).toMatch(/solo OpenCode/)
    for (const n of ['seg', 'solo']) expect((await adopt(n, undefined, 'mcp-opencode')).actions).toEqual([])
  })

  it('un archivio esistente non cambia da solo; il cerchio aggiunge e toglie', async () => {
    await apply(await adopt('oms', ['mcp-claude', 'mcp-codex']))
    expect((await item()).targets.map((t) => t.target)).toEqual(['mcp-claude', 'mcp-codex'])
    expect((await engine.planRealign()).actions).toEqual([])
    await expect(fs.stat(ocFile())).rejects.toThrow()
    const add = await engine.planTarget('mcp:oms', 'opencode', true)
    expect(add.actions.map((a) => a.op)).toEqual(['scope', 'link'])
    await apply(add)
    expect((await servers()).oms).toEqual(OMS_OC)
    expect((await loadManifest(settings.ssotPath))!.mcp.oms.targets).toEqual(['mcp-claude', 'mcp-codex', 'mcp-opencode'])
    await apply(await engine.planTarget('mcp:oms', 'opencode', false))
    expect(await servers()).toEqual({})
    expect(JSON.parse(await text(claudeJson())).mcpServers.oms).toEqual(OMS)
    expect((await item()).targets.map((t) => t.target)).toEqual(['mcp-claude', 'mcp-codex'])
    await expect(engine.planTarget('skill:x', 'opencode', true)).rejects.toThrow()
  })

  it('una voce già uguale si registra e basta, una diversa si rifiuta', async () => {
    await apply(await adopt('oms', ['mcp-claude', 'mcp-codex']))
    const same = JSON.stringify({ mcp: { oms: { ...OMS_OC, enabled: true } } })
    await fs.writeFile(ocFile(), same.replace('oms.example', 'altro.example'))
    await expect(engine.planTarget('mcp:oms', 'opencode', true)).rejects.toThrow(/indipendente/)
    await fs.writeFile(ocFile(), same)
    const plan = await engine.planTarget('mcp:oms', 'opencode', true)
    expect(plan.actions.map((a) => a.op)).toEqual(['scope'])
    await apply(plan)
    expect(await text(ocFile())).toBe(same)
    expect((await target())!.state).toBe('ok')
  })

  it('realign: voce mancante, archivio più recente, modifica fatta in OpenCode, conflitto', async () => {
    await fs.writeFile(ocFile(), '{\n  // mio\n  "theme": "x"\n}\n')
    await apply(await adopt())
    const state = async () => (await target())!.state
    const withoutOms = editServer(await text(ocFile()), 'oms', undefined)
    await fs.writeFile(ocFile(), withoutOms)
    expect(await state()).toBe('missing')
    await apply(await engine.planRealign())
    expect(await state()).toBe('ok')
    expect(await text(ocFile())).toContain('// mio')

    await fs.writeFile(archived('oms'), (await text(archived('oms'))).replace('oms.example', 'due.example'))
    expect(await state()).toBe('outdated')
    await apply(await engine.planRealign())
    expect((await servers()).oms.url).toBe('https://due.example/mcp')

    await fs.writeFile(ocFile(), editServer(await text(ocFile()), 'oms', { ...OMS_OC, url: 'https://tre.example/mcp', timeout: { startup: 1, catalog: 1, execution: 1 } }))
    expect(await state()).toBe('external-edit')
    await apply(await engine.planRealign())
    expect(JSON.parse(await text(claudeJson())).mcpServers.oms.url).toBe('https://tre.example/mcp')
    expect(await text(codexToml())).toContain('https://tre.example/mcp')
    expect(YAML.parse(await text(archived('oms'))).opencode).toEqual({ timeout: { startup: 1, catalog: 1, execution: 1 } })

    await fs.writeFile(archived('oms'), (await text(archived('oms'))).replace('tre.example', 'quattro.example'))
    await fs.writeFile(ocFile(), (await text(ocFile())).replace('tre.example', 'cinque.example'))
    expect(await state()).toBe('conflict')
    const ops = (await engine.planRealign()).actions.filter((a) => a.target === 'mcp-opencode')
    expect(ops.map((a) => [a.op, a.auto])).toEqual([['push', false], ['pull', false]])
    // Una forma solo di OpenCode non si porta nell'archivio.
    await fs.writeFile(ocFile(), (await text(ocFile())).replace('https://cinque.example/mcp', '{file:url.txt}'))
    expect((await engine.planRealign()).actions.filter((a) => a.target === 'mcp-opencode').map((a) => a.op)).toEqual(['push'])
  })

  it('il file cambia fra anteprima e applicazione: l’operazione si salta', async () => {
    await apply(await adopt('oms', ['mcp-claude', 'mcp-codex']))
    const skipped = async (change: () => Promise<void>) => {
      const plan = await engine.planTarget('mcp:oms', 'opencode', true)
      await change()
      await expect(engine.apply(plan.id, plan.actions.map((a) => a.id))).rejects.toThrow(/nuova anteprima/)
      expect((await loadManifest(settings.ssotPath))!.mcp.oms.targets).not.toContain('mcp-opencode')
    }
    await skipped(() => fs.writeFile(ocFile(), JSON.stringify({ mcp: { oms: { type: 'remote', url: 'https://altro' } } })))
    await fs.writeFile(ocFile(), '{}')
    await skipped(() => fs.writeFile(ocFile('opencode.jsonc'), '{}'))
    await fs.rm(ocFile('opencode.jsonc'))
    await skipped(async () => { settings = { ...settings, hiddenTools: ['opencode'] } })
    expect(await text(ocFile())).toBe('{}')

    // In un piano a più operazioni si salta solo quella, con il motivo.
    settings = { ...settings, hiddenTools: [] }
    await apply(await engine.planTarget('mcp:oms', 'opencode', true))
    await fs.writeFile(archived('oms'), (await text(archived('oms'))).replace('oms.example', 'due.example'))
    const plan = await engine.planRealign()
    await fs.writeFile(ocFile(), '{}')
    const r = await engine.apply(plan.id, plan.actions.map((a) => a.id))
    expect(r.applied).toBe(2)
    expect(r.skipped.map((s) => s.reason).join()).toMatch(/cambiata dopo l’anteprima/)
    expect(await text(ocFile())).toBe('{}')
  })

  it('ripristino: torna la voce di prima, o nessuna', async () => {
    const before = '{ "mcp": { "oms": { "type": "local", "command": ["mio"], "enabled": false } } }'
    await fs.writeFile(ocFile(), before)
    const r = await apply(await adopt())
    // Era spento in OpenCode: la voce cambia ma resta spenta.
    expect((await servers()).oms).toEqual({ ...OMS_OC, disabled: true })
    const plan = await engine.planRestore(r.backupId!)
    await apply(plan, plan.actions.filter((a) => a.path === ocFile()).map((a) => a.id))
    expect(readServers(await text(ocFile()))).toEqual(readServers(before))
    expect((await loadManifest(settings.ssotPath))!.mcp.oms.targets).toEqual(['mcp-claude', 'mcp-codex'])
  })

  it('rimozione dalle app: toglie solo quella voce e avvisa della voce omonima nell’altro file', async () => {
    const other = JSON.stringify({ mcp: { servers: { oms: OMS_OC } } })
    await fs.writeFile(ocFile(), other)
    await fs.writeFile(ocFile('opencode.jsonc'), `{\n  "mcp": {\n    "servers": {\n      // resta\n      "x": { "type": "local", "command": ["x"] },\n      "oms": ${JSON.stringify(OMS_OC)}\n    }\n  }\n}\n`)
    await apply(await adopt())
    const plan = await engine.planRemove(['mcp:oms'])
    expect(plan.warnings.join()).toMatch(/stesso nome anche in .*opencode\.json/)
    await apply(plan)
    expect(await text(ocFile('opencode.jsonc'))).toBe('{\n  "mcp": {\n    "servers": {\n      // resta\n      "x": { "type": "local", "command": ["x"] }\n    }\n  }\n}\n')
    expect(await text(ocFile())).toBe(other)
    await expect(fs.stat(archived('oms'))).rejects.toThrow()
  })

  it('strumento nascosto: né scritture né rimozioni, e la destinazione resta registrata', async () => {
    await apply(await adopt())
    const before = await text(ocFile())
    settings = { ...settings, hiddenTools: ['opencode'] }
    const st = await item()
    expect(st.targets.map((t) => t.target)).toEqual(['mcp-claude', 'mcp-codex'])
    expect(st.notes!.join()).toMatch(/nascosto/)
    await fs.writeFile(archived('oms'), (await text(archived('oms'))).replace('oms.example', 'due.example'))
    await apply(await engine.planRealign())
    await apply(await engine.planScope([{ key: 'mcp:oms', value: 'off' }]))
    for (const on of [true, false]) await expect(engine.planTarget('mcp:oms', 'opencode', on)).rejects.toThrow()
    expect((await loadManifest(settings.ssotPath))!.mcp.oms.targets).toContain('mcp-opencode')
    const plan = await engine.planRemove(['mcp:oms'])
    expect(plan.warnings.join()).toMatch(/OpenCode è nascosto/)
    await apply(plan)
    expect(await text(ocFile())).toBe(before)
    await fs.writeFile(claudeJson(), JSON.stringify({ mcpServers: { altro: OMS } }))
    expect((await engine.candidates()).map((c) => [c.name, c.defaultTargets])).toEqual([['altro', ['mcp-claude', 'mcp-codex']]])
  })

  it('segue solo il valore generale: le eccezioni dei progetti si dicono e non si scrivono', async () => {
    await apply(await adopt())
    const repo = path.join(home, 'repos', 'sito')
    await fs.mkdir(path.join(repo, '.git'), { recursive: true })
    await fs.writeFile(path.join(repo, 'opencode.json'), '{}')
    const before = await text(ocFile())
    const off = await engine.planScope([{ key: 'mcp:oms', repo, value: 'off' }])
    expect(off.warnings.join()).toMatch(/OpenCode non applica le eccezioni per progetto: qui resta acceso/)
    expect(off.actions.some((a) => /opencode/i.test(a.path))).toBe(false)
    await apply(off)
    const row = (await engine.repoScope(repo)).items.find((i) => i.key === 'mcp:oms')!
    expect(row.apps.find((a) => a.app === 'opencode')).toMatchObject({ state: 'unsupported' })
    expect(await text(ocFile())).toBe(before)
    await apply(await engine.planScope([{ key: 'mcp:oms', repo, value: 'inherit' }]))

    const all = await engine.planScope([{ key: 'mcp:oms', value: 'off' }])
    expect(all.actions.find((a) => a.target === 'mcp-opencode')!.detail).toMatch(/Spegni oms per OpenCode/)
    await apply(all)
    expect((await servers()).oms).toEqual({ ...OMS_OC, disabled: true })
    expect((await target())!.state).toBe('ok')
    await apply(await engine.planScope([{ key: 'mcp:oms', value: 'on' }]))
    expect((await servers()).oms).toEqual(OMS_OC)
    expect(await text(path.join(repo, 'opencode.json'))).toBe('{}')
  })

  it('l’applicazione automatica non aggiunge né cambia un server', async () => {
    await apply(await adopt('oms', ['mcp-claude', 'mcp-codex']))
    expect(await engine.autoApplyBlock((await engine.planTarget('mcp:oms', 'opencode', true)).id)).toBeTruthy()
    await apply(await engine.planTarget('mcp:oms', 'opencode', true))
    await fs.writeFile(archived('oms'), (await text(archived('oms'))).replace('oms.example', 'due.example'))
    await engine.refresh()
    expect(await engine.autoApplyBlock((await engine.planRealign()).id)).toMatch(/cambia il server MCP oms/)
  })

  it('il copilota aggiunge OpenCode solo con un piano, e la sua cartella resta fuori da lettura e modifiche', async () => {
    await apply(await adopt('oms', ['mcp-claude', 'mcp-codex']))
    await fs.writeFile(ocFile(), '{}')
    const asked: CopilotPlanRequest[] = []
    const tools = copilotTools({
      propose: async (_title: string, req: CopilotPlanRequest) => {
        asked.push(req)
        return { plan: req.kind === 'target' ? await engine.planTarget(req.key, req.app, req.on) : await engine.planEdit(req.kind === 'edit' ? req.ops : []) }
      },
      inventory: () => ({ projects: [] }),
      configScope: async () => configScope(paths, [], settings.ssotPath)
    } as unknown as CopilotSource)
    const run = async (name: string, args: Record<string, unknown>) => tools.find((t) => t.name === name)!.run(args)
    await run('proponi_destinazione', { titolo: 'Porta oms in OpenCode', chiave: 'mcp:oms', app: 'opencode', aggiungi: true })
    expect(asked).toEqual([{ kind: 'target', key: 'mcp:oms', app: 'opencode', on: true }])
    await expect(run('leggi_file', { percorso: ocFile() })).rejects.toThrow(/fuori dalle cartelle/)
    const edit = (await run('proponi_modifica', { titolo: 'Tema', operazioni: [{ tipo: 'imposta', file: ocFile(), chiave: ['theme'], valore: 'x' }] })) as { piano: string; avvisi: string[] }
    expect(edit.piano).toMatch(/nessuna operazione/)
    expect(edit.avvisi.join()).toMatch(/fuori dalle cartelle/)
    expect(await text(ocFile())).toBe('{}')
  })
})
