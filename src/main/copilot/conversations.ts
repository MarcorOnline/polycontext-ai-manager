import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { tr } from '@shared/i18n'
import type { CopilotArchived, CopilotContext, CopilotEffort, CopilotEngine, CopilotItem } from '@shared/types'

/**
 * Le conversazioni del copilota, in userData/copilot: active.json è quella aperta, archive/<id>.json le precedenti.
 * Scritture atomiche (file temporaneo e rename). È testo dell'utente nella cartella dati dell'app, mai nelle cronologie lette.
 */
export interface Conversation {
  id: string
  items: CopilotItem[]
  /** Motore fissato al primo messaggio; assente nelle conversazioni di prima di Codex, che sono di Claude. */
  engine: CopilotEngine | null
  /** Modello e ragionamento fissati al primo messaggio. */
  model: string | null
  effort: CopilotEffort | null
  /** Id della sessione di Claude Code o del thread di Codex, per riprenderla. */
  sessionId: string | null
  context: CopilotContext | null
}

export class CopilotError extends Error {}

const ID = /^[0-9a-f-]{36}$/i

export const newConversation = (): Conversation => ({ id: randomUUID(), items: [], engine: null, model: null, effort: null, sessionId: null, context: null })

/** Il motore di una conversazione già cominciata. */
export const engineOf = (c: Conversation): CopilotEngine => c.engine ?? 'claude'

/**
 * Una risposta rimasta a metà (app chiusa durante un turno) si chiude. Un piano da decidere è scaduto: le anteprime
 * vivono nella memoria del motore di sincronizzazione e non sopravvivono al riavvio. Un accesso MCP in corso si rifà.
 */
function parse(raw: string): Conversation {
  const c = JSON.parse(raw) as Conversation
  if (!Array.isArray(c.items) || !ID.test(c.id)) throw new Error(tr('Formato della conversazione non valido.', 'Invalid conversation format.'))
  const fix = (i: CopilotItem): CopilotItem =>
    i.kind === 'assistant' && !i.done ? { ...i, done: true } : i.kind === 'plan' && i.status === 'ready' ? { ...i, status: 'expired' } : i.kind === 'mcp-login' && i.status === 'running' ? { ...i, status: 'ask' } : i
  return { ...newConversation(), ...c, items: c.items.map(fix) }
}

const archiveFile = (dir: string, id: string) => {
  if (!ID.test(id)) throw new CopilotError(tr('Conversazione non valida.', 'Invalid conversation.'))
  return path.join(dir, 'archive', `${id}.json`)
}

export function readActive(dir: string): Conversation {
  try {
    return parse(readFileSync(path.join(dir, 'active.json'), 'utf8'))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return newConversation()
    throw e
  }
}

export function readArchived(dir: string, id: string): Conversation {
  let raw: string
  try {
    raw = readFileSync(archiveFile(dir, id), 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new CopilotError(tr('La conversazione non è più in archivio.', 'The conversation is no longer in the archive.'))
    throw e
  }
  const c = parse(raw)
  if (c.id !== id) throw new Error(tr('Formato della conversazione non valido.', 'Invalid conversation format.'))
  return c
}

export function removeArchived(dir: string, id: string): void {
  rmSync(archiveFile(dir, id), { force: true })
}

export function summary(c: Conversation): CopilotArchived {
  const users = c.items.filter((i) => i.kind === 'user')
  const title = (users[0]?.kind === 'user' ? users[0].text : '').replace(/\s+/g, ' ').trim()
  return {
    id: c.id,
    title: title.length > 120 ? `${title.slice(0, 119)}…` : title,
    started: c.items[0]?.at ?? null,
    updated: c.items.at(-1)?.at ?? null,
    messages: users.length,
    model: c.model,
    engine: engineOf(c)
  }
}

/** Le archiviate, dalla più recente. Un file rotto non nasconde gli altri. */
export function listArchived(dir: string): CopilotArchived[] {
  let names: string[]
  try {
    names = readdirSync(path.join(dir, 'archive'))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw e
  }
  const list: CopilotArchived[] = []
  for (const name of names) {
    const id = name.replace(/\.json$/, '')
    if (id === name || !ID.test(id)) continue
    try {
      list.push(summary(readArchived(dir, id)))
    } catch {
      // saltato
    }
  }
  return list.sort((a, b) => (b.updated ?? '').localeCompare(a.updated ?? ''))
}

export function writeConversation(dir: string, c: Conversation, archive = false): void {
  const target = archive ? archiveFile(dir, c.id) : path.join(dir, 'active.json')
  mkdirSync(path.dirname(target), { recursive: true })
  const tmp = path.join(path.dirname(target), `.${randomUUID()}.tmp`)
  try {
    writeFileSync(tmp, `${JSON.stringify(c)}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, target)
  } finally {
    rmSync(tmp, { force: true })
  }
}
