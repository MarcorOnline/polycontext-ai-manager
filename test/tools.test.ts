import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { isToolApp, presentApps } from '@shared/types'
import { appBudget } from '@shared/budget'
import { parseJsonc } from '../src/main/core/fsutil'
import { parseMcpServersFile, parseOpenCodeMcp } from '../src/main/scanner/parsers'
import { cursorProjectSlug, scan } from '../src/main/scanner'
import type { ResolvedPaths } from '../src/main/paths/resolver'

async function skill(dir: string, name: string, desc: string) {
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${desc}\n---\ncorpo\n`)
}
async function write(file: string, text: string) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, text)
}

function fakePaths(home: string, tools: ResolvedPaths['tools']): ResolvedPaths {
  return {
    platform: process.platform,
    home,
    claude: { home: path.join(home, '.claude'), stateJson: path.join(home, '.claude.json'), desktopConfigs: [], desktopDataDirs: [] },
    codex: { home: path.join(home, '.codex'), agentsSkills: path.join(home, '.agents', 'skills') },
    orca: { claudeHomes: [], codexHomes: [] },
    machine: { claudeManaged: [], codex: [] },
    tools
  }
}

describe('parser degli altri strumenti', () => {
  it('JSONC: commenti, virgole finali, // dentro le stringhe', () => {
    const v = parseJsonc('{\n  // commento\n  "url": "https://x/y", /* blocco */\n  "a": [1, 2,],\n}') as Record<string, unknown>
    expect(v).toEqual({ url: 'https://x/y', a: [1, 2] })
    // Virgole e commenti dentro le stringhe restano; il BOM iniziale si toglie.
    expect(parseJsonc('\uFEFF{"t": "a, }", "c": "/* no */ // no",}')).toEqual({ t: 'a, }', c: '/* no */ // no' })
    expect(parseJsonc('{"q": "x\\"y", /* fine */ }')).toEqual({ q: 'x"y' })
  })

  it('OpenCode: forma 1 con enabled e forma 2 con servers e disabled', () => {
    const v1 = parseOpenCodeMcp({
      mcp: {
        loc: { type: 'local', command: ['npx', '-y', 'pkg'], environment: { KEY: '{env:KEY}' }, enabled: false },
        rem: { type: 'remote', url: 'https://r/mcp', headers: { Authorization: 'Bearer {env:TOK}' } }
      }
    })
    expect(v1.map((m) => [m.name, m.def.transport, m.def.command, m.def.args, m.enabled])).toEqual([
      ['loc', 'stdio', 'npx', ['-y', 'pkg'], false],
      ['rem', 'http', undefined, undefined, true]
    ])
    expect(v1[0].def.env).toEqual({ KEY: '{env:KEY}' })
    const v2 = parseOpenCodeMcp({ mcp: { servers: { s: { type: 'local', command: ['node', '-e', '0'], disabled: true } } } })
    expect(v2.map((m) => [m.name, m.def.command, m.enabled])).toEqual([['s', 'node', false]])
  })

  it('mcpServers: type local di Copilot e serverUrl di Antigravity; un file senza mcpServers non dà server', () => {
    const m = parseMcpServersFile({ mcpServers: { a: { type: 'local', command: 'node', args: ['x'] }, b: { serverUrl: 'https://b/mcp' } } })
    expect(m.map((x) => [x.name, x.def.transport, x.def.command ?? x.def.url])).toEqual([
      ['a', 'stdio', 'node'],
      ['b', 'http', 'https://b/mcp']
    ])
    expect(parseMcpServersFile({ model: 'x' })).toEqual([])
  })
})

describe('altri strumenti di coding, in sola lettura', () => {
  it('separa Orca dalle app standard e rimuove anche i server esclusi dalla sonda', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-tools-'))
    const paths = fakePaths(home, {})
    const profile = path.join(home, 'profiles', 'one', 'home')
    paths.orca.claudeHomes.push(profile)
    await fs.mkdir(paths.claude.home)
    await skill(path.join(profile, 'skills', 'personal'), 'personal', 'Orca')
    await write(paths.claude.stateJson, JSON.stringify({ mcpServers: { local: { command: 'node' } } }))
    const opts = { roots: [], excludeDirs: [], maxDepth: 0 }
    const orca = await scan({ ...opts, hiddenTools: ['claude', 'codex'] }, paths)
    expect(presentApps(orca.inventory)).toEqual(['orca-claude', 'orca-codex'])
    expect(orca.inventory.instances.map(i => i.name)).toEqual(['personal'])
    expect(orca.inventory.drift).toEqual([])
    expect(orca.mcpDefs.size).toBe(0)
    const standard = await scan({ ...opts, hiddenTools: ['orca'] }, paths)
    expect(standard.inventory.instances.map(i => i.name)).toEqual(['local'])
    const empty = await scan({ ...opts, hiddenTools: ['claude', 'codex', 'orca'] }, paths)
    expect(presentApps(empty.inventory)).toEqual([])
    expect(empty.inventory.instances).toEqual([])
  })

  it('senza strumenti installati non cambia nulla', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-tools-'))
    await skill(path.join(home, '.agents', 'skills', 'a'), 'a', 'A')
    const { inventory } = await scan({ roots: [], excludeDirs: [], maxDepth: 1 }, fakePaths(home, {}))
    expect(presentApps(inventory)).toEqual(['claude', 'codex', 'orca-claude', 'orca-codex'])
    expect(inventory.locations.find((l) => l.id === 'user:agents:skills')?.consumers).toEqual(['codex', 'orca-codex'])
  })

  it('uno strumento nascosto dall’utente conta come non installato, gli altri restano', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-tools-'))
    const tools = { opencode: path.join(home, '.config', 'opencode'), cursor: path.join(home, '.cursor'), copilot: path.join(home, '.copilot'), antigravity: path.join(home, '.gemini') }
    await skill(path.join(home, '.agents', 'skills', 'a'), 'a', 'A')
    await skill(path.join(home, '.cursor', 'skills', 'cur'), 'cur', 'solo Cursor')
    await skill(path.join(home, '.copilot', 'skills', 'cop'), 'cop', 'solo Copilot')
    await fs.mkdir(path.join(home, 'repos', 'solo-cursor', '.cursor'), { recursive: true })
    const paths = fakePaths(home, tools)
    const opts = { roots: [path.join(home, 'repos')], excludeDirs: [], maxDepth: 1 }

    const { inventory: some } = await scan({ ...opts, hiddenTools: ['opencode', 'cursor', 'antigravity'] }, paths)
    expect(presentApps(some)).toEqual(['claude', 'codex', 'orca-claude', 'orca-codex', 'copilot'])
    expect(some.locations.find((l) => l.id === 'user:agents:skills')?.consumers).toEqual(['codex', 'orca-codex', 'copilot'])
    expect(some.instances.map((i) => i.name).sort()).toEqual(['a', 'cop'])
    expect(some.projects).toEqual([])

    const { inventory: solo } = await scan({ ...opts, hiddenTools: ['claude', 'codex', 'orca', 'cursor', 'opencode', 'antigravity'] }, paths)
    expect(presentApps(solo)).toEqual(['copilot'])
    expect(solo.instances.map(i => i.name).sort()).toEqual(['a', 'cop'])
    expect(solo.locations.every(l => l.consumers.join() === 'copilot')).toBe(true)

    // Tutti nascosti: lo stesso inventario di un computer senza strumenti.
    const { inventory: none } = await scan({ ...opts, hiddenTools: ['opencode', 'cursor', 'copilot', 'antigravity'] }, paths)
    const { inventory: clean } = await scan(opts, fakePaths(home, {}))
    expect(none.locations).toEqual(clean.locations)
    expect(none.entities).toEqual(clean.entities)
    // I percorsi risolti non cambiano: le cartelle nascoste restano fra quelle protette dalle scritture.
    expect(paths.tools).toEqual(tools)
  })

  it('consumatori, cartelle proprie, conto per nome e progetto', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-tools-'))
    const oc = path.join(home, '.config', 'opencode')
    const tools = { opencode: oc, cursor: path.join(home, '.cursor'), copilot: path.join(home, '.copilot'), antigravity: path.join(home, '.gemini') }

    // Stessa skill in ~/.agents e ~/.claude, con descrizioni diverse: Codex la vede una volta, Claude una, OpenCode una (vince .agents).
    await skill(path.join(home, '.agents', 'skills', 'shared'), 'shared', 'dalla cartella agents, più lunga')
    await skill(path.join(home, '.claude', 'skills', 'shared'), 'shared', 'claude')
    // Spenta per Claude con skillOverrides: OpenCode la carica lo stesso.
    await skill(path.join(home, '.claude', 'skills', 'solo-claude'), 'solo-claude', 'spenta per Claude')
    await write(path.join(home, '.claude', 'settings.json'), JSON.stringify({ skillOverrides: { 'solo-claude': 'off' } }))
    await write(path.join(home, '.claude', 'CLAUDE.md'), '# istruzioni Claude')
    await skill(path.join(home, '.codex', 'skills', 'codex-own'), 'codex-own', 'codex')
    await skill(path.join(home, '.codex', 'skills', '.system', 'bundled'), 'bundled', 'inclusa con Codex')

    await skill(path.join(oc, 'skills', 'oc-own'), 'oc-own', 'opencode')
    await write(path.join(oc, 'opencode.jsonc'), '{\n  // server\n  "mcp": { "oc-mcp": { "type": "local", "command": ["node", "x.js"], "enabled": false }, },\n}')
    // OpenCode non legge più config.json: un server scritto solo lì non è caricato.
    await write(path.join(oc, 'config.json'), JSON.stringify({ mcp: { 'oc-old': { type: 'local', command: ['node', 'old.js'] } } }))
    // Cursor non guarda disabled nel file: cur-off si carica lo stesso.
    await write(path.join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { 'cur-mcp': { command: 'node' }, 'cur-off': { command: 'node', disabled: true } } }))
    await write(path.join(home, '.copilot', 'mcp-config.json'), JSON.stringify({ mcpServers: { 'cop-mcp': { type: 'local', command: 'node' } } }))
    await write(path.join(home, '.copilot', 'copilot-instructions.md'), 'istruzioni copilot')
    await write(path.join(home, '.gemini', 'config', 'mcp_config.json'), '')
    await write(path.join(home, '.gemini', 'GEMINI.md'), 'istruzioni gemini')

    const repo = path.join(home, 'repos', 'p')
    await fs.mkdir(path.join(repo, '.git'), { recursive: true })
    await write(path.join(repo, 'CLAUDE.md'), 'claude del progetto')
    await write(path.join(repo, 'CLAUDE.local.md'), 'locale')
    await skill(path.join(repo, '.opencode', 'skills', 'shared'), 'shared', 'versione opencode del progetto')
    await skill(path.join(repo, '.github', 'skills', 'gh'), 'gh', 'copilot')
    await write(path.join(repo, '.mcp.json'), JSON.stringify({ mcpServers: { proj: { command: 'node' } } }))
    await write(path.join(repo, 'opencode.json'), JSON.stringify({ mcp: { servers: { 'oc-proj': { type: 'remote', url: 'https://p/mcp' } } } }))
    // Una cartella con il solo .cursor diventa un progetto perché Cursor è installato.
    await fs.mkdir(path.join(home, 'repos', 'solo-cursor', '.cursor'), { recursive: true })
    // Nel progetto p, Cursor spegne cur-mcp (utente) e cur-proj-off (del progetto); cur-proj resta acceso.
    await write(path.join(repo, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { 'cur-proj': { url: 'https://c/mcp' }, 'cur-proj-off': { command: 'node' } } }))
    await write(path.join(home, '.cursor', 'projects', cursorProjectSlug(repo), 'mcp-disabled.json'), JSON.stringify(['cur-mcp', 'cur-proj-off']))

    const phases: string[] = []
    const { inventory: inv } = await scan({ roots: [path.join(home, 'repos')], excludeDirs: [], maxDepth: 2, onPhase: (p) => phases.push(p.step) }, fakePaths(home, tools))
    expect(phases).toEqual(['claude', 'codex', 'tools', 'projects'])
    expect(presentApps(inv)).toEqual(['claude', 'codex', 'orca-claude', 'orca-codex', 'opencode', 'cursor', 'copilot', 'antigravity'])
    expect(inv.issues).toEqual([])
    expect(inv.projects.map((p) => p.name).sort()).toEqual(['p', 'solo-cursor'])

    const cons = (id: string) => inv.locations.find((l) => l.id === id)?.consumers
    expect(cons('user:agents:skills')).toEqual(['codex', 'orca-codex', 'opencode', 'cursor', 'copilot', 'antigravity'])
    expect(cons(`user:claude:skills:${path.join(home, '.claude')}`)).toEqual(['claude', 'opencode', 'cursor'])
    expect(cons(`user:codex:skills:${path.join(home, '.codex')}`)).toEqual(['codex', 'cursor'])
    // Senza AGENTS.md globale di OpenCode, ~/.claude/CLAUDE.md vale anche per OpenCode.
    expect(cons(`user:claude:${path.join(home, '.claude')}`)).toEqual(['claude', 'opencode'])
    // Le cartelle proprie degli strumenti nella home sono in sola lettura.
    const own = inv.locations.filter((l) => l.level === 'user' && l.consumers.length === 1 && isToolApp(l.consumers[0]))
    expect(own.length).toBeGreaterThan(8)
    expect(own.every((l) => l.readonly)).toBe(true)

    const names = (app: Parameters<typeof appBudget>[2], kind: string, project?: string) =>
      appBudget(inv, new Map(), app, project)
        .items.filter((x) => x.inst.kind === kind)
        .map((x) => x.inst.name)
        .sort()

    // OpenCode a livello utente: shared una volta (da .agents), solo-claude acceso, niente skill incluse con Codex.
    const oc0 = appBudget(inv, new Map(), 'opencode')
    expect(names('opencode', 'skill')).toEqual(['oc-own', 'shared', 'solo-claude'])
    expect(oc0.items.find((x) => x.inst.name === 'shared')?.inst.path).toContain('.agents')
    expect(oc0.doubleLoaded).toEqual([])
    expect(names('opencode', 'mcp')).toEqual([])
    expect(inv.instances.filter((i) => i.name === 'oc-old')).toEqual([])
    expect(names('opencode', 'instructions')).toEqual(['CLAUDE.md'])
    // Claude: solo-claude resta spenta, shared una volta da ~/.claude.
    expect(names('claude', 'skill')).toEqual(['shared'])
    expect(names('cursor', 'skill')).toEqual(['codex-own', 'shared', 'solo-claude'])
    expect(names('cursor', 'mcp')).toEqual(['cur-mcp', 'cur-off'])
    expect(names('cursor', 'mcp', repo)).toEqual(['cur-off', 'cur-proj'])
    expect(cursorProjectSlug('C:\\Users\\x\\Mio Prog.v2_a')).toBe('C-Users-x-Mio-Prog-v2-a')
    expect(cursorProjectSlug('/Users/x/proj')).toBe('Users-x-proj')
    expect(names('copilot', 'mcp')).toEqual(['cop-mcp'])
    expect(names('copilot', 'instructions')).toEqual(['copilot-instructions.md'])
    expect(names('antigravity', 'skill')).toEqual(['shared'])
    expect(names('antigravity', 'instructions')).toEqual(['GEMINI.md'])

    // Nel progetto: la shared di .opencode vince su .agents, il CLAUDE.md alla radice vale per Copilot e OpenCode (manca AGENTS.md),
    // CLAUDE.local.md anche per Cursor, .mcp.json anche per Copilot.
    const ocp = appBudget(inv, new Map(), 'opencode', repo)
    expect(ocp.items.find((x) => x.inst.name === 'shared')?.inst.path).toContain('.opencode')
    expect(names('opencode', 'mcp', repo)).toEqual(['oc-proj'])
    expect(names('opencode', 'instructions', repo)).toEqual(['CLAUDE.md', 'CLAUDE.md'])
    expect(names('copilot', 'skill', repo)).toEqual(['gh', 'shared'])
    expect(names('copilot', 'mcp', repo)).toEqual(['cop-mcp', 'proj'])
    expect(names('copilot', 'instructions', repo)).toEqual(['CLAUDE.md', 'copilot-instructions.md'])
    expect(names('claude', 'instructions', repo)).toEqual(['CLAUDE.local.md', 'CLAUDE.md', 'CLAUDE.md'])
    // Claude conta ancora la shared due volte nel progetto? No: .opencode non è una sua cartella.
    expect(appBudget(inv, new Map(), 'claude', repo).doubleLoaded).toEqual([])
  })

  it('Copilot CLI preferisce il progetto alla home e .mcp.json a .github/mcp.json', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-tools-'))
    const copilot = path.join(home, '.copilot')
    const repo = path.join(home, 'repo')
    await skill(path.join(copilot, 'skills', 'shared'), 'shared', 'utente')
    await skill(path.join(repo, '.agents', 'skills', 'shared'), 'shared', 'progetto')
    const server = (name: string) => JSON.stringify({ mcpServers: { [name]: { command: 'node' } } })
    await write(path.join(copilot, 'mcp-config.json'), server('common'))
    await write(path.join(repo, '.github', 'mcp.json'), server('fallback'))
    await fs.mkdir(path.join(repo, '.git'))
    const items = async () => {
      const { inventory } = await scan({ roots: [repo], excludeDirs: [], maxDepth: 0 }, fakePaths(home, { copilot }))
      return appBudget(inventory, new Map(), 'copilot', repo).items
    }
    expect((await items()).map(i => i.inst.name).sort()).toEqual(['common', 'fallback', 'shared'])
    await write(path.join(repo, '.mcp.json'), server('common'))
    const selected = await items()
    expect(selected.map(i => i.inst.name).sort()).toEqual(['common', 'shared'])
    expect(selected.every(i => i.loc.level === 'project')).toBe(true)
  })

  it('Copilot CLI: enabled: false non spegne, disabled e disabledMcpServers sì, anche per il .mcp.json condiviso', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-tools-'))
    const copilot = path.join(home, '.copilot')
    const repo = path.join(home, 'repo')
    const servers = (m: Record<string, object>) => JSON.stringify({ mcpServers: Object.fromEntries(Object.entries(m).map(([n, e]) => [n, { command: 'node', args: [n], ...e }])) })
    await write(path.join(copilot, 'mcp-config.json'), servers({ acceso: { enabled: false }, spento: { disabled: true }, ovunque: {} }))
    // Il file ammette i commenti.
    await write(path.join(copilot, 'settings.json'), '{\n  // spenti ovunque\n  "disabledMcpServers": ["ovunque", 7]\n}')
    await write(path.join(repo, '.mcp.json'), servers({ comune: {}, locale: {} }))
    await fs.mkdir(path.join(repo, '.git'))
    const inventory = async () => (await scan({ roots: [repo], excludeDirs: [], maxDepth: 0 }, fakePaths(home, { copilot }))).inventory
    const state = (inv: Awaited<ReturnType<typeof inventory>>, app: 'copilot' | 'claude') =>
      Object.fromEntries(inv.instances.filter((i) => i.kind === 'mcp' && inv.locations.find((l) => l.id === i.locationId)!.consumers.includes(app)).map((i) => [i.name, i.enabled]))

    let inv = await inventory()
    expect(state(inv, 'copilot')).toEqual({ acceso: true, spento: false, ovunque: false, comune: true, locale: true })
    // Nessuna differenza fra i client: il file condiviso resta una posizione sola.
    expect(inv.locations.filter((l) => l.path === path.join(repo, '.mcp.json'))).toHaveLength(1)

    await write(path.join(repo, '.github', 'copilot', 'settings.json'), JSON.stringify({ disabledMcpServers: ['locale'] }))
    inv = await inventory()
    expect(state(inv, 'copilot')).toEqual({ acceso: true, spento: false, ovunque: false, comune: true, locale: false })
    // Lo spegnimento di Copilot non tocca Claude, che legge lo stesso file.
    expect(state(inv, 'claude')).toEqual({ comune: true, locale: true })
    expect(inv.projects[0].overrides).toContainEqual({ apps: ['copilot'], kind: 'mcp', name: 'locale', value: 'off', file: path.join(repo, '.github', 'copilot', 'settings.json') })
    expect(appBudget(inv, new Map(), 'copilot', repo).items.map((i) => i.inst.name).sort()).toEqual(['acceso', 'comune'])
  })

  it('Antigravity sceglie una copia per nome nelle cinque cartelle e preferisce il server utente', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-tools-'))
    const antigravity = path.join(home, '.gemini')
    const repo = path.join(home, 'repo')
    const dirs = [
      path.join(antigravity, 'skills'),
      path.join(repo, '.agent/skills'),
      path.join(repo, '.agents/skills'),
      path.join(antigravity, 'config/skills'),
      path.join(home, '.agents/skills')
    ]
    for (const [i, dir] of dirs.entries()) {
      await skill(path.join(dir, 's' + i), 's' + i, 'original')
      if (i) await skill(path.join(dir, 's' + (i - 1)), 's' + (i - 1), 'duplicate')
    }
    await write(path.join(antigravity, 'config/mcp_config.json'), JSON.stringify({ mcpServers: { common: { command: 'user' } } }))
    await write(path.join(repo, '.agents/mcp_config.json'), JSON.stringify({ mcpServers: { common: { command: 'repo' }, local: { command: 'repo' } } }))
    const legacy = path.join(home, 'legacy')
    await skill(path.join(legacy, '.agent/skills/only'), 'only', 'legacy')
    const { inventory } = await scan({ roots: [repo, legacy], excludeDirs: [], maxDepth: 0 }, fakePaths(home, { antigravity }))
    expect(inventory.projects.map(p => p.path)).toContain(legacy)
    const { items } = appBudget(inventory, new Map(), 'antigravity', repo)
    expect(dirs.map((_, i) => items.find(x => x.inst.name === 's' + i)?.loc.path)).toEqual(dirs)
    expect(items).toHaveLength(7)
    expect(items.find(i => i.inst.name === 'common')?.loc.level).toBe('user')
    expect(items.find(i => i.inst.name === 'local')?.loc.level).toBe('project')
  })

  it('Antigravity conta solo i server attivi nel formato scritto da agy', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-tools-'))
    const antigravity = path.join(home, '.gemini')
    await write(path.join(antigravity, 'config', 'mcp_config.json'), JSON.stringify({ mcpServers: {
      local: { command: 'node', args: ['--version'] },
      remote: { serverUrl: 'https://example.invalid/mcp', disabled: true }
    } }))
    const { inventory } = await scan({ roots: [], excludeDirs: [], maxDepth: 0 }, fakePaths(home, { antigravity }))
    expect(inventory.instances.find(i => i.name === 'remote')?.enabled).toBe(false)
    expect(appBudget(inventory, new Map(), 'antigravity').items.map(i => i.inst.name)).toEqual(['local'])
  })

  it('Cursor sceglie la prima cartella per nome in ciascun livello', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-tools-'))
    const repo = path.join(home, 'repo')
    const dirs = ['.cursor', '.claude', '.codex', '.agents']
    for (const root of [home, repo]) {
      for (const [i, name] of ['a', 'b', 'c', 'd'].entries()) {
        for (const dir of dirs.slice(i)) await skill(path.join(root, dir, 'skills', name), name, dir)
      }
    }
    const { inventory } = await scan({ roots: [repo], excludeDirs: [], maxDepth: 0 }, fakePaths(home, { cursor: path.join(home, '.cursor') }))
    const budget = appBudget(inventory, new Map(), 'cursor', repo)
    expect(budget.items.filter(x => x.loc.level === 'project').map(x => x.inst.description)).toEqual(dirs)
    expect(budget.items.filter(x => x.loc.level === 'user').map(x => x.inst.description)).toEqual(dirs)
    expect(budget.doubleLoaded.sort()).toEqual(['a', 'b', 'c', 'd'])
    expect(appBudget(inventory, new Map(), 'cursor').items.map(x => x.inst.description)).toEqual(dirs)
  })

  it('Cursor aggiunge la skill del plugin Claude attivo alle copie utente e progetto, senza importare MCP o altre skill', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-tools-'))
    const repo = path.join(home, 'repo')
    const claude = path.join(home, '.claude')
    const plugin = path.join(claude, 'plugins/cache/example/kit/1')
    await skill(path.join(home, '.codex/skills/tdd'), 'tdd', 'utente')
    await skill(path.join(repo, '.cursor/skills/tdd'), 'tdd', 'progetto')
    await skill(path.join(plugin, 'skills/engineering/tdd'), 'tdd', 'plugin')
    await skill(path.join(plugin, 'skills/extra'), 'extra', 'solo Claude')
    await write(path.join(plugin, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'kit', skills: ['./skills/engineering/tdd'] }))
    await write(path.join(plugin, '.mcp.json'), JSON.stringify({ mcpServers: { server: { command: 'node' } } }))
    await write(path.join(claude, 'settings.json'), JSON.stringify({ enabledPlugins: { 'kit@example': true, off: false } }))
    await write(path.join(claude, 'plugins/installed_plugins.json'), JSON.stringify({ plugins: {
      'kit@example': [{ scope: 'user', installPath: plugin }],
      off: [{ scope: 'user', installPath: path.join(home, 'off') }],
      missing: [{ scope: 'user', installPath: path.join(home, 'missing') }]
    } }))
    for (const id of ['off', 'missing']) await skill(path.join(home, id, 'skills', id), id, id)
    const { inventory } = await scan({ roots: [repo], excludeDirs: [], maxDepth: 0 }, fakePaths(home, { cursor: path.join(home, '.cursor') }))
    const budget = appBudget(inventory, new Map(), 'cursor', repo)
    expect(budget.items.map(x => x.inst.description).sort()).toEqual(['plugin', 'progetto', 'utente'])
    expect(budget.byKind.skill.count).toBe(3)
    expect(budget.doubleLoaded).toEqual(['tdd'])
    expect(budget.total.openai).toBe(budget.items.reduce((n, x) => n + x.inst.weight!.openai, 0))
    expect(inventory.instances.filter(i => i.name === 'tdd')).toHaveLength(3)
    expect(appBudget(inventory, new Map(), 'claude').items.map(x => x.inst.name).sort()).toEqual(['extra', 'missing', 'server', 'tdd'])
    expect(appBudget(inventory, new Map(), 'codex').items.map(x => x.inst.description)).toEqual(['utente'])
  })

  it('Cursor rispetta la sostituzione del plugin per repo e la disattivazione locale', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-tools-'))
    const repos = ['p', 'q', 'r'].map(r => path.join(home, r))
    const claude = path.join(home, '.claude')
    const base = path.join(claude, 'plugins/cache/kit/1')
    const other = path.join(claude, 'plugins/cache/kit/2')
    await skill(path.join(base, 'skills/one'), 'one', 'utente')
    await skill(path.join(other, 'skills/two'), 'two', 'progetto')
    await write(path.join(claude, 'plugins/installed_plugins.json'), JSON.stringify({ plugins: { kit: [
      { scope: 'user', installPath: base }, { scope: 'local', projectPath: repos[0], installPath: other }
    ] } }))
    const settings = JSON.stringify({ enabledPlugins: { kit: true } })
    await write(path.join(claude, 'settings.json'), settings)
    for (const repo of repos) await write(path.join(repo, '.claude/settings.json'), settings)
    await write(path.join(repos[1], '.claude/settings.local.json'), JSON.stringify({ enabledPlugins: { kit: false } }))
    const { inventory } = await scan({ roots: repos, excludeDirs: [], maxDepth: 0 }, fakePaths(home, { cursor: path.join(home, '.cursor') }))
    const names = (repo?: string) => appBudget(inventory, new Map(), 'cursor', repo).items.map(x => x.inst.name)
    expect(names()).toEqual(['one'])
    expect(repos.map(names)).toEqual([['two'], [], ['one']])
  })

  it('Cursor conta ciascun plugin locale in sola lettura, esclude cache e percorsi esterni e deduplica i link', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-tools-'))
    const cursor = path.join(home, '.cursor')
    const local = path.join(cursor, 'plugins/local')
    const kit = path.join(local, 'kit')
    await skill(path.join(kit, 'custom/a'), 'tdd', 'prima')
    await skill(path.join(kit, 'skills/ignored'), 'ignored', 'ignora')
    await skill(path.join(home, 'external'), 'external', 'fuori')
    await fs.symlink(path.join(home, 'external'), path.join(kit, 'custom/b'), 'junction')
    await fs.symlink(kit, path.join(local, 'alias'), 'junction')
    await write(path.join(kit, '.cursor-plugin/plugin.json'), JSON.stringify({ name: 'kit', skills: ['./custom/a/SKILL.md', './custom/b', '../../../external'] }))
    await write(path.join(local, 'other/plugin.json'), JSON.stringify({ name: 'other' }))
    await skill(path.join(local, 'other/skills/tdd'), 'tdd', 'seconda')
    await skill(path.join(cursor, 'plugins/cache/old/skills/old'), 'old', 'cache')
    const { inventory } = await scan({ roots: [], excludeDirs: [], maxDepth: 0 }, fakePaths(home, { cursor }))
    const budget = appBudget(inventory, new Map(), 'cursor')
    expect(budget.items.map(x => x.inst.description).sort()).toEqual(['prima', 'seconda'])
    expect(budget.items.every(x => x.loc.readonly && x.loc.consumers.join() === 'cursor')).toBe(true)
    expect(appBudget(inventory, new Map(), 'claude').items).toHaveLength(0)
    expect(inventory.instances.some(i => i.name === 'external')).toBe(false)
  })

  it('Cursor conta una sola volta la stessa skill collegata nei due livelli', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-tools-'))
    const repo = path.join(home, 'repo')
    const cursor = path.join(home, '.cursor')
    await skill(path.join(cursor, 'skills', 'shared'), 'shared', 'originale')
    await fs.mkdir(path.join(repo, '.cursor'), { recursive: true })
    await fs.symlink(path.join(cursor, 'skills'), path.join(repo, '.cursor/skills'), 'junction')
    await skill(path.join(home, '.agents/skills/shared'), 'shared', 'precedenza inferiore')
    const { inventory } = await scan({ roots: [repo], excludeDirs: [], maxDepth: 0 }, fakePaths(home, { cursor }))
    const budget = appBudget(inventory, new Map(), 'cursor', repo)
    expect(budget.items.map(x => x.inst.description)).toEqual(['originale'])
    expect(budget.doubleLoaded).toEqual([])
  })

  it('Cursor legge insieme le istruzioni nella radice del progetto', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-tools-'))
    const repo = path.join(home, 'repo')
    const files = ['.cursorrules', 'AGENTS.md', 'CLAUDE.local.md', 'CLAUDE.md']
    await write(path.join(home, '.claude.json'), JSON.stringify({ projects: { [repo]: { mcpServers: { local: { command: 'node' } } } } }))
    for (const file of [...files, '.claude/CLAUDE.md', 'GEMINI.md']) await write(path.join(repo, file), file)
    const { inventory } = await scan({ roots: [repo], excludeDirs: [], maxDepth: 0 }, fakePaths(home, { cursor: path.join(home, '.cursor') }))
    expect(appBudget(inventory, new Map(), 'cursor', repo).items.map(x => x.inst.name).sort()).toEqual(files)
  })

  it('Cursor: spegnimenti per progetto trovati anche col percorso reale (progetto raggiunto da un link)', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-tools-'))
    const cursor = path.join(home, '.cursor')
    await write(path.join(cursor, 'mcp.json'), JSON.stringify({ mcpServers: { a: { command: 'node' }, b: { command: 'node' } } }))
    const real = path.join(home, 'real', 'p')
    await fs.mkdir(path.join(real, '.git'), { recursive: true })
    await write(path.join(real, '.cursor/mcp.json'), JSON.stringify({ mcpServers: { a: { command: 'project' } } }))
    await fs.symlink(path.join(home, 'real'), path.join(home, 'link'), 'junction')
    // Su macOS Cursor usa il percorso reale come cartella di lavoro.
    await write(path.join(cursor, 'projects', cursorProjectSlug(real), 'mcp-disabled.json'), JSON.stringify(['b']))
    const { inventory: inv } = await scan({ roots: [path.join(home, 'link')], excludeDirs: [], maxDepth: 2 }, fakePaths(home, { cursor }))
    const proj = inv.projects.find((p) => p.name === 'p')!
    expect((proj.overrides ?? []).filter((o) => o.apps.includes('cursor')).map((o) => [o.name, o.value])).toEqual([['b', 'off']])
    expect(appBudget(inv, new Map(), 'cursor', proj.path).items.map(x => [x.inst.name, x.loc.level])).toEqual([['a', 'project']])
  })

  it('AGENTS.md di progetto e AGENTS.md globale di OpenCode tolgono il ripiego su CLAUDE.md', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-tools-'))
    const oc = path.join(home, '.config', 'opencode')
    await write(path.join(oc, 'AGENTS.md'), 'globale opencode')
    await write(path.join(home, '.claude', 'CLAUDE.md'), 'claude')
    const repo = path.join(home, 'repos', 'p')
    await write(path.join(repo, 'AGENTS.md'), 'agents')
    await write(path.join(repo, 'CLAUDE.md'), 'claude progetto')
    const { inventory: inv } = await scan({ roots: [path.join(home, 'repos')], excludeDirs: [], maxDepth: 2 }, fakePaths(home, { opencode: oc }))
    const inst = appBudget(inv, new Map(), 'opencode', repo).items.filter((x) => x.inst.kind === 'instructions').map((x) => path.relative(home, x.inst.path).replace(/\\/g, '/'))
    expect(inst.sort()).toEqual(['.config/opencode/AGENTS.md', 'repos/p/AGENTS.md'])
  })
})
