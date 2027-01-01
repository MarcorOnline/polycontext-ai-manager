// Piano `cloud`: porta in archivio ciò che arriva da GitHub, già scaricato e letto dal servizio (docs/CLOUD.md), e lo riporta indietro.
// Il contenuto viene da un repo che può essere stato compromesso: qui si controllano nomi, percorsi e formati prima di scrivere.
// Dopo la scrittura il motore riallinea gli stessi elementi con le regole di sempre (cloudRealign).
import { promises as fs } from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'
import { cloudKind, SHARED_SETTINGS, type CloudIncoming, type CloudKey, type CloudKind } from '@shared/cloud'
import { tr } from '@shared/i18n'
import type { ItemDefault, McpTargetId, SkillTargetId, SyncAction, SyncPlan, SyncStatus, SyncTargetId } from '@shared/types'
import { TARGET_APP_NAMES, targetApp } from '@shared/types'
import { unifiedDiff } from '../core/diff'
import { exists, expandHome, isDir, readText } from '../core/fsutil'
import { isTracked } from '../core/gitIndex'
import { maskFound } from '../cloud/secrets'
import { parseRules, RULES_FILE } from '../rules/rules'
import { codexAlternative, ctx, hasTarget, INSTR_FILE, INSTR_TARGETS, MCP_TARGETS, parseKey, scopeCtx, shadowWarning, SKILL_TARGETS, targetPath, tilde, whereList, type Ctx, type SyncEngineOptions } from './context'
import { copyItem, fingerprint, inspect, isHardlinkOf, itemHash, move, pointsTo, samePath } from './fsops'
import { canonical, entryFp, fromTarget, literalSecrets, mcpFile, normalizeDef, readDef, readEntry, sameEntry, unsupported, viewHash, type McpDef } from './mcp'
import { suspendedMirrors, type Mirror } from './mirror'
import { newPlan, push, pushEdit, type Gate, type PlanEnv, type PlanRecord } from './plan'
import { buildRealign } from './planRealign'
import { planRemove } from './planRemove'
import { planScope } from './planScope'
import { gitLayout, setExcluded, type ExcludeRef } from './repo'
import { analyzeRepo, overrideOf, removedWhenOff, repoRulesKey, withDefault, type PlannedEdit, type ScopeCtx } from './scope'
import { MANIFEST_FILE, type BackupSession, type Manifest, type readBackup, type SavedCloud, type StateFile } from './store'

export type CloudEnv = PlanEnv & { mirrors?: Map<string, Mirror>; state?: StateFile }
type Entry = NonNullable<SavedCloud['entry']>
type Files = CloudIncoming['files']

/** Un elemento da portare a una versione: quella di GitHub, o quella di un backup. */
interface Want {
  key: CloudKey
  title: string
  kind: CloudKind
  /** Nome nell'archivio (skill, mcp, instructions). */
  name: string
  /** Contenuto nuovo: i file arrivati, la copia nel backup, oppure quello che c'è già. Nessuno dei tre: il contenuto esce dall'archivio. */
  files?: Files
  from?: string
  keep?: boolean
  /** La voce del manifest; assente: PolyContext smette di gestirlo. */
  entry?: Entry
  /** Ripristino di un elemento eliminato: i progetti con la sua eccezione. */
  on?: string[]
  off?: string[]
  /** Ripristino: CLAUDE.md prima che PolyContext aggiungesse l'import. */
  claudeMd?: string
  scope?: { repo: string; item: string; value?: 'on' | 'off' }
  local?: { v?: unknown }
}

/** Il lavoro di un'operazione, calcolato in anteprima. */
export interface CloudOp extends Want {
  root: string
  /** Lo stato dell'elemento in anteprima: se cambia, l'operazione si salta. */
  fp: string
  ssot?: string
  /** Destinazioni che l'elemento lascia: via ciò che ci ha scritto PolyContext. */
  dropped: SyncTargetId[]
  /** I suoi collegamenti nei progetti da togliere. */
  links: { path: string; exclude?: ExcludeRef }[]
}

/** L'operazione scrive nell'archivio (le esclusioni e le impostazioni stanno fuori). */
export const inLibrary = (op: CloudOp): boolean => !op.local

const own = <T,>(o: Record<string, T> | undefined, k: string): T | undefined => (o && Object.hasOwn(o, k) ? o[k] : undefined)
const tableOf = (m: Manifest, kind: CloudKind): Record<string, Entry> | undefined => (kind === 'skill' ? m.skills : kind === 'mcp' ? m.mcp : kind === 'instructions' ? m.instructions : undefined)
const entryOf = (m: Manifest, o: Pick<Want, 'kind' | 'name'>): Entry | undefined => own(tableOf(m, o.kind), o.name)
const itemEntry = (m: Manifest, item: string) => entryOf(m, { kind: cloudKind(item), name: item.slice(item.indexOf(':') + 1) })
const print = (e?: Entry): string => canonical(e ? { ...e, targets: [...(e.targets ?? [])].sort() } : null)
const defaultOf = (e?: Entry): ItemDefault | undefined => (e && 'default' in e ? e.default : undefined)

// ---------------- Controlli su ciò che arriva ----------------

/** Caratteri invisibili o che invertono la scrittura: in un nome servono solo a ingannare chi legge. */
const HIDDEN = /(?!\ufe0f)[\p{Default_Ignorable_Code_Point}\p{Cf}]/u
const reveal = (s: string) => s.replace(new RegExp(HIDDEN, 'gu'), (ch) => `\\u{${ch.codePointAt(0)!.toString(16)}}`)
// eslint-disable-next-line no-control-regex
const BAD_CHARS = /[<>:"|?*\\/\u0000-\u001f\u007f]/
const RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i
/** Restano di questo PC: non si mandano, non si accettano e si conservano quando una skill si aggiorna. */
const LOCAL_ONLY = new Set(['.git', 'node_modules', '__pycache__', '.ds_store'])

/** Un nome di file valido su ogni sistema, che non porta fuori dalla sua cartella né dentro .git. */
const portable = (s: string): boolean =>
  !!s && s.length <= 200 && !BAD_CHARS.test(s) && !HIDDEN.test(s) && !/[. ]$/.test(s) && !RESERVED.test(s) && !/^(\.git|git~\d+)$/i.test(s)

const fold = (s: string) => s.normalize('NFC').toLowerCase()

function checkName(name: string): string {
  // Un nome come __proto__ o constructor esiste già su ogni oggetto: nel manifest si confonderebbe con una voce.
  if (!portable(name) || name.startsWith('.') || name in {}) throw new Error(tr('nome non ammesso', 'name not allowed'))
  return name
}

function checkPaths(files: Files): void {
  const seen = new Set<string>()
  const dirs = new Set<string>()
  for (const f of files) {
    const parts = f.path.split('/')
    if (f.path.length > 400 || !parts.every(portable) || parts.some((p) => LOCAL_ONLY.has(fold(p)))) throw new Error(tr(`percorso non ammesso: ${visible(f.path)}`, `path not allowed: ${visible(f.path)}`))
    const k = fold(f.path)
    if (seen.has(k)) throw new Error(tr(`due file con lo stesso nome: ${f.path}`, `two files with the same name: ${f.path}`))
    seen.add(k)
    for (let i = 1; i < parts.length; i++) dirs.add(fold(parts.slice(0, i).join('/')))
  }
  for (const d of dirs) if (seen.has(d)) throw new Error(tr(`un file e una cartella con lo stesso nome: ${d}`, `a file and a folder with the same name: ${d}`))
}

function onlyFile(files: Files): string {
  if (files.length !== 1) throw new Error(tr('serve un file solo', 'exactly one file is expected'))
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(files[0].content)
  } catch {
    throw new Error(tr('il file non è testo UTF-8', 'the file is not UTF-8 text'))
  }
}

