import { realpath } from 'node:fs/promises'
import path from 'node:path'
import type { ProjectInfo } from '@shared/types'
import { exists, isDir, listDirs, normalize, readJson } from '../core/fsutil'
import type { Collector } from './collector'

export type PluginEntry = { scope?: string; installPath?: string; projectPath?: string }

/** I progetti in cui il plugin è installato, se ogni voce ha scope project o local. undefined: installato per tutti. */
export function projectInstalls(entries: PluginEntry[]): string[] | undefined {
  if (!entries.length || !entries.every(e => e?.scope === 'project' || e?.scope === 'local')) return undefined
  return [...new Set(entries.map(e => e.projectPath).filter((p): p is string => typeof p === 'string' && !!p))]
}

async function inside(root: string, file: string): Promise<boolean> {
  const resolved = await realpath(file).catch(() => undefined)
  if (!resolved) return false
  const rel = path.relative(root, resolved)
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
}

/** In Cursor skills sostituisce la ricerca automatica. Può indicare cartelle o singoli SKILL.md. */
async function cursorSkillDirs(dir: string): Promise<Set<string>> {
  const dirs = new Set<string>()
  const root = await realpath(dir).catch(() => undefined)
  if (!root) return dirs
  let specs: unknown
  for (const name of ['.cursor-plugin/plugin.json', '.claude-plugin/plugin.json', 'plugin.json']) {
    const file = path.join(dir, name)
    if (!(await exists(file))) continue
    if (!(await inside(root, file))) return dirs
    const manifest = await readJson<{ skills?: unknown }>(file)
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return dirs
    specs = manifest.skills
    break
  }
  const add = async (folder: string) => {
    const file = path.join(folder, 'SKILL.md')
    if (await inside(root, file)) dirs.add(folder)
  }
  if (specs === undefined) {
    await add(dir)
    specs = ['./skills']
  }
  for (const spec of Array.isArray(specs) ? specs : [specs]) {
    if (typeof spec !== 'string' || !spec || /[\\:\0]/.test(spec) || spec.startsWith('/') || spec.split('/').includes('..')) continue
    const target = path.join(dir, spec)
    const folder = path.basename(target) === 'SKILL.md' ? path.dirname(target) : target
    if (!(await isDir(folder)) || !(await inside(root, folder))) continue
    if (path.basename(target) === 'SKILL.md' || await exists(path.join(folder, 'SKILL.md'))) await add(folder)
    else for (const child of await listDirs(folder)) if (!path.basename(child).startsWith('.')) await add(child)
  }
  return dirs
}

/** Solo skill locali e importate da Claude Code. La cache da sola non indica quali plugin siano attivi. */
export async function scanCursorPlugins(
  c: Collector, cursor: string, installed: Record<string, PluginEntry | PluginEntry[]> | undefined,
  enabled: Record<string, boolean> | undefined, projects: ProjectInfo[]
): Promise<void> {
  const shared = new Map(c.instances
    .filter(i => i.kind === 'skill' && i.enabled && i.source?.startsWith('plugin:') && c.locations.get(i.locationId)?.consumers.includes('claude'))
    .map(i => [i.source + '|' + normalize(i.path), i]))

  async function load(id: string, dir: string, project?: ProjectInfo) {
    if (!path.isAbsolute(dir) || !(await isDir(dir))) return
    const key = project ? 'project:cursor:plugin:' + normalize(project.path) : 'user:cursor:plugin'
    for (const folder of await cursorSkillDirs(dir)) {
      const source = 'plugin:' + id
      const existing = !project && shared.get(source + '|' + normalize(folder))
      if (existing) {
        // Mantieni un'unica istanza per file. Solo le skill condivise passano a Cursor, gli MCP restano a Claude.
        const loc = c.locations.get(existing.locationId)!
        existing.locationId = c.location(loc.id + ':cursor', loc.label, loc.level, loc.path, [...loc.consumers, 'cursor'], loc.readonly).id
        continue
      }
      const loc = c.location(key + ':' + id, 'Cursor · plugin ' + id, project ? 'project' : 'user', dir, ['cursor'], true, project?.path)
      const inst = await c.skill(folder, loc, { source })
      if (inst && project && !project.locationIds.includes(loc.id)) project.locationIds.push(loc.id)
    }
  }

  const local = path.join(cursor, 'plugins', 'local')
  const root = await realpath(local).catch(() => undefined)
  if (root) for (const dir of await listDirs(local)) {
    const name = path.basename(dir)
    if (!name.startsWith('.') && await inside(root, dir)) await load(name + '@cursor-local', dir)
  }

  // Cursor legge soltanto installazioni registrate e abilitate esplicitamente nello scope giusto.
  const active = new Set<string>()
  for (const [id, entries] of Object.entries(installed ?? {})) {
    if (!Array.isArray(entries)) continue
    const user = enabled?.[id] === true ? entries.find(e => e?.scope === 'user') : undefined
    if (typeof user?.installPath !== 'string') continue
    active.add(id)
    await load(id, user.installPath)
  }
  for (const project of projects) {
    const overrides = project.overrides ?? []
    for (const setting of overrides.filter(o => o.kind === 'plugin' && o.apps.includes('claude'))) {
      const id = setting.name
      const entries = installed?.[id]
      if (!Array.isArray(entries)) continue
      const scoped = setting.value === 'on' && entries.find(e =>
        (e?.scope === 'project' || e?.scope === 'local') && typeof e.projectPath === 'string' && normalize(e.projectPath) === normalize(project.path))
      if (scoped && typeof scoped.installPath === 'string') await load(id, scoped.installPath, project)
      if (active.has(id) && (setting.value === 'off' || scoped))
        overrides.push({ ...setting, apps: ['cursor'], value: 'off' })
    }
  }
}
