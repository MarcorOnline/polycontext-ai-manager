import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { COPILOT_EFFORTS, type CopilotContext, type CopilotEffort, type CopilotItem, type CopilotModel } from '@shared/types'
import { tr } from '@shared/i18n'
import { claudeEnv, command, run, runClient, type ClaudeBin, type SetupRun } from './claudeCode'
import { MCP_NAME, type CopilotMcp } from './mcpServer'

/**
 * Il Codex installato sul PC (M4, passo 4), con il login ChatGPT dell'utente, pilotato con `codex app-server`:
 * JSON-RPC su stdio, lo stesso protocollo dell'estensione per IDE (tipi da `codex app-server generate-ts`, Codex 0.176).
 * Come per Claude: cartella di lavoro vuota, sandbox in sola lettura, nessuna approvazione, nessun MCP, plugin, app o skill
 * dell'utente, solo il server MCP di PolyContext e la ricerca web. Verificato l'11/12/2026 sul PC di sviluppo:
 * nessuna shell, 0 skill, server dell'utente "disabled", apply_patch rifiutato ("writing is blocked by read-only sandbox").
 */

/** Variabile d'ambiente del processo app-server con il token del server MCP: non passa mai dalla riga di comando. */
export const CODEX_TOKEN_VAR = 'POLYCONTEXT_MCP_TOKEN'

/** POLYCONTEXT_CODEX, l'app Codex, i posti noti, il PATH. Un'installazione npm (codex.cmd) si usa tramite il suo codex.js. */
export function findCodex(env: NodeJS.ProcessEnv = process.env): string | null {
  const forced = env.POLYCONTEXT_CODEX?.trim()
  if (forced) return existsSync(forced) ? forced : null
  const home = os.homedir()
  const win = process.platform === 'win32'
  const local = env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local')
  const known = win
    ? [path.join(local, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'), path.join(home, '.local', 'bin', 'codex.exe')]
    : [path.join(home, '.local', 'bin', 'codex'), '/opt/homebrew/bin/codex', '/usr/local/bin/codex', '/Applications/Codex.app/Contents/Resources/codex']
  const found = known.find((f) => existsSync(f))
  if (found) return found
  const names = win ? ['codex.exe', 'codex.cmd'] : ['codex']
  for (const dir of (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean)) {
    for (const n of names) {
      const f = path.join(dir, n)
      if (!existsSync(f)) continue
      if (!f.endsWith('.cmd')) return f
      const js = path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
      if (existsSync(js)) return js
    }
  }
  return null
}

/** Un comando del Codex installato. Lo usa solo l'applicazione di un piano che installa un plugin, su clic dell'utente. */
export async function runCodexCommand(args: string[], cwd: string, opts: { install?: boolean } = {}, env = claudeEnv()): Promise<{ ok: boolean; out: string }> {
  const bin = findCodex(env)
  if (!bin) throw new Error(tr('Codex non trovato: installalo dal sito di OpenAI', 'Codex not found: install it from the OpenAI website'))
  return runClient(bin, args, cwd, opts, env)
}

/** stdout e stderr insieme: `codex login status` scrive su stderr. */
function output(bin: string, args: string[], env: Record<string, string>): Promise<{ code: number | null; out: string }> {
  const [cmd, a] = command(bin, args)
  return new Promise((resolve) => {
    execFile(cmd, a, { encoding: 'utf8', timeout: 20_000, windowsHide: true, env }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : null) : 0
      resolve({ code, out: `${stdout ?? ''}\n${stderr ?? ''}` })
    })
  })
}

/** Percorso, versione e accesso: `--version` e `login status` ("Logged in using ChatGPT", "Not logged in"). */
export async function probeCodex(env = claudeEnv()): Promise<ClaudeBin | null> {
  const bin = findCodex(env)
  if (!bin) return null
  const [ver, status] = await Promise.all([output(bin, ['--version'], env), output(bin, ['login', 'status'], env)])
  const loggedIn = /not logged in/i.test(status.out) ? false : /logged in/i.test(status.out) ? true : null
  return { path: bin, version: /(\d+\.\d+\.\d+)/.exec(ver.out)?.[1] ?? null, loggedIn }
}