/** Campi comuni: dentro gli extra di un'app vincerebbero sul comando mostrato in anteprima. */
const CORE_FIELDS = ['command', 'args', 'env', 'environment', 'url', 'headers', 'env_vars', 'bearer_token_env_var', 'http_headers', 'env_http_headers']
const APPS = ['claude', 'codex', 'opencode', 'cursor', 'copilot'] as const

/** Le stesse regole di readDef, più i tipi: un file scritto da altri può contenere qualunque cosa. */
function parseDef(text: string): McpDef {
  const bad = (what: string) => new Error(tr(`definizione non valida: ${what}`, `invalid definition: ${what}`))
  let raw: unknown
  try {
    raw = YAML.parse(text)
  } catch (e) {
    throw bad((e as Error).message.split('\n')[0])
  }
  const isMap = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
  const scalar = (v: unknown) => ['string', 'number', 'boolean'].includes(typeof v)
  if (!isMap(raw)) throw bad(tr('serve un oggetto', 'an object is expected'))
  if (!['stdio', 'http', 'sse'].includes(raw.transport as string)) throw bad('transport')
  const need = raw.transport === 'stdio' ? 'command' : 'url'
  if (typeof raw[need] !== 'string' || !raw[need]) throw bad(need)
  for (const k of ['command', 'url', 'cwd', 'bearerTokenEnvVar']) if (raw[k] != null && typeof raw[k] !== 'string') throw bad(k)
  for (const k of ['args', 'envVars']) if (raw[k] != null && !(Array.isArray(raw[k]) && raw[k].every(scalar))) throw bad(k)
  for (const k of ['env', 'headers']) if (raw[k] != null && !(isMap(raw[k]) && Object.values(raw[k]).every(scalar))) throw bad(k)
  for (const app of APPS) {
    if (raw[app] == null) continue
    const extra = raw[app]
    const over = isMap(extra) ? CORE_FIELDS.find((k) => k in extra) : ''
    if (over !== undefined) throw bad(over ? `${app}.${over}` : app)
  }
  const def = normalizeDef(raw as unknown as McpDef)
  const secrets = literalSecrets(def)
  if (secrets.length) throw new Error(tr(`contiene un segreto in chiaro (${secrets.join(', ')})`, `contains a plain-text secret (${secrets.join(', ')})`))
  return def
}

/** Un elemento arrivato da GitHub, controllato. Lancia il motivo per cui non si può usare. */
async function wantOf(c: Ctx, it: CloudIncoming): Promise<Want> {
  const kind = cloudKind(it.key)
  const base = { key: it.key, title: visible(it.title || it.key), kind, name: '' }
  if (kind === 'skill' || kind === 'mcp' || kind === 'instructions') {
    const name = checkName(parseKey(it.key).name)
    const prev = entryOf(c.manifest, { kind, name })
    if (kind === 'instructions' && name !== 'global' && !prev) throw new Error(tr('istruzioni non riconosciute', 'unknown instructions'))
    if (it.removed) return { ...base, name }
    const allowed: string[] = kind === 'skill' ? SKILL_TARGETS : kind === 'mcp' ? MCP_TARGETS : INSTR_TARGETS
    const targets = [...new Set(it.meta.targets ?? prev?.targets ?? [])]
    const unknown = targets.find((t) => !allowed.includes(t))
    if (unknown !== undefined) throw new Error(tr(`destinazione sconosciuta: ${visible(unknown)}`, `unknown destination: ${visible(unknown)}`))
    const dflt = it.meta.default
    if (dflt !== undefined && dflt !== 'on' && dflt !== 'off') throw new Error(tr('valore generale non valido', 'invalid default'))
    checkPaths(it.files)
    if (kind === 'skill') {
      if (!it.files.some((f) => f.path === 'SKILL.md')) throw new Error(tr('manca SKILL.md', 'SKILL.md is missing'))
      return { ...base, name, files: it.files, entry: { targets: targets as SkillTargetId[], ...(dflt ? { default: dflt } : {}), ...(it.meta.sharedCodex === true ? { sharedCodex: true } : {}) } }
    }
    const text = onlyFile(it.files)
    if (kind === 'mcp') {
      parseDef(text)
      return { ...base, name, files: it.files, entry: { targets: targets as McpTargetId[], ...(dflt ? { default: dflt } : {}) } }
    }
    return { ...base, name, files: it.files, entry: { file: prev && 'file' in prev && prev.file ? prev.file : INSTR_FILE, targets } as Entry }
  }
  if (kind === 'rules') {
    if (it.removed) return base
    parseRules(onlyFile(it.files))
    return { ...base, files: it.files }
  }
  if (kind === 'scope') {
    const item = it.key.slice(it.key.lastIndexOf('|') + 1)
    const itemKind = cloudKind(item)
    if (itemKind === 'skill' || itemKind === 'mcp') checkName(parseKey(item).name)
    else if (itemKind !== 'plugin') throw new Error(tr('elemento non riconosciuto', 'unknown item'))
    const value = it.removed ? undefined : it.meta.value
    if (!it.removed && value !== 'on' && value !== 'off') throw new Error(tr('serve on oppure off', 'on or off is required'))
    if (!it.repo || !(await isDir(it.repo))) throw new Error(tr('la cartella del progetto non c’è su questo PC', 'the project folder is not on this computer'))
    return { ...base, scope: { repo: (await gitLayout(it.repo)).project, item, value: value as 'on' | 'off' | undefined } }
  }
  if (kind === 'ignored' || kind === 'setting') {
    if (kind === 'setting' && !(SHARED_SETTINGS as readonly string[]).includes(it.key.slice(8))) throw new Error(tr('questa impostazione non si sincronizza', 'this setting is not synced'))
    return { ...base, local: it.removed ? {} : { v: it.meta.value } }
  }
  throw new Error(tr('elemento non riconosciuto', 'unknown item'))
}

// ---------------- Contenuti e testi ----------------

type Tree = Map<string, Uint8Array>

/** I file di un elemento. links: la cartella contiene collegamenti, che non si sincronizzano. */
async function readTree(p: string): Promise<{ files: Tree; links: boolean }> {
  const files: Tree = new Map()
  let links = false
  const walk = async (rel: string): Promise<void> => {
    for (const e of await fs.readdir(path.join(p, rel), { withFileTypes: true })) {
      if (LOCAL_ONLY.has(fold(e.name))) continue
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isSymbolicLink()) links = true
      else if (e.isDirectory()) await walk(r)
      else if (e.isFile()) files.set(r, await fs.readFile(path.join(p, r)))
    }
  }
  const o = await inspect(p)
  if (o.kind === 'dir') await walk('')
  else if (o.kind === 'file') files.set(path.basename(p), await fs.readFile(p))
  return { files, links }
}

