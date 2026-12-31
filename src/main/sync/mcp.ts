import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml'
import YAML from 'yaml'
import { tr } from '@shared/i18n'
import { TARGET_APP_NAMES, targetApp, type McpTargetId, type McpToolAppId, type TargetAppId } from '@shared/types'
import { editServer, readServers } from './openCodeFile'
import { editMcpServer, readMcpServers } from './serversFile'
import { HEADER, headerKeys } from './tomlKeys'

/**
 * Definizione neutra di un server MCP, salvata nell'archivio (mcp/<nome>.yaml).
 * I segreti non ci sono mai: solo nomi di variabili d'ambiente, che Claude espande con ${VAR}
 * Codex legge con env_vars / bearer_token_env_var / env_http_headers e OpenCode con {env:VAR}.
 */
export interface McpDef {
  transport: 'stdio' | 'http' | 'sse'
  command?: string
  args?: string[]
  cwd?: string
  /** Valori letterali non segreti, oppure riferimenti ${VAR}. */
  env?: Record<string, string>
  /** Variabili passate così come sono dall'ambiente (stesso nome). */
  envVars?: string[]
  url?: string
  headers?: Record<string, string>
  /** Authorization: Bearer ${VAR} */
  bearerTokenEnvVar?: string
  /** Campi che solo Claude capisce (es. oauth, headersHelper). */
  claude?: Record<string, unknown>
  /** Campi che solo Codex capisce (es. startup_timeout_sec, enabled_tools). */
  codex?: Record<string, unknown>
  /** Campi che solo OpenCode capisce (es. timeout, protocol), nella forma mcp.servers. */
  opencode?: Record<string, unknown>
  /** Campi che solo Cursor capisce. */
  cursor?: Record<string, unknown>
  /** Campi che solo GitHub Copilot capisce (es. tools, timeout). */
  copilot?: Record<string, unknown>
}

type Json = Record<string, unknown>
const EXTRAS: TargetAppId[] = ['claude', 'codex', 'opencode', 'cursor', 'copilot']

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const strMap = (v: unknown): Record<string, string> | undefined => {
  if (!isObj(v)) return undefined
  const out: Record<string, string> = {}
  for (const [k, x] of Object.entries(v)) out[k] = String(x)
  return out
}
const strList = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.map(String) : undefined)
const VAR_ONLY = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/
const BEARER_VAR = /^Bearer \$\{([A-Za-z_][A-Za-z0-9_]*)\}$/

/** Toglie campi vuoti e ordina le chiavi: due definizioni equivalenti producono lo stesso testo. */
export function normalizeDef(d: McpDef): McpDef {
  const out: Json = {}
  const put = (k: string, v: unknown) => {
    if (v === undefined || v === null || v === '') return
    if (Array.isArray(v) && !v.length) return
    if (isObj(v) && !Object.keys(v).length) return
    out[k] = v
  }
  put('transport', d.transport)
  put('command', d.command)
  put('args', d.args)
  put('cwd', d.cwd)
  put('env', d.env)
  put('envVars', d.envVars ? [...new Set(d.envVars)].sort() : undefined)
  put('url', d.url)
  put('headers', d.headers)
  put('bearerTokenEnvVar', d.bearerTokenEnvVar)
  for (const k of EXTRAS) put(k, d[k])
  return out as unknown as McpDef
}

export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  if (isObj(v))
    return `{${Object.keys(v)
      .sort()
      .filter((k) => v[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
      .join(',')}}`
  return JSON.stringify(v)
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16)

/** Parte della definizione che conta per una destinazione: gli extra dell'altra app non la riguardano. */
export function viewFor(d: McpDef, t: McpTargetId | 'core'): McpDef {
  const n = normalizeDef(d)
  const core = { ...n }
  for (const k of EXTRAS) delete core[k]
  if (t === 'core') return core
  const app = targetApp(t)
  return normalizeDef({ ...core, ...(t === 'mcp-claude' ? { cwd: undefined } : {}), [app]: n[app] })
}

/** Gli extra di ciascuna app, cioè i campi della definizione che le altre non capiscono. */
export const extrasOf = (d: McpDef | undefined): Partial<Pick<McpDef, TargetAppId>> => Object.fromEntries(EXTRAS.flatMap((k) => (d?.[k] ? [[k, d[k]]] : [])))

export const defHash = (d: McpDef): string => sha(canonical(normalizeDef(d)))
export const viewHash = (d: McpDef, t: McpTargetId | 'core'): string => sha(canonical(viewFor(d, t)))

