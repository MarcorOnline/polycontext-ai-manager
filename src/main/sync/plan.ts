// Base di ogni piano: anteprima registrata con i suoi dati interni, aggiunta delle operazioni e delle modifiche puntuali,
// e i motivi per cui un piano non si applica senza chiedere (autoApplyBlock).
import type { HookChange } from './bridgeHooks'
import type { Reference } from './skillReferences'
import type { BridgeTarget, ItemDefault, McpTargetId, MirrorSource, ScopeAppId, SyncAction, SyncPlan, SyncTargetId } from '@shared/types'
import { tr } from '@shared/i18n'
import { defaultChecks } from '@shared/plans'
import { normalize } from '../core/fsutil'
import { isTracked } from '../core/gitIndex'
import { fingerprint } from './fsops'
import { entryFp, readJsonPath, readTomlTable, type McpDef } from './mcp'
import { deniesMcp } from './claudeSettings'
import { checkRepoTarget } from './configFiles'
import { docTextFp, docValueFp, type FileEdit } from './configEdit'
import type { ClaudeInstallation } from './plugins'
import { isUserFile, type PlannedEdit, type RepoEdit } from './scope'
import { readSkillToggle } from './userDefaults'
import type { Manifest } from './store'
import type { CloudOp } from './planCloud'
import { tilde, type Ctx, type CtxOptions } from './context'

export interface Internal {
  restoreHooks?: HookChange
  restoreReference?: { expected?: string; next?: string }
  reference?: Reference
  fp?: string
  source?: string
  sourceFp?: string
  targets?: SyncTargetId[]
  /** adopt: destinazioni già a posto, senza azione. */
  satisfied?: SyncTargetId[]
  replaceAll?: boolean
  group?: string
  backupId?: string
  /** Ripristino di un collegamento in un progetto: se la cartella non c'è più, non si ricrea. */
  project?: string
  entryIndex?: number
  /** Voce MCP: fp è l'impronta della voce, non del file (che Claude riscrive di continuo). */
  mcp?: { t: McpTargetId; name: string }
  mcpDef?: McpDef
  mcpSrc?: { realPath: string; hash: string }
  /** Piano degli interruttori: manifest da salvare e impronta di quello su cui è stato calcolato. */
  manifest?: Manifest
  manifestFp?: string
  /** Modifica puntuale in un repo o in un file di configurazione, con l'impronta del valore attuale. */
  edit?: RepoEdit
  editFp?: string
  /** adopt: default da registrare e progetti in cui resta acceso (eccezioni). */
  adoptDefault?: ItemDefault
  repos?: string[]
  /** uninstall: l'installazione da togliere, i file che il comando cambia (copiati nel backup) e la cartella da cui lanciarlo. */
  uninstall?: { inst: ClaudeInstallation; files: string[]; cwd: string }
  /** uninstall da Codex: il plugin e la sua cartella in cache, che il comando cancella. */
  uninstallCodex?: { id: string; dir: string }
  /**
   * install: il plugin da installare nell'agente `to`, con l'impronta di ciò che esegue e il marketplace da registrare. from: la copia
   * dell'altro agente. Senza hash arriva da un altro PC («I tuoi PC»): qui non c'è una copia da confrontare, e `add` è la sua sorgente.
   */
  install?: { id: string; to: ScopeAppId; from?: string; hash?: string; add?: { source: string; ref?: string } }
  /** adopt di un plugin: solo la voce nel manifest. */
  pluginEntry?: boolean
  /** Id dell'operazione che deve riuscire prima di questa. */
  needs?: string
  /** Id dell'operazione che viene dopo ma che va scelta insieme a questa: la skill che esce dall'archivio, per i suoi collegamenti nei progetti. */
  with?: string
  /** Il plugin che deve essere ancora installato e acceso in Claude e Codex quando si applica. */
  both?: string
  /** rules: il testo di rules.yaml da scrivere (l'impronta del file di partenza è in fp). */
  rulesText?: string
  /** adopt e mirror: il riferimento da scrivere in archivio al posto di una copia. */
  mirror?: { source: MirrorSource; text: string }
  /** retire della cartella di una skill rinominata: il nome vecchio da togliere dal manifest. */
  dropSkill?: string
  /** edit: la modifica a un file di configurazione (proponi_modifica), con l'impronta di quello che cambia. */
  fileEdit?: FileEdit
  /** cloud: l'elemento da portare alla versione di GitHub, o a quella del backup. */
  cloud?: CloudOp
  /** L'elemento di GitHub a cui appartiene l'operazione, per gli eventi cloudApplied e cloudUndone (undo). */
  cloudKey?: string
  undo?: boolean
}

