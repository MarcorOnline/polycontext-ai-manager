// «Elimina» (cestino e tasto destro): toglie una skill, un plugin o un server MCP nel modo giusto per ogni copia. Come si toglie lo
// decide deleteRoute (src/shared/deletion.ts): la cartella va nel backup, la voce MCP esce dal suo file, il plugin lo disinstalla il
// comando del suo agente, ciò che è in archivio esce dall'archivio e dalle app. Il renderer manda solo una chiave o gli id delle copie.
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { locMap } from '@shared/budget'
import { deleteRoute } from '@shared/deletion'
import { fmtList, tr } from '@shared/i18n'
import { APP_LABELS, type AppId, type DeleteRequest, type Instance, type Inventory, type Location, type SkillTargetId, type SyncPlan } from '@shared/types'
import { exists, normalize } from '../core/fsutil'
import { isTracked } from '../core/gitIndex'
import { AGENT_NAME, PLUGIN_ID } from '../scanner/pluginParts'
import { ctx, MCP_TARGETS, SKILL_TARGETS, targetPath, tilde, type Ctx } from './context'
import { fingerprint, inspect, pointsTo, samePath } from './fsops'
import { isCodexInternal, readJsonPath, readTomlTable } from './mcp'
import { isMirrored } from './mirror'
import { editFp, newPlan, push, type PlanEnv, type PlanRecord } from './plan'
import { installCommands, planUnmanagePlugin } from './planPlugins'
import { removeMcp, skillRepoEdits, uninstallClaude, unmanageMirror } from './planRemove'
import { claudeInstallations, installedPlugins } from './plugins'
import { overrideOf, type RepoEdit } from './scope'

type Copy = { i: Instance; loc: Location }
type EntryEdit = Extract<RepoEdit, { kind: 'json' | 'toml' }>

const keysOf = (e: EntryEdit) => (e.kind === 'json' ? e.keyPath : e.keys)
const slot = (file: string, keys: string[]) => `${normalize(file)}\0${keys.join('\0')}`
const tracked = (yes: boolean) => (yes ? tr(' (versionato in git: è una modifica da committare)', ' (tracked in git: it is a change to commit)') : '')

