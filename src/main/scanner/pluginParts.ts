// Cosa caricano Claude Code e Codex dalla stessa cartella di un plugin, e se lo stesso plugin si può installare anche nell'altro agente.
// Solo letture di file: le regole dei due client sono confrontate con quelli veri in test/plugin-install-e2e.test.ts.
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'
import { fmtList, tr } from '@shared/i18n'
import { bundledPlugin } from '@shared/inventorySets'
import type { PluginContents, PluginSupport, ScopeAppId, TokenWeight } from '@shared/types'
import { exists, isDir, listDirs, normalize, readJson, readText, realPath, sha256, stableStringify } from '../core/fsutil'
import { addWeights, estimateWeight } from '../core/tokens'
import { parseClaudeMcpMap, parseFrontmatter, type CodexConfig, type ParsedMcp } from './parsers'

type Json = Record<string, unknown>
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v])
export const AGENT_NAME: Record<ScopeAppId, string> = { claude: 'Claude', codex: 'Codex' }

/** Gli eventi che Codex conosce (openai/codex rust-v0.180.0, codex-rs/hooks/src/lib.rs): gli altri li ignora. */
const CODEX_EVENTS = new Set(['PreModelRequest', 'PostModelRequest', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'PreCompact', 'PostCompact',
  'SessionStart', 'SessionEnd', 'UserPromptSubmit', 'SubagentStart', 'SubagentStop', 'Stop', 'Interrupt'])
/** Il formato comune, con il manifest nella radice: Codex accetta solo questa versione dello schema. */
const STANDARD = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'

export interface PluginHook {
  event: string
  matcher?: string
  /** Il comando, l'indirizzo o il testo per il modello che l'hook esegue: è di terzi, si mostra e basta. */
  run: string
}

/** Un comando o un agente: un file Markdown, o il testo scritto nel manifest. */
export interface PluginText {
  name: string
  file?: string
  text?: string
}

/** Le parti di un plugin per un agente, con i percorsi. Ciò che non è certo si aggiunge: chi installa può leggere qualcosa in più, mai in meno. */
export interface PluginParts {
  /** Il manifest è fatto per questo agente (o nel formato standard), non quello dell'altro. */
  declared: boolean
  version?: string
  /** Cartelle delle skill. */
  skills: string[]
  commands: PluginText[]
  agents: PluginText[]
  hooks: PluginHook[]
  /** helper: il comando che Claude esegue per avere gli header del server. */
  servers: (ParsedMcp & { helper?: string })[]
  /** Solo Claude: altre parti che avviano programmi (moduli degli hook, server LSP, monitor, workflow, eseguibili in bin/, pacchetti npm). */
  other: { name: string; run?: string }[]
  /** Solo Claude: gli altri plugin che installa con sé, come «nome» o «nome@marketplace». */
  dependencies: string[]
  /** Quello che porterebbe altro codice senza che si possa leggere prima, dipendenze comprese: Poly non lo installa. */
  unseen: string[]
  /** Le definizioni intere, solo per l'impronta: possono contenere segreti. */
  raw: unknown[]
}

/** Un percorso scritto nel manifest, solo se resta dentro il plugin. */
async function within(root: string, spec: unknown): Promise<string | undefined> {
  if (typeof spec !== 'string' || !/^\.(\/|$)/.test(spec) || spec.includes('\\') || spec.split('/').includes('..')) return undefined
  const full = path.resolve(root, spec)
  const rel = path.relative(await realPath(root), await realPath(full))
  return rel.startsWith('..') || path.isAbsolute(rel) ? undefined : full
}

/** Le cartelle con SKILL.md sotto quelle date. deep: anche nelle sottocartelle, come fa Codex con il formato di Claude. */
async function skillDirs(root: string, bases: string[], deep: boolean): Promise<string[]> {
  const out = new Map<string, string>()
  const visit = async (dir: string, depth: number): Promise<void> => {
    if (await exists(path.join(dir, 'SKILL.md'))) {
      const rel = path.relative(await realPath(root), await realPath(path.join(dir, 'SKILL.md')))
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) out.set(normalize(dir), dir)
      return
    }
    if (depth <= 0) return
    for (const sub of await listDirs(dir)) if (!path.basename(sub).startsWith('.')) await visit(sub, depth - 1)
  }
  for (const b of bases) await visit(b, deep ? 5 : 1)
  return [...out.values()]
}

