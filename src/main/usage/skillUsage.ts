import { createReadStream, promises as fs } from 'node:fs'
import path from 'node:path'
import { LISTING_DAYS, type McpUse, type MeasuredContext, type SkillObservation, type SkillUsage, type SkillUse } from '@shared/types'
import { normalize, realPath } from '../core/fsutil'
import { MISSING_MARKS, missingIn } from '../extras/catalog'
import { claudeEstimateFactor } from '../core/tokens'
import { claudeListing, codexListing, type Listing } from './skillListings'
import { claudeParts, codexParts, type StartParts } from './startParts'

type Family = SkillUse['family']

/**
 * Stato per file di cronologia. Le cronologie crescono solo in coda: alla volta dopo si legge da `offset`.
 * La cache conserva nomi, cartelle, orari, conteggi di token e metadati degli elenchi, mai il testo delle conversazioni.
 */
interface FileState {
  size: number
  mtimeMs: number
  /** Byte letti fino all'ultima riga completa. */
  offset: number
  family: Family
  /** Cartella della sessione: Codex da session_meta / turn_context, Claude dalla prima riga che la riporta. */
  cwd?: string
  /** "skill\u0000cwd" → ultimo uso (ISO) */
  uses: Record<string, string>
  /** "server\u0000cwd" → ultimo uso (ISO): server MCP chiamati, nome come nella cronologia. */
  mcp: Record<string, string>
  /** Ultimo elenco iniettato per cartella nel file della sessione, separato dalle invocazioni. */
  observations?: Record<string, SkillObservation>
  subagent?: boolean
  /** Orario dell'ultimo record letto. La data del file non basta: copie e sincronizzazioni la aggiornano anche a chat ferme da mesi. */
  seen?: string
  /** Token delle richieste al modello. app assente: sessione avviata da un programma (SDK, exec), che non si confronta con le altre. */
  tokens?: Omit<MeasuredContext, 'cwd' | 'app' | 'parts'> & { app?: MeasuredContext['app'] }
  /** Composizione della prima richiesta, finché non arriva la prima risposta. */
  parts?: StartParts
  /** La sessione è un fork: la prima richiesta contiene già la chat di origine e non misura un inizio. */
  forked?: boolean
  /** id del catalogo → ultima volta che un comando non l'ha trovato (ISO). */
  missing?: Record<string, string>
}

export interface UsageCache {
  /** 7: token misurati e strumenti mancanti. Richiede la rilettura delle cronologie. */
  v: 7
  files: Record<string, FileState>
}

export const emptyUsageCache = (): UsageCache => ({ v: 7, files: {} })

const CLAUDE_MARKS = [Buffer.from('"Skill"'), Buffer.from('<command-name>'), Buffer.from('"mcp__'), Buffer.from('"skill_listing"'), Buffer.from('SKILL.md'), Buffer.from('"input_tokens"'), ...MISSING_MARKS.map((m) => Buffer.from(m))]
const CODEX_MARKS = [Buffer.from('SKILL.md'), Buffer.from('<skill>'), Buffer.from('"session_meta"'), Buffer.from('"turn_context"'), Buffer.from('McpToolCall'), Buffer.from('"namespace":"mcp__'), Buffer.from('"token_count"'), ...MISSING_MARKS.map((m) => Buffer.from(m))]
const CWD_MARK = Buffer.from('"cwd"')
const NL = 0x0a

