import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, lstatSync, mkdirSync, readdirSync, renameSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import type { CopilotEngine, ProfileErrorKind, ScanPhase, SyncLogEntry, SyncPlan } from '@shared/types'
import { maskSecrets } from './secrets'

type Event =
  | 'app' | 'renderer' | 'scan' | 'usage' | 'profile' | 'updates'
  | 'cloud' | 'sync.verify' | 'sync.apply' | 'sync.action' | 'sync.commit'
  | 'chat.load' | 'chat.save' | 'chat.request' | 'chat.turn' | 'chat.retry' | 'chat.restart' | 'chat.probe' | 'chat.models'
  | 'chat.error' | 'chat.tool' | 'chat.plan' | 'chat.undo' | 'chat.setup' | 'chat.choice' | 'console'
  | 'video.retry' | 'video.frames' | 'video.transcribe'
type Outcome = 'start' | 'ok' | 'error' | 'partial' | 'cancelled' | 'available' | 'ready' | 'applied' | 'discarded' | 'expired' | 'manual' | 'skipped' | 'running' | 'ask' | 'done'

// Solo metadati. Gli identificativi di terzi e il testo degli errori non vanno mai serializzati.
interface Fields {
  error?: unknown
  conversation?: string
  turn?: string
  call?: string
  engine?: CopilotEngine
  model?: string | null
  tool?: string
  plan?: string
  kind?: SyncPlan['kind']
  source?: SyncLogEntry['source']
  op?: SyncLogEntry['op']
  step?: ScanPhase['step']
  profileError?: ProfileErrorKind
  automatic?: boolean
  durationMs?: number
  http?: number
  attempt?: number
  projects?: number
  issues?: number
  applied?: number
  failed?: number
  skipped?: number
  exitCode?: number | null
}

const id = (value?: string) => value ? createHash('sha256').update(value).digest('hex').slice(0, 16) : undefined
const modelName = /^(?:(?:claude-)?(?:opus|fable|sonnet|haiku)|gpt|codex|default)(?:[-.](?:\d{1,8}|codex|mini|pro|high|max|latest|fast|sol|astra|luna))*$/i

/** Categorie stabili anche con errori localizzati o contenenti credenziali, percorsi e stderr. */
function cause(error: unknown): string | undefined {
  if (error == null) return
  const e = error instanceof Error ? error : undefined
  const code = (e as NodeJS.ErrnoException)?.code ?? (e?.cause as NodeJS.ErrnoException)?.code
  if (code && /^(?:EACCES|EPERM|ENOENT|ENOSPC|EBUSY|EEXIST|EROFS|EMFILE|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT)$/.test(code)) return code
  const text = (e ? e.name + ' ' + e.message : typeof error === 'string' ? error : '').slice(0, 4096)
  if (/timed? ?out|tempo scaduto|tempo limite|Codex (?:non ha risposto a|didn't respond to)/i.test(text)) return 'timeout'
  if (/rate.?limit|too many requests|429|limita le richieste/i.test(text)) return 'rate_limit'
  if (/permission|access denied|permesso|accesso negato|EACCES|EPERM/i.test(text)) return 'permission'
  if (/authenticat|unauthorized|forbidden|login|accesso|sign in|401|403/i.test(text)) return 'auth'
  if (/not found|non trovato|non è installato|ENOENT/i.test(text)) return 'missing'
  if (/scadut|expired/i.test(text)) return 'expired'
  if (/network|fetch failed|ECONN|ENOTFOUND/i.test(text)) return 'network'
  if (/abort|interrotto|cancelled/i.test(text)) return 'cancelled'
  if (/ZodError|SyntaxError|invalid|non valid/i.test(text)) return 'invalid'
  return e instanceof TypeError ? 'type' : 'unknown'
}

const dayMs = 86_400_000
const limit = 2 * 1024 * 1024

/** Una riga per evento, mai per frammento della risposta. Scritture brevi anche in uscita o in caso di crash. */
export class Diagnostics {
  private readonly session = randomUUID()
  private readonly dir: string
  private readonly tools = new Set(['WebFetch', 'WebSearch', 'commandExecution', 'fileChange', 'whisper', 'skillspector'])
  private day = ''
  private bytes = 0

  constructor(userData: string, private version: string) {
    this.dir = path.join(userData, 'diagnostics')
  }

  registerTools(tools: { name: string }[]): void {
    for (const t of tools) this.tools.add('mcp__polycontext__' + t.name)
  }

  record(event: Event, outcome: Outcome, fields: Fields = {}): void {
    try {
      const at = new Date().toISOString()
      const { error, conversation, turn, call, plan, model, tool } = fields
      // Solo posizione nel bundle dell'app. Mai lo stack completo, che può contenere dati dell'utente.
      const location = error instanceof Error ? error.stack?.match(/[/\\]out[/\\]main[/\\]index\.js:(\d+:\d+)/)?.[1] : undefined
      const entry = {
        at, version: this.version, platform: process.platform, session: this.session, event, outcome,
        conversation: id(conversation), turn: id(turn), call: id(call), plan: id(plan),
        model: typeof model === 'string' && model.length <= 64 && modelName.test(model) ? model : undefined,
        tool: tool ? (this.tools.has(tool) ? tool : 'other') : undefined,
        cause: cause(error), location,
        engine: fields.engine, kind: fields.kind, op: fields.op, source: fields.source,
        step: fields.step, profileError: fields.profileError, automatic: fields.automatic,
        durationMs: fields.durationMs, http: Number.isInteger(fields.http) ? fields.http : undefined,
        attempt: Number.isInteger(fields.attempt) ? fields.attempt : undefined, exitCode: fields.exitCode,
        projects: fields.projects, issues: fields.issues, applied: fields.applied, failed: fields.failed, skipped: fields.skipped
      }
      const line = maskSecrets(JSON.stringify(entry), []) + '\n'
      const day = at.slice(0, 10)
      const file = path.join(this.dir, day + '.jsonl')
      if (this.day !== day) {
        mkdirSync(this.dir, { recursive: true, mode: 0o700 })
        if (!lstatSync(this.dir).isDirectory()) return
        const first = new Date(Date.parse(day) - 29 * dayMs).toISOString().slice(0, 10)
        for (const name of readdirSync(this.dir)) {
          if (/^\d{4}-\d\d-\d\d(?:\.1)?\.jsonl$/.test(name) && name.slice(0, 10) < first) {
            try { unlinkSync(path.join(this.dir, name)) } catch { /* riprova al prossimo avvio */ }
          }
        }
        const current = lstatSync(file, { throwIfNoEntry: false })
        if (current && !current.isFile()) return
        this.bytes = current?.size ?? 0
        this.day = day
      }
      const size = Buffer.byteLength(line)
      if (this.bytes + size > limit) {
        renameSync(file, path.join(this.dir, day + '.1.jsonl'))
        this.bytes = 0
      }
      appendFileSync(file, line, { mode: 0o600 })
      this.bytes += size
    } catch {
      // La diagnostica non deve mai interrompere il lavoro, nemmeno a disco pieno.
      this.day = ''
    }
  }
}
