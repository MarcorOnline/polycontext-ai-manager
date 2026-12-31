// Mirroring: una skill distribuita da claude.ai o da un plugin non si sposta. In archivio va un riferimento generato (adapter di
// bridge.ts) che gli altri agenti ricevono con i collegamenti di sempre. Qui si trova l'originale, si calcola il testo del
// riferimento e si dice quando il mirroring è fermo. Le scritture restano ai piani: adozione, riallineamento, fine gestione.
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { appBudget, isLoaded, locMap } from '@shared/budget'
import { shareSource, validSkillName } from '@shared/inventorySets'
import { tr } from '@shared/i18n'
import type { AppId, Instance, Inventory, ManagedItemStatus, MirrorSource, MirrorStatus, SkillTargetId } from '@shared/types'
import { normalize, readText } from '../core/fsutil'
import { bridgeTools } from '../paths/resolver'
import { scan } from '../scanner'
import { adapter, type Runtimes } from './bridge'
import { inspectHooks } from './bridgeHooks'
import type { Ctx, CtxOptions, SyncEngineOptions } from './context'
import { inspect, samePath } from './fsops'
import { key, readSource } from './skillReferences'

/** Lo stato di un mirroring con il testo da scrivere in archivio: resta nel main. */
export interface Mirror extends MirrorStatus {
  text?: string
}

export type MirrorOptions = CtxOptions & Pick<SyncEngineOptions, 'getProfiles'>

/** Il SKILL.md dell'archivio è il riferimento generato da Poly, non una skill scritta da qualcun altro. */
export const isReference = (skill?: string) => /^<!-- PolyContext skill reference /m.test(skill ?? '')

/** Skill in mirroring con il riferimento al suo posto (o cancellato): se qualcuno ci ha scritto una skill, si tratta come le altre. */
export async function isMirrored(c: Ctx, name: string): Promise<boolean> {
  if (!c.manifest.skills[name]?.mirror) return false
  const text = await readText(path.join(c.root, 'skills', name, 'SKILL.md'))
  return text === undefined || isReference(text)
}

/** Le skill con il mirroring fermo: niente collegamenti finché non riparte. Una riscritta li tiene, in attesa di una scelta. */
export const suspendedMirrors = (mirrors?: Map<string, Mirror>): Set<string> => new Set([...(mirrors ?? [])].filter(([, m]) => m.problem && !m.rewritten).map(([name]) => name))

const real = async (p: string) => normalize(await fs.realpath(p).catch(() => p))
/** Due cartelle delle skill che sono la stessa: un riferimento nella prima arriverebbe anche a chi legge la seconda. */
export async function sameFolder(dir: string, others: string[]): Promise<boolean> {
  const at = await real(dir)
  return (await Promise.all(others.map(real))).includes(at)
}

const AGENT = { claude: 'Claude', codex: 'Codex' }
export const otherAgent = (from: MirrorSource['from']) => (from === 'claude' ? 'codex' : 'claude')
/** Una cartella sola per tutti: ~/.agents/skills arriva a Codex e agli altri strumenti, ~/.claude/skills a Claude, OpenCode e Cursor. */
export const mirrorTarget = (from: MirrorSource['from']): SkillTargetId => (from === 'claude' ? 'agents' : 'claude')

/** Inventario a livello utente (e di un progetto, se la skill è attiva solo lì), letto adesso. */
export async function mirrorScan(c: Ctx, repo?: string): Promise<Inventory> {
  const { native } = c.opts.getSettings()
  return (await scan({ native, roots: repo ? [repo] : [], maxDepth: 0, excludeDirs: [] }, c.paths)).inventory
}