/** Legge le cronologie modificate negli ultimi `days` giorni, riusando la cache, e restituisce gli usi nella finestra. */
export async function collectSkillUsage(
  dirs: { family: Family; dir: string }[],
  cache: UsageCache,
  days: number,
  now = Date.now()
): Promise<{ usage: SkillUsage; cache: UsageCache }> {
  const t0 = Date.now()
  const since = now - days * 86_400_000
  // La composizione serve solo per le sessioni recenti: contare i token di tutte costerebbe secondi.
  const partsSince = new Date(now - LISTING_DAYS * 86_400_000).toISOString()
  const files = new Map<string, Family>()
  const roots = new Set<string>()
  for (const d of dirs) {
    const real = await realPath(d.dir)
    if (roots.has(normalize(real))) continue
    roots.add(normalize(real))
    for (const f of await jsonlFiles(real)) files.set(f, d.family)
  }

  const next = emptyUsageCache()
  for (const [file, family] of files) {
    let st: import('node:fs').Stats
    try {
      st = await fs.stat(file)
    } catch {
      continue
    }
    if (st.mtimeMs < since) continue
    const prev = cache.v === next.v ? cache.files[file] : undefined
    let state: FileState
    if (prev && prev.family === family && prev.size === st.size && prev.mtimeMs === st.mtimeMs) state = prev
    else if (prev && prev.family === family && st.size > prev.offset && prev.offset <= prev.size) state = await readFrom(file, { ...prev, uses: { ...prev.uses }, mcp: { ...prev.mcp }, observations: { ...prev.observations }, ...(prev.tokens && { tokens: { ...prev.tokens } }), ...(prev.parts && { parts: { ...prev.parts } }), missing: { ...prev.missing } }, st, partsSince)
    else state = await readFrom(file, { size: 0, mtimeMs: 0, offset: 0, family, uses: {}, mcp: {} }, st, partsSince)
    next.files[file] = state
  }
  // Claude Code cancella le chat vecchie (di default dopo 30 giorni): nomi e orari già letti restano fino a fine finestra.
  // Codex sposta i file archiviati senza rinominarli: quelli si ritrovano per nome e non si contano due volte.
  if (cache.v === next.v) {
    const onDisk = new Set([...files.keys()].map((f) => path.basename(f)))
    for (const [file, state] of Object.entries(cache.files))
      if (state.mtimeMs >= since && !onDisk.has(path.basename(file))) next.files[file] = state
  }

  const uses: SkillUse[] = []
  const mcp: McpUse[] = []
  const sessions: SkillUsage['sessions'] = []
  const contexts: MeasuredContext[] = []
  const missing: NonNullable<SkillUsage['missing']> = []
  const latest = new Map<string, SkillObservation>()
  const listedSince = Math.max(since, now - LISTING_DAYS * 86_400_000)
  for (const [file, s] of Object.entries(next.files)) {
    if (s.tokens?.app && s.cwd && !s.subagent && !s.forked && s.tokens.first > 0 && Date.parse(s.tokens.t) >= listedSince) contexts.push({ ...s.tokens, app: s.tokens.app, cwd: s.cwd, ...(s.parts && { parts: s.parts }) })
    for (const [id, t] of Object.entries(s.missing ?? {})) if (Date.parse(t) >= listedSince) missing.push({ id, session: sessionOf(file), t })
    const t = s.seen && Number.isFinite(Date.parse(s.seen)) ? s.seen : new Date(s.mtimeMs).toISOString()
    if (s.cwd && Date.parse(t) >= since) sessions.push({ family: s.family, cwd: s.cwd, t })
    for (const obs of Object.values(s.observations ?? {})) {
      if (Date.parse(obs.t) < listedSince || Date.parse(obs.t) > now) continue
      const key = `${obs.family}\u0000${normalize(obs.cwd)}`
      const prev = latest.get(key)
      if (!prev || prev.t < obs.t) latest.set(key, obs)
    }
    for (const [k, t] of Object.entries(s.uses)) {
      if (Date.parse(t) < since) continue
      const [skill, cwd] = k.split('\u0000')
      uses.push({ skill, family: s.family, cwd, t })
    }
    for (const [k, t] of Object.entries(s.mcp)) {
      if (Date.parse(t) < since) continue
      const [server, cwd] = k.split('\u0000')
      mcp.push({ server, family: s.family, cwd, t })
    }
  }
  return {
    usage: { days, computedAt: new Date(now).toISOString(), durationMs: Date.now() - t0, files: Object.keys(next.files).length, uses, mcp, sessions, contexts, claudeFactor: claudeEstimateFactor(), missing, observations: [...latest.values()] },
    cache: next
  }
}

/** Un subagente di Claude (<sessione>/subagents/…) fa parte della sessione che l'ha avviato. */
function sessionOf(file: string): string {
  const parts = file.split(/[\\/]/)
  const i = parts.lastIndexOf('subagents')
  return i > 0 ? parts[i - 1] : path.basename(file, '.jsonl')
}