/** Comandi e agenti: file, cartelle (anche le sottocartelle, che entrano nel nome) o, nei comandi di Claude, una mappa da nome a contenuto. */
async function texts(root: string, specs: unknown[], sep: string): Promise<PluginText[]> {
  const out = new Map<string, PluginText>()
  const add = (file: string, name: string) => out.set(normalize(file), { name: name.replace(/\.md$/i, ''), file })
  const visit = async (dir: string, prefix: string, depth: number): Promise<void> => {
    for (const f of await fs.readdir(dir, { withFileTypes: true }).catch(() => []))
      if (f.isFile() && /\.md$/i.test(f.name)) add(path.join(dir, f.name), prefix + f.name)
      else if (f.isDirectory() && depth && !f.name.startsWith('.')) await visit(path.join(dir, f.name), `${prefix}${f.name}${sep}`, depth - 1)
  }
  for (const spec of specs) {
    if (isObj(spec)) {
      for (const [name, v] of Object.entries(spec)) {
        const file = isObj(v) ? await within(root, v.source) : undefined
        out.set(`${name}:`, file ? { name, file } : { name, text: isObj(v) && typeof v.content === 'string' ? v.content : '' })
      }
      continue
    }
    const p = await within(root, spec)
    if (p && !/\.md$/i.test(p)) await visit(p, '', 4)
    else if (p && (await exists(p))) add(p, path.basename(p))
  }
  return [...out.values()]
}

/** Gli hook di una mappa evento → gruppi, con la definizione intera di ognuno. */
function hooksIn(events: unknown): (PluginHook & { def: unknown })[] {
  const out: (PluginHook & { def: unknown })[] = []
  for (const [event, groups] of Object.entries(isObj(events) ? events : {}))
    for (const g of list(groups)) {
      if (!isObj(g)) continue
      for (const h of list(g.hooks)) {
        if (!isObj(h)) continue
        const str = (...v: unknown[]) => v.filter((x) => typeof x === 'string' && x).join(' ')
        const run = [str(h.command, ...list(h.args)), str(h.commandWindows), str(h.url), str(h.prompt)].filter(Boolean).join(' · ')
        out.push({ event, ...(typeof g.matcher === 'string' && g.matcher ? { matcher: g.matcher } : {}), run: run || JSON.stringify(h), def: h })
      }
    }
  return out
}
const wrapped = (v: unknown): v is Json & { hooks: Json } => isObj(v) && isObj(v.hooks)

/**
 * Hook dichiarati nel manifest e nella cartella predefinita. In un file la mappa sta sotto «hooks». Scritta nel manifest, Claude la vuole
 * senza quell'involucro e la somma al file predefinito; Codex la vuole con l'involucro, al posto di quel file, e se non la riconosce
 * torna lì. Verificato con i due client: le forme miste, che Codex interpreta a modo suo, si mostrano tutte.
 */
async function hookMaps(root: string, app: ScopeAppId, specs: unknown[], fallback: boolean): Promise<{ events: unknown[]; modules: unknown[] }> {
  const std = ['./hooks/hooks.json']
  const paths = specs.filter((x) => typeof x === 'string')
  const inline = specs.filter(isObj)
  const strange = inline.some((x) => !wrapped(x))
  const mixed = !!paths.length && !!inline.length
  const useStd = app === 'claude' || (fallback && (!specs.length || strange || mixed))
  const files = (await fromManifest(root, [...(useStd ? std : []), ...paths])).filter(isObj)
  const own = app === 'claude' ? inline : inline.flatMap((x) => (wrapped(x) ? [x.hooks] : mixed || inline.some(wrapped) ? [x] : []))
  return { events: [...files.map((x) => x.hooks), ...own], modules: files.flatMap((x) => list(x.modules)) }
}

/** Un file indicato nel manifest, o il contenuto scritto direttamente lì. */
async function fromManifest(root: string, v: unknown): Promise<unknown[]> {
  const out: unknown[] = []
  for (const x of list(v)) {
    if (isObj(x)) out.push(x)
    else {
      const p = await within(root, x)
      const json = p && (await readJson(p))
      if (json) out.push(json)
    }
  }
  return out
}

/**
 * Cosa carica l'agente dalla cartella del plugin; undefined se non lo riconosce. entry: la voce del marketplace, che fa da
 * manifest quando il plugin non ne ha uno. vars: valori da mettere al posto di ${CLAUDE_PLUGIN_ROOT} nei server MCP.
 */