export async function planDelete(env: PlanEnv, inv: Inventory | null, req: DeleteRequest): Promise<SyncPlan> {
  if (!inv) throw new Error(tr('Aggiorna prima la scansione.', 'Refresh the scan first.'))
  const c = await ctx(env.opts)
  const rec = newPlan(env.plans, 'delete')
  const warn = (w: string) => { if (!rec.plan.warnings.includes(w)) rec.plan.warnings.push(w) }
  const locs = locMap(inv)
  const whole = 'key' in req
  const key = whole ? req.key.toLowerCase() : ''
  const copies: Copy[] = inv.instances.flatMap((i) => {
    const loc = locs.get(i.locationId)
    const wanted = whole ? `${i.kind}:${i.name.toLowerCase()}` === key : req.instances.includes(i.id)
    return loc && wanted && i.kind !== 'instructions' ? [{ i, loc }] : []
  })
  if (!whole && copies.length < new Set(req.instances).size) throw new Error(tr('Una copia non c’è più: aggiorna la scansione.', 'A copy no longer exists: refresh the scan.'))

  const library = { skill: new Set<string>(), mcp: new Set<string>() }
  const pluginCopies = new Map<string, Copy[]>()
  const rest: Copy[] = []
  const blocked = new Map<string, Set<string>>()
  const where = ({ i, loc }: Copy) => (i.kind === 'plugin' ? loc.label : tilde(i.path, c.paths.home))
  const keep = (reason: string, place: string) => blocked.set(reason, (blocked.get(reason) ?? new Set()).add(place))
  const inProject = tr('qui arriva dall’archivio: si spegne per questo progetto dagli interruttori in Progetti, oppure si elimina dall’archivio', 'here it comes from the library: turn it off for this project with the switches in Projects, or delete it from the library')

  if (whole) for (const kind of ['skill', 'mcp'] as const) for (const name of Object.keys(kind === 'skill' ? c.manifest.skills : c.manifest.mcp))
    if (`${kind}:${name.toLowerCase()}` === key) library[kind].add(name)
  for (const x of copies) {
    const { i, loc } = x
    const route = deleteRoute(i, loc)
    if (route.how === 'plugin') {
      const k = `${route.app}:${route.id}`
      pluginCopies.set(k, [...(pluginCopies.get(k) ?? []), x])
      continue
    }
    const own = route.how === 'blocked' ? undefined : await libraryItem(c, x)
    if (own && (whole || loc.level !== 'project')) library[own.kind].add(own.name)
    else if (own) {
      keep(inProject, where(x))
      continue
    }
    if (route.how !== 'library') rest.push(x)
  }

  // ---------------- Archivio ----------------
  for (const name of library.skill) await deleteLibrarySkill(c, rec, name)
  const projects = library.mcp.size ? ((await env.opts.getProjects?.()) ?? []) : []
  for (const name of library.mcp) {
    const kept = await removeMcp(c, rec, name, projects)
    // Con tutte le copie in elenco, quelle che non sono dell'archivio hanno la loro operazione.
    if (!whole) kept.forEach(warn)
  }
  if ((library.skill.size || library.mcp.size) && env.opts.getSettings().cloud?.repo)
    warn(tr('L’archivio è su GitHub («I tuoi PC»): gli altri PC vedranno l’eliminazione fra le novità.', 'The library is on GitHub (“Your computers”): your other computers will see the deletion among the news.'))

  // ---------------- Copie ----------------
  const handled = new Set<string>()
  for (const [, int] of rec.internals) {
    if (int.edit?.kind === 'json' || int.edit?.kind === 'toml') handled.add(slot(int.edit.file, keysOf(int.edit)))
    if (int.mcp?.t === 'mcp-claude') handled.add(slot(c.paths.claude.stateJson, ['mcpServers', int.mcp.name]))
    if (int.mcp?.t === 'mcp-codex') handled.add(slot(path.join(c.paths.codex.home, 'config.toml'), ['mcp_servers', int.mcp.name]))
  }
  const todo = new Map<string, { x: Copy; edit?: EntryEdit; apps: Set<AppId> }>()
  for (const x of rest) {
    const { i, loc } = x
    if (i.kind === 'mcp') {
      const edits = await entryEdits(c, x)
      if (edits.some((e) => handled.has(slot(e.file, keysOf(e))))) continue
      const route = deleteRoute(i, loc)
      if (route.how === 'blocked') keep(route.reason, where(x))
      else if (!edits.length) keep(tr('la voce non c’è più o la gestisce l’app', 'the entry is gone or the app manages it'), where(x))
      else for (const edit of edits) add(slot(edit.file, keysOf(edit)), x, edit)
      continue
    }
    const route = deleteRoute(i, loc)
    if (route.how === 'blocked') {
      keep(route.reason, where(x))
      continue
    }
    const at = await physical(i.path)
    // Le ha già l'operazione dell'archivio: la cartella, i collegamenti a livello utente e quelli dei progetti.
    if ([...library.skill].some((n) => samePath(at, path.join(c.root, 'skills', n)) || (i.linked && SKILL_TARGETS.some((t) => samePath(targetPath(c.paths, t, n), i.path)))) || rec.plan.actions.some((a) => samePath(a.path, i.path))) continue
    const why = await notAFolder(c, i.path, at)
    if (why) keep(why, where(x))
    else add(normalize(at), x)
  }
  function add(k: string, x: Copy, edit?: EntryEdit): void {
    const t = todo.get(k) ?? { x, edit, apps: new Set<AppId>() }
    x.loc.consumers.forEach((a) => t.apps.add(a))
    todo.set(k, t)
  }
  // Le copie nei progetti sono una scelta di chi li cura: accanto a quella dell'utente si mostrano senza spunta.
  const user = library.skill.size + library.mcp.size > 0 || [...todo.values()].some(({ x }) => x.loc.level !== 'project')
  for (const { x, edit, apps } of todo.values()) {
    const project = x.loc.level === 'project'
    const extra = { auto: false, backup: true, ...(whole && user && project ? { optional: true } : {}) }
    const readers = fmtList([...apps].map((a) => APP_LABELS[a]))
    if (edit) {
      const file = tilde(edit.file, c.paths.home)
      const inside = x.loc.project && samePath(edit.file, c.paths.claude.stateJson) ? tr(` per il progetto ${tilde(x.loc.project, c.paths.home)}`, ` for the project ${tilde(x.loc.project, c.paths.home)}`) : ''
      push(rec, { id: `delete:mcp:${slot(edit.file, keysOf(edit)).replaceAll('\0', '/')}`, op: 'delete', itemKey: `mcp:${x.i.name}`, path: edit.file, ...extra,
        detail: tr(`Elimina il server MCP ${x.i.name} da ${file}${inside}${tracked(project && !inside && (await isTracked(edit.file)))}. Chi lo usa: ${readers}`, `Delete the MCP server ${x.i.name} from ${file}${inside}${tracked(project && !inside && (await isTracked(edit.file)))}. Used by: ${readers}`)
      }, { edit, editFp: await editFp(edit) })
      continue
    }
    const at = tilde(x.i.path, c.paths.home)
    const o = await inspect(x.i.path)
    push(rec, { op: 'delete', itemKey: `skill:${x.i.name}`, path: x.i.path, ...extra,
      detail: o.kind === 'link'
        ? tr(`Elimina il collegamento ${at}: la cartella a cui porta, ${tilde(o.target, c.paths.home)}, non viene toccata. Chi lo usa: ${readers}`, `Delete the link ${at}: the folder it leads to, ${tilde(o.target, c.paths.home)}, is left alone. Used by: ${readers}`)
        : tr(`Elimina la cartella ${at}${tracked(await isTracked(x.i.path))}. Chi la usa: ${readers}`, `Delete the folder ${at}${tracked(await isTracked(x.i.path))}. Used by: ${readers}`)
    }, { fp: await fingerprint(x.i.path) })
  }

  // ---------------- Plugin ----------------
  // Accanto ad altre copie il plugin non parte spuntato: con lui se ne va tutto quello che porta.
  const optional = rec.plan.actions.length > 0
  for (const [k, list] of pluginCopies) {
    const app = k.startsWith('codex:') ? 'codex' as const : 'claude' as const
    const id = k.slice(app.length + 1)
    const ops = PLUGIN_ID.test(id) ? await (app === 'codex' ? uninstallCodex : uninstallFromClaude)(c, rec, id, optional) : []
    if (!ops.length) {
      keep(tr(`il plugin ${id} non risulta installato in ${AGENT_NAME[app]}: aggiorna la scansione`, `the plugin ${id} does not show as installed in ${AGENT_NAME[app]}: refresh the scan`), where(list[0]))
      continue
    }
    const gate = { needs: ops[0] }
    const gone = inv.instances.filter((i) => i.source === `plugin:${id}` && locs.get(i.locationId)?.consumers.includes(app))
    if (list.some(({ i }) => i.kind !== 'plugin'))
      warn(tr(`${fmtList([...new Set(list.map(({ i }) => i.name))])} fa parte del plugin ${id.split('@')[0]} di ${AGENT_NAME[app]}, che si toglie tutto intero${others(gone, list)}`, `${fmtList([...new Set(list.map(({ i }) => i.name))])} is part of the ${AGENT_NAME[app]} plugin ${id.split('@')[0]}, which is removed as a whole${others(gone, list)}`))
    // Il plugin esce da un agente: in archivio non si può più volere su entrambi, e il mirroring delle sue skill non ha più un originale.
    if (!rec.plan.actions.some((a) => a.op === 'unmanage' && a.itemKey === `plugin:${id}`)) planUnmanagePlugin(c, rec, id, gate, optional)
    for (const [name, s] of Object.entries(c.manifest.skills))
      if (s.mirror?.from === app && s.mirror.source === `plugin:${id}` && !library.skill.has(name) && (await isMirrored(c, name))) {
        const before = rec.plan.actions.length
        await unmanageMirror(c, rec, name, gate, true)
        if (optional) for (const a of rec.plan.actions.slice(before)) a.optional = true
      }
  }

  for (const [reason, places] of blocked) warn(tr(`Resta in ${fmtList([...places])}: ${reason}.`, `It stays in ${fmtList([...places])}: ${reason}.`))
  if (!rec.plan.actions.length && !rec.plan.warnings.length) warn(tr('Non c’è niente da eliminare: aggiorna la scansione.', 'There is nothing to delete: refresh the scan.'))
  if (rec.plan.actions.length) rec.plan.notes = [tr('Una copia di tutto va nel backup: puoi ripristinarla da Archivio e backup. Le sessioni già aperte se ne accorgono alla prossima apertura.', 'A copy of everything goes to the backup: you can restore it from Library and backups. Sessions that are already open notice at their next start.')]
  return rec.plan
}

