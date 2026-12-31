import { locMap } from './budget'
import { isBlueprints } from './inventorySets'
import { installerName, type Inventory, type ManagedItemStatus } from './types'

/** Cartelle di progetto che non sono progetti veri: copie di backup (es. backup-skill-copie-20261204). */
export const NOT_A_PROJECT = /backup/i

/** Le skill che un installatore (spec-kit, o chi lascia un manifest di hash) tiene aggiornate nei progetti. */
export interface InstallerSkills {
  installer: string
  skills: string[]
  projects: string[]
}

const base = (p: string) => p.split(/[\\/]/).pop()!

/**
 * Skill che restano nei progetti perché le aggiorna il loro installatore: non sono candidate all'archivio, ma si vedono.
 * Fuori le blueprints, che si condividono nel progetto (shareRoute), e quelle già in archivio (library).
 */
export function installerSkills(inv: Inventory, library: Pick<ManagedItemStatus, 'kind' | 'name'>[] = []): InstallerSkills[] {
  const locs = locMap(inv)
  const found = new Map<string, { skills: Set<string>; projects: Set<string> }>()
  for (const i of inv.instances) {
    const project = locs.get(i.locationId)?.project
    // Con una sorgente è di un plugin o un riferimento di Poly.
    if (i.kind !== 'skill' || i.source || !i.origin || isBlueprints(i.origin) || !project || NOT_A_PROJECT.test(base(project)) || library.some((m) => m.kind === 'skill' && m.name === base(i.path))) continue
    const name = installerName(i.origin)
    const x = found.get(name) ?? { skills: new Set(), projects: new Set() }
    x.skills.add(base(i.path))
    x.projects.add(project)
    found.set(name, x)
  }
  return [...found]
    .map(([installer, x]) => ({ installer, skills: [...x.skills].sort(), projects: [...x.projects].sort() }))
    .sort((a, b) => a.installer.localeCompare(b.installer))
}
