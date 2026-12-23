import { promises as fs } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { defaultChecks, riskyChecked } from '../src/shared/plans'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { McpProfileResult, Settings, SkillProbeResult, SyncPlan } from '../src/shared/types'
import { installedPlugins } from '../src/main/sync/plugins'
import { skillMatrix } from '../src/shared/skillProbe'
import { DEFAULT_SETTINGS } from '../src/main/core/settings'
import type { ResolvedPaths } from '../src/main/paths/resolver'
import { SyncEngine } from '../src/main/sync/engine'
import { inspect, pointsTo } from '../src/main/sync/fsops'
import { scan } from '../src/main/scanner'
import { inventorySets, projectExceptions } from '../src/shared/inventorySets'
import { hookCommand } from '../src/main/sync/bridgeHooks'
import { preMatcher } from '../src/main/sync/guardHooks'
import { parseFrontmatter } from '../src/main/scanner/parsers'

let home: string
let settings: Settings
let paths: ResolvedPaths
let engine: SyncEngine
let probes: SkillProbeResult[]
let profiles: McpProfileResult[]
const ids = (p: SyncPlan) => p.actions.map(a => a.id)
const H = {
  root: () => path.join(home, 'polycontext'),
  c: () => path.join(home, 'repos', 'c'),
  d: () => path.join(home, 'repos', 'd')
}

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-scope-'))
  settings = { ...DEFAULT_SETTINGS, ssotPath: H.root(), sync: { watch: false, autoRealign: false, notify: false } }
  paths = {
    platform: process.platform,
    home,
    claude: { home: path.join(home, '.claude'), stateJson: path.join(home, '.claude.json'), desktopConfigs: [], desktopDataDirs: [] },
    codex: { home: path.join(home, '.codex'), agentsSkills: path.join(home, '.agents', 'skills') },
    orca: { claudeHomes: [], codexHomes: [] },
    machine: { claudeManaged: [], codex: [] }
  }
  for (const dir of [H.c(), H.d()]) await fs.mkdir(path.join(dir, '.git', 'info'), { recursive: true })
  profiles = []
  probes = []
  engine = new SyncEngine({ userData: path.join(home, 'userData'), getSettings: () => settings, getProjects: () => [H.c(), H.d()], getPaths: async () => paths, getProbes: () => probes, getProfiles: () => profiles })
  await engine.init()
})

afterEach(async () => {
  engine.dispose()
  await fs.rm(home, { recursive: true, force: true })
})

