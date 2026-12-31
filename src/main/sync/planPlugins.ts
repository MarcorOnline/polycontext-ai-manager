// Plugin nativi: lo stesso plugin installato da ogni agente dal suo marketplace. In archivio resta solo la voce (Manifest.plugins).
// È il secondo piano che avvia un processo, dopo la disinstallazione: parte solo dall'utente che applica l'anteprima, mai da solo
// (autoApplyBlock), mai dal watcher e mai come mirroring. I comandi si costruiscono solo dal marketplace già registrato nell'altro
// agente e dall'id, entrambi validati (nativeSource): i testi del plugin si mostrano e basta.
import path from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { appBudget, locMap } from '@shared/budget'
import { fmtList, tr } from '@shared/i18n'
import { APP_LABELS, isToolApp, type Instance, type Inventory, type ManagedPluginStatus, type ScopeAppId, type SyncAction, type SyncPlan } from '@shared/types'
import { maskLine } from '../console/mask'
import { exists, readText } from '../core/fsutil'
import { parseCodexToml } from '../scanner/parsers'
import { AGENT_NAME, claudeMarkets, codexMarkets, nativeSource, partsHash, pluginContents, pluginParts, type Market, type NativeSource, type PluginParts } from '../scanner/pluginParts'
import { ctx, tilde, type Ctx, type CtxOptions, type SyncEngineOptions } from './context'
import { fingerprint, pointsTo } from './fsops'
import { readJsonPath, readTomlTable } from './mcp'
import { mirrorScan, otherAgent, repoReferences } from './mirror'
import { newPlan, push, type Internal, type PlanEnv, type PlanRecord } from './plan'
import { unmanageMirror } from './planRemove'
import { pluginInstalls, type PluginInstall } from './plugins'
import { key as skillKey } from './skillReferences'
import { MANIFEST_FILE, type BackupSession } from './store'

export const pluginKey = (id: string) => `plugin:${id}`
export const isPluginKey = (key: string) => key.startsWith('plugin:')

const markets = async (c: Pick<Ctx, 'paths'>, app: ScopeAppId): Promise<Map<string, Market>> =>
  app === 'claude' ? claudeMarkets(c.paths.claude.home)
    : codexMarkets(c.paths.codex.home, parseCodexToml((await readText(path.join(c.paths.codex.home, 'config.toml'))) ?? ''))

/** Da dove l'altro agente prenderebbe il plugin, riletto adesso. */
async function sourceNow(c: Pick<Ctx, 'paths'>, id: string, to: ScopeAppId, dir?: string): Promise<NativeSource | string> {
  const [from, dest] = await Promise.all([markets(c, otherAgent(to)), markets(c, to)])
  return nativeSource(to, id, dir, from, dest)
}

/** I comandi da eseguire, uguali nell'anteprima e nell'esecuzione. */
export function installCommands(to: ScopeAppId, id: string, add?: Market['add']): { market?: string[]; install: string[]; undo: string[] } {
  if (to === 'codex')
    return {
      ...(add ? { market: ['plugin', 'marketplace', 'add', add.source, ...(add.ref ? ['--ref', add.ref] : []), '--json'] } : {}),
      install: ['plugin', 'add', id, '--json'],
      undo: ['plugin', 'remove', id, '--json']
    }
  const pin = add?.ref && (/^[\w.-]+\/[\w.-]+$/.test(add.source) ? `@${add.ref}` : `#${add.ref}`)
  return {
    ...(add ? { market: ['plugin', 'marketplace', 'add', `${add.source}${pin ?? ''}`, '--scope', 'user'] } : {}),
    install: ['plugin', 'install', id, '--scope', 'user'],
    undo: ['plugin', 'uninstall', id, '--scope', 'user', '--keep-data']
  }
}

// ---------------- Stato ----------------

