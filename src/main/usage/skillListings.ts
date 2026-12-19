import type { SkillObservation } from '@shared/types'
import { maskSecrets } from '../core/secrets'

/** Un nome, eventualmente qualificato dal plugin. Mai percorsi, descrizioni o valori di chiavi. */
export function validSkillName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 160 &&
    /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*(?::[\p{L}\p{N}_-][\p{L}\p{N}_.-]*)*$/u.test(value) &&
    maskSecrets(value, []) === value
}

export type Listing = Pick<SkillObservation, 'names' | 'origins' | 'partial'> & { delta?: boolean }

/** Claude può iniettare una descrizione o soltanto il nome. Contano le righe presenti anche in names. */
export function claudeListing(o: Record<string, unknown>): Listing | undefined {
  const a = o.attachment as Record<string, unknown> | undefined
  if (o.type !== 'attachment' || o.isSidechain || a?.type !== 'skill_listing' || typeof a.isInitial !== 'boolean') return
  if (!Array.isArray(a.names) || typeof a.content !== 'string') return
  const listed = new Set<string>()
  for (const line of a.content.split(/\r?\n/)) {
    const name = /^- (\S+?)(?::(?:\s|$)|$)/.exec(line)?.[1]
    if (name) listed.add(name)
  }
  const names = a.names.filter((n): n is string => validSkillName(n) && listed.has(n))
  if (!names.length && (a.names.length || listed.size || a.skillCount !== 0)) return
  const partial = names.length !== a.names.length || new Set(names).size !== listed.size ||
    (a.skillCount !== undefined && a.skillCount !== names.length)
  return { names, delta: !a.isInitial, ...(partial && { partial: true }) }
}

/** Classifica il riferimento scritto dal client, senza leggere il file né conservare il percorso. */
function originOf(file: string, roots: Map<string, string>) {
  const path = file.replaceAll('\\', '/').replace(/^(r\d+)\//, (_, alias) => (roots.get(alias) ?? alias) + '/')
  if (!/^(?:[a-z]:)?\//i.test(path) || path.split('/').includes('..')) return
  if (/\/plugins\/cache\/openai-curated-remote\//i.test(path)) return 'curated'
  if (/\/orca(?:\.app\/contents)?\/resources\/native-chat-visuals\/skills\//i.test(path)) return 'orca'
}

/** Solo blocchi developer completi. Un cambio di catalogo sostituisce il blocco precedente. */
export function codexListing(text: string): Listing | undefined {
  const block = text.trim()
  if (!block.startsWith('<skills_instructions>') || !block.endsWith('</skills_instructions>')) return
  const lines = block.slice(0, -'</skills_instructions>'.length).split(/\r?\n/)
  const start = lines.indexOf('### Available skills')
  if (start < 0) return
  const roots = new Map<string, string>()
  for (const line of lines.slice(0, start)) {
    const root = /^- `(r\d+)` = `([^`]+)`$/.exec(line)
    if (root) {
      if (roots.has(root[1])) return // blocco incoerente
      roots.set(root[1], root[2].replaceAll('\\', '/'))
    }
  }
  const names: string[] = []
  const sources = new Map<string, ReturnType<typeof originOf>>()
  for (const line of lines.slice(start + 1)) {
    if (!line.trim()) continue
    if (line.startsWith('### ')) break
    const entry = /^- (\S+): .*\(file: (.+[\\/]SKILL\.md)\)$/.exec(line)
    if (!entry || !validSkillName(entry[1])) return
    const [, name, file] = entry
    names.push(name)
    const origin = originOf(file, roots)
    // Se lo stesso nome ha due provenienze, non assegnargliene una arbitrariamente.
    sources.set(name, sources.has(name) && sources.get(name) !== origin ? undefined : origin)
  }
  const origins = Object.fromEntries([...sources].filter(([, source]) => source))
  if (names.length) return { names, ...(Object.keys(origins).length && { origins }) }
}
