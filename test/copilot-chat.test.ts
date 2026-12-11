import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Options, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CopilotEvent, CopilotItem, CopilotOptions, SyncApplyResult, SyncPlan } from '@shared/types'
import { copilotWorkDir, createCopilot, type CopilotDeps } from '../src/main/copilot/chat'
import { claudeEnv, type ClaudeBin } from '../src/main/copilot/claudeCode'

// Claude Code finto: nessun processo, nessuna rete. Ogni chiamata a runQuery si registra con le sue opzioni
// e risponde ai messaggi dell'inbox con lo script del test.

type Reply = (text: string, call: Call) => SDKMessage[]
interface Call {
  options: Options
  sent: string[]
  interrupted: boolean
  closed: boolean
}

const MODELS = [
  { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', description: '', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { value: 'default', displayName: 'Predefinito', description: '', supportsEffort: true }
]

const msg = (m: object) => m as unknown as SDKMessage
const init = (session = 'sess-1') => msg({ type: 'system', subtype: 'init', session_id: session, model: 'claude-opus-5-5' })
const text = (id: string, t: string) => msg({ type: 'assistant', uuid: `u-${id}`, parent_tool_use_id: null, message: { id, content: [{ type: 'text', text: t }] } })
const done = () => msg({ type: 'result', subtype: 'success' })

function fakeRunner(reply: Reply, opts: { failFirstResume?: boolean } = {}) {
  const calls: Call[] = []
  const runQuery = (({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage> | string; options: Options }) => {
    const call: Call = { options, sent: [], interrupted: false, closed: false }
    calls.push(call)
    async function* run(): AsyncGenerator<SDKMessage> {
      if (typeof prompt === 'string') return
      for await (const m of prompt) {
        if (opts.failFirstResume && options.resume) throw new Error('No conversation found with session ID: ' + options.resume)
        const t = typeof m.message.content === 'string' ? m.message.content : ''
        call.sent.push(t)
        for (const out of reply(t, call)) yield out
      }
    }
    return Object.assign(run(), {
      initializationResult: async () => ({}),
      supportedModels: async () => MODELS,
      getContextUsage: async () => ({ totalTokens: 12_000, rawMaxTokens: 200_000, percentage: 6 }),
      interrupt: async () => void (call.interrupted = true),
      close: () => void (call.closed = true)
    }) as unknown as Query
  }) as unknown as CopilotDeps['runQuery']
  return { calls, runQuery }
}

let dir: string
let events: CopilotEvent[]
let applied: { id: string; ids: string[] }[]
const plan = (id: string): SyncPlan => ({
  id,
  kind: 'scope',
  createdAt: new Date().toISOString(),
  actions: [
    { id: 'a1', op: 'scope', itemKey: 'skill:pdf', path: 'manifest', detail: 'pdf spenta in a', auto: false, backup: false },
    { id: 'a2', op: 'link', itemKey: 'skill:pdf', path: 'x', detail: 'collegamento', auto: false, backup: true }
  ],
  warnings: []
})
let options: CopilotOptions

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'pc-copilot-'))
  events = []
  applied = []
  options = { engine: 'claude', model: null, effort: null }
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const BIN: ClaudeBin = { path: 'C:/fake/claude.exe', version: '2.1.341', loggedIn: true }

function make(reply: Reply = () => [init(), text('m1', 'Ciao'), done()], extra: Partial<CopilotDeps> & { failFirstResume?: boolean } = {}) {
  const { calls, runQuery } = fakeRunner(reply, { failFirstResume: extra.failFirstResume })
  const mcpStarts: number[] = []
  const copilot = createCopilot({
    dir,
    version: '0.3.0',
    send: (e) => events.push(e),
    log: () => undefined,
    getOptions: () => options,
    saveOptions: async (o) => void (options = o),
    startMcp: async () => {
      mcpStarts.push(1)
      return { url: 'http://127.0.0.1:5555/mcp', token: 'tok-segreto', close: async () => undefined }
    },
    runQuery,
    probe: async () => BIN,
    makePlan: async () => plan('rifatto'),
    applyPlan: async (id, ids) => {
      applied.push({ id, ids })
      if (id.startsWith('scaduto')) throw new Error('Anteprima scaduta: rigenerala prima di applicare')
      return { applied: ids.length, skipped: [], failed: [], backupId: 'b-1', committed: false } satisfies SyncApplyResult
    },
    env: () => claudeEnv({ PATH: 'x', CLAUDE_CONFIG_DIR: 'C:/orca/profilo', codex_home: 'C:/orca/codex', HOME: 'C:/u' }),
    ...extra
  })
  return { copilot, calls, mcpStarts }
}

