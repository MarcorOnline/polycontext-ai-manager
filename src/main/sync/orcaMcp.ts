// Server MCP dell'archivio nelle copie di Orca: per ogni profilo di Claude e account di Codex, lo stato voluto e quello effettivo.
// Sola lettura: i file interni di Orca non si scrivono mai. Come Orca copia le configurazioni: docs/INTERRUTTORI.md, «Orca e i server MCP».
import { createHash } from 'node:crypto'
import path from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { tr } from '@shared/i18n'
import type { ItemDefault, OrcaMcpProfile, OrcaMcpRow } from '@shared/types'
import { isDir, readText } from '../core/fsutil'
import type { ResolvedPaths } from '../paths/resolver'
import { deniedMcp } from './claudeSettings'
import { samePath } from './fsops'
import { fromClaude, literalSecrets, mcpFile, readDef, sameEntry, toClaude, viewHash, type McpDef } from './mcp'
import { gitLayout, type GitLayout } from './repo'
import { itemDefault, overrideOf, withDefault, type ScopeCtx } from './scope'

type Json = Record<string, unknown>
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const obj = (v: unknown): Json => (isObj(v) ? v : {})
const names = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : [])

/** Il nome breve di un profilo di Orca: la cartella che contiene la home. */
export const orcaAccount = (home: string): string => path.basename(path.dirname(home)).slice(0, 8)

/** Gli account Codex di Orca. codex-runtime-home resta fuori: Orca la usa solo quando manca la home di Codex, non è un account. */
export const orcaCodexAccounts = (paths: Pick<ResolvedPaths, 'orca'>): string[] =>
  paths.orca.codexHomes.filter((h) => path.basename(path.dirname(h)) !== 'codex-runtime-home')

export const orcaLabel = (p: Pick<OrcaMcpProfile, 'app' | 'account'>): string =>
  p.app === 'orca-claude' ? tr(`Orca·Claude (profilo ${p.account})`, `Orca·Claude (profile ${p.account})`) : `Orca·Codex (account ${p.account})`

// ---------------- Come Orca copia un server di Claude ----------------

// Header e variabili che Orca considera credenziali e non copia nei profili (Orca 1.4.324, claude-profile-private-settings.ts).
const SHARED_HEADERS = new Set(['accept', 'accept-encoding', 'accept-language', 'content-type', 'user-agent', 'cache-control', 'pragma'])
const PRIVATE_ENV = /^(ANTHROPIC_|CLAUDE_CODE_|CLAUDE_CONFIG_DIR$|AWS_|AZURE_|VERTEX_REGION_|CLOUD_ML_REGION$|GOOGLE_APPLICATION_CREDENTIALS$|GOOGLE_CLOUD_)/i

/** I nomi degli header e delle variabili di una voce che Orca non copia. */
function privateNames(e: Json): { headers: string[]; env: string[] } {
  return { headers: Object.keys(obj(e.headers)).filter((h) => !SHARED_HEADERS.has(h.toLowerCase())), env: Object.keys(obj(e.env)).filter((v) => PRIVATE_ENV.test(v)) }
}

const same = (a: Json, b: Json): boolean => viewHash(fromClaude(a), 'mcp-claude') === viewHash(fromClaude(b), 'mcp-claude')

/**
 * La copia di Orca rispetto alla voce dell'archivio: uguale, uguale senza le credenziali (lost: i nomi) o diversa.
 * own: ha credenziali sue, quindi Orca non la aggiorna e potrebbe essere una scelta dell'utente.
 */
function compareCopy(cur: Json, want: Json): { same: boolean; lost: string[]; own: boolean } {
  if (same(cur, want)) return { same: true, lost: [], own: false }
  const p = privateNames(want)
  const has = (box: unknown, k: string) => Object.keys(obj(box)).some((x) => x.toLowerCase() === k.toLowerCase())
  const headers = p.headers.filter((h) => !has(cur.headers, h))
  const env = p.env.filter((v) => !has(cur.env, v))
  const without = (box: unknown, drop: string[]) => Object.fromEntries(Object.entries(obj(box)).filter(([k]) => !drop.includes(k)))
  const lost = [...headers, ...env]
  const mine = privateNames(cur)
  if (lost.length && same(cur, { ...want, headers: without(want.headers, headers), env: without(want.env, env) })) return { same: false, lost, own: false }
  return { same: false, lost: [], own: mine.headers.length + mine.env.length > 0 }
}

