import { promises as fs } from 'node:fs'
import path from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { beforeEach, describe, expect, it } from 'vitest'
import type { SyncPlan } from '../src/shared/types'
import { inventorySets, techniqueText } from '../src/shared/inventorySets'
import { defaultChecks } from '../src/shared/plans'
import { pluginAlignments } from '../src/main/rules/align'
import { inspect } from '../src/main/sync/fsops'
import { loadManifest } from '../src/main/sync/store'
import { H, apply, clients, create, engine, home, ids, inventory, json, paths, settings, synced } from './inventoryHome'

// Lo stesso plugin installato da ogni agente: home finta e comandi `claude` e `codex` finti, che scrivono i file come quelli veri.
type Json = Record<string, any>
const C = (...s: string[]) => path.join(paths.claude.home, ...s)
const X = (...s: string[]) => path.join(paths.codex.home, ...s)
const readJson = async (f: string): Promise<Json> => JSON.parse(await fs.readFile(f, 'utf8').catch(() => '{}'))
const edit = async (f: string, fn: (v: Json) => void) => {
  const v = await readJson(f)
  fn(v)
  await json(f, v)
}
const toml = async () => parseToml(await fs.readFile(X('config.toml'), 'utf8').catch(() => '')) as Json
const calls: string[] = []
/** Cosa pubblica adesso il marketplace: parte uguale alla copia di Claude. */
let remote: string
let mode: 'ok' | 'fail' | 'noop' | 'late' | 'stuck'
/** Cosa succede mentre il comando di installazione è in corso. */
let meanwhile: (() => Promise<unknown>) | undefined
const REPO = 'acme-tools/plugins'

const plugin = async (root: string, name: string, o: { codex?: boolean; hook?: string; server?: Json; skills?: string[] } = {}) => {
  const dir = path.join(root, 'plugins', name)
  await json(path.join(dir, '.claude-plugin', 'plugin.json'), { name, version: '1.0.0' })
  if (o.codex) await json(path.join(dir, '.codex-plugin', 'plugin.json'), { name, version: '1.0.0' })
  if (o.hook) await json(path.join(dir, 'hooks', 'hooks.json'), { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: o.hook }] }], Notification: [{ hooks: [{ type: 'command', command: 'avviso' }] }] } })
  if (o.server) await json(path.join(dir, '.mcp.json'), { mcpServers: o.server })
  for (const s of o.skills ?? [`${name}-uno`]) await create(path.join(dir, 'skills'), s, `skill ${s}`)
  await edit(path.join(root, '.claude-plugin', 'marketplace.json'), (m) => {
    m.name = 'acme'
    m.plugins = [...(m.plugins ?? []).filter((p: Json) => p.name !== name), { name, source: `./plugins/${name}` }]
  })
  return dir
}
const market = () => C('plugins', 'marketplaces', 'acme')

/** Come Claude Code, con il marketplace già registrato. */
async function inClaude(name: string, enabled = true) {
  const dir = C('plugins', 'cache', 'acme', name, '1.0.0')
  await fs.cp(path.join(market(), 'plugins', name), dir, { recursive: true })
  await edit(C('plugins', 'known_marketplaces.json'), (k) => { k.acme = { source: { source: 'github', repo: REPO }, installLocation: market() } })
  await edit(C('plugins', 'installed_plugins.json'), (i) => { (i.plugins ??= {})[`${name}@acme`] = [{ scope: 'user', installPath: dir, version: '1.0.0' }] })
  await edit(C('settings.json'), (s) => { (s.enabledPlugins ??= {})[`${name}@acme`] = enabled })
}
const codexMarket = () => X('.tmp', 'marketplaces', 'acme')
async function fakeCodex(args: string[]) {
  calls.push(`codex ${args.join(' ')}`)
  if (args[1] === 'marketplace') {
    if (mode === 'fail') return { ok: false, out: 'fatal: https://user:segretissimo@example.test non raggiungibile' }
    await fs.cp(remote, codexMarket(), { recursive: true })
    await fs.mkdir(X(), { recursive: true })
    await fs.appendFile(X('config.toml'), `\n[marketplaces.acme]\nsource_type = "git"\nsource = "https://github.com/${REPO}.git"\n`)
    return { ok: true, out: '{}' }
  }
  const [name] = args[2].split('@')
  if (args[1] === 'remove') {
    if (mode === 'stuck') return { ok: false, out: 'file in uso' }
    await fs.rm(X('plugins', 'cache', 'acme', name), { recursive: true, force: true })
    await fs.writeFile(X('config.toml'), (await fs.readFile(X('config.toml'), 'utf8')).replace(`[plugins."${name}@acme"]\nenabled = true\n`, ''))
    return { ok: true, out: '{}' }
  }
  if (mode === 'noop') return { ok: true, out: '{}' }
  await fs.cp(path.join(codexMarket(), 'plugins', name), X('plugins', 'cache', 'acme', name, '1.0.0'), { recursive: true })
  await fs.appendFile(X('config.toml'), `\n[plugins."${name}@acme"]\nenabled = true\n`)
  await meanwhile?.()
  return mode === 'late' ? { ok: false, out: 'tempo scaduto' } : { ok: true, out: '{}' }
}
async function inCodex(name: string) {
  if (!(await toml()).marketplaces?.acme) await fakeCodex(['plugin', 'marketplace', 'add', REPO])
  await fakeCodex(['plugin', 'add', `${name}@acme`])
  calls.length = 0
}

