import { promises as fs } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { defaultChecks, riskyChecked } from '../src/shared/plans'
import path from 'node:path'
import { inspect } from '../src/main/sync/fsops'
import { bridgedHooks, hookCommand } from '../src/main/sync/bridgeHooks'
import { preMatcher } from '../src/main/sync/guardHooks'
import { describe, expect, it } from 'vitest'
import { H, apply, codexHook, create, dest, engine, home, inventory, json, migration, paths, setupHook, start, synced } from './inventoryHome'

describe('Poly Bridge: hook', () => {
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

  it('sa in quali progetti porta gli hook di un plugin, per non farli partire due volte quando lo si installa', async () => {
    const { script } = await setupHook()
    const dir = path.dirname(path.dirname(script))
    const found = () => bridgedHooks(path.join(home, 'userData'), [H.c(), H.d()], 'codex', dir)
    expect(await found()).toEqual([])
    expect((await apply(await engine.planReferences(H.c()))).failed).toEqual([])
    expect(await found()).toEqual([H.c()])
    expect(await bridgedHooks(path.join(home, 'userData'), [H.c()], 'codex', path.join(dir, 'altro'))).toEqual([])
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
})
