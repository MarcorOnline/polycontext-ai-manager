import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { query, type McpServerConfig, type Query } from '@anthropic-ai/claude-agent-sdk'
import { claudeMcpTarget, type ClaudeMcpReport, type ClaudeMcpState, type ClaudeMcpTarget } from '@shared/claudeMcp'
import { claudePluginState, claudePluginStates } from '@shared/budget'
import { tr } from '@shared/i18n'
import type { EditOp, Instance, Inventory, McpServerDef } from '@shared/types'
import { atLeast, claudeEnv, command, findClaude } from '../copilot/claudeCode'
import { normalize, readJson } from '../core/fsutil'
import { runTool } from '../scout/proc'

/**
 * Stato e accesso dei server MCP in Claude Code (~/.claude), chiesti al Claude Code installato.
 * `claude mcp list` e `claude mcp get` avviano i server locali già approvati: prima serve il consenso dell'utente.
 *
 * L'accesso non usa `claude mcp login`: senza un terminale si rifiuta di partire («this isn't an interactive terminal»,
 * verificato il 25/12/2026 con la 2.1.358). Si usa la richiesta mcp_authenticate dell'Agent SDK, in una sessione isolata con quel solo
 * server e nessun messaggio al modello: le credenziali finiscono dove le mette Claude, e `claude mcp get` le riconosce.
 * Lo controlla test/mcp-login-e2e.test.ts.
 */

/** Da questa versione l'SDK passa i server fuori dalla riga di comando: gli header non compaiono fra i processi. */
const MIN_VERSION = '2.1.326'
const LIST_TIMEOUT_MS = 90_000
export const LOGIN_TIMEOUT_MS = 5 * 60_000

/** La dicitura di stato di `claude mcp`, senza simbolo. */
export function mcpState(text: string): ClaudeMcpState {
  const t = text.toLowerCase()
  if (/needs auth/.test(t)) return 'needs-auth'
  if (/pending approval/.test(t)) return 'pending'
  if (/rejected/.test(t)) return 'rejected'
  if (/not checked/.test(t)) return 'unchecked'
  if (/disabled/.test(t)) return 'disabled'
  if (/fail|error|timed? ?out/.test(t)) return 'failed'
  if (/^\W*(connected|cached)/.test(t)) return 'connected'
  return 'unknown'
}

/** Righe `nome: indirizzo o comando - ✔ Stato`. L'indirizzo si scarta: può contenere segreti. */
export function parseMcpList(out: string): { name: string; state: ClaudeMcpState }[] {
  const rows: { name: string; state: ClaudeMcpState }[] = []
  for (const line of out.split(/\r?\n/)) {
    const m = /^(\S.*?): .* - ((?:[✔✓!✘✗×⏸○⊘] )?[A-Za-z].*)$/u.exec(line)
    if (m) rows.push({ name: m[1], state: mcpState(m[2]) })
  }
  return rows
}

export function parseMcpGet(out: string): ClaudeMcpState {
  const m = /^\s+Status: (.+)$/m.exec(out)
  if (m) return mcpState(m[1])
  return /No MCP server/i.test(out) ? 'missing' : 'unknown'
}

/** Solo https, o http verso questo PC: l'indirizzo lo decide il server MCP. */
export function safeAuthUrl(raw: unknown): string | undefined {
  try {
    const u = new URL(String(raw))
    return u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) ? u.href : undefined
  } catch {
    return undefined
  }
}

/** Le modifiche che approvano un server del .mcp.json per l'utente: lo aggiungono agli approvati e lo tolgono dai rifiutati. */
export async function approvalOps(project: string, name: string, stateJson: string): Promise<EditOp[]> {
  type Lists = { disabledMcpjsonServers?: unknown }
  const off = (x?: Lists) => Array.isArray(x?.disabledMcpjsonServers) && x.disabledMcpjsonServers.includes(name)
  const local = path.join(project, '.claude', 'settings.local.json')
  const ops: EditOp[] = [{ op: 'push', file: local, key: ['enabledMcpjsonServers'], value: name }]
  if (off(await readJson<Lists>(local))) ops.push({ op: 'pull', file: local, key: ['disabledMcpjsonServers'], value: name })
  for (const [p, v] of Object.entries((await readJson<{ projects?: Record<string, Lists> }>(stateJson))?.projects ?? {}))
    if (normalize(p) === normalize(project) && off(v)) ops.push({ op: 'pull', file: stateJson, key: ['projects', p, 'disabledMcpjsonServers'], value: name })
  return ops
}

