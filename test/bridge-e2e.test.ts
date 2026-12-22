// Prova di Poly Bridge con i client veri, un modello finto in locale e home temporanee: nessun account, nessun file dell'utente.
// Si avvia solo con POLYCONTEXT_E2E=1 e salta i client non installati.
import { spawn, spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { BridgeTarget, Settings } from '../src/shared/types'
import { DEFAULT_SETTINGS } from '../src/main/core/settings'
import type { ResolvedPaths } from '../src/main/paths/resolver'
import { SyncEngine } from '../src/main/sync/engine'
// @ts-expect-error fixture JavaScript
import { mock } from './fixtures/mock-model.mjs'

const has = (cli: string) => !!process.env.POLYCONTEXT_E2E && spawnSync(cli, ['--version'], { shell: true, timeout: 20000 }).status === 0
const json = async (file: string, value: unknown) => {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, JSON.stringify(value))
}
const skill = async (dir: string) => {
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'SKILL.md'), '---\nname: doc\ndescription: test\n---\nbody')
}

async function setup(from: 'claude' | 'codex', target: BridgeTarget) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-e2e-'))
  const home = path.join(dir, 'home')
  const repo = path.join(dir, 'repo')
  const log = path.join(dir, 'events.txt')
  const calls = path.join(dir, 'mcp.txt')
  for (const d of [path.join(repo, '.git', 'info'), path.join(home, '.claude'), path.join(home, '.codex'), path.join(home, 'oc')]) await fs.mkdir(d, { recursive: true })
  for (const f of [log, calls]) await fs.writeFile(f, '')
  const root = from === 'claude' ? path.join(home, '.claude', 'plugins', 'cache', 'm', 'team', '1') : path.join(home, '.codex', 'plugins', 'cache', 'm', 'team', '1')
  const file = JSON.stringify(log)
  await skill(path.join(root, 'skills', 'doc'))
  await fs.mkdir(path.join(root, 'scripts'))
  await fs.writeFile(path.join(root, 'scripts', 'guard.py'), `import json, sys
e = json.load(sys.stdin)
kind = e["hook_event_name"]
data = e.get("tool_input", {})
value = e.get("prompt") or data.get("command") or data.get("text") or e.get("source")
open(${file}, "a", encoding="utf8").write(kind + "|" + e.get("tool_name", "") + "|" + value + "\\n")
if "FORBIDDEN" in value: sys.exit(2)
print(json.dumps({"hookSpecificOutput": {"hookEventName": kind, "additionalContext": "CTX-" + kind}}))
`)
  await fs.writeFile(path.join(root, 'scripts', 'check.py'), `import json, sys, pathlib
e = json.load(sys.stdin)
${from === 'claude' ? 'name = e["tool_input"]["file_path"]' : 'name = e["tool_input"]["command"].splitlines()[1].split(" File: ", 1)[1]  # *** Update File: *** Add File:'}
open(${file}, "a", encoding="utf8").write("PostToolUse|" + pathlib.Path(name).name + "\\n")
sys.exit(1 if "bad" in pathlib.Path(name).read_text() else 0)
`)
  const v = from === 'claude' ? '${CLAUDE_PLUGIN_ROOT}' : '${PLUGIN_ROOT}'
  const run = (script: string) => [{ type: 'command', command: `python "${v}/scripts/${script}.py"` }]
  // I nomi dei server cambiano fra i client: my-fs in Claude, my_fs in Codex. Il filtro non è ancorato.
  await json(path.join(root, 'hooks', 'hooks.json'), { hooks: {
    SessionStart: [{ matcher: 'startup', hooks: run('guard') }],
    UserPromptSubmit: [{ hooks: run('guard') }],
    PreToolUse: [{ matcher: 'Bash', hooks: run('guard') }, { matcher: from === 'claude' ? 'mcp__.*__write' : 'mcp__my_fs__writ.*', hooks: run('guard') }],
    PostToolUse: [{ matcher: from === 'claude' ? 'Edit|Write' : '^apply_patch$', hooks: run('check') }]
  } })
  if (from === 'claude') {
    await json(path.join(root, '.claude-plugin', 'plugin.json'), { name: 'team' })
    await json(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), { plugins: { 'team@m': [{ scope: 'user', installPath: root }] } })
    await json(path.join(home, '.claude', 'settings.json'), { enabledPlugins: { 'team@m': true } })
  } else {
    await json(path.join(root, '.codex-plugin', 'plugin.json'), { name: 'team', hooks: './hooks/hooks.json' })
    await fs.writeFile(path.join(home, '.codex', 'config.toml'), '[plugins."team@m"]\nenabled = true\n')
  }
  const paths: ResolvedPaths = {
    platform: process.platform, home,
    claude: { home: path.join(home, '.claude'), stateJson: path.join(home, '.claude.json'), desktopConfigs: [], desktopDataDirs: [] },
    codex: { home: path.join(home, '.codex'), agentsSkills: path.join(home, '.agents', 'skills') },
    tools: { opencode: path.join(home, 'oc') }, orca: { claudeHomes: [], codexHomes: [] }, machine: { claudeManaged: [], codex: [] }
  }
  const settings: Settings = { ...DEFAULT_SETTINGS, ssotPath: path.join(home, 'polycontext'), sync: { watch: false, autoRealign: false, notify: false } }
  const engine = new SyncEngine({ userData: path.join(dir, 'user data'), getSettings: () => settings, getProjects: () => [repo], getPaths: async () => paths })
  await engine.init()
  const plan = await engine.planReferences(repo, undefined, false, target)
  const hook = plan.actions.find(a => a.itemKey === 'bridge:hooks')
  expect(hook, plan.warnings.join('\n')).toBeTruthy()
  expect((await engine.apply(plan.id, plan.actions.map(a => a.id))).failed).toEqual([])
  engine.dispose()
  const model = mock()
  const url = `http://127.0.0.1:${await model.listen()}`
  // Il client parte da una home vuota: gli hook originali del plugin non devono girare al posto di quelli adattati.
  const clean = path.join(dir, 'client')
  await fs.mkdir(clean)
  const cli = (name: string, args: string[], extra: Record<string, string>) => new Promise<string>(resolve => {
    const env: NodeJS.ProcessEnv = { ...process.env, ...extra }
    for (const k of Object.keys(env)) if (/^(OPENAI|ORCA|CLAUDE|ANTHROPIC|CODEX|OPENCODE|VITEST|NODE_ENV)/.test(k) && !(k in extra)) delete env[k]
    const child = spawn([name, ...args.map(a => /[\s]/.test(a) ? `"${a}"` : a)].join(' '), { cwd: repo, env, shell: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { out += d })
    const timer = setTimeout(() => { spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)]); child.kill() }, 75000)
    child.on('close', () => { clearTimeout(timer); resolve(out) })
  })
  const server = { command: process.execPath, args: [path.resolve('test/fixtures/mcp-write.mjs'), calls] }
  return {
    dir, repo, clean, url, model, cli, server,
    events: async () => (await fs.readFile(log, 'utf8')).trim().split(/\r?\n/),
    mcpCalls: async () => (await fs.readFile(calls, 'utf8')).trim(),
    /** Tutto ciò che il modello ha ricevuto. */
    received: () => JSON.stringify(model.seen.map((r: { body: unknown }) => r.body)),
    done: async () => { model.close(); await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {}) }
  }
}

