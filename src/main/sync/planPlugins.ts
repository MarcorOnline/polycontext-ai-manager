// Plugin nativi: lo stesso plugin installato da ogni agente dal suo marketplace. In archivio resta solo la voce (Manifest.plugins).
// Come la disinstallazione, è un piano che avvia un processo: parte solo dall'utente che applica l'anteprima, mai da solo
// (autoApplyBlock), mai dal watcher e mai come mirroring. I comandi si costruiscono solo dal marketplace già registrato nell'altro
// agente e dall'id, entrambi validati (nativeSource): i testi del plugin si mostrano e basta.
// Fa eccezione planMissingPlugins: i plugin di un altro PC, con un clic in «I tuoi PC» e senza anteprima (docs/CLOUD.md).
import path from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { appBudget, locMap } from '@shared/budget'
import { fmtList, tr } from '@shared/i18n'
import { APP_LABELS, isToolApp, type AppId, type Instance, type Inventory, type ManagedPluginStatus, type ScopeAppId, type SyncAction, type SyncPlan } from '@shared/types'
import { maskLine } from '../console/mask'
import { exists, readText } from '../core/fsutil'
import { parseCodexToml } from '../scanner/parsers'
import { AGENT_NAME, claudeMarkets, codexMarkets, installedEntry, nativeSource, partsHash, PLUGIN_ID, pluginContents, pluginParts, remoteMarket, type Market, type NativeSource, type PluginParts } from '../scanner/pluginParts'
import { bridgedHooks } from './bridgeHooks'
import { ctx, tilde, type Ctx, type CtxOptions, type SyncEngineOptions } from './context'
import { fingerprint, pointsTo, samePath } from './fsops'
import { readJsonPath, readTomlTable } from './mcp'
import { isMirrored, mirrorScan, otherAgent, repoReferences } from './mirror'
import { newPlan, push, type Gate, type Internal, type PlanEnv, type PlanRecord } from './plan'
import { mirrorLinks, unmanageMirror } from './planRemove'
import { installedPlugins, pluginInstalls, type PluginInstall } from './plugins'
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

/** Cosa carica l'agente dalla copia installata, con la voce del suo marketplace. */
const installedParts = async (c: Pick<Ctx, 'paths'>, app: ScopeAppId, id: string, dir?: string): Promise<PluginParts | undefined> =>
  dir ? pluginParts(dir, app, await installedEntry(app, id, await markets(c, app))) : undefined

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
  if (!(await installedParts(c, 'codex', id, dir))?.hooks.length) return false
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
  return t.length > 2000 ? `${t.slice(0, 2000)}… (${tr(`altri ${t.length - 2000} caratteri`, `${t.length - 2000} more characters`)})` : t
}