const sameBytes = (a?: Uint8Array, b?: Uint8Array) => !!a && !!b && Buffer.compare(a, b) === 0
const sameTree = (a: Tree, b: Tree) => a.size === b.size && [...a].every(([k, v]) => sameBytes(v, b.get(k)))

/** Testo di un altro PC o di un repo compromesso, in una riga: niente caratteri nascosti e niente segreti. */
function visible(s: string): string {
  const t = reveal(maskFound(s).replace(/\s+/g, ' ')).trim()
  return t.length > 300 ? `${t.slice(0, 300)}…` : t
}

const SCRIPT = /\.(sh|bash|zsh|fish|ps1|psm1|bat|cmd|vbs|py|js|mjs|cjs|ts|rb|pl|php|lua|go|rs|exe|dll|so|dylib|com|scr|msi|jar|pyc|node|wasm)$/i
const isScript = (p: string, b: Uint8Array, exec?: boolean) => !!exec || SCRIPT.test(p) || (b[0] === 0x23 && b[1] === 0x21)
const few = (l: string[]) => (l.length > 12 ? `${l.slice(0, 12).join(', ')} ${tr(`e altri ${l.length - 12}`, `and ${l.length - 12} more`)}` : l.join(', '))

const MAX_DIFF_LINES = 800
/** Le differenze file per file, con i segreti mascherati. */
function treeDiff(before: Tree, after: Tree): { diff: string; added: string[]; changed: string[]; removed: string[] } {
  const added = [...after.keys()].filter((k) => !before.has(k)).sort()
  const changed = [...after.keys()].filter((k) => before.has(k) && !sameBytes(before.get(k), after.get(k))).sort()
  const removed = [...before.keys()].filter((k) => !after.has(k)).sort()
  const lines: string[] = []
  const show = (p: string, label: string) => {
    if (lines.length >= MAX_DIFF_LINES) return
    const text = (t: Tree) => {
      const b = t.get(p) ?? new Uint8Array()
      return b.length > 256 * 1024 || b.subarray(0, 8000).includes(0) ? undefined : reveal(maskFound(Buffer.from(b).toString('utf8')))
    }
    const [a, b] = [text(before), text(after)]
    lines.push(`@@ ${p} · ${label} @@`)
    if (a === undefined || b === undefined) lines.push(` ${tr('file binario o troppo grande', 'binary or too large file')}`)
    else lines.push(...(unifiedDiff(a, b) || ` ${tr('cambiano solo valori nascosti o i fine riga', 'only hidden values or line endings change')}`).split('\n'))
  }
  for (const p of ['SKILL.md', ...changed.filter((x) => x !== 'SKILL.md')]) if (changed.includes(p)) show(p, tr('cambiato', 'changed'))
  for (const p of [...added].sort((a, b) => Number(b === 'SKILL.md') - Number(a === 'SKILL.md'))) show(p, tr('nuovo', 'new'))
  for (const p of removed) lines.push(`@@ ${p} · ${tr('tolto', 'removed')} @@`)
  if (lines.length > MAX_DIFF_LINES) lines.splice(MAX_DIFF_LINES, lines.length, tr('… (il resto non si mostra)', '… (the rest is not shown)'))
  return { diff: lines.join('\n'), added, changed, removed }
}

/** Il primo collegamento fra l'archivio e p: scriverci porterebbe fuori. */
async function linkedPart(root: string, p: string): Promise<string | undefined> {
  const rel = path.relative(root, p)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return p
  let cur = root
  for (const part of rel.split(path.sep)) {
    cur = path.join(cur, part)
    if ((await inspect(cur)).kind === 'link') return cur
  }
  return undefined
}

function ssotOf(c: Ctx, w: Pick<Want, 'kind' | 'name' | 'entry'>): string {
  if (w.kind === 'skill') return path.join(c.root, 'skills', w.name)
  if (w.kind === 'mcp') return mcpFile(c.root, w.name)
  if (w.kind === 'rules') return path.join(c.root, RULES_FILE)
  const e = entryOf(c.manifest, w) ?? w.entry
  return path.join(c.root, e && 'file' in e && e.file ? e.file : INSTR_FILE)
}

const localFile = (c: Ctx, kind: CloudKind) => path.join(c.opts.userData, kind === 'setting' ? 'settings.json' : 'suggestions-ignored.json')
const pathOf = (c: Ctx, w: Want): string => (w.local ? localFile(c, w.kind) : w.scope ? path.join(c.root, MANIFEST_FILE) : ssotOf(c, w))

async function printOf(c: Ctx, w: Want): Promise<string> {
  if (w.local) return entryFp(await c.opts.cloudLocal?.read(w.key))
  if (w.scope) return overrideOf(c.manifest, w.scope.item, w.scope.repo) ?? ''
  return `${await fingerprint(ssotOf(c, w))}|${print(entryOf(c.manifest, w))}`
}

/** La destinazione contiene ciò che ci ha messo PolyContext: un collegamento all'archivio o la copia che lo sostituisce. */
async function isOurs(state: StateFile | undefined, key: string, t: SyncTargetId, p: string, ssot: string): Promise<boolean> {
  const o = await inspect(p)
  if (o.kind === 'link') return samePath(o.target, ssot) || (await pointsTo(p, ssot))
  if (o.kind === 'file' && (await isHardlinkOf(p, ssot))) return true
  const r = state?.items[key]?.targets[t]
  return o.kind !== 'missing' && r?.mode === 'copy' && r.hash === (await itemHash(p))
}

/** La voce MCP è quella scritta da PolyContext: uguale all'archivio, o all'ultima versione concordata. */
function entryOurs(state: StateFile | undefined, name: string, t: McpTargetId, cur: Record<string, unknown>, def: McpDef | undefined, dflt?: ItemDefault): boolean {
  return (!!def && sameEntry(t, cur, withDefault(def, t, dflt))) || state?.items[`mcp:${name}`]?.targets[t]?.hash === viewHash(fromTarget(t, cur), t)
}

/** CLAUDE.md senza le righe che importano i file indicati. */
function withoutImports(text: string, file: string, home: string, gone: string[]): string {
  return text.split(/(?<=\n)/).filter((l) => {
    const m = /^\s*@(\S+)\s*$/.exec(l)
    return !m || !gone.some((g) => samePath(path.resolve(path.dirname(file), expandHome(m[1], home)), g))
  }).join('')
}

// ---------------- Manifest ----------------

function setOverride(m: Manifest, repo: string, item: string, value?: 'on' | 'off'): void {
  m.repos ??= {}
  const k = repoRulesKey(m, repo) ?? repo
  if (!value && !own(m.repos, k)) return
  const r = (m.repos[k] ??= {})
  r.on = r.on?.filter((x) => x !== item)
  r.off = r.off?.filter((x) => x !== item)
  if (value) r[value] = [...(r[value] ?? []), item]
}

const exceptions = (m: Manifest, item: string, v: 'on' | 'off') => Object.keys(m.repos ?? {}).filter((r) => m.repos[r]?.[v]?.includes(item))

