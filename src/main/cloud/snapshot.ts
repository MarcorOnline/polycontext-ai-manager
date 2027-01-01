import { promises as fs } from 'node:fs'
import path from 'node:path'
import { parse as parseToml } from 'smol-toml'
import YAML from 'yaml'
import { z } from 'zod'
import { CLOUD_FORMAT, cloudKind, SHARED_SETTINGS, type CloudItem, type CloudItemMeta, type CloudKey, type CloudPc, type CloudSkipped, type SharedSetting } from '@shared/cloud'
import { LANG_SETTINGS, tr } from '@shared/i18n'
import { bundledPlugin } from '@shared/inventorySets'
import { type Settings, TARGET_APP_NAMES } from '@shared/types'
import { isDir, normalize, readText, sha256, stableStringify } from '../core/fsutil'
import type { IgnoredStatus } from '../core/ignored'
import { DEFAULT_SETTINGS } from '../core/settings'
import type { ResolvedPaths } from '../paths/resolver'
import { RULES_FILE } from '../rules/rules'
import { parseCodexToml, parseFrontmatter } from '../scanner/parsers'
import { claudeMarkets, codexMarkets, PLUGIN_ID } from '../scanner/pluginParts'
import { claudeFiles } from '../sync/claudeSettings'
import { INSTR_TARGETS, MCP_TARGETS, SKILL_TARGETS } from '../sync/context'
import { literalSecrets, mcpFile, normalizeDef, readDef, readJsonPath, type McpDef } from '../sync/mcp'
import { isReference } from '../sync/mirror'
import { installedPluginsFile, pluginInstalls } from '../sync/plugins'
import { loadManifest, MANIFEST_FILE, type Manifest } from '../sync/store'
import { CloudError } from './git'
import { blobSha, checkPaths } from './gitStore'
import { assignIds, ignoredParts, locate, type RepoRef, scopeKey, scopeParts, validRepoId } from './identity'
import { scanSecrets, secretText } from './secrets'

/**
 * Lo stato di questo PC come elementi portabili, e la loro forma su GitHub. Solo letture.
 * Regola che vale ovunque: ciò che non si legge, non si manda o non si capisce si dichiara (skipped, skips), non
 * sparisce dall'elenco, perché un elemento che manca vale come eliminato.
 */

type Json = Record<string, unknown>
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const errText = (e: unknown) => (e as Error).message

export const CLOUD_FILE = 'polycontext.json'
const FILE_MAX = 25 * 1024 * 1024
const SKILL_MAX = 50 * 1024 * 1024
/** Rigenerati dagli strumenti: non fanno parte della skill. */
const NOT_CONTENT = new Set(['node_modules', '.git', '__pycache__', '.DS_Store'])

// ---------------- Un elemento ----------------

/** Metadati uguali producono lo stesso testo: destinazioni in ordine, valori predefiniti assenti. */
function canonicalMeta(m: CloudItemMeta): CloudItemMeta {
  return {
    ...(m.targets ? { targets: [...new Set(m.targets)].sort() } : {}),
    ...(m.default === 'off' ? { default: 'off' as const } : {}),
    ...(m.sharedCodex ? { sharedCodex: true } : {}),
    ...(m.value !== undefined ? { value: m.value } : {})
  }
}

/** La versione di un elemento. Il permesso di esecuzione non conta: su Windows non esiste. */
export const itemHash = (i: Pick<CloudItem, 'meta' | 'files'>): string =>
  sha256(stableStringify({ meta: canonicalMeta(i.meta), files: i.files.map((f) => [f.path, f.sha]).sort(([a], [b]) => (a < b ? -1 : 1)) }))

export function makeItem(key: CloudKey, meta: CloudItemMeta, files: CloudItem['files'] = []): CloudItem {
  const item = { key, meta: canonicalMeta(meta), files: [...files].sort((a, b) => (a.path < b.path ? -1 : 1)) }
  return { ...item, hash: itemHash(item) }
}

const nameOf = (key: CloudKey) => key.slice(key.indexOf(':') + 1)

const settingNames = (): Record<SharedSetting, string> => ({
  native: tr('Elementi nativi', 'Native items'),
  keep: tr('Elementi protetti', 'Protected items'),
  excludeDirs: tr('Cartelle escluse dalla scansione', 'Folders excluded from the scan'),
  language: tr('Lingua', 'Language'),
  mascot: tr('Mascotte', 'Mascot'),
  maxDepth: tr('Profondità della scansione', 'Scan depth'),
  scanIntervalMin: tr('Intervallo delle scansioni', 'Scan interval')
})

/** Un progetto in breve: acme/sito-c, ~/prove. */
const repoTitle = (id: string) => (id === '~' ? '~' : id.startsWith('local:') ? id.slice(6) : id.slice(id.indexOf('/') + 1).replace('#', '/'))

export function titleOf(key: CloudKey): string {
  const name = nameOf(key)
  switch (cloudKind(key)) {
    case 'rules':
      return tr('Regole dei suggerimenti', 'Suggestion rules')
    case 'instructions':
      return name === 'global' ? tr('AGENTS.md globale', 'Global AGENTS.md') : name
    case 'setting':
      return settingNames()[name as SharedSetting] ?? name
    case 'scope': {
      const p = scopeParts(key)
      return p ? `${nameOf(p.item)} · ${repoTitle(p.id)}` : name
    }
    case 'ignored': {
      const p = ignoredParts(name)
      const item = (p?.rest ?? name).split('|')[1] ?? ''
      const what = /^(skill|mcp|plugin|instructions):/.test(item) ? nameOf(item) : item
      return p?.repo !== undefined ? `${what} · ${repoTitle(p.repo)}` : what || name
    }
    default:
      return name
  }
}

