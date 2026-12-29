import type { CopilotSignal, Inventory } from '@shared/types'
import { isFault, isLoaded, serverStart, type ProfileMap } from './model'
import { activeServers } from './probe'

/** Solo dati locali. Ogni configurazione MCP attiva conta una volta, anche se condivisa fra app. */
export function guideFindings(inv: Inventory, profiles: ProfileMap, running: Set<string>, signal?: CopilotSignal | null) {
  const skills = inv.entities.filter((e) => e.kind === 'skill')
  const variants = skills.filter((e) => !e.ignored && e.status === 'divergent').map((e) => e.name)
  const copies = skills.filter((e) => !e.ignored && e.status === 'duplicate').map((e) => e.name)
  const servers = activeServers(inv)
  const failed: string[] = []
  const pending: string[] = []
  let measured = 0
  let codexTokens = 0
  let claudeTokens = 0
  let schemaTokens = 0
  for (const [hash, name] of servers) {
    if (running.has(hash)) continue
    const result = profiles.get(hash)
    if (!result) pending.push(name)
    else if (isFault(result)) failed.push(name)
    // Con OAuth la sonda non può misurare: non è un errore da correggere.
    else if (!result.ok) continue
    else {
      measured++
      const insts = inv.instances.filter((i) => isLoaded(i) && i.mcpConfigHash === hash)
      codexTokens += serverStart(insts, inv, profiles, 'codex')?.openai ?? 0
      claudeTokens += serverStart(insts, inv, profiles, 'claude')?.claude ?? 0
      schemaTokens += result.total.openai
    }
  }
  const { skill, mcp } = signal?.guide ?? {}
  return {
    skillCount: skills.length, serverCount: servers.size, measured, codexTokens, claudeTokens, schemaTokens,
    variants, copies, failed, pending, skill, mcp,
    hasSkills: !!(variants.length || copies.length || skill),
    hasMcp: !!(failed.length || pending.length || mcp)
  }
}