export async function pluginParts(root: string, app: ScopeAppId, entry?: Json, vars: Record<string, string> = {}): Promise<PluginParts | undefined> {
  const at = (d: string) => readJson<Json>(path.join(root, d, 'plugin.json'))
  let manifest: Json | undefined
  let declared = false
  let standard = false
  if (app === 'claude') {
    manifest = await at('.claude-plugin')
    declared = !!manifest
    if (!manifest && !entry) return undefined
  } else {
    const top = await at('.')
    standard = top?.$schema === STANDARD
    if (!standard && String(top?.$schema).startsWith('https://agent-plugins.org/schemas/')) return undefined
    manifest = standard ? top : undefined
    declared = standard
    if (!manifest) {
      manifest = await at('.codex-plugin')
      declared = !!manifest
    }
    manifest ??= (await at('.claude-plugin')) ?? (await at('.cursor-plugin')) ?? entry
    if (!manifest) return undefined
  }
  const claude = app === 'claude'
  // La voce del marketplace si aggiunge al manifest solo in Claude.
  const own = (k: string) => list(manifest?.[k])
  const extra = (k: string) => (claude && entry && manifest !== entry ? list(entry[k]) : [])
  const field = (k: string) => [...own(k), ...extra(k)]
  const inside = async (specs: unknown[]) => (await Promise.all(specs.map((s) => within(root, s)))).filter((x): x is string => !!x)
  const isRoot = (p: string) => normalize(p) === normalize(root)

  // Cartelle delle skill: in Claude si aggiungono a skills/, tranne quando il marketplace sceglie dalla sua radice; in Codex la sostituiscono.
  const listed = standard ? [] : await inside(field('skills'))
  const picked = claude && !!entry && list(entry.skills).length > 0 && ['.', './'].includes(String(entry.source))
  const chosen = listed.filter((p) => !isRoot(p))
  const bases = [...(claude ? !picked : !chosen.length) ? [path.join(root, 'skills')] : [], ...chosen]
  const skills = await skillDirs(root, bases, !claude && !standard)
  // La radice stessa è una skill se il manifest la elenca o se il plugin non ha altro posto per le skill.
  if (claude && (listed.some(isRoot) || (!listed.length && !(await isDir(path.join(root, 'skills'))))) && (await exists(path.join(root, 'SKILL.md')))) skills.push(root)

  // Comandi e agenti elencati nel manifest prendono il posto della cartella predefinita, in tutti e due.
  const instead = (k: string, dir: string) => [...(own(k).length ? own(k) : [dir]), ...extra(k)]

  const openai = isObj(manifest?.extensions) ? manifest.extensions['com.openai'] : undefined
  const maps = await hookMaps(root, app, [...field('hooks'), ...(standard && isObj(openai) ? list(openai.hooks) : [])], !standard)
  const hooks = maps.events.flatMap(hooksIn).filter((h) => claude || CODEX_EVENTS.has(h.event))

  // Server con lo stesso nome: in Claude vince l'ultimo dichiarato. In Codex il manifest sostituisce .mcp.json, tranne nelle forme che non riconosce.
  const declaredServers = field('mcpServers')
  const only = !claude && !standard && declaredServers.length > 0 && !Array.isArray(manifest?.mcpServers)
  const servers = new Map<string, PluginParts['servers'][number]>()
  const rawServers: Json = {}
  for (const json of await fromManifest(root, [...(only ? [] : ['./.mcp.json']), ...declaredServers])) {
    const map = isObj(json) && isObj(json.mcpServers) ? json.mcpServers : json
    for (const s of parseClaudeMcpMap(json, vars)) {
      if (!claude && servers.has(s.name)) continue
      const def = (map as Json)[s.name] as Json
      servers.set(s.name, { ...s, ...(claude && typeof def.headersHelper === 'string' ? { helper: def.headersHelper } : {}) })
      rawServers[s.name] = def
    }
  }
  const other = claude ? await otherParts(root, field, [...list(isObj(manifest?.experimental) && manifest.experimental.monitors), ...field('monitors')], maps.modules) : []
  const commands = claude || !standard ? await texts(root, instead('commands', './commands'), claude ? ':' : '-') : []
  const dependencies = claude ? field('dependencies').map((d) => String(isObj(d) ? [d.name, d.marketplace].filter(Boolean).join('@') : d)) : []
  const unseen = claude
    ? [...declaredServers.filter((x) => typeof x === 'string' && (/\.(mcpb|dxt)$/i.test(x) || /^\w+:/.test(x))).map((x) => tr(`il pacchetto MCP ${x}`, `the MCP bundle ${x}`)),
       ...dependencies.map((d) => tr(`il plugin ${d}`, `the plugin ${d}`))]
    : []

  return {
    declared,
    version: typeof manifest?.version === 'string' ? manifest.version : typeof entry?.version === 'string' ? entry.version : undefined,
    skills,
    // Codex, installando, trasforma i comandi in skill «source-command-…», tranne che nel formato comune. Le mappe non le legge.
    commands: claude ? commands : commands.filter((c) => c.file),
    agents: claude ? await texts(root, instead('agents', './agents'), ':') : [],
    hooks: hooks.map(({ def: _, ...h }) => h),
    servers: [...servers.values()],
    other,
    dependencies,
    unseen,
    raw: [hooks, rawServers, other, unseen]
  }
}

