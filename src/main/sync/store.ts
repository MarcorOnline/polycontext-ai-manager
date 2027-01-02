import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'
import { tr } from '@shared/i18n'
import type { BackupInfo, InstructionsTargetId, ItemDefault, LinkMode, McpTargetId, MirrorSource, ScopeAppId, SkillTargetId, SyncLogEntry } from '@shared/types'
import { exists } from '../core/fsutil'
import { PLUGIN_ID } from '../scanner/pluginParts'
import { copyItem, inspect, move, removeLink } from './fsops'

// ---------------- Manifest dell'archivio (polycontext.yaml) ----------------

export interface Manifest {
  version: 1
  /**
   * default off: nessun collegamento globale, l'elemento si accende solo nei repo che lo chiedono.
   * mirror: skills/<nome> contiene solo un riferimento alla skill di un altro agente (mirror.ts).
   */
  skills: Record<string, { targets: SkillTargetId[]; default?: ItemDefault; sharedCodex?: boolean; mirror?: MirrorSource }>
  instructions: Record<string, { file: string; targets: InstructionsTargetId[] }>
  mcp: Record<string, { targets: McpTargetId[]; default?: ItemDefault }>
  /** Plugin voluti su più agenti, per id (<nome>@<marketplace>): solo l'intenzione, niente comandi, indirizzi o versioni. */
  plugins?: Record<string, { targets: ScopeAppId[] }>
  /** Eccezioni per repo (percorso del repo principale): chiavi skill:<nome> e mcp:<nome>. */
  repos: Record<string, RepoRules>
}

export interface RepoRules {
  on?: string[]
  off?: string[]
}

export const MANIFEST_FILE = 'polycontext.yaml'
const manifestHeader = (): string =>
  tr(
    `# PolyContext: elementi gestiti da questo archivio e dove vengono collegati.
# Destinazioni skill: claude (~/.claude/skills), agents (~/.agents/skills: Codex e Orca·Codex), codex (~/.codex/skills).
# Destinazioni istruzioni: codex-agents (~/.codex/AGENTS.md), claude-md (import in ~/.claude/CLAUDE.md).
# Destinazioni MCP: mcp-claude (~/.claude.json, anche Orca·Claude), mcp-codex (~/.codex/config.toml, anche Orca·Codex), mcp-opencode (~/.config/opencode/opencode.json), mcp-cursor (~/.cursor/mcp.json), mcp-copilot (~/.copilot/mcp-config.json).
# default: on (acceso ovunque, se manca) oppure off (acceso solo nei repo elencati in repos.<percorso>.on).
# repos: eccezioni per repo. on accende un elemento spento di default, off spegne uno acceso.
# mirror: la skill resta nell'agente che la distribuisce (from), qui c'è solo un riferimento che PolyContext rigenera.
# plugins: plugin voluti su claude e codex. Ogni agente installa il suo dal marketplace, qui non c'è nessun file.
`,
    `# PolyContext: items managed by this library and where they are linked.
# Skill targets: claude (~/.claude/skills), agents (~/.agents/skills: Codex and Orca·Codex), codex (~/.codex/skills).
# Instructions targets: codex-agents (~/.codex/AGENTS.md), claude-md (import in ~/.claude/CLAUDE.md).
# MCP targets: mcp-claude (~/.claude.json, also Orca·Claude), mcp-codex (~/.codex/config.toml, also Orca·Codex), mcp-opencode (~/.config/opencode/opencode.json), mcp-cursor (~/.cursor/mcp.json), mcp-copilot (~/.copilot/mcp-config.json).
# default: on (on everywhere, if missing) or off (on only in the repos listed in repos.<path>.on).
# repos: per-repo exceptions. on turns on an item that is off by default, off turns off one that is on.
# mirror: the skill stays in the agent that distributes it (from), here is only a reference that PolyContext regenerates.
# plugins: plugins wanted on claude and codex. Each agent installs its own from the marketplace, there are no files here.
`
  )

export function emptyManifest(): Manifest {
  return { version: 1, skills: {}, instructions: {}, mcp: {}, repos: {} }
}

function readPlugins(raw: unknown): Manifest['plugins'] {
  const out: NonNullable<Manifest['plugins']> = {}
  for (const [id, v] of Object.entries((raw && typeof raw === 'object' ? raw : {}) as Record<string, { targets?: unknown } | null>)) {
    const targets = Array.isArray(v?.targets) ? (['claude', 'codex'] as const).filter((t) => (v.targets as unknown[]).includes(t)) : []
    if (PLUGIN_ID.test(id) && targets.length) out[id] = { targets }
  }
  return Object.keys(out).length ? out : undefined
}