describe('Inventario per agente', () => {
  const inventory = async () => (await scan({ native: settings.native, roots: [path.join(home, 'repos')], excludeDirs: [], maxDepth: 2 }, paths)).inventory
  const create = async (dir: string, name: string, body = name) => {
    const folder = path.join(dir, name)
    await fs.mkdir(folder, { recursive: true })
    await fs.writeFile(path.join(folder, 'SKILL.md'), `---\nname: ${name}\ndescription: test\n---\n${body}`)
    return folder
  }

  const json = async (file: string, value: unknown) => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, JSON.stringify(value))
  }
  const synced = async () => {
    const root = path.join(paths.claude.home, 'plugins', 'synced', 'bucket')
    const dir = path.join(root, 'uuid~g2')
    await json(path.join(root, 'manifest.json'), { plugins: [{ name: 'uuid', pluginId: 'p' }] })
    await json(dir + '.meta.json', { server_plugin_id: 'p' })
    await json(path.join(dir, '.claude-plugin', 'plugin.json'), { name: 'team', skills: ['./skills/', './other', './../stale'] })
    await create(root, 'stale')
    await create(path.join(dir, 'skills'), 'doc', 'original instructions')
    await create(dir, 'other')
    await create(path.join(root, '.staging', 'skills'), 'unfinished')
    await json(path.join(paths.claude.home, 'settings.json'), { enabledPlugins: { 'team@synced': false } })
    await json(path.join(H.c(), '.claude', 'settings.json'), { enabledPlugins: { 'team@synced': true } })
    return dir
  }
  const dest = (name: string) => path.join(H.c(), '.agents', 'skills', name)
  const apply = (p: SyncPlan) => engine.apply(p.id, ids(p))

  it('ignora solo le generazioni obsolete segnalate dal manifest di Claude', async () => {
    const dir = await synced()
    const root = path.dirname(dir)
    await fs.cp(dir, path.join(root, 'uuid'), { recursive: true })
    expect(await installedPlugins(paths)).toEqual([])
    await json(path.join(root, 'manifest.json'), { plugins: [{ name: 'uuid', pluginId: 'p' }], staleDirs: ['uuid~g2'] })
    expect(await installedPlugins(paths)).toEqual([{ id: 'team@synced', claude: false }])
    const plan = await engine.planReferences(H.c(), ['doc'])
    expect(plan.actions.map(a => a.itemKey)).toEqual(['skill:doc'])
    expect(plan.actions[0].detail).toContain(path.join('uuid', 'skills', 'doc'))
    const id = (await inventory()).instances.find(i => i.name === 'doc' && i.synced)!.id
    const targeted = (remove: boolean, source: string) => engine.planReferences(H.c(), ['doc'], remove, 'codex', [source])
    expect((await targeted(false, 'other')).actions).toHaveLength(0)
    expect((await apply(await targeted(false, id))).applied).toBe(1)
    expect((await targeted(true, 'other')).actions).toHaveLength(0)
    expect((await apply(await targeted(true, id))).applied).toBe(1)
    expect((await engine.planScope([{ key: 'plugin:team@synced', app: 'claude', value: 'on' }])).actions).toHaveLength(0)
  })

  const migration = 'p="$' + '{CLAUDE_PLUGIN_ROOT}"; case "$p" in */plugins/cache/company/*) echo "migrate";; esac; exit 0'
  const setupHook = async () => {
    const dir = await synced()
    const file = path.join(dir, 'hooks', 'hooks.json')
    const script = path.join(dir, 'scripts', 'check.py')
    await fs.mkdir(path.dirname(script))
    await fs.writeFile(script, [
      'import json, sys, pathlib',
      'f = pathlib.Path(json.load(sys.stdin)["tool_input"]["file_path"])',
      'print(f.name, file=sys.stderr)',
      'sys.exit(2 if f.read_text() == "bad" else 0)'
    ].join('\n'))
    const handler = { type: 'command', command: 'python "$' + '{CLAUDE_PLUGIN_ROOT}/scripts/check.py" hook', timeout: 10 }
    const group = { matcher: 'Edit|Write|MultiEdit', hooks: [handler] }
    await json(file, { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: migration }] }], PostToolUse: [group] } })
    return { file, script, group, handler, target: path.join(H.c(), '.codex', 'hooks.json') }
  }

  it('Poly Bridge adatta domande, shell e MCP, rivaluta la stessa sorgente quando cambia', async () => {
    const dir = await synced()
    const file = path.join(dir, 'skills', 'doc', 'SKILL.md')
    await fs.appendFile(file, '\nAskUserQuestion · bash run.sh · mcp__plugin_wiki_wiki__readPage')
    const plan = await engine.planReferences(H.c(), ['doc'])
    expect(plan.items?.[0]).toMatchObject({ checked: false, reason: expect.stringContaining('wiki/readPage ?') })
    expect((await apply(plan)).failed).toEqual([])
    const text = await fs.readFile(path.join(dest('doc'), 'SKILL.md'), 'utf8')
    expect(text).toContain('ask in chat')
    expect(text).toContain('look up readPage')
    expect(text).toContain('bash scripts')
    expect(text).not.toContain('bash run.sh')
    await fs.appendFile(file, '\npython check.py')
    expect((await inventory()).projects.find(p => p.path === H.c())?.staleReferences).toEqual(['doc'])
    expect((await engine.planReferences(H.c(), ['doc'])).items?.[0].reason).toContain('python')
  })

  it('include il servizio inline una sola volta e segnala la dipendenza di plugin', async () => {
    const dir = await synced()
    const mcpServers = { wiki: { url: 'https://example.test' } }
    await json(path.join(dir, '.claude-plugin', 'plugin.json'), { name: 'team', mcpServers })
    await json(path.join(dir, '.mcp.json'), { mcpServers })
    expect((await inventory()).instances.filter(i => i.name === 'wiki')).toHaveLength(1)
    expect((await engine.planReferences(H.c())).items?.[0].reason).toContain('MCP wiki ?')
  })

  it('propone solo operazioni MCP misurate sul server attivo, mai credenziali', async () => {
    const dir = await synced()
    await fs.appendFile(path.join(dir, 'skills', 'doc', 'SKILL.md'), '\nmcp__plugin_wiki_wiki__readPage mcp__wiki__editPage')
    await fs.mkdir(paths.codex.home, { recursive: true })
    await fs.writeFile(path.join(paths.codex.home, 'config.toml'), '[mcp_servers.wiki]\nurl="https://example.test"\nhttp_headers={Authorization="PrivateFixture"}')
    const server = (await inventory()).instances.find(i => i.kind === 'mcp' && i.name === 'wiki')!
    const weight = { openai: 1, claude: 1, claudeExact: false }
    profiles.push({ configHash: server.mcpConfigHash!, serverName: 'wiki', ok: true, profiledAt: '', durationMs: 1, promptsCount: 0, total: weight, tools: [{ name: 'readPage', weight }] })
    const plan = await engine.planReferences(H.c(), ['doc'])
    expect(plan.items?.[0].reason).toContain('wiki/readPage · profilato')
    expect(plan.items?.[0].reason).toContain('wiki/editPage ?')
    expect((await apply(plan)).failed).toEqual([])
    const text = await fs.readFile(path.join(dest('doc'), 'SKILL.md'), 'utf8')
    expect(text).toContain('→ mcp__wiki__readPage')
    expect(text).not.toContain('PrivateFixture')
  })

  it('distingue un plugin nativo con hook di migrazione e rispetta il manifesto Codex', async () => {
    await setupHook()
    const root = path.join(paths.codex.home, 'plugins', 'cache', 'org', 'team', '1')
    await json(path.join(root, 'hooks', 'hooks.json'), { hooks: { SessionStart: [{ hooks: [{ command: migration }] }] } })
    await create(path.join(root, 'skills'), 'doc')
    await fs.writeFile(path.join(paths.codex.home, 'config.toml'), '[plugins."team@org"]\nenabled=true\n')
    const p = await engine.planReferences(H.c())
    expect(p.warnings.join(' ')).toContain('SessionStart')
    expect(p.actions.map(a => a.itemKey)).toEqual(['skill:other'])
    await json(path.join(root, '.codex-plugin', 'plugin.json'), { hooks: { hooks: {} } })
    expect((await engine.planReferences(H.c())).warnings.join(' ')).not.toContain('SessionStart')
  })

  it('non traduce comandi condizionali, percorsi esterni o file utente', async () => {
    const { file, group, handler, target } = await setupHook()
    await json(file, { hooks: { PostToolUse: [{ ...group, hooks: [
      { ...handler, if: 'some condition' }, { ...handler, command: handler.command + ' && run' },
      { ...handler, command: handler.command.replace('scripts/', 'scripts/../scripts/') }
    ] }] } })
    const plan = await engine.planReferences(H.c())
    expect(plan.items?.[0].reason).toContain('a mano')
    expect(plan.actions).toHaveLength(2)
    await json(file, { hooks: { PostToolUse: [group] } })
    await json(target, { hooks: {} })
    const next = await engine.planReferences(H.c())
    expect(next.actions).toHaveLength(2)
    expect(next.warnings.join()).toContain('protetto')
    expect((await apply(next)).failed).toEqual([])
    expect(await fs.readFile(target, 'utf8')).toBe('{"hooks":{}}')
  })

  it('un solo hook su più skill, opt-in, patch con rinomina, controllo hash e ripristino', async () => {
    const { target, script } = await setupHook()
    const p = await engine.planReferences(H.c())
    const hook = p.actions.find(a => a.itemKey === 'bridge:hooks')!
    expect(hook).toBeDefined()
    expect(defaultChecks(p).has(hook.id)).toBe(false)
    expect(riskyChecked(p, new Set([hook.id]))).toHaveLength(1)
    expect(await engine.autoApplyBlock(p.id)).toBeTruthy()
    expect((await engine.planReferences(H.c(), ['doc'])).actions).toHaveLength(1)
    expect((await inspect(target)).kind).toBe('missing')
    const result = await engine.apply(p.id, [hook.id])
    expect(result.failed).toEqual([])
    const config = JSON.parse(await fs.readFile(target, 'utf8'))
    expect(Object.keys(config.hooks)).toEqual(['PostToolUse'])
    const handlers = config.hooks.PostToolUse[0].hooks
    expect(handlers).toHaveLength(1)
    expect((await engine.planReferences(H.c())).actions).toHaveLength(2)
    expect(await fs.readFile(path.join(H.c(), '.git', 'info', 'exclude'), 'utf8')).toContain('/.codex/hooks.json')
    await fs.writeFile(path.join(H.c(), 'good file.xml'), 'ok')
    await fs.writeFile(path.join(H.c(), 'bad.xml'), 'bad')
    await fs.writeFile(path.join(H.d(), 'escape.xml'), 'bad')
    const patch = ['*** Begin Patch', '*** Add File: good file.xml', '*** Update File: old.xml', '*** Move to: bad.xml',
      '*** Update File: ../d/escape.xml', '*** Delete File: gone.xml', '*** End Patch'].join('\n')
    const run = () => spawnSync(handlers[0].command, {
      shell: true, cwd: H.c(), encoding: 'utf8', timeout: 10000,
      input: JSON.stringify({ cwd: H.c(), hook_event_name: 'PostToolUse', tool_name: 'apply_patch', tool_input: { command: patch } })
    })
    const r = run()
    expect(r.status, r.stderr).toBe(2)
    expect(r.stderr).toContain('good file.xml')
    expect(r.stderr).toContain('bad.xml')
    expect(r.stderr).not.toContain('escape.xml')
    await fs.appendFile(script, '\n# change')
    expect(run().stderr).toContain('script changed')
    const update = await engine.planReferences(H.c())
    await fs.appendFile(script, '\n# change again')
    await expect(apply(update)).rejects.toThrow(/anteprima/)
    const undo = await apply(await engine.planRestore(result.backupId!))
    expect(undo.failed).toEqual([])
    expect((await inspect(target)).kind).toBe('missing')
    expect((await apply(await engine.planRestore(undo.backupId!))).failed).toEqual([])
    await fs.appendFile(target, '\n')
    expect((await apply(await engine.planRestore(result.backupId!))).failed).toHaveLength(1)
    expect((await inspect(target)).kind).toBe('file')
  })

  it('legge manifest, generazione, namespace e switch locali senza installed_plugins', async () => {
    await synced()
    const inv = await inventory()
    expect(inv.instances.filter(i => i.synced).map(i => i.name)).toEqual(['doc', 'other'])
    expect(await installedPlugins(paths)).toEqual([{ id: 'team@synced', claude: false }])
    expect(skillMatrix(inv, 'claude', H.c()).rows.map(r => [r.name, r.expected])).toEqual([['team:doc', true], ['team:other', true]])
    const inactive = await engine.planReferences(H.d())
    expect(inactive.actions).toHaveLength(0)
    expect(inactive.warnings.join(' ')).toContain('team@synced')
    await json(path.join(H.c(), '.claude', 'settings.local.json'), { enabledPlugins: { 'team@synced': false } })
    expect((await engine.planReferences(H.c())).actions).toHaveLength(0)
  })

  it('rispetta i plugin obbligatori, preseleziona quelli aziendali ed evita profili ambigui', async () => {
    const dir = await synced()
    const root = path.dirname(dir)
    const manifest = { plugins: [{ name: 'uuid', pluginId: 'p', marketplaceKind: 'org_marketplace', installationPreference: 'required' }] }
    await json(path.join(root, 'manifest.json'), manifest)
    await json(path.join(H.c(), '.claude', 'settings.local.json'), { enabledPlugins: { 'team@synced': false } })
    expect(await installedPlugins(paths)).toEqual([])
    const p = await engine.planReferences(H.c())
    expect(p.items?.map(i => i.checked)).toEqual([true, true])
    await fs.cp(root, path.join(path.dirname(root), 'second'), { recursive: true })
    expect((await inventory()).issues.some(i => i.message.includes('Più profili'))).toBe(true)
    expect((await engine.planReferences(H.c())).actions).toHaveLength(0)
  })

  it('applica solo la scelta, una volta, senza copiare il testo. Ripristina il backup', async () => {
    const dir = await synced()
    const p = await engine.planReferences(H.c())
    expect(p.actions).toHaveLength(2)
    expect(p.items?.map(i => i.checked)).toEqual([false, false])
    expect(await engine.autoApplyBlock(p.id)).toBeTruthy()
    expect(await inspect(dest('doc'))).toEqual({ kind: 'missing' })
    const result = await engine.apply(p.id, [p.actions.find(a => a.itemKey === 'skill:doc')!.id])
    expect(result.failed).toEqual([])
    expect(result.applied).toBe(1)
    const text = await fs.readFile(path.join(dest('doc'), 'SKILL.md'), 'utf8')
    expect(text).toContain(dir.replaceAll('\\', '/'))
    expect(text).toContain('CLAUDE_PLUGIN_ROOT')
    expect(text).not.toContain('original instructions')
    expect(await fs.readFile(path.join(H.c(), '.git', 'info', 'exclude'), 'utf8')).toContain('/.agents/skills/doc')
    expect((await engine.planReferences(H.c())).actions.map(a => a.itemKey)).toEqual(['skill:other'])
    const inv = await inventory()
    expect(inv.instances.find(i => i.source === 'poly-reference')?.referenceTo).toBeTruthy()
    expect(inv.entities.find(e => e.key === 'skill:doc')?.status).toBe('linked')
    expect((await engine.candidates()).some(i => i.key === 'skill:doc')).toBe(false)
    expect((await apply(await engine.planRestore(result.backupId!))).failed).toEqual([])
    expect(await inspect(dest('doc'))).toEqual({ kind: 'missing' })
    expect(await fs.readFile(path.join(H.c(), '.git', 'info', 'exclude'), 'utf8')).not.toContain('/.agents/skills/doc')
    expect(await fs.readFile(path.join(dir, 'skills', 'doc', 'SKILL.md'), 'utf8')).toContain('original instructions')
  })

  it('preserva Blueprints e salta le omonime nel catalogo Codex anche solo da sonda', async () => {
    await synced()
    const local = path.join(H.c(), '.claude', 'skills')
    await create(local, 'doc', 'project')
    await json(path.join(local, '.acme-blueprints.json'), { app: 'acme-blueprints', files: { 'doc/SKILL.md': 'test' } })
    probes.push({ family: 'codex', cwd: H.c(), t: new Date().toISOString(), names: ['company:other'], error: 'partial' })
    const p = await engine.planReferences(H.c())
    expect(p.actions).toHaveLength(1)
    expect(p.actions[0].detail).toContain('acme-blueprints')
    expect((await apply(p)).applied).toBe(1)
    expect((await engine.planReferences(H.c())).actions).toHaveLength(0)
    await create(paths.codex.agentsSkills, 'doc')
    expect((await inventory()).projects.find(p => p.path === H.c())?.staleReferences).toEqual(['doc'])
    const cleanup = await engine.planReferences(H.c())
    expect(cleanup.actions[0].detail).toMatch(/Rimuovi solo/)
    expect((await apply(cleanup)).applied).toBe(1)
    expect(await inspect(dest('doc'))).toEqual({ kind: 'missing' })
    expect(await inspect(path.join(local, 'doc'))).toEqual({ kind: 'dir' })
  })

  it('rileva la rotazione della cache e rinnova solo il riferimento selezionato', async () => {
    const dir = await synced()
    const link = await engine.planReferences(H.c(), ['doc'])
    expect((await apply(link)).applied).toBe(1)
    const next = dir.replace('~g2', '~g3')
    await fs.rename(dir, next)
    await fs.rename(dir + '.meta.json', next + '.meta.json')
    expect((await inventory()).projects.find(p => p.path === H.c())?.staleReferences).toEqual(['doc'])
    const update = await engine.planReferences(H.c(), ['doc'])
    expect(update.actions[0].detail).toContain('~g3')
    expect((await apply(update)).applied).toBe(1)
    expect(await fs.readFile(path.join(dest('doc'), 'SKILL.md'), 'utf8')).toContain('~g3')
    expect((await engine.planReferences(H.c(), ['doc'])).actions).toHaveLength(0)
    const off = await apply(await engine.planReferences(H.c(), undefined, true))
    expect(off.applied).toBe(1)
    await create(path.dirname(dest('doc')), 'doc', 'manual')
    expect((await apply(await engine.planRestore(off.backupId!))).failed).toHaveLength(1)
    expect(await fs.readFile(path.join(dest('doc'), 'SKILL.md'), 'utf8')).toContain('manual')
  })

  it('riconosce una skill dal plugin di workspace Codex e rispetta la disattivazione per nome', async () => {
    await synced()
    const plugin = path.join(paths.codex.home, 'plugins', 'cache', 'workspace-directory', 'example', '1')
    await json(path.join(plugin, '.codex-plugin', 'plugin.json'), { skills: './team' })
    await create(path.join(plugin, 'team'), 'doc')
    await fs.writeFile(path.join(paths.codex.home, 'config.toml'), '[plugins."example@workspace-directory"]\nenabled = true\n[[skills.config]]\nname="other"\nenabled=false\n')
    expect((await engine.planReferences(H.c())).actions).toHaveLength(0)
  })

  it('rifiuta sorgenti mutate, nuove collisioni e destinazioni reindirizzate', async () => {
    const dir = await synced()
    const p = await engine.planReferences(H.c())
    await fs.writeFile(path.join(dir, 'skills', 'doc', 'asset'), 'new')
    await expect(apply(p)).rejects.toThrow(/anteprima/)
    const p2 = await engine.planReferences(H.c())
    await create(paths.codex.agentsSkills, 'doc')
    await expect(apply(p2)).rejects.toThrow(/anteprima/)
    const p3 = await engine.planReferences(H.c())
    await fs.symlink(H.d(), path.join(H.c(), '.agents'), process.platform === 'win32' ? 'junction' : 'dir')
    await expect(apply(p3)).rejects.toThrow()
    await expect(engine.planReferences(home)).rejects.toThrow()
    expect(await inspect(path.join(H.d(), 'skills'))).toEqual({ kind: 'missing' })
  })

  it('distingue skill cloud standalone, native e cartelle sostituite. Un nome da solo non genera una skill', async () => {
    const dir = path.join(paths.claude.home, 'skills', 'synced', 'bucket')
    for (const n of ['team-doc', 'pdf', '.replaced-123']) await create(dir, n)
    await json(path.join(dir, 'manifest.json'), { skills: [{ name: 'team-doc', source: 'plugin' }, { name: 'pdf', source: 'anthropic' }] })
    probes.push({ family: 'claude', cwd: H.c(), t: new Date().toISOString(), names: ['team-doc', 'invented'] })
    expect((await inventory()).instances.some(i => i.name === '.replaced-123')).toBe(false)
    expect((await engine.planReferences(H.c())).actions.map(a => a.itemKey)).toEqual(['skill:team-doc'])
    probes[0].names = ['invented']
    expect((await engine.planReferences(H.c())).actions).toHaveLength(0)
  })

  const codexPlugin = async () => {
    const root = path.join(paths.codex.home, 'plugins', 'cache', 'workspace-directory', 'example', '1')
    await json(path.join(root, '.codex-plugin', 'plugin.json'), { skills: './team', hooks: './hooks.json' })
    const skill = await create(path.join(root, 'team'), 'review', 'request_user_input apply_patch %PLUGIN_ROOT% example.ps1')
    await json(path.join(skill, 'agents', 'openai.yaml'), { dependencies: { tools: [{ type: 'mcp', value: 'wiki' }] } })
    await fs.writeFile(path.join(paths.codex.home, 'config.toml'), '[plugins."example@workspace-directory"]\nenabled = true\n')
    return skill
  }
  const linkPath = (app: string, name: string) => path.join(H.c(), '.' + app, 'skills', name)

  const codexHook = async (inline = true) => {
    const root = path.dirname(path.dirname(await codexPlugin()))
    const script = path.join(root, 'scripts', 'check.py')
    await fs.mkdir(path.dirname(script))
    await fs.writeFile(script, [
      'import json, sys, pathlib',
      'event = json.load(sys.stdin)',
      'assert event["tool_name"] == "apply_patch"',
      'patch = event["tool_input"]["command"].splitlines()',
      'assert len(patch) == 3 and patch[1].startswith(("*** Update File: ", "*** Add File: "))',
      'f = pathlib.Path(patch[1].split(": ", 1)[1])',
      'print(f.name, file=sys.stderr)',
      'sys.exit(2 if f.read_text() == "bad" else 0)'
    ].join('\n'))
    const handler = { type: 'command', command: 'python3 -I "$' + '{PLUGIN_ROOT}/scripts/check.py" hook',
      commandWindows: 'python -I "%PLUGIN_ROOT%/scripts/check.py" hook', timeout: 8 }
    const group = { matcher: '^apply_patch$', hooks: [handler] }
    const config = { hooks: { PostToolUse: [group] } }
    const file = path.join(root, 'hooks.json')
    if (inline) await json(path.join(root, '.codex-plugin', 'plugin.json'), { skills: './team', hooks: config })
    else await json(file, config)
    return { file, group, script, target: path.join(H.c(), '.claude', 'settings.local.json') }
  }

  const guardScript = [
    'import sys, json',
    'e = json.load(sys.stdin)',
    'assert set(e) <= {"hook_event_name","cwd","session_id","tool_input","tool_name","prompt"}',
    'kind = e["hook_event_name"]',
    'if kind == "PreToolUse":',
    '    assert "prompt" not in e',
    '    if e["tool_name"] == "Bash":',
    '        assert list(e["tool_input"]) == ["command"]',
    '        value = e["tool_input"]["command"]',
    '    else: value = e["tool_input"]["subject"]',
    'else:',
    '    assert "tool_input" not in e',
    '    value = e["prompt"]',
    'print("hidden-test-value", file=sys.stderr)',
    'if value == "exit": sys.exit(2)',
    'if value == "error": sys.exit(1)',
    'if value == "pass": sys.exit(0)',
    'if value == "bad": print("{oops")',
    'elif value == "block": print(json.dumps({"decision":"block", "reason":"hidden-test-value"}))',
    'elif value in ["deny", "ask", "allow"]: print(json.dumps({"hookSpecificOutput":{"hookEventName":kind,"permissionDecision":value}}))',
    'elif kind == "UserPromptSubmit": print(value if value.isascii() else "unicode")',
    'else: print(json.dumps({"hookSpecificOutput":{"hookEventName":kind,"additionalContext":value}}))'
  ].join('\n')

  const guards = async (from: 'claude' | 'codex') => {
    const { file, group, script } = from === 'claude' ? await setupHook() : await codexHook(false)
    await fs.writeFile(script, guardScript)
    const hooks = group.hooks
    await json(file, { hooks: {
      UserPromptSubmit: [{ hooks }],
      PreToolUse: [{ matcher: 'Bash', hooks }, { matcher: '^Bash$', hooks },
        { matcher: 'mcp__.*([Gg]mail|[Oo]utlook).*__(create_draft|reply)', hooks }]
    } })
    return { file, script, hooks }
  }

  it.each(['claude', 'codex'] as const)('da %s verifica prompt, shell e filtri MCP senza concedere permessi', async from => {
    const { script } = await guards(from)
    const preview = () => engine.planReferences(H.c(), undefined, false, from === 'claude' ? 'codex' : 'claude')
    const p = await preview()
    const hook = p.actions.find(a => a.itemKey === 'bridge:hooks')!
    expect(defaultChecks(p).has(hook.id)).toBe(false)
    expect(await engine.autoApplyBlock(p.id)).toBeTruthy()
    expect(p.items?.find(i => i.key === 'bridge:hooks')?.riskReasons).toHaveLength(3)
    expect((await engine.apply(p.id, [hook.id])).failed).toEqual([])
    expect((await preview()).actions.some(a => a.itemKey === 'bridge:hooks')).toBe(false)
    const { PreToolUse: pre, UserPromptSubmit: prompts } = JSON.parse(await fs.readFile(hook.path, 'utf8')).hooks
    expect(prompts[0].matcher).toBeUndefined()
    expect(pre).toHaveLength(2)
    expect(pre[0].matcher).toBe(from === 'claude' ? '^Bash$' : '^(Bash|PowerShell)$')
    const run = (group: typeof pre[number], value: string, tool = 'Bash', cwd = H.c()) => {
      const result = spawnSync(group.hooks[0].command, {
        shell: true, cwd: H.c(), encoding: 'utf8', timeout: 10000,
        input: JSON.stringify({ cwd, hook_event_name: group.matcher ? 'PreToolUse' : 'UserPromptSubmit', tool_name: tool,
          tool_input: { command: value, subject: value, other: 'private' }, prompt: value, attachments: [], turn_id: 'private', transcript_path: 'private' })
      })
      expect(result.status, result.stderr).toBe(0)
      expect(result.stderr + result.stdout).not.toContain('hidden-test-value')
      return result.stdout ? JSON.parse(result.stdout) : undefined
    }
    const prompt = prompts[0]
    expect(run(prompt, 'ciao').hookSpecificOutput).toEqual({ hookEventName: 'UserPromptSubmit', additionalContext: 'ciao' })
    expect(run(prompt, 'è').hookSpecificOutput.additionalContext).toBe('unicode')
    expect(run(prompt, 'pass')).toBeUndefined()
    expect(run(pre[0], 'pass')).toBeUndefined()
    expect(run(pre[0], 'check', from === 'claude' ? 'Bash' : 'PowerShell').hookSpecificOutput.additionalContext).toBe('check')
    expect(run(pre[0], 'deny', 'Read')).toBeUndefined()
    expect(run(pre[1], 'reminder', 'mcp__work_Gmail__reply').hookSpecificOutput.additionalContext).toBe('reminder')
    expect(run(pre[1], 'deny', 'mcp__calendar__reply')).toBeUndefined()
    for (const value of ['deny', 'ask', 'allow', 'exit', 'error', 'bad', 'block']) {
      expect(run(pre[0], value).hookSpecificOutput.permissionDecision).toBe('deny')
      expect(run(prompt, value).decision).toBe('block')
    }
    expect(run(prompt, 'pass', 'Bash', H.d()).decision).toBe('block')
    await fs.appendFile(script, '\n# change')
    expect(run(pre[0], 'pass').hookSpecificOutput.permissionDecision).toBe('deny')
    expect(run(prompt, 'pass').decision).toBe('block')
  }, 30000)

  it('non allarga filtri, condizioni o dipendenze incompatibili sui due eventi', async () => {
    const { file, script, hooks } = await guards('claude')
    await json(file, { hooks: {
      PreToolUse: ['.*', 'Bash|Read', 'PowerShell', 'mcp__.*', 'mcp__(a+)+__read', 'Write'].map(matcher => ({ matcher, hooks })),
      UserPromptSubmit: [{ matcher: 'filter', hooks }, { hooks: [{ ...hooks[0], async: true }] }]
    } })
    const preview = () => engine.planReferences(H.c())
    expect((await preview()).actions.some(a => a.itemKey === 'bridge:hooks')).toBe(false)
    await json(file, { hooks: { UserPromptSubmit: [{ hooks }] } })
    await fs.appendFile(script, '\n# transcript_path')
    expect((await preview()).actions.some(a => a.itemKey === 'bridge:hooks')).toBe(false)
  })

  it('UserPromptSubmit da Bash accetta il contesto JSON e blocca riscritture e timeout', async () => {
    const { file } = await setupHook()
    const command = 'bash "$' + '{CLAUDE_PLUGIN_ROOT}/hooks/check.sh"'
    await fs.writeFile(path.join(path.dirname(file), 'check.sh'), [
      'case "$(cat)" in',
      '  *slow*) sleep 10 ;;',
      '  *rewrite*) echo \'{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","replacement":"other"}}\' ;;',
      '  *) echo \'{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"help"}}\' ;;',
      'esac'
    ].join('\n'))
    await json(file, { hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command, timeout: 2 }] }] } })
    const plan = await engine.planReferences(H.c())
    const hook = plan.actions.find(a => a.itemKey === 'bridge:hooks')!
    expect((await engine.apply(plan.id, [hook.id])).failed).toEqual([])
    const handler = JSON.parse(await fs.readFile(hook.path, 'utf8')).hooks.UserPromptSubmit[0].hooks[0]
    const run = (prompt: string) => JSON.parse(spawnSync(handler.command, {
      shell: true, cwd: H.c(), encoding: 'utf8', timeout: 5000,
      input: JSON.stringify({ cwd: H.c(), hook_event_name: 'UserPromptSubmit', prompt })
    }).stdout)
    expect(run('demo').hookSpecificOutput.additionalContext).toBe('help')
    expect(run('rewrite').decision).toBe('block')
    expect(run('slow').decision).toBe('block')
  }, 15000)

  it('OpenCode 2 blocca prima di prompt e shell, tiene separato il contesto e ignora MCP', async () => {
    paths.tools = { opencode: path.join(home, 'oc') }
    await guards('claude')
    const p = await engine.planReferences(H.c(), undefined, false, 'opencode')
    expect(p.warnings.join(' ')).toContain('PreToolUse MCP')
    const hook = p.actions.find(a => a.itemKey === 'bridge:hooks')!
    expect((await engine.apply(p.id, [hook.id])).failed).toEqual([])
    const code = await fs.readFile(hook.path, 'utf8')
    const test = spawnSync(process.execPath, ['--input-type=module'], {
      cwd: H.c(), encoding: 'utf8', timeout: 15000,
      input: code.replace('export default {', 'const plugin = {') + `
        import assert from 'node:assert/strict'
        const callbacks = {}
        const api = { hook: (name, fn) => {callbacks[name] = fn} }
        await plugin.setup({ location: {directory:process.cwd()}, session: api, tool: api })
        const shell = (command,tool='shell') => callbacks['execute.before']({sessionID:'s', tool, input:{command}})
        const event = {sessionID:'s', messageID:'m', prompt:{text:'note'}, metadata:{other:1}}
        await callbacks.prompt(event)
        assert.deepEqual(event.prompt,{text:'note'})
        assert.deepEqual(event.metadata,{other:1,polyBridge:'m'})
        const context = (sessionID, metadata) => {
          const system = []
          callbacks.context({sessionID,system,messages:[{role:'user',metadata}]})
          return system.map(s=>s.text)
        }
        await shell('hint')
        assert.deepEqual(context('other',event.metadata),[])
        assert.deepEqual(context('s',event.metadata),['note','hint'])
        assert.deepEqual(context('s',{}),[])
        await shell('deny','read')
        await assert.rejects(shell('deny'),/blocked/)
        await assert.rejects(callbacks.prompt({...event,prompt:{text:'exit'}}),/blocked/)`
    })
    expect(test.status, test.stderr).toBe(0)
  })

  const start = (command: string, source: string, cwd = H.c()) => spawnSync(command, {
    shell: true, cwd: H.c(), encoding: 'utf8', timeout: 10000,
    input: JSON.stringify({ cwd, hook_event_name: 'SessionStart', source, session_id: 'test', transcript_path: 'private' })
  })

  it('SessionStart Claude → Codex conserva il filtro, riduce i dati e convive con PostToolUse', async () => {
    const { file, group, target } = await setupHook()
    const script = path.join(path.dirname(file), 'start.py')
    await fs.writeFile(script, [
      'import json, sys, os',
      'e = json.load(sys.stdin)',
      'assert set(e) == {"cwd", "source", "session_id", "hook_event_name"}',
      'assert os.environ["CLAUDE_PROJECT_DIR"] == e["cwd"]',
      'print(e["source"] + " " + e["session_id"])'
    ].join('\n'))
    const handler = { type: 'command', command: 'python "$' + '{CLAUDE_PLUGIN_ROOT}/hooks/start.py"' }
    const session = { matcher: 'resume|startup', hooks: [handler] }
    await json(file, { hooks: { SessionStart: [session, { ...session, matcher: 'startup' }], PostToolUse: [group] } })
    const plan = await engine.planReferences(H.c())
    const hook = plan.actions.find(a => a.itemKey === 'bridge:hooks')!
    expect(defaultChecks(plan).has(hook.id)).toBe(false)
    expect(await engine.autoApplyBlock(plan.id)).toBeTruthy()
    expect(plan.items?.find(i => i.key === 'bridge:hooks')?.title).toContain('SessionStart')
    expect((await engine.apply(plan.id, [hook.id])).failed).toEqual([])
    const { hooks } = JSON.parse(await fs.readFile(target, 'utf8'))
    expect(hooks.PostToolUse).toHaveLength(1)
    expect(hooks.SessionStart).toHaveLength(1)
    expect(hooks.SessionStart[0].matcher).toBe('^(startup|resume)$')
    const cmd = hooks.SessionStart[0].hooks[0].command
    for (const source of ['startup', 'resume']) {
      const result = start(cmd, source)
      expect(result.status, result.stderr).toBe(0)
      expect(JSON.parse(result.stdout).hookSpecificOutput).toEqual({ hookEventName: 'SessionStart', additionalContext: source + ' test' })
    }
    expect(start(cmd, 'fork').stdout).toBe('')
    expect(start(cmd, 'startup', H.d()).status).toBe(1)
    await fs.appendFile(script, '\n# change')
    expect(start(cmd, 'startup').stderr).toContain('script changed')
  })

  it('SessionStart Codex → Claude filtra i comandi e rifiuta output di controllo e segreti su stderr', async () => {
    const { file, script, target } = await codexHook(false)
    const handler = { type: 'command', command: 'python3 "$' + '{PLUGIN_ROOT}/scripts/check.py"', commandWindows: 'python "%PLUGIN_ROOT%/scripts/check.py"' }
    const hooks = [handler]
    await json(file, { hooks: { SessionStart: [{ matcher: '^fork$', hooks }, { matcher: 'start.*', hooks },
      { hooks: [{ ...handler, async: true }, { ...handler, command: 'echo bad', commandWindows: 'echo bad' }] }] } })
    const preview = () => engine.planReferences(H.c(), undefined, false, 'claude')
    for (const field of ['transcript_path', 'permissionDecision']) {
      await fs.writeFile(script, 'print("' + field + '")')
      expect((await preview()).actions).toHaveLength(1)
    }
    const output = { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'context' }, systemMessage: 'notice' }
    for (const value of [output, { continue: false }, { hookSpecificOutput: { hookEventName: 'Stop', additionalContext: 'wrong event' } }]) {
      await fs.writeFile(script, 'import sys, os\nassert os.environ["PLUGIN_ROOT"]\nprint("private", file=sys.stderr)\nprint(' + JSON.stringify(JSON.stringify(value)) + ')')
      const plan = await preview()
      expect((await apply(plan)).failed).toEqual([])
      const groups = JSON.parse(await fs.readFile(target, 'utf8')).hooks.SessionStart
      expect(groups).toHaveLength(1)
      const cmd = groups[0].hooks[0].command
      const result = start(cmd, 'fork')
      expect(result.stderr).not.toContain('private')
      if (value === output) expect(JSON.parse(result.stdout)).toEqual(output)
      else expect(result.status).toBe(1)
    }
  })

  it('SessionStart di migrazione legge solo il testo letterale nella cache corrispondente', async () => {
    const root = path.join(paths.claude.home, 'plugins', 'cache', 'company', 'example', '1')
    await create(path.join(root, 'skills'), 'review')
    await json(path.join(paths.claude.home, 'plugins', 'installed_plugins.json'), { plugins: { 'example@company': [{ scope: 'user', installPath: root }] } })
    await json(path.join(paths.claude.home, 'settings.json'), { enabledPlugins: { 'example@company': true } })
    const file = path.join(root, 'hooks', 'hooks.json')
    const cmd = migration.replace('$p', '$' + '{p//\\\\//}')
    const commands = [cmd, migration.replace('company', 'other'), migration.replace('migrate', '$(pwd)')]
    await json(file, { hooks: { SessionStart: [{ hooks: commands.map(command => ({ type: 'command', command })) }] } })
    const p = await engine.planReferences(H.c())
    expect(JSON.stringify(p)).not.toContain('migrate')
    const hook = p.actions.find(a => a.itemKey === 'bridge:hooks')!
    expect((await engine.apply(p.id, [hook.id])).failed).toEqual([])
    const groups = JSON.parse(await fs.readFile(hook.path, 'utf8')).hooks.SessionStart
    expect(groups).toHaveLength(1)
    const command = groups[0].hooks[0].command
    expect(JSON.parse(start(command, 'startup').stdout).hookSpecificOutput.additionalContext).toBe('migrate')
    await fs.appendFile(file, ' ')
    expect(start(command, 'startup').stderr).toContain('script changed')
  })

  it('OpenCode avvia Bash una volta per sessione e filtra riprese, figli e altre cartelle', async () => {
    paths.tools = { opencode: path.join(home, 'oc') }
    const { file } = await setupHook()
    await fs.writeFile(path.join(path.dirname(file), 'start.sh'), 'echo run >> calls.txt\necho "ready"\n')
    const hooks = [{ type: 'command', command: 'bash "$' + '{CLAUDE_PLUGIN_ROOT}/hooks/start.sh"' }]
    const preview = () => engine.planReferences(H.c(), undefined, false, 'opencode')
    await json(file, { hooks: { SessionStart: [{ matcher: 'resume', hooks }] } })
    expect((await preview()).actions.some(a => a.itemKey === 'bridge:hooks')).toBe(false)
    await json(file, { hooks: { SessionStart: [{ matcher: 'startup|resume', hooks }, { matcher: 'startup|fork', hooks }] } })
    const p = await preview()
    const hook = p.actions.find(a => a.itemKey === 'bridge:hooks')!
    expect((await engine.apply(p.id, [hook.id])).failed).toEqual([])
    const code = await fs.readFile(hook.path, 'utf8')
    const test = spawnSync(process.execPath, ['--input-type=module'], {
      cwd: H.c(), encoding: 'utf8', timeout: 15000,
      input: code.replace('export default {', 'const plugin = {') + `
        let context
        const location = { directory: process.cwd() }
        const dispose = await plugin.setup({ location, session: {
          get: ({sessionID}) => ({location, fork: sessionID === 'fork'}),
          hook: (name, fn) => {if (name === 'context') context = fn}
        }, event: { async *subscribe() {
          for (const sessionID of ['new','fork','child','other','new']) yield {type:'session.created', data: {
            sessionID, location: sessionID === 'other' ? {directory:'other'} : location, parentID: sessionID === 'child' ? 'parent' : undefined }}
        } } })
        await new Promise(resolve => setImmediate(resolve))
        const run = async (sessionID, roles = []) => { const system = []; await context({ sessionID, system, messages: roles.map(role => ({ role })) }); return system.map(s => s.text).join() }
        console.log(JSON.stringify(await Promise.all([...['new','new','fork','child','other','resume'].map(id => run(id)), run('early', ['user']), run('old', ['user','assistant'])])))
        dispose()`
    })
    expect(test.status, test.stderr).toBe(0)
    // early: creata prima del caricamento del plugin. old: già avviata.
    expect(JSON.parse(test.stdout)).toEqual(['ready','ready','ready','','','','ready',''])
    expect((await fs.readFile(path.join(H.c(), 'calls.txt'), 'utf8')).trim().split(/\s+/)).toHaveLength(3)
  })

  it('Codex → Claude converte solo i percorsi, conserva le impostazioni e ripristina la sola chiave hooks', async () => {
    const { target } = await codexHook()
    const before = { env: { EXAMPLE: 'private-test-value' }, permissions: { allow: ['Read'] } }
    await json(target, before)
    const preview = () => engine.planReferences(H.c(), undefined, false, 'claude')
    const p = await preview()
    const hook = p.actions.find(a => a.itemKey === 'bridge:hooks')!
    expect(hook.path).toBe(target)
    expect(JSON.stringify(p)).not.toContain('private-test-value')
    expect(defaultChecks(p).has(hook.id)).toBe(false)
    expect(riskyChecked(p, new Set([hook.id]))).toHaveLength(1)
    expect(await engine.autoApplyBlock(p.id)).toBeTruthy()
    const result = await engine.apply(p.id, [hook.id])
    expect(result.failed).toEqual([])
    const cfg = JSON.parse(await fs.readFile(target, 'utf8'))
    expect(cfg).toMatchObject(before)
    expect((await preview()).actions.map(a => a.itemKey)).toEqual(['skill:review'])
    const group = cfg.hooks.PostToolUse[0]
    expect(group.matcher).toBe('^(Edit|Write|MultiEdit)$')
    const file = path.join(H.c(), 'bad file.xml')
    await fs.writeFile(file, 'bad')
    const run = (tool: string, file_path = file) => spawnSync(group.hooks[0].command, {
      shell: true, cwd: H.c(), encoding: 'utf8', timeout: 10000,
      input: JSON.stringify({ cwd: H.c(), hook_event_name: 'PostToolUse', tool_name: tool, tool_input: { file_path, content: 'private' } })
    })
    expect(run('Write').status).toBe(2)
    expect(run('Edit').stderr).toContain('bad file.xml')
    expect(run('Bash').stderr).toBe('')
    await fs.writeFile(file, 'good')
    expect(run('Edit').status).toBe(0)
    await json(target, { ...cfg, extra: true })
    const undo = await engine.planRestore(result.backupId!)
    expect(JSON.stringify(undo)).not.toContain('private-test-value')
    expect((await apply(undo)).failed).toEqual([])
    expect(JSON.parse(await fs.readFile(target, 'utf8'))).toEqual({ ...before, extra: true })
  })

  it('un riferimento con descrizione lunga o assente non resta da verificare', async () => {
    const dir = await synced()
    for (const front of ['name: doc\ndescription: ' + 'a'.repeat(1500), 'name: doc']) {
      const file = path.join(dir, 'skills', 'doc', 'SKILL.md')
      await fs.writeFile(file, `---\n${front}\n---\nbody`)
      expect((await apply(await engine.planReferences(H.c(), ['doc']))).failed).toEqual([])
      expect((await inventory()).projects.find(p => p.path === H.c())?.staleReferences ?? []).toEqual([])
      expect((await engine.planReferences(H.c(), ['doc'])).actions).toHaveLength(0)
      await fs.appendFile(file, ' changed')
      expect((await inventory()).projects.find(p => p.path === H.c())?.staleReferences).toEqual(['doc'])
    }
  })

  it('verso Claude il nome MCP di un server di plugin ha il prefisso del plugin', async () => {
    await synced().then(dir => json(path.join(dir, '.claude-plugin', 'plugin.json'), { name: 'team', mcpServers: { 'my-wiki': { url: 'https://example.test' } } }))
    const skill = await codexPlugin()
    await fs.appendFile(path.join(skill, 'SKILL.md'), '\nmcp__my_wiki__readPage')
    const server = (await inventory()).instances.find(i => i.kind === 'mcp' && i.name === 'my-wiki')!
    const weight = { openai: 1, claude: 1, claudeExact: false }
    profiles.push({ configHash: server.mcpConfigHash!, serverName: 'my-wiki', ok: true, profiledAt: '', durationMs: 1, promptsCount: 0, total: weight, tools: [{ name: 'readPage', weight }] })
    expect((await apply(await engine.planReferences(H.c(), ['review'], false, 'claude'))).failed).toEqual([])
    expect(await fs.readFile(path.join(linkPath('claude', 'review'), 'SKILL.md'), 'utf8')).toContain('→ mcp__plugin_team_my-wiki__readPage')
  })

  it('i filtri MCP prendono gli stessi strumenti di partenza, con i nomi dell’altro client', () => {
    const hits = (matcher: string, codex: boolean, name: string) => new RegExp(preMatcher(matcher, codex, 'team')!.filter).test(name)
    // Una regex non ancorata cerca ovunque: chi scrive __write protegge anche write_file.
    for (const m of ['mcp__.*__write', 'mcp__.*__write.*', 'mcp__fs__(write|delete)']) expect(hits(m, false, 'mcp__fs__write_file')).toBe(true)
    expect(hits('mcp__.*__write$', false, 'mcp__fs__write_file')).toBe(false)
    // Un nome semplice vale per intero.
    expect(hits('mcp__fs__write', false, 'mcp__fs__write_file')).toBe(false)
    expect(hits('mcp__fs__write', false, 'mcp__fs__write')).toBe(true)
    // Il trattino: carattere semplice per Claude, regex per Codex.
    expect(hits('mcp__my-fs__write', false, 'mcp__my_fs__write')).toBe(true)
    expect(hits('mcp__my-fs__write', false, 'mcp__my_fs__write_file')).toBe(false)
    expect(hits('mcp__my-fs__write', true, 'mcp__my-fs__write_file')).toBe(true)
    expect(hits('mcp__my_fs__write', true, 'mcp__my-fs__write')).toBe(true)
    // I server dei plugin hanno il prefisso solo in Claude.
    expect(hits('mcp__plugin_team_wiki__edit', false, 'mcp__wiki__edit')).toBe(true)
    expect(hits('mcp__wiki__edit', true, 'mcp__plugin_team_wiki__edit')).toBe(true)
    expect(hits('mcp__wiki__edit', true, 'mcp__other__edit')).toBe(false)
    for (const m of ['mcp__.*', 'mcp__(a+)+__read', 'mcp__fs', 'mcp__a|b__c', 'Read']) expect(preMatcher(m, false, 'team')).toBeUndefined()
  })

  it('il comando degli hook parte in ogni shell di Windows', () => {
    expect(hookCommand('codex', 'C:\\Python314\\python.exe', 'C:\\user data\\a.py', true, true)).toBe('C:/Python314/python.exe -I -B "C:\\user data\\a.py"')
    expect(hookCommand('codex', 'C:\\Program Files\\python.exe', 'a.py', true, true)).toBe('cmd.exe /d /c call "C:\\Program Files\\python.exe" -I -B "a.py"')
    expect(hookCommand('claude', 'C:\\Program Files\\python.exe', 'a.py', true, true)).toBe('"C:\\Program Files\\python.exe" -I -B "a.py"')
    // Senza Git Bash Claude usa PowerShell, dove le virgolette iniziali sono un errore.
    expect(hookCommand('claude', 'C:\\Program Files\\python.exe', 'a.py', false, true)).toBeUndefined()
    expect(hookCommand('codex', '/usr/bin/python3', '/a b.py', true, false)).toBe('"/usr/bin/python3" -I -B "/a b.py"')
  })

  it.runIf(process.platform === 'win32')('l’hook generato per Codex parte da PowerShell e il tempo massimo vale per tutta la modifica', async () => {
    const { file, script, group, handler, target } = await setupHook()
    await fs.writeFile(script, 'import json, sys, time\njson.load(sys.stdin)["tool_input"]["file_path"]\ntime.sleep(1.2)\nprint("plain text")\n')
    const preview = () => engine.planReferences(H.c())
    const run = async (timeout: number, names: string[]) => {
      await json(file, { hooks: { PostToolUse: [{ ...group, hooks: [{ ...handler, timeout }] }] } })
      expect((await apply(await preview())).failed).toEqual([])
      const { command } = JSON.parse(await fs.readFile(target, 'utf8')).hooks.PostToolUse[0].hooks[0]
      for (const n of names) await fs.writeFile(path.join(H.c(), n), 'ok')
      const patch = ['*** Begin Patch', ...names.flatMap(n => ['*** Add File: ' + n, '+ok']), '*** End Patch'].join('\n')
      const t = Date.now()
      // -Command con l'argomento già pronto, come fa Codex.
      const result = spawnSync('powershell.exe', ['-NoProfile', '-Command', command], { cwd: H.c(), encoding: 'utf8', timeout: 20000,
        input: JSON.stringify({ cwd: H.c(), hook_event_name: 'PostToolUse', tool_name: 'apply_patch', tool_input: { command: patch } }) })
      return { ...result, ms: Date.now() - t }
    }
    // Il testo semplice su stdout non è un errore: i client lo ignorano.
    expect(await run(20, ['a.txt'])).toMatchObject({ stderr: '' })
    const slow = await run(3, ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt', 'f.txt'])
    expect(slow.stderr).toContain('timed out')
    expect(slow.ms).toBeLessThan(6000)
  }, 30000)

  it('mantiene i tempi predefiniti dei client, blocca se il launcher non parte e spiega un errore silenzioso', async () => {
    const { file, script, group, handler, target } = await setupHook()
    await fs.writeFile(script, 'import json, sys\ne = json.load(sys.stdin)\ne.get("tool_input", {}).get("file_path")\nsys.exit(1)\n')
    const hooks = [{ ...handler, timeout: undefined }]
    await json(file, { hooks: { UserPromptSubmit: [{ hooks: [{ ...hooks[0], onFailure: 'block' }] }], PreToolUse: [{ matcher: 'Bash', hooks }], PostToolUse: [{ ...group, hooks }] } })
    expect((await apply(await engine.planReferences(H.c()))).failed).toEqual([])
    const out = JSON.parse(await fs.readFile(target, 'utf8')).hooks
    expect(out.UserPromptSubmit[0].hooks[0]).toMatchObject({ timeout: 30, onFailure: 'block' })
    expect(out.PreToolUse[0].hooks[0]).toMatchObject({ timeout: 600, onFailure: 'block' })
    expect(out.PostToolUse[0].hooks[0].timeout).toBe(600)
    expect(out.PostToolUse[0].hooks[0]).not.toHaveProperty('onFailure')
    await fs.writeFile(path.join(H.c(), 'a.txt'), 'ok')
    const result = spawnSync(out.PostToolUse[0].hooks[0].command, { shell: true, cwd: H.c(), encoding: 'utf8', timeout: 10000,
      input: JSON.stringify({ cwd: H.c(), hook_event_name: 'PostToolUse', tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Add File: a.txt\n+ok\n*** End Patch' } }) })
    // Codex ignora l'uscita 2 se stderr è vuoto.
    expect(result).toMatchObject({ status: 2, stderr: expect.stringContaining('validator reported a problem') })
  }, 15000)

  it('lascia da rivedere gli script che usano dati o risposte non trasmessi', async () => {
    const { file, script, handler } = await setupHook()
    const offered = async (event: string, body: string) => {
      await json(file, { hooks: { [event]: [{ matcher: event === 'PreToolUse' ? 'Bash' : event === 'PostToolUse' ? 'Edit|Write' : undefined, hooks: [handler] }] } })
      await fs.writeFile(script, body)
      return (await engine.planReferences(H.c())).actions.some(a => a.itemKey === 'bridge:hooks')
    }
    expect(await offered('SessionStart', 'print("ok")')).toBe(true)
    expect(await offered('SessionStart', 'print(\'{"continue": false}\')')).toBe(false)
    expect(await offered('PreToolUse', 'e["tool_use_id"]')).toBe(false)
    expect(await offered('UserPromptSubmit', 'os.environ["CLAUDE_PLUGIN_DATA"]')).toBe(false)
    expect(await offered('PostToolUse', 'e["tool_input"]["file_path"]')).toBe(true)
    expect(await offered('PostToolUse', 'e["tool_input"]["file_path"], e["tool_input"]["content"]')).toBe(false)
  })

  it('non converte un hook spento in Codex né un plugin nel formato nuovo', async () => {
    const { file } = await codexHook(false)
    const config = path.join(paths.codex.home, 'config.toml')
    const offered = async () => (await engine.planReferences(H.c(), undefined, false, 'claude')).actions.some(a => a.itemKey === 'bridge:hooks')
    expect(await offered()).toBe(true)
    const before = await fs.readFile(config, 'utf8')
    await fs.writeFile(config, before + '\n[hooks.state."example@workspace-directory:hooks.json:post_tool_use:0:0"]\nenabled = false\n')
    expect(await offered()).toBe(false)
    await fs.writeFile(config, before)
    await json(path.join(path.dirname(file), 'plugin.json'), { extensions: {} })
    expect(await offered()).toBe(false)
  })

  it('una skill limitata a certi file o non richiamabile non diventa un riferimento', () => {
    const restricted = (line: string) => parseFrontmatter(`---\nname: a\ndescription: b\n${line}\n---\n`).restricted
    for (const line of ['paths: src/**', 'user-invocable: false', 'user-invocable: "no"', 'user-invocable: 0']) expect(restricted(line), line).toBe(true)
    expect(restricted('user-invocable: true')).toBeFalsy()
  })

  it('rifiuta hook locali estranei, filtri aggiuntivi e modifiche al validatore Codex', async () => {
    const { target, script, file, group } = await codexHook(false)
    const preview = () => engine.planReferences(H.c(), undefined, false, 'claude')
    const plan = await preview()
    expect(plan.actions).toHaveLength(2)
    await fs.appendFile(script, '\n# change')
    await expect(apply(plan)).rejects.toThrow(/anteprima/)
    await json(file, { hooks: { PostToolUse: [{ ...group, matcher: '.*' }] } })
    expect((await preview()).actions).toHaveLength(1)
    await json(file, { hooks: { PostToolUse: [group] } })
    await json(target, { hooks: { Stop: [] } })
    expect((await preview()).warnings.join()).toContain('protetto')
    expect((await preview()).actions).toHaveLength(1)
  })

  it.each(['claude', 'codex'] as const)('%s → OpenCode 2 verifica edit, write e patch anche con skill già condivise', async from => {
    if (from === 'claude') await setupHook()
    else await codexHook(false)
    paths.tools = { opencode: path.join(home, 'oc') }
    const other = from === 'claude' ? 'codex' : 'claude'
    const share = await engine.planReferences(H.c(), undefined, false, other)
    expect((await engine.apply(share.id, share.actions.filter(a => a.itemKey !== 'bridge:hooks').map(a => a.id))).failed).toEqual([])
    const preview = (remove = false) => engine.planReferences(H.c(), undefined, remove, 'opencode')
    const plan = await preview()
    expect(plan.actions.map(a => a.itemKey)).toEqual(['bridge:hooks'])
    expect(defaultChecks(plan).size).toBe(0)
    const target = plan.actions[0].path
    expect(target).toBe(path.join(H.c(), '.opencode', 'plugins', 'poly-bridge.js'))
    const result = await apply(plan)
    expect(result.failed).toEqual([])
    expect((await preview()).actions).toHaveLength(0)
    expect(await fs.readFile(path.join(H.c(), '.git', 'info', 'exclude'), 'utf8')).toContain('/.opencode/plugins/poly-bridge.js')
    await fs.writeFile(path.join(H.c(), 'bad.xml'), 'bad')
    await fs.writeFile(path.join(H.c(), 'good.xml'), 'ok')
    await fs.writeFile(path.join(H.d(), 'escape.xml'), 'bad')
    const code = await fs.readFile(target, 'utf8')
    const test = spawnSync(process.execPath, ['--input-type=module'], {
      cwd: H.c(), encoding: 'utf8', timeout: 15000,
      input: code.replace('export default {', 'const plugin = {') + `
        let after
        await plugin.setup({ location: {directory: process.cwd()}, tool: { hook: (name, fn) => {if (name === 'execute.after') after = fn} } })
        for (const [tool, path, status = 'completed'] of [['edit','bad.xml'],['write','bad.xml'],['patch','bad.xml'],
          ['edit','good.xml'],['write','../d/escape.xml'],['edit','bad.xml','error'],['bash','bad.xml']]) {
          const event = {tool, status, input:{path, patchText:'*** Begin Patch\\n*** Update File: '+path+'\\n*** End Patch'},result:{content:'original'}}
          await after(event)
          console.log(event.result.content.includes('Poly Bridge'))
        }`
    })
    expect(test.status, test.stderr).toBe(0)
    expect(test.stdout.trim().split(/\s+/)).toEqual(['true','true','true','false','false','false','false'])
    const undo = await apply(await preview(true))
    expect(undo.failed).toEqual([])
    expect((await inspect(target)).kind).toBe('missing')
    expect((await apply(await engine.planRestore(undo.backupId!))).failed).toEqual([])
    await fs.appendFile(target, '\n// user change')
    expect((await preview(true)).actions).toHaveLength(0)
    expect((await apply(await engine.planRestore(result.backupId!))).failed).toHaveLength(1)
  })

  it('Codex → Claude usa il manifesto e le dipendenze, niente hook, conferma e ripristino', async () => {
    const skill = await codexPlugin()
    await create(path.join(paths.codex.home, 'skills', '.system'), 'built-in')
    const p = await engine.planReferences(H.c(), undefined, false, 'claude')
    expect(p.referenceTarget).toBe('claude')
    expect(p.actions.map(a => a.path)).toEqual([linkPath('claude', 'review')])
    expect(p.items?.[0]).toMatchObject({ checked: false, reason: expect.stringMatching(/PowerShell.*MCP wiki.*hook da adattare/) })
    expect(await engine.autoApplyBlock(p.id)).toBeTruthy()
    const result = await apply(p)
    expect(result.applied).toBe(1)
    const text = await fs.readFile(path.join(linkPath('claude', 'review'), 'SKILL.md'), 'utf8')
    for (const word of ['AskUserQuestion', 'Edit or Write', '%PLUGIN_ROOT%', 'wiki', skill.replaceAll('\\', '/')]) expect(text).toContain(word)
    expect(text).not.toContain('example.ps1')
    expect((await engine.planReferences(H.c(), undefined, false, 'claude')).actions).toHaveLength(0)
    expect((await engine.planReferences(H.c())).actions).toHaveLength(0)
    expect(await fs.readFile(path.join(H.c(), '.git', 'info', 'exclude'), 'utf8')).toContain('/.claude/skills/review')
    expect((await apply(await engine.planRestore(result.backupId!))).failed).toEqual([])
    expect(await inspect(linkPath('claude', 'review'))).toEqual({ kind: 'missing' })
  })

  it('risolve riferimenti inversi anche se la sorgente di progetto viene scansionata dopo', async () => {
    const src = await create(path.dirname(dest('project')), 'project')
    const reverse = () => engine.planReferences(H.c(), undefined, false, 'claude')
    expect((await apply(await reverse())).applied).toBe(1)
    const inv = await inventory()
    expect(inv.instances.find(i => i.source === 'poly-reference')?.referenceTo).toBe(inv.instances.find(i => i.path === src)?.id)
    expect(inv.projects.find(p => p.path === H.c())?.staleReferences).toBeUndefined()
    await fs.appendFile(path.join(src, 'SKILL.md'), ' update')
    expect((await inventory()).projects.find(p => p.path === H.c())?.staleReferences).toEqual(['project'])
    expect((await inventory()).projects.find(p => p.path === H.c())?.staleByTarget).toEqual({ claude: 1 })
    expect((await reverse()).actions).toHaveLength(1)
    await create(path.join(paths.claude.home, 'skills'), 'project')
    expect((await reverse()).actions[0].detail).toContain('Rimuovi solo')
  })

  it('rispetta sonde, interruttori e invocazione solo esplicita nella direzione inversa', async () => {
    const src = await codexPlugin()
    const reverse = () => engine.planReferences(H.c(), undefined, false, 'claude')
    probes.push({ family: 'codex', names: [], cwd: H.c(), t: '' })
    expect((await reverse()).actions).toHaveLength(0)
    probes[0].names = ['example:review']
    expect((await reverse()).actions).toHaveLength(1)
    probes.push({ family: 'claude', names: ['other:review'], cwd: H.c(), t: '', error: 'partial' })
    expect((await reverse()).actions).toHaveLength(0)
    probes.pop()
    const local = path.join(H.c(), '.claude', 'settings.local.json')
    await json(local, { skillOverrides: { review: 'off' } })
    expect((await reverse()).actions).toHaveLength(0)
    await json(local, {})
    const p = await reverse()
    await json(path.join(src, 'agents', 'openai.yaml'), { policy: { allow_implicit_invocation: false } })
    await expect(apply(p)).rejects.toThrow(/anteprima/)
    expect((await reverse()).actions).toHaveLength(0)
    await json(path.join(src, 'agents', 'openai.yaml'), {})
    await fs.appendFile(path.join(paths.codex.home, 'config.toml'), '[[skills.config]]\nname="review"\nenabled=false\n')
    expect((await reverse()).actions).toHaveLength(0)
  })

  it('esclude le skill Claude a invocazione riservata e i metadati malformati', async () => {
    const dir = await synced()
    const file = path.join(dir, 'skills', 'doc', 'SKILL.md')
    for (const field of ['disable-model-invocation: true', 'user-invocable: false', 'invalid: [']) {
      await fs.writeFile(file, '---\nname: doc\n' + field + '\n---\nTest')
      expect((await engine.planReferences(H.c(), ['doc'])).actions).toHaveLength(0)
    }
  })

  it('OpenCode riunisce due fonti e conserva le skill già accessibili, senza riciclare riferimenti', async () => {
    paths.tools = { opencode: path.join(home, 'oc') }
    const { target } = await setupHook()
    await codexHook()
    await create(paths.codex.agentsSkills, 'shared')
    await create(path.join(paths.codex.home, 'skills'), 'flat')
    await fs.writeFile(path.join(paths.codex.agentsSkills, 'flat.md'), 'Test')
    await create(path.join(paths.claude.home, 'skills'), 'local')
    await create(path.join(paths.tools.opencode!, 'skills'), 'other')
    const preview = (remove = false) => engine.planReferences(H.c(), undefined, remove, 'opencode')
    const p = await preview()
    const plugin = path.join(H.c(), '.opencode', 'plugins', 'poly-bridge.js')
    expect(p.actions.map(a => a.path).sort()).toEqual([plugin, ...['doc', 'review'].map(n => linkPath('opencode', n))])
    expect(p.items?.find(i => i.key === 'bridge:hooks')?.riskReasons).toHaveLength(2)
    expect((await apply(p)).applied).toBe(3)
    expect(await inspect(target)).toEqual({ kind: 'missing' })
    const text = await fs.readFile(path.join(linkPath('opencode', 'review'), 'SKILL.md'), 'utf8')
    expect(text).toContain('to OpenCode')
    expect(text).toContain('edit or write')
    expect((await preview()).actions).toHaveLength(0)
    expect((await inventory()).projects.find(p => p.path === H.c())?.staleReferences).toBeUndefined()
    expect((await apply(await engine.planReferences(H.c(), ['doc']))).applied).toBe(1)
    const cleanup = await preview()
    expect(cleanup.actions.map(a => a.path)).toEqual([linkPath('opencode', 'doc')])
    expect(cleanup.actions[0].detail).toContain('Rimuovi solo')
    expect((await apply(await preview(true))).applied).toBe(3)
    expect((await inspect(dest('doc'))).kind).toBe('link')
    expect((await preview()).actions.map(a => a.path)).toEqual([linkPath('opencode', 'review'), plugin])
  })

  it('OpenCode rifiuta una cartella plugin reindirizzata anche dopo l’anteprima', async () => {
    paths.tools = { opencode: path.join(home, 'oc') }
    await codexHook()
    const preview = () => engine.planReferences(H.c(), undefined, false, 'opencode')
    const p = await preview()
    const dir = path.join(H.c(), '.opencode')
    await fs.mkdir(dir)
    await fs.symlink(H.d(), path.join(dir, 'plugins'), process.platform === 'win32' ? 'junction' : 'dir')
    await expect(apply(p)).rejects.toThrow(/anteprima/)
    expect((await preview()).warnings.join()).toContain('protetto')
    expect((await inspect(path.join(H.d(), 'poly-bridge.js'))).kind).toBe('missing')
  })

  it('OpenCode evita fonti ambigue, percorsi reindirizzati e destinazioni non autorizzate', async () => {
    await codexPlugin()
    const preview = () => engine.planReferences(H.c(), undefined, false, 'opencode')
    await expect(preview()).rejects.toThrow(/OpenCode/)
    paths.tools = { opencode: path.join(home, 'oc') }
    const dir = await synced()
    await create(path.join(dir, 'skills'), 'review')
    expect((await preview()).warnings.join(' ')).toContain('ambigua')
    const p = await preview()
    await fs.symlink(H.d(), path.join(H.c(), '.opencode'), process.platform === 'win32' ? 'junction' : 'dir')
    await expect(apply(p)).rejects.toThrow()
    await expect(engine.planReferences(H.c(), undefined, false, 'cursor' as 'claude')).rejects.toThrow(/Destinazione/)
    expect((await inspect(path.join(H.d(), 'skills'))).kind).toBe('missing')
  })

  it('separa le versioni native senza cambiare il budget e segnala una copia utente', async () => {
    const sys = path.join(paths.codex.home, 'skills', '.system')
    await create(sys, 'skill-creator', 'Codex')
    await create(sys, 'skill-installer')
    await create(path.join(paths.claude.home, 'skills', 'synced', 'bucket'), 'skill-creator', 'Claude')
    const status = await engine.getStatus()
    const inv = await inventory()
    const sets = inventorySets(inv, new Map(), status)
    expect(inv.entities.find(e => e.name === 'skill-creator')).toMatchObject({ native: true, nativeVariants: true, status: 'ok' })
    const tiles = sets.columns.flatMap(c => c.packages)
    expect(tiles.length).toBeGreaterThanOrEqual(3)
    expect(tiles.every(p => p.native && !p.differs && !p.shadow)).toBe(true)
    settings.native = []
    const plain = inventorySets(await inventory(), new Map(), status)
    expect(sets.columns.map(c => c.budget.total)).toEqual(plain.columns.map(c => c.budget.total))
    settings.native = DEFAULT_SETTINGS.native
    await create(paths.codex.agentsSkills, 'skill-creator', 'Utente')
    const mixed = await inventory()
    expect(mixed.entities.find(e => e.name === 'skill-creator')).toMatchObject({ native: false, status: 'divergent' })
    expect(inventorySets(mixed, new Map(), status).columns.some(c => c.packages.some(p => p.shadow))).toBe(true)
  })

  it('riconosce i marketplace ufficiali anche quando due skill native sono attive insieme', async () => {
    const dir = path.join(paths.claude.home, 'plugins')
    const plugin = path.join(dir, 'cache', 'demo')
    await create(path.join(plugin, 'skills'), 'skill-creator', 'plugin')
    await create(path.join(paths.claude.home, 'skills', 'synced', 'bucket'), 'skill-creator', 'cloud')
    const install = async (market: string) => {
      await fs.writeFile(path.join(dir, 'installed_plugins.json'), JSON.stringify({ plugins: {
        ['demo@' + market]: [{ scope: 'user', installPath: plugin }]
      } }))
      return inventory()
    }
    const inv = await install('claude-plugins-official')
    expect(inv.entities.find(e => e.name === 'skill-creator')).toMatchObject({ native: true, status: 'ok' })
    const claude = inventorySets(inv, new Map(), await engine.getStatus()).columns[0]
    expect(claude.packages.filter(p => p.native)).toHaveLength(2)
    expect(claude.budget.doubleLoaded).toEqual([])
    const other = await install('claude-plugins-official-copy')
    expect(other.entities.find(e => e.name === 'skill-creator')).toMatchObject({ native: false, status: 'divergent' })
  })

  it('applica chiavi, glob e rimozione anche ai candidati', async () => {
    for (const n of ['one', 'two', 'three']) await create(paths.codex.agentsSkills, n)
    settings.native = ['skill:one', '~/.agents/skills/t*', '!skill:three']
    expect((await inventory()).entities.filter(e => e.native).map(e => e.name)).toEqual(['one', 'two'])
    expect((await engine.candidates()).map(c => c.key)).toEqual(['skill:three'])
  })

  it('confronta il contesto effettivo, separa gli omonimi diversi e rispetta le eccezioni', async () => {
    await create(paths.codex.agentsSkills, 'sets-a')
    await create(path.join(H.c(), '.claude', 'skills'), 'sets-a', 'altra versione')
    const inv = await inventory()
    const status = await engine.getStatus()
    const get = (repo?: string) => inventorySets(inv, new Map(), status, repo)
    expect(get().library).toHaveLength(0)
    expect(get().columns.map(c => c.app)).toEqual(['claude', 'codex', 'orca-claude', 'orca-codex'])
    expect(get(H.c()).columns[0].packages[0]).toMatchObject({ name: 'sets-a', differs: true })
    expect(get(H.c()).columns[1].packages[0]).toMatchObject({ name: 'sets-a', differs: true })
    expect(get(H.c()).library).toHaveLength(0)
    expect(get(H.d()).columns[0].packages).toHaveLength(0)
    inv.projects.find(p => p.path === H.c())!.overrides = [{ kind: 'skill', apps: ['claude'], name: 'sets-a', value: 'off', file: 'settings.json' }]
    expect(get(H.c()).columns[0].packages).toHaveLength(0)
    expect(get().columns[3].packages[0].reason).toBeTruthy()
  })

  it('distingue le istruzioni utente e di progetto e ne somma i token una volta sola', async () => {
    await fs.mkdir(paths.codex.home, { recursive: true })
    await fs.writeFile(path.join(paths.codex.home, 'AGENTS.md'), 'Regole generali')
    await fs.writeFile(path.join(H.c(), 'AGENTS.md'), 'Regole del progetto')
    await fs.writeFile(path.join(H.c(), 'CLAUDE.md'), '@AGENTS.md\n')
    const inv = await inventory()
    const status = await engine.getStatus()
    const view = (repo?: string) => inventorySets(inv, new Map(), status, repo).columns
    const codex = view(H.c()).find(c => c.app === 'codex')!
    expect(codex.packages.map(p => p.name)).toEqual(['AGENTS.md', 'AGENTS.md'])
    expect(codex.packages.every(p => p.reason && !p.differs)).toBe(true)
    expect(codex.budget.byKind.instructions.count).toBe(2)
    expect(codex.budget.total.openai).toBe(codex.packages.reduce((n, p) => n + p.entries[0].weight!.openai, 0))
    expect(view()[1].budget.byKind.instructions.count).toBe(1)
    expect(view(H.d())[1].budget.total).toEqual(view()[1].budget.total)
    expect(view(H.c())[0].packages[0].entries[0].inst.imports).toEqual([path.join(H.c(), 'AGENTS.md')])
    await expect(engine.planShare(inv, 'codex', codex.packages[0].entries[0].inst.id, H.c())).rejects.toThrow()
  })

  it('riconosce sia il collegamento di Codex sia l’import di Claude verificati da Poly', async () => {
    await fs.mkdir(paths.codex.home, { recursive: true })
    await fs.mkdir(paths.claude.home, { recursive: true })
    const file = path.join(paths.codex.home, 'AGENTS.md')
    await fs.writeFile(file, 'Regole generali')
    await fs.writeFile(path.join(paths.claude.home, 'CLAUDE.md'), '@../.codex/AGENTS.md\n')
    await fs.writeFile(path.join(H.c(), 'AGENTS.md'), 'Regole generali')
    const plan = await engine.planAdopt([{ key: 'instructions:global', sourcePath: await fs.realpath(file), targets: ['codex-agents', 'claude-md'] }])
    expect((await engine.apply(plan.id, ids(plan))).failed).toEqual([])
    const { library, columns } = inventorySets(await inventory(), new Map(), await engine.getStatus(), H.c())
    expect(library).toHaveLength(1)
    expect(library[0].entries.map(e => e.app)).toEqual(expect.arrayContaining(['claude', 'codex']))
    expect(columns[0].packages).toHaveLength(0)
    expect(columns[1].packages.map(p => p.entries[0].loc.level)).toEqual(['project'])
    expect(columns[1].budget.byKind.instructions.count).toBe(2)
    expect(columns[0].active.has('instructions:global')).toBe(true)
  })

  it('conta in archivio anche le skill inattive e attribuisce a Cursor quelle lette da Codex', async () => {
    paths.tools = { cursor: path.join(home, '.cursor') }
    const src = await create(path.join(paths.codex.home, 'skills'), 'only-codex')
    const plan = await engine.planAdopt([{ key: 'skill:only-codex', sourcePath: await fs.realpath(src), targets: ['codex'] }])
    await engine.apply(plan.id, ids(plan))
    const local = await create(path.join(H.c(), '.claude', 'skills'), 'only-project')
    const inv = await inventory()
    const id = inv.instances.find(i => i.path === local)!.id
    const share = await engine.planShare(inv, 'claude', id, H.c())
    await engine.apply(share.id, ids(share))
    const { library, columns } = inventorySets(await inventory(), new Map(), await engine.getStatus())
    expect(library.map(p => p.name)).toEqual(['only-codex', 'only-project'])
    expect(library[1].entries).toHaveLength(0)
    expect(columns.find(c => c.app === 'claude')!.active.size).toBe(0)
    for (const app of ['codex', 'cursor']) {
      expect(columns.find(c => c.app === app)!.active).toEqual(new Set(['skill:only-codex']))
    }
  })

  it('cambia destinazione senza cambiare il default, anche quando non ci sono link globali', async () => {
    await create(path.join(paths.claude.home, 'skills'), 'distributed')
    const inv = await inventory()
    const key = 'skill:distributed'
    await apply(await engine.planShare(inv, 'claude', inv.instances.find(i => i.name === 'distributed')!.id))
    const original = (await engine.getStatus()).items[0].destinations
    const plan = await engine.planTarget(key, 'codex', false)
    await expect(engine.apply(plan.id, ids(plan).slice(1))).rejects.toThrow()
    expect((await apply(await engine.planTarget(key, 'codex', false))).failed).toEqual([])
    expect((await engine.getStatus()).items[0].destinations).toEqual(['claude'])
    await apply(await engine.planScope([{ key, value: 'off' }, { key, repo: H.c(), value: 'on' }]))
    const link = dest('distributed')
    expect((await inspect(link)).kind).toBe('missing')
    await apply(await engine.planTarget(key, 'codex', true))
    expect((await inspect(link)).kind).toBe('link')
    expect((await engine.getStatus()).items[0].default).toBe('off')
    expect((await engine.getStatus()).items[0].destinations?.sort()).toEqual(original?.sort())
    await apply(await engine.planTarget(key, 'codex', false))
    expect((await inspect(link)).kind).toBe('missing')
    await create(path.join(paths.codex.home, 'skills'), 'distributed', 'independent')
    await expect(engine.planTarget(key, 'codex', true)).rejects.toThrow(/indipendente/)
  })

  it('tiene separate anche le copie identiche finché non entrano in Poly', async () => {
    const claude = await create(path.join(paths.claude.home, 'skills'), 'sets-common')
    const codex = await create(paths.codex.agentsSkills, 'sets-common')
    const inv = await inventory()
    const view = inventorySets(inv, new Map(), await engine.getStatus())
    expect(view.library).toHaveLength(0)
    expect(view.columns.slice(0, 2).map(c => c.packages[0].name)).toEqual(['sets-common', 'sets-common'])
    const id = view.columns[0].packages[0].entries[0].inst.id
    const preview = () => engine.planShare(inv, 'claude', id)
    const partial = await preview()
    await expect(engine.apply(partial.id, ids(partial).slice(1))).rejects.toThrow(/adozione/)
    const stale = await preview()
    settings.ssotPath = path.join(home, 'elsewhere')
    await expect(engine.apply(stale.id, ids(stale))).rejects.toThrow(/archivio/)
    settings.ssotPath = H.root()
    const plan = await preview()
    expect((await engine.apply(plan.id, ids(plan))).applied).toBe(3)
    expect(await pointsTo(claude, codex)).toBe(true)
    const after = inventorySets(await inventory(), new Map(), await engine.getStatus())
    expect(after.library).toHaveLength(1)
    expect(after.library[0].entries.map(x => x.app)).toEqual(expect.arrayContaining(['claude', 'codex']))
    expect(after.columns.slice(0, 2).flatMap(c => c.packages)).toHaveLength(0)
  })

  it('crea solo nel repo scelto un collegamento escluso da git dopo la conferma', async () => {
    const src = await create(path.join(H.d(), '.claude', 'skills'), 'sets-local')
    const other = await create(path.join(H.c(), '.claude', 'skills'), 'sets-local', 'diversa')
    const dst = path.join(H.d(), '.agents', 'skills', 'sets-local')
    const inv = await inventory()
    const id = inv.instances.find(i => i.path === src)!.id
    await expect(engine.planShare(inv, 'claude', id)).rejects.toThrow()
    await expect(engine.planShare(inv, 'claude', id, H.c())).rejects.toThrow()
    const plan = await engine.planShare(inv, 'claude', id, H.d())
    expect(plan.actions.map(a => a.op)).toEqual(['adopt', 'retire', 'repo', 'repo'])
    expect((await inspect(dst)).kind).toBe('missing')
    expect((await engine.apply(plan.id, ids(plan))).applied).toBe(4)
    expect(await pointsTo(dst, src)).toBe(true)
    expect(await pointsTo(src, path.join(H.root(), 'skills', 'sets-local'))).toBe(true)
    expect(await fs.readFile(path.join(other, 'SKILL.md'), 'utf8')).toContain('diversa')
    expect(await fs.readFile(path.join(H.d(), '.git', 'info', 'exclude'), 'utf8')).toContain('/.agents/skills/sets-local')
    expect((await inspect(path.join(paths.codex.agentsSkills, 'sets-local'))).kind).toBe('missing')
    const after = await inventory()
    const status = await engine.getStatus()
    const view = inventorySets(after, new Map(), status, H.d())
    expect(view.library[0].entries.map(x => x.app)).toContain('codex')
    expect(view.columns[0].packages).toHaveLength(0)
    expect(inventorySets(after, new Map(), status).library[0].entries).toHaveLength(0)
  })

  it('protegge la sorgente cambiata, le destinazioni occupate e i pacchetti dei plugin', async () => {
    await fs.mkdir(paths.claude.home, { recursive: true })
    const src = await create(paths.codex.agentsSkills, 'sets-user')
    const inv = await inventory()
    const inst = inv.instances.find(i => i.name === 'sets-user')!
    const preview = () => engine.planShare(inv, 'codex', inst.id)
    inst.source = 'plugin:example'
    await expect(preview()).rejects.toThrow(/plugin/)
    inst.source = undefined
    const plan = await preview()
    await fs.appendFile(path.join(src, 'SKILL.md'), 'new')
    expect((await engine.apply(plan.id, ids(plan))).skipped).toHaveLength(3)
    const plan2 = await preview()
    expect((await engine.apply(plan2.id, ids(plan2))).applied).toBe(3)
    expect(await pointsTo(path.join(paths.claude.home, 'skills', 'sets-user'), src)).toBe(true)
    await expect(preview()).rejects.toThrow()
  })

  it('condivide un MCP utente con un piano di adozione senza toccare i progetti', async () => {
    await fs.mkdir(paths.claude.home, { recursive: true })
    await fs.mkdir(paths.codex.home, { recursive: true })
    await fs.writeFile(paths.claude.stateJson, JSON.stringify({ mcpServers: { cloudflare: { command: 'example' } } }))
    const inv = await inventory()
    const id = inv.instances.find(i => i.name === 'cloudflare')!.id
    await expect(engine.planShare(inv, 'claude', id, H.c())).rejects.toThrow()
    const plan = await engine.planShare(inv, 'claude', id)
    expect(plan.actions.map(a => a.op)).toEqual(['adopt', 'link'])
    expect((await engine.apply(plan.id, ids(plan))).applied).toBe(2)
    const result = inventorySets(await inventory(), new Map(), await engine.getStatus())
    expect(result.library[0].entries.map(e => e.app)).toEqual(['claude', 'codex'])
    const changed = await engine.planTarget('mcp:cloudflare', 'codex', false)
    const config = path.join(paths.codex.home, 'config.toml')
    const before = await fs.readFile(config, 'utf8')
    await fs.writeFile(config, before.replace('example', 'modified'))
    await expect(apply(changed)).rejects.toThrow(/anteprima/)
    expect(await fs.readFile(config, 'utf8')).toContain('modified')
    await fs.writeFile(config, before)
    const stop = await engine.planTarget('mcp:cloudflare', 'codex', false)
    expect((await apply(stop)).failed).toEqual([])
    expect((await inventory()).instances.filter(i => i.name === 'cloudflare')).toHaveLength(1)
    await apply(await engine.planTarget('mcp:cloudflare', 'codex', true))
    const local = await engine.planScope([
      { key: 'mcp:cloudflare', value: 'off' },
      { key: 'mcp:cloudflare', value: 'on', repo: H.c() }
    ])
    await engine.apply(local.id, ids(local))
    const after = await inventory()
    const status = await engine.getStatus()
    expect(inventorySets(after, new Map(), status).library[0].entries).toHaveLength(0)
    const project = inventorySets(after, new Map(), status, H.c())
    expect(project.columns[0].packages).toHaveLength(0)
    expect(project.library[0].entries.map(e => e.app)).toContain('claude')
  })

  it('conta i progetti che scelgono il contrario del default, una volta per repo con i suoi worktree', async () => {
    const root = path.join(home, '.claude', 'skills')
    await create(root, 'shared')
    await create(root, 'mine')
    await json(path.join(H.d(), '.claude', 'settings.json'), { skillOverrides: { mine: 'off' }, enabledPlugins: { 'kit@m': true } })
    const count = async (key: string, managed: boolean, enabled: boolean) => {
      const [kind, name] = key.split(':')
      return projectExceptions(await inventory(), await engine.getStatus(), { key, kind, name, managed }, enabled)
    }
    expect(await count('skill:mine', false, true)).toEqual(['d'])
    expect(await count('skill:mine', false, false)).toEqual([])
    expect(await count('plugin:kit@m', false, false)).toEqual(['d'])
    expect(await count('plugin:kit@m', false, true)).toEqual([])

    const before = await inventory()
    const share = await engine.planShare(before, 'claude', before.instances.find(i => i.name === 'shared')!.id)
    expect((await engine.apply(share.id, ids(share))).failed).toEqual([])
    expect(await count('skill:shared', true, true)).toEqual([])
    const off = await engine.planScope([{ key: 'skill:shared', value: 'off', repo: H.c() }])
    expect((await engine.apply(off.id, ids(off))).failed).toEqual([])
    // L'eccezione sta sia nell'archivio sia in skillOverrides del repo: conta una volta.
    expect(await count('skill:shared', true, true)).toEqual(['c'])

    const inv = await inventory()
    const status = await engine.getStatus()
    const wt = path.join(home, 'repos', 'c-wt')
    inv.projects.push({ ...inv.projects.find(p => p.path === H.c())!, path: wt, name: 'c-wt', overrides: [{ apps: ['claude'], kind: 'skill', name: 'shared', value: 'off', file: '' }] })
    status.repos[0].worktrees = [wt]
    const item = { key: 'skill:shared', kind: 'skill', name: 'shared', managed: true }
    expect(projectExceptions(inv, status, item, true)).toEqual(['c'])

    const only = await engine.planScope([{ key: 'skill:shared', value: 'off' }, { key: 'skill:shared', value: 'on', repo: H.c() }])
    expect((await engine.apply(only.id, ids(only))).failed).toEqual([])
    expect(await count('skill:shared', true, false)).toEqual(['c'])
  })
})