/** Il testo del riferimento, uguale per lo stesso stato delle app: nessun dato del progetto, altrimenti cambierebbe di continuo. */
export async function describeMirror(c: Ctx, opts: MirrorOptions, inv: Inventory, name: string, m: MirrorSource, tools: Runtimes, chosen?: Instance): Promise<Mirror> {
  const out: Mirror = { from: m.from, source: m.source, label: m.source.replace(/^plugin:/, '').split('@')[0] }
  const locs = locMap(inv)
  const found = chosen ? [chosen] : inv.instances.filter((i) => i.kind === 'skill' && i.name === name && i.source === m.source &&
    (i.source !== 'claude.ai' || i.synced) && locs.get(i.locationId)?.consumers.includes(m.from))
  const s = found.find(isLoaded) ?? found[0]
  if (!s) return { ...out, problem: tr(`${AGENT[m.from]} non ha più questa skill`, `${AGENT[m.from]} no longer has this skill`) }
  out.path = s.path
  const app = otherAgent(m.from)
  const active = appBudget(inv, new Map(), app).items.map((i) => i.inst)
  // Una copia con lo stesso nome nell'altro agente ha la precedenza: due farebbero confusione.
  const own = active.find((i) => i.kind === 'skill' && !i.mirror && key(i.name) === key(name) && !samePath(i.realPath, path.join(c.root, 'skills', name)))
  if (own) return { ...out, problem: tr(`${AGENT[app]} ha già una skill con questo nome`, `${AGENT[app]} already has a skill with this name`) }
  const loc = locs.get(s.locationId)!
  const src = await readSource(c.paths, s, loc, inv.instances.filter((i) => i.kind === 'mcp'))
  if (src.problem) return { ...out, problem: src.problem === 'external'
    ? tr('La skill originale sta in una cartella esterna o reindirizzata', 'The original skill is in an external or redirected folder')
    : tr('Ha vincoli di invocazione che gli altri agenti non rispetterebbero, o metadati non leggibili', 'It has invocation restrictions that other agents would not respect, or unreadable metadata') }
  let hooks: string | undefined
  if (src.plugin) {
    hooks = await inspectHooks(c.paths.home, src.plugin, tools, [], src.from, m.source.slice(7))
    if (hooks && hooks !== tr('avviso di migrazione Claude escluso', 'Claude migration notice skipped')) hooks = tr('hook del plugin esclusi', 'plugin hooks not included')
  }
  const { text, reason } = adapter(app, src.from, s, src.plugin, src.body, tools, active.filter((i) => i.kind === 'mcp'), opts.getProfiles?.() ?? [], hooks, src.required)
  return { ...out, text, note: reason }
}

/** Tutti i mirroring dell'archivio. Senza, niente scansione. */
export async function readMirrors(c: Ctx, opts: MirrorOptions): Promise<Map<string, Mirror>> {
  const out = new Map<string, Mirror>()
  const entries = Object.entries(c.manifest.skills).flatMap(([name, e]) => (e.mirror ? [[name, e.mirror] as const] : []))
  if (!entries.length) return out
  const inv = await mirrorScan(c)
  const tools = await bridgeTools()
  for (const [name, m] of entries) {
    const mirror = await describeMirror(c, opts, inv, name, m, tools)
    const text = await readText(path.join(c.root, 'skills', name, 'SKILL.md'))
    if (text !== undefined && !isReference(text)) {
      mirror.rewritten = true
      mirror.problem = tr('Al posto del riferimento c’è una skill scritta da altri. In Archivio e backup scegli se tornare al mirroring o tenerla, togliendola dall’archivio',
        'The reference was replaced by a skill written by someone else. In Library and backups choose whether to go back to mirroring, or keep it by removing it from the library')
    } else if (mirror.text) mirror.stale = text !== mirror.text
    out.set(name, mirror)
  }
  return out
}

/** Stato di una skill in mirroring: le stesse destinazioni delle altre, ma non riceve modifiche da fuori. */
export function mirrorItem(item: ManagedItemStatus, m: Mirror): ManagedItemStatus {
  const { text: _text, ...mirror } = m
  // Una skill omonima dell'altro agente è sua: non è un doppione da spostare.
  item = { ...item, duplicates: [] }
  if (m.problem) return { ...item, mirror, targets: item.targets.map(({ target, path }) => ({ target, path, state: m.rewritten ? 'conflict' : 'suspended', detail: m.problem })) }
  // Prima si rigenera il riferimento: i collegamenti che lo aspettano tornano validi da soli.
  if (item.ssotMissing) return { ...item, mirror, targets: [] }
  return {
    ...item,
    mirror,
    targets: item.targets.map((t) => ['external-edit', 'copy-same', 'outdated', 'conflict'].includes(t.state)
      ? { ...t, state: 'conflict', detail: tr('al posto del collegamento c’è una cartella', 'there is a folder where the link should be') } : t)
  }
}

/** Collegamenti di Poly Bridge a una skill nei progetti: tutti, o solo quelli di un progetto. */
export async function repoReferences(inv: Inventory, source: Instance, repo?: string): Promise<{ dir: string; project: string; consumers: AppId[] }[]> {
  const locs = new Map(inv.locations.map((l) => [l.id, l]))
  const out: { dir: string; project: string; consumers: AppId[] }[] = []
  for (const i of inv.instances) {
    const { project, consumers = [] } = locs.get(i.locationId) ?? {}
    if (i.source !== 'poly-reference' || i.mirror || i.referenceTo !== source.id || !project || (repo && !samePath(project, repo))) continue
    if ((await inspect(i.path)).kind === 'link' && !out.some((o) => samePath(o.dir, i.path))) out.push({ dir: i.path, project, consumers })
  }
  return out
}

/** La sorgente da registrare, o perché non si può. */
export function mirrorSource(inst: Instance, app: 'claude' | 'codex'): MirrorSource {
  const source = shareSource(inst)
  if (!source || !validSkillName(inst.name)) throw new Error(tr('Questa skill non si può portare in archivio.', 'This skill cannot be brought into the library.'))
  return { from: app, source }
}