// ---------------- Impostazioni condivise ----------------

/** Una riga di excludeDirs, native o keep che vale solo su questo PC. */
const ownPath = (rule: string) => /^!?\s*([A-Za-z]:[\\/]|[\\/])/.test(rule)
const LISTS = ['native', 'keep', 'excludeDirs'] as const satisfies readonly SharedSetting[]
const isList = (n: SharedSetting): n is (typeof LISTS)[number] => (LISTS as readonly string[]).includes(n)

/** Il valore da confrontare e mandare: senza percorsi del PC, e in ordine dove l'ordine non conta. */
export function portableSetting(name: SharedSetting, value: unknown): unknown {
  if (!isList(name)) return value
  const list = ((value ?? DEFAULT_SETTINGS[name] ?? []) as string[]).filter((x) => !ownPath(x))
  return name === 'excludeDirs' ? [...new Set(list)].sort() : list
}

/** Il valore da salvare qui quando arriva quello di GitHub: le righe con i percorsi di questo PC restano, per ultime. */
export function mergeSetting(name: SharedSetting, incoming: unknown, settings: Settings): unknown {
  return isList(name) ? [...(incoming as string[]), ...(settings[name] ?? []).filter(ownPath)] : incoming
}

/** Un'impostazione al suo default: senza una versione concordata conta come mai scelta (compare). */
export function isDefaultSetting(item: CloudItem): boolean {
  const name = nameOf(item.key) as SharedSetting
  return cloudKind(item.key) === 'setting' && item.hash === makeItem(item.key, { value: portableSetting(name, DEFAULT_SETTINGS[name]) }).hash
}

// ---------------- Plugin ----------------

export interface PluginApp {
  enabled: boolean
  /** La sorgente del marketplace, solo se vale su ogni PC. */
  source?: string
  ref?: string
}
/** Il valore di un elemento plugin:<id>. */
export type PluginValue = Partial<Record<'claude' | 'codex', PluginApp>>

/** owner/nome, https o git@, mai con credenziali o un percorso locale. È la forma da usare nei comandi. */
export function portableSource(source: string): string | undefined {
  const gh = /^(?:https:\/\/(?:www\.)?github\.com\/)?([A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*?)(?:\.git)?\/?$/i.exec(source)
  if (gh) return gh[1]
  if (/^git@[A-Za-z0-9][\w.-]*:[\w~][\w./~-]*$/.test(source) && !source.includes('..')) return source
  // L'utente incolla questo indirizzo in un terminale: solo caratteri che nessuna shell interpreta.
  if (!/^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/[\w./~-]+$/.test(source) || source.includes('..')) return undefined
  try {
    const u = new URL(source)
    return u.protocol === 'https:' && !u.username && !u.password && !u.search && !u.hash && !/^(localhost|127\.|\[)/.test(u.hostname) ? source : undefined
  } catch {
    return undefined
  }
}
const goodRef = (ref: string) => /^[A-Za-z0-9][\w./-]*$/.test(ref) && !ref.includes('..')

/** I plugin installati per l'utente. undefined: un file non si legge, quindi non si sa quali ci siano. 'none': nessun agente ne ha mai installati. */
async function readPlugins(paths: ResolvedPaths): Promise<Map<string, PluginValue> | 'none' | undefined> {
  const toml = path.join(paths.codex.home, 'config.toml')
  // Chi legge questi file altrove tratta un errore come «niente plugin»: qui varrebbe come una disinstallazione.
  let found = false
  for (const f of [installedPluginsFile(paths), path.join(paths.claude.home, 'settings.json'), path.join(paths.claude.home, 'plugins', 'known_marketplaces.json'), toml]) {
    const text = await fs.readFile(f, 'utf8').catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? undefined : null))
    if (text === null) return undefined
    if (text === undefined) continue
    try {
      if (f === toml) parseToml(text)
      else JSON.parse(text.replace(/^\uFEFF/, ''))
    } catch {
      return undefined
    }
    if (f === toml || f === installedPluginsFile(paths)) found = true
  }
  if (!found) return 'none'
  const markets = { claude: await claudeMarkets(paths.claude.home), codex: await codexMarkets(paths.codex.home, parseCodexToml((await readText(toml)) ?? '')) }
  const out = new Map<string, PluginValue>()
  for (const [id, apps] of await pluginInstalls(paths)) {
    if (!PLUGIN_ID.test(id) || bundledPlugin(id) || id.endsWith('@synced')) continue
    const value: PluginValue = {}
    for (const app of ['claude', 'codex'] as const) {
      const here = apps[app]
      if (!here) continue
      const add = markets[app].get(id.split('@')[1])?.add
      const source = add && portableSource(add.source)
      value[app] = { enabled: here.enabled, ...(source ? { source, ...(add.ref ? { ref: add.ref } : {}) } : {}) }
    }
    if (value.claude || value.codex) out.set(id, value)
  }
  return out
}