/** Che altro porta con sé il plugin, oltre alle copie scelte. */
function others(gone: Instance[], list: Copy[]): string {
  const names = [...new Set(gone.filter((g) => !list.some(({ i }) => i.id === g.id)).map((g) => g.name))]
  if (!names.length) return ''
  const shown = names.slice(0, 8)
  const more = names.length - shown.length
  return tr(`: con lui se ne va anche ${fmtList(more ? [...shown, `altri ${more}`] : shown)}`, `: ${fmtList(more ? [...shown, `${more} more`] : shown)} will go with it`)
}

/** L'elemento dell'archivio a cui porta questa copia: un collegamento, una destinazione che gestisce lui o una voce accesa da un interruttore. */
async function libraryItem(c: Ctx, { i, loc }: Copy): Promise<{ kind: 'skill' | 'mcp'; name: string } | undefined> {
  if (i.kind === 'skill') {
    const at = await physical(i.path)
    for (const [name, s] of Object.entries(c.manifest.skills)) {
      const ssot = path.join(c.root, 'skills', name)
      const target = (t: SkillTargetId) => samePath(targetPath(c.paths, t, name), i.path)
      if (samePath(at, ssot) || (i.linked && (await pointsTo(i.path, ssot))) || (s.default !== 'off' && SKILL_TARGETS.some((t) => s.targets.includes(t) && target(t)))) return { kind: 'skill', name }
    }
    return undefined
  }
  const m = i.kind === 'mcp' ? c.manifest.mcp[i.name] : undefined
  if (!m) return undefined
  if (loc.level === 'project') return loc.project && overrideOf(c.manifest, `mcp:${i.name}`, loc.project) === 'on' && loc.id.startsWith('project:claude-local:') ? { kind: 'mcp', name: i.name } : undefined
  return MCP_TARGETS.some((t) => (t === 'mcp-claude' || t === 'mcp-codex') && m.targets.includes(t) && samePath(targetPath(c.paths, t, i.name), loc.path)) ? { kind: 'mcp', name: i.name } : undefined
}

