// Stato degli elementi dell'archivio: confronto fra l'archivio e ciò che c'è in ogni app, copie rimesse dagli installatori
// e ultima versione concordata.
import fsSync, { promises as fs } from 'node:fs'
import path from 'node:path'
import type { InstructionsTargetId, ItemDefault, ManagedItemStatus, McpTargetId, SkillTargetId, SyncStatus, SyncTargetId, TargetStatus } from '@shared/types'
import { tr } from '@shared/i18n'
import { exists, expandHome, isDir, readText } from '../core/fsutil'
import { isTracked } from '../core/gitIndex'
import { originText, rewroteThroughLink, skillOrigin } from '../scanner/origin'
import { findImports } from '../scanner/parsers'
import { dirHash, fileHash, inspect, isHardlinkOf, itemHash, pointsTo, samePath } from './fsops'
import { defHash, fromTarget, literalSecrets, mcpFile, openCodeOnly, readClaudeServers, readDef, readEntry, sameEntry, unsupported, viewHash, type McpDef } from './mcp'
import { isActive, isUserFile, withDefault } from './scope'
import type { StateFile, ItemRecord } from './store'
import { NOT_A_PROJECT, targetPath, openCodeOnlyText, codexAlternative, tilde, hasTarget, noOpenCode, type Ctx } from './context'

/**
 * Skill dell'archivio che un installatore (o una copia a mano) ha rimesso nei progetti:
 * - reinstalled: cartella vera in .claude/skills o .agents/skills con il nome di una skill dell'archivio;
 * - rewrites: installatore rieseguito dopo che la skill è stata portata fuori, che ha scritto attraverso il collegamento
 *   (manifest più recente del collegamento e file dell'archivio uguali ai suoi), non ancora segnalato.
 */