/** `codex login`: apre il browser per l'accesso con ChatGPT e aspetta; onUrl riceve il link appena si conosce. */
export function loginCodex(bin: string, env: Record<string, string>, onUrl: (url: string) => void): SetupRun {
  let sent = false
  const [cmd, args] = command(bin, ['login'])
  return run(cmd, args, env, 10 * 60_000, (out) => {
    const url = /https:\/\/\S+/.exec(out)?.[0]
    if (url && !sent) {
      sent = true
      onUrl(url)
    }
  })
}

/** Un modello di `model/list` (solo i campi che servono). */
export interface CodexModelInfo {
  id: string
  model: string
  displayName: string
  hidden?: boolean
  isDefault?: boolean
  supportedReasoningEfforts?: { reasoningEffort: string }[]
}

const generation = (m: CodexModelInfo) => {
  const v = /(\d+)(?:\.(\d+))?/.exec(m.model)
  return v ? Number(v[1]) * 1000 + Number(v[2] ?? 0) : -1
}

/**
 * I modelli di Codex per l'assistente, come bestModels per Claude: solo quelli dell'ultima generazione,
 * il predefinito per primo; ragionamento ristretto ai livelli comuni ai due motori. Senza numeri di versione restano tutti.
 */
export function bestCodexModels(list: CodexModelInfo[]): CopilotModel[] {
  const out: (CopilotModel & { gen: number; def: boolean })[] = []
  for (const m of list) {
    if (m.hidden || out.some((x) => x.value === m.model)) continue
    const efforts = (m.supportedReasoningEfforts ?? []).map((e) => e.reasoningEffort).filter((e): e is CopilotEffort => COPILOT_EFFORTS.includes(e as CopilotEffort))
    if (efforts.length) out.push({ value: m.model, displayName: m.displayName || m.model, efforts, gen: generation(m), def: !!m.isDefault })
  }
  const top = Math.max(-1, ...out.map((m) => m.gen))
  const best = top >= 0 ? out.filter((m) => m.gen === top) : out
  const preferred = (m: CopilotModel) => Number(/^gpt-6\.3-astra$/i.test(m.value))
  return best.sort((a, b) => preferred(b) - preferred(a) || Number(b.def) - Number(a.def)).map(({ gen: _g, def: _d, ...m }) => m)
}

/**
 * La configurazione della sola sessione (campo `config` di thread/start e thread/resume, che si fonde con config.toml senza
 * scriverlo). I server dell'utente si spengono uno per uno: un `mcp_servers` nuovo si aggiunge alla tabella, non la sostituisce.
 */
export function codexIsolation(userServers: string[], mcpUrl: string): Record<string, unknown> {
  const off = Object.fromEntries(userServers.filter((n) => n !== MCP_NAME).map((n) => [n, { enabled: false }]))
  return {
    mcp_servers: { ...off, [MCP_NAME]: { url: mcpUrl, bearer_token_env_var: CODEX_TOKEN_VAR, enabled: true } },
    features: {
      shell_tool: false,
      unified_exec: false,
      view_image: false,
      code_mode_host: false,
      apps: false,
      plugins: false,
      memories: false,
      hooks: false,
      multi_agent: false,
      image_generation: false,
      computer_use: false,
      browser_use: false,
      in_app_browser: false,
      goals: false,
      tool_suggest: false,
      sleep_tool: false,
      request_permissions_tool: false,
      skip_host_skill_discovery: true
    },
    skills: { bundled: { enabled: false }, include_instructions: false },
    tools: { update_plan: { enabled: false }, experimental_request_user_input: { enabled: false } },
    project_doc_max_bytes: 0,
    web_search: 'live'
  }
}

// ---------------- JSON-RPC su stdio ----------------

/** Il canale verso `codex app-server`: una riga JSON per messaggio. Nei test è finto. */
export interface CodexTransport {
  send(line: string): void
  onLine(cb: (line: string) => void): void
  /** Il processo è finito: detail è la coda di stderr. */
  onExit(cb: (detail: string) => void): void
  kill(): void
}
export type SpawnCodex = (bin: string, env: Record<string, string>, cwd: string) => CodexTransport