async function jsonlFiles(dir: string): Promise<string[]> {
  try {
    const ents = await fs.readdir(dir, { recursive: true, withFileTypes: true })
    return ents.filter((e) => e.isFile() && e.name.endsWith('.jsonl')).map((e) => path.join(e.parentPath, e.name))
  } catch {
    return []
  }
}

async function readFrom(file: string, state: FileState, st: import('node:fs').Stats, partsSince: string): Promise<FileState> {
  const marks = state.family === 'claude' ? CLAUDE_MARKS : CODEX_MARKS
  const sessionId = path.basename(file, '.jsonl')
  let pending: Buffer[] = []
  let pendingLen = 0
  let offset = state.offset
  /** Claude scrive un record per blocco di risposta e ripete lo stesso conteggio: si conta una volta per messaggio. */
  const counted = new Set<unknown>()
  const onLine = (line: Buffer) => {
    // Claude: la cartella della sessione dalla prima riga che la riporta (una sola lettura JSON in più per file).
    const needCwd = state.family === 'claude' && !state.cwd && line.indexOf(CWD_MARK) !== -1
    // Prima della prima risposta ogni riga può essere una parte del contesto iniziale.
    const starting = !state.tokens?.first
    if (!needCwd && !starting && !marks.some((m) => line.indexOf(m) !== -1)) return
    let o: Record<string, unknown>
    try {
      o = JSON.parse(line.toString('utf8'))
    } catch {
      return
    }
    if (typeof o.timestamp === 'string' && !(state.seen! >= o.timestamp)) state.seen = o.timestamp
    const partsOf = starting && !state.subagent && typeof o.timestamp === 'string' && o.timestamp >= partsSince ? (state.parts ??= {}) : undefined
    if (state.family === 'claude') {
      // I fork possono riportare record della sessione di origine. Non sommare i loro delta.
      if (starting && typeof o.sessionId === 'string' && o.sessionId !== sessionId) state.forked = true
      if (o.type === 'attachment' && typeof o.sessionId === 'string' && o.sessionId !== sessionId) return
      if (!state.cwd && typeof o.cwd === 'string') state.cwd = o.cwd
      if (o.sessionId === sessionId && !o.isSidechain) {
        if (partsOf) claudeParts(o, partsOf)
        claudeTokens(o, state, counted)
      }
      claudeLine(o, state)
    } else {
      if (partsOf && o.type === 'response_item' && o.payload) codexParts(o.payload as Record<string, unknown>, partsOf)
      codexLine(o, state)
    }
  }
  try {
    await new Promise<void>((resolve, reject) => {
      const s = createReadStream(file, { start: state.offset, end: st.size - 1, highWaterMark: 1 << 20 })
      s.on('data', (chunk: Buffer | string) => {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
        let start = 0
        let i = buf.indexOf(NL, start)
        while (i !== -1) {
          const part = buf.subarray(start, i)
          const line = pendingLen ? Buffer.concat([...pending, part]) : part
          offset += line.length + 1
          pending = []
          pendingLen = 0
          onLine(line)
          start = i + 1
          i = buf.indexOf(NL, start)
        }
        if (start < buf.length) {
          pending.push(buf.subarray(start))
          pendingLen += buf.length - start
        }
      })
      s.on('end', resolve)
      s.on('error', reject)
    })
  } catch {
    // file in uso o sparito: si tiene quanto letto
  }
  // La riga in corso di scrittura (senza a capo) si rilegge la prossima volta.
  return { ...state, size: st.size, mtimeMs: st.mtimeMs, offset }
}

function observe(state: FileState, listing: Listing | undefined, cwd: string | undefined, timestamp: unknown) {
  if (!listing || !cwd || state.subagent || typeof timestamp !== 'string' || !Number.isFinite(Date.parse(timestamp))) return
  const t = new Date(timestamp).toISOString()
  const key = normalize(cwd)
  state.observations ??= {}
  const prev = state.observations[key]
  if (prev && prev.t > t) return
  const { delta, ...current } = listing
  if (delta) {
    current.names = [...new Set([...(prev?.names ?? []), ...current.names])]
    if (!prev || prev.partial) current.partial = true
  }
  state.observations[key] = { family: state.family, cwd, t, ...current }
}