/** Codex esegue gli hook di un plugin solo dopo che l'utente li ha approvati: l'approvazione sta nel suo config.toml. */
async function hooksToTrust(c: Pick<Ctx, 'paths'>, id: string, dir?: string): Promise<boolean> {
  if (!dir || !(await pluginParts(dir, 'codex', {}))?.hooks.length) return false
  try {
    const states = (parseToml((await readText(path.join(c.paths.codex.home, 'config.toml'))) ?? '') as { hooks?: { state?: Record<string, { trusted_hash?: unknown }> } }).hooks?.state ?? {}
    return !Object.entries(states).some(([k, v]) => k.startsWith(`${id}:`) && typeof v?.trusted_hash === 'string')
  } catch {
    return false
  }
}

const release = (v?: string) => (v && /^v?\d+\.\d+/.test(v) ? v.replace(/^v/, '') : undefined)

/** Lo stato dei plugin in archivio, letto dai file dei due agenti e dei profili Codex di Orca. */
export async function managedPlugins(c: Ctx): Promise<ManagedPluginStatus[]> {
  const entries = Object.entries(c.manifest.plugins ?? {})
  if (!entries.length) return []
  const all = await pluginInstalls(c.paths)
  const orca = await Promise.all(c.paths.orca.codexHomes.map(async (h) => new Map(parseCodexToml((await readText(path.join(h, 'config.toml'))) ?? '').plugins.map((p) => [p.id, p.enabled]))))
  const out: ManagedPluginStatus[] = []
  for (const [id, { targets }] of entries) {
    const st = all.get(id) ?? {}
    const agents = targets.map((app) => ({ app, installed: !!st[app], ...(st[app] ? { enabled: st[app].enabled, version: st[app].version } : {}) }))
    const versions = new Set(agents.map((a) => release(a.version)).filter(Boolean))
    const notes: string[] = []
    if (st.codex?.enabled && (await hooksToTrust(c, id, st.codex.dir))) notes.push(tr('Codex non esegue gli hook di questo plugin finché non li approvi: scrivi /hooks in Codex.', "Codex doesn't run this plugin's hooks until you approve them: type /hooks in Codex."))
    const behind = st.codex?.enabled ? orca.filter((o) => !o.get(id)).length : 0
    if (behind) notes.push(tr(`Orca · Codex: ${behind === 1 ? 'un account non lo ha ancora acceso' : `${behind} account non lo hanno ancora acceso`}. Lo riceve quando Orca riallinea la sua configurazione.`, `Orca · Codex: ${behind === 1 ? 'one account has' : `${behind} accounts have`} not turned it on yet. It arrives when Orca realigns its configuration.`))
    out.push({
      key: pluginKey(id), id, name: id.split('@')[0], agents, notes,
      state: agents.some((a) => !a.installed) ? 'missing' : agents.some((a) => !a.enabled) ? 'off' : versions.size > 1 ? 'versions' : 'ok'
    })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

// ---------------- Piano ----------------

const short = (s: string) => {
  const t = maskLine(s.replace(/\s+/g, ' ').trim(), [])
  return t.length > 160 ? `${t.slice(0, 159)}…` : t
}

/** Cosa arriva installando: provenienza, contenuto e comandi esatti. I testi del plugin sono di terzi e restano testo. */
async function describe(to: ScopeAppId, id: string, src: NativeSource, market: Market | undefined): Promise<{ text: string; exposed: string[] }> {
  const { exposed, ...x } = await pluginContents(src.parts, to)
  const cmd = installCommands(to, id, src.add)
  const cli = to === 'codex' ? 'codex' : 'claude'
  const line = (label: string, items: string[]) => (items.length ? [`${label} (${items.length}): ${items.join(', ')}`] : [])
  return {
    exposed,
    text: [
      `${tr('Origine', 'Source')}: ${market?.add?.source ?? id.split('@')[1]}${market?.add?.ref ? ` (${market.add.ref})` : ''}`,
      ...line('Skill', x.skills),
      ...line(tr('Comandi', 'Commands'), x.commands),
      ...line(tr('Agenti', 'Agents'), x.agents),
      ...(src.parts.hooks.length ? [`Hook (${src.parts.hooks.length}):`, ...src.parts.hooks.map((h) => `  ${h.event}${h.matcher ? ` [${short(h.matcher)}]` : ''}: ${short(h.run)}`)] : []),
      ...(src.parts.servers.length ? [tr(`Server MCP (${src.parts.servers.length}):`, `MCP servers (${src.parts.servers.length}):`), ...src.parts.servers.map((s) => `  ${s.name}: ${short(s.def.url ?? [s.def.command, ...(s.def.args ?? [])].join(' '))}`)] : []),
      ...(src.parts.other.length ? [`${tr('Altro che viene eseguito', 'Other parts that run')}: ${src.parts.other.map((o) => o.name).join(', ')}`] : []),
      `${tr('Token in più a ogni sessione', 'Extra tokens in every session')}: ~${(to === 'claude' ? x.weight?.claude : x.weight?.openai) ?? 0}`,
      tr('Comandi:', 'Commands run:'),
      ...[cmd.market, cmd.install].filter((a): a is string[] => !!a).map((a) => `  ${cli} ${a.map((s) => (/\s/.test(s) ? `"${s}"` : s)).join(' ')}`)
    ].join('\n')
  }
}

/** Cosa ha il plugin nell'agente di partenza che nell'altro non arriva. */
function lost(from: ScopeAppId, to: ScopeAppId, here: PluginParts | undefined, there: PluginParts): string | undefined {
  if (!here) return undefined
  const events = new Set(there.hooks.map((h) => h.event))
  const items = [
    ...[...new Set(here.hooks.map((h) => h.event))].filter((e) => !events.has(e)).map((e) => tr(`l'hook ${e}`, `the ${e} hook`)),
    ...(to === 'codex' && here.agents.length ? [tr(`${here.agents.length === 1 ? 'un agente' : `${here.agents.length} agenti`}`, `${here.agents.length === 1 ? 'one agent' : `${here.agents.length} agents`}`)] : []),
    ...here.servers.filter((s) => !there.servers.some((t) => t.name === s.name)).map((s) => tr(`il server MCP ${s.name}`, `the MCP server ${s.name}`))
  ]
  return items.length ? tr(`In ${AGENT_NAME[from]} il plugin ha anche ${fmtList(items)}: ${AGENT_NAME[to]} non li carica.`, `In ${AGENT_NAME[from]} the plugin also has ${fmtList(items)}: ${AGENT_NAME[to]} doesn't load them.`) : undefined
}

type PluginEnv = PlanEnv & { opts: CtxOptions }

/**
 * Un plugin su tutti e due gli agenti: installazione dove manca, voce in archivio, e poi via quello che sarebbe un doppione
 * (riferimenti in mirroring e di Poly Bridge, copie con lo stesso nome). Tutto ciò che si toglie aspetta l'installazione verificata.
 */
export async function planPlugin(env: PluginEnv, inv: Inventory | null, id: string): Promise<SyncPlan> {
  const c = await ctx(env.opts)
  const home = c.paths.home
  const key = pluginKey(id)
  const name = id.split('@')[0]
  const here = (await pluginInstalls(c.paths)).get(id) ?? {}
  const from: ScopeAppId | undefined = here.claude ? 'claude' : here.codex ? 'codex' : undefined
  if (!inv || !from) throw new Error(tr('La sorgente o il progetto sono cambiati. Ripeti la scansione.', 'The source or project changed. Scan again.'))
  const to = otherAgent(from)
  const agent = AGENT_NAME[to]
  const rec = newPlan(env.plans, 'plugin')
  const missing = !here[to]
  let needs: string | undefined
  let names: string[]
  if (missing) {
    const src = await sourceNow(c, id, to, here[from]!.dir)
    if (typeof src === 'string') throw new Error(tr(`${name} non si può installare in ${agent}: ${src}.`, `${name} can't be installed in ${agent}: ${src}.`))
    const market = (await markets(c, from)).get(id.split('@')[1])
    const { text, exposed } = await describe(to, id, src, market)
    names = (await pluginContents(src.parts, to)).skills
    const config = to === 'codex' ? path.join(c.paths.codex.home, 'config.toml') : path.join(c.paths.claude.home, 'settings.json')
    needs = `install:${key}:${to}`
    push(rec, {
      id: needs, op: 'install', itemKey: key, path: config, auto: false, backup: true, preview: text,
      detail: tr(`Installa ${name} anche in ${agent}, dal marketplace ${market?.name}. Prima salva nel backup le voci che cambiano in ${tilde(config, home)}`, `Install ${name} in ${agent} too, from the ${market?.name} marketplace. First back up the entries that change in ${tilde(config, home)}`)
    }, { install: { id, to, from: here[from]!.dir, hash: partsHash(src.parts), add: src.add } })
    const warn = (it: string, en: string) => rec.plan.warnings.push(tr(it, en))
    warn(`Applicare avvia ${to === 'codex' ? 'Codex' : 'Claude Code'}, che scarica e installa codice di terzi: leggi nell’anteprima cosa contiene.`, `Applying starts ${to === 'codex' ? 'Codex' : 'Claude Code'}, which downloads and installs third-party code: read in the preview what it contains.`)
    if (!src.declared) warn(`Il plugin non ha una versione fatta per ${agent}, che ne legge però il formato: l’anteprima elenca ciò che ne caricherebbe.`, `The plugin has no version made for ${agent}, which can read its format though: the preview lists what it would load.`)
    if (!src.entry.dir) warn(`Il plugin si scarica solo installandolo: l’elenco viene dalla copia che hai in ${AGENT_NAME[from]}. Se hook, server MCP o comandi scaricati sono diversi, Poly lo disinstalla subito.`, `The plugin is only downloaded when installing it: the list comes from the copy you have in ${AGENT_NAME[from]}. If the downloaded hooks, MCP servers or commands differ, Poly uninstalls it right away.`)
    if (src.parts.hooks.length && to === 'codex') warn('Codex non esegue gli hook finché non li approvi tu, scrivendo /hooks in Codex. Poly non lo fa al posto tuo.', "Codex doesn't run the hooks until you approve them, by typing /hooks in Codex. Poly doesn't do it for you.")
    if (src.parts.hooks.length && to === 'claude') warn('Claude esegue gli hook del plugin dalla prossima sessione, senza chiedere altro.', "Claude runs the plugin's hooks from the next session, without asking again.")
    const remote = src.parts.servers.filter((s) => s.def.url).map((s) => s.name)
    if (remote.length) warn(`${remote.join(', ')}: ${agent} può chiedere un accesso suo, separato da quello di ${AGENT_NAME[from]}.`, `${remote.join(', ')}: ${agent} may ask for its own sign-in, separate from the one in ${AGENT_NAME[from]}.`)
    if (exposed.length) warn(`In Claude ${exposed.length === 1 ? `la skill ${exposed[0]} parte solo se la chiami tu` : `${exposed.length} skill partono solo se le chiami tu (${exposed.join(', ')})`}: Codex può usarle da sé.`, `In Claude ${exposed.length === 1 ? `the skill ${exposed[0]} only runs when you call it` : `${exposed.length} skills only run when you call them (${exposed.join(', ')})`}: Codex can use them on its own.`)
    const less = lost(from, to, here[from]!.dir ? await pluginParts(here[from]!.dir!, from, {}) : undefined, src.parts)
    if (less) rec.plan.warnings.push(less)
    if (to === 'codex' && c.paths.orca.codexHomes.length) warn('Orca · Codex lo riceve quando Orca riallinea i suoi account: Poly non ci scrive.', 'Orca · Codex gets it when Orca realigns its accounts: Poly does not write there.')
  } else names = here[to]!.dir ? (await pluginContents((await pluginParts(here[to]!.dir!, to, {}))!, to)).skills : []

  const managed = c.manifest.plugins?.[id]
  if (!managed || managed.targets.length < 2)
    push(rec, {
      op: 'adopt', itemKey: key, path: path.join(c.root, MANIFEST_FILE), auto: false, backup: false,
      detail: tr(`Segna in archivio che vuoi ${name} su Claude e Codex: ognuno usa il suo, Poly non ne tiene una copia`, `Record in the library that you want ${name} on Claude and Codex: each uses its own, Poly keeps no copy`)
    }, { pluginEntry: true, needs })
  await replaced(c, rec, inv, id, to, names, needs)
  if (!rec.plan.actions.length) throw new Error(tr(`${name} è già in archivio e installato su Claude e Codex.`, `${name} is already in the library and installed on Claude and Codex.`))
  rec.plan.notes = [missing
    ? tr('Ogni agente installa il plugin dal suo marketplace e se lo aggiorna da sé. Poly controlla l’installazione prima di togliere altro.', 'Each agent installs the plugin from its marketplace and updates it on its own. Poly checks the installation before removing anything else.')
    : tr('Il plugin è già installato su Claude e Codex: non si installa niente.', 'The plugin is already installed on Claude and Codex: nothing gets installed.')]
  return rec.plan
}

/** Quello che con il plugin installato sarebbe un doppione nell'agente `to`. needs: l'installazione da cui dipende toglierlo. */
async function replaced(c: Ctx, rec: PlanRecord, inv: Inventory, id: string, to: ScopeAppId, names: string[], needs?: string): Promise<void> {
  const home = c.paths.home
  const source = pluginKey(id)
  const agent = AGENT_NAME[to]
  const wanted = new Set(names.map(skillKey))
  const now = await mirrorScan(c)
  const locs = locMap(inv)
  // Riferimenti in mirroring allo stesso plugin: escono dall'archivio con i loro collegamenti.
  const mirrored = Object.entries(c.manifest.skills).filter(([, e]) => e.mirror?.source === source).map(([n]) => n)
  for (const n of mirrored) await unmanageMirror(c, rec, n, { needs })
  if (mirrored.length) {
    const others = locMap(now).get('user:agents:skills')?.consumers.filter(isToolApp) ?? []
    if (to === 'codex' && others.length) rec.plan.warnings.push(tr(`Il mirroring portava queste skill anche a ${fmtList(others.map((a) => APP_LABELS[a]))}: con il plugin installato nei due agenti lì non arrivano più.`, `Mirroring also brought these skills to ${fmtList(others.map((a) => APP_LABELS[a]))}: with the plugin installed in both agents they no longer arrive there.`))
  }
  for (const s of inv.instances.filter((i) => i.kind === 'skill' && i.source === source))
    for (const { dir, project } of await repoReferences(inv, s))
      push(rec, { id: `reference:${dir}`, op: 'repo', itemKey: source, path: dir, auto: false, backup: true,
        detail: tr(`Togli il collegamento di Poly Bridge ${tilde(dir, home)}: lo sostituisce il plugin`, `Remove the Poly Bridge link ${tilde(dir, home)}: the plugin replaces it`)
      }, { needs, reference: { repo: project, name: s.name, target: dir, previous: await fingerprint(dir) } })

  const twin = (i: Instance) => i.kind === 'skill' && wanted.has(skillKey(i.name)) && !i.source && !i.native
  const user = appBudget(now, new Map(), to).items.filter((e) => twin(e.inst) && e.loc.level === 'user')
  for (const { inst, loc } of user) {
    const managed = c.manifest.skills[path.basename(inst.path)] && (await pointsTo(inst.path, path.join(c.root, 'skills', path.basename(inst.path))))
    if (managed) {
      rec.plan.warnings.push(tr(`${inst.name} è anche nell’archivio di Poly: ${agent} ne vedrebbe due. Se preferisci quella del plugin, toglila dall’archivio.`, `${inst.name} is also in Poly's library: ${agent} would see two. If you prefer the plugin's one, remove it from the library.`))
      continue
    }
    const tools = loc.consumers.filter(isToolApp)
    push(rec, { op: 'retire', itemKey: source, path: inst.path, auto: false, backup: true, ...(tools.length ? { optional: true } : {}),
      detail: tr(`Sposta nel backup ${tilde(inst.path, home)}: con il plugin ${agent} avrebbe due ${inst.name}${tools.length ? `. La ${tools.length === 1 ? 'legge' : 'leggono'} anche ${fmtList(tools.map((a) => APP_LABELS[a]))}` : ''}`, `Move ${tilde(inst.path, home)} to the backup: with the plugin ${agent} would have two ${inst.name}${tools.length ? `. ${fmtList(tools.map((a) => APP_LABELS[a]))} ${tools.length === 1 ? 'reads' : 'read'} it too` : ''}`)
    }, { needs, fp: await fingerprint(inst.path) })
  }
  // Le copie nei progetti sono una scelta di chi li cura: si mostrano senza spunta. Quelle di un installatore restano a lui.
  for (const i of inv.instances) {
    const loc = locs.get(i.locationId)
    if (!twin(i) || i.origin || loc?.level !== 'project' || !loc.consumers.includes(to) || !(await exists(i.path))) continue
    push(rec, { op: 'retire', itemKey: source, path: i.path, auto: false, backup: true, optional: true,
      detail: tr(`Sposta nel backup la copia di ${i.name} in ${tilde(i.path, home)}${i.tracked ? ' (versionata in git: è una modifica da committare)' : ''}`, `Move the copy of ${i.name} in ${tilde(i.path, home)} to the backup${i.tracked ? ' (tracked in git: it is a change to commit)' : ''}`)
    }, { needs, fp: await fingerprint(i.path) })
  }
}

export function planUnmanagePlugin(c: Ctx, rec: PlanRecord, id: string): void {
  if (!c.manifest.plugins?.[id]) return
  const name = id.split('@')[0]
  push(rec, { op: 'unmanage', itemKey: pluginKey(id), path: path.join(c.root, MANIFEST_FILE), auto: false, backup: false,
    detail: tr(`Togli ${name} dall'archivio: il plugin resta installato dov'è`, `Remove ${name} from the library: the plugin stays installed where it is`) })
}

// ---------------- Esecuzione ----------------

/** Perché l'installazione in anteprima non vale più. */
export async function installStale(c: Ctx, i: NonNullable<Internal['install']>): Promise<string | undefined> {
  if ((await pluginInstalls(c.paths)).get(i.id)?.[i.to]) return tr(`${AGENT_NAME[i.to]} ha già questo plugin`, `${AGENT_NAME[i.to]} already has this plugin`)
  const src = await sourceNow(c, i.id, i.to, i.from)
  return typeof src === 'string' || partsHash(src.parts) !== i.hash || src.add?.source !== i.add?.source || src.add?.ref !== i.add?.ref
    ? tr('il plugin o il suo marketplace sono cambiati dopo l’anteprima', 'the plugin or its marketplace changed after the preview') : undefined
}

/** Le voci che i comandi cambiano, una per una: il ripristino le rimette senza riportare indietro il resto dei file. */
async function keepConfig(c: Ctx, to: ScopeAppId, id: string, session: BackupSession): Promise<void> {
  const market = id.split('@')[1]
  if (to === 'codex') {
    const file = path.join(c.paths.codex.home, 'config.toml')
    for (const keys of [['plugins', id], ['marketplaces', market]] as [string, string][]) await session.keepValue(file, 'toml', keys, await readTomlTable(file, keys).catch(() => undefined))
    return
  }
  const dir = c.paths.claude.home
  for (const [file, keys] of [
    ['settings.json', ['enabledPlugins', id]], ['settings.json', ['extraKnownMarketplaces', market]],
    ['plugins/installed_plugins.json', ['plugins', id]], ['plugins/known_marketplaces.json', [market]]
  ] as [string, string[]][]) {
    const f = path.join(dir, ...file.split('/'))
    await session.keepValue(f, 'json', keys, await readJsonPath(f, keys).catch(() => undefined))
  }
}

export async function executeInstall(opts: Pick<SyncEngineOptions, 'runClaude' | 'runCodex'>, c: Ctx, i: NonNullable<Internal['install']>, session: BackupSession): Promise<void> {
  const agent = AGENT_NAME[i.to]
  const run = i.to === 'codex' ? opts.runCodex : opts.runClaude
  if (!run) throw new Error(tr(`${agent} non è disponibile in questa app`, `${agent} is not available in this app`))
  const cmd = installCommands(i.to, i.id, i.add)
  const call = async (args: string[]) => {
    const r = await run(args, c.paths.home, { install: true })
    const out = maskLine(r.out.replace(/\s+/g, ' ').trim(), []).slice(-600)
    if (!r.ok) throw new Error(tr(`${args.slice(0, 3).join(' ')} non è riuscito${out ? `: ${out}` : ''}`, `${args.slice(0, 3).join(' ')} failed${out ? `: ${out}` : ''}`))
  }
  await keepConfig(c, i.to, i.id, session)
  if (cmd.market) {
    await call(cmd.market)
    // Ora si legge la copia che ha scaricato l'altro agente: se esegue qualcosa di diverso dall'anteprima ci si ferma qui.
    const src = await sourceNow(c, i.id, i.to, i.from)
    if (typeof src === 'string') throw new Error(tr(`Il marketplace è registrato, ma il plugin non si può installare: ${src}`, `The marketplace is registered, but the plugin can't be installed: ${src}`))
    if (src.add || partsHash(src.parts) !== i.hash)
      throw new Error(tr('Il marketplace ora pubblica hook, server MCP o comandi diversi dall’anteprima: niente è stato installato. Ripeti l’anteprima per vedere quelli nuovi.', 'The marketplace now publishes hooks, MCP servers or commands that differ from the preview: nothing was installed. Preview again to see the new ones.'))
  }
  await call(cmd.install)
  const done: PluginInstall | undefined = (await pluginInstalls(c.paths)).get(i.id)?.[i.to]
  if (!done?.enabled || !done.dir) throw new Error(tr(`il comando è terminato ma ${i.id} non risulta installato e acceso in ${agent}`, `the command finished but ${i.id} does not show as installed and on in ${agent}`))
  const src = await sourceNow(c, i.id, i.to, i.from)
  const parts = await pluginParts(done.dir, i.to, typeof src === 'string' ? {} : src.entry.entry)
  if (!parts || partsHash(parts) !== i.hash) {
    await call(cmd.undo)
    throw new Error(tr(`Il plugin scaricato ha hook, server MCP o comandi diversi dall’anteprima: Poly l’ha subito disinstallato da ${agent}. Aggiornalo in ${AGENT_NAME[otherAgent(i.to)]}, così l’anteprima mostra la versione nuova, e riprova.`, `The downloaded plugin has hooks, MCP servers or commands that differ from the preview: Poly uninstalled it from ${agent} right away. Update it in ${AGENT_NAME[otherAgent(i.to)]}, so the preview shows the new version, and try again.`))
  }
}

/** Le operazioni di un piano che aspettano l'installazione, da saltare se non è riuscita. */
export const waitingFor = (a: SyncAction, int: Internal, done: Set<string>): boolean => !!int.needs && int.needs !== a.id && !done.has(int.needs)