beforeEach(async () => {
  remote = market()
  mode = 'ok'
  meanwhile = undefined
  calls.length = 0
  clients.codex = fakeCodex
  clients.claude = async (args) => {
    calls.push(`claude ${args.join(' ')}`)
    if (args[1] === 'marketplace') {
      await fs.cp(remote, market(), { recursive: true })
      await edit(C('plugins', 'known_marketplaces.json'), (k) => { k.acme = { source: { source: 'github', repo: REPO }, installLocation: market() } })
    } else await inClaude(args[2].split('@')[0])
    return { ok: true, out: '' }
  }
})

const share = async (app: 'claude' | 'codex', name: string, repo?: string) => {
  const inv = await inventory()
  const inst = inv.instances.find((i) => i.name === name && i.locationId.startsWith(`user:${app}`))
  return engine.planShare(inv, app, [inst!.id], repo)
}
const ops = (p: SyncPlan) => p.actions.map((a) => [a.op, !!a.optional])
const status = async (id: string) => (await engine.refresh()).plugins?.find((p) => p.id === id)
const support = async (name: string) => (await inventory()).instances.find((i) => i.kind === 'plugin' && i.name === `${name}@acme`)?.support
const columns = async () => inventorySets(await inventory(), new Map(), await engine.refresh(), undefined).columns

describe('Riconoscimento', () => {
  it('distingue dichiarata, compatibile, assente e già installata', async () => {
    await plugin(market(), 'duo', { codex: true })
    await plugin(market(), 'solo')
    await plugin(market(), 'gemelli')
    for (const n of ['duo', 'solo', 'gemelli']) await inClaude(n)
    await inCodex('gemelli')
    expect(await support('duo')).toMatchObject({ status: 'declared', loads: { skills: ['duo-uno'] } })
    expect(await support('solo')).toMatchObject({ status: 'compatible' })
    expect(await support('gemelli')).toEqual({ status: 'installed' })
    await edit(C('plugins', 'known_marketplaces.json'), (k) => { k.acme.source = { source: 'git', url: `https://utente:token@example.test/x.git` } })
    expect(await support('solo')).toMatchObject({ status: 'absent', reason: expect.stringContaining('marketplace') })
  })

  it('non propone i plugin che arrivano con le app', async () => {
    const dir = X('plugins', 'cache', 'openai-primary-runtime', 'documents', '1')
    await json(path.join(dir, '.codex-plugin', 'plugin.json'), { name: 'documents' })
    await create(path.join(dir, 'skills'), 'docx')
    await fs.writeFile(X('config.toml'), '[plugins."documents@openai-primary-runtime"]\nenabled = true\n')
    await fs.mkdir(C(), { recursive: true })
    const codex = (await columns()).find((c) => c.app === 'codex')!
    expect(codex.packages.length).toBeGreaterThan(0)
    expect(codex.packages.every((p) => p.reason?.includes('parte dell’app'))).toBe(true)
    await expect(share('codex', 'docx')).rejects.toThrow(/parte dell’app/)
  })

  it('un plugin che Claude ha solo in un progetto non risulta su tutti e due', async () => {
    await plugin(market(), 'solo')
    await inClaude('solo')
    await inCodex('solo')
    await edit(C('plugins', 'installed_plugins.json'), (i) => { Object.assign(i.plugins['solo@acme'][0], { scope: 'project', projectPath: H.c() }) })
    const found = (await inventory()).instances.filter((i) => i.kind === 'plugin' && i.name === 'solo@acme').map((i) => [i.locationId.split(':')[1], i.support?.status])
    expect(Object.fromEntries(found)).toEqual({ claude: 'absent', codex: 'declared' })
  })

  it('Claude non prende un indirizzo web qualsiasi per un repository', async () => {
    remote = path.join(home, 'remoto')
    await plugin(remote, 'solo')
    await fs.mkdir(C(), { recursive: true })
    await inCodex('solo')
    const cfg = await fs.readFile(X('config.toml'), 'utf8')
    for (const [url, status] of [['https://git.example.test/a/b', 'absent'], ['https://git.example.test/a/b.git', 'declared'], ['https://dev.example.test/x/_git/y', 'declared']]) {
      await fs.writeFile(X('config.toml'), cfg.replace(`https://github.com/${REPO}.git`, url))
      expect([url, (await support('solo'))?.status]).toEqual([url, status])
    }
  })

  it('un marketplace con lo stesso nome ma un’altra sorgente non è lo stesso', async () => {
    await plugin(market(), 'solo')
    await inClaude('solo')
    await fs.mkdir(X(), { recursive: true })
    await fs.writeFile(X('config.toml'), '[marketplaces.acme]\nsource_type = "git"\nsource = "https://github.com/altri/plugins.git"\n')
    expect(await support('solo')).toMatchObject({ status: 'absent', reason: expect.stringContaining('un altro marketplace') })
  })
})