function add(state: FileState, skill: string, cwd: string | undefined, t: unknown, into: 'uses' | 'mcp' = 'uses') {
  const name = skill.trim().replace(/^\//, '')
  if (!name || name.length > 120 || !cwd) return
  const ts = typeof t === 'string' ? t : new Date().toISOString()
  const k = `${name}\u0000${cwd}`
  const prev = state[into][k]
  if (!prev || prev < ts) state[into][k] = ts
}

const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)

/** Input di una richiesta: nuovo, scritto in cache e riletto dalla cache. */
function claudeTokens(o: Record<string, unknown>, state: FileState, counted: Set<unknown>) {
  const m = o.message as { id?: unknown; model?: unknown; usage?: Record<string, unknown> } | undefined
  if (o.type !== 'assistant' || !m?.usage || m.model === '<synthetic>' || counted.has(m.id) || typeof o.timestamp !== 'string') return
  counted.add(m.id)
  const cached = count(m.usage.cache_read_input_tokens)
  const input = count(m.usage.input_tokens) + count(m.usage.cache_creation_input_tokens) + cached
  if (!input) return
  const entry = typeof o.entrypoint === 'string' ? o.entrypoint : ''
  const app = entry.startsWith('sdk') ? undefined : entry.startsWith('orca') ? 'orca-claude' : 'claude'
  state.tokens ??= { t: o.timestamp, first: input, input: 0, cached: 0, ...(app && { app }) }
  state.tokens.input += input
  state.tokens.cached += cached
}

function noteMissing(state: FileState, output: unknown, t: unknown) {
  if (typeof output !== 'string' || typeof t !== 'string') return
  for (const id of missingIn(output)) {
    state.missing ??= {}
    if (!(state.missing[id] >= t)) state.missing[id] = t
  }
}

/** L'uscita di un comando di Claude: testo separato se è riuscito, "Error: Exit code N" se no. I file letti non contano. */
function claudeOutput(o: Record<string, unknown>, content: unknown): string | undefined {
  const r = o.toolUseResult as { stdout?: unknown; stderr?: unknown } | string | undefined
  if (typeof r === 'string') return r.startsWith('Error: Exit code') ? r : undefined
  if (r) return typeof r.stdout === 'string' ? `${r.stdout}\n${typeof r.stderr === 'string' ? r.stderr : ''}` : undefined
  const failed = Array.isArray(content) ? content.filter((c) => c?.type === 'tool_result' && c.is_error).flatMap((c) => textParts(c.content)).join('\n') : ''
  return failed.startsWith('Exit code') ? failed : undefined
}

/** "mcp__<server>__<tool>" → server (Claude; i server dei plugin sono "plugin_<plugin>_<server>"). */
const mcpServerOf = (tool: string): string | undefined => /^mcp__(.+?)__/.exec(tool)?.[1]

const textParts = (content: unknown): string[] =>
  typeof content === 'string'
    ? [content]
    : Array.isArray(content)
      ? content.map((c) => (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : ''))
      : []

/** Claude Code: strumento Skill, SKILL.md letto direttamente (come Codex), strumenti mcp__<server>__… o comando /nome scritto dall'utente. */
function claudeLine(o: Record<string, unknown>, state: FileState) {
  const cwd = typeof o.cwd === 'string' ? o.cwd : undefined
  if (o.type === 'attachment') return observe(state, claudeListing(o), cwd, o.timestamp)
  const msg = o.message as { content?: unknown } | undefined
  if (o.type === 'assistant' && Array.isArray(msg?.content)) {
    for (const c of msg.content as { type?: string; name?: string; input?: { skill?: unknown; file_path?: unknown; command?: unknown } }[]) {
      if (c?.type !== 'tool_use') continue
      if (c.name === 'Skill' && typeof c.input?.skill === 'string') add(state, c.input.skill, cwd, o.timestamp)
      const read = c.name === 'Read' ? c.input?.file_path : c.name === 'Bash' || c.name === 'PowerShell' ? c.input?.command : undefined
      if (typeof read === 'string') for (const m of read.matchAll(SKILL_PATH)) add(state, m[1], cwd, o.timestamp)
      const server = typeof c.name === 'string' ? mcpServerOf(c.name) : undefined
      if (server) add(state, server, cwd, o.timestamp, 'mcp')
    }
  } else if (o.type === 'user') {
    noteMissing(state, claudeOutput(o, msg?.content), o.timestamp)
    for (const m of textParts(msg?.content).join('\n').matchAll(/<command-name>\/?([^<\s]+)<\/command-name>/g)) add(state, m[1], cwd, o.timestamp)
  }
}