const until = async (cond: () => boolean, ms = 2000) => {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 5))
  }
}

async function ready(c: ReturnType<typeof make>['copilot']) {
  c.state()
  await until(() => c.state().status !== 'checking')
}

describe('copilota: Claude Code installato', () => {
  it('senza Claude Code propone di installarlo, senza accesso di accedere', async () => {
    const missing = make(undefined, { probe: async () => null }).copilot
    expect(missing.state().status).toBe('checking')
    await until(() => missing.state().status !== 'checking')
    expect(missing.state()).toMatchObject({ status: 'unavailable', fix: 'install' })
    await expect(missing.say('ciao')).rejects.toThrow(/serve Claude Code/)

    const out = make(undefined, { probe: async () => ({ ...BIN, loggedIn: false }) }).copilot
    await ready(out)
    expect(out.state()).toMatchObject({ status: 'unavailable', fix: 'login' })
  })

  it('state(peek) non cerca Claude Code', () => {
    let probed = 0
    const { copilot } = make(undefined, { probe: async () => (probed++, BIN) })
    copilot.state(true)
    expect(probed).toBe(0)
    copilot.state()
    expect(probed).toBe(1)
  })

  it('Installa: installer ufficiale, poi accesso nel browser con il link', async () => {
    let installed = false
    let logged = false
    const urls: string[] = []
    const { copilot } = make(undefined, {
      probe: async () => (!installed ? null : { ...BIN, loggedIn: logged }),
      setupTools: {
        install: () => ((installed = true), { done: Promise.resolve({ ok: true, out: '' }), kill: () => undefined }),
        login: (_bin, _env, onUrl) => {
          onUrl('https://claude.ai/oauth/x')
          urls.push('x')
          logged = true
          return { done: Promise.resolve({ ok: true, out: '' }), kill: () => undefined }
        }
      }
    })
    await ready(copilot)
    copilot.setup()
    await until(() => copilot.state().status === 'idle')
    expect(installed && logged).toBe(true)
    expect(urls).toHaveLength(1)
    expect(copilot.state().setup).toBeNull()
  })
})

