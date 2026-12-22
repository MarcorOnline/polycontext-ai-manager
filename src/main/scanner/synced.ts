import path from 'node:path'
import { tr } from '@shared/i18n'
import type { Instance, Location } from '@shared/types'
import { exists, isDir, listDirs, normalize, readJson, realPath } from '../core/fsutil'
import type { Collector } from './collector'

interface ManifestEntry {
  marketplaceKind?: string
  pluginId?: string
  name?: string
  installationPreference?: string
}
interface Plugin {
  organization: boolean
  id: string
  installPath: string
  required: boolean
  defaultEnabled: boolean
}

const visible = (s: string) => !path.basename(s).startsWith('.')
const plain = async (p: string) => normalize(await realPath(p)) === normalize(p)

/** I nomi di directory possono essere UUID o avere un suffisso di generazione.
 * Il manifest decide l'appartenenza, il sidecar l'identità, plugin.json il namespace. */
export async function syncedPlugins(home: string, issue?: (dir: string, message: string) => void): Promise<Plugin[]> {
  const root = path.join(home, 'plugins', 'synced')
  const found = new Map<string, Plugin[]>()
  for (const bucket of (await listDirs(root)).filter(visible)) {
    const manifest = await readJson<{ plugins?: ManifestEntry[]; staleDirs?: string[] }>(path.join(bucket, 'manifest.json'))
    if (!Array.isArray(manifest?.plugins)) {
      issue?.(bucket, tr('Manifest dei plugin sincronizzati mancante o illeggibile.', 'Missing or unreadable synced plugin manifest.'))
      continue
    }
    for (const dir of (await listDirs(bucket)).filter(visible)) {
      if (Array.isArray(manifest.staleDirs) && manifest.staleDirs.includes(path.basename(dir))) continue
      const meta = await readJson<{ server_plugin_id?: string }>(dir + '.meta.json')
      const base = path.basename(dir).replace(/~g\d+$/, '')
      const entry = manifest.plugins.find(p => p && (meta?.server_plugin_id ? p.pluginId === meta.server_plugin_id : p.name === base))
      if (!entry) continue
      const def = await readJson<{ name?: string; defaultEnabled?: boolean }>(path.join(dir, '.claude-plugin', 'plugin.json'))
      const name = def?.name ?? entry.name
      if (typeof name !== 'string' || !/^[\w-][\w.-]*$/.test(name)) continue
      const id = name + '@synced'
      const group = found.get(id) ?? []
      group.push({ id, installPath: dir, organization: entry.marketplaceKind === 'org_marketplace', required: entry.installationPreference === 'required', defaultEnabled: def?.defaultEnabled !== false })
      found.set(id, group)
    }
  }
  const out: Plugin[] = []
  for (const [id, group] of found) {
    if (group.length === 1) out.push(group[0])
    else issue?.(root, tr(`Più profili o versioni per ${id}. Verifica la sorgente attiva.`, `Multiple profiles or versions for ${id}. Check the active source.`))
  }
  return out
}

export async function pluginSkills(c: Collector, dir: string, loc: Location, id: string, codex = false): Promise<Instance[]> {
  const def = await readJson<{ skills?: unknown }>(path.join(dir, codex ? '.codex-plugin' : '.claude-plugin', 'plugin.json'))
  const extra = Array.isArray(def?.skills) ? def.skills : [def?.skills]
  const dirs = new Set<string>()
  const root = await realPath(dir)
  for (const spec of ['./skills', ...extra]) {
    if (typeof spec !== 'string' || !spec.startsWith('./') || spec.includes('\\') || spec.split('/').includes('..')) continue
    const sub = path.resolve(dir, spec)
    if (!(await isDir(sub)) || normalize(sub) === normalize(dir)) continue
    const candidates = await exists(path.join(sub, 'SKILL.md')) ? [sub] : (await listDirs(sub)).filter(visible)
    for (const p of candidates) {
      if (!await exists(path.join(p, 'SKILL.md'))) continue
      const rel = path.relative(root, await realPath(path.join(p, 'SKILL.md')))
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) dirs.add(p)
    }
  }
  const out: Instance[] = []
  for (const p of dirs) {
    const inst = await c.skill(p, loc, { source: 'plugin:' + id })
    if (inst) out.push(inst)
  }
  return out
}

/** Gli esempi di Anthropic restano nativi. */
export async function classifySyncedSkill(inst: Instance): Promise<void> {
  const bucket = path.dirname(inst.path)
  const manifest = await readJson<{ skills?: { name?: string; source?: string }[] }>(path.join(bucket, 'manifest.json'))
  if (!Array.isArray(manifest?.skills)) return
  const entry = manifest.skills.find(s => s?.name === path.basename(inst.path))
  if (entry && typeof entry.source === 'string' && !entry.source.startsWith('anthropic') && await plain(inst.path))
    inst.synced = true
}
