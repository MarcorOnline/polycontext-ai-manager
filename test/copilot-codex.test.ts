import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { Diagnostics } from '../src/main/core/diagnostics'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CopilotEvent, CopilotOptions } from '@shared/types'
import { copilotWorkDir, createCopilot } from '../src/main/copilot/chat'
import { claudeEnv, type ClaudeBin } from '../src/main/copilot/claudeCode'
import { bestCodexModels, CODEX_TOKEN_VAR, codexIsolation, type CodexTransport, type SpawnCodex } from '../src/main/copilot/codex'

// codex app-server finto: nessun processo. Registra le richieste, risponde come Codex 0.176 e lascia al test
// le notifiche del turno.

type Msg = { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown }

interface Server {
  bin: string
  env: Record<string, string>
  cwd: string
  got: Msg[]
  /** Risposte del client alle richieste del server. */
  answers: Msg[]
  note(method: string, params: Record<string, unknown>): void
  ask(method: string, params: Record<string, unknown>): void
  /** Il processo finisce (come se si chiudesse da solo). */
  kill(): void
  killed: boolean
}

const MODELS = [
  { id: 'gpt-6.2-sol', model: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', hidden: false, isDefault: true, supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map((reasoningEffort) => ({ reasoningEffort })) },
  { id: 'gpt-6.2-astra', model: 'gpt-6.2-astra', displayName: 'GPT-6.2-Astra', hidden: false, isDefault: false, supportedReasoningEfforts: ['low', 'high'].map((reasoningEffort) => ({ reasoningEffort })) },
  { id: 'gpt-6-luna', model: 'gpt-6-luna', displayName: 'GPT-6-Luna', hidden: false, isDefault: false, supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
  { id: 'gpt-6.2-x', model: 'gpt-6.2-x', displayName: 'Nascosto', hidden: true, isDefault: false, supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }
]

function fakeCodex(opts: { resumeFails?: boolean } = {}) {
  const servers: Server[] = []
  let thread = 0
  const spawn: SpawnCodex = (bin, env, cwd) => {
    let onLine: (l: string) => void = () => undefined
    let onExit: (d: string) => void = () => undefined
    const s: Server = {
      bin,
      env,
      cwd,
      got: [],
      answers: [],
      killed: false,
      kill: () => t.kill(),
      note: (method, params) => onLine(JSON.stringify({ method, params })),
      ask: (method, params) => onLine(JSON.stringify({ id: `srv-${s.answers.length}`, method, params }))
    }
    servers.push(s)
    const reply = (id: Msg['id'], result: unknown) => queueMicrotask(() => onLine(JSON.stringify({ id, result })))
    const fail = (id: Msg['id'], message: string) => queueMicrotask(() => onLine(JSON.stringify({ id, error: { code: -32600, message } })))
    const t: CodexTransport = {
      send(line) {
        const m = JSON.parse(line) as Msg
        if (m.method === undefined) return void s.answers.push(m)
        s.got.push(m)
        switch (m.method) {
          case 'initialize':
            return reply(m.id, { userAgent: 'fake', codexHome: 'C:/u/.codex' })
          case 'model/list':
            return reply(m.id, { data: MODELS, nextCursor: null })
          case 'config/read':
            return reply(m.id, { config: { mcp_servers: { brevo: { url: 'https://x' }, crm: { command: 'node' } } }, origins: {}, layers: null })
          case 'thread/start':
            return reply(m.id, { thread: { id: `thr-${++thread}` }, model: (m.params?.model as string) ?? 'gpt-6.2-sol' })
          case 'thread/resume':
            if (opts.resumeFails) return fail(m.id, `no rollout found for thread id ${String(m.params?.threadId)}`)
            return reply(m.id, { thread: { id: m.params?.threadId }, model: 'gpt-6.2-sol' })
          case 'turn/start':
            return reply(m.id, { turn: { id: `turn-${s.got.filter((x) => x.method === 'turn/start').length}`, status: 'inProgress' } })
          default:
            return reply(m.id, {})
        }
      },
      onLine: (cb) => void (onLine = cb),
      onExit: (cb) => void (onExit = cb),
      kill: () => {
        s.killed = true
        onExit('')
      }
    }
    return t
  }
  return { servers, spawn }
}

const BIN: ClaudeBin = { path: 'C:/fake/codex.exe', version: '0.176.0', loggedIn: true }
let dir: string
let events: CopilotEvent[]
let options: CopilotOptions

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'pc-codex-'))
  events = []
  options = { engine: 'codex', model: null, effort: null, autoApply: false }
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function make(fake = fakeCodex(), codexBin: ClaudeBin | null = BIN, diagnostics?: Diagnostics) {
  const copilot = createCopilot({
    diagnostics,
    dir,
    version: '0.5.1',
    send: (e) => events.push(e),
    log: () => undefined,
    getOptions: () => options,
    saveOptions: async (o) => void (options = o),
    startMcp: async () => ({ url: 'http://127.0.0.1:5555/mcp', token: 'tok-segreto', close: async () => undefined }),
    runQuery: (() => {
      throw new Error('Claude non deve partire')
    }) as never,
    probe: async () => ({ path: 'C:/fake/claude.exe', version: '2.1.341', loggedIn: true }),
    codex: { probe: async () => codexBin, spawn: fake.spawn },
    makePlan: async () => {
      throw new Error('no')
    },
    applyPlan: async () => {
      throw new Error('no')
    },
    env: () => claudeEnv({ PATH: 'x', CLAUDE_CONFIG_DIR: 'C:/orca/profilo', CODEX_HOME: 'C:/orca/codex', HOME: 'C:/u' })
  })
  return { copilot, fake }
}

