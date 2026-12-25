import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { measuredStart, sessionCounts } from '../src/shared/budget'
import type { Inventory } from '../src/shared/types'
import { CLAUDE_FACTOR, countOpenAI } from '../src/main/core/tokens'
import { CATALOG, missingIn } from '../src/main/extras/catalog'
import { extraTools, findPython, installExtras, type ExtrasEnv } from '../src/main/extras/extras'
import { collectSkillUsage, emptyUsageCache } from '../src/main/usage/skillUsage'

const now = Date.parse('2026-12-25T12:00:00Z')
const iso = (daysAgo: number) => new Date(now - daysAgo * 86_400_000).toISOString()
const line = (o: unknown) => JSON.stringify(o) + '\n'
let home: string
const repo = () => path.join(home, 'repo')
const claude = () => path.join(home, 'claude')
const codex = () => path.join(home, 'codex')
const write = async (file: string, lines: unknown[]) => {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, lines.map(line).join(''))
  await fs.utimes(file, new Date(now), new Date(now)) // come dopo una copia: la data del file non dice nulla
}
const read = async (days = 90, cache = emptyUsageCache()) => collectSkillUsage([{ family: 'claude', dir: claude() }, { family: 'codex', dir: codex() }], cache, days, now)

const reply = (sessionId: string, id: string, daysAgo: number, [input, write_, cached]: number[], extra = {}) => ({
  type: 'assistant', sessionId, cwd: repo(), timestamp: iso(daysAgo), entrypoint: 'orca', ...extra,
  message: { id, model: 'claude-x', content: [], usage: { input_tokens: input, cache_creation_input_tokens: write_, cache_read_input_tokens: cached } }
})
const failed = (sessionId: string, daysAgo: number, text: string) => ({ type: 'user', sessionId, cwd: repo(), timestamp: iso(daysAgo), toolUseResult: 'Error: Exit code 1\n' + text, message: { role: 'user', content: [] } })

beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-extras-'))
  const dir = path.join(claude(), 'p')
  // Tre blocchi dello stesso messaggio ripetono il conteggio; quelli di un'altra sessione e dei subagenti non contano.
  await write(path.join(dir, 's1.jsonl'), [
    reply('s1', 'm1', 2, [10, 990, 1000]), reply('s1', 'm1', 2, [10, 990, 1000]),
    reply('altra', 'm0', 3, [9, 9, 9]),
    reply('s1', 'm2', 2, [0, 0, 8000]),
    reply('s1', 'm3', 2, [5, 0, 0], { isSidechain: true }),
    failed('s1', 2, "Traceback (most recent call last):\nModuleNotFoundError: No module named 'PIL'")
  ])
  await write(path.join(dir, 's2.jsonl'), [reply('s2', 'n1', 1, [0, 4000, 0]), failed('s2', 1, 'C:\\Python314\\python.exe: No module named PIL.Image\r\n/usr/bin/bash: line 1: gh: command not found')])
  // Un subagente appartiene alla sessione s2: non aggiunge né una sessione né un contesto.
  await write(path.join(dir, 's2', 'subagents', 'agent-1.jsonl'), [reply('s2', 'k1', 1, [1, 1, 1]), failed('s2', 1, "ModuleNotFoundError: No module named 'PIL'")])
  // Avviata da un programma: niente confronto con le sessioni interattive.
  await write(path.join(dir, 's3.jsonl'), [reply('s3', 'o1', 1, [1, 1, 1], { entrypoint: 'sdk-cli' })])
  // Chat ferma da mesi in un file aggiornato oggi.
  await write(path.join(dir, 'vecchia.jsonl'), [reply('vecchia', 'v1', 120, [1, 2, 3])])
  await write(path.join(codex(), 'rollout-1.jsonl'), [
    { timestamp: iso(1), type: 'session_meta', payload: { cwd: repo(), originator: 'orca_desktop', source: 'vscode' } },
    { timestamp: iso(1), type: 'event_msg', payload: { type: 'token_count', info: null } },
    { timestamp: iso(1), type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 700 }, total_token_usage: { input_tokens: 700, cached_input_tokens: 0 } } } },
    { timestamp: iso(1), type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 900 }, total_token_usage: { input_tokens: 1600, cached_input_tokens: 800 } } } },
    { timestamp: iso(1), type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', aggregated_output: "ModuleNotFoundError: No module named 'PIL'\n" } } }
  ])
  await write(path.join(codex(), 'rollout-2.jsonl'), [
    { timestamp: iso(1), type: 'session_meta', payload: { cwd: repo(), originator: 'codex_exec', source: 'exec' } },
    { timestamp: iso(1), type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 5 }, total_token_usage: { input_tokens: 5 } } } }
  ])
})
afterAll(() => fs.rm(home, { recursive: true, force: true }))