export type Gate = Pick<Internal, 'needs' | 'with' | 'both' | 'cloudKey' | 'undo'>

export interface PlanRecord {
  references?: { target: BridgeTarget; repo: string; only?: string[]; remove: boolean; sourceIds?: string[] }
  /** Anche un accesso negato impedisce di applicare da solo il resto della proposta. */
  repoAccessRequested?: boolean
  /** Archivio scelto al momento del trascinamento. */
  libraryRoot?: string
  plan: SyncPlan
  internals: Map<string, Internal>
  expires: number
}

/** Quello che riceve un piano: le opzioni e le anteprime in attesa. */
export interface PlanEnv {
  opts: CtxOptions
  plans: Map<string, PlanRecord>
}

export function newPlan(plans: PlanEnv['plans'], kind: SyncPlan['kind']): PlanRecord {
  const now = Date.now()
  for (const [id, r] of plans) if (r.expires < now) plans.delete(id)
  const rec: PlanRecord = {
    plan: { id: `${kind}-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`, kind, createdAt: new Date(now).toISOString(), actions: [], warnings: [] },
    internals: new Map(),
    expires: now + 30 * 60_000
  }
  plans.set(rec.plan.id, rec)
  return rec
}

export function push(rec: PlanRecord, a: Omit<SyncAction, 'id'> & { id?: string }, internal: Internal = {}): void {
  const id = a.id ?? `${a.op}:${a.itemKey}:${a.target ?? a.path}`
  rec.plan.actions.push({ ...a, id })
  rec.internals.set(id, internal)
}

/** fp: impronta attesa al momento di applicare, se diversa da quella di adesso (es. 'missing' dove il piano toglie prima la copia). */
export async function pushEdit(c: Ctx, rec: PlanRecord, e: PlannedEdit, fp?: string, extra: Gate = {}): Promise<void> {
  const ed = e.edit
  const where = ed.kind === 'link' || ed.kind === 'unlink' ? ed.path : ed.file
  const sub =
    ed.kind === 'json'
      ? ed.keyPath.join('/')
      : ed.kind === 'jsonList'
        ? `${ed.keyPath.join('/')}/${ed.item}`
        : ed.kind === 'deny'
          ? `deniedMcpServers/${ed.name}`
        : ed.kind === 'toml'
          ? ed.keys.join('/')
          : ed.kind === 'skillToggle'
            ? `skills/config/${ed.name}`
            : ''
  const id = `${e.op}:${e.itemKey}:${where}${sub ? `#${sub}` : ''}`
  if (rec.internals.has(id)) return
  // Rete di sicurezza: un'eccezione "per repo" non finisce mai in un file utente (il repo è la home o sta dentro ~/.claude, ~/.codex).
  const paths = await c.opts.getPaths()
  if (e.op === 'repo' && isUserFile(paths, where)) {
    const w = tr(`${tilde(where, paths.home)}: è un file utente (la cartella è la home), qui non si scrivono eccezioni per repo`, `${tilde(where, paths.home)}: it's a user file (the folder is the home), per-repo exceptions aren't written here`)
    if (!rec.plan.warnings.includes(w)) rec.plan.warnings.push(w)
    return
  }
  push(rec, { id, op: e.op, itemKey: e.itemKey, path: where, detail: e.detail, auto: e.auto, backup: ed.kind !== 'link' && ed.kind !== 'unlink' }, { edit: ed, editFp: fp ?? (await editFp(ed)), ...extra })
}