// ---------------- Comandi da eseguire a mano ----------------

/** Comandi per un profilo, da una cartella se riguardano un progetto. */
interface Step {
  dir?: string
  cmds: string[]
}

/** Testo fra apici singoli: né PowerShell né le shell POSIX ci espandono ${VAR}, che deve arrivare a Claude così com'è. */
const quote = (s: string, win: boolean): string => `'${s.replace(/'/g, win ? "''" : "'\\''")}'`

const removeCmd = (scope: 'user' | 'local', name: string, win: boolean) => `claude mcp remove --scope ${scope} ${quote(name, win)}`

/** Rimette la voce dell'archivio con le credenziali (solo riferimenti a variabili); undefined se il comando non la può scrivere per intero. */
function addCmd(scope: 'user' | 'local', name: string, def: McpDef, win: boolean): string | undefined {
  if (def.claude || literalSecrets(def).length) return undefined
  const e = toClaude(def)
  const q = (s: string) => quote(s, win)
  const texts = [name, String(e.command ?? ''), String(e.url ?? ''), ...names(e.args), ...Object.entries({ ...obj(e.env), ...obj(e.headers) }).flat().map(String)]
  // Windows PowerShell 5.1 perde le virgolette doppie negli argomenti dei programmi.
  if (texts.some((t) => /["\r\n]/.test(t))) return undefined
  if (def.transport === 'stdio') {
    const env = Object.entries(obj(e.env)).map(([k, v]) => ` --env ${q(`${k}=${String(v)}`)}`)
    return `claude mcp add --scope ${scope}${env.join('')} --transport stdio ${q(name)} '--' ${[String(e.command), ...names(e.args)].map(q).join(' ')}`
  }
  return `claude mcp add --scope ${scope} --transport ${def.transport} ${q(name)} ${q(String(e.url))}${Object.entries(obj(e.headers))
    .map(([k, v]) => ` --header ${q(`${k}: ${String(v)}`)}`)
    .join('')}`
}

/** I comandi con CLAUDE_CONFIG_DIR sul profilo di Orca, rimessa com'era alla fine. */
export function orcaCommand(home: string, steps: Step[], win: boolean, sep = '\n'): string {
  const q = (s: string) => quote(s, win)
  if (!win) return `(export CLAUDE_CONFIG_DIR=${q(home)}${sep}${steps.map((s) => (s.dir ? `cd ${q(s.dir)} && ` : '') + s.cmds.join(' && ')).join(sep)})`
  const lines = steps.map((s) => (s.dir ? `Push-Location -LiteralPath ${q(s.dir)}; ${s.cmds.join('; ')}; Pop-Location` : s.cmds.join('; ')))
  return ['$old = $env:CLAUDE_CONFIG_DIR', `$env:CLAUDE_CONFIG_DIR = ${q(home)}`, ...lines, '$env:CLAUDE_CONFIG_DIR = $old'].join(sep)
}

/** Il comando che toglie un server dai server utente di un profilo, su una riga: finisce negli avvisi dei piani. */
export const orcaRemoveUser = (home: string, name: string, win: boolean): string => orcaCommand(home, [{ cmds: [removeCmd('user', name, win)] }], win, '; ')

// ---------------- Confronto ----------------

export interface OrcaMcpOptions {
  /** Solo questi elementi: dir manca per il valore generale. */
  want?: (key: string, dir?: string) => boolean
  /** Prevede lo stato dopo l'applicazione del piano: ~/.claude.json, ~/.codex/config.toml e i repo sono già a posto. */
  applied?: boolean
}

interface Shared {
  c: ScopeCtx
  o: OrcaMcpOptions
  defs: Map<string, McpDef>
  layouts: GitLayout[]
}

async function readClaude(file: string): Promise<{ user: Json; projects: Json }> {
  const raw = await readText(file)
  const j = raw?.trim() ? (JSON.parse(raw) as unknown) : {}
  return { user: obj(obj(j).mcpServers), projects: obj(obj(j).projects) }
}

async function readCodex(file: string): Promise<{ servers: Json; projects: Json }> {
  const raw = await readText(file)
  const t = raw ? (parseToml(raw) as Json) : {}
  return { servers: obj(t.mcp_servers), projects: obj(t.projects) }
}

const entriesFor = (projects: Json, dir: string): Json[] => Object.entries(projects).filter(([k, v]) => isObj(v) && samePath(k, dir)).map(([, v]) => v as Json)

/** Stato voluto ed effettivo dei server dell'archivio in ogni profilo di Claude e account di Codex gestito da Orca. */
export async function orcaMcp(c: ScopeCtx, o: OrcaMcpOptions = {}): Promise<OrcaMcpProfile[]> {
  const accounts = orcaCodexAccounts(c.paths)
  if (c.orca === false || !(c.paths.orca.claudeHomes.length + accounts.length) || !Object.keys(c.manifest.mcp).length) return []
  const defs = new Map<string, McpDef>()
  for (const name of Object.keys(c.manifest.mcp)) {
    const def = c.defs?.get(name) ?? (await readDef(mcpFile(c.root, name)).catch(() => undefined))
    if (def) defs.set(name, def)
  }
  const layouts: GitLayout[] = []
  for (const [repo, r] of Object.entries(c.manifest.repos))
    if ([...(r.on ?? []), ...(r.off ?? [])].some((k) => k.startsWith('mcp:')) && (await isDir(repo))) layouts.push(await gitLayout(repo))
  const s: Shared = { c, o, defs, layouts }
  const unreadable = tr('file non leggibile', 'unreadable file')
  const out: OrcaMcpProfile[] = []
  if (c.paths.orca.claudeHomes.length) {
    const up = await readClaude(c.paths.claude.stateJson).catch(() => undefined)
    for (const home of c.paths.orca.claudeHomes) {
      const p: OrcaMcpProfile = { app: 'orca-claude', account: orcaAccount(home), file: path.join(home, '.claude.json'), rows: [] }
      const cur = up && (await readClaude(p.file).catch(() => undefined))
      if (cur) await claudeRows(s, p, home, up, cur)
      else p.error = unreadable
      out.push(p)
    }
  }
  if (accounts.length) {
    const up = await readCodex(path.join(c.paths.codex.home, 'config.toml')).catch(() => undefined)
    for (const home of accounts) {
      const p: OrcaMcpProfile = { app: 'orca-codex', account: orcaAccount(home), file: path.join(home, 'config.toml'), rows: [] }
      const cur = up && (await readCodex(p.file).catch(() => undefined))
      if (cur) codexRows(s, p, up, cur)
      else p.error = unreadable
      out.push(p)
    }
  }
  return out
}

async function claudeRows({ c, o, defs, layouts }: Shared, p: OrcaMcpProfile, home: string, up: { user: Json; projects: Json }, prof: { user: Json; projects: Json }): Promise<void> {
  const win = c.paths.platform === 'win32'
  const steps: Step[] = []
  const wants = o.want ?? (() => true)
  // Le impronte dei server di progetto che Orca ha copiato: quelli non toccati li toglie da sé quando spariscono da ~/.claude.json.
  const copied = await readText(path.join(path.dirname(home), 'claude-state-sync.json')).then((t) => obj(t && JSON.parse(t))).catch((): Json => ({}))
  const untouched = (pk: string, name: string, cur: unknown) => obj(copied[pk])[name] === createHash('sha256').update(JSON.stringify(cur)).digest('hex')
  const add = (row: OrcaMcpRow, step?: Step) => {
    if (step) steps.push(step)
    p.rows.push(step ? { ...row, command: orcaCommand(home, [step], win) } : row)
  }
  const custom = (name: string) =>
    tr(
      `la definizione di ${name} in questo profilo è diversa da quella dell'archivio e potrebbe essere una tua scelta: controllala nel file prima di toglierla`,
      `the ${name} definition in this profile differs from the library one and could be your own choice: check it in the file before removing it`
    )

  /** Un server che nel profilo deve esserci: nella voce utente o in quella del progetto dir. */
  const copyRow = (name: string, def: McpDef, now: ItemDefault, cur: unknown, upOk: boolean, dir?: string): void => {
    const row = { name, dir, want: 'on' as const, now }
    const want = toClaude(def)
    const cmp = isObj(cur) ? compareCopy(cur, want) : undefined
    if (cmp?.same) return add({ ...row, state: 'ok' })
    if (!upOk && !o.applied) return add({ ...row, state: 'plan', detail: tr('va prima riallineato ~/.claude.json, da cui Orca copia', '~/.claude.json, which Orca copies from, has to be realigned first') })
    const priv = privateNames(want)
    const lost = cmp ? cmp.lost : [...priv.headers, ...priv.env]
    if (lost.length) {
      const scope = dir ? 'local' : 'user'
      const cmd = addCmd(scope, name, def, win)
      const why = tr(
        `Orca copia ${name} senza ${lost.join(', ')}, che considera una credenziale: nelle sue sessioni il server parte non autenticato finché non lo rimetti a mano`,
        `Orca copies ${name} without ${lost.join(', ')}, which it treats as a credential: in its sessions the server starts unauthenticated until you put it back by hand`
      )
      return add({ ...row, state: 'manual', detail: why }, cmd ? { dir, cmds: [...(cur !== undefined ? [removeCmd(scope, name, win)] : []), cmd] } : undefined)
    }
    if (cmp?.own) return add({ ...row, state: 'manual', detail: custom(name) })
    add({ ...row, state: 'waiting', detail: tr("Orca lo copia da ~/.claude.json all'avvio della prossima sessione", 'Orca copies it from ~/.claude.json when the next session starts') })
  }

  for (const [name, def] of defs) {
    const key = `mcp:${name}`
    if (!c.manifest.mcp[name].targets.includes('mcp-claude')) continue
    const dflt = itemDefault(c.manifest, key)
    const cur = prof.user[name]
    const upUser = up.user[name]
    const removable = (e: unknown) => {
      const cmp = compareCopy(obj(e), toClaude(def))
      return cmp.same || cmp.lost.length > 0
    }

    // ---- Valore generale: i server utente del profilo.
    if (wants(key)) {
      if (dflt === 'on') copyRow(name, def, cur === undefined ? 'off' : 'on', cur, isObj(upUser) && sameEntry('mcp-claude', upUser, def))
      else if (cur === undefined) add({ name, want: 'off', now: 'off', state: 'ok' })
      else if (upUser !== undefined && !o.applied) add({ name, want: 'off', now: 'on', state: 'plan', detail: tr('è ancora fra i server utente di ~/.claude.json: va prima riallineato', 'it is still among the user servers in ~/.claude.json: realign that first') })
      else if (!removable(cur)) add({ name, want: 'off', now: 'on', state: 'manual', detail: custom(name) })
      else
        add(
          { name, want: 'off', now: 'on', state: 'manual', detail: tr(`${name} resta acceso in ogni repo: Orca aggiunge i server utente ai suoi profili ma non li toglie`, `${name} stays on in every repo: Orca adds user servers to its profiles but never removes them`) },
          { cmds: [removeCmd('user', name, win)] }
        )
    }

    // ---- Eccezioni: nei worktree Claude usa la voce del repo principale, quindi basta quella.
    const onDirs: string[] = []
    for (const l of layouts) {
      const dir = l.project
      const ov = overrideOf(c.manifest, key, dir)
      if (ov === 'on') onDirs.push(...l.dirs)
      if (!ov || ov === dflt || !wants(key, dir)) continue
      const entries = entriesFor(prof.projects, dir)
      const offByPanel = entries.some((v) => names(v.disabledMcpServers).includes(name))
      const denied = await Promise.all(l.dirs.map((d) => deniedMcp(d, name)))
      if (ov === 'off') {
        const off = offByPanel || o.applied || denied.every((d) => d.local || d.shared)
        const row = { name, dir, want: 'off' as const, now: off ? ('off' as const) : ('on' as const) }
        if (off) add({ ...row, state: 'ok' })
        else if (samePath(dir, c.paths.home)) add({ ...row, state: 'manual', detail: tr(`nella cartella home ${name} si spegne solo dal pannello /mcp di una sessione Orca`, `in the home folder ${name} can only be turned off from the /mcp panel of an Orca session`) })
        else add({ ...row, state: 'plan', detail: tr(`Orca non copia lo spento per repo di ~/.claude.json: Riallinea aggiunge ${name} a deniedMcpServers in .claude/settings.local.json, che vale anche nelle sue sessioni`, `Orca doesn't copy the per-repo off setting in ~/.claude.json: Realign adds ${name} to deniedMcpServers in .claude/settings.local.json, which applies in its sessions too`) })
        continue
      }
      if (offByPanel || (denied.some((d) => d.local || d.shared) && !o.applied)) {
        const detail = offByPanel
          ? tr(`${name} è stato spento dal pannello /mcp di una sessione Orca: riaccendilo da lì`, `${name} was turned off from the /mcp panel of an Orca session: turn it back on there`)
          : tr(`${name} è in deniedMcpServers nei settings di Claude del repo`, `${name} is in deniedMcpServers in the repo's Claude settings`)
        add({ name, dir, want: 'on', now: 'off', state: 'manual', detail })
        continue
      }
      const own = entries.map((v) => obj(v.mcpServers)[name]).find((x) => x !== undefined)
      const upOwn = entriesFor(up.projects, dir).map((v) => obj(v.mcpServers)[name]).find((x) => x !== undefined)
      copyRow(name, def, (own ?? cur) === undefined ? 'off' : 'on', own, isObj(upOwn) && sameEntry('mcp-claude', upOwn, def), dir)
    }

    // ---- Eccezioni tolte: copie rimaste nelle voci di altri progetti.
    if (dflt !== 'off') continue
    for (const [pk, v] of Object.entries(prof.projects)) {
      const left = obj(obj(v).mcpServers)[name]
      if (left === undefined || onDirs.some((d) => samePath(d, pk)) || !wants(key, pk) || !(await isDir(pk))) continue
      // Definita apposta per quel progetto: è del progetto, non dell'archivio.
      const upLeft = entriesFor(up.projects, pk).map((x) => obj(x.mcpServers)[name]).find((x) => x !== undefined)
      if (upLeft !== undefined && !sameEntry('mcp-claude', obj(upLeft), def)) continue
      if (!samePath((await gitLayout(pk)).project, pk)) continue
      const row = { name, dir: path.resolve(pk), want: 'off' as const, now: 'on' as const }
      if (upLeft !== undefined && !o.applied) add({ ...row, state: 'plan', detail: tr('è ancora nella voce del progetto in ~/.claude.json: va prima riallineata', 'it is still in the project entry in ~/.claude.json: realign that first') })
      else if (untouched(pk, name, left)) add({ ...row, state: 'waiting', detail: tr("Orca lo toglie all'avvio della prossima sessione", 'Orca removes it when the next session starts') })
      else if (!removable(left)) add({ ...row, state: 'manual', detail: custom(name) })
      else add({ ...row, state: 'manual', detail: tr(`${name} è rimasto nella voce di questo progetto e Orca non lo considera più una sua copia`, `${name} was left in this project's entry and Orca no longer sees it as its own copy`) }, { dir: row.dir, cmds: [removeCmd('local', name, win)] })
    }
  }
  if (steps.length > 1) p.command = orcaCommand(home, steps, win)
}

function codexRows({ c, o, defs, layouts }: Shared, p: OrcaMcpProfile, up: { servers: Json; projects: Json }, prof: { servers: Json; projects: Json }): void {
  const wants = o.want ?? (() => true)
  // Orca riscrive ogni account da ~/.codex/config.toml: all'avvio dell'app, quando si sceglie un account e prima di una sua sessione.
  const waiting = tr(
    'Orca lo riallinea a ~/.codex/config.toml quando riparte, quando scegli un account o alla prossima sessione con questo account',
    'Orca realigns it to ~/.codex/config.toml when it restarts, when you pick an account, or at the next session with this account'
  )
  const first = tr('va prima riallineato ~/.codex/config.toml, da cui Orca copia', '~/.codex/config.toml, which Orca copies from, has to be realigned first')
  const trust = (projects: Json, dir: string) => entriesFor(projects, dir).map((v) => v.trust_level)
  for (const [name, def] of defs) {
    const key = `mcp:${name}`
    if (!c.manifest.mcp[name].targets.includes('mcp-codex')) continue
    const dflt = itemDefault(c.manifest, key)
    const want = withDefault(def, 'mcp-codex', dflt)
    const isSame = (e: unknown) => isObj(e) && sameEntry('mcp-codex', e, want)
    const cur = prof.servers[name]
    const now: ItemDefault = isObj(cur) && cur.enabled !== false ? 'on' : 'off'
    if (wants(key)) {
      if (isSame(cur)) p.rows.push({ name, want: dflt, now, state: 'ok' })
      else {
        const ready = o.applied || isSame(up.servers[name])
        p.rows.push({ name, want: dflt, now, state: ready ? 'waiting' : 'plan', detail: ready ? waiting : first })
      }
    }
    for (const l of layouts) {
      const ov = overrideOf(c.manifest, key, l.project)
      if (!ov || ov === dflt || !wants(key, l.project) || samePath(l.project, c.paths.home)) continue
      // L'eccezione sta nel .codex/config.toml del repo, che Codex legge solo se l'account si fida della cartella.
      const dir = l.root ?? l.project
      const mine = trust(prof.projects, dir)
      const row = { name, dir: l.project, want: ov }
      if (mine.includes('trusted')) p.rows.push({ ...row, now: ov, state: 'ok' })
      else if (mine.includes('untrusted'))
        p.rows.push({ ...row, now, state: 'manual', detail: tr('questo account segna il repo come non fidato, quindi Codex ignora le eccezioni: aprilo in una sessione Orca con questo account e conferma la fiducia', 'this account marks the repo as untrusted, so Codex ignores the exceptions: open it in an Orca session with this account and confirm the trust') })
      else {
        const ready = o.applied || trust(up.projects, dir).includes('trusted')
        p.rows.push({ ...row, now, state: ready ? 'waiting' : 'plan', detail: ready ? tr(`manca la fiducia per il repo. ${waiting}`, `trust for the repo is missing. ${waiting}`) : tr('manca la fiducia per il repo in ~/.codex/config.toml: la aggiunge Riallinea', 'trust for the repo is missing in ~/.codex/config.toml: Realign adds it') })
      }
    }
  }
}

// ---------------- Testi ----------------

export const orcaNote = (p: OrcaMcpProfile, r: OrcaMcpRow): string => `${orcaLabel(p)}: ${r.detail ?? ''}`

/** Gli avvisi di un piano degli interruttori: cosa succede in Orca dopo l'applicazione, un avviso per profilo. */
export function orcaPlanWarnings(profiles: OrcaMcpProfile[], short: (p: string) => string): string[] {
  const out: string[] = []
  for (const p of profiles) {
    const list = (state: OrcaMcpRow['state']) => p.rows.filter((r) => r.state === state).map((r) => (r.dir ? tr(`${r.name} in ${short(r.dir)}`, `${r.name} in ${short(r.dir)}`) : r.name)).join(', ')
    const manual = list('manual')
    const waiting = list('waiting')
    if (manual)
      out.push(
        tr(
          `${orcaLabel(p)}: dopo l'applicazione resta da sistemare a mano ${manual}, perché Orca non offre un modo per farlo da fuori. I comandi pronti sono in Elementi → Archivio e backup, «Server MCP in Orca»`,
          `${orcaLabel(p)}: after applying, ${manual} still needs fixing by hand, because Orca offers no way to do it from outside. The commands are ready in Items → Library and backups, “MCP servers in Orca”`
        )
      )
    if (waiting)
      out.push(
        p.app === 'orca-claude'
          ? tr(`${orcaLabel(p)}: si allinea da solo all'avvio della prossima sessione Orca (${waiting})`, `${orcaLabel(p)}: aligns by itself when the next Orca session starts (${waiting})`)
          : tr(`${orcaLabel(p)}: si allinea da solo quando Orca riparte o alla prossima sessione con questo account (${waiting})`, `${orcaLabel(p)}: aligns by itself when Orca restarts or at the next session with this account (${waiting})`)
      )
  }
  return out
}