type Live = Awaited<ReturnType<typeof setup>>
/** Tutti gli eventi una volta sola, contesti arrivati al modello, azioni vietate mai eseguite. */
async function check(t: Live, out: string, tool: string, post: string[]) {
  expect(await t.events(), out).toEqual(['SessionStart||startup', 'UserPromptSubmit||hello', 'PreToolUse|Bash|echo fine', 'PreToolUse|Bash|echo FORBIDDEN',
    `PreToolUse|${tool}|FORBIDDEN`, `PreToolUse|${tool}|allowed`, ...post])
  for (const kind of ['SessionStart', 'UserPromptSubmit', 'PreToolUse']) expect(t.received(), out).toContain('CTX-' + kind)
  expect(t.received(), out).toContain('PreToolUse blocked by plugin')
  expect(await t.mcpCalls()).toBe('allowed')
}
/** Un prompt vietato non raggiunge mai il modello. */
async function blocked(t: Live, run: (prompt: string) => Promise<string>) {
  t.model.script([])
  const out = await run('FORBIDDEN')
  expect(await t.events(), out).toContain('UserPromptSubmit||FORBIDDEN')
  expect(t.received(), out).not.toContain('FORBIDDEN')
}

describe.concurrent('Poly Bridge con i client veri', () => {
  it.skipIf(!has('codex'))('Claude → Codex', async () => {
    const t = await setup('claude', 'codex')
    const toml = (s: string) => JSON.stringify(s)
    await fs.writeFile(path.join(t.clean, 'config.toml'), [
      'model = "gpt-6.2-sol"', 'model_provider = "mock"', 'approval_policy = "never"', 'sandbox_mode = "danger-full-access"',
      '[model_providers.mock]', 'name = "mock"', `base_url = "${t.url}/v1"`, 'wire_api = "responses"',
      `[projects.${toml(t.repo)}]`, 'trust_level = "trusted"',
      '[mcp_servers.my-fs]', `command = ${toml(t.server.command)}`, `args = ${JSON.stringify(t.server.args)}`
    ].join('\n'))
    const run = (prompt: string) => t.cli('codex', ['exec', '--dangerously-bypass-hook-trust', '--skip-git-repo-check', '-C', t.repo, prompt], { CODEX_HOME: t.clean })
    t.model.script([{ name: 'exec', namespace: 'functions', input: `for (const f of [() => tools.exec_command({ cmd: "echo fine" }), () => tools.exec_command({ cmd: "echo FORBIDDEN" }), () => tools.mcp__my_fs__write_file({ text: "FORBIDDEN" }), () => tools.mcp__my_fs__write_file({ text: "allowed" }), () => tools.apply_patch("*** Begin Patch\\n*** Add File: bad.txt\\n+bad\\n*** Add File: good.txt\\n+good\\n*** End Patch")]) try { text(await f()) } catch (e) { text(String(e)) }` }])
    const out = await run('hello')
    // Lo script vede il nome vero del server: con un filtro generico non si può ricostruire quello di Claude.
    await check(t, out, 'mcp__my_fs__write_file', ['PostToolUse|bad.txt', 'PostToolUse|good.txt'])
    expect(t.received(), out).toContain('validator reported a problem')
    await blocked(t, run)
    await t.done()
  }, 90000)

  it.skipIf(!has('claude'))('Codex → Claude', async () => {
    const t = await setup('codex', 'claude')
    await json(path.join(t.dir, 'mcp.json'), { mcpServers: { 'my-fs': t.server } })
    const run = (prompt: string) => t.cli('claude', ['-p', prompt, '--permission-mode', 'bypassPermissions', '--strict-mcp-config', '--mcp-config', path.join(t.dir, 'mcp.json')],
      { CLAUDE_CONFIG_DIR: t.clean, ANTHROPIC_BASE_URL: t.url, ANTHROPIC_API_KEY: 'test', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' })
    t.model.script([
      { name: 'Bash', input: { command: 'echo fine', description: 'x' } }, { name: 'Bash', input: { command: 'echo FORBIDDEN', description: 'x' } },
      { name: 'mcp__my-fs__write_file', input: { text: 'FORBIDDEN' } }, { name: 'mcp__my-fs__write_file', input: { text: 'allowed' } },
      { name: 'Write', input: { file_path: path.join(t.repo, 'bad.txt'), content: 'bad' } }
    ])
    const out = await run('hello')
    // Il server è scritto per intero nel filtro: lo script di Codex riceve il nome che usa Codex.
    await check(t, out, 'mcp__my_fs__write_file', ['PostToolUse|bad.txt'])
    expect(t.received(), out).toContain('validator reported a problem')
    await blocked(t, run)
    await t.done()
  }, 90000)

  it.skipIf(!has('opencode'))('Claude → OpenCode', async () => {
    const t = await setup('claude', 'opencode')
    const config = { model: 'mock/m', provider: { mock: { npm: '@ai-sdk/openai-compatible', name: 'mock', options: { baseURL: t.url + '/v1', apiKey: 'test' }, models: { m: { name: 'm', tool_call: true } } } } }
    await json(path.join(t.clean, 'opencode', 'opencode.json'), config)
    const xdg = { XDG_CONFIG_HOME: t.clean, XDG_DATA_HOME: path.join(t.clean, 'data'), XDG_STATE_HOME: path.join(t.clean, 'state'), XDG_CACHE_HOME: path.join(t.clean, 'cache') }
    const run = (prompt: string) => t.cli('opencode', ['run', '--standalone', '--auto', '--model', 'mock/m', prompt], xdg)
    t.model.script([
      { name: 'shell', input: { command: 'echo fine', description: 'x' } }, { name: 'shell', input: { command: 'echo FORBIDDEN', description: 'x' } },
      { name: 'write', input: { path: 'bad.txt', content: 'bad' } }
    ])
    const out = await run('hello')
    // Il primo contesto arriva dopo il prompt, e i filtri MCP restano da verificare a mano.
    expect((await t.events()).sort(), out).toEqual(['PostToolUse|bad.txt', 'PreToolUse|Bash|echo FORBIDDEN', 'PreToolUse|Bash|echo fine', 'SessionStart||startup', 'UserPromptSubmit||hello'])
    for (const kind of ['SessionStart', 'UserPromptSubmit', 'PreToolUse']) expect(t.received(), out).toContain('CTX-' + kind)
    expect(t.received(), out).toContain('PreToolUse blocked')
    expect(t.received(), out).toContain('file validation failed')
    await blocked(t, run)
    await t.done()
  }, 90000)
})