/** Cosa arriva installando: provenienza, contenuto e comandi esatti. I testi del plugin sono di terzi e restano testo. */
async function describe(to: ScopeAppId, id: string, src: NativeSource, market: Market | undefined): Promise<{ text: string; exposed: string[] }> {
  const { exposed, ...x } = await pluginContents(src.parts, to)
  const cmd = installCommands(to, id, src.add)
  const cli = to === 'codex' ? 'codex' : 'claude'
  const line = (label: string, items: string[]) => (items.length ? [`${label} (${items.length}): ${items.map(short).join(', ')}`] : [])
  const server = ({ name, def, helper }: PluginParts['servers'][number]) => [
    `${short(name)}: ${short(def.url ?? [def.command, ...(def.args ?? [])].join(' '))}`,
    ...(helper ? [tr(`per gli header esegue ${short(helper)}`, `runs ${short(helper)} for its headers`)] : []),
    ...(def.env ? [tr(`variabili ${short(Object.keys(def.env).join(', '))}`, `variables ${short(Object.keys(def.env).join(', '))}`)] : [])
  ].join(' · ')
  return {
    exposed,
    text: [
      `${tr('Origine', 'Source')}: ${market?.add?.source ?? id.split('@')[1]}${market?.add?.ref ? ` (${market.add.ref})` : ''}`,
      ...line('Skill', x.skills),
      ...line(tr('Comandi', 'Commands'), x.commands),
      ...line(tr('Agenti', 'Agents'), x.agents),
      ...(src.parts.hooks.length ? [`Hook (${src.parts.hooks.length}):`, ...src.parts.hooks.map((h) => `  ${h.event}${h.matcher ? ` [${short(h.matcher)}]` : ''}: ${short(h.run)}`)] : []),
      ...(src.parts.servers.length ? [tr(`Server MCP (${src.parts.servers.length}):`, `MCP servers (${src.parts.servers.length}):`), ...src.parts.servers.map((s) => `  ${server(s)}`)] : []),
      ...(src.parts.other.length ? [`${tr('Altro codice', 'Other code')} (${src.parts.other.length}):`, ...src.parts.other.map((o) => `  ${short(o.name)}${o.run ? `: ${short(o.run)}` : ''}`)] : []),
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
    ...here.servers.filter((s) => !there.servers.some((t) => t.name === s.name)).map((s) => tr(`il server MCP ${s.name}`, `the MCP server ${s.name}`)),
    ...here.other.map((o) => o.name), ...here.unseen
  ]
  return items.length ? tr(`In ${AGENT_NAME[from]} il plugin ha anche ${fmtList(items)}: ${AGENT_NAME[to]} non li carica.`, `In ${AGENT_NAME[from]} the plugin also has ${fmtList(items)}: ${AGENT_NAME[to]} doesn't load them.`) : undefined
}

export interface MissingPlugin {
  id: string
  app: ScopeAppId
  source: string
  ref?: string
}

type PluginEnv = PlanEnv & { opts: CtxOptions & { userData: string } }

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
  // Cosa deve essere vero perché le altre operazioni partano: l'installazione riuscita, o il plugin ancora acceso in tutti e due.
  let gate: Gate = { both: id }
  let names: string[]
  if (missing) {
    const src = await sourceNow(c, id, to, here[from]!.dir)
    if (typeof src === 'string') throw new Error(tr(`${name} non si può installare in ${agent}: ${src}.`, `${name} can't be installed in ${agent}: ${src}.`))
    const market = (await markets(c, from)).get(id.split('@')[1])
    const { text, exposed } = await describe(to, id, src, market)
    names = (await pluginContents(src.parts, to)).skills
    const config = to === 'codex' ? path.join(c.paths.codex.home, 'config.toml') : path.join(c.paths.claude.home, 'settings.json')
    const install = `install:${key}:${to}`
    gate = { needs: install }
    push(rec, {
      id: install, op: 'install', itemKey: key, path: config, auto: false, backup: true, preview: text,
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
    const less = lost(from, to, await installedParts(c, from, id, here[from]!.dir), src.parts)
    if (less) rec.plan.warnings.push(less)
    if (to === 'codex' && c.paths.orca.codexHomes.length) warn('Orca · Codex lo riceve quando Orca riallinea i suoi account: Poly non ci scrive.', 'Orca · Codex gets it when Orca realigns its accounts: Poly does not write there.')
    const bridged = await bridgedHooks(env.opts.userData, inv.projects.map((p) => p.path), to, here[from]!.dir)
    if (src.parts.hooks.length && bridged.length) rec.plan.warnings.push(tr(`Poly Bridge porta già hook di questo plugin a ${agent} in ${fmtList(bridged.map((p) => tilde(p, home)))}: dopo l’installazione toglili da Agenti › Solo in questo progetto, altrimenti partono due volte.`, `Poly Bridge already brings hooks from this plugin to ${agent} in ${fmtList(bridged.map((p) => tilde(p, home)))}: after installing, remove them in Agents › Only in this project, or they run twice.`))
  } else {
    const parts = await installedParts(c, to, id, here[to]!.dir)
    names = parts ? (await pluginContents(parts, to)).skills : []
  }
  const off = (['claude', 'codex'] as const).filter((a) => here[a] && !here[a].enabled)

  const managed = c.manifest.plugins?.[id]
  if (!managed || managed.targets.length < 2)
    push(rec, {
      op: 'adopt', itemKey: key, path: path.join(c.root, MANIFEST_FILE), auto: false, backup: false,
      detail: tr(`Segna in archivio che vuoi ${name} su Claude e Codex: ognuno usa il suo, Poly non ne tiene una copia`, `Record in the library that you want ${name} on Claude and Codex: each uses its own, Poly keeps no copy`)
    }, { pluginEntry: true, ...(missing ? gate : {}) })
  // Un plugin spento non sostituisce niente: mirroring e copie restano finché non si accende.
  if (missing || !off.length) await replaced(c, rec, inv, id, to, names, gate)
  else rec.plan.warnings.push(tr(`${name} è spento in ${fmtList(off.map((a) => AGENT_NAME[a]))}: Poly non toglie mirroring e copie con lo stesso nome finché non lo accendi.`, `${name} is off in ${fmtList(off.map((a) => AGENT_NAME[a]))}: Poly keeps mirroring and copies with the same name until you turn it on.`))
  if (!rec.plan.actions.length) throw new Error(tr(`${name} è già in archivio e installato su Claude e Codex.`, `${name} is already in the library and installed on Claude and Codex.`))
  rec.plan.notes = [missing
    ? tr('Ogni agente installa il plugin dal suo marketplace e se lo aggiorna da sé. Poly controlla l’installazione prima di togliere altro.', 'Each agent installs the plugin from its marketplace and updates it on its own. Poly checks the installation before removing anything else.')
    : tr('Il plugin è già installato su Claude e Codex: non si installa niente.', 'The plugin is already installed on Claude and Codex: nothing gets installed.')]
  return rec.plan
}

/**
 * I plugin che l'utente ha su un altro PC e qui mancano («I tuoi PC»). Nessuna anteprima del contenuto, perché qui non ce n'è una copia:
 * l'utente ha visto origine e comandi e ha premuto Installa. Id e sorgente li ha già validati `decode`, e qui si ricontrollano.
 */
export async function planMissingPlugins(env: PlanEnv, list: MissingPlugin[]): Promise<PlanRecord> {
  const { claude, codex } = await env.opts.getPaths()
  const rec = newPlan(env.plans, 'plugin')
  for (const { id, app, source, ref } of list)
    push(rec, {
      id: `install:${pluginKey(id)}:${app}`, op: 'install', itemKey: pluginKey(id), path: app === 'codex' ? path.join(codex.home, 'config.toml') : path.join(claude.home, 'settings.json'), auto: false, backup: true,
      detail: tr(`Installa ${id} in ${AGENT_NAME[app]}, da ${source}`, `Install ${id} in ${AGENT_NAME[app]}, from ${source}`)
    }, { install: { id, to: app, add: { source, ...(ref ? { ref } : {}) } } })
  return rec
}

/** Quello che con il plugin installato sarebbe un doppione nell'agente `to`. gate: da cosa dipende toglierlo. */
async function replaced(c: Ctx, rec: PlanRecord, inv: Inventory, id: string, to: ScopeAppId, names: string[], gate: Gate): Promise<void> {
  const home = c.paths.home
  const source = pluginKey(id)
  const agent = AGENT_NAME[to]
  const wanted = new Set(names.map(skillKey))
  const now = await mirrorScan(c)
  const locs = locMap(inv)
  const tools = (apps: AppId[]) => fmtList(apps.map((a) => APP_LABELS[a]))
  const alsoRead = (apps: AppId[]) => apps.length ? tr(`. ${apps.length === 1 ? 'Legge' : 'Leggono'} questa cartella anche ${tools(apps)}`, `. ${tools(apps)} ${apps.length === 1 ? 'reads' : 'read'} this folder too`) : ''
  // Riferimenti in mirroring allo stesso plugin: escono dall'archivio con i loro collegamenti.
  const mirrored = Object.entries(c.manifest.skills).filter(([, e]) => e.mirror?.source === source).map(([n]) => n)
  const others = new Set<AppId>()
  for (const n of mirrored) {
    if (!(await isMirrored(c, n))) {
      rec.plan.warnings.push(tr(`${n}: in archivio non c’è più il riferimento di Poly ma una skill scritta da altri. Poly non la tocca: decidi in Archivio e backup quale tenere.`, `${n}: the library no longer holds Poly's reference but a skill written by something else. Poly leaves it alone: choose which one to keep in Library and backups.`))
      continue
    }
    for (const link of await mirrorLinks(c, n))
      for (const l of now.locations) if (samePath(l.path, path.dirname(link))) for (const a of l.consumers) if (isToolApp(a)) others.add(a)
    await unmanageMirror(c, rec, n, gate)
  }
  if (others.size) {
    rec.plan.warnings.push(tr(`Il mirroring portava queste skill anche a ${tools([...others])}: con il plugin installato nei due agenti lì non arrivano più.`, `Mirroring also brought these skills to ${tools([...others])}: with the plugin installed in both agents they no longer arrive there.`))
  }
  for (const s of inv.instances.filter((i) => i.kind === 'skill' && i.source === source))
    for (const { dir, project, consumers } of await repoReferences(inv, s)) {
      // I collegamenti per gli altri strumenti restano: a loro il plugin non arriva.
      if (!consumers.includes(to)) continue
      const more = alsoRead(consumers.filter(isToolApp))
      push(rec, { id: `reference:${dir}`, op: 'repo', itemKey: source, path: dir, auto: false, backup: true,
        detail: tr(`Togli il collegamento di Poly Bridge ${tilde(dir, home)}: lo sostituisce il plugin${more}`, `Remove the Poly Bridge link ${tilde(dir, home)}: the plugin replaces it${more}`)
      }, { ...gate, reference: { repo: project, name: s.name, target: dir, previous: await fingerprint(dir) } })
    }

  const twin = (i: Instance) => i.kind === 'skill' && wanted.has(skillKey(i.name)) && !i.source && !i.native
  const user = appBudget(now, new Map(), to).items.filter((e) => twin(e.inst) && e.loc.level === 'user')
  for (const { inst, loc } of user) {
    const managed = c.manifest.skills[path.basename(inst.path)] && (await pointsTo(inst.path, path.join(c.root, 'skills', path.basename(inst.path))))
    if (managed) {
      rec.plan.warnings.push(tr(`${inst.name} è anche nell’archivio di Poly: ${agent} ne vedrebbe due. Se preferisci quella del plugin, toglila dall’archivio.`, `${inst.name} is also in Poly's library: ${agent} would see two. If you prefer the plugin's one, remove it from the library.`))
      continue
    }
    const readers = loc.consumers.filter(isToolApp)
    push(rec, { op: 'retire', itemKey: source, path: inst.path, auto: false, backup: true, ...(readers.length ? { optional: true } : {}),
      detail: tr(`Sposta nel backup ${tilde(inst.path, home)}: con il plugin ${agent} avrebbe due ${inst.name}${alsoRead(readers)}`, `Move ${tilde(inst.path, home)} to the backup: with the plugin ${agent} would have two ${inst.name}${alsoRead(readers)}`)
    }, { ...gate, fp: await fingerprint(inst.path) })
  }
  // Le copie nei progetti sono una scelta di chi li cura: si mostrano senza spunta. Quelle di un installatore restano a lui.
  for (const i of inv.instances) {
    const loc = locs.get(i.locationId)
    if (!twin(i) || i.origin || loc?.level !== 'project' || !loc.consumers.includes(to) || !(await exists(i.path))) continue
    push(rec, { op: 'retire', itemKey: source, path: i.path, auto: false, backup: true, optional: true,
      detail: tr(`Sposta nel backup la copia di ${i.name} in ${tilde(i.path, home)}${i.tracked ? ' (versionata in git: è una modifica da committare)' : ''}`, `Move the copy of ${i.name} in ${tilde(i.path, home)} to the backup${i.tracked ? ' (tracked in git: it is a change to commit)' : ''}`)
    }, { ...gate, fp: await fingerprint(i.path) })
  }
}

/** gate: l'operazione che lo disinstalla da un agente, da cui dipende questa. */
export function planUnmanagePlugin(c: Ctx, rec: PlanRecord, id: string, gate?: Gate, optional = false): void {
  if (!c.manifest.plugins?.[id]) return
  const name = id.split('@')[0]
  push(rec, { op: 'unmanage', itemKey: pluginKey(id), path: path.join(c.root, MANIFEST_FILE), auto: false, backup: false, ...(optional ? { optional } : {}),
    detail: gate ? tr(`Togli ${name} dall'archivio: non è più voluto su ogni agente`, `Remove ${name} from the library: it is no longer wanted on every agent`)
      : tr(`Togli ${name} dall'archivio: il plugin resta installato dov'è`, `Remove ${name} from the library: the plugin stays installed where it is`) }, gate)
}

// ---------------- Esecuzione ----------------

/** Perché ciò che il plugin sostituisce non si può più togliere: nel frattempo manca o è spento da una parte. */
export async function bothStale(c: Ctx, id: string): Promise<string | undefined> {
  const now = (await pluginInstalls(c.paths)).get(id)
  return now?.claude?.enabled && now.codex?.enabled ? undefined : tr('il plugin non è più installato e acceso su Claude e Codex', 'the plugin is no longer installed and on in Claude and Codex')
}

/** Perché l'installazione in anteprima non vale più. */
export async function installStale(c: Ctx, i: NonNullable<Internal['install']>): Promise<string | undefined> {
  if ((await pluginInstalls(c.paths)).get(i.id)?.[i.to]) return tr(`${AGENT_NAME[i.to]} ha già questo plugin`, `${AGENT_NAME[i.to]} already has this plugin`)
  if (i.hash === undefined) {
    const m = await remoteMarket(i.to, i.id, i.add!, await markets(c, i.to))
    return typeof m === 'string' ? `${i.id}: ${m}` : undefined
  }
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
  // Da un altro PC la sorgente è sempre indicata: il marketplace si registra solo se manca, perché un plugin di prima può averlo già portato.
  const fromPc = i.hash === undefined
  const source = async () => {
    const m = await remoteMarket(i.to, i.id, i.add!, await markets(c, i.to))
    if (typeof m === 'string') throw new Error(`${i.id}: ${m}`)
    return m.add
  }
  const cmd = installCommands(i.to, i.id, fromPc ? await source() : i.add)
  const call = async (args: string[]) => {
    const r = await run(args, c.paths.home, { install: true })
    const out = maskLine(r.out.replace(/\s+/g, ' ').trim(), []).slice(-600)
    if (!r.ok) throw new Error(tr(`${args.slice(0, 3).join(' ')} non è riuscito${out ? `: ${out}` : ''}`, `${args.slice(0, 3).join(' ')} failed${out ? `: ${out}` : ''}`))
  }
  await keepConfig(c, i.to, i.id, session)
  if (cmd.market) {
    await call(cmd.market)
  }
  if (cmd.market && fromPc) {
    // Il nome del marketplace lo decide il repo: se è un altro, il plugin arriverebbe da una sorgente diversa da quella mostrata.
    if (await source()) throw new Error(tr(`${i.id}: il marketplace registrato ha un altro nome, quindi non ho installato niente.`, `${i.id}: the registered marketplace has another name, so nothing was installed.`))
  } else if (cmd.market) {
    // Ora si legge la copia che ha scaricato l'altro agente: se esegue qualcosa di diverso dall'anteprima ci si ferma qui.
    const src = await sourceNow(c, i.id, i.to, i.from)
    if (typeof src === 'string') throw new Error(tr(`Il marketplace è registrato, ma il plugin non si può installare: ${src}`, `The marketplace is registered, but the plugin can't be installed: ${src}`))
    if (src.add || partsHash(src.parts) !== i.hash)
      throw new Error(tr('Il marketplace ora pubblica hook, server MCP o comandi diversi dall’anteprima: niente è stato installato. Ripeti l’anteprima per vedere quelli nuovi.', 'The marketplace now publishes hooks, MCP servers or commands that differ from the preview: nothing was installed. Preview again to see the new ones.'))
  }
  const before = await pluginInstalls(c.paths)
  // Anche un comando che finisce con un errore può aver già installato: conta solo ciò che si rilegge dopo.
  const failed = await call(cmd.install).then(() => undefined, (e: Error) => e.message)
  const after = await pluginInstalls(c.paths)
  const done: PluginInstall | undefined = after.get(i.id)?.[i.to]
  if (!done) throw new Error(failed ?? tr(`il comando è terminato ma ${i.id} non risulta installato in ${agent}`, `the command finished but ${i.id} does not show as installed in ${agent}`))
  const parts = await installedParts(c, i.to, i.id, done.dir)
  const same = fromPc || (!!parts && partsHash(parts) === i.hash)
  if (same && !failed) {
    if (done.enabled || fromPc) return
    throw new Error(tr(`${i.id} è installato in ${agent}, ma spento: il plugin arriva così. Accendilo in ${agent} e ripeti: Poly completerà il resto.`, `${i.id} is installed in ${agent}, but off: the plugin comes that way. Turn it on in ${agent} and try again: Poly will complete the rest.`))
  }
  // Non è quello dell'anteprima, o il comando non è arrivato in fondo: si toglie, con i plugin che ha portato con sé.
  const added = [i.id]
  for (const id of added) for (const d of (await installedParts(c, i.to, id, after.get(id)?.[i.to]?.dir))?.dependencies ?? []) {
    const dep = d.includes('@') ? d : `${d}@${id.split('@')[1]}`
    if (PLUGIN_ID.test(dep) && !added.includes(dep) && after.get(dep)?.[i.to] && !before.get(dep)?.[i.to]) added.push(dep)
  }
  const problems: string[] = []
  for (const id of added) await call(installCommands(i.to, id).undo).catch((e: Error) => problems.push(e.message))
  const now = await pluginInstalls(c.paths)
  const left = added.filter((id) => now.get(id)?.[i.to])
  const why = failed ?? tr('Il plugin scaricato ha hook, server MCP o comandi diversi dall’anteprima.', 'The downloaded plugin has hooks, MCP servers or commands that differ from the preview.')
  if (left.length)
    throw new Error(tr(`${why} Attenzione: ${fmtList(left)} è ancora installato in ${agent}, perché Poly non è riuscito a toglierlo${problems.length ? ` (${problems.join('; ')})` : ''}. Disinstallalo tu da ${agent}.`, `${why} Warning: ${fmtList(left)} is still installed in ${agent}, because Poly couldn't remove it${problems.length ? ` (${problems.join('; ')})` : ''}. Uninstall it yourself from ${agent}.`))
  throw new Error(failed
    ? tr(`${why} Poly ha tolto da ${agent} ciò che era già arrivato.`, `${why} Poly removed from ${agent} what had already arrived.`)
    : tr(`${why} Poly l’ha subito disinstallato da ${agent}. Aggiornalo in ${AGENT_NAME[otherAgent(i.to)]}, così l’anteprima mostra la versione nuova, e riprova.`, `${why} Poly uninstalled it from ${agent} right away. Update it in ${AGENT_NAME[otherAgent(i.to)]}, so the preview shows the new version, and try again.`))
}

/**
 * Le voci di un backup d'installazione che il ripristino lascia stare: il marketplace serve ormai anche ad altri plugin.
 * entries: le voci di quel backup che prima non c'erano.
 */
export async function marketsInUse(paths: Ctx['paths'], entries: { originalPath: string; keyPath?: string[] }[]): Promise<{ file: string; key: string; market: string; by: string[] }[]> {
  const ids = new Set(entries.filter((e) => ['plugins', 'enabledPlugins'].includes(e.keyPath?.[0] ?? '')).map((e) => e.keyPath![1]))
  if (!ids.size) return []
  const all = await installedPlugins(paths)
  return entries.flatMap(({ originalPath: file, keyPath = [] }) => {
    const app = samePath(file, path.join(paths.codex.home, 'config.toml')) ? 'codex' as const : 'claude' as const
    const market = keyPath.length === 2 && ['marketplaces', 'extraKnownMarketplaces'].includes(keyPath[0]) ? keyPath[1]
      : keyPath.length === 1 && path.basename(file) === 'known_marketplaces.json' ? keyPath[0] : undefined
    const by = market ? all.filter((p) => p[app] !== undefined && p.id.endsWith(`@${market}`) && !ids.has(p.id)).map((p) => p.id) : []
    return market && by.length ? [{ file, key: keyPath.join('/'), market, by }] : []
  })
}

/** Le operazioni di un piano che aspettano l'installazione, da saltare se non è riuscita. */
export const waitingFor = (a: SyncAction, int: Internal, done: Set<string>): boolean => !!int.needs && int.needs !== a.id && !done.has(int.needs)
