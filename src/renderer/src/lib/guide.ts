import type { CopilotSignal, Inventory } from '@shared/types'
import type { ProfileMap } from './model'

/** Solo dati locali. Ogni configurazione MCP attiva conta una volta, anche se condivisa fra app. */
export function guideFindings(inv: Inventory, profiles: ProfileMap, running: Set<string>, signal?: CopilotSignal | null) {
  const skills = inv.entities.filter((e) => e.kind === 'skill')
  const variants = skills.filter((e) => e.status === 'divergent').map((e) => e.name)
  const copies = skills.filter((e) => e.status === 'duplicate').map((e) => e.name)
  const servers = new Map<string, string>()
  for (const i of inv.instances) {
    if (i.kind === 'mcp' && i.enabled && i.mcpConfigHash) servers.set(i.mcpConfigHash, i.name)
  }
  const failed: string[] = []
  const pending: string[] = []
  let measured = 0
  let codexTokens = 0
  for (const [hash, name] of servers) {
    if (running.has(hash)) continue
    const result = profiles.get(hash)
    if (!result) pending.push(name)
    else if (!result.ok) failed.push(name)
    else {
      measured++
      codexTokens += result.total.openai
    }
  }
  const { skill, mcp } = signal?.guide ?? {}
  return {
    skillCount: skills.length, serverCount: servers.size, measured, codexTokens,
    variants, copies, failed, pending, skill, mcp,
    hasSkills: !!(variants.length || copies.length || skill),
    hasMcp: !!(failed.length || pending.length || mcp)
  }
}