export async function loadManifest(root: string): Promise<Manifest | null> {
  try {
    const raw = YAML.parse(await fs.readFile(path.join(root, MANIFEST_FILE), 'utf8')) as Partial<Manifest> | null
    return { version: 1, skills: raw?.skills ?? {}, instructions: raw?.instructions ?? {}, mcp: raw?.mcp ?? {}, plugins: readPlugins(raw?.plugins), repos: raw?.repos ?? {} }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new Error(tr(`${MANIFEST_FILE} non leggibile: ${(e as Error).message}`, `${MANIFEST_FILE} is not readable: ${(e as Error).message}`))
  }
}

export async function saveManifest(root: string, m: Manifest): Promise<void> {
  const sorted: Manifest = {
    version: 1,
    skills: Object.fromEntries(Object.keys(m.skills).sort().map((k) => [k, m.skills[k]])),
    instructions: m.instructions,
    mcp: Object.fromEntries(Object.keys(m.mcp).sort().map((k) => [k, m.mcp[k]])),
    ...(Object.keys(m.plugins ?? {}).length ? { plugins: Object.fromEntries(Object.entries(m.plugins!).sort(([a], [b]) => a.localeCompare(b))) } : {}),
    repos: Object.fromEntries(
      Object.keys(m.repos ?? {})
        .sort()
        .map((k): [string, RepoRules] => {
          const r = m.repos[k]
          const out: RepoRules = {}
          if (r.on?.length) out.on = [...new Set(r.on)].sort()
          if (r.off?.length) out.off = [...new Set(r.off)].sort()
          return [k, out]
        })
        .filter(([, r]) => r.on || r.off)
    )
  }
  // In un colpo solo: un file troncato farebbe sembrare eliminati gli elementi che mancano.
  // Un collegamento (dotfiles) resta un collegamento: si scrive il file a cui porta, con i suoi permessi.
  const file = await fs.realpath(path.join(root, MANIFEST_FILE)).catch(() => path.join(root, MANIFEST_FILE))
  const mode = (await fs.stat(file).catch(() => undefined))?.mode
  const text = manifestHeader() + YAML.stringify(sorted)
  const tmp = `${file}.polycontext-new`
  await fs.writeFile(tmp, text, mode === undefined ? {} : { mode })
  try {
    await fs.rename(tmp, file)
  } catch {
    // Su Windows un altro programma può tenerlo aperto: si scrive sul posto, come prima.
    await fs.writeFile(file, text)
    await fs.rm(tmp, { force: true })
  }
}

const readme = (): string =>
  tr(
    `# Archivio PolyContext

Fonte unica di skill, istruzioni e server MCP condivisi fra Claude, Codex e Orca.

- \`skills/<nome>/\`: sorgenti delle skill. Le cartelle delle app puntano qui con junction (Windows) o symlink.
- \`instructions/AGENTS.md\`: istruzioni globali condivise.
- \`mcp/<nome>.yaml\`: server MCP. Nessun segreto: solo i nomi delle variabili d'ambiente che li contengono.
- \`${MANIFEST_FILE}\`: cosa è gestito e dove viene collegato.

Puoi modificare i file qui o dalle cartelle delle app: è lo stesso contenuto.
PolyContext registra ogni modifica con un commit git in questa cartella.
`,
    `# PolyContext library

Single source of skills, instructions and MCP servers shared between Claude, Codex and Orca.

- \`skills/<name>/\`: skill sources. The app folders point here with junctions (Windows) or symlinks.
- \`instructions/AGENTS.md\`: shared global instructions.
- \`mcp/<name>.yaml\`: MCP servers. No secrets: only the names of the environment variables that hold them.
- \`${MANIFEST_FILE}\`: what is managed and where it is linked.

You can edit the files here or from the app folders: it is the same content.
PolyContext records every change with a git commit in this folder.
`
  )

/** Crea la struttura dell'archivio e il repository git, se mancano. */
export async function ensureArchive(root: string): Promise<{ git: boolean }> {
  await fs.mkdir(path.join(root, 'skills'), { recursive: true })
  await fs.mkdir(path.join(root, 'instructions'), { recursive: true })
  await fs.mkdir(path.join(root, 'mcp'), { recursive: true })
  if (!(await exists(path.join(root, 'README.md')))) await fs.writeFile(path.join(root, 'README.md'), readme())
  if (!(await exists(path.join(root, MANIFEST_FILE)))) await saveManifest(root, emptyManifest())
  // Byte esatti: niente conversioni di fine riga, altrimenti cambierebbero gli hash delle skill.
  if (!(await exists(path.join(root, '.gitattributes')))) await fs.writeFile(path.join(root, '.gitattributes'), '* -text\n')
  const git = await gitAvailable()
  if (git && !(await exists(path.join(root, '.git')))) await runGit(root, ['init', '-q'])
  return { git: git && (await exists(path.join(root, '.git'))) }
}