describe('copilota: conversazione', () => {
  it('chiede modello e ragionamento validi prima del primo messaggio', async () => {
    const { copilot } = make()
    await ready(copilot)
    await expect(copilot.say('ciao')).rejects.toThrow(/Scegli modello/)
    // "default" si scarta; il modello vale con il nome risolto.
    expect(await copilot.models()).toEqual([{ value: 'claude-opus-5-5', displayName: 'Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }])
    await expect(copilot.setOptions('claude-opus-5-5', 'enorme')).rejects.toThrow(/Scegli modello/)
    await expect(copilot.setOptions('claude-haiku', 'low')).rejects.toThrow(/non disponibile/)
    await copilot.setOptions('claude-opus-5-5', 'high')
    expect(options).toEqual({ engine: 'claude', model: 'claude-opus-5-5', effort: 'high' })
  })

  it('sessione isolata: cartella dedicata, niente impostazioni, skill, plugin o MCP dell’utente, solo PolyContext e la ricerca web', async () => {
    const { copilot, calls, mcpStarts } = make()
    await ready(copilot)
    await copilot.setOptions('claude-opus-5-5', 'high')
    await copilot.say('Cosa pesa di più?', 'Scheda aperta: MCP Profiler')
    await until(() => copilot.state().status === 'idle')

    const chat = calls.find((c) => c.options.includePartialMessages)!
    const o = chat.options
    expect(o.cwd).toBe(copilotWorkDir(dir))
    expect(o.pathToClaudeCodeExecutable).toBe(BIN.path)
    expect(o.settingSources).toEqual([])
    expect(o.skills).toEqual([])
    expect(o.strictMcpConfig).toBe(true)
    expect(o.tools).toEqual(['WebSearch', 'WebFetch'])
    expect(o.allowedTools).toEqual(['mcp__polycontext', 'WebSearch', 'WebFetch'])
    expect(o.permissionMode).toBe('dontAsk')
    expect(o.model).toBe('claude-opus-5-5')
    expect(o.effort).toBe('high')
    expect(o.mcpServers).toEqual({ polycontext: { type: 'http', url: 'http://127.0.0.1:5555/mcp', headers: { Authorization: 'Bearer tok-segreto' } } })
    // Claude Code recente: l'MCP (con il token) arriva all'avvio, non sulla riga di comando.
    expect(o.mcpServersDelivery).toBeUndefined()
    expect(o.env).toMatchObject({ PATH: 'x', HOME: 'C:/u', CLAUDE_AGENT_SDK_CLIENT_APP: 'polycontext/0.3.0' })
    expect(Object.keys(o.env!).map((k) => k.toUpperCase())).not.toContain('CLAUDE_CONFIG_DIR')
    expect(Object.keys(o.env!).map((k) => k.toUpperCase())).not.toContain('CODEX_HOME')
    expect(o.systemPrompt).toMatchObject({ type: 'preset', preset: 'claude_code' })
    expect(mcpStarts).toHaveLength(1)

    // Il contesto dell'app va a Claude con il messaggio, non nella riga dell'utente.
    expect(chat.sent[0]).toBe('<contesto dell’app>\nScheda aperta: MCP Profiler\n</contesto dell’app>\n\nCosa pesa di più?')
    const st = copilot.state()
    expect(st.items.map((i) => i.kind)).toEqual(['user', 'assistant'])
    expect(st.items[0]).toMatchObject({ kind: 'user', text: 'Cosa pesa di più?' })
    expect(st.items[1]).toMatchObject({ kind: 'assistant', text: 'Ciao', done: true })
    expect(st).toMatchObject({ sessionId: 'sess-1', model: 'claude-opus-5-5', effort: 'high' })
    await until(() => !!copilot.state().context)
    expect(copilot.state().context).toEqual({ tokens: 12_000, max: 200_000, percent: 6 })
  })

  it('Claude Code vecchio: MCP sulla riga di comando', async () => {
    const { copilot, calls } = make(undefined, { probe: async () => ({ ...BIN, version: '2.1.300' }) })
    await ready(copilot)
    await copilot.setOptions('claude-opus-5-5', 'low')
    await copilot.say('ciao')
    await until(() => copilot.state().status === 'idle')
    expect(calls.find((c) => c.options.includePartialMessages)!.options.mcpServersDelivery).toBe('argv')
  })

  it('streaming, strumenti e secondo messaggio nella stessa sessione', async () => {
    const reply: Reply = (t) =>
      t.endsWith('primo')
        ? [
            init(),
            msg({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'm1' } } }),
            msg({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } }),
            msg({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Guardo ' } } }),
            msg({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'la panoramica.' } } }),
            msg({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 0 } }),
            msg({
              type: 'assistant',
              uuid: 'u1',
              parent_tool_use_id: null,
              message: { id: 'm1', content: [{ type: 'text', text: 'Guardo la panoramica.' }, { type: 'tool_use', id: 't1', name: 'mcp__polycontext__dettaglio_elemento', input: { chiave: 'skill:pdf' } }] }
            }),
            msg({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: '{"nome":"pdf"}' }] }] } }),
            text('m2', 'Fatto.'),
            done()
          ]
        : [text('m3', 'Secondo.'), done()]
    const { copilot, calls } = make(reply)
    await ready(copilot)
    await copilot.setOptions('claude-opus-5-5', 'medium')
    await copilot.say('primo')
    await until(() => copilot.state().status === 'idle')
    await copilot.say('secondo')
    await until(() => copilot.state().items.some((i) => i.kind === 'assistant' && i.text === 'Secondo.'))

    const items = copilot.state().items
    expect(items.map((i) => (i.kind === 'tool' ? `tool:${i.summary}:${i.result}` : `${i.kind}:${'text' in i ? i.text : ''}`))).toEqual([
      'user:primo',
      'assistant:Guardo la panoramica.',
      'tool:Legge il dettaglio di skill:pdf:{"nome":"pdf"}',
      'assistant:Fatto.',
      'user:secondo',
      'assistant:Secondo.'
    ])
    // Una sola sessione di Claude Code (più la sonda dei modelli).
    expect(calls.filter((c) => c.options.includePartialMessages)).toHaveLength(1)
    // Salvata su disco, senza risposte a metà.
    await until(() => JSON.parse(readFileSync(path.join(dir, 'active.json'), 'utf8')).items.length === 6)
  })

  it('sessione persa: riparte da una vuota e lo dice', async () => {
    const { copilot, calls } = make(undefined, { failFirstResume: true })
    await ready(copilot)
    await copilot.setOptions('claude-opus-5-5', 'high')
    await copilot.say('uno')
    await until(() => copilot.state().status === 'idle')
    copilot.close()

    // L'app riparte: la conversazione si rilegge e il prossimo messaggio prova a riprendere la sessione.
    const again = make(undefined, { failFirstResume: true })
    await ready(again.copilot)
    expect(again.copilot.state().sessionId).toBe('sess-1')
    await again.copilot.say('due')
    await until(() => again.copilot.state().items.filter((i) => i.kind === 'assistant').length === 2)
    const chats = again.calls.filter((c) => c.options.includePartialMessages)
    expect(chats.map((c) => c.options.resume)).toEqual(['sess-1', undefined])
    expect(again.copilot.state().items.some((i) => i.kind === 'info' && /non trova più la sessione/.test(i.text))).toBe(true)
    expect(calls.length).toBeGreaterThan(0)
  })

  it('Interrompi, Compatta, Nuova, Cronologia e Riprendi', async () => {
    const reply: Reply = (t) => (t === '/compact' ? [msg({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual' } }), done()] : [init(), text(`m-${t}`, `Risposta a ${t}`), done()])
    const { copilot, calls } = make(reply)
    await ready(copilot)
    await copilot.setOptions('claude-opus-5-5', 'high')
    await copilot.say('uno')
    await until(() => copilot.state().status === 'idle')

    copilot.compact()
    await until(() => copilot.state().items.some((i) => i.kind === 'info' && /riassunto la conversazione/.test(i.text)))
    expect(calls.find((c) => c.options.includePartialMessages)!.sent).toContain('/compact')

    await copilot.stop()
    expect(calls.find((c) => c.options.includePartialMessages)!.interrupted).toBe(true)
    expect(copilot.state().items.at(-1)).toMatchObject({ kind: 'info', text: 'Interrotto.' })

    const first = copilot.state().items.length
    const fresh = copilot.reset()
    expect(fresh.items).toEqual([])
    expect(events.at(-1)).toMatchObject({ reset: true })
    const list = copilot.history()
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ title: 'uno', messages: 1, model: 'claude-opus-5-5' })
    expect(copilot.archived(list[0].id).items).toHaveLength(first)

    const back = copilot.resume(list[0].id)
    expect(back.items).toHaveLength(first)
    expect(back.sessionId).toBe('sess-1')
    // La conversazione vuota non va in archivio; quella ripresa ne esce.
    expect(copilot.history()).toHaveLength(0)
  })
})

