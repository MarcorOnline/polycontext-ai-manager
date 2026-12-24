import { isToolApp, type ProbeProfile, type ToolChoice } from '@shared/types'
import { orcaProfilePaths, type ResolvedPaths } from '../paths/resolver'
import { Collector } from '../scanner/collector'

export async function probeProfiles(paths: Pick<ResolvedPaths, 'home' | 'orca'>, hidden: ToolChoice[]): Promise<ProbeProfile[]> {
  const result: ProbeProfile[] = []
  for (const { dirs, ...profile } of await orcaProfilePaths(paths.orca, hidden)) {
    const { family, id } = profile
    // Inventario dedicato alla sonda, escluso dall'archivio e dai piani di sincronizzazione.
    if (dirs && isToolApp(family)) {
      const c = new Collector(paths.home)
      for (const dir of dirs) {
        const loc = c.location(`user:${family}:skills:${dir}`, family, 'user', dir, [family], true, undefined, id)
        await c.skillsDir(dir, loc)
      }
      profile.catalog = { locations: [...c.locations.values()], instances: c.instances }
    }
    result.push(profile)
  }
  return result
}