// ---------------- Claude (~/.claude.json, mcpServers) ----------------

const CLAUDE_CORE = new Set(['type', 'command', 'args', 'env', 'url', 'headers'])

export function fromClaude(e: Json): McpDef {
  const type = typeof e.type === 'string' ? e.type : e.url ? 'http' : 'stdio'
  const d: McpDef = { transport: type === 'sse' ? 'sse' : type === 'http' || type === 'streamable-http' ? 'http' : 'stdio' }
  if (d.transport === 'stdio') {
    d.command = e.command === undefined ? undefined : String(e.command)
    d.args = strList(e.args)
    const env = strMap(e.env) ?? {}
    for (const [k, v] of Object.entries(env)) {
      const m = VAR_ONLY.exec(v)
      if (m && m[1] === k) (d.envVars ??= []).push(k)
      else (d.env ??= {})[k] = v
    }
  } else {
    d.url = e.url === undefined ? undefined : String(e.url)
    for (const [k, v] of Object.entries(strMap(e.headers) ?? {})) {
      const m = k.toLowerCase() === 'authorization' ? BEARER_VAR.exec(v) : null
      if (m) d.bearerTokenEnvVar = m[1]
      else (d.headers ??= {})[k] = v
    }
  }
  const extra = Object.fromEntries(Object.entries(e).filter(([k]) => !CLAUDE_CORE.has(k)))
  if (Object.keys(extra).length) d.claude = extra
  return normalizeDef(d)
}

export function toClaude(d: McpDef): Json {
  const out: Json = {}
  if (d.transport === 'stdio') {
    out.type = 'stdio'
    out.command = d.command ?? ''
    out.args = d.args ?? []
    const env: Record<string, string> = { ...(d.env ?? {}) }
    for (const v of d.envVars ?? []) env[v] = `\${${v}}`
    out.env = env
  } else {
    out.type = d.transport
    out.url = d.url ?? ''
    const headers: Record<string, string> = { ...(d.headers ?? {}) }
    if (d.bearerTokenEnvVar) headers.Authorization = `Bearer \${${d.bearerTokenEnvVar}}`
    if (Object.keys(headers).length) out.headers = headers
  }
  return { ...out, ...(d.claude ?? {}) }
}

// ---------------- Codex (~/.codex/config.toml, [mcp_servers.<nome>]) ----------------

const CODEX_CORE = new Set(['command', 'args', 'cwd', 'env', 'env_vars', 'url', 'bearer_token_env_var', 'http_headers', 'env_http_headers'])

export function fromCodex(e: Json): McpDef {
  const d: McpDef = { transport: e.url !== undefined ? 'http' : 'stdio' }
  if (d.transport === 'stdio') {
    d.command = e.command === undefined ? undefined : String(e.command)
    d.args = strList(e.args)
    d.cwd = e.cwd === undefined ? undefined : String(e.cwd)
    d.env = strMap(e.env)
    d.envVars = strList(e.env_vars)
  } else {
    d.url = String(e.url)
    d.bearerTokenEnvVar = e.bearer_token_env_var === undefined ? undefined : String(e.bearer_token_env_var)
    d.headers = strMap(e.http_headers)
    for (const [h, v] of Object.entries(strMap(e.env_http_headers) ?? {})) (d.headers ??= {})[h] = `\${${v}}`
  }
  const extra = Object.fromEntries(Object.entries(e).filter(([k]) => !CODEX_CORE.has(k)))
  if (Object.keys(extra).length) d.codex = extra
  return normalizeDef(d)
}

export function toCodex(d: McpDef): Json {
  const out: Json = {}
  if (d.transport === 'stdio') {
    out.command = d.command ?? ''
    if (d.args?.length) out.args = d.args
    if (d.cwd) out.cwd = d.cwd
    const env: Record<string, string> = {}
    const vars = [...(d.envVars ?? [])]
    for (const [k, v] of Object.entries(d.env ?? {})) {
      const m = VAR_ONLY.exec(v)
      if (m && m[1] === k) vars.push(k)
      else env[k] = v
    }
    if (vars.length) out.env_vars = [...new Set(vars)]
    if (Object.keys(env).length) out.env = env
  } else {
    out.url = d.url ?? ''
    if (d.bearerTokenEnvVar) out.bearer_token_env_var = d.bearerTokenEnvVar
    const lit: Record<string, string> = {}
    const fromEnv: Record<string, string> = {}
    for (const [h, v] of Object.entries(d.headers ?? {})) {
      const m = VAR_ONLY.exec(v)
      if (m) fromEnv[h] = m[1]
      else lit[h] = v
    }
    if (Object.keys(lit).length) out.http_headers = lit
    if (Object.keys(fromEnv).length) out.env_http_headers = fromEnv
  }
  return { ...out, ...(d.codex ?? {}) }
}