async function otherParts(root: string, field: (k: string) => unknown[], monitors: unknown[], modules: unknown[]): Promise<PluginParts['other']> {
  const out: PluginParts['other'] = []
  const line = (v: Json) => [v.command, ...list(v.args)].filter((x) => typeof x === 'string').join(' ')
  for (const m of modules) out.push({ name: tr('modulo degli hook', 'hooks module'), run: typeof m === 'string' ? m : JSON.stringify(m) })
  for (const json of await fromManifest(root, [...field('lspServers'), './.lsp.json'])) {
    const map = isObj(json) && isObj(json.lspServers) ? json.lspServers : (json as Json)
    for (const [n, def] of Object.entries(map)) if (isObj(def)) out.push({ name: `LSP ${n}`, run: line(def) })
  }
  for (const v of [...monitors, './monitors/monitors.json']) {
    const file = await within(root, v)
    for (const m of list(file ? await readJson(file) : v)) if (isObj(m)) out.push({ name: `monitor ${String(m.name ?? '?')}`, run: line(m) })
  }
  const files = async (dir: string) => (await fs.readdir(path.join(root, dir)).catch(() => [])).sort()
  for (const v of ['./workflows', ...field('workflows')]) {
    const p = await within(root, v)
    if (p && /\.\w+$/.test(p)) out.push({ name: `workflow ${path.basename(p)}` })
    else if (p) for (const f of await files(path.relative(root, p))) out.push({ name: `workflow ${f}` })
  }
  for (const f of await files('bin')) out.push({ name: `bin/${f}` })
  // Con un file di blocco Claude scarica anche i pacchetti del plugin, senza eseguirne gli script.
  const pkg = await readJson<{ dependencies?: unknown }>(path.join(root, 'package.json'))
  if (isObj(pkg?.dependencies) && (await Promise.all(['bun.lock', 'npm-shrinkwrap.json', 'package-lock.json'].map((f) => exists(path.join(root, f))))).some(Boolean))
    out.push({ name: tr('pacchetti npm', 'npm packages'), run: Object.entries(pkg.dependencies).map(([n, v]) => `${n} ${String(v)}`).join(', ') })
  return out
}