/** La voce e le eccezioni dopo l'operazione. Il resto del manifest non si tocca. */
function applyEntry(m: Manifest, w: Want): void {
  if (w.scope) return setOverride(m, w.scope.repo, w.scope.item, w.scope.value)
  const table = tableOf(m, w.kind)
  if (!table) return
  if (!w.entry) {
    delete table[w.name]
    for (const r of Object.keys(m.repos ?? {})) setOverride(m, r, w.key)
    return
  }
  table[w.name] = structuredClone(w.entry)
  for (const v of ['on', 'off'] as const) for (const r of w[v] ?? []) if (!overrideOf(m, w.key, r)) setOverride(m, r, w.key, v)
}

/** Prima ciò che esce, poi ciò che entra, per ultime le eccezioni, che vogliono l'elemento in archivio. */
const orderOf = (w: Want): number => (w.scope ? (w.scope.value ? 4 : 0) : w.local ? 3 : !w.entry && w.kind !== 'rules' ? 1 : 2)

/** I progetti toccati e, per ognuno, gli elementi da ricontrollare con l'operazione da cui dipendono. */
function touchedRepos(prev: Manifest, next: Manifest, ops: Want[], idOf: (w: Want) => string): { repo: string; keys: Map<string, string> }[] {
  const out: { repo: string; keys: Map<string, string> }[] = []
  const add = (repo: string, item: string, id: string) => {
    let r = out.find((x) => samePath(x.repo, repo))
    if (!r) out.push((r = { repo, keys: new Map() }))
    r.keys.set(item, id)
  }
  for (const w of ops) {
    if (w.scope) add(w.scope.repo, w.scope.item, idOf(w))
    else if (w.kind === 'skill' || w.kind === 'mcp') for (const r of new Set([...Object.keys(prev.repos), ...Object.keys(next.repos)])) if (overrideOf(prev, w.key, r) || overrideOf(next, w.key, r)) add(r, w.key, idOf(w))
  }
  return out
}

// ---------------- Anteprima ----------------

const actionId = (w: Want) => `cloud:${w.key}`

/** Novità scelte dall'utente, o ammesse da autoApplies. Un elemento che non si può usare diventa un avviso e non ferma gli altri. */
export async function planCloud(env: CloudEnv, items: CloudIncoming[]): Promise<SyncPlan> {
  const c = await ctx(env.opts)
  const rec = newPlan(env.plans, 'cloud')
  const wants: Want[] = []
  for (const it of items) {
    // Un plugin lo installa l'utente con il suo comando: qui non c'è niente da scrivere.
    if (cloudKind(it.key) === 'plugin') continue
    try {
      const w = await wantOf(c, it)
      const twin = (x: Want) => (x.scope && w.scope ? x.scope.item === w.scope.item && samePath(x.scope.repo, w.scope.repo) : fold(x.key) === fold(w.key))
      if (wants.some(twin)) throw new Error(tr('arriva due volte', 'it arrives twice'))
      wants.push(w)
    } catch (e) {
      rec.plan.warnings.push(`${visible(it.title || it.key)}: ${visible((e as Error).message)}`)
    }
  }
  await planWants(env, c, rec, wants)
  return rec.plan
}

async function planWants(env: CloudEnv, c: Ctx, rec: PlanRecord, wants: Want[], undo = false): Promise<CloudOp[]> {
  const prev = c.manifest
  const short = (p: string) => tilde(p, c.paths.home)
  const warn = (w: Want, text: string) => rec.plan.warnings.push(`${w.title}: ${text}`)
  const ops: { op: CloudOp; before: Tree; after: Tree; optional: boolean }[] = []
  for (const w of [...wants].sort((a, b) => orderOf(a) - orderOf(b))) {
    if (w.scope && cloudKind(w.scope.item) === 'plugin') {
      await planPluginScope(env, rec, w)
      continue
    }
    try {
      const r = await prepare(c, w)
      if (r.optional) warn(w, tr(`${short(r.op.ssot!)} esiste già e PolyContext non la gestisce. Spunta l’operazione per sostituirla: quella di adesso va nel backup`, `${short(r.op.ssot!)} already exists and PolyContext does not manage it. Check the operation to replace it: the current one goes to the backup`))
      ops.push(r)
    } catch (e) {
      warn(w, (e as Error).message)
    }
  }
  const next = structuredClone(prev)
  for (const { op } of ops) applyEntry(next, op)
  const sc: ScopeCtx = { ...scopeCtx(c, next), suspended: suspendedMirrors(env.mirrors), defs: new Map() }
  for (const { op, after } of ops) if (op.kind === 'mcp' && op.entry) sc.defs!.set(op.name, parseStored(after))

  const gate = (op: Want, id = actionId(op)): Gate => ({ needs: id })
  const main = (op: CloudOp, a: Pick<SyncAction, 'detail'> & Partial<SyncAction>) =>
    push(rec, { id: actionId(op), op: undo ? 'restore' : 'cloud', itemKey: op.key, path: pathOf(c, op), auto: false, backup: true, ...a }, { cloud: op, cloudKey: op.key, ...(undo ? { undo } : {}) })

  for (const { op, before, after, optional } of ops) {
    if (op.scope) {
      const { repo, item, value } = op.scope
      if (value && !itemEntry(next, item)) {
        warn(op, tr(`${item.slice(item.indexOf(':') + 1)} non è nell’archivio di questo PC: portalo prima, o insieme`, `${item.slice(item.indexOf(':') + 1)} is not in this computer’s library: bring it first, or together`))
        continue
      }
      const what = nameOf(item)
      main(op, { detail: `${short(repo)}: ${what} ${!value ? tr('torna a seguire il valore generale', 'follows the default again') : value === 'on' ? (item.startsWith('skill') ? tr('accesa', 'on') : tr('acceso', 'on')) : item.startsWith('skill') ? tr('spenta', 'off') : tr('spento', 'off')}` })
      continue
    }
    if (op.local) {
      const val = (v: unknown) => (v === undefined ? tr('nessun valore', 'no value') : visible(typeof v === 'string' ? v : JSON.stringify(v)))
      const now = await c.opts.cloudLocal!.read(op.key)
      main(op, { detail: `${op.kind === 'setting' ? tr('Impostazione condivisa', 'Shared setting') : tr('Esclusione', 'Exclusion')} ${op.title}: ${val(now)} → ${val(op.local.v)}` })
      continue
    }
    await describeTargets(env, c, rec, op, after)
    await dropRepos(env, c, rec, op)
    const d = treeDiff(before, after)
    main(op, { detail: elementDetail(c, next, op, d, before, after, undo), ...(d.diff && (op.entry || op.kind === 'rules') ? { diff: d.diff } : {}), ...(optional ? { optional } : {}) })
    if (op.kind === 'mcp' && op.dropped.length) await dropMcp(env, c, rec, op)
  }

  // Cosa arriva nei progetti: le scritture automatiche le fa il riallineamento dopo l'archivio, le altre si scelgono qui.
  const live = ops.map((o) => o.op).filter((o) => rec.internals.has(actionId(o)))
  for (const { repo, keys } of touchedRepos(prev, next, live, actionId)) {
    const only = new Set([...keys.keys()].filter((k) => itemEntry(next, k)))
    if (!only.size) continue
    const { status, edits } = await analyzeRepo(sc, repo, prev, only)
    for (const e of edits) {
      if (e.auto) (rec.plan.notes ??= []).push(e.detail)
      else await addEdit(c, rec, e, { needs: keys.get(e.itemKey) ?? [...keys.values()][0] })
    }
    for (const i of status.items) for (const a of i.apps) if (a.state === 'unsupported' || a.state === 'conflict') rec.plan.warnings.push(`${short(status.repo)}: ${i.name} (${TARGET_APP_NAMES[a.app]}) ${a.detail}`)
  }
  for (const { op } of ops) if (op.kind === 'mcp' && !op.entry && entryOf(prev, op)) await removeMcp(env, c, rec, op, gate(op))
  rec.plan.warnings = [...new Set(rec.plan.warnings)]
  return live
}