export async function installerChecks(state: StateFile, c: Ctx): Promise<{ reinstalled: string[]; rewrites: { key: string; link: string; label: string; at: number }[] }> {
  const reinstalled: string[] = []
  const rewrites: { key: string; link: string; label: string; at: number }[] = []
  const names = Object.keys(c.manifest.skills)
  if (!names.length) return { reinstalled, rewrites }
  const home = c.paths.home
  for (const proj of (await c.opts.getProjects?.()) ?? []) {
    if (samePath(proj, home) || isUserFile(c.paths, proj) || NOT_A_PROJECT.test(path.basename(proj))) continue
    const rel = path.relative(c.root, proj)
    if (!rel || (!rel.startsWith('..') && !path.isAbsolute(rel))) continue
    for (const sub of ['.claude', '.agents']) {
      const dir = path.join(proj, sub, 'skills')
      let ents: fsSync.Dirent[] = []
      try {
        ents = await fs.readdir(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const e of ents) {
        const name = names.find((n) => n.toLowerCase() === e.name.toLowerCase())
        if (!name) continue
        const full = path.join(dir, e.name)
        const ssot = path.join(c.root, 'skills', name)
        const key = `skill:${name}`
        if (e.isSymbolicLink()) {
          if (!(await pointsTo(full, ssot))) continue
          const seen = state.items[key]?.rewrites?.[full.toLowerCase()] ?? 0
          const r = await rewroteThroughLink(dir, e.name, ssot, seen)
          if (r) rewrites.push({ key, link: full, ...r })
          continue
        }
        if (!e.isDirectory()) continue
        const md = path.join(full, 'SKILL.md')
        if (!(await exists(md))) continue
        const origin = originText(await skillOrigin(full, (await readText(md)) ?? '', proj))
        const dflt = c.manifest.skills[name].default ?? 'on'
        const effect = !isActive(c.manifest, key, proj)
          ? tr('qui potrebbe restare attiva anche se nell’archivio è spenta per questo progetto', 'it may stay on here even though the library has it off for this project')
          : dflt === 'on'
            ? tr('qui potrebbe essere caricata insieme alla copia generale dell’archivio', 'it could load here alongside the library’s general copy')
            : tr('occupa il posto del collegamento all’archivio', 'it takes the place of the link to the library')
        const where = tilde(full, home)
        const tracked = await isTracked(full)
        reinstalled.push(
          tr(
            `${name}: copia in ${where}${origin ? `, installata da ${origin}` : ''}${tracked ? ', versionata in git' : ''}: ${effect}. Verifica quale copia usa il progetto prima di spostarla nel backup o lasciarne la gestione all’installatore`,
            `${name}: copy in ${where}${origin ? `, installed by ${origin}` : ''}${tracked ? ', tracked in git' : ''}: ${effect}. Check which copy the project uses before moving it to backup or leaving it to the installer`
          )
        )
      }
    }
  }
  return { reinstalled, rewrites }
}

function ssotChanged(rec: ItemRecord | undefined, ssotHash: string): boolean {
  return !rec?.ssotHash || rec.ssotHash !== ssotHash
}

export async function checkSkill(state: StateFile, c: Ctx, name: string, targets: SkillTargetId[], dflt?: ItemDefault): Promise<ManagedItemStatus> {
  const key = `skill:${name}`
  const ssot = path.join(c.root, 'skills', name)
  const ssotMissing = !(await isDir(ssot))
  const ssotHash = ssotMissing ? '' : await dirHash(ssot)
  const rec = state.items[key]
  const out: TargetStatus[] = []
  for (const t of targets) {
    const p = targetPath(c.paths, t, name)
    if (dflt === 'off') {
      // Spenta di default: nessun collegamento globale, solo quelli nei repo che la accendono.
      const o = await inspect(p)
      if (o.kind === 'link' && (await pointsTo(p, ssot))) out.push({ target: t, path: p, state: 'off-default', detail: tr('collegamento globale da togliere: la skill è spenta di default', 'global link to remove: the skill is off by default') })
      else if (o.kind !== 'missing' && !ssotMissing && (await itemHash(p)) === ssotHash) out.push({ target: t, path: p, state: 'off-default', detail: tr('copia globale da togliere: la skill è spenta di default', 'global copy to remove: the skill is off by default') })
      continue
    }
    out.push({ target: t, path: p, ...(await classify(p, ssot, ssotHash, ssotMissing, rec, t, 'dir')) })
  }
  const duplicates: string[] = []
  const alt = codexAlternative(targets)
  if (alt) {
    const p = targetPath(c.paths, alt, name)
    if ((await inspect(p)).kind !== 'missing') duplicates.push(p)
  }
  return { key, kind: 'skill', name, ssotPath: ssot, ssotMissing, targets: out, destinations: targets, duplicates, default: dflt }
}

export async function checkInstructions(state: StateFile, c: Ctx, name: string, file: string, targets: InstructionsTargetId[]): Promise<ManagedItemStatus> {
  const key = `instructions:${name}`
  const ssot = path.join(c.root, file)
  const ssotMissing = !(await exists(ssot))
  const ssotHash = ssotMissing ? '' : await fileHash(ssot)
  const rec = state.items[key]
  const out: TargetStatus[] = []
  let codexOk = false
  // codex-agents prima: CLAUDE.md può importarlo.
  for (const t of [...targets].sort((a, b) => Number(a !== 'codex-agents') - Number(b !== 'codex-agents'))) {
    const p = targetPath(c.paths, t, name)
    if (t === 'claude-md') out.push({ target: t, path: p, ...(await claudeMdState(c, p, ssot, targets, codexOk)) })
    else {
      const r = await classify(p, ssot, ssotHash, ssotMissing, rec, t, 'file')
      codexOk = r.state === 'ok'
      out.push({ target: t, path: p, ...r })
    }
  }
  return { key, kind: 'instructions', name: name === 'global' ? tr('AGENTS.md globale', 'Global AGENTS.md') : name, ssotPath: ssot, ssotMissing, targets: out, duplicates: [] }
}

export async function checkMcp(state: StateFile, c: Ctx, name: string, targets: McpTargetId[], dflt?: ItemDefault): Promise<ManagedItemStatus> {
  const key = `mcp:${name}`
  const ssot = mcpFile(c.root, name)
  const notes: string[] = []
  let def: McpDef | undefined
  try {
    def = await readDef(ssot)
  } catch (e) {
    notes.push((e as Error).message)
  }
  const rec = state.items[key]
  const ssotHash = def ? defHash(def) : ''
  const out: TargetStatus[] = []
  for (const t of targets) {
    if (!hasTarget(c, t)) {
      notes.push(noOpenCode(name))
      continue
    }
    const p = targetPath(c.paths, t, name)
    if (dflt === 'off' && t === 'mcp-claude') {
      // Spento di default: Claude lo riceve solo nelle voci dei progetti che lo accendono.
      const cur = await readEntry(t, p, name).catch(() => undefined)
      if (cur) out.push({ target: t, path: p, state: 'off-default', detail: tr('voce utente da togliere: il server è spento di default', 'user entry to remove: the server is off by default') })
    } else out.push({ target: t, path: p, ...(await classifyMcp(t, p, name, def && withDefault(def, t, dflt), ssotHash, rec)) })
    if (def) for (const r of unsupported(def, t)) notes.push(r)
  }
  if (def && dflt === 'off' && targets.includes('mcp-codex')) {
    for (const h of c.paths.orca.codexHomes) {
      const e = await readEntry('mcp-codex', path.join(h, 'config.toml'), name).catch(() => undefined)
      if (e && e.enabled !== false) {
        const acc = path.basename(path.dirname(h)).slice(0, 8)
        notes.push(
          tr(
            `Orca·Codex (account ${acc}) ha ancora ${name} acceso a livello utente: Orca copia le voci nuove, non è verificato che aggiorni quelle esistenti`,
            `Orca·Codex (account ${acc}) still has ${name} on at the user level: Orca copies new entries, but it's not verified that it updates existing ones`
          )
        )
      }
    }
  }
  if (def && dflt !== 'off' && targets.includes('mcp-claude')) {
    const want = viewHash(def, 'mcp-claude')
    for (const h of c.paths.orca.claudeHomes) {
      const e = (await readClaudeServers(path.join(h, '.claude.json')).catch(() => undefined))?.user[name]
      if (!e || viewHash(fromTarget('mcp-claude', e), 'mcp-claude') !== want)
        notes.push(tr('Orca·Claude ha ancora la versione precedente: la riceve al prossimo avvio di una sessione Orca', 'Orca·Claude still has the previous version: it gets the new one the next time an Orca session starts'))
    }
    const projects = (await readClaudeServers(c.paths.claude.stateJson).catch(() => undefined))?.projects ?? {}
    for (const [proj, servers] of Object.entries(projects))
      if (servers[name] && viewHash(fromTarget('mcp-claude', servers[name]), 'mcp-claude') !== want)
        notes.push(
          tr(
            `Nel progetto ${tilde(proj, c.paths.home)} c'è una definizione locale diversa, che lì ha la precedenza`,
            `The project ${tilde(proj, c.paths.home)} has a different local definition, which takes precedence there`
          )
        )
  }
  return { key, kind: 'mcp', name, ssotPath: ssot, ssotMissing: !def, targets: out, destinations: targets, duplicates: [], notes: [...new Set(notes)], default: dflt }
}

async function classifyMcp(
  t: McpTargetId,
  p: string,
  name: string,
  def: McpDef | undefined,
  ssotHash: string,
  rec: ItemRecord | undefined
): Promise<Omit<TargetStatus, 'target' | 'path'>> {
  if (!def) return { state: 'conflict', detail: tr("l'elemento non è più nell'archivio", 'the item is no longer in the library') }
  let entry: Record<string, unknown> | undefined
  try {
    entry = await readEntry(t, p, name)
  } catch (e) {
    return { state: 'conflict', detail: tr(`file non leggibile: ${(e as Error).message}`, `unreadable file: ${(e as Error).message}`) }
  }
  if (!entry) return { state: 'missing' }
  const actual = fromTarget(t, entry)
  const h = viewHash(actual, t)
  if (sameEntry(t, entry, def)) return { state: 'ok' }
  if (t === 'mcp-opencode' && openCodeOnly(entry)) return { state: 'conflict', detail: openCodeOnlyText() }
  const trec = rec?.targets[t]
  if (trec && trec.hash === h) return { state: 'outdated', detail: tr("l'archivio è più recente", 'the library is newer') }
  const secrets = literalSecrets(actual)
  if (secrets.length)
    return {
      state: 'conflict',
      detail: tr(
        `contiene un segreto in chiaro (${secrets.join(', ')}): spostalo in una variabile d'ambiente`,
        `contains a plain-text secret (${secrets.join(', ')}): move it to an environment variable`
      )
    }
  if (!trec) return { state: 'conflict', detail: tr("diverso dalla versione dell'archivio", 'differs from the library version') }
  const archiveMoved = trec.base ? trec.base !== ssotHash : ssotChanged(rec, ssotHash)
  if (!archiveMoved) return { state: 'external-edit', detail: tr('modificato fuori da PolyContext', 'changed outside PolyContext') }
  return { state: 'conflict', detail: tr("modificati sia l'archivio sia questa configurazione", 'both the library and this configuration were changed') }
}

async function classify(
  p: string,
  ssot: string,
  ssotHash: string,
  ssotMissing: boolean,
  rec: ItemRecord | undefined,
  t: SyncTargetId,
  expect: 'dir' | 'file'
): Promise<Omit<TargetStatus, 'target' | 'path'>> {
  const o = await inspect(p)
  if (ssotMissing) return { state: 'conflict', detail: tr("l'elemento non è più nell'archivio", 'the item is no longer in the library') }
  if (o.kind === 'missing') return { state: 'missing' }
  if (o.kind === 'link') {
    if (!o.broken && (await pointsTo(p, ssot))) return { state: 'ok', mode: expect === 'dir' && process.platform === 'win32' ? 'junction' : 'symlink' }
    return { state: 'wrong-link', detail: o.broken ? tr(`link rotto verso ${o.target}`, `broken link to ${o.target}`) : tr(`punta a ${o.target}`, `points to ${o.target}`) }
  }
  if (o.kind !== expect) return { state: 'conflict', detail: expect === 'dir' ? tr('al posto della cartella c’è un file', 'there is a file where the folder should be') : tr('al posto del file c’è una cartella', 'there is a folder where the file should be') }
  if (expect === 'file' && (await isHardlinkOf(p, ssot))) return { state: 'ok', mode: 'hardlink' }
  const h = await itemHash(p)
  const trec = rec?.targets[t]
  if (h === ssotHash) return trec?.mode === 'copy' ? { state: 'ok', mode: 'copy' } : { state: 'copy-same', detail: tr('copia identica, non collegata', 'identical copy, not linked') }
  const targetChanged = !trec || trec.hash !== h
  if (!targetChanged) return { state: 'outdated', mode: trec?.mode, detail: tr("l'archivio è più recente", 'the library is newer') }
  if (!ssotChanged(rec, ssotHash)) return { state: 'external-edit', detail: tr('modificata fuori da PolyContext', 'changed outside PolyContext') }
  return { state: 'conflict', detail: tr("modificati sia l'archivio sia questa copia", 'both the library and this copy were changed') }
}

async function claudeMdState(c: Ctx, p: string, ssot: string, targets: SyncTargetId[], codexOk: boolean): Promise<Omit<TargetStatus, 'target' | 'path'>> {
  const o = await inspect(p)
  if (o.kind === 'missing') return { state: 'missing', mode: 'import' }
  if (o.kind !== 'dir' && (await pointsTo(p, ssot))) return { state: 'ok', mode: o.kind === 'link' ? 'symlink' : 'hardlink' }
  const text = (await readText(p)) ?? ''
  const codexPath = targetPath(c.paths, 'codex-agents', 'global')
  for (const imp of findImports(text)) {
    const abs = path.resolve(path.dirname(p), expandHome(imp, c.paths.home))
    if (await pointsTo(abs, ssot)) return { state: 'ok', mode: 'import', detail: tr(`importa ${imp}`, `imports ${imp}`) }
    if (codexOk && targets.includes('codex-agents') && samePath(abs, codexPath)) return { state: 'ok', mode: 'import', detail: tr(`importa ${imp}`, `imports ${imp}`) }
  }
  return { state: 'no-import', mode: 'import', detail: tr("non importa le istruzioni dell'archivio", "doesn't import the library's instructions") }
}

/** Aggiorna il riferimento "ultima versione concordata" solo per gli elementi senza divergenze di contenuto. */
export async function recordClean(state: StateFile, st: SyncStatus): Promise<void> {
  for (const item of st.items) {
    if (item.ssotMissing) continue
    const busy = item.targets.some((t) => t.state === 'external-edit' || t.state === 'outdated' || t.state === 'conflict' || t.state === 'off-default')
    if (busy) continue
    const rec = (state.items[item.key] ??= { targets: {} })
    if (item.kind === 'mcp') {
      const def = await readDef(item.ssotPath).catch(() => undefined)
      if (!def) continue
      rec.ssotHash = defHash(def)
      for (const t of item.targets) if (t.state === 'ok') rec.targets[t.target] = { hash: viewHash(withDefault(def, t.target as McpTargetId, item.default), t.target as McpTargetId), base: rec.ssotHash }
      continue
    }
    const h = item.kind === 'skill' ? await dirHash(item.ssotPath) : await fileHash(item.ssotPath)
    rec.ssotHash = h
    for (const t of item.targets) if (t.state === 'ok' && t.mode !== 'import') rec.targets[t.target] = { hash: h, mode: t.mode }
  }
}
