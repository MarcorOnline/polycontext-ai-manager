// Esegue lo scanner senza UI: `npm run scan -- <root> [<root>...]`
import { DEFAULT_EXCLUDES } from '@shared/types'
import { scan } from '../src/main/scanner'

const roots = process.argv.slice(2)
const { inventory: inv } = await scan({ roots, excludeDirs: DEFAULT_EXCLUDES, maxDepth: 6 })
const by = <T,>(xs: T[], f: (x: T) => string) => xs.reduce<Record<string, number>>((m, x) => ((m[f(x)] = (m[f(x)] ?? 0) + 1), m), {})
console.log(`scansione in ${inv.durationMs} ms · ${inv.locations.length} location · ${inv.instances.length} istanze · ${inv.projects.length} progetti`)
console.log('istanze per tipo', by(inv.instances, (i) => i.kind))
console.log('entità per stato', by(inv.entities, (e) => `${e.kind}/${e.status}`))
console.log('location utente:')
for (const l of inv.locations.filter((l) => l.level !== 'project')) {
  const n = inv.instances.filter((i) => i.locationId === l.id)
  if (n.length) console.log(`  [${l.consumers.join(',')}]${l.readonly ? ' (ro)' : ''} ${l.label}: ${n.length}`)
}
console.log('MCP:')
for (const i of inv.instances.filter((i) => i.kind === 'mcp')) {
  const l = inv.locations.find((x) => x.id === i.locationId)!
  console.log(`  ${i.enabled ? '●' : '○'} ${i.name} [${i.mcp?.transport}] ${i.mcp?.url ?? i.mcp?.command ?? ''} ← ${l.label}${i.source ? ' ' + i.source : ''}`)
}
console.log('drift:'); for (const d of inv.drift) console.log(`  ⚠ ${d.title}\n     ${d.detail.replace(/\n/g, '\n     ')}`)
console.log('divergenti:', inv.entities.filter((e) => e.status === 'divergent').map((e) => `${e.kind}:${e.name}`).slice(0, 25).join(', '))
console.log('issue:', inv.issues.length); for (const i of inv.issues.slice(0, 12)) console.log('  ', i.message, '—', i.path)
const instr = inv.instances.filter((i) => i.kind === 'instructions' && inv.locations.find((l) => l.id === i.locationId)?.level === 'user')
for (const i of instr) console.log(`  istruzioni ${i.path}: ${i.weight?.openai} tok o200k, import: ${i.imports?.join(' → ') || '—'}`)