/** La voce com'è scritta nel file: Claude riconosce le credenziali da nome e configurazione, variabili comprese. */
async function rawEntry(inst: Instance, target: ClaudeMcpTarget, def: McpServerDef): Promise<McpServerConfig> {
  type Servers = { mcpServers?: Record<string, unknown>; projects?: Record<string, { mcpServers?: Record<string, unknown> }> }
  const json = await readJson<Servers>(inst.path)
  const local = target.project && Object.entries(json?.projects ?? {}).find(([p]) => normalize(p) === normalize(target.project!))?.[1]
  const e = (local || json)?.mcpServers?.[inst.name] as { url?: unknown } | undefined
  if (typeof e?.url === 'string') return e as McpServerConfig
  return { type: def.transport as 'http', url: def.url!, ...(def.headers ? { headers: def.headers } : {}) }
}

/** Le richieste dell'SDK per l'accesso ai server: ci sono, ma non nei suoi tipi pubblici. */
type AuthQuery = Query & { mcpAuthenticate?(name: string): Promise<{ authUrl?: string; requiresUserAction?: boolean } | undefined> }

export interface ClaudeMcpDeps {
  inventory(): Inventory | null
  /** Definizione con i valori veri, per hash. */
  def(hash: string): McpServerDef | undefined
  /** Consenso ad avviare i server locali elencati (finestra di sistema). Assente: mai. */
  confirm?(where: string, commands: string[]): Promise<boolean>
  openUrl(url: string): Promise<void>
  onChange(r: ClaudeMcpReport): void
  /** Cartella vuota per la sessione dell'accesso. */
  workDir: string
  /** Nei test finti. */
  run?(args: string[], cwd: string): Promise<{ out: string; timedOut: boolean }>
  runQuery?: typeof query
  env?(): Record<string, string>
  loginTimeoutMs?: number
}

export class ClaudeMcp {
  private states = new Map<string, { state: ClaudeMcpState; checkedAt: string }>()
  private connectors?: ClaudeMcpReport['connectors']
  private login?: { id: string; abort: AbortController }

  constructor(private deps: ClaudeMcpDeps) {}

  report(): ClaudeMcpReport {
    return {
      servers: [...this.states].map(([id, s]) => ({ id, ...s })),
      ...(this.connectors && { connectors: this.connectors }),
      ...(this.login && { login: this.login.id })
    }
  }

  private changed() {
    this.deps.onChange(this.report())
  }

  private set(id: string, state: ClaudeMcpState) {
    this.states.set(id, { state, checkedAt: new Date().toISOString() })
    this.changed()
  }

  /** Lo stato non vale più (approvazione o accesso appena cambiati). */
  forget(id: string): void {
    if (this.states.delete(id)) this.changed()
  }

  target(id: string): { inst: Instance; target: ClaudeMcpTarget } {
    const inv = this.deps.inventory()
    const inst = inv?.instances.find((i) => i.id === id)
    const target = inv && inst && claudeMcpTarget(inv, inst)
    if (!target) throw new Error(tr('Questo server non è fra quelli di Claude Code: aggiorna la scansione.', 'This server is not one of Claude Code’s: refresh the scan.'))
    return { inst, target }
  }

  private env() {
    return this.deps.env?.() ?? claudeEnv()
  }

  private async run(args: string[], cwd: string): Promise<{ out: string; timedOut: boolean }> {
    if (this.deps.run) return this.deps.run(args, cwd)
    const [cmd, a] = command(this.bin(), args)
    const r = await runTool(cmd, a, { timeoutMs: LIST_TIMEOUT_MS, env: this.env(), cwd })
    return { out: `${r.out}\n${r.err}`, timedOut: r.timedOut }
  }