/** Le skill che il modello vede da sé: Claude e Codex hanno due modi diversi per lasciarle solo all'utente. */
async function inContext(dir: string, text: string, app: ScopeAppId): Promise<boolean> {
  if (app === 'claude') return !/^disable-model-invocation:\s*["']?(true|yes|on|1)\b/im.test(parseFrontmatter(text).raw)
  try {
    const y = parseYaml((await readText(path.join(dir, 'agents', 'openai.yaml'))) ?? '') as { policy?: { allow_implicit_invocation?: unknown } } | null
    return y?.policy?.allow_implicit_invocation !== false
  } catch {
    return true
  }
}

/** exposed: skill che in Claude parte solo l'utente e che Codex offrirebbe anche al modello. */
export async function pluginContents(parts: PluginParts, app: ScopeAppId): Promise<PluginContents & { exposed: string[] }> {
  const skills: string[] = []
  const exposed: string[] = []
  const weights: TokenWeight[] = []
  for (const dir of parts.skills) {
    const text = (await readText(path.join(dir, 'SKILL.md'))) ?? ''
    const fm = parseFrontmatter(text)
    const name = fm.name ?? path.basename(dir)
    skills.push(name)
    if (!(await inContext(dir, text, app))) continue
    weights.push(estimateWeight(`- ${name}: ${fm.description ?? ''}`))
    if (app === 'codex' && !(await inContext(dir, text, 'claude'))) exposed.push(name)
  }
  // Anche i comandi entrano nell'elenco che il modello riceve: in Codex come skill.
  for (const { name, file, text } of parts.commands) {
    const fm = parseFrontmatter((file ? await readText(file) : text) ?? '')
    if (app === 'codex' || !fm.restricted) weights.push(estimateWeight(`- ${app === 'codex' ? 'source-command-' : ''}${name}: ${fm.description ?? ''}`))
  }
  return {
    skills: skills.sort((a, b) => a.localeCompare(b)),
    commands: parts.commands.map((c) => c.name).sort(),
    agents: parts.agents.map((a) => a.name).sort(),
    hooks: [...new Set(parts.hooks.map((h) => h.event))],
    servers: parts.servers.map((s) => s.name),
    ...(weights.length ? { weight: addWeights(weights) } : {}),
    exposed
  }
}

/** Impronta di ciò che un plugin esegue: hook, server MCP e comandi. Le skill possono cambiare da una versione all'altra. */
export const partsHash = (p: PluginParts): string => sha256(stableStringify([p.raw, p.commands.map((c) => c.name).sort()]))

// ---------------- Marketplace registrati ----------------

export interface Market {
  name: string
  /** Cartella con i file del marketplace, se c'è. */
  root?: string
  /** Gli argomenti con cui registrarlo nell'altro agente, ricavati dalla registrazione e validati. Assenti se la sorgente non si può riusare. */
  add?: { source: string; ref?: string }
  /** Identità della sorgente: due agenti con lo stesso nome e la stessa key hanno lo stesso marketplace. */
  key?: string
}

export const PLUGIN_ID = /^[A-Za-z0-9][\w.-]*@[A-Za-z0-9][\w.-]*$/
const REPO = /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/
const REF = /^[A-Za-z0-9][\w./-]*$/

/** Codex su Windows registra le cartelle locali come \\?\C:\…, che Claude non accetta. */
const plainPath = (p: string) => p.replace(/^\\\\\?\\UNC\\/i, () => '\\\\').replace(/^\\\\\?\\/, '')

/** La sorgente di un marketplace registrato, solo nelle forme che entrambi i comandi accettano. */
async function marketSource(kind: unknown, value: unknown, ref: unknown): Promise<Pick<Market, 'add' | 'key'>> {
  if (typeof value !== 'string' || (ref !== undefined && ref !== null && (typeof ref !== 'string' || !REF.test(ref) || ref.includes('..')))) return {}
  const at = typeof ref === 'string' ? { ref } : {}
  const suffix = typeof ref === 'string' ? `#${ref}` : ''
  if (kind === 'github') return REPO.test(value) ? { add: { source: value, ...at }, key: `github.com/${value.replace(/\.git$/, '')}`.toLowerCase() + suffix } : {}
  if (kind === 'git') {
    if (/^git@[\w.-]+:[\w./~-]+$/.test(value) && !value.includes('..')) return { add: { source: value, ...at }, key: value.slice(4).replace(':', '/').replace(/\.git$/, '').toLowerCase() + suffix }
    let u: URL
    try {
      u = new URL(value)
    } catch {
      return {}
    }
    const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1'
    if ((u.protocol !== 'https:' && !(local && u.protocol === 'http:')) || u.username || u.password || u.search || u.hash || /[\s"'`$&|<>^]/.test(value)) return {}
    return { add: { source: value, ...at }, key: `${u.host}${u.pathname}`.replace(/\/$/, '').replace(/\.git$/, '').toLowerCase() + suffix }
  }
  if (kind === 'directory' || kind === 'local') {
    const dir = plainPath(value)
    return path.isAbsolute(dir) && (await isDir(dir)) ? { add: { source: dir }, key: normalize(await realPath(dir)) } : {}
  }
  return {}
}

/** Gli indirizzi web che Claude tratta come repository: gli altri per lui sono il file di un marketplace. */
const gitForClaude = (source: string): boolean => !/^https?:/.test(source) || /\.git$|\/_git\//.test(source) || /^https:\/\/(www\.)?(github|gitlab)\.com\//.test(source)

/** Perché in `to` non si può usare quel marketplace. there: quello che lì ha già lo stesso nome. */
function marketProblem(to: ScopeAppId, add: NonNullable<Market['add']>, key: string, there: Market | undefined): string | undefined {
  if (there && there.key !== key) return tr(`${AGENT_NAME[to]} ha già un altro marketplace con questo nome`, `${AGENT_NAME[to]} already has another marketplace with this name`)
  if (to === 'claude' && !there && !gitForClaude(add.source)) return tr('Claude non riconosce l’indirizzo del suo marketplace', "Claude doesn't recognize its marketplace address")
  return undefined
}

/** Un marketplace arrivato da un altro PC: `add` se in `to` va ancora registrato, oppure perché non si può usare. */
export async function remoteMarket(to: ScopeAppId, id: string, add: NonNullable<Market['add']>, dest: Map<string, Market>): Promise<{ add?: Market['add'] } | string> {
  const src = await marketSource(REPO.test(add.source) ? 'github' : 'git', add.source, add.ref)
  if (!PLUGIN_ID.test(id) || !src.add || !src.key) return tr('il suo marketplace non ha una sorgente valida', 'its marketplace has no valid source')
  const there = dest.get(id.split('@')[1])
  return marketProblem(to, src.add, src.key, there) ?? (there ? {} : { add: src.add })
}

export async function claudeMarkets(home: string): Promise<Map<string, Market>> {
  const out = new Map<string, Market>()
  const known = await readJson<Json>(path.join(home, 'plugins', 'known_marketplaces.json'))
  for (const [name, v] of Object.entries(isObj(known) ? known : {})) {
    if (!isObj(v) || !isObj(v.source)) continue
    const s = v.source
    // path: il marketplace sta in un file diverso da quello standard, che l'altro agente non saprebbe trovare.
    const src = s.path !== undefined && s.source !== 'directory' ? {} : await marketSource(s.source, s.repo ?? s.url ?? s.path, s.ref)
    const root = typeof v.installLocation === 'string' && (await isDir(v.installLocation)) ? v.installLocation : undefined
    out.set(name, { name, ...src, root })
  }
  return out
}

export async function codexMarkets(home: string, cfg: Pick<CodexConfig, 'marketplaces'> | undefined): Promise<Map<string, Market>> {
  const out = new Map<string, Market>()
  for (const [name, v] of Object.entries(cfg?.marketplaces ?? {})) {
    const src = await marketSource(v.source_type, v.source, v.ref ?? undefined)
    const root = v.source_type === 'local' && typeof v.source === 'string' ? plainPath(v.source) : path.join(home, '.tmp', 'marketplaces', name)
    out.set(name, { name, ...src, root: (await isDir(root)) ? root : undefined })
  }
  return out
}

const MARKET_FILES: Record<ScopeAppId, string[]> = {
  claude: ['.claude-plugin/marketplace.json'],
  codex: ['.agents/plugins/marketplace.json', '.agents/plugins/api_marketplace.json', '.claude-plugin/marketplace.json', '.cursor-plugin/marketplace.json']
}

export interface MarketEntry {
  entry: Json
  /** Il file del marketplace è fatto per questo agente. */
  own: boolean
  /** Il plugin sta nella cartella del marketplace: si legge com'è. Senza, si scarica solo installandolo. */
  dir?: string
}

/** La voce di un plugin nel file di marketplace che l'agente legge: il primo che trova. Il testo è il motivo per cui non si può usare. */
export async function marketEntry(root: string, app: ScopeAppId, id: string): Promise<MarketEntry | string> {
  const [name, market] = id.split('@')
  const agent = AGENT_NAME[app]
  for (const [i, file] of MARKET_FILES[app].entries()) {
    if (!(await exists(path.join(root, file)))) continue
    const json = await readJson<{ name?: unknown; plugins?: unknown }>(path.join(root, file))
    if (json?.name !== market) return tr(`per ${agent} il marketplace ha un altro nome`, `for ${agent} the marketplace has another name`)
    const entry = list(json.plugins).find((p): p is Json => isObj(p) && p.name === name)
    if (!entry || (isObj(entry.policy) && entry.policy.installation === 'NOT_AVAILABLE')) return tr(`il marketplace non lo offre per ${agent}`, `the marketplace does not offer it for ${agent}`)
    const src = isObj(entry.source) && entry.source.source === 'local' ? entry.source.path : entry.source
    if (typeof src === 'string') {
      const dir = await within(root, src === '.' ? './' : src)
      if (!dir || !(await isDir(dir))) return tr('la cartella del plugin nel marketplace non si legge', "the plugin folder in the marketplace can't be read")
      return { entry, own: app === 'claude' || i < 2, dir }
    }
    const kinds = app === 'claude' ? ['url', 'git-subdir', 'github', 'npm'] : ['url', 'git-subdir', 'npm']
    // Un marketplace può anche far partire un comando per installare: Poly non lo accetta al posto dell'utente.
    if (!isObj(src) || !kinds.includes(String(src.source)) || src.headersHelper !== undefined) return tr(`${agent} non sa installarlo da questa sorgente`, `${agent} can't install it from this source`)
    return { entry, own: app === 'claude' || i < 2 }
  }
  return tr(`il marketplace non ha un file per ${agent}`, `the marketplace has no file for ${agent}`)
}

/** La voce del marketplace di un plugin installato, che in Claude si aggiunge al manifest. Vuota se non si trova: chi l'ha installato lo ha riconosciuto. */
export async function installedEntry(app: ScopeAppId, id: string, markets: Map<string, Market>): Promise<Json> {
  const root = markets.get(id.split('@')[1])?.root
  const e = root && PLUGIN_ID.test(id) ? await marketEntry(root, app, id) : ''
  return typeof e === 'string' ? {} : e.entry
}

export interface NativeSource {
  /** Cosa registrare nell'altro agente, se il marketplace lì manca. */
  add?: Market['add']
  /** Le parti che l'altro agente caricherebbe, lette dal marketplace o, se il plugin sta altrove, dalla copia già installata. */
  parts: PluginParts
  root: string
  entry: MarketEntry
  declared: boolean
}

/**
 * Lo stesso plugin nell'altro agente: da dove installarlo e cosa caricherebbe, oppure perché non si può.
 * dir: la copia installata nell'agente di partenza.
 */
export async function nativeSource(to: ScopeAppId, id: string, dir: string | undefined, from: Map<string, Market>, dest: Map<string, Market>): Promise<NativeSource | string> {
  const agent = AGENT_NAME[to]
  const market = id.split('@')[1]
  if (id.endsWith('@synced')) return tr('lo distribuisce claude.ai', 'claude.ai distributes it')
  if (!PLUGIN_ID.test(id) || bundledPlugin(id)) return tr('fa parte dell’app', 'it is part of the app')
  const here = from.get(market)
  const there = dest.get(market)
  if (!here?.add || !here.key) return tr('il suo marketplace non ha una sorgente che si possa registrare altrove', 'its marketplace has no source that can be registered elsewhere')
  const problem = marketProblem(to, here.add, here.key, there)
  if (problem) return problem
  const base = there?.root ?? here.root
  if (!base) return tr('la copia del marketplace non si legge', "the marketplace copy can't be read")
  const entry = await marketEntry(base, to, id)
  if (typeof entry === 'string') return entry
  const root = entry.dir ?? dir
  const parts = root && (await pluginParts(root, to, entry.entry))
  if (!root || !parts) return tr(`non ha un formato che ${agent} legge`, `it has no format ${agent} can read`)
  if (parts.unseen.length) return tr(`installa anche ${fmtList(parts.unseen)}, che Poly non può mostrarti prima. Puoi farlo tu da ${agent}`, `it also installs ${fmtList(parts.unseen)}, which Poly can't show you first. You can do it yourself from ${agent}`)
  if (!parts.skills.length && !parts.hooks.length && !parts.servers.length && !parts.commands.length && !parts.agents.length && !parts.other.length)
    return tr(`${agent} non ne caricherebbe niente`, `${agent} would load nothing from it`)
  return { ...(there ? {} : { add: here.add }), parts, root, entry, declared: entry.own || parts.declared }
}

export async function pluginSupport(...args: Parameters<typeof nativeSource>): Promise<PluginSupport> {
  const s = await nativeSource(...args)
  if (typeof s === 'string') return { status: 'absent', reason: s }
  const { exposed: _, ...loads } = await pluginContents(s.parts, args[0])
  return { status: s.declared ? 'declared' : 'compatible', loads }
}