const parseStored = (t: Tree): McpDef => normalizeDef(YAML.parse(Buffer.from([...t.values()][0] ?? []).toString('utf8')) as McpDef)
const nameOf = (item: string) => {
  const name = item.slice(item.indexOf(':') + 1)
  return item.startsWith('skill') ? tr(`la skill ${name}`, `the skill ${name}`) : item.startsWith('mcp') ? tr(`il server MCP ${name}`, `the MCP server ${name}`) : item === 'rules' ? tr('le regole dei suggerimenti', 'the suggestion rules') : tr('le istruzioni globali', 'the global instructions')
}

/** Stato attuale e contenuto nuovo di un elemento. Lancia il motivo per cui non c'è niente da fare. */
async function prepare(c: Ctx, w: Want): Promise<{ op: CloudOp; before: Tree; after: Tree; optional: boolean }> {
  const empty: Tree = new Map()
  const op: CloudOp = { ...w, root: c.root, fp: await printOf(c, w), dropped: [], links: [] }
  const same = () => new Error(tr('è già così, non c’è niente da cambiare', 'it is already like that, nothing to change'))
  if (w.local) {
    if (!c.opts.cloudLocal) throw new Error(tr('non disponibile', 'not available'))
    if (op.fp === entryFp(w.local.v)) throw same()
    return { op, before: empty, after: empty, optional: false }
  }
  if (w.scope) {
    if (op.fp === (w.scope.value ?? '')) throw same()
    return { op, before: empty, after: empty, optional: false }
  }
  const ssot = (op.ssot = ssotOf(c, w))
  const entry = entryOf(c.manifest, w)
  const link = await linkedPart(c.root, ssot)
  if (link) throw new Error(tr(`${tilde(link, c.paths.home)} è un collegamento: qui non si scrive`, `${tilde(link, c.paths.home)} is a link: nothing is written there`))
  if (entry && 'mirror' in entry && entry.mirror)
    throw new Error(tr('su questo PC è in mirroring da un altro agente: per usare la versione di GitHub togli prima il mirroring', 'on this computer it is mirrored from another agent: to use the GitHub version, stop mirroring first'))
  const clash = Object.keys(tableOf(c.manifest, w.kind) ?? {}).find((n) => n !== w.name && fold(n) === fold(w.name))
  if (clash) throw new Error(tr(`in archivio c’è già ${clash}, che cambia solo per le maiuscole`, `the library already has ${clash}, which differs only in case`))
  const o = await inspect(ssot)
  if (o.kind !== 'missing' && o.kind !== (w.kind === 'skill' ? 'dir' : 'file')) throw new Error(tr(`${tilde(ssot, c.paths.home)} non è del tipo previsto`, `${tilde(ssot, c.paths.home)} is not of the expected type`))
  const now = await readTree(ssot)
  const before = now.files
  let after: Tree = empty
  if (w.keep) after = before
  else if (w.from) {
    const t = await readTree(w.from)
    after = w.kind === 'skill' ? t.files : new Map([...t.files.values()].map((b) => [path.basename(ssot), b]))
  } else if (w.files) after = w.kind === 'skill' ? new Map(w.files.map((f) => [f.path, f.content])) : new Map([[path.basename(ssot), w.files[0].content]])
  const gone = !w.keep && !w.files && !w.from
  if (w.keep && o.kind === 'missing' && (w.entry || entry)) throw new Error(tr('il contenuto non è più in archivio', 'the content is no longer in the library'))
  if (gone && o.kind === 'missing' && !entry) throw new Error(tr('su questo PC non c’è già più', 'it is already gone from this computer'))
  // Fuori dalla gestione è dell'utente: un'eliminazione altrove non la riguarda.
  if (gone && !entry && w.kind !== 'rules') throw new Error(tr('in archivio c’è una copia che PolyContext non gestisce: resta', 'the library has a copy that PolyContext does not manage: it stays'))
  if (!gone && o.kind !== 'missing' && !now.links && sameTree(before, after)) {
    if (print(entry) === print(w.entry)) throw same()
    Object.assign(op, { keep: true, files: undefined, from: undefined })
  }
  op.dropped = (entry?.targets ?? []).filter((t) => !(w.entry?.targets as SyncTargetId[] | undefined)?.includes(t))
  return { op, before, after, optional: !entry && w.kind !== 'rules' && o.kind !== 'missing' && !op.keep }
}

/** Avvisi sulle destinazioni: copie dell'utente che restano, collegamenti verso altro, campi che un'app non capisce. */
async function describeTargets(env: CloudEnv, c: Ctx, rec: PlanRecord, op: CloudOp, after: Tree): Promise<void> {
  if (!op.entry) return
  const short = (p: string) => tilde(p, c.paths.home)
  const warn = (text: string) => rec.plan.warnings.push(`${op.title}: ${text}`)
  const stays = (p: string) => warn(tr(`in ${short(p)} c’è già una versione diversa, che PolyContext non ha scritto: resta com’è finché non scegli in Archivio e backup`, `${short(p)} already has a different version that PolyContext did not write: it stays until you choose in Library and backups`))
  const dflt = defaultOf(op.entry)
  const prevDef = op.kind === 'mcp' ? await readDef(op.ssot!).catch(() => undefined) : undefined
  for (const t of op.entry.targets as SyncTargetId[]) {
    if (!hasTarget(c, t)) continue
    const p = targetPath(c.paths, t, op.name)
    if (op.kind === 'mcp') {
      const def = parseStored(after)
      const mt = t as McpTargetId
      for (const u of unsupported(def, mt)) warn(u)
      if (dflt === 'off' && removedWhenOff(mt)) continue
      const cur = await readEntry(mt, p, op.name).catch(() => undefined)
      if (cur && !sameEntry(mt, cur, withDefault(def, mt, dflt)) && !entryOurs(env.state, op.name, mt, cur, prevDef, defaultOf(entryOf(c.manifest, op)))) stays(p)
      continue
    }
    if (t === 'claude-md' || dflt === 'off' || (await isOurs(env.state, op.key, t, p, op.ssot!))) continue
    const o = await inspect(p)
    if (o.kind === 'link') warn(tr(`${short(p)} ora punta a ${short(o.target)}: il collegamento passa all’archivio, la cartella a cui punta resta`, `${short(p)} now points to ${short(o.target)}: the link moves to the library, the folder it points to stays`))
    else if (o.kind !== 'missing' && !sameTree((await readTree(p)).files, op.kind === 'skill' ? after : new Map([...after.values()].map((b) => [path.basename(p), b])))) stays(p)
  }
  const alt = op.kind === 'skill' ? codexAlternative(op.entry.targets) : undefined
  if (alt && (await inspect(targetPath(c.paths, alt, op.name))).kind !== 'missing') warn(tr(`c’è anche in ${short(targetPath(c.paths, alt, op.name))}: Codex potrebbe caricarla due volte`, `it is also in ${short(targetPath(c.paths, alt, op.name))}: Codex may load it twice`))
}

