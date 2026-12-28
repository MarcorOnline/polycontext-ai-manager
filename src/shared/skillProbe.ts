import { appBudget } from './budget'
import type { Instance, Inventory, ProbeProfile, SkillObservation, SkillProbeResult } from './types'

type ProbeApp = SkillProbeResult['family'] | 'orca-claude' | 'orca-codex'

/** Ogni colonna risponde solo della propria fonte. null = nessuna prova, anche per liste parziali. */
export interface SkillRow {
  name: string
  installed: boolean
  expected: boolean
  available: boolean | null
  injected: boolean | null
  origin?: 'curated' | 'orca'
  installedCopies: number
  cliEntries: number
  sessionEntries: number
}

export interface SkillMatrix {
  installed: number
  expected: number
  available: number | null
  injected: number | null
  rows: SkillRow[]
}

function qualifiedName(inst: Instance): string {
  const plugin = inst.source === 'claude.ai' ? 'anthropic-skills'
    : inst.source?.startsWith('plugin:') ? inst.pluginName ?? inst.source.slice(7).split('@')[0] : undefined
  return plugin && !inst.name.toLowerCase().startsWith(plugin.toLowerCase() + ':') ? plugin + ':' + inst.name : inst.name
}

export function projectKey(path: string, platform: string): string {
  return platform === 'win32' ? path.replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase() : path.replace(/\/+$/, '')
}

/** Confronto di nomi per la stessa cartella, mai una somma fra account o una stima delle invocazioni. */
export function skillMatrix(
  inv: Inventory, app: ProbeApp, project: string, cli?: SkillProbeResult, session?: SkillObservation, account?: string
): SkillMatrix {
  const family = app === 'orca-claude' ? 'claude' : app === 'orca-codex' ? 'codex' : app
  const dir = (path: string) => projectKey(path, inv.platform)
  const cwd = dir(project)
  if (cli && (cli.family !== family || dir(cli.cwd) !== cwd || (cli.error && cli.error !== 'partial'))) cli = undefined
  if (session && (session.family !== family || dir(session.cwd) !== cwd)) session = undefined

  const locations = inv.locations.filter((l) =>
    l.consumers.includes(app) && (!account || !l.account || l.account === account) &&
    (l.level !== 'project' || (l.project && dir(l.project) === cwd)))
  const projectPath = inv.projects.find((p) => dir(p.path) === cwd)?.path ?? project
  const budget = appBudget({ ...inv, locations }, new Map(), app, projectPath)
  const ids = new Set(locations.filter((l) => !l.account || !budget.account || l.account === budget.account).map((l) => l.id))
  const rows = new Map<string, SkillRow>()
  const get = (name: string) => {
    const key = name.toLowerCase()
    let row = rows.get(key)
    if (!row) {
      row = {
        name, installed: false, expected: false,
        available: cli && !cli.error ? false : null, injected: session && !session.partial ? false : null,
        installedCopies: 0, cliEntries: 0, sessionEntries: 0
      }
      rows.set(key, row)
    }
    return row
  }

  // Anche una skill spenta è installata. Più collegamenti allo stesso file sono una singola copia.
  const paths = new Set<string>()
  const aliases = new Map<string, SkillRow | null>()
  for (const inst of inv.instances) {
    if (inst.kind !== 'skill' || !ids.has(inst.locationId)) continue
    const row = get(qualifiedName(inst))
    const path = row.name + '\0' + dir(inst.realPath)
    if (paths.has(path)) continue
    paths.add(path)
    row.installed = true
    row.installedCopies++
    if (row.name.includes(':') && row.installedCopies === 1) {
      const bare = row.name.slice(row.name.indexOf(':') + 1).toLowerCase()
      aliases.set(bare, aliases.has(bare) ? null : row)
    }
  }
  for (const { inst } of budget.items) if (inst.kind === 'skill') get(qualifiedName(inst)).expected = true

  // Alcune versioni delle CLI omettono il prefisso. Non confondere nomi standalone con plugin omonimi.
  for (const list of [cli, session]) {
    if (!list) continue
    const seen = new Set(list.names.map((s) => s.toLowerCase()))
    for (const name of seen) {
      if (!name.includes(':')) continue
      const bare = name.slice(name.indexOf(':') + 1)
      const alias = aliases.get(bare)
      // Se un altro plugin compare solo nella CLI o in sessione, anche quello rende ambiguo il nome.
      if (alias && (seen.has(bare) || alias.name.toLowerCase() !== name)) aliases.delete(bare)
    }
  }
  function record(names: string[], column: 'available' | 'injected') {
    for (const name of names) {
      const key = name.toLowerCase()
      const alias = aliases.get(key)
      const row = alias && !rows.get(key)?.installed ? alias : get(name)
      row[column] = true
      if (column === 'available') row.cliEntries++
      else {
        row.sessionEntries++
        const origin = session?.origins?.[name]
        if (origin === 'curated' || origin === 'orca') row.origin = origin
      }
    }
  }
  if (cli) record(cli.names, 'available')
  if (session) record(session.names, 'injected')
  const list = [...rows.values()].sort((a, b) => a.name.localeCompare(b.name))
  const count = (field: 'installed' | 'expected' | 'available' | 'injected') => list.filter((row) => row[field]).length
  return {
    installed: count('installed'), expected: count('expected'),
    available: cli && (cli.names.length || !cli.error) ? count('available') : null,
    injected: session && (session.names.length || !session.partial) ? count('injected') : null,
    rows: list
  }
}

export function profileInventory(inv: Inventory, { family, catalog }: ProbeProfile): Inventory {
  if (!catalog) return inv
  // Cambiano solo le skill proprie dello strumento. Progetto e sorgenti condivise restano visibili.
  const locations = inv.locations.filter(l => !l.id.startsWith(`user:${family}:skills:`) && !l.id.startsWith(`user:${family}:skill:`))
  return { ...inv, locations: locations.concat(catalog.locations), instances: inv.instances.concat(catalog.instances) }
}

/** Confronta solo gli inventari, senza attribuire la CLI o la cronologia a un account. */
export function profileDifferences(matrices: SkillMatrix[]) {
  const names = new Map<string, string>()
  const profiles = matrices.map(matrix => {
    const states = new Map<string, 'active' | 'installed'>()
    for (const row of matrix.rows) {
      if (!row.installed) continue
      const key = row.name.toLowerCase()
      names.set(key, row.name)
      states.set(key, row.expected ? 'active' : 'installed')
    }
    return states
  })
  return [...names].flatMap(([key, name]) => {
    const states = profiles.map(p => p.get(key) ?? 'missing')
    return states.some(s => s !== states[0]) ? [{ name, states }] : []
  }).sort((a, b) => a.name.localeCompare(b.name))
}