// ---------------- OpenCode (~/.config/opencode/opencode.json, mcp.servers.<nome>) ----------------

const OPENCODE_CORE = new Set(['type', 'command', 'cwd', 'environment', 'url', 'headers'])
/** I riferimenti che OpenCode espande nel testo dei valori: {env:NOME} e {file:percorso}. */
const OPENCODE_REF = /\{(env|file):/

/** Applica f a ogni testo di una voce, anche dentro liste e tabelle. */
const mapText = (v: unknown, f: (s: string) => string): unknown =>
  typeof v === 'string' ? f(v) : Array.isArray(v) ? v.map((x) => mapText(x, f)) : isObj(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapText(x, f)])) : v

/** Voce nella forma di mcp.servers (openCodeFile.ts la scrive anche nella forma di prima). */
export function fromOpenCode(e: Json): McpDef {
  const core = Object.fromEntries(Object.entries(e).filter(([k]) => OPENCODE_CORE.has(k)))
  const t = mapText(core, (s) => s.replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, '${$1}')) as Json
  const command = strList(t.command) ?? []
  // Dopo i riferimenti alle variabili, comando e header hanno la stessa forma di Claude.
  const d = fromClaude(t.url !== undefined ? { type: 'http', url: t.url, headers: t.headers } : { type: 'stdio', command: command[0], args: command.slice(1), env: t.environment })
  if (d.transport === 'stdio' && t.cwd !== undefined) d.cwd = String(t.cwd)
  const extra = Object.fromEntries(Object.entries(e).filter(([k]) => !OPENCODE_CORE.has(k)))
  if (Object.keys(extra).length) d.opencode = extra
  return normalizeDef(d)
}

export function toOpenCode(d: McpDef): Json {
  const c = toClaude({ ...d, claude: undefined })
  const out: Json = d.transport === 'stdio' ? { type: 'local', command: [c.command, ...(c.args as string[])] } : { type: 'remote', url: c.url }
  if (d.transport === 'stdio' && d.cwd) out.cwd = d.cwd
  const vars = d.transport === 'stdio' ? c.env : c.headers
  if (isObj(vars) && Object.keys(vars).length) out[d.transport === 'stdio' ? 'environment' : 'headers'] = vars
  const refs = mapText(out, (s) => s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, '{env:$1}')) as Json
  return { ...refs, ...(d.opencode ?? {}) }
}

/** Testi di comando, cartella, variabili, URL e header: la parte comune a tutte le app. */
const coreTexts = (d: McpDef): string[] => [d.command, d.cwd, d.url, ...(d.args ?? []), ...Object.values(d.env ?? {}), ...Object.values(d.headers ?? {})].filter((x): x is string => !!x)

/** Una voce di OpenCode che non si può portare nell'archivio senza cambiarne il senso ({file:…}, ${…} letterale, campi malformati). */
export function openCodeOnly(e: Json): boolean {
  const full = Object.fromEntries(Object.entries(e).filter(([, v]) => !(isObj(v) && !Object.keys(v).length)))
  const d = fromOpenCode(full)
  return canonical(toOpenCode(d)) !== canonical(full) || coreTexts(d).some((s) => OPENCODE_REF.test(s))
}

// ---------------- Cursor (~/.cursor/mcp.json) e GitHub Copilot (~/.copilot/mcp-config.json), mcpServers.<nome> ----------------

/**
 * La forma di Claude con in più cwd. Verificato il 31/12/2026 con Cursor CLI 2026.12.23 e Copilot CLI 1.0.129:
 * - Cursor espande ${env:NOME} (e ${NOME}), passa ai server solo le variabili di sistema e quelle in `env`, e non ha un interruttore nel file;
 * - Copilot espande ${NOME} (e $NOME) e vuole `tools`, che per default è ["*"].
 */
type ServersApp = 'cursor' | 'copilot'
const SERVER_CORE = new Set(['type', 'command', 'args', 'cwd', 'env', 'url', 'headers'])
const isCore = ([k]: [string, unknown]) => SERVER_CORE.has(k)