  private bin(): string {
    const bin = findClaude(this.env())
    if (!bin) throw new Error(tr('Claude Code non trovato: installalo dal pannello dell’assistente AI', 'Claude Code not found: install it from the AI assistant panel'))
    return bin
  }

  private async consent(where: string, insts: Instance[]): Promise<void> {
    const commands = insts.map((i) => `${i.name}: ${[i.mcp?.command, ...(i.mcp?.args ?? [])].join(' ')}`)
    if (!(await this.deps.confirm?.(where, commands))) throw new Error(tr('Verifica annullata dall’utente.', 'Check cancelled by the user.'))
  }

  /** Lo stato di un server in Claude. Un server remoto si contatta soltanto; per uno locale serve il consenso, perché parte. */
  async check(id: string): Promise<ClaudeMcpState> {
    const { inst, target } = this.target(id)
    const cwd = target.project ?? os.homedir()
    if (!target.remote) await this.consent(cwd, [inst])
    const r = await this.run(['mcp', 'get', target.name], cwd)
    const state = r.timedOut ? 'failed' : parseMcpGet(r.out)
    this.set(id, state)
    return state
  }

  /** Tutti i server che Claude vede nel progetto (o fuori da ogni progetto), connettori di claude.ai compresi. Sempre con il consenso. */
  async list(project?: string): Promise<{ name: string; state: ClaudeMcpState }[]> {
    const inv = this.deps.inventory()
    const cwd = project ?? os.homedir()
    const here = (inv?.instances ?? []).flatMap((inst) => {
      const target = claudeMcpTarget(inv!, inst)
      return target && (!target.project || (project && normalize(target.project) === normalize(project))) ? [{ inst, target }] : []
    })
    await this.consent(cwd, here.filter((x) => x.inst.enabled && !x.target.remote).map((x) => x.inst))
    const r = await this.run(['mcp', 'list'], cwd)
    const rows = parseMcpList(r.out)
    if (!rows.length && r.timedOut) throw new Error(tr('Claude Code non ha risposto in tempo.', 'Claude Code did not answer in time.'))
    const checkedAt = new Date().toISOString()
    // Con lo stesso nome Claude ne tiene uno: quello del progetto vince su quello dell'utente, se non è spento.
    // Fra due plugin omonimi risponde quello che nel progetto prevale.
    const plugins = inv ? claudePluginStates(inv, 'claude', project) : new Map()
    const rank = (x: (typeof here)[number]) => (!x.inst.enabled ? -2 : claudePluginState(plugins, x.inst, undefined)?.shadowedBy ? -1 : Number(!!x.target.project))
    const byName = new Map(here.sort((a, b) => rank(a) - rank(b)).map((x) => [x.target.name, x.inst.id]))
    for (const row of rows) {
      const id = byName.get(row.name)
      if (id) this.states.set(id, { state: row.state, checkedAt })
    }
    this.connectors = rows.filter((x) => x.name.startsWith('claude.ai '))
    this.changed()
    return rows
  }