async function deleteLibrarySkill(c: Ctx, rec: PlanRecord, name: string): Promise<void> {
  if (await isMirrored(c, name)) return unmanageMirror(c, rec, name)
  const key = `skill:${name}`
  const ssot = path.join(c.root, 'skills', name)
  const home = c.paths.home
  const id = `remove:${key}:${ssot}`
  const links: string[] = []
  const own: string[] = []
  for (const t of SKILL_TARGETS) {
    const p = targetPath(c.paths, t, name)
    const o = await inspect(p)
    if (o.kind === 'link' && (samePath(o.target, ssot) || (await pointsTo(p, ssot)))) links.push(tilde(p, home))
    // Dove il collegamento non si può creare Poly tiene una copia: senza la skill in archivio non serve più a niente.
    else if (o.kind === 'dir' && c.manifest.skills[name].targets.includes(t) && c.manifest.skills[name].default !== 'off' && !samePath(await physical(p), ssot)) own.push(p)
  }
  push(rec, { id, op: 'remove', itemKey: key, path: ssot, auto: false, backup: true,
    detail: tr(`Elimina la skill ${name} dall'archivio (${tilde(ssot, home)})${links.length ? ` e i suoi collegamenti in ${fmtList(links)}` : ''}`, `Delete the skill ${name} from the library (${tilde(ssot, home)})${links.length ? ` and its links in ${fmtList(links)}` : ''}`)
  }, { fp: await fingerprint(ssot) })
  for (const p of own) push(rec, { op: 'delete', itemKey: key, path: p, auto: false, backup: true, detail: tr(`Elimina la copia in ${tilde(p, home)}`, `Delete the copy in ${tilde(p, home)}`) }, { fp: await fingerprint(p), with: id })
  await skillRepoEdits(c, rec, name, { with: id })
}