function elementDetail(c: Ctx, next: Manifest, op: CloudOp, d: ReturnType<typeof treeDiff>, before: Tree, after: Tree, undo: boolean): string {
  const short = (p: string) => tilde(p, c.paths.home)
  const entry = entryOf(c.manifest, op)
  const what = nameOf(op.key)
  const parts: string[] = []
  if (!op.entry && op.kind !== 'rules') {
    const where = [...(entry ? whereList(c, op.dropped, op.name).split(', ') : []), ...op.links.map((l) => short(l.path))].filter(Boolean)
    const from = where.length ? tr(` e da ${where.join(', ')}`, ` and from ${where.join(', ')}`) : ''
    if (op.keep || op.from) return tr(`Smetti di gestire ${what}${from}: torna in archivio la copia che PolyContext non gestiva`, `Stop managing ${what}${from}: the copy that PolyContext did not manage comes back to the library`)
    return undo
      ? tr(`Togli ${what} dall'archivio${from}: prima della sincronizzazione non c'era`, `Remove ${what} from the library${from}: it wasn't there before the sync`)
      : tr(`Elimina ${what} dall'archivio${from}: è stato eliminato su un altro PC. Resta nel backup`, `Delete ${what} from the library${from}: it was deleted on another computer. It stays in the backup`)
  }
  if (op.kind === 'rules' && !op.keep && !after.size)
    return undo ? tr(`Togli ${short(op.ssot!)}: prima non c'era`, `Remove ${short(op.ssot!)}: it wasn't there before`) : tr(`Elimina ${short(op.ssot!)}, eliminato su un altro PC: torna la regola predefinita. Resta nel backup`, `Delete ${short(op.ssot!)}, deleted on another computer: the default rule applies again. It stays in the backup`)
  const isNew = !before.size
  if (op.kind === 'mcp') {
    const def = parseStored(after)
    const run = def.command !== undefined ? tr(`comando: ${visible([def.command, ...(def.args ?? [])].join(' '))}`, `command: ${visible([def.command, ...(def.args ?? [])].join(' '))}`) : tr(`indirizzo: ${visible(def.url ?? '')}`, `address: ${visible(def.url ?? '')}`)
    if (!op.keep) parts.push(run)
    // Una variabile può avviare codice quanto il comando (NODE_OPTIONS).
    const vars = Object.entries(def.env ?? {}).map(([k, v]) => `${k}=${v}`)
    if (!op.keep && vars.length) parts.push(tr(`variabili: ${visible(vars.join(' '))}`, `variables: ${visible(vars.join(' '))}`))
    for (const app of APPS) if (!op.keep && def[app]) parts.push(tr(`campi solo di ${TARGET_APP_NAMES[app]}: ${visible(Object.keys(def[app]!).join(', '))}`, `fields only for ${TARGET_APP_NAMES[app]}: ${visible(Object.keys(def[app]!).join(', '))}`))
  } else if (op.kind === 'skill' && !op.keep) {
    const exec = new Map(op.files?.map((f) => [f.path, f.exec]))
    const scripts = [...after].filter(([p, b]) => (d.added.includes(p) || d.changed.includes(p)) && isScript(p, b, exec.get(p))).map(([p]) => p)
    if (scripts.length) parts.push(tr(`script nuovi o cambiati: ${few(scripts)}`, `new or changed scripts: ${few(scripts)}`))
    if (!isNew) {
      if (d.added.length) parts.push(tr(`file nuovi: ${few(d.added)}`, `new files: ${few(d.added)}`))
      if (d.changed.length) parts.push(tr(`cambiati: ${few(d.changed)}`, `changed: ${few(d.changed)}`))
      if (d.removed.length) parts.push(tr(`tolti: ${few(d.removed)}`, `removed: ${few(d.removed)}`))
    }
  }
  if (op.entry) {
    const off = defaultOf(op.entry) === 'off'
    const where = whereList(c, op.entry.targets, op.name)
    if (off) {
      const on = exceptions(next, op.key, 'on').map(short)
      parts.push(on.length ? tr(`spento per tutti, acceso solo in ${on.join(', ')}`, `off by default, on only in ${on.join(', ')}`) : tr('spento per tutti: si accende nei progetti che scegli', 'off by default: it turns on in the projects you choose'))
    } else parts.push(where ? tr(`arriva in ${where}`, `goes to ${where}`) : tr('senza destinazioni: resta solo in archivio', 'no destinations: it stays only in the library'))
    if (entry && op.dropped.length) parts.push(tr(`esce da ${whereList(c, op.dropped, op.name)}`, `leaves ${whereList(c, op.dropped, op.name)}`))
  }
  const verb = undo ? tr(`Rimetti ${what} com'era`, `Put ${what} back as it was`) : isNew ? tr(`Aggiungi ${what} all'archivio`, `Add ${what} to the library`) : tr(`Aggiorna ${what}`, `Update ${what}`)
  return `${verb}${parts.length ? `: ${parts.join('; ')}` : ''}`
}

/** Una modifica a un progetto che il riallineamento non fa da solo: parte spuntata, tranne la fiducia di Codex e i file versionati. */
async function addEdit(c: Ctx, rec: PlanRecord, e: PlannedEdit, gate: Gate): Promise<void> {
  const n = rec.plan.actions.length
  await pushEdit(c, rec, e, undefined, gate)
  for (const a of rec.plan.actions.slice(n)) if (e.op === 'trust' || (await isTracked(a.path))) a.optional = true
}

/** Progetti di un elemento che esce, o che lascia una destinazione: i collegamenti si tolgono con lui, il resto si mostra. */
async function dropRepos(env: CloudEnv, c: Ctx, rec: PlanRecord, op: CloudOp): Promise<void> {
  const entry = entryOf(c.manifest, op)
  if (!entry || !op.dropped.length || (op.kind !== 'skill' && !(op.kind === 'mcp' && op.entry))) return
  const scoped: Manifest = { version: 1, skills: {}, mcp: {}, instructions: {}, repos: {} }
  if (op.kind === 'skill') scoped.skills[op.name] = { targets: op.dropped as SkillTargetId[], default: 'off' }
  else scoped.mcp[op.name] = { targets: op.dropped as McpTargetId[], default: defaultOf(entry) }
  for (const repo of Object.keys(c.manifest.repos)) {
    if (!overrideOf(c.manifest, op.key, repo)) continue
    for (const e of (await analyzeRepo({ ...scopeCtx(c, scoped), suspended: suspendedMirrors(env.mirrors) }, repo, c.manifest, new Set([op.key]))).edits) {
      if (e.edit.kind === 'unlink') op.links.push({ path: e.edit.path, exclude: e.edit.exclude })
      else if (e.op !== 'trust') await addEdit(c, rec, e, { needs: actionId(op) })
    }
  }
}

