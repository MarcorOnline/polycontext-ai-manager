import { promises as fs } from 'node:fs'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach } from 'vitest'
import type { McpProfileResult, Settings, SkillProbeResult, SyncPlan } from '../src/shared/types'
import { DEFAULT_SETTINGS } from '../src/main/core/settings'
import type { ResolvedPaths } from '../src/main/paths/resolver'
import { SyncEngine } from '../src/main/sync/engine'
import { scan } from '../src/main/scanner'

/** Home finta con due progetti, archivio e sorgenti di prova, condivisa dai test di inventario e Poly Bridge. */
export let home: string
export let settings: Settings
export let paths: ResolvedPaths
export let engine: SyncEngine
export let probes: SkillProbeResult[]
export let profiles: McpProfileResult[]
/** Comandi `claude` e `codex` finti: li mette il test che ne ha bisogno. */
export const clients: Partial<Record<'claude' | 'codex', (args: string[], cwd: string) => Promise<{ ok: boolean; out: string }>>> = {}
export const ids = (p: SyncPlan) => p.actions.map(a => a.id)
export const H = {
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
  engine = new SyncEngine({ userData: path.join(home, 'userData'), getSettings: () => settings, getProjects: () => [H.c(), H.d()], getPaths: async () => paths, getProbes: () => probes, getProfiles: () => profiles,
    runClaude: (a, cwd) => clients.claude!(a, cwd), runCodex: (a, cwd) => clients.codex!(a, cwd) })
  await engine.init()
})

afterEach(async () => {
  engine.dispose()
  await fs.rm(home, { recursive: true, force: true })
})

export const inventory = async () => (await scan({ native: settings.native, roots: [path.join(home, 'repos')], excludeDirs: [], maxDepth: 2 }, paths)).inventory
export const create = async (dir: string, name: string, body = name) => {
  const folder = path.join(dir, name)
  await fs.mkdir(folder, { recursive: true })
  await fs.writeFile(path.join(folder, 'SKILL.md'), `---\nname: ${name}\ndescription: test\n---\n${body}`)
  return folder
}

export const json = async (file: string, value: unknown) => {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, JSON.stringify(value))
}
export const synced = async () => {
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
export const dest = (name: string) => path.join(H.c(), '.agents', 'skills', name)
export const apply = (p: SyncPlan) => engine.apply(p.id, ids(p))

export const migration = 'p="$' + '{CLAUDE_PLUGIN_ROOT}"; case "$p" in */plugins/cache/company/*) echo "migrate";; esac; exit 0'
export const setupHook = async () => {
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

export const codexPlugin = async () => {
  const root = path.join(paths.codex.home, 'plugins', 'cache', 'workspace-directory', 'example', '1')
  await json(path.join(root, '.codex-plugin', 'plugin.json'), { skills: './team', hooks: './hooks.json' })
  const skill = await create(path.join(root, 'team'), 'review', 'request_user_input apply_patch %PLUGIN_ROOT% example.ps1')
  await json(path.join(skill, 'agents', 'openai.yaml'), { dependencies: { tools: [{ type: 'mcp', value: 'wiki' }] } })
  await fs.writeFile(path.join(paths.codex.home, 'config.toml'), '[plugins."example@workspace-directory"]\nenabled = true\n')
  return skill
}
export const linkPath = (app: string, name: string) => path.join(H.c(), '.' + app, 'skills', name)

export const codexHook = async (inline = true) => {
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

export const guardScript = [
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

export const guards = async (from: 'claude' | 'codex') => {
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

export const start = (command: string, source: string, cwd = H.c()) => spawnSync(command, {
  shell: true, cwd: H.c(), encoding: 'utf8', timeout: 10000,
  input: JSON.stringify({ cwd, hook_event_name: 'SessionStart', source, session_id: 'test', transcript_path: 'private' })
})
