import { promises as fs } from 'node:fs'
import path from 'node:path'
import { parseTree, type Node as JsonNode, type ParseError } from 'jsonc-parser'
import { parse as parseToml } from 'smol-toml'
import YAML from 'yaml'
import { tr } from '@shared/i18n'
import type { ResolvedPaths } from '../paths/resolver'
import { expandHome, normalize } from '../core/fsutil'
import { maskSecrets } from '../core/secrets'
import { docFormat, getIn, parseDoc, type DocFormat } from './docEdit'

/**
 * I file di configurazione che il copilota può leggere (leggi_file) e modificare con un piano (proponi_modifica):
 * configurazioni note e, dopo il consenso nella chat, testi del singolo progetto. Fuori restano
 * cronologie delle chat, log e credenziali. I profili di Orca si leggono e basta.
 */

export type RepoAccess = (root: string, relativeFile: string) => Promise<boolean>

export interface ConfigScope {
  access?: RepoAccess
  protectedRoots: string[]
  home: string
  claudeHome: string
  claudeJson: string
  codexHome: string
  agentsHome: string
  /** Profili di Orca (Claude e Codex): sola lettura. */
  orcaHomes: string[]
  /** Progetti dell'ultima scansione. */
  projects: string[]
  /** L'archivio di PolyContext: ci si arriva dai collegamenti delle skill e delle istruzioni. */
  archive: string
}

export function configScope(paths: ResolvedPaths, projects: string[], archive: string, access?: RepoAccess): ConfigScope {
  return {
    access,
    protectedRoots: [paths.orca.root, ...Object.values(paths.tools ?? {})].filter((p): p is string => !!p),
    home: paths.home,
    claudeHome: paths.claude.home,
    claudeJson: paths.claude.stateJson,
    codexHome: paths.codex.home,
    agentsHome: path.dirname(paths.codex.agentsSkills),
    orcaHomes: [...paths.orca.claudeHomes, ...paths.orca.codexHomes],
    projects,
    archive
  }
}

/** Percorso fuori da quelli ammessi, o non leggibile: il messaggio va all'agente così com'è. */
export class ConfigPathError extends Error {}

/** Cartelle mai lette: chat, cronologie, log, cache di sessione, memorie. */
const DENY_DIRS = new Set([
  'projects',
  'sessions',
  'archived_sessions',
  'shell-snapshots',
  'shell_snapshots',
  'file-history',
  'todos',
  'debug',
  'statsig',
  'session-env',
  'ide',
  'log',
  'logs',
  'telemetry',
  'paste-cache',
  'plans',
  'memories',
  'backups',
  'history',
  'tmp',
  '.tmp'
])
const DENY_FILES = new Set(['.credentials.json', 'credentials.json', 'auth.json', 'oauth.json', 'token.json', 'tokens.json'])
/** Testo che si legge: configurazione, istruzioni e script di hook, skill e statusline. */
const READ_EXT = new Set(['.json', '.jsonc', '.toml', '.yaml', '.yml', '.md', '.txt', '.sh', '.ps1', '.py', '.js', '.mjs', '.cjs', '.ts', '.cmd', '.bat'])
/** File di progetto ammessi (alla radice del progetto). */
const PROJECT_FILES = ['.mcp.json', 'opencode.json', 'opencode.jsonc', 'AGENTS.md', 'CLAUDE.md']
const PROJECT_DIRS = ['.claude', '.codex', '.agents']
const REPO_EXT = new Set([...READ_EXT, '.bash', '.zsh', '.psm1', '.tsx', '.jsx', '.mts', '.cts', '.vue', '.svelte', '.html', '.css', '.scss', '.php', '.rb', '.go', '.rs', '.java', '.kt', '.cs', '.cpp', '.c', '.h', '.sql', '.ini', '.xml', '.rst', '.mdx'])
const REPO_NAMES = new Set(['.gitignore', '.gitattributes', '.editorconfig', 'makefile', 'dockerfile'])