// ---------------- Git (solo commit locali, mai push) ----------------

let gitProbe: Promise<boolean> | undefined
export function gitAvailable(): Promise<boolean> {
  gitProbe ??= runGit(process.cwd(), ['--version']).then(
    () => true,
    () => false
  )
  return gitProbe
}

function runGit(cwd: string, args: string[]): Promise<string> {
  const env = { ...process.env }
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[k]
  return new Promise((resolve, reject) => {
    execFile('git', ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', ...args], { cwd, env, windowsHide: true, timeout: 30_000 }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message).trim()))
      else resolve(stdout)
    })
  })
}

/** Commit di tutte le modifiche dell'archivio. False se non c'era nulla da registrare o git manca. */
export async function commitAll(root: string, message: string): Promise<boolean> {
  if (!(await exists(path.join(root, '.git')))) return false
  const dirty = await runGit(root, ['status', '--porcelain'])
  if (!dirty.trim()) return false
  await runGit(root, ['add', '-A'])
  // Senza un'identità git configurata il commit fallirebbe: l'archivio è di PolyContext, firma lui.
  const configured = async (key: string): Promise<boolean> => !!(await runGit(root, ['config', key]).catch(() => '')).trim()
  const identity = (await configured('user.name')) && (await configured('user.email')) ? [] : ['-c', 'user.name=PolyContext', '-c', 'user.email=polycontext@localhost']
  await runGit(root, [...identity, 'commit', '-q', '-m', message])
  return true
}

// ---------------- Stato dell'ultima sincronizzazione ----------------

export interface ItemRecord {
  ssotHash?: string
  /** base: versione dell'archivio con cui la destinazione era allineata (serve a distinguere modifica esterna e conflitto). */
  targets: Partial<Record<string, { hash: string; mode?: LinkMode; base?: string }>>
  /** Collegamento nel repo → ora del manifest dell'installatore già segnalato (riscrittura attraverso il collegamento). */
  rewrites?: Record<string, number>
}

export class StateFile {
  items: Record<string, ItemRecord> = {}
  constructor(private file: string) {}

  async load(): Promise<void> {
    try {
      this.items = JSON.parse(await fs.readFile(this.file, 'utf8')).items ?? {}
    } catch {
      this.items = {}
    }
  }

  async save(): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true })
    await fs.writeFile(this.file, JSON.stringify({ items: this.items }, null, 2))
  }
}

// ---------------- Registro (JSON Lines, ruotato a ~1 MB) ----------------

export class SyncLog {
  constructor(private file: string) {}

