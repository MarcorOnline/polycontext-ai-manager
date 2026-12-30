import { promises as fs } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { defaultChecks } from '../src/shared/plans'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { H, engine, guards, home, json, paths, setupHook } from './inventoryHome'

describe('Poly Bridge: domande, shell e MCP', () => {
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
})