// ---------------- Skill e server MCP ----------------

export interface CloudContent {
  path: string
  content: Buffer
  exec?: boolean
}

/** Un elemento che si ferma, con il motivo. */
class Stop extends Error {
  constructor(
    readonly reason: CloudSkipped['reason'],
    readonly details: string[]
  ) {
    super(details[0])
  }
}

/** Percorsi che esistono su ogni sistema. checkPaths controlla il resto: nomi riservati, maiuscole, cartelle .git. */
function portablePaths(paths: string[]): void {
  const bad = paths.find((p) => /[<>"|?*]/.test(p))
  if (bad) throw new Error(tr(`«${bad}» ha un nome che Windows non accetta`, `“${bad}” has a name Windows does not accept`))
  checkPaths(paths)
}

const mb = (n: number) => `${n / 1024 / 1024} MB`

/** I file di una skill, senza seguire collegamenti. */
async function skillFiles(dir: string): Promise<CloudContent[]> {
  const found: { rel: string; full: string; exec?: boolean }[] = []
  const links: string[] = []
  let total = 0
  const visit = async (at: string, rel: string): Promise<void> => {
    for (const name of (await fs.readdir(at)).sort()) {
      if (NOT_CONTENT.has(name)) continue
      const full = path.join(at, name)
      const p = rel + name
      const st = await fs.lstat(full)
      if (st.isSymbolicLink()) links.push(p)
      else if (st.isDirectory()) await visit(full, `${p}/`)
      else if (!st.isFile()) throw new Stop('unreadable', [tr(`${p} non è un file normale`, `${p} is not a regular file`)])
      else {
        total += st.size
        if (st.size > FILE_MAX) throw new Stop('size', [tr(`${p} supera ${mb(FILE_MAX)}`, `${p} exceeds ${mb(FILE_MAX)}`)])
        if (total > SKILL_MAX) throw new Stop('size', [tr(`La skill supera ${mb(SKILL_MAX)}`, `The skill exceeds ${mb(SKILL_MAX)}`)])
        found.push({ rel: p, full, ...(process.platform === 'win32' ? {} : { exec: (st.mode & 0o111) !== 0 }) })
      }
    }
  }
  if ((await fs.lstat(dir)).isSymbolicLink()) throw new Stop('links', [tr('La cartella della skill è un collegamento', 'The skill folder is a link')])
  await visit(dir, '')
  if (links.length) throw new Stop('links', links.slice(0, 20))
  if (!found.some((f) => f.rel === 'SKILL.md')) throw new Stop('unreadable', [tr('Manca SKILL.md', 'SKILL.md is missing')])
  portablePaths(found.map((f) => f.rel))
  const out: CloudContent[] = []
  for (const f of found) out.push({ path: f.rel, content: await fs.readFile(f.full), ...(f.exec === undefined ? {} : { exec: f.exec }) })
  return out
}

/** Un percorso assoluto all'inizio di un valore o dopo un separatore (--dir=C:\…, PATH=/a:/b). `~/` e ${VAR} valgono ovunque. */
const ABSOLUTE = /(?:^|[\s"'=,;:([/])(?:[A-Za-z]:[\\/](?!\/)|\\\\[^\\])|(?:^|[\s"'=,;:([]|file:\/\/)\/(?:Users|home|root|opt|usr|var|tmp|private|mnt|media|Volumes|Applications|srv|Library|etc|nix)\//

/** I campi di un server MCP con un percorso di questo PC. */
function pathFields(d: McpDef): string[] {
  const out: string[] = []
  const walk = (v: unknown, where: string): void => {
    if (typeof v === 'string') {
      if (ABSOLUTE.test(v) || (/^(command|cwd)$/.test(where) && /^\/[^/]/.test(v))) out.push(where)
    } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${where}[${i + 1}]`))
    else if (isObj(v)) for (const [k, x] of Object.entries(v)) walk(x, `${where}.${k}`)
  }
  const { transport: _, url: _url, envVars: _vars, ...rest } = d
  for (const [k, v] of Object.entries(rest)) walk(v, k)
  return out
}

/** Il testo del server uguale su ogni PC: senza i commenti di PolyContext, che dipendono dalla lingua, e con le chiavi in ordine. */
const mcpText = (d: McpDef) => `# PolyContext MCP server\n${YAML.stringify(normalizeDef(d), { sortMapEntries: true, lineWidth: 0 })}`

// ---------------- Stato di questo PC ----------------

export interface LocalSnapshot {
  items: Map<CloudKey, CloudItem>
  /** Il contenuto di un elemento, lo stesso che è stato controllato: se intanto è cambiato è un errore 'busy'. */
  read(key: CloudKey): Promise<CloudContent[]>
  skipped: CloudSkipped[]
  /** I progetti di questo PC con il loro id: `known` di resolveKeys e `previous` del prossimo localSnapshot. */
  repos: RepoRef[]
  /** Chiavi che qui non si possono confrontare: fermate, escluse, o di cui non si conosce lo stato. agreed: c'è una versione concordata. */
  skips(key: CloudKey, agreed?: boolean): boolean
  /** Qui non è mai stato installato un plugin: un PC nuovo. */
  noPlugins: boolean
}

export interface SnapshotOptions {
  /** La cartella dell'archivio. */
  root: string
  home: string
  settings: Settings
  /** IgnoredStore.raw() */
  ignored: unknown[]
  /** I progetti dell'ultima scansione. */
  projects: string[]
  repoMap: Record<string, string>
  /** `repos` dell'ultima volta: una cartella che ora manca tiene il suo id. */
  previous?: RepoRef[]
  /** Per i plugin. Senza, non si leggono e nessuna chiave plugin: si confronta. */
  paths?: ResolvedPaths
}

/** Il manifest, oppure un errore: un archivio mancante o a metà non deve valere come «elimina tutto da GitHub». */
async function readManifest(root: string): Promise<Manifest> {
  const m = await loadManifest(root)
  if (!m) throw new Error(tr(`L'archivio non c'è: manca ${path.join(root, MANIFEST_FILE)}`, `The library is missing: ${path.join(root, MANIFEST_FILE)} not found`))
  // loadManifest legge come vuota una sezione che manca: in un file troncato varrebbe come un'eliminazione. saveManifest le scrive tutte.
  const raw: unknown = YAML.parse((await readText(path.join(root, MANIFEST_FILE))) ?? '')
  if (!isObj(raw) || raw.version !== 1 || ![raw.skills, raw.mcp, raw.instructions, raw.repos].every(isObj)) throw new Error(tr(`${MANIFEST_FILE} è incompleto`, `${MANIFEST_FILE} is incomplete`))
  return m
}

export async function localSnapshot(o: SnapshotOptions): Promise<LocalSnapshot> {
  const m = await readManifest(o.root)
  const { excluded, allowed } = o.settings.cloud
  const items = new Map<CloudKey, CloudItem>()
  const contents = new Map<CloudKey, () => Promise<CloudContent[]>>()
  const skipped = new Map<CloudKey, CloudSkipped>()
  // Chiavi senza uno stato certo, che non vale la pena di mostrare.
  const quiet = new Set<CloudKey>()

  const stop = (key: CloudKey, reason: CloudSkipped['reason'], details: string[] = [], allow?: string): undefined => {
    skipped.set(key, { key, title: titleOf(key), reason, details: details.slice(0, 20), ...(allow ? { allow } : {}) })
  }

  /** Aggiunge un elemento, se l'utente non lo tiene qui. */
  const add = async (key: CloudKey, build: () => Promise<{ meta: CloudItemMeta; files?: CloudContent[]; read?: () => Promise<CloudContent[]>; print?: string } | undefined>): Promise<void> => {
    if (excluded.includes(key)) return stop(key, 'excluded')
    try {
      const b = await build()
      if (!b) return
      const files = b.files ?? []
      const secrets = scanSecrets(files.length ? files : [{ path: CLOUD_FILE, content: Buffer.from(JSON.stringify(b.meta.value ?? '')) }])
      // Un server MCP ha già la sua impronta, del testo intero.
      const print = b.print ?? secrets.print
      if (secrets.hits.length && allowed[key] !== print) return stop(key, 'secret', secrets.hits.map(secretText), print)
      const entries = files.map((f) => ({ path: f.path, sha: blobSha(f.content), size: f.content.length, ...(f.exec === undefined ? {} : { exec: f.exec }) }))
      // Gli stessi controlli di chi leggerà: un elemento che gli altri PC rifiutano li fermerebbe tutti.
      items.set(key, makeItem(key, checkMeta(key, b.meta), entries))
      if (files.length) contents.set(key, b.read ?? (async () => files))
    } catch (e) {
      if (e instanceof Stop) stop(key, e.reason, e.details)
      else stop(key, 'unreadable', [errText(e)])
    }
  }

  const names = new Map<string, string>()
  /** Il nome diventa quello di un file: deve valere ovunque e non confondersi con un altro. */
  const checkName = (folder: string, name: string) => {
    if (name.includes('/')) throw new Error(tr(`«${name}» non è un nome valido`, `“${name}” is not a valid name`))
    portablePaths([name])
    const k = `${folder}/${name.normalize('NFC').toLowerCase()}`
    if (names.has(k)) throw new Error(tr(`Si confonde con «${names.get(k)}» su Windows e macOS`, `It clashes with “${names.get(k)}” on Windows and macOS`))
    names.set(k, name)
  }

  for (const name of Object.keys(m.skills).sort()) {
    const s = m.skills[name]
    const dir = path.join(o.root, 'skills', name)
    await add(`skill:${name}`, async () => {
      checkName('skills', name)
      if (s.mirror || isReference(await readText(path.join(dir, 'SKILL.md'))))
        throw new Stop('mirror', [s.mirror ? tr(`La distribuisce ${TARGET_APP_NAMES[s.mirror.from]}: qui c'è solo un riferimento`, `${TARGET_APP_NAMES[s.mirror.from]} distributes it: here is only a reference`) : tr("Qui c'è solo un riferimento", 'Here is only a reference')])
      if (!(await isDir(dir))) throw new Error(tr('La cartella della skill non c’è', 'The skill folder is missing'))
      return { meta: { targets: s.targets ?? [], default: s.default, sharedCodex: s.sharedCodex }, files: await skillFiles(dir), read: () => skillFiles(dir) }
    })
  }

  for (const name of Object.keys(m.mcp).sort()) {
    const key = `mcp:${name}`
    await add(key, async () => {
      checkName('mcp', name)
      const def = await readDef(mcpFile(o.root, name))
      if (!def) throw new Error(tr('Il file del server non c’è', 'The server file is missing'))
      const text = mcpText(def)
      const content = Buffer.from(text)
      const print = sha256(text)
      if (allowed[key] !== print) {
        const secrets = [...literalSecrets(def), ...scanSecrets([{ path: `${name}.yaml`, content }]).hits.map(secretText)]
        const paths = pathFields(def).map((f) => tr(`percorso di questo PC in ${f}`, `path of this PC in ${f}`))
        if (secrets.length || paths.length) return stop(key, secrets.length ? 'secret' : 'paths', [...secrets, ...paths], print)
      }
      return { meta: { targets: m.mcp[name].targets ?? [], default: m.mcp[name].default }, files: [{ path: `${name}.yaml`, content }], print }
    })
  }

  for (const name of Object.keys(m.instructions).sort())
    await add(`instructions:${name}`, async () => {
      checkName('instructions', name)
      const file = path.resolve(o.root, m.instructions[name].file)
      const rel = path.relative(o.root, file)
      if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(tr("Il file è fuori dall'archivio", 'The file is outside the library'))
      return { meta: { targets: m.instructions[name].targets ?? [] }, files: [{ path: `${name}.md`, content: await plainFile(file) }] }
    })

  await add('rules', async () => {
    const file = path.join(o.root, RULES_FILE)
    try {
      return { meta: {}, files: [{ path: RULES_FILE, content: await plainFile(file) }] }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw e
    }
  })

  for (const name of SHARED_SETTINGS) await add(`setting:${name}`, async () => ({ meta: { value: portableSetting(name, o.settings[name]) } }))

  const installed = o.paths && (await readPlugins(o.paths).catch(() => undefined))
  // Senza i file dei plugin non si conclude che siano stati disinstallati, ma su un PC nuovo si sa che mancano.
  const plugins = installed === 'none' ? undefined : installed
  for (const [id, value] of plugins ?? []) await add(`plugin:${id}`, async () => ({ meta: { value } }))

  // ---- Progetti: eccezioni dell'archivio, interruttori personali dei plugin, esclusioni ----

  const ruled = Object.keys(m.repos).sort()
  const ignored = o.ignored.flatMap((v) => {
    const id = typeof v === 'string' ? v : isObj(v) && typeof v.id === 'string' ? v.id : undefined
    const p = id === undefined ? undefined : ignoredParts(id)
    return id !== undefined && p ? [{ id, v, ...p }] : []
  })
  const ignoredRepos = ignored.flatMap((x) => (x.repo !== undefined && path.isAbsolute(x.repo) ? [x.repo] : []))
  const toggles = new Map<string, Record<string, boolean>>()
  /** Le cartelle di cui si conoscono gli interruttori dei plugin. */
  const readable: string[] = []
  const mains = new Map<string, string>()
  for (const dir of [...ruled, ...o.projects, ...Object.values(o.repoMap)]) {
    const l = await locate(dir, o.home)
    // Nella home i file «del progetto» sono quelli dell'utente: non sono interruttori di un progetto.
    if (l.exists && l.id !== '~' && (await isDir(l.main))) mains.set(normalize(l.main), l.main)
  }
  for (const dir of mains.values()) {
    try {
      const v = await readJsonPath(claudeFiles(dir).local, ['enabledPlugins'])
      const on = Object.entries(isObj(v) ? v : {}).filter((e): e is [string, boolean] => PLUGIN_ID.test(e[0]) && typeof e[1] === 'boolean')
      if (on.length) toggles.set(dir, Object.fromEntries(on))
      readable.push(dir)
    } catch {
      // Impostazioni illeggibili: le chiavi di questo progetto restano fuori dal confronto.
    }
  }
  const ids = await assignIds({ claims: [...ruled, ...toggles.keys(), ...ignoredRepos], others: [...o.projects, ...readable], home: o.home, map: o.repoMap, previous: o.previous ?? [] })
  const knownToggles = new Set(readable.map((d) => ids.idOf(d)))

  // Eccezioni di una cartella che manca e di cui non si conosce l'id: non si sa di quale progetto parlano.
  const lost = new Set<string>()
  const lostIgnored = new Set<string>()
  const scope = async (dir: string, item: string, value: 'on' | 'off') => {
    const id = ids.idOf(dir)
    if (id === undefined) return void lost.add(item)
    const key = scopeKey(id, item)
    const own = item.startsWith('plugin:') ? !excluded.includes(item) : items.has(item)
    if (!own) return void quiet.add(key)
    if (!items.has(key)) await add(key, async () => ({ meta: { value } }))
  }
  for (const dir of ruled) {
    const r = m.repos[dir]
    for (const value of ['on', 'off'] as const) for (const item of Array.isArray(r?.[value]) ? r[value] : []) if (/^(skill|mcp):/.test(item)) await scope(dir, item, value)
  }
  for (const [dir, t] of toggles) for (const [id, on] of Object.entries(t)) await scope(dir, `plugin:${id}`, on ? 'on' : 'off')

  for (const x of ignored) {
    let id = x.id
    if (x.repo !== undefined) {
      const repo = ids.idOf(x.repo)
      // Una cartella che non c'è più o un'altra copia dello stesso repo: la voce resta qui, e non conta come tolta.
      if (repo === undefined) {
        lostIgnored.add(x.rest)
        continue
      }
      id = repo + x.rest
    } else if (/[\\/]/.test(id) && ownIgnored(id)) continue
    const key = `ignored:${id}`
    if (typeof x.v === 'string') await add(key, async () => ({ meta: { value: true } }))
    else {
      const { reason, at, hashes } = x.v as unknown as IgnoredStatus
      // Scritta prima degli hash: altrove non varrebbe. Li riceve alla prossima scansione (fillHashes).
      if (typeof reason !== 'string' || typeof at !== 'string' || !Array.isArray(hashes)) quiet.add(key)
      else await add(key, async () => ({ meta: { value: { reason, at, hashes: [...hashes].sort() } } }))
    }
  }

  const held = (key: CloudKey) => skipped.has(key) || quiet.has(key) || excluded.includes(key)
  return {
    items,
    noPlugins: installed === 'none',
    skipped: [...skipped.values()].sort((a, b) => (a.key < b.key ? -1 : 1)),
    repos: ids.repos,
    read: async (key) => {
      const item = items.get(key)
      if (!item) throw new Error(tr(`${titleOf(key)} non si può leggere`, `${titleOf(key)} can't be read`))
      if (!item.files.length) return []
      const files = await contents.get(key)!().catch(() => [])
      if (itemHash({ meta: item.meta, files: files.map((f) => ({ path: f.path, sha: blobSha(f.content), size: f.content.length })) }) !== item.hash)
        throw new CloudError('busy', tr(`«${titleOf(key)}» è cambiato durante la lettura: riprova fra poco.`, `“${titleOf(key)}” changed while it was being read: try again shortly.`))
      return files
    },
    skips: (key, agreed) => {
      if (held(key)) return true
      if (key.startsWith('plugin:')) return !plugins
      if (key.startsWith('ignored:')) {
        const i = ignoredParts(key.slice(8))
        // Una voce mai vista qui può comunque arrivare.
        return !!agreed && i?.repo !== undefined && !items.has(key) && lostIgnored.has(i.rest)
      }
      const p = scopeParts(key)
      return !!p && (held(p.item) || (!items.has(key) && (lost.has(p.item) || (p.item.startsWith('plugin:') && !knownToggles.has(p.id)))))
    }
  }
}

/** Le istruzioni di un progetto hanno il percorso nella chiave: fuori da questo PC non dicono nulla. */
const ownIgnored = (id: string) => path.isAbsolute(id.slice(id.indexOf(':') + 1))

async function plainFile(file: string): Promise<Buffer> {
  const st = await fs.lstat(file)
  if (st.isSymbolicLink()) throw new Stop('links', [tr(`${path.basename(file)} è un collegamento`, `${path.basename(file)} is a link`)])
  if (st.size > FILE_MAX) throw new Stop('size', [tr(`${path.basename(file)} supera ${mb(FILE_MAX)}`, `${path.basename(file)} exceeds ${mb(FILE_MAX)}`)])
  return fs.readFile(file)
}

// ---------------- Forma su GitHub ----------------

/** La cartella degli elementi con file, e il percorso di uno di loro. */
const FOLDERS = { skill: 'skills/', mcp: 'mcp/', instructions: 'instructions/' } as const
const withFiles = (key: CloudKey): boolean => key === 'rules' || Object.hasOwn(FOLDERS, cloudKind(key))
function filePath(key: CloudKey, file: string): string {
  const kind = cloudKind(key)
  return kind === 'skill' ? `skills/${nameOf(key)}/${file}` : kind === 'rules' ? file : `${FOLDERS[kind as 'mcp' | 'instructions']}${file}`
}

/** L'elemento e il file relativo di un percorso su GitHub; undefined per un file che non è di un elemento. */
function ownerOf(p: string): { key: CloudKey; file: string } | undefined {
  if (p === RULES_FILE) return { key: 'rules', file: p }
  const [top, ...rest] = p.split('/')
  if (top === 'skills' && rest.length > 1) return { key: `skill:${rest[0]}`, file: rest.slice(1).join('/') }
  if (top === 'mcp' && rest.length === 1 && /.\.yaml$/.test(rest[0])) return { key: `mcp:${rest[0].slice(0, -5)}`, file: rest[0] }
  if (top === 'instructions' && rest.length === 1 && /.\.md$/.test(rest[0])) return { key: `instructions:${rest[0].slice(0, -3)}`, file: rest[0] }
  return undefined
}

/** Testo di terzi per il README: niente HTML, link, menzioni o riferimenti che GitHub trasformerebbe. */
function plain(s: string): string {
  const t = s
    .replace(/[a-z][a-z0-9+.-]{1,20}:\/\/\S+/gi, '…')
    .replace(/\bwww\.\S+/gi, '…')
    .replace(/@/g, '(at)')
    .replace(/&/g, '+')
    .replace(/[<>[\]`*~#|\\!]/g, '')
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ')
    .trim()
  const chars = [...t]
  return chars.length > 200 ? `${chars.slice(0, 199).join('').trimEnd()}…` : t
}

/** I blob di cui encode vuole il testo per l'indice: vanno passati tutti, altrimenti ogni PC scriverebbe un README diverso. */
export const readmeShas = (items: Iterable<CloudItem>): string[] => [...items].flatMap((i) => (cloudKind(i.key) === 'skill' ? i.files.filter((f) => f.path === 'SKILL.md').map((f) => f.sha) : []))

/** Senza date: un README diverso a ogni giro farebbe un commit a ogni giro. */
function readmeText(items: CloudItem[], text: (sha: string) => string | undefined): string {
  const skills = items.filter((i) => cloudKind(i.key) === 'skill').map((i) => {
    const sha = i.files.find((f) => f.path === 'SKILL.md')?.sha
    const description = plain(parseFrontmatter((sha && text(sha)) ?? '').description ?? '')
    return `- **${plain(nameOf(i.key))}**${description ? `: ${description}` : ''}`
  })
  return [
    '# PolyContext library',
    '',
    `PolyContext manages this repository: it keeps your skills, MCP servers and settings aligned across your computers. Please don't edit \`${CLOUD_FILE}\` by hand. Files that PolyContext doesn't know are removed at the next upload.`,
    '',
    `Questo repository lo gestisce PolyContext: tiene allineati skill, server MCP e impostazioni fra i tuoi PC. Meglio non modificare \`${CLOUD_FILE}\` a mano. I file che PolyContext non conosce si tolgono al prossimo invio.`,
    '',
    `## Skills (${skills.length})`,
    '',
    ...(skills.length ? skills : ['-']),
    ''
  ].join('\n')
}

export type CloudPcs = Record<string, Omit<CloudPc, 'id' | 'current'>>

const byKey = (a: [string, unknown], b: [string, unknown]) => (a[0] < b[0] ? -1 : 1)

/** L'albero completo. text: il contenuto dei blob di readmeShas. */
export function encode(items: Iterable<CloudItem>, pcs: CloudPcs, text: (sha: string) => string | undefined): { files: Map<string, { sha: string; exec?: boolean } | { content: Buffer }> } {
  const list = [...items].sort((a, b) => (a.key < b.key ? -1 : 1))
  const files = new Map<string, { sha: string; exec?: boolean } | { content: Buffer }>()
  const json = {
    format: CLOUD_FORMAT,
    items: Object.fromEntries(list.map((i) => [i.key, canonicalMeta(i.meta)])),
    pcs: Object.fromEntries(Object.entries(pcs).sort(byKey).map(([id, p]) => [id, { name: p.name, platform: p.platform, lastPushAt: p.lastPushAt }]))
  }
  files.set(CLOUD_FILE, { content: Buffer.from(`${JSON.stringify(json, null, 1)}\n`) })
  files.set('README.md', { content: Buffer.from(readmeText(list, text)) })
  for (const i of list) for (const f of i.files) files.set(filePath(i.key, f.path), { sha: f.sha, ...(f.exec ? { exec: true } : {}) })
  return { files }
}

const Meta = z.strictObject({
  targets: z.array(z.string().max(40)).max(20).optional(),
  default: z.enum(['on', 'off']).optional(),
  sharedCodex: z.boolean().optional(),
  value: z.unknown().optional()
})
const KEY_MAX = 1200
const Doc = z.strictObject({
  format: z.literal(CLOUD_FORMAT),
  items: z.record(z.string().max(KEY_MAX), Meta),
  pcs: z.record(z.string().regex(/^[\w-]{1,64}$/), z.strictObject({ name: z.string().max(100), platform: z.string().max(40), lastPushAt: z.string().max(40) }))
})

const Rows = z.array(z.string().min(1).max(500)).max(2000)
const SETTINGS: Record<SharedSetting, z.ZodType> = {
  native: Rows, keep: Rows, excludeDirs: Rows, language: z.enum(LANG_SETTINGS), mascot: z.boolean(), maxDepth: z.int().min(1).max(12), scanIntervalMin: z.int().min(5).max(1440)
}
const App = z.strictObject({ enabled: z.boolean(), source: z.string().max(500).refine((s) => portableSource(s) === s).optional(), ref: z.string().max(200).refine(goodRef).optional() }).refine((a) => a.source !== undefined || a.ref === undefined)
const PluginSchema = z.strictObject({ claude: App.optional(), codex: App.optional() }).refine((v) => v.claude || v.codex)
const StatusSchema = z.strictObject({ reason: z.string().min(1).max(300), at: z.string().max(40), hashes: z.array(z.string().regex(/^[0-9a-f]{16,128}$/)).min(1).max(1000) })

const invalid = (why: string) => new CloudError('invalid', tr(`Il contenuto del repository non è valido: ${why}`, `The repository content is not valid: ${why}`))
/** Qualcosa che questa versione non conosce: scrivendoci sopra si perderebbe. */
const newer = () => new CloudError('format', tr('Il repository è stato scritto da una versione più recente: aggiorna PolyContext su questo PC.', 'The repository was written by a newer version: update PolyContext on this PC.'))
// eslint-disable-next-line no-control-regex
const show = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f]/g, '?').slice(0, 120)

const TARGETS: Partial<Record<string, readonly string[]>> = { skill: SKILL_TARGETS, mcp: MCP_TARGETS, instructions: INSTR_TARGETS }

/** Controlla chiave e metadati di un elemento e li riporta alla forma canonica. */
function checkMeta(key: CloudKey, meta: CloudItemMeta): CloudItemMeta {
  const kind = cloudKind(key)
  const name = nameOf(key)
  const bad = () => invalid(show(key))
  if (key.length > KEY_MAX) throw bad()
  if (withFiles(key)) {
    if (meta.value !== undefined || (kind !== 'skill' && meta.sharedCodex !== undefined) || (kind !== 'skill' && kind !== 'mcp' && meta.default !== undefined)) throw bad()
    if (kind === 'rules') {
      if (meta.targets) throw bad()
      return {}
    }
    if (!name || name.includes('/')) throw bad()
    if (meta.targets?.some((t) => !TARGETS[kind]!.includes(t))) throw newer()
    return { ...meta, targets: meta.targets ?? [] }
  }
  if (meta.targets || meta.default || meta.sharedCodex !== undefined) throw bad()
  const value = (schema: z.ZodType): CloudItemMeta => {
    const r = schema.safeParse(meta.value)
    if (!r.success) throw bad()
    return { value: r.data }
  }
  switch (kind) {
    case 'scope': {
      const p = scopeParts(key)
      const item = p && /^(skill|mcp|plugin):([^\\/|]+)$/.exec(p.item)
      if (!p || !validRepoId(p.id) || !item || (item[1] === 'plugin' && !PLUGIN_ID.test(item[2]))) throw bad()
      return value(z.enum(['on', 'off']))
    }
    case 'ignored': {
      const p = ignoredParts(name)
      if (!p || (p.repo !== undefined && !validRepoId(p.repo)) || show(name.slice(0, 120)) !== name.slice(0, 120)) throw bad()
      return value(name.startsWith('status|') ? StatusSchema : z.literal(true))
    }
    case 'setting':
      if (!Object.hasOwn(SETTINGS, name)) throw newer()
      return { value: portableSetting(name as SharedSetting, value(SETTINGS[name as SharedSetting]).value) }
    case 'plugin':
      if (!PLUGIN_ID.test(name)) throw bad()
      return value(PluginSchema)
    default:
      throw newer()
  }
}

/** empty: il repo non ha ancora un archivio, al più i file che GitHub crea con il repo. */
export async function decode(
  tree: Map<string, { sha: string; exec: boolean; size: number }>,
  read: (shas: string[]) => Promise<Map<string, Buffer>>
): Promise<{ items: Map<CloudKey, CloudItem>; pcs: CloudPcs; empty: boolean }> {
  const items = new Map<CloudKey, CloudItem>()
  const main = tree.get(CLOUD_FILE)
  if (!main) {
    // Mandare un archivio sostituisce tutto l'albero: un repo con altro dentro non si tocca.
    const other = [...tree.keys()].find((p) => !/^(readme|license|licence)(\.\w+)?$|^\.git(ignore|attributes)$/i.test(p))
    if (other) throw invalid(tr(`manca ${CLOUD_FILE} e ci sono altri file (${show(other)})`, `${CLOUD_FILE} is missing and there are other files (${show(other)})`))
    return { items, pcs: {}, empty: true }
  }
  try {
    portablePaths([...tree.keys()])
  } catch (e) {
    throw e instanceof CloudError ? e : invalid(errText(e))
  }
  if (main.size > FILE_MAX) throw invalid(CLOUD_FILE)
  let raw: unknown
  try {
    raw = JSON.parse((await read([main.sha])).get(main.sha)?.toString('utf8') ?? '')
  } catch {
    throw invalid(CLOUD_FILE)
  }
  if (isObj(raw) && typeof raw.format === 'number' && raw.format > CLOUD_FORMAT) throw newer()
  const doc = Doc.safeParse(raw)
  if (!doc.success) {
    const issues = doc.error.issues
    throw issues.every((i) => i.code === 'unrecognized_keys') ? newer() : invalid(`${CLOUD_FILE}, ${show(issues[0].path.map(String).join('.'))}`)
  }

  const files = new Map<CloudKey, CloudItem['files']>()
  for (const [p, f] of tree) {
    const own = ownerOf(p)
    if (!own) {
      if (/^(skills|mcp|instructions)\//.test(p)) throw invalid(show(p))
      continue
    }
    // Una cartella aggiunta a mano non ha destinazioni: ignorarla la cancellerebbe al prossimo invio.
    if (own.key !== 'rules' && !Object.hasOwn(doc.data.items, own.key)) throw invalid(tr(`${show(p)} non è elencato in ${CLOUD_FILE}`, `${show(p)} is not listed in ${CLOUD_FILE}`))
    if (f.size > FILE_MAX) throw invalid(show(p))
    if (own.file.split('/').some((s) => NOT_CONTENT.has(s))) continue
    files.set(own.key, [...(files.get(own.key) ?? []), { path: own.file, sha: f.sha, size: f.size, ...(f.exec ? { exec: true } : {}) }])
  }
  for (const [key, meta] of Object.entries(doc.data.items)) {
    const checked = checkMeta(key, meta)
    const own = files.get(key)
    // Cartella cancellata a mano su GitHub: vale come eliminato, che si propone e non si applica da solo.
    if (withFiles(key) && !own) continue
    if (cloudKind(key) === 'skill' && !own!.some((f) => f.path === 'SKILL.md')) throw invalid(show(key))
    items.set(key, makeItem(key, checked, own))
  }
  if (files.has('rules') && !items.has('rules')) items.set('rules', makeItem('rules', {}, files.get('rules')))
  return { items, pcs: doc.data.pcs, empty: false }
}