describe('contesto misurato', () => {
  it('prende la prima richiesta e la quota di cache, una volta per messaggio', async () => {
    const { usage } = await read()
    expect(usage.contexts!.map((c) => [c.app, c.first, c.input, c.cached]).sort()).toEqual([
      ['orca-claude', 2000, 10000, 9000], ['orca-claude', 4000, 4000, 0], ['orca-codex', 700, 1600, 800]
    ])
    expect(measuredStart(usage, 'orca-claude', repo())).toEqual({ tokens: 2000, sessions: 2, cached: 9000 / 14000 })
    expect(measuredStart(usage, 'orca-codex')).toMatchObject({ tokens: 700, sessions: 1, cached: 0.5 })
    expect(measuredStart(usage, 'claude')).toBeUndefined()
    expect(measuredStart(usage, 'orca-claude', path.join(home, 'altro'))).toBeUndefined()
  })

  it('divide la prima richiesta fra ciò che si configura, connettori, memoria e parte fissa', async () => {
    const dir = path.join(home, 'parti')
    const att = (attachment: object, sessionId = 'p1', extra = {}) => ({ type: 'attachment', sessionId, cwd: repo(), timestamp: iso(1), entrypoint: 'orca', attachment, ...extra })
    await write(path.join(dir, 'claude', 'p1.jsonl'), [
      { type: 'user', sessionId: 'p1', cwd: repo(), timestamp: iso(1), message: { role: 'user', content: 'ciao Poly' } },
      att({ type: 'instructions', files: [{ type: 'User', content: 'regole '.repeat(100) }, { type: 'AutoMem', content: 'ricordo '.repeat(50) }] }),
      att({ type: 'skill_listing', content: '- pdf: legge i PDF\n'.repeat(20), names: ['pdf'], isInitial: true }),
      att({ type: 'deferred_tools_delta', addedNames: ['WebSearch', 'mcp__mio-server__uno', 'mcp__claude_ai_Gmail__cerca'], addedLines: ['WebSearch', 'mcp__mio-server__uno', 'mcp__claude_ai_Gmail__cerca'] }),
      att({ type: 'mcp_instructions_delta', addedNames: ['claude.ai Gmail'], addedBlocks: ['Usa Gmail con cura. '.repeat(20)] }),
      att({ type: 'hook_success', content: 'contesto del hook' }),
      reply('p1', 'x1', 1, [10000, 0, 0]),
      // Dopo la prima risposta non è più contesto iniziale.
      att({ type: 'hook_success', content: 'altro '.repeat(500) }),
      reply('p1', 'x2', 1, [100, 0, 10000])
    ])
    // Un fork parte con la chat di origine: non misura un inizio di sessione.
    await write(path.join(dir, 'claude', 'fork.jsonl'), [att({ type: 'skill_listing', content: 'x' }, 'p1'), reply('fork', 'f1', 1, [90000, 0, 0])])
    const dev = (role: string, ...text: string[]) => ({ timestamp: iso(1), type: 'response_item', payload: { type: 'message', role, content: text.map((t) => ({ type: 'input_text', text: t })) } })
    await write(path.join(dir, 'codex', 'rollout-p.jsonl'), [
      { timestamp: iso(1), type: 'session_meta', payload: { cwd: repo(), originator: 'orca_desktop', source: 'vscode' } },
      dev('developer', '# Personality\nbase'),
      dev('developer', '## Memory\n' + 'nota '.repeat(80), 'seguito della nota '.repeat(20), '<skills_instructions>\n## Skills\n</skills_instructions>', '<tools>\n- goals: x\n- mcp__mio-server: fa cose\n- mcp__codex_apps__gmail: posta\n</tools>'),
      dev('user', '# AGENTS.md instructions for repo\nregole', '<environment_context>x</environment_context>'),
      dev('user', 'ciao'),
      { timestamp: iso(1), type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 5000 }, total_token_usage: { input_tokens: 5000 } } } }
    ])
    const { usage, cache } = await collectSkillUsage([{ family: 'claude', dir: path.join(dir, 'claude') }, { family: 'codex', dir: path.join(dir, 'codex') }], emptyUsageCache(), 90, now)
    const inv = { instances: [{ kind: 'mcp', name: 'mio-server' }] } as unknown as Inventory
    expect(usage.contexts!.filter((c) => c.app === 'orca-claude')).toHaveLength(1)
    for (const [app, total] of [['orca-claude', 10000], ['orca-codex', 5000]] as const) {
      const m = measuredStart(usage, app, repo(), inv)!
      expect(Object.values(m.parts!).reduce((a, b) => a + b, 0), app).toBe(total)
      for (const k of ['instructions', 'skill', 'mcp', 'connectors', 'memory', 'message', 'base'] as const) expect(m.parts![k], app + ' ' + k).toBeGreaterThan(0)
      expect(m.parts!.connectors > m.parts!.mcp || app === 'orca-codex').toBe(true)
    }
    const c = usage.contexts!.find((x) => x.app === 'orca-claude')!
    // Il nome dello strumento conta una volta, anche se il record lo ripete in addedLines.
    expect(c.parts!['mcp:mio-server']).toBe(countOpenAI('mcp__mio-server__uno\n'))
    expect(measuredStart(usage, 'orca-claude', repo(), inv)!.parts!.hooks).toBe(Math.round(countOpenAI('contesto del hook') * CLAUDE_FACTOR))
    // In cache solo numeri.
    expect(JSON.stringify(cache)).not.toMatch(/regole|ricordo|Gmail con cura|seguito/)
  })

  it('riprende dalla cache senza perdere né ripetere i conteggi', async () => {
    const first = await read()
    const file = path.join(claude(), 'p', 's2.jsonl')
    const before = await fs.readFile(file, 'utf8')
    await fs.appendFile(file, line(reply('s2', 'n2', 0, [0, 0, 6000])))
    const { usage } = await read(90, first.cache)
    expect(usage.contexts!.find((c) => c.first === 4000)).toMatchObject({ input: 10000, cached: 6000 })
    await fs.writeFile(file, before)
  })

  it('conta le sessioni dall\'ultimo messaggio, non dalla data del file', async () => {
    const { usage } = await read()
    expect(usage.sessions.some((s) => s.t === iso(120))).toBe(false)
    // s1, s2, il suo subagente e s3.
    expect(sessionCounts(usage, repo())).toEqual({ claude: 4, codex: 2 })
    expect((await read(365)).usage.sessions.some((s) => s.t === iso(120))).toBe(true)
  })

  it('nella cache restano numeri e nomi, mai il testo dei comandi', async () => {
    const text = JSON.stringify((await read()).cache)
    expect(text).toContain('py:Pillow')
    expect(text).not.toMatch(/Traceback|ModuleNotFound|command not found|python\.exe/)
  })
})