  async append(entries: SyncLogEntry[]): Promise<void> {
    if (!entries.length) return
    await fs.mkdir(path.dirname(this.file), { recursive: true })
    try {
      if ((await fs.stat(this.file)).size > 1_000_000) await fs.rename(this.file, `${this.file}.1`)
    } catch {
      // primo scritto
    }
    await fs.appendFile(this.file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n')
  }

  async tail(limit: number): Promise<SyncLogEntry[]> {
    try {
      const lines = (await fs.readFile(this.file, 'utf8')).trim().split('\n').filter(Boolean)
      return lines
        .slice(-limit)
        .map((l) => JSON.parse(l) as SyncLogEntry)
        .reverse()
    } catch {
      return []
    }
  }
}

// ---------------- Backup ----------------

export type ValueFormat = 'json' | 'toml' | 'toml-skill' | 'doc' | 'text'

/** Skill in mirroring tolta dall'archivio: la sua voce nel manifest e i progetti con un'eccezione, che il ripristino rimette. */
export interface SavedMirror {
  entry: Manifest['skills'][string]
  on: string[]
  off: string[]
}

/** Un elemento arrivato da GitHub com'era prima del piano `cloud`. Il contenuto, se è cambiato, sta in stored. */
export interface SavedCloud {
  key: string
  title: string
  /** La voce del manifest; assente: l'archivio non lo gestiva. */
  entry?: Manifest['skills'][string] | Manifest['instructions'][string] | Manifest['mcp'][string]
  /** Il contenuto è rimasto com'era: è cambiata solo la voce. */
  keep?: boolean
  /** Progetti con un'eccezione, tolta insieme all'elemento. */
  on?: string[]
  off?: string[]
  /** scope: l'eccezione di prima. */
  scope?: { repo: string; item: string; value?: 'on' | 'off' }
  /** ignored e setting: il valore di prima ({} se mancava). */
  local?: { v?: unknown }
}

interface StoredEntry {
  /** Riferimento di Poly Bridge. Il ripristino vale solo se c'è ancora il link previsto. */
  reference?: { expected?: string }
  bridgeHooks?: { previous?: string; next?: string }
  originalPath: string
  /** absent: file che prima non c'era (rules.yaml nuovo, .orphaned_at scritto da un comando); il ripristino lo toglie. */
  kind: 'dir' | 'file' | 'link' | 'mcp' | 'value' | 'absent' | 'cloud'
  /** kind 'cloud': l'elemento prima del piano. */
  cloud?: SavedCloud
  /** Elemento del piano `cloud` per cui è stata fatta questa scrittura. */
  cloudKey?: string
  /**
   * kind 'value': chiave dentro un file JSON o tabella TOML; stored contiene il valore precedente (null se mancava).
   * toml-skill: voce [[skills.config]] di Codex per nome (keyPath skills/config/<nome>), stored è enabled.
   * doc: chiave di un file JSON, TOML, YAML o Markdown modificata da proponi_modifica; stored è { v } ({} se mancava).
   * text: il file intero (keyPath vuoto); stored è { text } ({} se non c'era). Il ripristino scrive al suo posto, senza spezzare i collegamenti.
   */
  format?: ValueFormat
  keyPath?: string[]
  linkTarget?: string
  /** kind 'mcp': voce di un file di configurazione; stored contiene la voce precedente (null se non c'era). */
  mcpName?: string
  mcpTarget?: McpTargetId
  skill?: SavedMirror
  /** Nome dentro la cartella del backup (assente per i link: basta la destinazione). */
  stored?: string
}

interface BackupManifest {
  id: string
  createdAt: string
  label: string
  entries: StoredEntry[]
}

/** Una sessione di backup per ogni applicazione di piano: sposta (non copia) ciò che verrebbe sovrascritto. */
export class BackupSession {
  readonly id: string
  private entries: StoredEntry[] = []
  private dir: string
  /** L'elemento del piano `cloud` in corso: finisce nelle voci scritte per lui. */
  cloudKey?: string