function repoText(file: string): boolean {
  const ext = path.extname(file).toLowerCase()
  return REPO_EXT.has(ext) || REPO_NAMES.has(path.basename(file).toLowerCase()) ||
    (!ext && /^(?:\.?githooks|hooks|\.husky)$/i.test(path.basename(path.dirname(file))) && /^[\w-]+$/.test(path.basename(file)))
}

const inside = (child: string, parent: string) => {
  const c = normalize(child)
  const p = normalize(parent)
  return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep)
}

interface Area {
  /** Cartella (o file) da cui si contano le sottocartelle vietate. */
  root: string
  label: string
  readonly: boolean
  project?: string
}

function areaOf(scope: ConfigScope, abs: string): Area | undefined {
  if (normalize(abs) === normalize(scope.claudeJson)) return { root: abs, label: '~/.claude.json', readonly: false }
  for (const o of scope.orcaHomes) if (inside(abs, o)) return { root: o, label: tr('profilo di Orca', 'Orca profile'), readonly: true }
  if (inside(abs, scope.claudeHome)) return { root: scope.claudeHome, label: '~/.claude', readonly: false }
  if (inside(abs, scope.codexHome)) return { root: scope.codexHome, label: '~/.codex', readonly: false }
  if (inside(abs, scope.agentsHome)) return { root: scope.agentsHome, label: '~/.agents', readonly: false }
  for (const p of scope.projects) {
    for (const d of PROJECT_DIRS) if (inside(abs, path.join(p, d))) return { root: path.join(p, d), label: tr(`progetto ${path.basename(p)}`, `project ${path.basename(p)}`), readonly: false, project: p }
    for (const f of PROJECT_FILES) if (normalize(abs) === normalize(path.join(p, f))) return { root: abs, label: tr(`progetto ${path.basename(p)}`, `project ${path.basename(p)}`), readonly: false, project: p }
  }
  return undefined
}

function denied(area: Area, abs: string): string | undefined {
  const rel = path.relative(area.root, abs)
  const parts = rel ? rel.split(path.sep) : []
  if (parts.some((s) => /^(?:\.git|\.svn|\.hg|\.ssh|\.aws|\.gnupg|\.cursor|\.copilot|\.gemini|\.opencode|node_modules|\.venv|secrets?|credentials?|chats?|history[._-].*|\.env.*)$/i.test(s) ||
    /^(?:secrets?|credentials?|auth|oauth|tokens?|passwords?|service[-_]?account)(?:[._-]|$)/i.test(s) ||
    /[:\x00-\x1f\u202a-\u202e\u2066-\u2069]|[. ]$/.test(s)))
    return tr('percorso riservato o credenziali', 'restricted path or credentials')
  const bad = parts.find((s) => DENY_DIRS.has(s.toLowerCase()))
  if (bad) return tr(`la cartella ${bad} (chat, cronologie, log) non si legge`, `the ${bad} folder (chats, histories, logs) is not readable`)
  const base = path.basename(abs).toLowerCase()
  if (DENY_FILES.has(base) || base.startsWith('.env')) return tr('le credenziali non si leggono', 'credentials are not readable')
  return undefined
}

/** Cartella reale (junction, symlink) del percorso, anche se l'ultimo pezzo non esiste ancora. */
async function realOf(abs: string): Promise<string> {
  let cur = abs
  const rest: string[] = []
  for (;;) {
    try {
      return path.join(await fs.realpath(cur), ...rest)
    } catch {
      const parent = path.dirname(cur)
      if (parent === cur) return abs
      rest.unshift(path.basename(cur))
      cur = parent
    }
  }
}

export interface ConfigPath {
  /** Radice reale, solo per accessi estesi autorizzati nella chat. */
  repo?: string
  /** Il percorso come l'ha dato l'agente, assoluto. */
  path: string
  /** Dove porta davvero (attraverso collegamenti). */
  real: string
  area: string
  readonly: boolean
  format?: DocFormat
}