export const spawnCodex: SpawnCodex = (bin, env, cwd) => {
  const [cmd, args] = command(bin, ['app-server'])
  const child = spawn(cmd, args, { env, cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  let buf = ''
  let err = ''
  const lines: ((l: string) => void)[] = []
  const exits: ((d: string) => void)[] = []
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (d: string) => {
    buf += d
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim()
      buf = buf.slice(i + 1)
      if (line) for (const cb of lines) cb(line)
    }
  })
  child.stderr.on('data', (d: Buffer) => void (err = (err + d.toString('utf8')).slice(-4000)))
  let gone = false
  const exit = (detail: string) => {
    if (gone) return
    gone = true
    for (const cb of exits) cb(detail)
  }
  child.on('error', (e) => exit(e.message))
  child.on('close', () => exit(err))
  child.stdin.on('error', () => undefined)
  return {
    send: (l) => void (!gone && child.stdin.write(`${l}\n`)),
    onLine: (cb) => void lines.push(cb),
    onExit: (cb) => void exits.push(cb),
    kill: () => void child.kill()
  }
}

type Json = Record<string, unknown>

class Rpc {
  private next = 0
  private wait = new Map<number, { ok: (v: Json) => void; ko: (e: Error) => void }>()
  private dead: string | null = null
  constructor(
    private t: CodexTransport,
    onNote: (method: string, params: Json) => void,
    onRequest: (method: string, params: Json) => unknown,
    onExit: (detail: string) => void
  ) {
    t.onLine((line) => {
      let m: Json
      try {
        m = JSON.parse(line) as Json
      } catch {
        return
      }
      const id = m.id as number | string | undefined
      if (typeof m.method === 'string') {
        if (id === undefined) return onNote(m.method, (m.params ?? {}) as Json)
        // Richiesta del server (approvazioni, domande): risposta subito, sempre un rifiuto.
        let result: unknown
        try {
          result = onRequest(m.method, (m.params ?? {}) as Json)
        } catch (e) {
          return t.send(JSON.stringify({ id, error: { code: -32601, message: (e as Error).message } }))
        }
        return t.send(JSON.stringify({ id, result }))
      }
      const w = typeof id === 'number' ? this.wait.get(id) : undefined
      if (!w) return
      this.wait.delete(id as number)
      const err = m.error as { message?: string } | undefined
      if (err) w.ko(new Error(err.message ?? tr('errore di Codex', 'Codex error')))
      else w.ok((m.result ?? {}) as Json)
    })
    t.onExit((detail) => {
      this.dead = detail.trim() || tr('processo terminato', 'process ended')
      for (const w of this.wait.values()) w.ko(new Error(tr(`Codex si è fermato: ${this.dead}`, `Codex stopped: ${this.dead}`)))
      this.wait.clear()
      onExit(this.dead)
    })
  }
  request(method: string, params: Json, timeoutMs = 60_000): Promise<Json> {
    if (this.dead !== null) return Promise.reject(new Error(tr(`Codex si è fermato: ${this.dead}`, `Codex stopped: ${this.dead}`)))
    const id = ++this.next
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.wait.delete(id)
        reject(new Error(tr(`Codex non ha risposto a ${method}`, `Codex didn't respond to ${method}`)))
      }, timeoutMs)
      this.wait.set(id, {
        ok: (v) => (clearTimeout(timer), resolve(v)),
        ko: (e) => (clearTimeout(timer), reject(e))
      })
      this.t.send(JSON.stringify({ id, method, params }))
    })
  }
  notify(method: string, params?: Json) {
    if (this.dead === null) this.t.send(JSON.stringify(params ? { method, params } : { method }))
  }
}

/** Le richieste che Codex può fare all'app: tutte rifiutate. La sandbox in sola lettura e approvalPolicy "never" bastano già. */
function refuse(method: string): unknown {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { decision: 'decline' }
    case 'applyPatchApproval':
    case 'execCommandApproval':
      return { decision: { denied: { rejection: 'PolyContext: l’assistente non scrive e non esegue comandi' } } }
    case 'mcpServer/elicitation/request':
      return { action: 'decline', content: null, _meta: null }
    default:
      throw new Error(`${method} non è supportato dall’assistente di PolyContext`)
  }
}

