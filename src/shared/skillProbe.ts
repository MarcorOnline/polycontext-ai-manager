import { appBudget } from './budget'
import type { Inventory } from './types'

/** Confronta nomi, non copie o contenuti. La sonda non prova quale file sia stato caricato. */
export function compareSkills(
  inv: Inventory,
  app: 'codex' | 'claude' | 'orca-codex' | 'orca-claude',
  project: string,
  names: string[],
  account?: string
): { both: string[]; onlyObserved: string[]; onlyExpected: string[] } {
  const scoped = account ? { ...inv, locations: inv.locations.filter((l) => !l.account || l.account === account) } : inv
  const expected = new Map<string, string>()
  const aliases = new Map<string, string | null>()
  for (const { inst } of appBudget(scoped, new Map(), app, project).items) {
    if (inst.kind !== 'skill') continue
    // Lo scanner conserva plugin:nome@marketplace, gli agenti annunciano nome:skill.
    // Anche le skill sincronizzate da claude.ai hanno un prefisso nella lista di Claude.
    const plugin = inst.source === 'claude.ai' ? 'anthropic-skills'
      : inst.source?.startsWith('plugin:') ? inst.source.slice(7).split('@')[0] : undefined
    const name = plugin && !inst.name.toLowerCase().startsWith(`${plugin.toLowerCase()}:`) ? `${plugin}:${inst.name}` : inst.name
    const key = name.toLowerCase()
    if (expected.has(key)) continue
    expected.set(key, name)
    if (plugin) {
      const bare = key.slice(plugin.length + 1)
      aliases.set(bare, aliases.has(bare) ? null : key)
    }
  }

  const observed = new Map(names.map((name) => [name.toLowerCase(), name]))
  const both: string[] = []
  const onlyObserved: string[] = []
  for (const [key, name] of observed) {
    // Se l'agente omette il prefisso, accetta solo un plugin univoco e non già osservato.
    const alias = !key.includes(':') && aliases.get(key)
    if (expected.delete(key) || (alias && !observed.has(alias) && expected.delete(alias))) both.push(name)
    else onlyObserved.push(name)
  }
  return { both: both.sort(), onlyObserved: onlyObserved.sort(), onlyExpected: [...expected.values()].sort() }
}