describe('copilota: piani proposti', () => {
  type PlanItem = Extract<CopilotItem, { kind: 'plan' }>
  const plans = (c: ReturnType<typeof make>['copilot']) => c.state().items.filter((i): i is PlanItem => i.kind === 'plan')

  /** Claude chiama proponi_*: lo strumento (qui simulato) mette la scheda nella chat durante il turno. */
  async function withPlan(id = 'scope-1') {
    let copilot!: ReturnType<typeof make>['copilot']
    const reply: Reply = (t) => {
      if (t.endsWith('spegni pdf')) copilot.addPlan('Spegni pdf in a', { kind: 'scope', changes: [{ key: 'skill:pdf', repo: 'C:/a', value: 'off' }] }, plan(id))
      return [init(), text(`m-${t.length}`, 'Ecco il piano.'), done()]
    }
    const made = make(reply)
    copilot = made.copilot
    await ready(copilot)
    await copilot.setOptions('claude-opus-5-5', 'high')
    await copilot.say('spegni pdf')
    await until(() => copilot.state().status === 'idle')
    return made
  }

  it('fuori da un turno non si aggiungono piani', async () => {
    const { copilot } = make()
    await ready(copilot)
    expect(() => copilot.addPlan('x', { kind: 'realign' }, plan('p'))).toThrow(/chiusa/)
  })

  it('Applica solo le operazioni spuntate del piano, e l\u2019esito va a Claude col messaggio dopo', async () => {
    const { copilot, calls } = await withPlan()
    const [p] = plans(copilot)
    expect(p).toMatchObject({ title: 'Spegni pdf in a', status: 'ready' })
    expect(applied).toEqual([])

    await expect(copilot.applyPlan(p.id, ['estranea'])).rejects.toThrow(/Spunta/)
    await copilot.applyPlan(p.id, ['a1', 'estranea'])
    expect(applied).toEqual([{ id: 'scope-1', ids: ['a1'] }])
    expect(plans(copilot)[0]).toMatchObject({ status: 'applied', result: { applied: 1, backupId: 'b-1' }, reported: false })
    await expect(copilot.applyPlan(p.id, ['a1'])).rejects.toThrow(/già stato deciso/)

    await copilot.say('grazie')
    await until(() => copilot.state().status === 'idle')
    const sent = calls.find((c) => c.options.includePartialMessages)!.sent.at(-1)!
    expect(sent).toMatch(/^<esito dei piani>\n«Spegni pdf in a»: applicato dall’utente, 1 operazione eseguita su 2 proposte, backup b-1\.\n<\/esito dei piani>/)
    expect(sent.endsWith('grazie')).toBe(true)
    expect(plans(copilot)[0].reported).toBe(true)
    // Già riferito: non si ripete.
    await copilot.say('ancora')
    await until(() => copilot.state().status === 'idle')
    expect(calls.find((c) => c.options.includePartialMessages)!.sent.at(-1)).toBe('ancora')
  })

  it('Scarta, anteprima scaduta e Rigenera', async () => {
    const { copilot, calls } = await withPlan('scaduto-1')
    const id = plans(copilot)[0].id
    await copilot.applyPlan(id, ['a1', 'a2'])
    expect(plans(copilot)[0]).toMatchObject({ status: 'expired', error: expect.stringMatching(/rigenerala/) })

    await copilot.refreshPlan(id)
    expect(plans(copilot)[0]).toMatchObject({ status: 'ready', plan: { id: 'rifatto' } })
    expect(plans(copilot)[0].error).toBeUndefined()

    copilot.discardPlan(id)
    copilot.discardPlan(id)
    expect(plans(copilot)[0].status).toBe('discarded')
    await copilot.say('ok')
    await until(() => copilot.state().status === 'idle')
    expect(calls.find((c) => c.options.includePartialMessages)!.sent.at(-1)).toMatch(/«Spegni pdf in a»: scartato dall’utente\./)
  })

  it('dopo un riavvio un piano da decidere risulta scaduto', async () => {
    const { copilot } = await withPlan()
    copilot.close()
    const again = make().copilot
    expect(plans(again)[0].status).toBe('expired')
  })
})

describe('copilota: ambiente', () => {
  it('toglie CLAUDE_CONFIG_DIR e CODEX_HOME in qualunque maiuscolo', () => {
    expect(claudeEnv({ Path: 'p', claude_config_dir: 'x', CODEX_HOME: 'y', USERPROFILE: 'u', EMPTY: undefined })).toEqual({ Path: 'p', USERPROFILE: 'u' })
  })
})