/** Avvio e handshake, poi un'azione; per leggere i modelli. Il processo si chiude sempre. */
export async function withCodex<T>(bin: ClaudeBin, env: Record<string, string>, cwd: string, version: string, spawnFn: SpawnCodex, fn: (rpc: Rpc) => Promise<T>): Promise<T> {
  mkdirSync(cwd, { recursive: true })
  const t = spawnFn(bin.path, env, cwd)
  const rpc = new Rpc(t, () => undefined, refuse, () => undefined)
  try {
    await rpc.request('initialize', { clientInfo: { name: 'polycontext', title: 'PolyContext', version }, capabilities: null }, 20_000)
    rpc.notify('initialized')
    return await fn(rpc)
  } finally {
    t.kill()
  }
}

export async function codexModels(bin: ClaudeBin, env: Record<string, string>, cwd: string, version: string, spawnFn: SpawnCodex = spawnCodex): Promise<CodexModelInfo[]> {
  return withCodex(bin, env, cwd, version, spawnFn, async (rpc) => {
    const all: CodexModelInfo[] = []
    let cursor: string | null = null
    for (let page = 0; page < 10; page++) {
      const r = await rpc.request('model/list', cursor ? { cursor } : {}, 20_000)
      all.push(...((r.data as CodexModelInfo[]) ?? []))
      cursor = (r.nextCursor as string | null) ?? null
      if (!cursor) break
    }
    return all
  })
}

// ---------------- Sessione ----------------

/** Quello che la sessione fa nella chat: le stesse righe e lo stesso stato del motore Claude. */
export interface CodexUi {
  add(item: CopilotItem): void
  update(id: string, fn: (i: CopilotItem) => CopilotItem, soon?: boolean): void
  has(id: string): boolean
  info(text: string): void
  error(text: string): void
  retry?(restart: boolean, error: unknown): void
  /** Fine del turno (o della compattazione). */
  idle(): void
  session(threadId: string, model: string | null): void
  context(c: CopilotContext): void
  /** La sessione non c'è più (processo finito o chiuso): la chat ne aprirà un'altra al prossimo messaggio. */
  closed(): void
  log(msg: string): void
  toolSummary(name: string, input: Record<string, unknown>): string
}

export interface CodexDriver {
  /** images: percorsi di screenshot salvati, mandati come localImage. */
  push(text: string, images?: string[]): void
  interrupt(): Promise<void>
  compact(): void
  close(): void
}

export interface CodexOpen {
  bin: ClaudeBin
  env: Record<string, string>
  work: string
  version: string
  mcp: CopilotMcp
  threadId: string | null
  model: string | null
  effort: CopilotEffort | null
  instructions: string
  spawn?: SpawnCodex
  ui: CodexUi
}

const LOST = /no (?:rollout|thread|conversation) found|(?:thread|rollout|conversation|session).{0,60}(?:not found|does not exist|could not be found)/i

function mcpResultText(item: Json): string {
  const err = item.error as { message?: string } | null
  if (err?.message) return err.message
  const content = ((item.result as Json | null)?.content as unknown[]) ?? []
  const t = content.map((c) => (c && typeof c === 'object' && 'text' in c ? String((c as { text: unknown }).text) : '')).filter(Boolean).join('\n')
  return t.length > 4000 ? `${t.slice(0, 4000)}\n…` : t
}

