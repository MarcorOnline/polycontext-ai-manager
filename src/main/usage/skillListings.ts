import { maskSecrets } from '../core/secrets'

/** Un nome, eventualmente qualificato dal plugin. Mai percorsi, descrizioni o valori di chiavi. */
export function validSkillName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 160 &&
    /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*(?::[\p{L}\p{N}_-][\p{L}\p{N}_.-]*)*$/u.test(value) &&
    maskSecrets(value, []) === value
}

/** Claude pubblica anche aggiunte successive e sessioni di subagenti, con una dotazione diversa. */
export function claudeListing(o: Record<string, unknown>): string[] | undefined {
  const a = o.attachment as Record<string, unknown> | undefined
  if (o.type !== 'attachment' || o.isSidechain || a?.type !== 'skill_listing' || a.isInitial !== true) return
  if (!Array.isArray(a.names) || (a.skillCount !== undefined && a.skillCount !== a.names.length)) return
  if (a.names.every(validSkillName)) return a.names
}

/**
 * Solo il blocco di sistema di Codex, dal ruolo developer. Sia i percorsi abbreviati
 * sia quelli assoluti terminano in SKILL.md. Se manca una riga non usiamo una lista parziale.
 */
export function codexListing(text: string): string[] | undefined {
  const block = text.trim()
  if (!block.startsWith('<skills_instructions>') || !block.endsWith('</skills_instructions>')) return
  const lines = block.slice(0, -'</skills_instructions>'.length).split(/\r?\n/)
  const start = lines.indexOf('### Available skills')
  if (start < 0) return
  const names: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (!line.trim()) continue
    if (line.startsWith('### ')) break
    const name = /^- (\S+): .*\(file: .+[\\/]SKILL\.md\)$/.exec(line)?.[1]
    if (!validSkillName(name)) return
    names.push(name)
  }
  if (names.length) return names
}