/** Le voci nelle app che un server MCP lascia, solo se le ha scritte PolyContext. */
async function dropMcp(env: CloudEnv, c: Ctx, rec: PlanRecord, op: CloudOp): Promise<void> {
  if (!op.entry) return
  const def = await readDef(op.ssot!).catch(() => undefined)
  const dflt = defaultOf(entryOf(c.manifest, op))
  for (const t of op.dropped as McpTargetId[]) {
    if (!hasTarget(c, t)) continue
    const p = targetPath(c.paths, t, op.name)
    const cur = await readEntry(t, p, op.name).catch(() => undefined)
    if (!cur) continue
    if (!entryOurs(env.state, op.name, t, cur, def, dflt)) {
      rec.plan.warnings.push(userEntry(op.name, tilde(p, c.paths.home)))
      continue
    }
    rec.plan.warnings.push(...shadowWarning(c, t, op.name))
    push(rec, { op: 'unlink', itemKey: op.key, target: t, path: p, detail: tr(`Togli ${op.name} da ${tilde(p, c.paths.home)}`, `Remove ${op.name} from ${tilde(p, c.paths.home)}`), auto: false, backup: true }, { fp: entryFp(cur), mcp: { t, name: op.name }, needs: actionId(op) })
  }
}
const userEntry = (name: string, file: string) => tr(`${name}: resta in ${file}, dove è diverso da quello scritto da PolyContext`, `${name}: it stays in ${file}, where it differs from what PolyContext wrote`)

/** Un server che esce: la stessa pulizia di «Rimuovi dalle app», senza toccare le voci dell'utente. */
async function removeMcp(env: CloudEnv, c: Ctx, rec: PlanRecord, op: CloudOp, gate: Gate): Promise<void> {
  const plans: PlanEnv['plans'] = new Map()
  const { id } = await planRemove({ ...env, plans }, [op.key])
  const r = plans.get(id)!
  rec.plan.warnings.push(...r.plan.warnings)
  const def = await readDef(op.ssot!).catch(() => undefined)
  for (const a of r.plan.actions) {
    const int = r.internals.get(a.id)!
    if (a.op === 'remove') continue
    if (int.mcp) {
      const cur = await readEntry(int.mcp.t, a.path, op.name).catch(() => undefined)
      if (cur && !entryOurs(env.state, op.name, int.mcp.t, cur, def, defaultOf(entryOf(c.manifest, op)))) {
        rec.plan.warnings.push(userEntry(op.name, tilde(a.path, c.paths.home)))
        continue
      }
    }
    push(rec, { ...a, ...((int.edit && (await isTracked(a.path))) ? { optional: true } : {}) }, { ...int, ...gate })
  }
}

/** Plugin in un progetto: l'interruttore personale di Claude, con il piano degli interruttori. Quello di Codex sta in un file del repo e viaggia con il repo. */
async function planPluginScope(env: CloudEnv, rec: PlanRecord, w: Want): Promise<void> {
  const { repo, item, value } = w.scope!
  const plans: PlanEnv['plans'] = new Map()
  const { id } = await planScope({ ...env, plans }, [{ key: item, repo, value: value ?? 'inherit', personal: true }])
  const r = plans.get(id)!
  const edits = r.plan.actions.filter((a) => a.op === 'repo' && path.basename(a.path) === 'settings.local.json')
  for (const a of edits) push(rec, { ...a, backup: true }, { ...r.internals.get(a.id)!, cloudKey: w.key })
  if (edits.length) return
  const why = r.plan.warnings.find((x) => x.startsWith(`${item.slice(7)}:`))
  rec.plan.warnings.push(`${w.title}: ${why ?? (r.plan.actions.length ? tr('qui cambierebbe solo un file del progetto, che arriva con il repo', 'here only a project file would change, which comes with the repo') : tr('è già così, non c’è niente da cambiare', 'it is already like that, nothing to change'))}`)
}

// ---------------- Applicazione ----------------

export async function cloudStale(c: Ctx, op: CloudOp): Promise<string | undefined> {
  if (!samePath(op.root, c.root)) return tr(`${op.title}: l’archivio è cambiato dopo l’anteprima`, `${op.title}: the library changed after the preview`)
  if (op.scope?.value && !itemEntry(c.manifest, op.scope.item)) return tr(`${op.title}: l’elemento non è in archivio`, `${op.title}: the item is not in the library`)
  if (op.scope?.value && !(await isDir(op.scope.repo))) return tr(`${op.title}: il progetto non c’è più`, `${op.title}: the project no longer exists`)
  if (op.ssot) {
    const link = await linkedPart(c.root, op.ssot)
    if (link) return tr(`${op.title}: ${link} è un collegamento`, `${op.title}: ${link} is a link`)
  }
  return (await printOf(c, op)) === op.fp ? undefined : tr(`${op.title}: è cambiato dopo l’anteprima`, `${op.title}: it changed after the preview`)
}

export async function executeCloud(env: { opts: Pick<SyncEngineOptions, 'cloudLocal'>; state: StateFile }, c: Ctx, op: CloudOp, session: BackupSession): Promise<void> {
  const { key, title } = op
  const at = pathOf(c, op)
  if (op.local) {
    const local = env.opts.cloudLocal!
    await session.keepCloud({ key, title, local: { v: await local.read(key) } }, at)
    await local.write(key, op.local.v)
    return
  }
  if (op.scope) {
    const { repo, item } = op.scope
    await session.keepCloud({ key, title, scope: { repo, item, value: overrideOf(c.manifest, item, repo) } }, at)
    applyEntry(c.manifest, op)
    return
  }
  const ssot = op.ssot!
  const entry = entryOf(c.manifest, op)
  const fresh = !!op.files || !!op.from
  const tmp = `${ssot}.polycontext-new`
  try {
    await fs.rm(tmp, { recursive: true, force: true })
    if (op.from) await copyItem(op.from, tmp)
    else if (op.files) await writeFiles(op, ssot, tmp)
    // Prima i collegamenti: dopo lo scambio non si distinguerebbero più da quelli di altri.
    for (const l of op.links)
      if ((await inspect(l.path)).kind === 'link' && (await isOurs(env.state, key, 'claude', l.path, ssot))) {
        await session.stash(l.path)
        if (l.exclude) await setExcluded(l.exclude, false)
      }
    if (op.kind !== 'mcp')
      for (const t of op.dropped) {
        const p = targetPath(c.paths, t, op.name)
        if (await isOurs(env.state, key, t, p, ssot)) await session.stash(p)
        else if (t === 'claude-md') await dropImport(c, p, ssot, op.claudeMd, session)
      }
    const kept = await session.keepCloud({ key, title, ...(entry ? { entry: structuredClone(entry) } : {}), ...(op.keep ? { keep: true } : {}), on: exceptions(c.manifest, key, 'on'), off: exceptions(c.manifest, key, 'off') }, ssot, !op.keep)
    if (fresh)
      try {
        await move(tmp, ssot)
      } catch (e) {
        // Su Windows un file aperto può fermare lo scambio: l'archivio non resta senza l'elemento.
        if (kept) await copyItem(kept, ssot)
        throw e
      }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined)
  }
  applyEntry(c.manifest, op)
  // Un elemento nuovo parte senza versione concordata: una copia diversa già presente è un conflitto, non una modifica da portare in archivio.
  if (!op.entry || !entry) delete env.state.items[key]
}