// Codex legge la skill dal suo SKILL.md; con "$nome" la inserisce nel messaggio come blocco <skill>.
const SKILL_PATH = /(?:^|[\\/\s'"`])skills[\\/]+([^\\/"'`\s*?]+)[\\/]+SKILL\.md/gi
const SKILL_BLOCK = /<skill>\s*<name>([^<]+)<\/name>/g

function codexLine(o: Record<string, unknown>, state: FileState) {
  const p = o.payload as Record<string, unknown> | undefined
  if (!p) return
  // Alcuni fork di Codex ricopiano session_meta del padre dopo il proprio. Fa fede la prima intestazione.
  if (o.type === 'session_meta' && !state.tokens && typeof o.timestamp === 'string') {
    const from = typeof p.originator === 'string' ? p.originator : ''
    const app = from === 'codex_exec' || p.source === 'exec' ? undefined : from.startsWith('orca') ? 'orca-codex' : 'codex'
    state.tokens = { t: o.timestamp, first: 0, input: 0, cached: 0, ...(app && { app }) }
    if (p.forked_from_id) state.forked = true
  }
  if (p.type === 'token_count') {
    const info = p.info as { last_token_usage?: Record<string, unknown>; total_token_usage?: Record<string, unknown> } | null
    if (!info || !state.tokens) return
    state.tokens.first ||= count(info.last_token_usage?.input_tokens)
    // Il totale è già cumulato dalla sessione.
    state.tokens.input = count(info.total_token_usage?.input_tokens)
    state.tokens.cached = count(info.total_token_usage?.cached_input_tokens)
    return
  }
  if (o.type === 'session_meta') state.subagent ??= p.source === 'subagent' || (!!p.source && typeof p.source === 'object' && 'subagent' in p.source)
  if ((o.type === 'session_meta' || o.type === 'turn_context') && typeof p.cwd === 'string') {
    state.cwd = p.cwd
    return
  }
  // Chiamata a un server MCP: evento di fine elemento (McpToolCall con server) o function_call con namespace mcp__<server>.
  const item = p.item as { type?: unknown; server?: unknown; aggregated_output?: unknown } | undefined
  if (item?.type === 'CommandExecution') return noteMissing(state, item.aggregated_output, o.timestamp)
  if (item?.type === 'McpToolCall' && typeof item.server === 'string') {
    add(state, item.server, state.cwd, o.timestamp, 'mcp')
    return
  }
  if (p.type === 'function_call' && typeof p.namespace === 'string' && p.namespace.startsWith('mcp__')) {
    add(state, p.namespace.slice(5).replace(/__$/, ''), state.cwd, o.timestamp, 'mcp')
    return
  }
  if (p.type === 'message' && (p.role === 'user' || p.role === 'developer')) {
    // Il blocco skill può essere uno fra più input_text nello stesso messaggio.
    for (const text of textParts(p.content)) {
      if (p.role === 'developer' && text.trimStart().startsWith('<skills_instructions>')) {
        if (o.type === 'response_item') observe(state, codexListing(text), state.cwd, o.timestamp)
        continue
      }
      for (const m of text.matchAll(SKILL_BLOCK)) add(state, m[1], state.cwd, o.timestamp)
    }
    return
  }
  if (p.type === 'custom_tool_call' || p.type === 'function_call' || p.type === 'local_shell_call') {
    const s = typeof p.input === 'string' ? p.input : typeof p.arguments === 'string' ? p.arguments : JSON.stringify(p.action ?? '')
    if (s.includes('*** Begin Patch')) return // modifica della skill, non uso
    for (const m of s.matchAll(SKILL_PATH)) add(state, m[1], state.cwd, o.timestamp)
  }
}

