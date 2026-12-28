import { projectKey } from '@shared/skillProbe'
import { PROBE_ENGINES, presentApps, type Inventory, type ProjectInfo, type Settings, type SkillProbeResult } from '@shared/types'
import { isLoaded, type ProfileMap } from './model'

export type Family = SkillProbeResult['family']
export type Job = { project: ProjectInfo; family: Family }
export type ProbeResults = Map<string, SkillProbeResult>
export const engines = PROBE_ENGINES
type ProbeOptions = Partial<Pick<Settings, 'openCodeProbe' | 'copilotProbe' | 'cursorProbe' | 'antigravityProbe'>>

export function probeEngines(inv: Inventory, engine: Settings['skillProbe']['engine'] = 'all', options?: ProbeOptions) {
  const apps = presentApps(inv)
  const available = engines.filter(f => apps.includes(f) &&
    (f !== 'opencode' || options?.openCodeProbe) && (f !== 'copilot' || options?.copilotProbe) &&
    (f !== 'cursor' || options?.cursorProbe) && (f !== 'antigravity' || options?.antigravityProbe))
  return engine === 'all' || !available.includes(engine) ? available : [engine]
}

export const probeKey = (cwd: string, family: Family, platform: string): string => family + '|' + projectKey(cwd, platform)

/** Server MCP attivi per configurazione: la stessa in più app conta una volta, un override di progetto mai. */
export function activeServers(inv: Inventory): Map<string, string> {
  const servers = new Map<string, string>()
  for (const i of inv.instances) {
    if (i.kind === 'mcp' && isLoaded(i) && i.mcpConfigHash && !i.override) servers.set(i.mcpConfigHash, i.name)
  }
  return servers
}

export interface PendingProbes {
  jobs: Job[]
  /** Configurazione → nome. */
  servers: Map<string, string>
}

/** Cosa manca alla Sonda: progetti mai letti dai motori scelti e server attivi mai misurati. Gli errori contano come letti. */
export function pendingProbes(inv: Inventory, profiles: ProfileMap, running: Set<string>, results: ProbeResults, engine: Settings['skillProbe']['engine'], options?: ProbeOptions): PendingProbes {
  const families = probeEngines(inv, engine, options)
  return {
    jobs: inv.projects.flatMap((project) =>
      families.filter((f) => !results.has(probeKey(project.path, f, inv.platform))).map((family) => ({ project, family }))),
    servers: new Map([...activeServers(inv)].filter(([hash]) => !profiles.has(hash) && !running.has(hash)))
  }
}

/** Un progetto conta una volta anche se mancano entrambi i motori. */
export const jobProjects = (jobs: Job[]): number => new Set(jobs.map((j) => j.project.path)).size