const until = async (cond: () => boolean, ms = 2000) => {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 5))
  }
}

async function readyCodex(c: ReturnType<typeof make>['copilot']) {
  c.state()
  await until(() => c.state().status !== 'checking')
  await c.setOptions('gpt-6.2-sol', 'high')
}

describe('copilota con Codex: modelli e isolamento', () => {
  it('preferisce Astra 6.3 al default del client', () => {
    const models = MODELS.map(m => ({ ...m, model: m.model.replace('6.2', '6.3') }))
    expect(bestCodexModels(models)[0].value).toBe('gpt-6.3-astra')
  })

  it('ammette solo i modelli dell’ultima generazione, il predefinito per primo, con i livelli comuni ai due motori', () => {
    expect(bestCodexModels(MODELS)).toEqual([
      { value: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { value: 'gpt-6.2-astra', displayName: 'GPT-6.2-Astra', efforts: ['low', 'high'] }
    ])
  })

  it('spegne i server MCP dell’utente nella sola sessione e aggiunge PolyContext con il token in una variabile d’ambiente', () => {
    const c = codexIsolation(['brevo', 'polycontext', 'crm'], 'http://127.0.0.1:5555/mcp')
    expect(c.mcp_servers).toEqual({
      brevo: { enabled: false },
      crm: { enabled: false },
      polycontext: { url: 'http://127.0.0.1:5555/mcp', bearer_token_env_var: CODEX_TOKEN_VAR, enabled: true }
    })
    expect(c.features).toMatchObject({ shell_tool: false, unified_exec: false, apps: false, plugins: false, hooks: false, multi_agent: false })
    expect(c.skills).toEqual({ bundled: { enabled: false }, include_instructions: false })
    expect(JSON.stringify(c)).not.toContain('tok-segreto')
  })
})

describe('copilota con Codex: conversazione', () => {
  it('senza Codex lo dice senza proporre di installarlo; senza accesso propone l’accesso con ChatGPT', async () => {
    const missing = make(fakeCodex(), null).copilot
    missing.state()
    await until(() => missing.state().status !== 'checking')
    expect(missing.state()).toMatchObject({ status: 'unavailable', fix: null, engine: 'codex' })
    expect(missing.state().problem).toMatch(/serve Codex/)

    const out = make(fakeCodex(), { ...BIN, loggedIn: false }).copilot
    out.state()
    await until(() => out.state().status !== 'checking')
    expect(out.state()).toMatchObject({ status: 'unavailable', fix: 'login' })
    expect(out.state().problem).toMatch(/Accedi a ChatGPT/)
  })

  it('cambiando motore azzera modello e ragionamento; i modelli si leggono con model/list', async () => {
    options = { engine: 'claude', model: 'claude-opus-5-5', effort: 'high', autoApply: false }
    const { copilot, fake } = make()
    await copilot.setOptions(null, null, 'codex')
    expect(options).toEqual({ engine: 'codex', model: null, effort: null, autoApply: false })
    expect(copilot.state().engine).toBe('codex')
    const models = await copilot.models()
    expect(models.map((m) => m.value)).toEqual(['gpt-6.2-sol', 'gpt-6.2-astra'])
    expect(fake.servers[0].got.map((m) => m.method)).toEqual(['initialize', 'initialized', 'model/list'])
    expect(fake.servers[0].killed).toBe(true)
    await expect(copilot.setOptions('gpt-6-luna', 'low')).rejects.toThrow(/non disponibile/)
  })

  it('registra il retry di Codex e la cancellazione di uno strumento in corso', async () => {
    const { copilot, fake } = make(undefined, BIN, new Diagnostics(dir, '0.8.8'))
    await readyCodex(copilot)
    fake.servers.length = 0
    await copilot.say('riservato')
    await until(() => fake.servers[0]?.got.some((m) => m.method === 'turn/start'))
    const s = fake.servers[0]
    s.note('turn/started', { threadId: 'thr-1', turn: { id: 'turn-1' } })
    s.note('error', { threadId: 'thr-1', error: { message: 'timeout riservato' }, willRetry: true })
    s.note('item/started', { threadId: 'thr-1', turnId: 'turn-1', item: { type: 'webSearch', id: 'call', query: 'riservato' } })
    await copilot.stop()
    copilot.close()
    const folder = path.join(dir, 'diagnostics')
    const raw = readdirSync(folder).sort().map(name => readFileSync(path.join(folder, name), 'utf8')).join('')
    expect(raw).not.toContain('riservato')
    expect(raw.trim().split('\n').map(line => JSON.parse(line))).toMatchObject([
      { event: 'chat.turn', outcome: 'start', engine: 'codex' },
      { event: 'chat.retry', cause: 'timeout' },
      { event: 'chat.tool', outcome: 'start', tool: 'WebSearch' },
      { event: 'chat.tool', outcome: 'cancelled' },
      { event: 'chat.turn', outcome: 'cancelled', model: 'gpt-6.2-sol' }
    ])
  })

  it('apre una sessione isolata, in sola lettura, e trasforma le notifiche in righe della chat', async () => {
    const { copilot, fake } = make()
    await readyCodex(copilot)
    fake.servers.length = 0 // il processo di model/list
    await copilot.say('Quali skill pesano di più?', 'Scheda: Inventario')
    await until(() => fake.servers[0]?.got.some((m) => m.method === 'turn/start'))
    const s = fake.servers[0]

    // Ambiente: senza CLAUDE_CONFIG_DIR e CODEX_HOME, con il token solo nella variabile; cartella di lavoro dedicata.
    expect(s.env.CLAUDE_CONFIG_DIR).toBeUndefined()
    expect(s.env.CODEX_HOME).toBeUndefined()
    expect(s.env[CODEX_TOKEN_VAR]).toBe('tok-segreto')
    expect(s.cwd).toBe(copilotWorkDir(dir))

    const start = s.got.find((m) => m.method === 'thread/start')!.params!
    expect(start).toMatchObject({ cwd: copilotWorkDir(dir), sandbox: 'read-only', approvalPolicy: 'never', model: 'gpt-6.2-sol' })
    expect((start.config as { mcp_servers: unknown }).mcp_servers).toEqual({
      brevo: { enabled: false },
      crm: { enabled: false },
      polycontext: { url: 'http://127.0.0.1:5555/mcp', bearer_token_env_var: CODEX_TOKEN_VAR, enabled: true }
    })
    expect(String(start.developerInstructions)).toMatch(/proponi_\*/)
    expect(JSON.stringify(s.got)).not.toContain('tok-segreto')

    const turn = s.got.find((m) => m.method === 'turn/start')!.params!
    expect(turn).toMatchObject({ threadId: 'thr-1', model: 'gpt-6.2-sol', effort: 'high' })
    const sent = (turn.input as { text: string }[])[0].text
    expect(sent).toContain('<contesto dell’app>\nScheda: Inventario')
    expect(sent).toContain('Quali skill pesano di più?')

    // Il turno: uno strumento di PolyContext, testo in streaming, consumo del contesto, fine.
    const T = { threadId: 'thr-1', turnId: 'turn-1' }
    s.note('turn/started', { threadId: 'thr-1', turn: { id: 'turn-1' } })
    s.note('item/started', { ...T, item: { type: 'mcpToolCall', id: 'call-1', server: 'polycontext', tool: 'panoramica', arguments: {}, status: 'inProgress' } })
    s.note('item/completed', { ...T, item: { type: 'mcpToolCall', id: 'call-1', server: 'polycontext', tool: 'panoramica', status: 'completed', result: { content: [{ type: 'text', text: '{"skill": 42}' }] }, error: null } })
    s.note('item/started', { ...T, item: { type: 'agentMessage', id: 'msg-1', text: '' } })
    s.note('item/agentMessage/delta', { ...T, itemId: 'msg-1', delta: 'Le più ' })
    s.note('item/agentMessage/delta', { ...T, itemId: 'msg-1', delta: 'pesanti…' })
    s.note('item/completed', { ...T, item: { type: 'agentMessage', id: 'msg-1', text: 'Le più pesanti sono docx e pdf.' } })
    // Un sotto-agente (altro thread) non entra nella chat.
    s.note('item/agentMessage/delta', { threadId: 'thr-altro', turnId: 'x', itemId: 'msg-x', delta: 'no' })
    s.note('thread/tokenUsage/updated', { ...T, tokenUsage: { last: { totalTokens: 23_750 }, modelContextWindow: 475_000 } })
    expect(copilot.state().status).toBe('running')
    s.note('turn/completed', { threadId: 'thr-1', turn: { id: 'turn-1', status: 'completed', error: null } })

    const st = copilot.state()
    expect(st.status).toBe('idle')
    expect(st).toMatchObject({ engine: 'codex', sessionId: 'thr-1', model: 'gpt-6.2-sol', effort: 'high', context: { tokens: 23_750, max: 475_000, percent: 5 } })
    const kinds = st.items.map((i) => (i.kind === 'tool' ? `tool:${i.summary}:${i.result}` : i.kind === 'assistant' ? `assistant:${i.text}:${i.done}` : i.kind))
    expect(kinds).toEqual(['user', 'tool:Legge la panoramica:{"skill": 42}', 'assistant:Le più pesanti sono docx e pdf.:true'])

    // Approvazioni: sempre rifiutate.
    s.ask('item/commandExecution/requestApproval', { threadId: 'thr-1', command: 'dir' })
    s.ask('item/tool/requestUserInput', { threadId: 'thr-1' })
    expect(s.answers[0]).toMatchObject({ result: { decision: 'decline' } })
    expect(s.answers[1]).toHaveProperty('error')

    // Il secondo messaggio usa lo stesso processo e lo stesso thread.
    await copilot.say('E per Codex?')
    await until(() => s.got.filter((m) => m.method === 'turn/start').length === 2)
    expect(fake.servers).toHaveLength(1)

    // Interrompi: turn/interrupt sul turno in corso.
    s.note('turn/started', { threadId: 'thr-1', turn: { id: 'turn-2' } })
    await copilot.stop()
    expect(s.got.find((m) => m.method === 'turn/interrupt')?.params).toEqual({ threadId: 'thr-1', turnId: 'turn-2' })

    // La conversazione salvata ricorda motore e thread; l'archivio mostra il motore.
    copilot.close()
    const saved = JSON.parse(readFileSync(path.join(dir, 'active.json'), 'utf8'))
    expect(saved).toMatchObject({ engine: 'codex', sessionId: 'thr-1' })
    expect(s.killed).toBe(true)
  })

  it('gli screenshot incollati vanno a Codex come localImage, dal file salvato', async () => {
    const { copilot, fake } = make()
    await readyCodex(copilot)
    await copilot.say('guarda', undefined, [{ mime: 'image/png', data: 'iVBORw0KGgo=' }])
    // Il primo app-server finto è quello che ha letto i modelli: la sessione è quello con turn/start.
    await until(() => fake.servers.some((x) => x.got.some((m) => m.method === 'turn/start')))
    const input = (fake.servers.flatMap((x) => x.got).find((m) => m.method === 'turn/start')!.params as { input: { type: string; path?: string; text?: string }[] }).input
    expect(input.map((i) => i.type)).toEqual(['text', 'localImage'])
    expect(input[0].text).toMatch(/<immagini>Uno screenshot/)
    expect(input[1].path).toMatch(/images[\\/][0-9a-f-]{36}\.png$/)
    expect(readFileSync(input[1].path!).toString('base64')).toBe('iVBORw0KGgo=')
    copilot.close()
  })

  it('una conversazione di Codex resta di Codex anche se poi si sceglie Claude per le nuove', async () => {
    const { copilot, fake } = make()
    await readyCodex(copilot)
    await copilot.say('ciao')
    await until(() => fake.servers.some((x) => x.got.some((m) => m.method === 'turn/start')))
    options = { engine: 'claude', model: null, effort: null, autoApply: false }
    expect(copilot.state(true).engine).toBe('codex')
    copilot.reset()
    expect(copilot.state(true).engine).toBe('claude')
    expect(copilot.history()[0]).toMatchObject({ engine: 'codex', model: 'gpt-6.2-sol' })
    copilot.close()
  })

  it('riprende il thread salvato; se Codex non lo trova più riparte da uno nuovo e lo dice', async () => {
    const first = make()
    await readyCodex(first.copilot)
    await first.copilot.say('ciao')
    await until(() => first.fake.servers.some((x) => x.got.some((m) => m.method === 'turn/start')))
    first.fake.servers.at(-1)!.note('turn/completed', { threadId: 'thr-1', turn: { id: 'turn-1', status: 'completed' } })
    first.copilot.close()

    const again = make()
    again.copilot.state()
    await until(() => again.copilot.state().status !== 'checking')
    await again.copilot.say('di nuovo')
    await until(() => again.fake.servers[0]?.got.some((m) => m.method === 'turn/start'))
    expect(again.fake.servers[0].got.find((m) => m.method === 'thread/resume')?.params).toMatchObject({ threadId: 'thr-1', sandbox: 'read-only', approvalPolicy: 'never' })
    again.copilot.close()

    const lost = make(fakeCodex({ resumeFails: true }))
    lost.copilot.state()
    await until(() => lost.copilot.state().status !== 'checking')
    await lost.copilot.say('ancora')
    await until(() => lost.fake.servers[0]?.got.some((m) => m.method === 'turn/start'))
    const methods = lost.fake.servers[0].got.map((m) => m.method)
    expect(methods).toContain('thread/resume')
    expect(methods).toContain('thread/start')
    expect(lost.copilot.state().items.some((i) => i.kind === 'info' && /non trova più la sessione/.test(i.text))).toBe(true)
    expect(lost.copilot.state().sessionId).toBe('thr-1')
    lost.copilot.close()
  })

  it('se app-server si ferma lo dice e il messaggio successivo apre un processo nuovo', async () => {
    const { copilot, fake } = make()
    await readyCodex(copilot)
    fake.servers.length = 0
    await copilot.say('ciao')
    await until(() => fake.servers[0]?.got.some((m) => m.method === 'turn/start'))
    fake.servers[0].kill()
    // kill() del finto chiama onExit come un processo terminato
    await until(() => copilot.state().status === 'idle')
    expect(copilot.state().items.some((i) => i.kind === 'error' && /Codex si è fermato/.test(i.text))).toBe(true)
    await copilot.say('di nuovo')
    await until(() => fake.servers.length === 2 && fake.servers[1].got.some((m) => m.method === 'turn/start'))
    expect(fake.servers[1].got.find((m) => m.method === 'thread/resume')).toBeDefined()
    copilot.close()
  })
})