  constructor(
    backupsRoot: string,
    private label: string
  ) {
    const d = new Date()
    const pad = (n: number) => String(n).padStart(2, '0')
    this.id = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${Math.random().toString(36).slice(2, 6)}`
    this.dir = path.join(backupsRoot, this.id)
  }

  get used(): boolean {
    return this.entries.length > 0
  }

  /** Libera `p` mettendo da parte ciò che contiene. Nessuna operazione se il percorso è vuoto. */
  async stash(p: string, skill?: SavedMirror): Promise<void> {
    const o = await inspect(p)
    if (o.kind === 'missing') return
    if (o.kind === 'link') {
      await removeLink(p)
      this.entries.push({ originalPath: p, kind: 'link', linkTarget: o.target })
    } else {
      const stored = `${this.entries.length}-${path.basename(p)}`
      await move(p, path.join(this.dir, stored))
      this.entries.push({ originalPath: p, kind: o.kind, stored, ...(skill ? { skill } : {}) })
    }
    await this.flush()
  }

  /** Conserva un elemento prima di un piano `cloud`. content: il file o la cartella da spostare nel backup. Torna dov'è finito. */
  async keepCloud(cloud: SavedCloud, p: string, content = false): Promise<string | undefined> {
    const stored = content && (await inspect(p)).kind !== 'missing' ? `${this.entries.length}-${path.basename(p)}` : undefined
    if (stored) await move(p, path.join(this.dir, stored))
    this.entries.push({ originalPath: p, kind: 'cloud', cloud, stored })
    await this.flush()
    return stored && path.join(this.dir, stored)
  }

  /** Conserva la voce MCP che sta per essere sovrascritta (il file di configurazione resta dov'è). */
  async keepMcpEntry(file: string, target: McpTargetId, name: string, entry: unknown): Promise<void> {
    if (this.entries.some((e) => e.kind === 'mcp' && e.mcpTarget === target && e.mcpName === name)) return
    const stored = `${this.entries.length}-mcp-${name}.json`
    await fs.mkdir(this.dir, { recursive: true })
    await fs.writeFile(path.join(this.dir, stored), JSON.stringify(entry ?? null, null, 2))
    this.entries.push({ originalPath: file, kind: 'mcp', mcpName: name, mcpTarget: target, stored })
    await this.flush()
  }

  /**
   * Copia un file che un comando esterno sta per cambiare (resta al suo posto). Una volta sola per sessione:
   * conta la versione prima della prima modifica. Nessuna operazione se il file non c'è.
   */
  async keepCopy(p: string): Promise<void> {
    if (this.entries.some((e) => e.kind === 'file' && e.originalPath === p)) return
    if ((await inspect(p)).kind !== 'file') return
    const stored = `${this.entries.length}-${path.basename(p)}`
    await fs.mkdir(this.dir, { recursive: true })
    await fs.copyFile(p, path.join(this.dir, stored))
    this.entries.push({ originalPath: p, kind: 'file', stored })
    await this.flush()
  }

  /** Copia una cartella che un comando esterno sta per cancellare (es. un plugin di Codex): il ripristino la rimette. */
  async keepFolder(p: string): Promise<void> {
    if (this.entries.some((e) => e.kind === 'dir' && e.originalPath === p) || (await inspect(p)).kind !== 'dir') return
    const stored = `${this.entries.length}-${path.basename(p)}`
    await copyItem(p, path.join(this.dir, stored))
    this.entries.push({ originalPath: p, kind: 'dir', stored })
    await this.flush()
  }

  /** Un file che sta per nascere dove prima non c'era (rules.yaml nuovo, .orphaned_at di Claude Code): il ripristino lo toglie. */
  async keepAbsent(p: string): Promise<void> {
    if (this.entries.some((e) => e.kind === 'absent' && e.originalPath === p)) return
    this.entries.push({ originalPath: p, kind: 'absent' })
    await this.flush()
  }

  async keepHooks(originalPath: string, previous?: string, next?: string): Promise<void> {
    this.entries.push({ originalPath, kind: previous ? 'file' : 'absent', bridgeHooks: { previous, next } })
    await this.flush()
  }

  async keepReference(originalPath: string, linkTarget?: string, expected?: string): Promise<void> {
    this.entries.push({ originalPath, kind: linkTarget ? 'link' : 'absent', linkTarget, reference: { expected } })
    await this.flush()
  }

  /** Conserva il valore di una chiave (JSON) o di una tabella (TOML) prima di cambiarlo. */
  async keepValue(file: string, format: ValueFormat, keyPath: string[], value: unknown): Promise<void> {
    const same = (e: StoredEntry) => e.kind === 'value' && e.originalPath === file && e.keyPath?.join('\0') === keyPath.join('\0')
    if (this.entries.some(same)) return
    const stored = `${this.entries.length}-value.json`
    await fs.mkdir(this.dir, { recursive: true })
    await fs.writeFile(path.join(this.dir, stored), JSON.stringify(value ?? null, null, 2))
    this.entries.push({ originalPath: file, kind: 'value', format, keyPath, stored })
    await this.flush()
  }

  /** Scritto dopo ogni elemento: un'interruzione a metà lascia comunque il backup ripristinabile. */
  private async flush(): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true })
    const last = this.entries[this.entries.length - 1]
    if (this.cloudKey && last) last.cloudKey ??= this.cloudKey
    const m: BackupManifest = { id: this.id, createdAt: new Date().toISOString(), label: this.label, entries: this.entries }
    await fs.writeFile(path.join(this.dir, 'backup.json'), JSON.stringify(m, null, 2))
  }
}

export async function listBackups(backupsRoot: string): Promise<BackupInfo[]> {
  const out: BackupInfo[] = []
  let names: string[] = []
  try {
    names = await fs.readdir(backupsRoot)
  } catch {
    return out
  }
  for (const n of names) {
    const m = await readBackup(backupsRoot, n)
    if (m) out.push({ id: m.id, createdAt: m.createdAt, label: m.label, entries: m.entries.map(({ originalPath, kind, linkTarget, mcpName, keyPath, format, stored, cloud }) => ({ originalPath, kind: kind !== 'cloud' ? kind : !stored ? 'value' : cloud?.key.startsWith('skill:') ? 'dir' : 'file', linkTarget, mcpName, keyPath, ...(format === 'text' ? { whole: true } : {}) })) })
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

export async function readBackup(backupsRoot: string, id: string): Promise<(BackupManifest & { dir: string }) | null> {
  if (!/^[\w-]+$/.test(id)) return null
  const dir = path.join(backupsRoot, id)
  try {
    const m = JSON.parse(await fs.readFile(path.join(dir, 'backup.json'), 'utf8')) as BackupManifest
    return { ...m, dir }
  } catch {
    return null
  }
}

export type { StoredEntry }