async function writeFiles(op: CloudOp, ssot: string, tmp: string): Promise<void> {
  const put = async (file: string, f: Files[number]) => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, f.content, { flag: 'wx' })
    if (f.exec && process.platform !== 'win32') await fs.chmod(file, 0o755)
  }
  if (op.kind !== 'skill') return put(tmp, op.files![0])
  for (const f of op.files!) await put(path.join(tmp, ...f.path.split('/')), f)
  // Ciò che non si sincronizza (node_modules, .git…) resta alla skill di questo PC: senza, potrebbe smettere di funzionare.
  const carry = async (rel: string): Promise<void> => {
    for (const e of await fs.readdir(path.join(ssot, rel), { withFileTypes: true }).catch(() => [])) {
      const r = path.join(rel, e.name)
      if (LOCAL_ONLY.has(fold(e.name))) {
        if (await isDir(path.join(tmp, rel))) await fs.cp(path.join(ssot, r), path.join(tmp, r), { recursive: true, verbatimSymlinks: true })
      } else if (e.isDirectory()) await carry(r)
    }
  }
  await carry('')
}

/** Toglie da CLAUDE.md la riga di import dell'archivio. original: il testo di prima, che torna se nel frattempo è cambiata solo quella. */
async function dropImport(c: Ctx, file: string, ssot: string, original: string | undefined, session: BackupSession): Promise<void> {
  const text = await readText(file)
  if (text === undefined) return
  const home = c.paths.home
  const rest = withoutImports(text, file, home, [ssot])
  if (rest === text) return
  const bare = (t: string) => withoutImports(t, file, home, [ssot, targetPath(c.paths, 'codex-agents', 'global')]).trim()
  const next = original !== undefined && bare(original) === bare(text) ? original : rest.replace(/^(\r?\n)+/, '')
  await session.stash(file)
  if (next.trim()) await fs.writeFile(file, next)
}

/** Il riallineamento dei soli elementi e progetti appena scritti. prev: il manifest di prima, per riconoscere le eccezioni da togliere. */
export async function cloudRealign(env: CloudEnv, c: Ctx, st: SyncStatus, prev: Manifest, ops: CloudOp[]): Promise<PlanRecord> {
  const keys = new Set(ops.filter((o) => o.entry).map((o) => o.key))
  const mirrors = env.mirrors ?? new Map<string, Mirror>()
  const rec = await buildRealign({ opts: env.opts, plans: new Map(), mirrors }, { ...st, items: st.items.filter((i) => keys.has(i.key)) }, c.paths)
  // Le voci dei progetti le ricalcola qui sotto, con il manifest di prima e solo per questi elementi.
  rec.plan.actions = rec.plan.actions.filter((a) => keys.has(a.itemKey) && a.op !== 'repo' && a.op !== 'trust')
  for (const a of [...rec.internals.keys()]) if (!rec.plan.actions.some((x) => x.id === a)) rec.internals.delete(a)
  const sc: ScopeCtx = { ...scopeCtx(c), suspended: suspendedMirrors(mirrors) }
  for (const { repo, keys: items } of touchedRepos(prev, c.manifest, ops, actionId)) {
    const only = new Set([...items.keys()].filter((k) => itemEntry(c.manifest, k)))
    if (only.size) for (const e of (await analyzeRepo(sc, repo, prev, only)).edits) await pushEdit(c, rec, e)
  }
  return rec
}

// ---------------- Annullamento ----------------

/** Una voce del backup che torna con il ripristino normale, accanto agli elementi. */
export interface CloudExtra {
  fp?: string
  optional?: boolean
  gate: Gate
}

/**
 * Riporta gli elementi di un piano cloud a com'erano: contenuto, voce del manifest ed eccezioni. Collegamenti e voci nelle app li rifà
 * il riallineamento. Torna anche ciò che non rifarebbe: gli interruttori dei plugin, le copie dell'utente sostituite da un collegamento
 * e la fiducia di Codex, che però può servire ad altro e parte senza spunta.
 */
export async function planCloudUndo(env: CloudEnv, rec: PlanRecord, b: NonNullable<Awaited<ReturnType<typeof readBackup>>>): Promise<Map<number, CloudExtra>> {
  const c = await ctx(env.opts)
  const out = new Map<number, CloudExtra>()
  const claudeMd = targetPath(c.paths, 'claude-md', 'global')
  const wants: Want[] = []
  for (const e of b.entries) {
    const s = e.cloud
    if (!s) continue
    const kind = cloudKind(s.key)
    const w: Want = { key: s.key, title: s.title, kind, name: kind === 'skill' || kind === 'mcp' || kind === 'instructions' ? parseKey(s.key).name : '', entry: s.entry, scope: s.scope, local: s.local, keep: s.keep, from: e.stored && path.join(b.dir, e.stored) }
    if (w.from && !(await exists(w.from))) {
      rec.plan.warnings.push(tr(`${s.title}: la copia nel backup non c’è più`, `${s.title}: the copy in the backup is gone`))
      continue
    }
    // Le eccezioni tornano solo con un elemento eliminato: se c'è ancora, le sue sono quelle di adesso.
    if (w.entry && !entryOf(c.manifest, w)) Object.assign(w, { on: s.on, off: s.off })
    if (kind === 'instructions') {
      const old = b.entries.find((x) => x.kind === 'file' && x.stored && samePath(x.originalPath, claudeMd))
      if (old) w.claudeMd = await readText(path.join(b.dir, old.stored!))
    }
    wants.push(w)
  }
  const ops = await planWants(env, c, rec, wants, true)
  for (const [i, e] of b.entries.entries()) {
    if (e.kind === 'value' && e.cloudKey && e.keyPath?.[0] === 'enabledPlugins') out.set(i, { gate: { cloudKey: e.cloudKey, undo: true } })
    else if (e.kind === 'value' && e.format === 'toml' && e.keyPath?.[0] === 'projects') out.set(i, { optional: true, gate: {} })
    if (e.kind !== 'dir' && e.kind !== 'file' && e.kind !== 'link') continue
    for (const op of ops) {
      const t = op.kind === 'mcp' ? undefined : op.dropped.find((x) => x !== 'claude-md' && samePath(targetPath(c.paths, x, op.name), e.originalPath))
      if (!t || (e.linkTarget && samePath(e.linkTarget, op.ssot!))) continue
      if ((await inspect(e.originalPath)).kind === 'missing' || (await isOurs(env.state, op.key, t, e.originalPath, op.ssot!))) out.set(i, { fp: 'missing', gate: { needs: actionId(op) } })
      else rec.plan.warnings.push(tr(`${op.title}: in ${tilde(e.originalPath, c.paths.home)} ora c’è altro, che resta`, `${op.title}: ${tilde(e.originalPath, c.paths.home)} now has something else, which stays`))
    }
  }
  return out
}
