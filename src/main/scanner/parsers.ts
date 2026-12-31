import path from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { parse as parseYaml } from 'yaml'
import type { Instance, McpServerDef } from '@shared/types'
import { tr } from '@shared/i18n'
import { expandHome, readText, sha256, stableStringify } from '../core/fsutil'

// ---------------- Skill: frontmatter YAML ----------------

export interface Frontmatter {
  name?: string
  description?: string
  raw: string
  body: string
  restricted?: boolean
}

export function parseFrontmatter(text: string): Frontmatter {
  const t = text.replace(/^﻿/, '')
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(t)
  if (!m) return { raw: '', body: t }
  let data: Record<string, unknown> = {}
  let malformed = false
  try {
    data = (parseYaml(m[1]) as Record<string, unknown>) ?? {}
  } catch {
    malformed = true
    // Frontmatter malformato: si prova a estrarre name/description riga per riga.
    for (const line of m[1].split(/\r?\n/)) {
      const kv = /^(name|description):\s*(.*)$/.exec(line)
      if (kv) data[kv[1]] = kv[2].replace(/^["']|["']$/g, '')
    }
  }
  return {
    name: typeof data.name === 'string' ? data.name : undefined,
    description: typeof data.description === 'string' ? data.description : undefined,
    // Con `paths` Claude attiva la skill solo su certi file: un riferimento varrebbe ovunque.
    restricted: malformed || !!data['disable-model-invocation'] || data.paths !== undefined || /^(?:false|off|no|0)$/i.test(String(data['user-invocable'])),
    raw: m[0],
    body: t.slice(m[0].length)
  }
}

// ---------------- MCP: formato Claude (desktop config, ~/.claude.json, .mcp.json, plugin) ----------------

export interface ParsedMcp {
  name: string
  def: McpServerDef
  enabled: boolean
  disabledReason?: string
  /** Codex, voce senza command/url: eccezione a un server ereditato, con il valore di enabled ('partial' se manca). */
  override?: Instance['override']
  /** Claude: carica gli schemi del server all'avvio (true) o sempre su richiesta (false). */
  alwaysLoad?: boolean
}

function strRecord(v: unknown): Record<string, string> | undefined {
  if (!v || typeof v !== 'object') return undefined
  const out: Record<string, string> = {}
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) if (x !== undefined && x !== null) out[k] = String(x)
  return Object.keys(out).length ? out : undefined
}

export function claudeEntryToDef(name: string, e: Record<string, unknown>, vars: Record<string, string> = {}): McpServerDef {
  const sub = (s: string) => s.replace(/\$\{(CLAUDE_PLUGIN_ROOT|CLAUDE_PROJECT_DIR)\}/g, (_, k: string) => vars[k] ?? `\${${k}}`)
  const type = typeof e.type === 'string' ? e.type : undefined
  const url = typeof e.url === 'string' ? sub(e.url) : undefined
  const transport: McpServerDef['transport'] = type === 'sse' ? 'sse' : type === 'http' || type === 'streamable-http' || (url && !e.command) ? 'http' : 'stdio'
  return {
    name,
    transport,
    command: typeof e.command === 'string' ? sub(e.command) : undefined,
    args: Array.isArray(e.args) ? e.args.map((a) => sub(String(a))) : undefined,
    env: strRecord(e.env),
    cwd: typeof e.cwd === 'string' ? sub(e.cwd) : undefined,
    url,
    headers: strRecord(e.headers)
  }
}

/** Accetta sia `{ mcpServers: {...} }` sia la mappa diretta (alcuni plugin). */
export function parseClaudeMcpMap(json: unknown, vars: Record<string, string> = {}): ParsedMcp[] {
  if (!json || typeof json !== 'object') return []
  const root = json as Record<string, unknown>
  const map = (root.mcpServers && typeof root.mcpServers === 'object' ? root.mcpServers : root) as Record<string, unknown>
  const out: ParsedMcp[] = []
  for (const [name, v] of Object.entries(map)) {
    if (!v || typeof v !== 'object') continue
    const e = v as Record<string, unknown>
    if (!e.command && !e.url) continue
    const disabled = e.disabled === true || e.enabled === false
    out.push({ name, def: claudeEntryToDef(name, e, vars), enabled: !disabled, disabledReason: disabled ? tr('disabled nella config', 'disabled in the config') : undefined, ...(typeof e.alwaysLoad === 'boolean' && { alwaysLoad: e.alwaysLoad }) })
  }
  return out
}

// ---------------- Codex: config.toml ----------------

/**
 * OpenCode, `opencode.json(c)`: `mcp.<nome>` (forma 1, `enabled: false`) o `mcp.servers.<nome>` (forma 2, `disabled: true`),
 * anche insieme nello stesso file: con lo stesso nome vince la forma 2 (verificato con OpenCode 2.5.1 il 30/12/2026).
 * `type: local` con `command` array ed `environment`; `type: remote` con `url` e `headers`.
 */
export function parseOpenCodeMcp(json: unknown): ParsedMcp[] {
  const mcp = json && typeof json === 'object' ? (json as Record<string, unknown>).mcp : undefined
  if (!mcp || typeof mcp !== 'object') return []
  const m = mcp as Record<string, unknown>
  const { servers, ...flat } = m
  const nested = (servers && typeof servers === 'object' ? servers : {}) as Record<string, unknown>
  const out: ParsedMcp[] = []
  for (const [name, v] of Object.entries({ ...flat, ...nested })) {
    if (!v || typeof v !== 'object') continue
    const e = v as Record<string, unknown>
    const cmd = Array.isArray(e.command) ? e.command.map(String) : typeof e.command === 'string' ? [e.command] : []
    const url = typeof e.url === 'string' ? e.url : undefined
    if (!cmd.length && !url) continue
    const def: McpServerDef = url && e.type !== 'local'
      ? { name, transport: 'http', url, headers: strRecord(e.headers) }
      : { name, transport: 'stdio', command: cmd[0], args: cmd.length > 1 ? cmd.slice(1) : undefined, env: strRecord(e.environment ?? e.env) }
    const disabled = name in nested ? e.disabled === true : e.enabled === false
    out.push({ name, def, enabled: !disabled, disabledReason: disabled ? tr('spento nella config di OpenCode', 'disabled in the OpenCode config') : undefined })
  }
  return out
}

/**
 * `mcpServers` di Cursor, Copilot e Antigravity: la forma di Claude, con `type: local` (Copilot) e `serverUrl` (Antigravity) in più.
 * Solo `mcpServers`: senza quella chiave il file non è una mappa di server.
 * ignoreDisabled: Cursor non guarda `disabled` nel file (verificato con la CLI il 12/12/2026), spegne i server per progetto in mcp-disabled.json.
 * ignoreEnabled: Copilot spegne con `disabled: true`, ma avvia lo stesso un server con `enabled: false` (verificato con la CLI 1.0.129 il 31/12/2026).
 */
export function parseMcpServersFile(json: unknown, opts: { ignoreDisabled?: boolean; ignoreEnabled?: boolean } = {}): ParsedMcp[] {
  const servers = json && typeof json === 'object' ? (json as Record<string, unknown>).mcpServers : undefined
  if (!servers || typeof servers !== 'object') return []
  const map: Record<string, unknown> = {}
  for (const [name, v] of Object.entries(servers as Record<string, unknown>)) {
    if (!v || typeof v !== 'object') continue
    const e = { ...(v as Record<string, unknown>) }
    if (typeof e.serverUrl === 'string' && !e.url) e.url = e.serverUrl
    if (e.type === 'local' || e.type === 'stdio') delete e.type
    if (opts.ignoreDisabled) delete e.disabled
    if (opts.ignoreDisabled || opts.ignoreEnabled) delete e.enabled
    map[name] = e
  }
  return parseClaudeMcpMap({ mcpServers: map })
}

export interface CodexConfig {
  mcp: ParsedMcp[]
  plugins: { id: string; enabled: boolean; explicit: boolean }[]
  /** [[skills.config]] name/path -> enabled */
  skillToggles: { name?: string; path?: string; enabled: boolean }[]
  /** [skills.bundled] enabled: false spegne le skill incluse con Codex (skills/.system). */
  bundledSkills: boolean
  trustedProjects: string[]
  /** [marketplaces.<nome>]: da dove Codex prende i plugin che ha registrato l'utente. */
  marketplaces?: Record<string, { source_type?: unknown; source?: unknown; ref?: unknown }>
  parseError?: string
}

export function parseCodexToml(text: string): CodexConfig {
  const empty: CodexConfig = { mcp: [], plugins: [], skillToggles: [], bundledSkills: true, trustedProjects: [] }
  let doc: Record<string, unknown>
  try {
    doc = parseToml(text) as Record<string, unknown>
  } catch (e) {
    return { ...empty, parseError: (e as Error).message }
  }
  const mcp: ParsedMcp[] = []
  const servers = (doc.mcp_servers ?? {}) as Record<string, Record<string, unknown>>
  for (const [name, e] of Object.entries(servers)) {
    if (!e || typeof e !== 'object') continue
    const url = typeof e.url === 'string' ? e.url : undefined
    const def: McpServerDef = {
      name,
      transport: url && !e.command ? 'http' : 'stdio',
      command: typeof e.command === 'string' ? e.command : undefined,
      args: Array.isArray(e.args) ? e.args.map(String) : undefined,
      env: strRecord(e.env),
      envPassthrough: Array.isArray(e.env_vars) ? e.env_vars.map(String) : undefined,
      cwd: typeof e.cwd === 'string' ? e.cwd : undefined,
      url,
      headers: strRecord(e.http_headers),
      bearerTokenEnvVar: typeof e.bearer_token_env_var === 'string' ? e.bearer_token_env_var : undefined
    }
    // Voce senza command/url: override parziale di un server definito a un livello superiore.
    const partial = !def.command && !def.url
    const enabled = e.enabled !== false && !partial
    const override = !partial ? undefined : e.enabled === false ? 'off' : e.enabled === true ? 'on' : 'partial'
    const disabledReason =
      override === 'off' ? tr('override: disattiva il server ereditato', 'override: turns off the inherited server')
      : override === 'on' ? tr('override: attiva il server ereditato', 'override: turns on the inherited server')
      : override ? tr('override parziale (senza command/url)', 'partial override (no command/url)')
      : enabled ? undefined : 'enabled = false in config.toml'
    mcp.push({ name, def, enabled, disabledReason, override })
  }
  const plugins = Object.entries((doc.plugins ?? {}) as Record<string, Record<string, unknown>>).map(([id, p]) => ({
    id,
    enabled: p?.enabled !== false,
    explicit: typeof p?.enabled === 'boolean'
  }))
  const skillsTable = doc.skills as Record<string, unknown> | undefined
  const bundled = skillsTable?.bundled as Record<string, unknown> | undefined
  const bundledSkills = bundled?.enabled !== false
  const skillsCfg = (skillsTable?.config ?? []) as Record<string, unknown>[]
  const skillToggles = Array.isArray(skillsCfg)
    ? skillsCfg.map((s) => ({
        name: typeof s.name === 'string' ? s.name : undefined,
        path: typeof s.path === 'string' ? s.path : undefined,
        enabled: s.enabled !== false
      }))
    : []
  const trustedProjects = Object.entries((doc.projects ?? {}) as Record<string, Record<string, unknown>>)
    .filter(([, p]) => p?.trust_level === 'trusted')
    .map(([p]) => p)
  const marketplaces = Object.fromEntries(Object.entries((doc.marketplaces ?? {}) as Record<string, Record<string, unknown>>).filter(([, m]) => m && typeof m === 'object'))
  return { mcp, plugins, skillToggles, bundledSkills, trustedProjects, marketplaces }
}

// ---------------- Hash della configurazione MCP (cache del profiler, confronto fra app) ----------------

/** Identità funzionale del server: cambia se cambia qualcosa che influenza i tool esposti. */
export function mcpConfigHash(def: McpServerDef): string {
  return sha256(
    stableStringify({
      t: def.transport,
      c: def.command,
      a: def.args,
      e: def.env,
      p: def.envPassthrough,
      d: def.cwd,
      u: def.url,
      h: def.headers,
      b: def.bearerTokenEnvVar
    })
  ).slice(0, 32)
}

/** Confronto fra app: ignora env e header (spesso differiscono solo nei segreti). */
export function mcpShapeHash(def: McpServerDef): string {
  return sha256(stableStringify({ t: def.transport, c: def.command, a: def.args, u: def.url })).slice(0, 32)
}

// ---------------- Istruzioni: import @path stile Claude ----------------

const IMPORT_RE = /(?:^|\s)@((?:~[\\/]|\.{1,2}[\\/]|[A-Za-z]:[\\/]|\/)?[^\s`'"()<>]+)/g

/** Estrae gli import @path fuori dai blocchi di codice. */
export function findImports(text: string): string[] {
  const out: string[] = []
  let inFence = false
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const noInline = line.replace(/`[^`]*`/g, '')
    for (const m of noInline.matchAll(IMPORT_RE)) {
      const p = m[1].replace(/[.,;:]+$/, '')
      // Esclude menzioni (@utente, @scope/pacchetto senza estensione né separatore iniziale).
      if (!/[\\/]/.test(p) && !/\.\w+$/.test(p)) continue
      if (/^[\w-]+\/[\w.-]+$/.test(p) && !/\.\w+$/.test(p)) continue
      out.push(p)
    }
  }
  return out
}

export interface ResolvedInstructions {
  text: string
  imports: string[]
  missing: string[]
}

/** Risolve ricorsivamente gli import (max 5 livelli, come Claude Code), senza cicli. */
export async function resolveInstructions(file: string, home: string, depth = 0, seen = new Set<string>()): Promise<ResolvedInstructions> {
  const text = (await readText(file)) ?? ''
  const key = path.resolve(file).toLowerCase()
  seen.add(key)
  const res: ResolvedInstructions = { text, imports: [], missing: [] }
  if (depth >= 5) return res
  for (const imp of findImports(text)) {
    const abs = path.resolve(path.dirname(file), expandHome(imp, home))
    if (seen.has(abs.toLowerCase())) continue
    const sub = await readText(abs)
    if (sub === undefined) {
      res.missing.push(imp)
      continue
    }
    const r = await resolveInstructions(abs, home, depth + 1, seen)
    res.imports.push(abs, ...r.imports)
    res.missing.push(...r.missing)
    res.text += `\n\n${r.text}`
  }
  return res
}