/**
 * Perché un piano in anteprima non si può applicare senza chiedere (undefined: si può). Basso rischio: ogni operazione
 * spuntata ha il backup e riguarda file non versionati in git, niente da installare o disinstallare, e nelle modifiche
 * ai file nessuna chiave che esegue comandi, dà permessi o aggiunge server. Un piano che aggiunge o cambia un server MCP
 * aspetta sempre l'utente: la voce avvia un programma o si collega a un indirizzo.
 */
export async function autoApplyBlock(env: PlanEnv, planId: string): Promise<string | undefined> {
  const rec = env.plans.get(planId)
  if (!rec) return tr('l’anteprima è scaduta', 'the preview has expired')
  const kind = rec.plan.kind
  if (kind === 'install' || kind === 'plugin' || kind === 'uninstall') return tr('installa o disinstalla qualcosa', 'it installs or uninstalls something')
  if (kind === 'delete') return tr('elimina qualcosa', 'it deletes something')
  if (kind === 'restore') return tr('è un ripristino', 'it is a restore')
  // Le novità degli altri PC hanno la loro regola (autoApplies) e non passano mai dal copilota.
  if (kind === 'cloud') return tr('porta novità dagli altri PC', 'it brings news from your other computers')
  if (rec.repoAccessRequested) return tr('la modifica richiede il tuo consenso sul progetto', 'this project change needs your approval')
  if (rec.references) return tr('la condivisione delle skill richiede conferma', 'skill sharing requires confirmation')
  const ids = defaultChecks(rec.plan)
  const chosen = rec.plan.actions.filter((a) => ids.has(a.id))
  if (!chosen.length) return tr('nessuna operazione', 'no operations')
  const home = (await env.opts.getPaths()).home
  for (const a of chosen) {
    if (!a.backup) return tr(`«${a.detail}» non ha un backup`, `“${a.detail}” has no backup`)
    const int = rec.internals.get(a.id) ?? {}
    if (int.mcp && a.op !== 'unlink') return tr(`cambia il server MCP ${int.mcp.name} in ${tilde(a.path, home)}`, `it changes the MCP server ${int.mcp.name} in ${tilde(a.path, home)}`)
    const real = int.fileEdit?.real
    if ((await isTracked(a.path)) || (real && normalize(real) !== normalize(a.path) && (await isTracked(real))))
      return tr(`${tilde(a.path, home)} è versionato in git`, `${tilde(a.path, home)} is versioned in git`)
    if (int.fileEdit?.risky) return `${tilde(a.path, home)}: ${int.fileEdit.risky}`
  }
  return undefined
}

/** Impronta del valore che una modifica sta per cambiare: serve a capire se è cambiato fra anteprima e applicazione. */
export async function editFp(e: RepoEdit): Promise<string> {
  switch (e.kind) {
    case 'link':
    case 'unlink':
      return fingerprint(e.path)
    case 'json':
      return entryFp(await readJsonPath(e.file, e.keyPath).catch(() => 'illeggibile'))
    case 'jsonList': {
      const cur = await readJsonPath(e.file, e.keyPath).catch(() => undefined)
      return String(Array.isArray(cur) && cur.map(String).includes(e.item))
    }
    case 'deny': {
      const cur = await readJsonPath(e.file, ['deniedMcpServers']).catch(() => undefined)
      return String(Array.isArray(cur) && cur.some(deniesMcp(e.name)))
    }
    case 'toml':
      return entryFp(await readTomlTable(e.file, e.keys).catch(() => 'illeggibile'))
    case 'skillToggle':
      return entryFp(await readSkillToggle(e.file, e.name).catch(() => 'illeggibile'))
    case 'doc':
      if (e.repo) await checkRepoTarget(e.repo, e.file)
      return docValueFp(e.file, e.key)
    case 'text':
      if (e.repo) await checkRepoTarget(e.repo, e.file)
      return docTextFp(e.file)
  }
}
