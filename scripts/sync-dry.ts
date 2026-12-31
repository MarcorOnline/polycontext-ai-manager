// Prova di sola lettura sui percorsi reali: candidati e anteprima di adozione. Non applica nulla.
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installerSkills } from '@shared/installers'
import { DEFAULT_EXCLUDES } from '@shared/types'
import { DEFAULT_SETTINGS } from '../src/main/core/settings'
import { scan } from '../src/main/scanner'
import { resolvePaths } from '../src/main/paths/resolver'
import { SyncEngine } from '../src/main/sync/engine'

// Archivio e dati in una cartella temporanea: quello reale non viene creato né letto.
const tmp = process.argv[2] ?? mkdtempSync(path.join(os.tmpdir(), 'polyctx-dry-'))
const settings = { ...DEFAULT_SETTINGS, ssotPath: path.join(tmp, 'polycontext'), sync: { watch: false, autoRealign: false, notify: false } }
// POLYCONTEXT_ROOTS (cartelle separate da ;): scansione dei progetti, per le skill locali copiate in più progetti.
const roots = (process.env.POLYCONTEXT_ROOTS ?? '').split(';').filter(Boolean)
const inv = roots.length ? (await scan({ roots, excludeDirs: DEFAULT_EXCLUDES, maxDepth: 6 })).inventory : undefined
const projects = inv?.projects.map((p) => p.path) ?? []
const engine = new SyncEngine({ userData: path.join(tmp, 'ud'), getSettings: () => settings, getPaths: () => resolvePaths(), getProjects: () => projects })
const t0 = Date.now()
const cands = await engine.candidates()
console.log(`candidati: ${cands.length} in ${Date.now() - t0} ms`)
for (const c of cands)
  console.log(
    `${c.identical ? ' ' : '≠'} ${c.key.padEnd(34)} ${c.copies.map((x) => `${x.label ?? x.target}${x.linked ? '(link)' : ''}${x.tracked ? '(git)' : ''}`).join(',').padEnd(40)} -> ${c.defaultTargets.join(',')}${c.blocked ? `  BLOCCATO: ${c.blocked}` : ''}${c.notes?.length ? `  (${c.notes.join('; ')})` : ''}`
  )
for (const x of inv ? installerSkills(inv) : []) console.log(`gestite da ${x.installer} in ${x.projects.length} progetti: ${x.skills.join(', ')}`)
// Prime skill/istruzioni più tutti i server MCP adottabili (spenti di default se definiti solo per un progetto, come nella UI).
const pick = [...cands.filter((c) => c.kind !== 'mcp').slice(0, 3), ...cands.filter((c) => c.kind === 'mcp' && !c.blocked)]
const plan = await engine.planAdopt(pick.map((c) => ({ key: c.key, sourcePath: [...c.copies].sort((a, b) => b.mtime.localeCompare(a.mtime))[0].realPath, targets: c.defaultTargets, ...(c.projects?.length ? { offExcept: c.projects } : {}) })))
console.log('\nANTEPRIMA (non applicata):')
for (const a of plan.actions) console.log(`  [${a.op}] ${a.detail}`)
for (const w of plan.warnings) console.log(`  ! ${w}`)
const st = await engine.getStatus()
console.log(`\nstato: archivio esiste=${st.ssotExists} fileLinkMode=${st.fileLinkMode}`)