const fromServers = (app: ServersApp) => (e: Json): McpDef => {
  const all = Object.entries(e)
  const core = Object.fromEntries(all.filter(isCore))
  const { cwd, ...rest } = (app === 'cursor' ? mapText(core, (s) => s.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, '${$1}')) : core) as Json
  const d = fromClaude(rest)
  if (d.transport === 'stdio' && cwd !== undefined) d.cwd = String(cwd)
  return normalizeDef({ ...d, [app]: Object.fromEntries(all.filter((x) => !isCore(x) && !(app === 'copilot' && x[0] === 'tools' && canonical(x[1]) === '["*"]'))) })
}

const toServers = (app: ServersApp) => (d: McpDef): Json => {
  const e = noEmpty(toClaude({ ...d, claude: undefined }))
  if (d.transport === 'stdio' && d.cwd) e.cwd = d.cwd
  if (app === 'copilot') return { ...e, tools: ['*'], ...(d.copilot ?? {}) }
  if (d.transport !== 'sse') delete e.type
  return { ...(mapText(e, (s) => s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, '${env:$1}')) as Json), ...(d.cursor ?? {}) }
}
export const [fromCursor, toCursor, fromCopilot, toCopilot] = [fromServers('cursor'), toServers('cursor'), fromServers('copilot'), toServers('copilot')]

const noEmpty = (e: Json): Json => Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined && !(Array.isArray(v) && !v.length) && !(isObj(v) && !Object.keys(v).length)))

/** Quello che solo quell'app espande: per le altre è testo, o il nome di un'altra variabile. */
const OWN_REF: Record<ServersApp, RegExp> = { cursor: /\$\{(env:|userHome\}|workspaceFolder|pathSeparator\}|\/\})/, copilot: /\$[A-Za-z_]/ }

/** Il tipo di una voce come lo scriviamo noi: Cursor lo lascia implicito tranne per SSE, Copilot lo ha sempre. */
function plainType(app: ServersApp, e: Json): unknown {
  const copilot = app === 'copilot'
  if (e.command !== undefined) return e.type === undefined || e.type === 'stdio' || (copilot && e.type === 'local') ? (copilot ? 'stdio' : undefined) : e.type
  if (e.type === 'sse') return 'sse'
  return !copilot ? undefined : e.type === undefined || e.type === 'streamable-http' ? 'http' : e.type
}

function serversOnly(app: ServersApp, e: Json): boolean {
  const d = fromServers(app)(e)
  const plain = noEmpty({ ...e, type: plainType(app, e), ...(app === 'copilot' ? { tools: e.tools ?? ['*'] } : {}) })
  // In Cursor ${NOME} e ${env:NOME} sono la stessa cosa.
  const refs = app === 'cursor' ? mapText(plain, (s) => s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, '${env:$1}')) : plain
  return (e.command !== undefined && e.url !== undefined) || canonical(noEmpty(toServers(app)(d))) !== canonical(refs) || coreTexts(d).some((s) => OWN_REF[app].test(s))
}

/** Una voce che non si può portare nell'archivio senza cambiarne il senso per le altre app. */
export const onlyThere = (t: McpTargetId, e: Json): boolean => (t === 'mcp-opencode' ? openCodeOnly(e) : t === 'mcp-cursor' ? serversOnly('cursor', e) : t === 'mcp-copilot' ? serversOnly('copilot', e) : false)

/** Una voce dice già quello che dice la definizione, per quella destinazione. */
export function sameEntry(t: McpTargetId, e: Json, d: McpDef): boolean {
  if (viewHash(fromTarget(t, e), t) !== viewHash(d, t)) return false
  // Per esempio ${X} scritto in opencode.json sembra uguale al riferimento dell'archivio, ma OpenCode non lo espande.
  return !onlyThere(t, e) || canonical(e) === canonical(toTarget(t, d))
}

/** Le app che accettano il trasporto SSE. */
export const hasSse = (t: McpTargetId): boolean => t === 'mcp-claude' || t === 'mcp-cursor' || t === 'mcp-copilot'

/** I campi di Claude senza cui il server non si autentica: negli altri strumenti non passano. */
const claudeOnlyFields = (d: McpDef, app: McpToolAppId): string[] =>
  ['headersHelper', 'oauth'].filter((k) => d.claude?.[k] !== undefined && d[app]?.[k] === undefined).map((k) => tr(`il campo ${k} di Claude non passa a ${TARGET_APP_NAMES[app]}`, `Claude's ${k} field does not carry over to ${TARGET_APP_NAMES[app]}`))