/** Le voci da togliere per un server definito in un file di configurazione. Vuoto: non c'è più, o è di Codex stesso. */
async function entryEdits(c: Ctx, { i, loc }: Copy): Promise<EntryEdit[]> {
  const json = (file: string, keyPath: string[]): EntryEdit => ({ kind: 'json', file, keyPath, value: undefined })
  const has = async (file: string, keys: string[]) => (await readJsonPath(file, keys).catch(() => undefined)) !== undefined
  if (loc.id.startsWith('user:claude:mcp:')) return (await has(loc.path, ['mcpServers', i.name])) ? [json(loc.path, ['mcpServers', i.name])] : []
  if (loc.id.startsWith('project:claude-local:')) {
    // Le chiavi dei progetti sono come le ha scritte Claude Code: la stessa cartella può averne più di una.
    const projects = ((await readJsonPath(loc.path, ['projects']).catch(() => undefined)) ?? {}) as Record<string, unknown>
    const out: EntryEdit[] = []
    for (const k of Object.keys(projects)) if (loc.project && samePath(k, loc.project) && (await has(loc.path, ['projects', k, 'mcpServers', i.name]))) out.push(json(loc.path, ['projects', k, 'mcpServers', i.name]))
    return out
  }
  if (path.basename(loc.path) === '.mcp.json') {
    for (const keys of [['mcpServers', i.name], [i.name]]) if (await has(loc.path, keys)) return [json(loc.path, keys)]
    return []
  }
  if (path.basename(loc.path) === 'config.toml' && loc.consumers.includes('codex')) {
    const keys: [string, string] = ['mcp_servers', i.name]
    const cur = await readTomlTable(loc.path, keys).catch(() => undefined)
    return cur && !isCodexInternal(cur, c.paths.codex.home) ? [{ kind: 'toml', file: loc.path, keys, value: undefined }] : []
  }
  return []
}

/** Dove sta davvero la voce nella cartella: ~/.claude/skills può essere un collegamento a un'altra cartella delle skill. */
const physical = async (p: string): Promise<string> => path.join(await fs.realpath(path.dirname(p)).catch(() => path.dirname(p)), path.basename(p))

/** Perché questo percorso non si sposta nel backup: la cartella è di un'altra app o di un plugin, oppure non è più una skill. */
async function notAFolder(c: Ctx, p: string, at: string): Promise<string | undefined> {
  const real = async (d: string) => fs.realpath(d).catch(() => d)
  const inside = async (dirs: (string | undefined)[]) => {
    for (const d of dirs) {
      const rel = d && path.relative(normalize(await real(d)), normalize(at))
      if (rel !== undefined && !rel.startsWith('..') && !path.isAbsolute(rel)) return true
    }
    return false
  }
  if (await inside([c.paths.orca.root, ...c.paths.orca.claudeHomes, ...c.paths.orca.codexHomes])) return tr('sta nella cartella di Orca, che Poly legge e non modifica', 'it is in the Orca folder, which Poly reads and does not change')
  if (await inside(Object.values(c.paths.tools ?? {}))) return tr('sta nella cartella di un altro strumento, che Poly legge e non modifica', 'it is in another tool’s folder, which Poly reads and does not change')
  if (await inside([path.join(c.paths.claude.home, 'plugins'), path.join(c.paths.codex.home, 'plugins')])) return tr('è dentro un plugin', 'it is inside a plugin')
  const o = await inspect(p)
  if (o.kind === 'link' || (o.kind === 'dir' && (await exists(path.join(p, 'SKILL.md'))))) return undefined
  return tr('la cartella non c’è più: aggiorna la scansione', 'the folder is gone: refresh the scan')
}

async function uninstallFromClaude(c: Ctx, rec: PlanRecord, id: string, optional: boolean): Promise<string[]> {
  const all = await claudeInstallations(c.paths).catch(() => [])
  return uninstallClaude(c, rec, all.filter((i) => i.id === id), all, optional)
}

async function uninstallCodex(c: Ctx, rec: PlanRecord, id: string, optional: boolean): Promise<string[]> {
  if (!(await installedPlugins(c.paths)).some((p) => p.id === id && p.codex !== undefined)) return []
  const file = path.join(c.paths.codex.home, 'config.toml')
  const [name, market] = id.split('@')
  const dir = path.join(c.paths.codex.home, 'plugins', 'cache', market, name)
  const op = `uninstall:codex:${id}`
  push(rec, { id: op, op: 'uninstall', itemKey: `plugin:${id}`, path: file, auto: false, backup: true, ...(optional ? { optional } : {}),
    detail: tr(`Disinstalla il plugin ${id} da Codex con codex ${installCommands('codex', id).undo.join(' ')}. Prima copia nel backup la sua voce in ${tilde(file, c.paths.home)} e ${tilde(dir, c.paths.home)}`, `Uninstall the plugin ${id} from Codex with codex ${installCommands('codex', id).undo.join(' ')}. First copy its entry in ${tilde(file, c.paths.home)} and ${tilde(dir, c.paths.home)} to the backup`)
  }, { uninstallCodex: { id, dir } })
  rec.plan.warnings.push(tr('Applicare avvia Codex (codex plugin remove). Orca·Codex si allinea quando riparte o alla prossima sessione.', 'Applying starts Codex (codex plugin remove). Orca·Codex catches up when it restarts or at the next session.'))
  return [op]
}