/** Niente link, neppure interrotti, né alias a file esterni. Ripetuto prima di applicare e ripristinare. */
export async function checkRepoTarget(root: string, file: string): Promise<void> {
  const refused = () => new ConfigPathError(tr(`Percorso del progetto non sicuro: ${file}`, `Unsafe project path: ${file}`))
  if (!inside(file, root) || normalize(await fs.realpath(root)) !== normalize(root)) throw refused()
  let cur = root
  for (const part of path.relative(root, file).split(path.sep).filter(Boolean)) {
    cur = path.join(cur, part)
    let st
    try {
      st = await fs.lstat(cur)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
      throw e
    }
    if (st.isSymbolicLink() || (!st.isDirectory() && (!st.isFile() || st.nlink > 1))) throw refused()
    if (normalize(await fs.realpath(cur)) !== normalize(cur)) throw refused()
  }
}

function projectOf(scope: ConfigScope, abs: string): string | undefined {
  return scope.projects.filter((p) => inside(abs, p)).sort((a, b) => b.length - a.length)[0]
}

async function repoPath(scope: ConfigScope, project: string, abs: string, mode: 'read' | 'write' | 'list'): Promise<ConfigPath> {
  const root = await fs.realpath(project)
  const protectedRoots = [scope.claudeHome, scope.codexHome, scope.agentsHome, ...scope.orcaHomes, ...scope.protectedRoots, scope.archive]
  if (inside(scope.home, root) || root === path.parse(root).root || protectedRoots.some((p) => p && (inside(root, p) || inside(p, root))) ||
      (await fs.lstat(project)).isSymbolicLink() ||
      /[\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(root)) throw new ConfigPathError(outside(abs))
  const rel = path.relative(project, abs)
  const real = path.join(root, rel)
  const area = { root: project, label: tr(`progetto ${path.basename(project)}`, `project ${path.basename(project)}`), readonly: false }
  const why = denied(area, abs)
  if (why) throw new ConfigPathError(`${abs}: ${why}`)
  if (mode === 'write' && !repoText(real)) throw new ConfigPathError(tr('Formato non supportato per il progetto', 'Unsupported project file type'))
  if (!(await scope.access?.(root, rel || '.')))
    throw new ConfigPathError(tr(`Accesso non autorizzato a ${project}. Non riprovare in questo turno.`, `Access to ${project} was not granted. Do not retry this turn.`))
  await checkRepoTarget(root, real)
  if (mode === 'read' && !repoText(real) && !(await fs.stat(real).catch(() => undefined))?.isDirectory())
    throw new ConfigPathError(tr('Formato non supportato per il progetto', 'Unsupported project file type'))
  return { path: abs, real, repo: root, area: area.label, readonly: false, format: docFormat(abs) }
}

/** Controlla un percorso: dentro le cartelle ammesse, fuori da chat e credenziali, e anche dove porta davvero. */
export async function checkConfigPath(scope: ConfigScope, input: string, mode: 'read' | 'write' | 'list'): Promise<ConfigPath> {
  const raw = input.trim().replace(/^["']|["']$/g, '')
  const expanded = expandHome(raw, scope.home)
  if (!path.isAbsolute(expanded)) throw new ConfigPathError(tr(`"${input}": serve un percorso assoluto o che comincia con ~/`, `"${input}": an absolute path or one starting with ~/ is required`))
  const abs = path.resolve(expanded)
  const area = areaOf(scope, abs)
  if (scope.access && (!area || (area.project && mode === 'write' && !docFormat(abs)))) {
    const project = projectOf(scope, abs)
    if (project) return repoPath(scope, project, abs, mode)
  }
  if (!area) throw new ConfigPathError(outside(input))
  const why = denied(area, abs)
  if (why) throw new ConfigPathError(`${input}: ${why}`)
  const real = await realOf(abs)
  if (mode === 'write' && [abs, real].some(p => ['skills', 'plugins'].some(d => inside(p, path.join(scope.claudeHome, d, 'synced')))))
    throw new ConfigPathError(tr('Le sorgenti sincronizzate da claude.ai sono in sola lettura.', 'Sources synced from claude.ai are read-only.'))
  if (normalize(real) !== normalize(abs)) {
    const ra = areaOf(scope, real)
    // Per esempio .claude/skills -> ../skills. Valida e autorizza la destinazione
    // come per l'accesso diretto, anche se il percorso di partenza è di configurazione.
    if (!ra && scope.access && area.project && inside(real, area.project) && !inside(real, scope.archive)) {
      const target = await repoPath(scope, projectOf(scope, real)!, real, mode)
      return { ...target, path: abs }
    }
    const ok = ra ? !denied(ra, real) : inside(real, scope.archive) || (area.project && inside(real, area.project) && !denied({ ...area, root: area.project }, real))
    if (!ok) throw new ConfigPathError(tr(`${input} porta fuori dalle cartelle di configurazione (${real})`, `${input} leads outside the configuration folders (${real})`))
    if (ra?.readonly && mode === 'write') throw new ConfigPathError(tr(`${input} porta in un profilo di Orca, che PolyContext non modifica`, `${input} leads into an Orca profile, which PolyContext does not modify`))
  }
  if (area.readonly && mode === 'write') throw new ConfigPathError(tr(`${input} è in un profilo di Orca: Orca lo gestisce da sé e PolyContext lo legge soltanto`, `${input} is in an Orca profile: Orca manages it and PolyContext only reads it`))
  const format = docFormat(abs)
  if (mode === 'write' && !format) throw new ConfigPathError(tr(`${input}: si modificano solo file JSON, TOML, YAML e Markdown`, `${input}: only JSON, TOML, YAML and Markdown files can be changed`))
  if (mode === 'read' && !READ_EXT.has(path.extname(abs).toLowerCase())) throw new ConfigPathError(tr(`${input}: non è un file di configurazione o di testo che si legge qui`, `${input}: not a configuration or text file that can be read here`))
  return { path: abs, real, area: area.label, readonly: area.readonly, format }
}

const outside = (input: string) =>
  tr(
    `${input} è fuori dalle cartelle di configurazione: si leggono ~/.claude, ~/.claude.json, ~/.codex, ~/.agents, i profili di Orca e, nei progetti, .claude, .codex, .agents, .mcp.json, opencode.json, AGENTS.md e CLAUDE.md.`,
    `${input} is outside the configuration folders: readable are ~/.claude, ~/.claude.json, ~/.codex, ~/.agents, the Orca profiles and, in projects, .claude, .codex, .agents, .mcp.json, opencode.json, AGENTS.md and CLAUDE.md.`
  )

// ---------------- Segreti ----------------

/**
 * Nomi di chiave che contengono segreti (api_key, GITHUB_TOKEN, password, oauthAccount, lastSessionId…).
 * Più stretto del filtro dei server MCP: «SessionStart» (un hook) o «impressionKey» non sono segreti.
 */
const SENSITIVE_KEY = /^key$|api[_-]?key|access[_-]?key|private[_-]?key|secret|token|passw|pwd|bearer|cookie|credential|auth|session[_-]?(id|key|token)/i
/** Chiavi che contengono nomi di variabili, date, comandi o indirizzi, non valori segreti. */
const NAME_ONLY = /(_env_var|env_vars|_var|_vars|Date|At|Count|Enabled|Type|Url|Uri|Endpoint|Helper|Path|File|Name|Names)$/
/** Cartelle di valori (variabili d'ambiente, header): si mascherano tutti, tranne numeri, sì/no e riferimenti a variabili. */
const CONTAINERS = new Set(['env', 'headers', 'http_headers', 'environment', 'secrets'])
const VAR_REF = /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$|^Bearer \$\{[A-Za-z_][A-Za-z0-9_]*\}$/
const HARMLESS = /^(-?\d+(\.\d+)?|true|false|yes|no|on|off)$/i
/** Testo delle conversazioni salvato da Claude Code nei progetti di ~/.claude.json: mai mostrato. */
const CONVERSATION_KEYS = new Set(['history', 'pastedContents'])

export const MASK = '***'

const plainObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)
export function sensitive(key: string): boolean {
  return SENSITIVE_KEY.test(key) && !NAME_ONLY.test(key)
}

/**
 * Valori da mascherare in un documento già letto: le stringhe sotto chiavi sensibili (anche dentro oggetti e liste)
 * e quelle in env e header (contenitori), tranne numeri, sì/no e riferimenti a variabili.
 * contained: il valore sta in un contenitore.
 */
function secretStrings(doc: unknown): string[] {
  const out = new Set<string>()
  const all = (v: unknown) => {
    if (typeof v === 'string') {
      if (v.length >= 4 && !VAR_REF.test(v)) out.add(v)
    } else if (Array.isArray(v)) v.forEach(all)
    else if (plainObj(v)) Object.values(v).forEach(all)
  }
  const walk = (v: unknown, key: string, contained: boolean) => {
    if (typeof v === 'string') {
      if (v.length >= 4 && !VAR_REF.test(v) && (sensitive(key) || (contained && !HARMLESS.test(v)))) out.add(v)
    } else if (sensitive(key) && (Array.isArray(v) || plainObj(v))) all(v)
    else if (Array.isArray(v)) v.forEach((x) => walk(x, key, contained))
    else if (plainObj(v)) for (const [k, x] of Object.entries(v)) walk(x, k, CONTAINERS.has(k.toLowerCase()) || (contained && !plainObj(x)))
  }
  walk(doc, '', false)
  return [...out].sort((a, b) => b.length - a.length)
}

/** Righe chiave = valore o chiave: valore con una chiave sensibile, per i testi che non si riescono a leggere. */
const LINE_SECRET = /^(\s*(?:export\s+)?(?:(?:const|let|var|set)\s+)?\$?["']?([\w.-]*(?:key|token|secret|pass|pwd|auth|bearer|cookie|credential|private)[\w.-]*)["']?\s*[:=]\s*)(["']?)([^"'\s#,]{4,})\3/gim
const maskLines = (text: string) => text.replace(LINE_SECRET, (m, a: string, key: string, q: string, v: string) => (!sensitive(key) || VAR_REF.test(v) ? m : `${a}${q}${MASK}${q}`))

/** Il testo con i segreti mascherati (***): valori per chiave, env e header, più i formati noti di token. */
export function maskConfigText(text: string, format: DocFormat | undefined, opts: { claudeJson?: boolean } = {}): string {
  if (format === 'json') return maskJson(text, !!opts.claudeJson)
  let values: string[] = []
  try {
    const doc = format === 'toml' ? parseToml(text) : format === 'yaml' ? YAML.parse(text) : format === 'md' ? frontmatterDoc(text) : undefined
    values = secretStrings(doc)
  } catch {
    values = []
  }
  return maskLines(maskSecrets(text, values))
}

function frontmatterDoc(text: string): unknown {
  const m = /^﻿?---[ \t]*\r?\n([\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/.exec(text)
  return m ? YAML.parse(m[1] ?? '') : undefined
}

/** JSON: si sostituisce il testo dei valori segreti (la struttura resta valida); in ~/.claude.json anche la cronologia. */
function maskJson(text: string, claudeJson: boolean): string {
  const errors: ParseError[] = []
  const root = parseTree(text.replace(/^﻿/, ''), errors, { allowTrailingComma: true })
  const bom = text.startsWith('﻿') ? 1 : 0
  if (!root) return maskLines(maskSecrets(text, []))
  const edits: { at: number; len: number; text: string; value?: string }[] = []
  const strings = (n: JsonNode) => {
    if (n.type === 'string' && typeof n.value === 'string' && n.value.length) edits.push({ at: n.offset, len: n.length, text: JSON.stringify(MASK), value: n.value })
    else if (n.type === 'property' && n.children?.[1]) strings(n.children[1])
    else for (const c of n.children ?? []) strings(c)
  }
  const done = new Set<number>()
  const walk = (n: JsonNode, key: string, container: boolean) => {
    if (n.type === 'string') {
      const v = String(n.value)
      if (VAR_REF.test(v) || !v.length) return
      if (sensitive(key) || (container && !HARMLESS.test(v))) edits.push({ at: n.offset, len: n.length, text: JSON.stringify(MASK), value: v })
      return
    }
    if (n.type === 'object') {
      for (const p of n.children ?? []) {
        const [k, v] = p.children ?? []
        if (!k || !v) continue
        const name = String(k.value)
        if (claudeJson && CONVERSATION_KEYS.has(name)) {
          edits.push({ at: v.offset, len: v.length, text: JSON.stringify(tr('[cronologia delle chat: non si legge]', '[chat history: not readable]')) })
          continue
        }
        if (sensitive(name) && (v.type === 'object' || v.type === 'array')) {
          strings(v)
          continue
        }
        walk(v, name, CONTAINERS.has(name.toLowerCase()) || (container && v.type !== 'object'))
      }
      return
    }
    if (n.type === 'array') for (const c of n.children ?? []) walk(c, key, container)
  }
  walk(root, '', false)
  // Le altre stringhe: gli stessi valori ripetuti altrove e i formati noti di token, valore per valore (il JSON resta valido).
  const values = [...new Set(edits.flatMap((e) => (e.value && e.value.length >= 4 ? [e.value] : [])))].sort((a, b) => b.length - a.length)
  for (const e of edits) done.add(e.at)
  const rest = (n: JsonNode) => {
    if (n.type === 'string' && typeof n.value === 'string' && !done.has(n.offset)) {
      const m = maskSecrets(n.value, values)
      if (m !== n.value) edits.push({ at: n.offset, len: n.length, text: JSON.stringify(m) })
    }
    for (const c of n.children ?? []) if (!done.has(c.offset)) rest(c)
  }
  rest(root)
  let out = text.slice(bom)
  for (const e of edits.sort((a, b) => b.at - a.at)) out = out.slice(0, e.at) + e.text + out.slice(e.at + e.len)
  return text.slice(0, bom) + out
}

/** Vero se il testo ha valori che l'agente vede mascherati: riscriverlo intero li cancellerebbe. */
export function hasSecrets(text: string, format: DocFormat | undefined, opts: { claudeJson?: boolean } = {}): boolean {
  return maskConfigText(text, format, opts) !== text
}

/** Un valore mascherato come nel file (contano le chiavi del percorso): per leggi_file con chiave. */
export function maskValue(value: unknown, keyPath: string[]): unknown {
  const values = secretStrings(keyPath.reduceRight<unknown>((v, k) => ({ [k]: v }), value))
  const mask = (v: unknown): unknown => {
    if (typeof v === 'string') return values.includes(v) ? MASK : maskSecrets(v, values)
    if (Array.isArray(v)) return v.map(mask)
    if (plainObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, CONVERSATION_KEYS.has(k) ? tr('[non si legge]', '[not readable]') : mask(x)]))
    return v
  }
  return mask(value)
}

// ---------------- Lettura per l'agente ----------------

const READ_LIMIT = 20_000
const LIST_LIMIT = 200

export interface ConfigRead {
  percorso: string
  [k: string]: unknown
}

/** Le cartelle da cui partire, quando l'agente non dà un percorso. */
export async function configRoots(scope: ConfigScope): Promise<Record<string, unknown>> {
  const ex = async (p: string) => !!(await fs.stat(p).catch(() => undefined))
  const projects: Record<string, string[]> = {}
  for (const p of scope.projects) {
    const found: string[] = []
    for (const x of [...PROJECT_DIRS, ...PROJECT_FILES]) if (await ex(path.join(p, x))) found.push(x)
    if (found.length) projects[p] = found
  }
  return {
    utente: {
      claude: scope.claudeHome,
      claudeJson: scope.claudeJson,
      codex: scope.codexHome,
      agents: scope.agentsHome
    },
    profiliOrca: scope.orcaHomes,
    progetti: projects,
    nota: 'Configurazioni accessibili direttamente. Per altri file di testo dei progetti in panoramica, usa leggi_file sul percorso: si apre la richiesta di accesso. Segreti mascherati con ***. Fuori: chat, cronologie, log, credenziali e .git.'
  }
}

export async function readConfig(scope: ConfigScope, input: string, opts: { key?: string[]; fromLine?: number } = {}): Promise<ConfigRead> {
  const p = await checkConfigPath(scope, input, 'list')
  const st = await fs.stat(p.real).catch(() => undefined)
  if (!st) throw new ConfigPathError(tr(`${input} non esiste`, `${input} does not exist`))
  if (st.isDirectory()) return listDir(scope, p)
  if (!st.isFile() || !(p.repo ? repoText(p.real) : READ_EXT.has(path.extname(p.path).toLowerCase())))
    throw new ConfigPathError(tr(`${input}: formato non supportato`, `${input}: unsupported file type`))
  if (st.size > 5_000_000) throw new ConfigPathError(tr(`${input} è troppo grande (${Math.round(st.size / 1e6)} MB)`, `${input} is too large (${Math.round(st.size / 1e6)} MB)`))
  const buf = await fs.readFile(p.real)
  if (buf.includes(0)) throw new ConfigPathError(tr(`${input} non è un file di testo`, `${input} is not a text file`))
  const text = buf.toString('utf8')
  const claudeJson = normalize(p.path) === normalize(scope.claudeJson)
  const head = { percorso: p.path, ...(normalize(p.real) !== normalize(p.path) ? { percorsoReale: p.real } : {}), area: p.area, ...(p.readonly ? { solaLettura: true } : {}), ...(p.format ? { formato: p.format } : {}) }
  if (opts.key?.length) {
    if (!p.format) throw new ConfigPathError(tr('chiave: solo per file JSON, TOML, YAML e Markdown', 'chiave: only for JSON, TOML, YAML and Markdown files'))
    const doc = parseDoc(text, p.format)
    const v = getIn(doc, opts.key)
    if (claudeJson && opts.key.some((k) => CONVERSATION_KEYS.has(k))) return { ...head, chiave: opts.key, valore: tr('[cronologia delle chat: non si legge]', '[chat history: not readable]') }
    const masked = maskValue(v, opts.key)
    const json = v === undefined ? undefined : JSON.stringify(masked, null, 2)
    return { ...head, chiave: opts.key, ...(json === undefined ? { valore: null, nota: 'la chiave non c’è' } : json.length > READ_LIMIT ? { valore: json.slice(0, READ_LIMIT), troncato: json.length } : { valore: json }) }
  }
  const masked = maskConfigText(text, p.format, { claudeJson })
  const lines = masked.split(/\r?\n/)
  const from = Math.max(1, Math.min(opts.fromLine ?? 1, lines.length))
  let to = from - 1
  let size = 0
  while (to < lines.length && size + lines[to].length + 1 <= READ_LIMIT) size += lines[to++].length + 1
  if (to === from - 1) to = from
  const part = lines.slice(from - 1, to).join('\n')
  return {
    ...head,
    righe: lines.length,
    ...(from > 1 || to < lines.length ? { daRiga: from, aRiga: to } : {}),
    testo: part,
    ...(to < lines.length ? { continua: `daRiga ${to + 1}` } : {}),
    ...(masked !== text ? { segreti: 'alcuni valori sono mascherati con ***: non riscriverli, restano come sono' } : {})
  }
}

async function listDir(scope: ConfigScope, p: ConfigPath): Promise<ConfigRead> {
  const ents = await fs.readdir(p.real, { withFileTypes: true }).catch(() => [])
  const out: string[] = []
  let hidden = 0
  for (const e of ents.sort((a, b) => a.name.localeCompare(b.name))) {
    const child = path.join(p.path, e.name)
    const area = p.repo ? { root: p.repo, label: p.area, readonly: false } : areaOf(scope, child)
    if (!area || denied(area, p.repo ? path.join(p.real, e.name) : child) || (p.repo && e.isSymbolicLink())) {
      hidden++
      continue
    }
    const dir = e.isDirectory() || (e.isSymbolicLink() && !!(await fs.stat(path.join(p.real, e.name)).catch(() => undefined))?.isDirectory())
    out.push(dir ? `${e.name}/` : e.name)
  }
  return {
    percorso: p.path,
    area: p.area,
    ...(p.readonly ? { solaLettura: true } : {}),
    voci: out.slice(0, LIST_LIMIT),
    ...(out.length > LIST_LIMIT ? { altre: out.length - LIST_LIMIT } : {}),
    ...(hidden ? { nascoste: tr(`${hidden} (chat, cronologie, log o credenziali)`, `${hidden} (chats, histories, logs or credentials)`) } : {})
  }
}