/** Una conversazione con `codex app-server`: un processo per conversazione, come una query del Claude Agent SDK. */
export function openCodex(o: CodexOpen): CodexDriver {
  const ui = o.ui
  mkdirSync(o.work, { recursive: true })
  const t = (o.spawn ?? spawnCodex)(o.bin.path, { ...o.env, [CODEX_TOKEN_VAR]: o.mcp.token }, o.work)
  let closed = false
  let threadId: string | null = null
  let turnId: string | null = null
  let compacting = false
  const queue: (() => void)[] = []

  const finish = () => {
    if (closed) return
    closed = true
    t.kill()
    ui.closed()
  }

  function onNote(method: string, p: Json) {
    if (closed || (p.threadId !== undefined && p.threadId !== threadId)) return // altri thread: sotto-agenti
    const item = p.item as (Json & { id: string; type: string }) | undefined
    switch (method) {
      case 'turn/started':
        turnId = ((p.turn as Json)?.id as string) ?? turnId
        return
      case 'item/started':
        if (!item) return
        if (item.type === 'agentMessage') {
          if (!ui.has(item.id)) ui.add({ id: item.id, kind: 'assistant', text: String(item.text ?? ''), done: false, at: new Date().toISOString() })
        } else if (item.type === 'mcpToolCall') {
          const name = `mcp__${item.server}__${item.tool}`
          ui.add({ id: item.id, kind: 'tool', name, summary: ui.toolSummary(name, (item.arguments ?? {}) as Record<string, unknown>), result: null, error: false, at: new Date().toISOString() })
        } else if (item.type === 'webSearch') {
          ui.add({ id: item.id, kind: 'tool', name: 'WebSearch', summary: ui.toolSummary('WebSearch', { query: item.query }), result: null, error: false, at: new Date().toISOString() })
        } else if (item.type === 'commandExecution' || item.type === 'fileChange') {
          // Non dovrebbe succedere (shell spenta, sandbox in sola lettura): si mostra comunque.
          const what = item.type === 'commandExecution' ? tr(`Comando: ${String(item.command ?? '').slice(0, 80)}`, `Command: ${String(item.command ?? '').slice(0, 80)}`) : tr('Modifica di file', 'File change')
          ui.add({ id: item.id, kind: 'tool', name: item.type, summary: what, result: null, error: false, at: new Date().toISOString() })
        }
        return
      case 'item/agentMessage/delta': {
        const id = p.itemId as string
        const piece = String(p.delta ?? '')
        if (!ui.has(id)) ui.add({ id, kind: 'assistant', text: piece, done: false, at: new Date().toISOString() })
        else ui.update(id, (i) => (i.kind === 'assistant' ? { ...i, text: i.text + piece } : i), true)
        return
      }
      case 'item/completed':
        if (!item) return
        if (item.type === 'agentMessage') {
          const text = String(item.text ?? '')
          if (ui.has(item.id)) ui.update(item.id, (i) => (i.kind === 'assistant' ? { ...i, text: text || i.text, done: true } : i))
          else if (text.trim()) ui.add({ id: item.id, kind: 'assistant', text, done: true, at: new Date().toISOString() })
        } else if (item.type === 'mcpToolCall') {
          ui.update(item.id, (i) => (i.kind === 'tool' ? { ...i, result: mcpResultText(item), error: item.status === 'failed' || !!item.error || (item.result as Json | undefined)?.isError === true } : i))
        } else if (item.type === 'webSearch') {
          ui.update(item.id, (i) => (i.kind === 'tool' ? { ...i, result: String(item.query ?? '') || tr('fatto', 'done'), error: false } : i))
        } else if (item.type === 'commandExecution' || item.type === 'fileChange') {
          ui.update(item.id, (i) => (i.kind === 'tool' ? { ...i, result: String(item.aggregatedOutput ?? item.status ?? ''), error: item.status !== 'completed' } : i))
        } else if (item.type === 'contextCompaction') {
          ui.info(
            compacting
              ? tr('Codex ha riassunto la conversazione per liberare contesto.', 'Codex summarized the conversation to free up context.')
              : tr('La conversazione era lunga: Codex ne ha fatto un riassunto per fare spazio.', 'The conversation was long: Codex summarized it to make room.')
          )
        }
        return
      case 'thread/tokenUsage/updated': {
        const u = p.tokenUsage as { last?: { totalTokens?: number }; modelContextWindow?: number | null } | undefined
        const tokens = u?.last?.totalTokens ?? 0
        const max = u?.modelContextWindow ?? 0
        if (max > 0) ui.context({ tokens, max, percent: Math.round((tokens / max) * 100) })
        return
      }
      case 'error': {
        const e = p.error as { message?: string } | undefined
        if (p.willRetry) ui.retry?.(false, e?.message)
        if (!p.willRetry && e?.message) ui.error(`Codex: ${e.message}`)
        return
      }
      case 'thread/compacted':
        // Se la compattazione non ha aperto un turno, finisce qui.
        if (compacting && !turnId) {
          compacting = false
          ui.idle()
        }
        return
      case 'turn/completed': {
        const turn = p.turn as { status?: string; error?: { message?: string } | null } | undefined
        if (turn?.status === 'failed') ui.error(tr(`Il turno si è fermato${turn.error?.message ? `: ${turn.error.message}` : ''}`, `The turn stopped${turn.error?.message ? `: ${turn.error.message}` : ''}`))
        turnId = null
        compacting = false
        ui.idle()
        return
      }
    }
  }

  const rpc = new Rpc(t, onNote, refuse, (detail) => {
    if (closed) return
    const tail = detail.split(/\r?\n/).filter((l) => l.trim()).slice(-6).join('\n')
    ui.error(tr(`Codex si è fermato${tail ? `:\n\n${tail}` : '.'}`, `Codex stopped${tail ? `:\n\n${tail}` : '.'}`))
    ui.log(`copilota: codex app-server terminato`)
    finish()
  })

  const fail = (what: string, e: unknown) => {
    if (closed) return
    ui.error(`${what}: ${(e as Error)?.message ?? String(e)}`)
    finish()
  }

  const ready = (async () => {
    await rpc.request('initialize', { clientInfo: { name: 'polycontext', title: 'PolyContext', version: o.version }, capabilities: null }, 20_000)
    rpc.notify('initialized')
    // I server MCP dell'utente, per spegnerli nella sola sessione.
    const conf = await rpc.request('config/read', { cwd: o.work }, 20_000)
    const servers = Object.keys(((conf.config as Json | undefined)?.mcp_servers as Json | undefined) ?? {})
    const params = { cwd: o.work, sandbox: 'read-only', approvalPolicy: 'never', config: codexIsolation(servers, o.mcp.url), developerInstructions: o.instructions, ...(o.model ? { model: o.model } : {}) }
    let r: Json | null = null
    if (o.threadId) {
      try {
        r = await rpc.request('thread/resume', { ...params, threadId: o.threadId, excludeTurns: true })
      } catch (e) {
        if (!LOST.test((e as Error).message)) throw e
        ui.retry?.(true, e)
        ui.info(
          tr(
            'Codex non trova più la sessione precedente: il messaggio riparte da una sessione vuota. Qui la conversazione resta da rileggere.',
            'Codex can no longer find the previous session: the message starts over in an empty session. The conversation stays here to read back.'
          )
        )
      }
    }
    r ??= await rpc.request('thread/start', params)
    threadId = ((r.thread as Json)?.id as string) ?? null
    if (!threadId) throw new Error(tr('Codex non ha aperto la sessione', 'Codex didn\'t open the session'))
    ui.session(threadId, (r.model as string) ?? o.model)
    ui.log(`copilota: Codex ${o.bin.version ?? ''}${o.threadId === threadId ? ` (riprende ${threadId})` : ''}`)
  })()
  ready.then(
    () => queue.splice(0).forEach((f) => f()),
    (e) => fail(tr('Impossibile avviare Codex', 'Could not start Codex'), e)
  )
  const whenReady = (f: () => void) => (threadId ? f() : queue.push(f))

  return {
    push(text, images = []) {
      whenReady(() => {
        rpc
          .request('turn/start', {
            threadId,
            input: [{ type: 'text', text, text_elements: [] }, ...images.map((path) => ({ type: 'localImage', path }))],
            ...(o.model ? { model: o.model } : {}),
            ...(o.effort ? { effort: o.effort } : {})
          })
          .then(
            (r) => void (turnId ??= ((r.turn as Json)?.id as string) ?? null),
            (e) => {
              ui.error(tr(`Codex non ha accettato il messaggio: ${(e as Error).message}`, `Codex didn't accept the message: ${(e as Error).message}`))
              ui.idle()
            }
          )
      })
    },
    async interrupt() {
      if (!threadId || !turnId) return
      await rpc.request('turn/interrupt', { threadId, turnId }, 10_000).catch(() => undefined)
    },
    compact() {
      whenReady(() => {
        compacting = true
        rpc.request('thread/compact/start', { threadId }).catch((e) => {
          compacting = false
          ui.error(tr(`Impossibile compattare: ${(e as Error).message}`, `Could not compact: ${(e as Error).message}`))
          ui.idle()
        })
      })
    },
    close() {
      if (closed) return
      closed = true
      t.kill()
    }
  }
}
