import { countOpenAI } from '../core/tokens'
import { mcpUsageName } from '@shared/budget'

/**
 * Di cosa è fatta la prima richiesta di una sessione, dai record della cronologia che la precedono. Si tengono solo i conteggi:
 * instructions, skills, memory, hooks, message e mcp:<server>. Ciò che resta della misura (prompt di sistema e strumenti
 * integrati) è la parte fissa dell'app.
 */
export type StartParts = Record<string, number>

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

function note(parts: StartParts, key: string, text: string) {
  const n = countOpenAI(text)
  if (n) parts[key] = (parts[key] ?? 0) + n
}

const texts = (content: unknown): string[] => (typeof content === 'string' ? [content] : arr(content).map((c) => str((c as { text?: unknown } | null)?.text)))

export function claudeParts(o: Record<string, unknown>, parts: StartParts): void {
  if (o.type === 'user') return note(parts, 'message', texts((o.message as { content?: unknown } | undefined)?.content).join('\n'))
  const a = o.type === 'attachment' ? (o.attachment as Record<string, unknown> | undefined) : undefined
  if (a?.type === 'instructions') for (const f of arr(a.files) as { type?: unknown; content?: unknown }[]) note(parts, f?.type === 'AutoMem' ? 'memory' : 'instructions', str(f?.content))
  else if (a?.type === 'skill_listing') note(parts, 'skills', str(a.content))
  else if (a?.type === 'hook_success') note(parts, 'hooks', str(a.content))
  else if (a?.type === 'mcp_instructions_delta') arr(a.addedBlocks).forEach((b, i) => note(parts, 'mcp:' + mcpUsageName(str(arr(a.addedNames)[i])), str(b)))
  else if (a?.type === 'deferred_tools_delta') {
    // addedLines ripete addedNames: nella richiesta entra una volta sola.
    const by = new Map<string, string[]>()
    for (const n of arr(a.addedNames)) {
      const server = /^mcp__(.+?)__/.exec(str(n))?.[1]
      if (server) by.set(server, [...(by.get(server) ?? []), str(n)])
    }
    for (const [server, names] of by) note(parts, 'mcp:' + mcpUsageName(server), names.join('\n') + '\n')
  }
}

export function codexParts(p: Record<string, unknown>, parts: StartParts): void {
  if (p.type !== 'message' || (p.role !== 'developer' && p.role !== 'user')) return
  let memory = false
  for (const text of texts(p.content)) {
    const t = text.trimStart()
    if (p.role === 'user') {
      if (t.startsWith('# AGENTS.md instructions')) note(parts, 'instructions', text)
      else if (!t.startsWith('<')) note(parts, 'message', text)
      continue
    }
    // La memoria lunga è spezzata in più parti dello stesso messaggio: finisce al primo blocco con un'etichetta.
    memory = t.startsWith('## Memory') || (memory && !t.startsWith('<'))
    if (memory) note(parts, 'memory', text)
    else if (t.startsWith('<skills_instructions>')) note(parts, 'skills', text)
    else if (t.startsWith('<tools>'))
      for (const line of t.split('\n')) {
        const server = /^- mcp__(.+?)(?=__|:|\s*$)/.exec(line)?.[1]
        if (server) note(parts, 'mcp:' + mcpUsageName(server), line + '\n')
      }
  }
}