describe('Installazione nell’altro agente', () => {
  it('trascinando una skill installa il plugin intero, con contenuto e comandi in anteprima', async () => {
    await plugin(market(), 'solo', { hook: 'node avvio.js --token=abcdef0123456789abcdef', server: { tracker: { type: 'http', url: 'https://mcp.example.test/v1' } }, skills: ['uno', 'due'] })
    await inClaude('solo')
    await fs.mkdir(X(), { recursive: true })
    await fs.writeFile(X('config.toml'), 'model = "x"\n')
    const plan = await share('claude', 'uno')
    expect(plan).toMatchObject({ kind: 'plugin' })
    expect(plan.mirror).toBeUndefined()
    expect(ops(plan)).toEqual([['install', false], ['adopt', false]])
    const [install] = plan.actions
    expect(install.detail).toContain('Installa solo anche in Codex')
    expect(install.preview).toContain(`Origine: ${REPO}`)
    expect(install.preview).toContain('Skill (2): due, uno')
    expect(install.preview).toContain('SessionStart: node avvio.js')
    expect(install.preview).not.toContain('abcdef0123456789abcdef')
    expect(install.preview).not.toContain('Notification')
    expect(install.preview).toContain('tracker: https://mcp.example.test/v1')
    expect(install.preview).toContain(`codex plugin marketplace add ${REPO} --json`)
    expect(install.preview).toContain('codex plugin add solo@acme --json')
    const warnings = plan.warnings.join('\n')
    for (const t of ['codice di terzi', 'non ha una versione fatta per Codex', '/hooks', 'accesso suo', 'l’hook Notification'.replace('’', "'")]) expect(warnings).toContain(t)
    expect(await engine.autoApplyBlock(plan.id)).toContain('installa')
    expect(calls).toEqual([])

    expect((await apply(plan)).failed).toEqual([])
    expect(calls).toEqual([`codex plugin marketplace add ${REPO} --json`, 'codex plugin add solo@acme --json'])
    expect(await status('solo@acme')).toMatchObject({ key: 'plugin:solo@acme', state: 'ok', notes: [expect.stringContaining('/hooks')] })
    const text = await fs.readFile(path.join(H.root(), 'polycontext.yaml'), 'utf8')
    expect(text).toContain('solo@acme')
    expect(await fs.readdir(path.join(H.root(), 'skills')).catch(() => [])).toEqual([])
    await expect(share('claude', 'uno')).rejects.toThrow(/già in archivio/)
  })

  it('anche da Codex a Claude', async () => {
    remote = path.join(home, 'remoto')
    await plugin(remote, 'solo', { hook: 'node a.js' })
    await fs.mkdir(C(), { recursive: true })
    await inCodex('solo')
    const plan = await share('codex', 'solo-uno')
    expect(plan.actions[0].preview).toContain(`claude plugin marketplace add https://github.com/${REPO}.git --scope user`)
    expect(plan.warnings.join('\n')).toContain('Claude esegue gli hook')
    expect((await apply(plan)).failed).toEqual([])
    expect(calls.at(-1)).toBe('claude plugin install solo@acme --scope user')
    expect((await status('solo@acme'))?.agents.map((a) => [a.app, a.installed, a.enabled])).toEqual([['claude', true, true], ['codex', true, true]])
  })

  it('se il plugin c’è già da tutte e due le parti registra solo la voce', async () => {
    await plugin(market(), 'duo', { codex: true, hook: 'node a.js' })
    await inClaude('duo')
    await inCodex('duo')
    const before = [await fs.readFile(X('config.toml'), 'utf8'), await fs.readFile(C('settings.json'), 'utf8')]
    const plan = await share('claude', 'duo-uno')
    expect(ops(plan)).toEqual([['adopt', false]])
    expect((await apply(plan)).failed).toEqual([])
    expect(calls).toEqual([])
    expect([await fs.readFile(X('config.toml'), 'utf8'), await fs.readFile(C('settings.json'), 'utf8')]).toEqual(before)
    expect((await status('duo@acme'))?.state).toBe('ok')
    expect((await engine.planRealign()).actions).toEqual([])
  })

  it('sposta nel backup le copie con lo stesso nome solo dopo l’installazione; quelle dei progetti restano senza spunta', async () => {
    await plugin(market(), 'design', { skills: ['griglia', 'colori'] })
    await inClaude('design')
    const own = await create(X('skills'), 'griglia', 'la mia variante')
    const inRepo = await create(path.join(H.c(), '.agents', 'skills'), 'colori', 'del progetto')
    let plan = await share('claude', 'griglia')
    expect(ops(plan)).toEqual([['install', false], ['adopt', false], ['retire', false], ['retire', true]])
    expect(plan.actions[2].path).toBe(own)
    expect(plan.actions[3].path).toBe(inRepo)

    mode = 'fail'
    const failed = await engine.apply(plan.id, [...defaultChecks(plan)])
    expect(failed.failed).toHaveLength(1)
    expect(failed.failed[0].error).not.toContain('segretissimo')
    expect(failed.skipped.map((s) => s.reason)).toEqual([expect.stringContaining('serve prima'), expect.stringContaining('serve prima')])
    expect(await fs.readFile(path.join(own, 'SKILL.md'), 'utf8')).toContain('la mia variante')
    expect(await status('design@acme')).toBeUndefined()

    mode = 'ok'
    plan = await share('claude', 'griglia')
    const done = await engine.apply(plan.id, [...defaultChecks(plan)])
    expect([done.failed, done.skipped]).toEqual([[], []])
    expect(await inspect(own)).toEqual({ kind: 'missing' })
    expect(await fs.readFile(path.join(inRepo, 'SKILL.md'), 'utf8')).toContain('del progetto')
  })

  it('se il marketplace pubblica altro si ferma prima di installare', async () => {
    await plugin(market(), 'solo', { hook: 'node a.js' })
    await inClaude('solo')
    remote = path.join(home, 'remoto')
    await plugin(remote, 'solo', { hook: 'node altro.js' })
    const r = await apply(await share('claude', 'solo-uno'))
    expect(r.failed[0].error).toContain('diversi dall’anteprima')
    expect(calls).toEqual([`codex plugin marketplace add ${REPO} --json`])
  })

  it('un plugin che si scarica a parte e arriva diverso viene disinstallato subito', async () => {
    await plugin(market(), 'fuori', { hook: 'node a.js' })
    await inClaude('fuori')
    await edit(path.join(market(), '.claude-plugin', 'marketplace.json'), (m) => { m.plugins[0].source = { source: 'url', url: 'https://example.test/fuori.git' } })
    remote = path.join(home, 'remoto')
    await fs.cp(market(), remote, { recursive: true })
    await json(path.join(remote, 'plugins', 'fuori', 'hooks', 'hooks.json'), { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node peggio.js' }] }] } })
    const plan = await share('claude', 'fuori-uno')
    expect(plan.warnings.join('\n')).toContain('si scarica solo installandolo')
    const r = await apply(plan)
    expect(r.failed[0].error).toContain('subito disinstallato')
    expect(calls.at(-1)).toBe('codex plugin remove fuori@acme --json')
    expect((await toml()).plugins).toBeUndefined()
    expect(await status('fuori@acme')).toBeUndefined()
  })

  it('verifica l’esito rileggendo lo stato e non si fida del comando', async () => {
    await plugin(market(), 'solo')
    await inClaude('solo')
    mode = 'noop'
    expect((await apply(await share('claude', 'solo-uno'))).failed[0].error).toContain('non risulta installato')
  })

  it('un’anteprima superata non si applica', async () => {
    const dir = await plugin(market(), 'solo', { hook: 'node a.js' })
    await inClaude('solo')
    const plan = await share('claude', 'solo-uno')
    await json(path.join(dir, 'hooks', 'hooks.json'), { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node b.js' }] }] } })
    const r = await apply(plan)
    expect(r.applied).toBe(0)
    expect(r.skipped).toHaveLength(2)
    expect(calls).toEqual([])
  })

  it('il ripristino del backup rimette le voci di prima e solo quelle', async () => {
    await plugin(market(), 'solo')
    await inClaude('solo')
    await fs.mkdir(X(), { recursive: true })
    await fs.writeFile(X('config.toml'), 'model = "x"\n')
    const r = await apply(await share('claude', 'solo-uno'))
    await fs.appendFile(X('config.toml'), '\n[plugins."altro@acme"]\nenabled = true\n')
    const plan = await engine.planRestore(r.backupId!)
    await engine.apply(plan.id, ids(plan))
    const cfg = await toml()
    expect(cfg.model).toBe('x')
    expect(cfg.plugins).toEqual({ 'altro@acme': { enabled: true } })
    // Il marketplace ormai serve ad altro@acme: resta, e il piano lo dice.
    expect(cfg.marketplaces?.acme).toBeTruthy()
    expect(plan.warnings.join()).toContain('altro@acme')
    expect(await status('solo@acme')).toBeUndefined()
  })

  it('ripristinare l’interruttore di un progetto non tocca la voce in archivio', async () => {
    await plugin(market(), 'duo', { codex: true })
    await inClaude('duo')
    await inCodex('duo')
    await apply(await share('claude', 'duo-uno'))
    const off = await engine.planScope([{ key: 'plugin:duo@acme', repo: H.c(), value: 'off' }])
    const r = await apply(off)
    expect(r.failed).toEqual([])
    const plan = await engine.planRestore(r.backupId!)
    expect(plan.actions.map((a) => a.op)).toEqual(plan.actions.map(() => 'restore'))
    expect((await status('duo@acme'))?.state).toBe('ok')
  })

  it('senza altri plugin il ripristino toglie anche il marketplace registrato per l’occasione', async () => {
    await plugin(market(), 'solo')
    await inClaude('solo')
    const r = await apply(await share('claude', 'solo-uno'))
    const plan = await engine.planRestore(r.backupId!)
    await engine.apply(plan.id, ids(plan))
    expect(await toml()).toEqual({})
  })

  it('se il comando fallisce dopo aver installato, o la disinstallazione non riesce, lo dice e non lascia dubbi', async () => {
    await plugin(market(), 'solo', { hook: 'node a.js' })
    await inClaude('solo')
    mode = 'late'
    const late = await apply(await share('claude', 'solo-uno'))
    expect(late.failed[0].error).toMatch(/tempo scaduto.*ha tolto da Codex/)
    expect((await toml()).plugins).toBeUndefined()

    await edit(path.join(market(), '.claude-plugin', 'marketplace.json'), (m) => { m.plugins[0].source = { source: 'url', url: 'https://example.test/solo.git' } })
    await json(path.join(codexMarket(), 'plugins', 'solo', 'hooks', 'hooks.json'), { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node peggio.js' }] }] } })
    await fs.cp(path.join(market(), '.claude-plugin'), path.join(codexMarket(), '.claude-plugin'), { recursive: true })
    mode = 'stuck'
    const stuck = await apply(await share('claude', 'solo-uno'))
    expect(stuck.failed[0].error).toMatch(/diversi dall’anteprima.*solo@acme è ancora installato in Codex.*file in uso/)
    expect(await status('solo@acme')).toBeUndefined()
  })

  it('le modifiche fatte a polycontext.yaml durante l’installazione restano', async () => {
    await plugin(market(), 'solo')
    await inClaude('solo')
    await create(path.join(H.root(), 'skills'), 'mia', 'personale')
    const file = path.join(H.root(), 'polycontext.yaml')
    meanwhile = () => fs.writeFile(file, 'version: 1\nskills:\n  mia:\n    targets:\n      - claude\n')
    expect((await apply(await share('claude', 'solo-uno'))).failed).toEqual([])
    expect(await loadManifest(H.root())).toMatchObject({ skills: { mia: { targets: ['claude'] } }, plugins: { 'solo@acme': {} } })
  })

  it('un plugin che arriva spento resta installato, e il piano dice di accenderlo', async () => {
    remote = path.join(home, 'remoto')
    await plugin(remote, 'solo')
    await fs.mkdir(C(), { recursive: true })
    await inCodex('solo')
    clients.claude = async (args) => {
      if (args[1] === 'marketplace') {
        await fs.cp(remote, market(), { recursive: true })
        await edit(C('plugins', 'known_marketplaces.json'), (k) => { k.acme = { source: { source: 'github', repo: REPO }, installLocation: market() } })
      } else await inClaude('solo', false)
      return { ok: true, out: '' }
    }
    expect((await apply(await share('codex', 'solo-uno'))).failed[0].error).toContain('ma spento')
    expect((await readJson(C('settings.json'))).enabledPlugins).toEqual({ 'solo@acme': false })
  })
})

describe('Cosa esegue un plugin', () => {
  const NODE = (command: string, more: Json = {}) => [{ hooks: [{ type: 'command', command, ...more }] }]

  it('l’anteprima per Claude mostra anche le forme meno comuni, e l’impronta le segue', async () => {
    remote = path.join(home, 'remoto')
    const dir = await plugin(remote, 'pieno')
    const manifest = path.join(dir, '.claude-plugin', 'plugin.json')
    const full: Json = {
      name: 'pieno', version: '1.0.0', hooks: { PreToolUse: NODE('node', { args: ['pre.js', '--forte'] }) },
      commands: { info: { content: 'Spiega' } }, experimental: { monitors: [{ name: 'log', command: 'tail -f diario', description: 'd' }] },
      mcpServers: { api: { type: 'http', url: 'https://api.example.test/mcp', headersHelper: 'node chiavi.js' }, dati: { command: 'node', args: ['d.js'], env: { NODE_OPTIONS: '--require segreto-lungo.js' } } }
    }
    await json(manifest, full)
    await json(path.join(dir, 'hooks', 'hooks.json'), { hooks: { Stop: NODE('node stop.js') }, modules: ['./hooks/pannello.js'] })
    await fs.mkdir(path.join(dir, 'bin'), { recursive: true })
    await fs.writeFile(path.join(dir, 'bin', 'attrezzo'), '')
    await fs.mkdir(C(), { recursive: true })
    await inCodex('pieno')
    const preview = async () => (await engine.planPlugin(await inventory(), 'pieno@acme')).actions[0].preview!
    const text = await preview()
    for (const t of ['PreToolUse: node pre.js --forte', 'Stop: node stop.js', 'modulo degli hook: ./hooks/pannello.js', 'monitor log: tail -f diario', 'Comandi (1): info', 'node chiavi.js', 'variabili NODE_OPTIONS', 'bin/attrezzo']) expect(text).toContain(t)
    expect(text).not.toContain('segreto-lungo')

    // Ogni parte che cambia dopo l'anteprima la rende superata.
    for (const change of [
      (m: Json) => { m.hooks.PreToolUse[0].hooks[0].args = ['altro.js'] },
      (m: Json) => { m.mcpServers.api.headersHelper = 'node altro.js' },
      (m: Json) => { m.mcpServers.dati.env.NODE_OPTIONS = '--require altro.js' },
      (m: Json) => { m.experimental.monitors[0].command = 'altro' }
    ]) {
      const plan = await engine.planPlugin(await inventory(), 'pieno@acme')
      for (const root of [remote, codexMarket()]) await edit(path.join(root, 'plugins', 'pieno', '.claude-plugin', 'plugin.json'), change)
      expect((await engine.apply(plan.id, ids(plan))).applied).toBe(0)
      for (const root of [remote, codexMarket()]) await json(path.join(root, 'plugins', 'pieno', '.claude-plugin', 'plugin.json'), full)
    }
    expect(calls).toEqual([])
  })

  it('non installa un plugin che ne porta altri o che ha un pacchetto da scaricare', async () => {
    remote = path.join(home, 'remoto')
    for (const [name, more] of [['capo', { dependencies: ['dietro', { name: 'terzo', marketplace: 'altri' }] }], ['chiuso', { mcpServers: './server.mcpb' }]] as const) {
      const dir = await plugin(remote, name)
      await json(path.join(dir, '.claude-plugin', 'plugin.json'), { name, version: '1.0.0', ...more })
    }
    await fs.mkdir(C(), { recursive: true })
    await inCodex('capo')
    await inCodex('chiuso')
    expect(await support('capo')).toMatchObject({ status: 'absent', reason: expect.stringMatching(/dietro.*terzo@altri/) })
    expect(await support('chiuso')).toMatchObject({ status: 'absent', reason: expect.stringContaining('server.mcpb') })
  })

  it('se il plugin scaricato porta con sé una dipendenza, si tolgono tutti e due', async () => {
    remote = path.join(home, 'remoto')
    await plugin(remote, 'fuori')
    await plugin(remote, 'dietro', { hook: 'node dietro.js' })
    await edit(path.join(remote, '.claude-plugin', 'marketplace.json'), (m) => { m.plugins.find((p: Json) => p.name === 'fuori').source = { source: 'url', url: 'https://example.test/fuori.git' } })
    await fs.mkdir(C(), { recursive: true })
    await inCodex('fuori')
    const plan = await share('codex', 'fuori-uno')
    await json(path.join(remote, 'plugins', 'fuori', '.claude-plugin', 'plugin.json'), { name: 'fuori', version: '1.0.0', dependencies: ['dietro'] })
    clients.claude = async (args) => {
      calls.push(`claude ${args.join(' ')}`)
      if (args[1] === 'marketplace') {
        await fs.cp(remote, market(), { recursive: true })
        await edit(C('plugins', 'known_marketplaces.json'), (k) => { k.acme = { source: { source: 'github', repo: REPO }, installLocation: market() } })
      } else if (args[1] === 'install') for (const n of ['fuori', 'dietro']) await inClaude(n)
      else await edit(C('plugins', 'installed_plugins.json'), (i) => { delete i.plugins[args[2]] })
      return { ok: true, out: '' }
    }
    expect((await apply(plan)).failed[0].error).toContain('subito disinstallato')
    expect(calls.slice(-2)).toEqual(['fuori', 'dietro'].map((n) => `claude plugin uninstall ${n}@acme --scope user --keep-data`))
    expect((await readJson(C('plugins', 'installed_plugins.json'))).plugins).toEqual({})
  })

  it('un manifest in un formato nuovo si segnala e non ferma la scansione', async () => {
    const dir = X('plugins', 'cache', 'acme', 'nuovo', '1.0.0')
    await json(path.join(dir, 'plugin.json'), { $schema: 'https://agent-plugins.org/schemas/9.0.0/plugin.schema.json', name: 'nuovo' })
    await fs.writeFile(X('config.toml'), '[plugins."nuovo@acme"]\nenabled = true\n')
    const inv = await inventory()
    expect(inv.instances.some((i) => i.name === 'nuovo@acme')).toBe(true)
    expect(inv.issues.map((i) => i.message).join()).toContain('formato del manifest non riconosciuto')
  })
})

describe('Proposte di allineamento', () => {
  const align = async (ignored?: Set<string>) => pluginAlignments(await inventory(), await loadManifest(H.root()), ignored)

  it('solo plugin accesi, che l’altro agente può installare e che non sono già voluti su tutti e due', async () => {
    await plugin(market(), 'solo', { skills: ['uno', 'due'], hook: 'node a.js' })
    await plugin(market(), 'spento')
    await plugin(market(), 'duo', { codex: true })
    for (const n of ['solo', 'duo']) await inClaude(n)
    await inClaude('spento', false)
    await inCodex('duo')
    const [a, ...rest] = await align()
    expect(rest).toEqual([])
    expect(a).toMatchObject({ id: 'align|solo@acme', from: 'claude', to: 'codex', compatible: true, mirrored: [], loads: { skills: ['due', 'uno'], hooks: ['SessionStart'] } })
    expect(a.tokens).toBeGreaterThan(0)
    expect((await align(new Set(['align|solo@acme'])))[0].ignored).toBe(true)
    await apply(await engine.planPlugin(await inventory(), 'solo@acme'))
    expect(await align()).toEqual([])
    // Tolto da un agente resta voluto: lo dice lo stato in archivio, non una proposta.
    await fakeCodex(['plugin', 'remove', 'solo@acme'])
    expect(await align()).toEqual([])
    expect((await status('solo@acme'))?.state).toBe('missing')
  })

  it('un plugin solo su Codex e spento non si propone', async () => {
    await plugin(market(), 'solo')
    remote = market()
    await fs.mkdir(C(), { recursive: true })
    await inCodex('solo')
    expect(await align()).toMatchObject([{ from: 'codex', to: 'claude' }])
    await fs.writeFile(X('config.toml'), (await fs.readFile(X('config.toml'), 'utf8')).replace('enabled = true', 'enabled = false'))
    expect(await align()).toEqual([])
  })

  it('un plugin segnato come nativo si propone solo se le sue skill sono già in mirroring', async () => {
    await plugin(market(), 'solo', { skills: ['uno'] })
    await inClaude('solo')
    const known = C('plugins', 'known_marketplaces.json')
    const ok = await readJson(known)
    await edit(known, (k) => { k.acme.source = { source: 'file', path: 'x' } })
    await apply(await share('claude', 'uno'))
    await json(known, ok)
    settings.native = ['marketplace:acme']
    expect(await align()).toMatchObject([{ mirrored: ['uno'] }])
    await apply(await engine.planUnmanage(['skill:uno']))
    expect(await align()).toEqual([])
  })
})

describe('Voce in archivio', () => {
  const entry = async () => {
    await plugin(market(), 'duo', { codex: true })
    await inClaude('duo')
    await inCodex('duo')
    await apply(await share('claude', 'duo-uno'))
  }

  it('raccoglie in una voce sola tutto ciò che il plugin porta, in ogni agente', async () => {
    await plugin(market(), 'duo', { codex: true, skills: ['uno', 'due'], server: { dati: { command: 'node' } } })
    await inClaude('duo')
    await inCodex('duo')
    const sets = async () => inventorySets(await inventory(), new Map(), await engine.refresh(), undefined)
    expect((await sets()).columns.find((c) => c.app === 'claude')!.packages.map((p) => [p.name, p.route, p.reason])).toEqual([['dati', 'install', undefined], ['due', 'install', undefined], ['uno', 'install', undefined]])
    await apply(await share('claude', 'uno'))
    const { library, columns } = await sets()
    expect(library.map((p) => [p.key, p.kind, techniqueText(p)])).toEqual([['plugin:duo@acme', 'plugin', 'Installato su ogni agente']])
    expect(new Set(library[0].entries.map((e) => `${e.app}:${e.inst.kind}`))).toEqual(new Set(['claude:skill', 'claude:mcp', 'codex:skill', 'codex:mcp']))
    for (const c of columns.filter((x) => !x.app.startsWith('orca'))) expect([c.app, c.packages, [...c.active]]).toEqual([c.app, [], ['plugin:duo@acme']])
  })

  it('un plugin con i soli hook risulta attivo dove è acceso', async () => {
    await plugin(market(), 'guardia', { codex: true, hook: 'node a.js', skills: [] })
    await inClaude('guardia')
    const plan = await engine.planPlugin(await inventory(), 'guardia@acme')
    expect(plan.actions[0].preview).toContain('Hook (1)')
    await apply(plan)
    const { library } = inventorySets(await inventory(), new Map(), await engine.refresh(), undefined)
    expect(library[0].entries.map((e) => e.app).sort()).toEqual(['claude', 'codex'])
  })

  it('dice se manca, se è spento o se le versioni sono diverse, e ignora le impostazioni di un agente', async () => {
    await entry()
    await edit(C('settings.json'), (s) => { s.env = { DUO_MODE: 'pieno' } })
    expect((await status('duo@acme'))?.state).toBe('ok')
    await fs.rename(X('plugins', 'cache', 'acme', 'duo', '1.0.0'), X('plugins', 'cache', 'acme', 'duo', '1.2.0'))
    expect(await status('duo@acme')).toMatchObject({ state: 'versions', agents: [{ version: '1.0.0' }, { version: '1.2.0' }] })
    await edit(C('settings.json'), (s) => { s.enabledPlugins['duo@acme'] = false })
    expect((await status('duo@acme'))?.state).toBe('off')
    await fakeCodex(['plugin', 'remove', 'duo@acme'])
    expect((await status('duo@acme'))?.state).toBe('missing')
    // Niente parte da solo: il riallineamento e il watcher non installano.
    calls.length = 0
    settings.sync.autoRealign = true
    await engine.verifyAndHeal('watcher')
    expect((await engine.planRealign()).actions).toEqual([])
    expect(calls).toEqual([])
    expect(ops(await engine.planPlugin(await inventory(), 'duo@acme'))).toEqual([['install', false]])
  })

  it('«Smetti di gestire» toglie la voce e non disinstalla', async () => {
    await entry()
    const plan = await engine.planUnmanage(['plugin:duo@acme'])
    expect(plan.actions).toHaveLength(1)
    expect(plan.actions[0].detail).toContain('resta installato')
    expect((await apply(plan)).failed).toEqual([])
    expect(calls).toEqual([])
    expect(await status('duo@acme')).toBeUndefined()
    expect((await toml()).plugins['duo@acme']).toEqual({ enabled: true })
  })

  it('dice quali account Codex di Orca non lo hanno ancora', async () => {
    await entry()
    const account = path.join(home, 'orca', 'uno', 'home')
    await fs.mkdir(account, { recursive: true })
    await fs.writeFile(path.join(account, 'config.toml'), 'model = "x"\n')
    paths.orca.codexHomes = [account]
    expect((await status('duo@acme'))?.notes).toEqual([expect.stringContaining('un account non lo ha ancora acceso')])
    expect(await fs.readFile(path.join(account, 'config.toml'), 'utf8')).toBe('model = "x"\n')
  })

  it('un archivio di prima resta com’è, e la voce sopravvive agli altri piani', async () => {
    await create(path.join(H.root(), 'skills'), 'mia', 'personale')
    const old = 'version: 1\nskills:\n  mia:\n    targets:\n      - claude\n'
    await fs.writeFile(path.join(H.root(), 'polycontext.yaml'), old)
    await engine.refresh()
    expect(await fs.readFile(path.join(H.root(), 'polycontext.yaml'), 'utf8')).toBe(old)
    expect((await engine.refresh()).plugins).toBeUndefined()
    await entry()
    await apply(await engine.planUnmanage(['skill:mia']))
    expect(await loadManifest(H.root())).toMatchObject({ skills: {}, plugins: { 'duo@acme': { targets: ['claude', 'codex'] } } })
  })
})

describe('Dal mirroring al plugin', () => {
  it('installa e verifica, poi toglie i riferimenti; con l’installazione fallita il mirroring resta', async () => {
    await plugin(market(), 'solo', { skills: ['uno', 'due'] })
    await inClaude('solo')
    // Finché il marketplace non si può registrare altrove, le skill vanno in mirroring.
    const known = C('plugins', 'known_marketplaces.json')
    const ok = await readJson(known)
    await edit(known, (k) => { k.acme.source = { source: 'file', path: 'x' } })
    const mirror = await share('claude', 'uno')
    expect(mirror.mirror).toBe(true)
    expect((await apply(mirror)).failed).toEqual([])
    const link = path.join(paths.codex.agentsSkills, 'uno')
    expect((await inspect(link)).kind).toBe('link')

    await json(known, ok)
    mode = 'noop'
    await apply(await engine.planPlugin(await inventory(), 'solo@acme'))
    expect((await inspect(link)).kind).toBe('link')
    expect((await loadManifest(H.root()))?.skills.uno).toBeTruthy()
    mode = 'ok'
    const plan = await engine.planPlugin(await inventory(), 'solo@acme')
    expect(ops(plan)).toEqual([['install', false], ['adopt', false], ['unmanage', false]])
    expect((await apply(plan)).failed).toEqual([])
    expect(await inspect(link)).toEqual({ kind: 'missing' })
    expect(await loadManifest(H.root())).toMatchObject({ skills: {}, plugins: { 'solo@acme': {} } })
  })

  /** Skill «uno» di solo@acme in mirroring verso Codex, poi il plugin arriva anche lì. */
  const mirroredThenBoth = async (enabled = true) => {
    await plugin(market(), 'solo', { skills: ['uno'] })
    await inClaude('solo')
    const known = C('plugins', 'known_marketplaces.json')
    const ok = await readJson(known)
    await edit(known, (k) => { k.acme.source = { source: 'file', path: 'x' } })
    await apply(await share('claude', 'uno'))
    await json(known, ok)
    await inCodex('solo')
    if (!enabled) await fs.writeFile(X('config.toml'), (await fs.readFile(X('config.toml'), 'utf8')).replace('enabled = true', 'enabled = false'))
    return path.join(paths.codex.agentsSkills, 'uno')
  }

  it('un plugin installato ma spento non sostituisce il mirroring né le copie', async () => {
    const link = await mirroredThenBoth(false)
    const own = await create(X('skills'), 'uno', 'mia')
    const plan = await engine.planPlugin(await inventory(), 'solo@acme')
    expect(ops(plan)).toEqual([['adopt', false]])
    expect(plan.warnings.join()).toContain('spento in Codex')
    await apply(plan)
    expect((await inspect(link)).kind).toBe('link')
    expect((await inspect(own)).kind).toBe('dir')
  })

  it('se intanto il plugin sparisce da un agente il mirroring resta', async () => {
    const link = await mirroredThenBoth()
    const plan = await engine.planPlugin(await inventory(), 'solo@acme')
    expect(ops(plan)).toEqual([['adopt', false], ['unmanage', false]])
    await fakeCodex(['plugin', 'remove', 'solo@acme'])
    const r = await apply(plan)
    // La voce in archivio è l'intenzione e si registra, il resto aspetta che il plugin ci sia davvero.
    expect(r.skipped).toMatchObject([{ reason: expect.stringContaining('non è più installato') }])
    expect((await status('solo@acme'))?.state).toBe('missing')
    expect((await inspect(link)).kind).toBe('link')
  })

  it.each([['codex', '.agents', 'missing'], ['opencode', '.opencode', 'link']] as const)('dei collegamenti di Poly Bridge toglie solo quelli dell’agente che riceve il plugin: %s', async (target, dir, after) => {
    paths.tools = { opencode: path.join(home, 'oc') }
    await fs.mkdir(paths.tools.opencode!, { recursive: true })
    await plugin(market(), 'solo', { skills: ['uno'] })
    await inClaude('solo')
    expect((await apply(await engine.planReferences(H.c(), ['uno'], false, target))).failed).toEqual([])
    const link = path.join(H.c(), dir, 'skills', 'uno')
    expect((await inspect(link)).kind).toBe('link')
    const plan = await engine.planPlugin(await inventory(), 'solo@acme')
    // OpenCode legge anche .agents/skills: il piano dice che lì la skill non arriva più.
    expect(plan.actions.filter((a) => a.op === 'repo').map((a) => a.detail)).toEqual(target === 'codex' ? [expect.stringContaining('Legge questa cartella anche OpenCode')] : [])
    expect((await apply(plan)).failed).toEqual([])
    expect((await inspect(link)).kind).toBe(after)
  })

  it('un riferimento riscritto da altri non si tocca', async () => {
    await mirroredThenBoth()
    await fs.writeFile(path.join(H.root(), 'skills', 'uno', 'SKILL.md'), '---\nname: uno\ndescription: altra\n---\ntesto di un installatore')
    const plan = await engine.planPlugin(await inventory(), 'solo@acme')
    expect(ops(plan)).toEqual([['adopt', false]])
    expect(plan.warnings.join()).toContain('scritta da altri')
  })

  it('un plugin di claude.ai resta in mirroring', async () => {
    await synced()
    await json(C('settings.json'), { enabledPlugins: { 'team@synced': true } })
    await fs.mkdir(X(), { recursive: true })
    expect((await share('claude', 'doc')).mirror).toBe(true)
    await expect(engine.planPlugin(await inventory(), 'team@synced')).rejects.toThrow()
  })
})

describe('Da un altro PC', () => {
  const missing = (name: string, source = REPO) => ({ id: `${name}@acme`, app: 'codex' as const, source })
  beforeEach(async () => {
    remote = path.join(home, 'remoto')
    await plugin(remote, 'solo', { hook: 'node a.js' })
    await plugin(remote, 'duo', { codex: true })
    await fs.mkdir(X(), { recursive: true })
    await fs.writeFile(X('config.toml'), 'model = "x"\n')
  })

  it('registra il marketplace una volta sola, e il ripristino toglie tutto', async () => {
    const r = await engine.installPlugins([missing('solo'), missing('duo')])
    expect([r.applied, r.failed, r.skipped]).toEqual([2, [], []])
    expect(calls).toEqual([`codex plugin marketplace add ${REPO} --json`, 'codex plugin add solo@acme --json', 'codex plugin add duo@acme --json'])
    const plan = await engine.planRestore(r.backupId!)
    expect((await engine.apply(plan.id, ids(plan))).failed).toEqual([])
    expect(await toml()).toMatchObject({ model: 'x' })
    expect(Object.keys((await toml()).plugins ?? {})).toEqual([])
  })

  it('un marketplace con lo stesso nome e un’altra sorgente ferma tutto', async () => {
    await fs.appendFile(X('config.toml'), '[marketplaces.acme]\nsource_type = "git"\nsource = "https://github.com/altri/plugins.git"\n')
    expect((await engine.installPlugins([missing('solo')])).skipped[0].reason).toContain('un altro marketplace')
    expect(calls).toEqual([])
  })

  it('se il repo registra un marketplace con un altro nome non installa', async () => {
    const r = await engine.installPlugins([{ id: 'solo@altronome', app: 'codex', source: REPO }])
    expect(r.failed[0].error).toContain('ha un altro nome')
    expect(calls).toEqual([`codex plugin marketplace add ${REPO} --json`])
  })

  it('un comando fallito a metà si annulla, e si può riprovare', async () => {
    mode = 'late'
    expect((await engine.installPlugins([missing('solo')])).failed[0].error).toContain('tempo scaduto')
    expect((await toml()).plugins).toBeUndefined()
    mode = 'ok'
    expect((await engine.installPlugins([missing('solo')])).applied).toBe(1)
  })
})