/** Motivi per cui una definizione non si traduce fedelmente in una destinazione. */
export function unsupported(d: McpDef, t: McpTargetId): string[] {
  const out: string[] = []
  if (t === 'mcp-codex') {
    if (d.transport === 'sse') out.push(tr('Codex non supporta il trasporto SSE', 'Codex does not support the SSE transport'))
    for (const [k, v] of Object.entries(d.env ?? {})) if (/\$\{/.test(v) && !(VAR_ONLY.exec(v)?.[1] === k)) out.push(tr(`Codex non espande \${…} nella variabile ${k}`, `Codex does not expand \${…} in the variable ${k}`))
    for (const [h, v] of Object.entries(d.headers ?? {})) if (/\$\{/.test(v) && !VAR_ONLY.test(v)) out.push(tr(`Codex non espande \${…} nell'header ${h}`, `Codex does not expand \${…} in the header ${h}`))
    if ([d.command, d.url, ...(d.args ?? [])].some((x) => x && /\$\{/.test(x))) out.push(tr('Codex non espande ${…} in comando, argomenti o URL', 'Codex does not expand ${…} in the command, arguments or URL'))
  } else if (t === 'mcp-opencode') {
    if (d.transport === 'sse') out.push(tr('OpenCode non supporta il trasporto SSE', 'OpenCode does not support the SSE transport'))
    if (coreTexts(d).some((s) => /\$\{/.test(s.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, '')))) out.push(tr('OpenCode espande solo {env:NOME}: ${VAR:-valore} e simili resterebbero testo', 'OpenCode only expands {env:NAME}: ${VAR:-value} and similar would stay as text'))
    if (coreTexts(d).some((s) => OPENCODE_REF.test(s))) out.push(tr('OpenCode espanderebbe {env:…} o {file:…}, che per le altre app sono testo', 'OpenCode would expand {env:…} or {file:…}, which are plain text for the other apps'))
    out.push(...claudeOnlyFields(d, 'opencode'))
  } else if (t === 'mcp-cursor') {
    if (coreTexts(d).some((s) => OWN_REF.cursor.test(s))) out.push(tr('Cursor espanderebbe ${env:…}, ${userHome} e simili, che per le altre app sono testo', 'Cursor would expand ${env:…}, ${userHome} and similar, which are plain text for the other apps'))
    if (d.cwd) out.push(tr("L'editor di Cursor può ignorare la cartella di lavoro (cwd): la usa la CLI", "Cursor's editor may ignore the working folder (cwd): the CLI uses it"))
    out.push(...claudeOnlyFields(d, 'cursor'))
  } else if (t === 'mcp-copilot') {
    if (d.url && !/^https?:\/\/[^/?#$]+([/?#]|$)/i.test(d.url)) out.push(tr("Copilot salta un server con una variabile nell'host o nella porta dell'URL", 'Copilot skips a server with a variable in the host or port of the URL'))
    if (coreTexts(d).some((s) => OWN_REF.copilot.test(s))) out.push(tr('Copilot espanderebbe anche $NOME, che per le altre app è testo', 'Copilot would also expand $NAME, which is plain text for the other apps'))
    out.push(...claudeOnlyFields(d, 'copilot'))
  } else if (d.cwd) {
    out.push(tr('Claude non ha una cartella di lavoro (cwd) per i server MCP', 'Claude has no working folder (cwd) for MCP servers'))
  }
  return out
}

/** Valori che sembrano segreti scritti in chiaro: non devono entrare nell'archivio. */
export function literalSecrets(d: McpDef): string[] {
  const out: string[] = []
  const SECRET_KEY = /(token|secret|passw|api[_-]?key|apikey|auth|credential|cookie|private[_-]?key)/i
  const literal = (v: string) => v.length >= 8 && !/\$\{|\{(env|file):/.test(v)
  for (const [k, v] of Object.entries(d.env ?? {})) if (SECRET_KEY.test(k) && literal(v)) out.push(tr(`variabile ${k}`, `variable ${k}`))
  for (const [k, v] of Object.entries(d.headers ?? {})) if (SECRET_KEY.test(k) && literal(v)) out.push(`header ${k}`)
  if (d.url && /[?&](api[_-]?key|key|token|secret|access_token)=[^&$]{8,}/i.test(d.url)) out.push(tr("parametro nell'URL", 'URL parameter'))
  const walk = (o: unknown, where: string) => {
    if (!isObj(o)) return
    for (const [k, v] of Object.entries(o)) {
      if (typeof v === 'string' && SECRET_KEY.test(k) && !/_env_var$|EnvVar$|_var$|_url$/i.test(k) && literal(v)) out.push(`${where}.${k}`)
      else walk(v, `${where}.${k}`)
    }
  }
  for (const k of EXTRAS) walk(d[k], k)
  return out
}

// ---------------- Archivio ----------------

const defHeader = (): string =>
  tr(
    `# Server MCP gestito da PolyContext. Nessun segreto qui: solo nomi di variabili d'ambiente.
# claude: / codex: / opencode: / cursor: / copilot: contengono i campi che solo quell'app capisce.
`,
    `# MCP server managed by PolyContext. No secrets here: only environment variable names.
# claude: / codex: / opencode: / cursor: / copilot: hold the fields that only that app understands.
`
  )

export function mcpFile(root: string, name: string): string {
  return path.join(root, 'mcp', `${name}.yaml`)
}

export async function readDef(file: string): Promise<McpDef | undefined> {
  try {
    const raw = YAML.parse(await fs.readFile(file, 'utf8')) as McpDef | null
    if (!raw || !raw.transport) throw new Error(tr('manca "transport"', '"transport" is missing'))
    return normalizeDef(raw)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error(tr(`${path.basename(file)} non leggibile: ${(e as Error).message}`, `${path.basename(file)} is not readable: ${(e as Error).message}`))
  }
}

export async function writeDef(file: string, d: McpDef): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, defHeader() + YAML.stringify(normalizeDef(d)))
}

// ---------------- Lettura delle configurazioni delle app ----------------

export interface ClaudeServers {
  user: Record<string, Json>
  /** Server definiti per un singolo progetto (chiave: percorso del progetto). */
  projects: Record<string, Record<string, Json>>
}

export async function readClaudeServers(file: string): Promise<ClaudeServers | undefined> {
  let raw: string
  try {
    raw = await fs.readFile(file, 'utf8')
  } catch {
    return undefined
  }
  const j = JSON.parse(raw) as Json
  const user = isObj(j.mcpServers) ? (j.mcpServers as Record<string, Json>) : {}
  const projects: ClaudeServers['projects'] = {}
  if (isObj(j.projects))
    for (const [p, v] of Object.entries(j.projects)) if (isObj(v) && isObj(v.mcpServers) && Object.keys(v.mcpServers).length) projects[p] = v.mcpServers as Record<string, Json>
  return { user, projects }
}

export async function readCodexServers(file: string): Promise<Record<string, Json> | undefined> {
  let raw: string
  try {
    raw = await fs.readFile(file, 'utf8')
  } catch {
    return undefined
  }
  const t = parseToml(raw) as Json
  return isObj(t.mcp_servers) ? (t.mcp_servers as Record<string, Json>) : {}
}

/** I server di un file JSON con commenti; undefined se il file non c'è. */
const readWith = (parse: (raw: string) => Record<string, Json>) => async (file: string): Promise<Record<string, Json> | undefined> => {
  const raw = await fs.readFile(file, 'utf8').catch(() => undefined)
  return raw === undefined ? undefined : parse(raw)
}
export const readOpenCodeServers = readWith(readServers)

export const readEntry = async (t: McpTargetId, file: string, name: string): Promise<Json | undefined> => (await FORMATS[t].read(file))?.[name]

// ---------------- Scrittura mirata di una sola voce ----------------

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Riscrive il file solo se nessun altro l'ha cambiato fra lettura e scrittura.
 * Claude riscrive ~/.claude.json di continuo: in caso di corsa si rilegge e si riprova.
 */
export async function rewrite(file: string, edit: (raw: string) => string): Promise<void> {
  for (let attempt = 0; attempt < 6; attempt++) {
    let raw = ''
    let before: { mtimeMs: number; size: number } | undefined
    try {
      const st = await fs.stat(file)
      before = { mtimeMs: st.mtimeMs, size: st.size }
      raw = await fs.readFile(file, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
    const next = edit(raw)
    if (next === raw) return
    const tmp = `${file}.polycontext-${process.pid}.tmp`
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(tmp, next)
    try {
      const now = before ? await fs.stat(file) : undefined
      if (before && now && (now.mtimeMs !== before.mtimeMs || now.size !== before.size)) {
        await fs.rm(tmp, { force: true })
        await delay(150 * (attempt + 1))
        continue
      }
      await fs.rename(tmp, file)
      return
    } catch (e) {
      await fs.rm(tmp, { force: true })
      const code = (e as NodeJS.ErrnoException).code
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') throw e
      await delay(150 * (attempt + 1))
    }
  }
  throw new Error(tr(`${path.basename(file)} cambia di continuo: riprova fra poco`, `${path.basename(file)} keeps changing: try again shortly`))
}

/** Imposta (o toglie, con entry undefined) mcpServers.<name> lasciando intatto il resto di ~/.claude.json. */
export function writeClaudeEntry(file: string, name: string, entry: Json | undefined): Promise<void> {
  return rewrite(file, (raw) => {
    const j = (raw.trim() ? JSON.parse(raw) : {}) as Json
    const servers = isObj(j.mcpServers) ? { ...(j.mcpServers as Json) } : {}
    if (entry === undefined) {
      if (!(name in servers)) return raw
      delete servers[name]
    } else {
      if (canonical(servers[name]) === canonical(entry)) return raw
      servers[name] = entry
    }
    j.mcpServers = servers
    return `${JSON.stringify(j, null, 2)}${raw.endsWith('\n') || !raw ? '\n' : ''}`
  })
}

/** Imposta (o toglie) un server nel file di uno strumento aggiuntivo: commenti, ordine e forma del file restano com'erano. */
const writeWith = (edit: (raw: string, name: string, entry: Json | undefined) => string) => async (file: string, name: string, entry: Json | undefined): Promise<void> => {
  // Un file collegato (dotfiles) si aggiorna dove sta davvero, senza sostituire il collegamento.
  const real = await fs.realpath(file).catch(() => file)
  return rewrite(real, (raw) => edit(raw, name, entry))
}

/**
 * Sostituisce in un file TOML solo la tabella [<k0>.<k1>] e le sue sottotabelle.
 * Commenti e formattazione del resto restano com'erano; il risultato viene riletto
 * e confrontato con l'originale per essere sicuri che sia cambiata solo quella tabella.
 */
export function replaceTomlTable(raw: string, tableKeys: [string, string], entry: Json | undefined): string {
  const [k0, name] = tableKeys
  const eol = raw.includes('\r\n') ? '\r\n' : '\n'
  const lines = raw.length ? raw.split(/\r?\n/) : []
  const kept: string[] = []
  let insertAt = -1
  let inBlock = false
  for (const line of lines) {
    const m = HEADER.exec(line)
    if (m) {
      const keys = headerKeys(m[2])
      inBlock = !!keys && keys[0] === k0 && keys[1] === name
      if (inBlock && insertAt < 0) insertAt = kept.length
    }
    if (!inBlock) kept.push(line)
  }
  let block: string[] = []
  if (entry !== undefined) {
    block = stringifyToml({ [k0]: { [name]: entry } })
      .trim()
      .split(/\r?\n/)
  }
  let out: string[]
  if (insertAt >= 0) {
    // Righe vuote finali del blocco tolto: le rimette una sola volta.
    const before = kept.slice(0, insertAt)
    const after = kept.slice(insertAt)
    out = block.length ? [...before, ...block, ...(after.length && after[0].trim() !== '' ? [''] : []), ...after] : [...before, ...after]
  } else {
    const trimmed = [...kept]
    while (trimmed.length && trimmed[trimmed.length - 1].trim() === '') trimmed.pop()
    out = block.length ? [...trimmed, ...(trimmed.length ? [''] : []), ...block, ''] : kept
  }
  const next = out.join(eol)
  verifyTomlEdit(raw, next, k0, name, entry)
  return next
}

function verifyTomlEdit(before: string, after: string, k0: string, name: string, entry: Json | undefined): void {
  const fail = () =>
    new Error(
      tr(
        `il file TOML ha una forma che PolyContext non modifica in sicurezza ([${k0}.${name}]): aggiornalo a mano`,
        `the TOML file has a shape PolyContext cannot edit safely ([${k0}.${name}]): update it by hand`
      )
    )
  let a: Json
  let b: Json
  try {
    a = (before.trim() ? parseToml(before) : {}) as Json
    b = parseToml(after) as Json
  } catch {
    throw fail()
  }
  const strip = (t: Json) => {
    const tables = isObj(t[k0]) ? { ...(t[k0] as Json) } : {}
    delete tables[name]
    return { ...t, [k0]: tables }
  }
  const got = isObj(b[k0]) ? (b[k0] as Json)[name] : undefined
  const okEntry = entry === undefined ? got === undefined : canonical(got) === canonical(entry)
  if (!okEntry || canonical(strip(a)) !== canonical(strip(b))) throw fail()
}

export function writeCodexEntry(file: string, name: string, entry: Json | undefined): Promise<void> {
  return writeTomlTable(file, ['mcp_servers', name], entry)
}

export async function readTomlTable(file: string, keys: [string, string]): Promise<Json | undefined> {
  let raw: string
  try {
    raw = await fs.readFile(file, 'utf8')
  } catch {
    return undefined
  }
  const t = raw.trim() ? (parseToml(raw) as Json) : {}
  const v = isObj(t[keys[0]]) ? (t[keys[0]] as Json)[keys[1]] : undefined
  return isObj(v) ? v : undefined
}

export function writeTomlTable(file: string, keys: [string, string], entry: Json | undefined): Promise<void> {
  return rewrite(file, (raw) => {
    const t = raw.trim() ? (parseToml(raw) as Json) : {}
    const cur = isObj(t[keys[0]]) ? (t[keys[0]] as Json)[keys[1]] : undefined
    if (canonical(cur) === canonical(entry)) return raw
    return replaceTomlTable(raw, keys, entry)
  })
}

// ---------------- Chiavi singole in un file JSON ----------------

const parseJsonText = (raw: string): Json => (raw.trim() ? (JSON.parse(raw.replace(/^\uFEFF/, '')) as Json) : {})

export async function readJsonPath(file: string, keyPath: string[]): Promise<unknown> {
  let raw: string
  try {
    raw = await fs.readFile(file, 'utf8')
  } catch {
    return undefined
  }
  let cur: unknown = parseJsonText(raw)
  for (const k of keyPath) {
    if (!isObj(cur)) return undefined
    cur = cur[k]
  }
  return cur
}

/** Imposta (o toglie, con value undefined) una sola chiave annidata, lasciando intatto il resto del file. */
export function writeJsonPath(file: string, keyPath: string[], value: unknown): Promise<void> {
  return rewrite(file, (raw) => {
    const j = parseJsonText(raw)
    let obj: Json = j
    for (const k of keyPath.slice(0, -1)) {
      if (!isObj(obj[k])) {
        if (value === undefined) return raw
        obj[k] = {}
      }
      obj = obj[k] as Json
    }
    const last = keyPath[keyPath.length - 1]
    if (canonical(obj[last]) === canonical(value)) return raw
    if (value === undefined) delete obj[last]
    else obj[last] = value
    return `${JSON.stringify(j, null, 2)}${raw.endsWith('\n') || !raw ? '\n' : ''}`
  })
}

// ---------------- Una destinazione, il suo file e la sua forma ----------------

interface Format {
  /** I server utente del file; undefined se il file non c'è. */
  read: (file: string) => Promise<Record<string, Json> | undefined>
  write: (file: string, name: string, entry: Json | undefined) => Promise<void>
  from: (e: Json) => McpDef
  to: (d: McpDef) => Json
}

const FORMATS: Record<McpTargetId, Format> = {
  'mcp-claude': { read: async (f) => (await readClaudeServers(f))?.user, write: writeClaudeEntry, from: fromClaude, to: toClaude },
  'mcp-codex': { read: readCodexServers, write: writeCodexEntry, from: fromCodex, to: toCodex },
  'mcp-opencode': { read: readOpenCodeServers, write: writeWith(editServer), from: fromOpenCode, to: toOpenCode },
  'mcp-cursor': { read: readWith(readMcpServers), write: writeWith(editMcpServer), from: fromCursor, to: toCursor },
  'mcp-copilot': { read: readWith(readMcpServers), write: writeWith(editMcpServer), from: fromCopilot, to: toCopilot }
}

export const readTargetServers = (t: McpTargetId, file: string): Promise<Record<string, Json> | undefined> => FORMATS[t].read(file)
export const writeEntry = (t: McpTargetId, file: string, name: string, entry: Json | undefined): Promise<void> => FORMATS[t].write(file, name, entry)
export const fromTarget = (t: McpTargetId, e: Json): McpDef => FORMATS[t].from(e)
export const toTarget = (t: McpTargetId, d: McpDef): Json => FORMATS[t].to(d)

/** Server interni di Codex (installati con l'app, es. node_repl): non si sincronizzano. */
export function isCodexInternal(e: Json, codexHome: string): boolean {
  const cmd = typeof e.command === 'string' ? e.command : ''
  if (!cmd) return false
  const norm = cmd.replace(/\//g, '\\').toLowerCase()
  return /\\windowsapps\\openai\.codex_/.test(norm) || /\/codex\.app\//i.test(cmd) || path.resolve(cmd).toLowerCase().startsWith(path.resolve(codexHome).toLowerCase() + path.sep)
}

/** Impronta di una voce così com'è nel file: serve a capire se è cambiata fra anteprima e applicazione. */
export const entryFp = (e: unknown): string => (e === undefined ? 'missing' : sha(canonical(e)))