describe('strumenti mancanti', () => {
  it('riconosce solo gli errori veri e solo i nomi del catalogo', () => {
    expect(missingIn("ModuleNotFoundError: No module named 'yaml'")).toEqual(['py:PyYAML'])
    expect(missingIn("bash: line 4: jq: command not found\nzsh:1: command not found: rg")).toEqual(['cmd:jq', 'cmd:rg'])
    expect(missingIn("gh: The term 'gh' is not recognized as a name of a cmdlet, function, script file, or executable program.")).toEqual(['cmd:gh'])
    expect(missingIn("Termine 'uv' non riconosciuto come nome di cmdlet, funzione, programma eseguibile o file script.")).toEqual(['cmd:uv'])
    expect(missingIn("'pandoc' is not recognized as an internal or external command,")).toEqual(['cmd:pandoc'])
    for (const python of ['C:\\Program Files\\Python314\\python.exe', '/usr/bin/python3.12', 'python3']) expect(missingIn(`prima\n${python}: No module named PIL.Image`)).toEqual(['py:Pillow'])
    expect(missingIn("Line |\n   2 |  jq .\n     |  ~~\n\x1b[31;1m     | \x1b[31;1mThe term 'jq' is not recognized as a name of a cmdlet")).toEqual(['cmd:jq'])
    expect(missingIn("rg : The term 'rg' is not recognized as the name of a cmdlet")).toEqual(['cmd:rg'])
    expect(missingIn("103:    expect(missingIn(\"gh: The term 'gh' is not recognized as a name of a cmdlet\"))")).toEqual([])
    // Codice o log che citano l'errore, come un grep su questo file.
    expect(missingIn("41:  failed('s2', 'C:\\Python314\\python.exe: No module named PIL.Image')\n7: jq: command not found')")).toEqual([])
    // Nomi fuori catalogo (anche quasi uguali a uno vero) e frasi che ne parlano.
    expect(missingIn("ModuleNotFoundError: No module named 'openpyxl_evil'\nbash: curl-evil: command not found")).toEqual([])
    expect(missingIn("Se vedi l'errore No module named 'PIL' installa Pillow\nVedi docs: jq è utile")).toEqual([])
  })

  it('il catalogo ha id unici e un modo per installare ogni voce', () => {
    expect(new Set(CATALOG.map((c) => c.id)).size).toBe(CATALOG.length)
    for (const c of CATALOG) expect(!!c.pip !== !!(c.winget && c.brew), c.id).toBe(true)
  })

  const machine = async (name: string, modules: string[] = []): Promise<ExtrasEnv & { python: string }> => {
    const root = path.join(home, name)
    const base = path.join(root, 'Python314')
    const store = path.join(root, 'Microsoft', 'WindowsApps')
    const user = path.join(root, 'Roaming', 'Python', 'Python314', 'site-packages')
    for (const d of [store, path.join(base, 'Lib', 'site-packages'), user]) await fs.mkdir(d, { recursive: true })
    for (const f of [path.join(store, 'python.exe'), path.join(base, 'python.exe'), path.join(base, 'python3.dll'), path.join(base, 'python314.dll')]) await fs.writeFile(f, '')
    for (const m of modules) await fs.mkdir(path.join(user, m))
    return { platform: 'win32', home: root, env: { PATH: [store, base].join(';'), APPDATA: path.join(root, 'Roaming'), LOCALAPPDATA: root }, python: path.join(base, 'python.exe') }
  }

  it.runIf(process.platform === 'win32')('propone ciò che manca in almeno tre sessioni, finché manca davvero', async () => {
    const { usage } = await read()
    const e = await machine('senza')
    expect(findPython(e)).toBe(e.python) // non il segnaposto del Microsoft Store
    // PIL: s1, s2 (con il suo subagente) e una di Codex. gh solo in una sessione.
    expect(extraTools(usage, new Set(), e)).toMatchObject([{ id: 'py:Pillow', sessions: 3, command: 'python -m pip install --only-binary :all: Pillow' }])
    expect(extraTools(usage, new Set(['extra|py:Pillow']), e)).toEqual([])
    // Installato per l'utente, fuori dalla cartella di Python.
    expect(extraTools(usage, new Set(), await machine('con', ['PIL']))).toEqual([])
    expect(extraTools({ missing: usage.missing!.filter((m) => m.session !== 's1') }, new Set(), e)).toEqual([])
    expect(extraTools(usage, new Set(), { ...e, env: { PATH: '' } })).toEqual([])
  })

  it.runIf(process.platform === 'win32')('installa solo voci del catalogo, con argomenti fissi, e riporta gli errori', async () => {
    const e = await machine('installa')
    const calls: string[][] = []
    const run = async (cmd: string, args: string[]) => {
      calls.push([cmd, ...args])
      return { code: args.includes('PyYAML') ? 1 : 0, out: '', err: 'riga\nERROR: no wheel', timedOut: false }
    }
    const r = await installExtras(['py:Pillow', 'py:Pillow', 'py:PyYAML', 'evil; rm -rf /'], { ...e, run })
    expect(calls).toEqual(['Pillow', 'PyYAML'].map((p) => [e.python, '-m', 'pip', 'install', '--only-binary', ':all:', '--no-input', '--disable-pip-version-check', p]))
    expect(r.installed).toEqual(['py:Pillow'])
    expect(r.failed.map((f) => f.id)).toEqual(['py:PyYAML', 'evil; rm -rf /'])
    expect(r.failed[0].error).toContain('no wheel')
  })
})