  /** L'accesso nel browser, su clic dell'utente. Alla fine lo stato lo dice Claude, non l'esito del browser. */
  async signIn(id: string): Promise<ClaudeMcpState> {
    const { inst, target } = this.target(id)
    if (!target.remote) throw new Error(tr('L’accesso nel browser vale solo per i server remoti.', 'Browser sign-in only applies to remote servers.'))
    if (this.login) throw new Error(tr('C’è già un accesso in corso: completalo o annullalo.', 'A sign-in is already in progress: complete or cancel it.'))
    const def = this.deps.def(inst.mcpConfigHash ?? '')
    if (!def?.url) throw new Error(tr('Definizione non disponibile: aggiorna la scansione.', 'Definition not available: refresh the scan.'))
    const abort = new AbortController()
    this.login = { id, abort }
    this.changed()
    try {
      // Un server non approvato o spento non si autentica: Claude non lo userebbe comunque.
      const before = await this.check(id)
      if (before !== 'needs-auth') return before
      const version = await this.run(['--version'], os.homedir())
      if (!atLeast(/(\d+\.\d+\.\d+)/.exec(version.out)?.[1] ?? null, MIN_VERSION))
        throw new Error(tr(`Serve Claude Code ${MIN_VERSION} o successivo: aggiornalo e riprova.`, `Claude Code ${MIN_VERSION} or later is required: update it and try again.`))
      await this.authenticate(target.name, await rawEntry(inst, target, def), abort.signal)
      // Stesse credenziali per la stessa configurazione negli altri progetti: il loro stato di prima non vale più.
      for (const i of this.deps.inventory()?.instances ?? []) if (i.id !== id && i.mcpConfigHash === inst.mcpConfigHash) this.states.delete(i.id)
      return await this.check(id)
    } finally {
      this.login = undefined
      this.changed()
    }
  }

  cancel(): void {
    this.login?.abort.abort()
  }

  private async authenticate(name: string, entry: McpServerConfig, signal: AbortSignal): Promise<void> {
    await fs.mkdir(this.deps.workDir, { recursive: true })
    const closed = new AbortController()
    const q = (this.deps.runQuery ?? query)({
      // Nessun messaggio: la sessione resta aperta solo per le richieste sui server.
      prompt: (async function* () {
        await delay(2 ** 31 - 1, undefined, { signal: closed.signal }).catch(() => undefined)
      })(),
      options: {
        cwd: this.deps.workDir,
        env: this.env(),
        ...(this.deps.runQuery ? {} : { pathToClaudeCodeExecutable: this.bin() }),
        settingSources: [],
        skills: [],
        tools: [],
        strictMcpConfig: true,
        persistSession: false,
        permissionMode: 'dontAsk',
        mcpServers: { [name]: entry }
      }
    }) as AuthQuery
    let ended = false
    void (async () => {
      for await (const _ of q) void _
    })()
      .catch(() => undefined)
      .finally(() => (ended = true))
    const deadline = Date.now() + (this.deps.loginTimeoutMs ?? LOGIN_TIMEOUT_MS)
    const status = async () => (await q.mcpServerStatus()).find((s) => s.name === name)?.status
    /** Aspetta finché lo stato soddisfa la condizione. */
    const until = async (done: (s?: string) => boolean, end: number) => {
      for (;;) {
        if (signal.aborted) throw new Error(tr('Accesso annullato.', 'Sign-in cancelled.'))
        if (ended) throw new Error(tr('Claude Code si è chiuso prima della fine dell’accesso.', 'Claude Code closed before the sign-in finished.'))
        const s = await status()
        if (done(s)) return s
        if (Date.now() > end) throw new Error(tr('Accesso non completato in tempo: riprova.', 'Sign-in not completed in time: try again.'))
        await delay(500, undefined, { signal }).catch(() => undefined)
      }
    }
    try {
      if ((await until((s) => s !== 'pending', Math.min(deadline, Date.now() + 30_000))) === 'connected') return
      if (!q.mcpAuthenticate) throw new Error(tr('Questa versione non sa avviare l’accesso: usa /mcp in Claude Code.', 'This version can’t start the sign-in: use /mcp in Claude Code.'))
      const r = await q.mcpAuthenticate(name)
      if (r?.requiresUserAction !== false || r.authUrl) {
        const url = safeAuthUrl(r?.authUrl)
        if (!url) throw new Error(tr('Il server non ha dato un indirizzo di accesso valido.', 'The server did not give a valid sign-in address.'))
        if (signal.aborted) throw new Error(tr('Accesso annullato.', 'Sign-in cancelled.'))
        await this.deps.openUrl(url)
      }
      // Un rifiuto nel browser non cambia lo stato: restano Annulla e il tempo massimo.
      await until((s) => s === 'connected', deadline)
    } finally {
      closed.abort()
      q.close()
    }
  }
}
