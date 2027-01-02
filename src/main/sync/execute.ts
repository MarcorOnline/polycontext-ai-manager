// Esecuzione di una singola operazione di un piano: controllo che nulla sia cambiato dopo l'anteprima (isStale), backup e scrittura.
// L'ordine delle operazioni, il manifest e il commit restano in engine.ts (executeRecord).
import { applyHooks, hookRepo } from './bridgeHooks'
import { applyReference, replaceReference } from './skillReferences'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { ItemDefault, LinkMode, McpTargetId, SyncAction, SyncItemKind, SyncTargetId } from '@shared/types'
import { targetApp } from '@shared/types'
import { tr } from '@shared/i18n'
import { maskLine } from '../console/mask'
import { exists, expandHome, isDir, readText } from '../core/fsutil'
import { copyItem, fingerprint, inspect, isHardlinkOf, itemHash, linkDir, linkFile, move, pointsTo, removeLink, samePath } from './fsops'
import {
  defHash,
  entryFp,
  extrasOf,
  fromTarget,
  literalSecrets,
  mcpFile,
  normalizeDef,
  onlyThere,
  readDef,
  readEntry,
  readJsonPath,
  readTomlTable,
  sameEntry,
  toTarget,
  viewFor,
  viewHash,
  writeDef,
  writeEntry,
  writeJsonPath,
  writeTomlTable,
  type McpDef
} from './mcp'
import { deniesMcp } from './claudeSettings'
import { executeFileEdit, fileEditFp, restoreDocText, restoreDocValue } from './configEdit'
import { excludeRef, gitLayout, projectOf, setExcluded } from './repo'
import { claudeInstallations, installedPlugins } from './plugins'
import { isActive, isUserFile, removedWhenOff, repoRulesKey, withDefault, type RepoEdit } from './scope'
import { isMirrored, isReference, mirrorTarget } from './mirror'
import { bothStale, executeInstall, installCommands, installStale, isPluginKey } from './planPlugins'
import { mirrorLinks, projectLinks, sameInstall } from './planRemove'
import { readSkillToggle, writeSkillToggle } from './userDefaults'
import { BackupSession, loadManifest, MANIFEST_FILE, readBackup, type SavedMirror, type StateFile } from './store'
import { INSTR_FILE, SKILL_TARGETS, parseKey, targetPath, onlyThereText, hasTarget, noTarget, importRef, type SyncEngineOptions, type Ctx } from './context'
import { mcpSources } from './candidates'
import { cloudStale, executeCloud } from './planCloud'
import { editFp, type Internal } from './plan'
import { checkReferenceRepo } from './planBridge'

interface ExecEnv {
  opts: Pick<SyncEngineOptions, 'userData' | 'runClaude' | 'runCodex' | 'cloudLocal'>
  state: StateFile
  backupsRoot: string
}

export async function isStale(c: Ctx, a: SyncAction, int: Internal): Promise<string | undefined> {
  if (int.cloud) return cloudStale(c, int.cloud)
  if (int.fileEdit) return (await fileEditFp(int.fileEdit)) !== int.fileEdit.fp ? tr('il file è cambiato dopo l’anteprima', 'the file changed after the preview') : undefined
  if (int.install) return installStale(c, int.install)
  const gone = int.both && (await bothStale(c, int.both))
  if (gone) return gone
  if (int.pluginEntry && !samePath(path.dirname(a.path), c.root)) return tr('l’archivio è cambiato dopo l’anteprima', 'the library changed after the preview')
  if (int.uninstall) {
    const now = await claudeInstallations(c.paths).catch(() => undefined)
    if (!now) return tr('installed_plugins.json non è più leggibile', 'installed_plugins.json is no longer readable')
    return now.some((i) => sameInstall(i, int.uninstall!.inst)) ? undefined : tr('il plugin non è più installato in quello scope', 'the plugin is no longer installed in that scope')
  }
  if (int.uninstallCodex)
    return (await installedPlugins(c.paths)).some((p) => p.id === int.uninstallCodex!.id && p.codex !== undefined) ? undefined : tr('il plugin non è più installato in Codex', 'the plugin is no longer installed in Codex')
  if (int.manifestFp !== undefined && (!samePath(a.path, path.join(c.root, MANIFEST_FILE)) || await fingerprint(a.path) !== int.manifestFp))
    return tr('l’archivio è cambiato dopo l’anteprima', 'the library changed after the preview')
  if (int.edit) return (await editFp(int.edit)) !== int.editFp ? tr('il valore è cambiato dopo l’anteprima', 'the value changed after the preview') : undefined
  if (int.mcpSrc) {
    const name = parseKey(a.itemKey).name
    const src = (await mcpSources(c)).get(name)?.find((s) => s.copy.realPath === int.mcpSrc!.realPath)
    if (!src || defHash(src.def) !== int.mcpSrc.hash) return tr('la definizione sorgente è cambiata dopo l’anteprima', 'the source definition changed after the preview')
    return undefined
  }
  if (int.mcp) {
    if (!hasTarget(c, int.mcp.t)) return noTarget(int.mcp.name, int.mcp.t)
    if (int.mcp.t === 'mcp-opencode' && a.op !== 'restore' && !samePath(a.path, targetPath(c.paths, int.mcp.t, int.mcp.name)))
      return tr('OpenCode ora usa un altro file per questo server', 'OpenCode now uses another file for this server')
    const cur = await readEntry(int.mcp.t, a.path, int.mcp.name).catch(() => undefined)
    return entryFp(cur) !== int.fp ? tr('la voce è cambiata dopo l’anteprima', 'the entry changed after the preview') : undefined
  }
  if (int.project && !(await isDir(int.project))) return tr('il progetto non c’è più', 'the project no longer exists')
  if (int.sourceFp !== undefined && int.source && (await fingerprint(int.source)) !== int.sourceFp) return tr('la sorgente è cambiata dopo l’anteprima', 'the source changed after the preview')
  if (int.fp !== undefined && (await fingerprint(a.path)) !== int.fp) return tr('il percorso è cambiato dopo l’anteprima', 'the path changed after the preview')
  return undefined
}

function ssotOf(c: Ctx, key: string): { kind: SyncItemKind; name: string; ssot: string } {
  const { kind, name } = parseKey(key)
  const ssot = kind === 'skill' ? path.join(c.root, 'skills', name) : path.join(c.root, c.manifest.instructions[name]?.file ?? INSTR_FILE)
  return { kind, name, ssot }
}

async function recordTarget(state: StateFile, key: string, t: SyncTargetId, mode: LinkMode, ssot: string): Promise<void> {
  const rec = (state.items[key] ??= { targets: {} })
  const h = await itemHash(ssot)
  rec.ssotHash = h
  rec.targets[t] = { hash: mode === 'import' ? '' : h, mode }
}

async function linkTarget(state: StateFile, c: Ctx, key: string, t: SyncTargetId, p: string): Promise<void> {
  const { kind, ssot } = ssotOf(c, key)
  if ((await inspect(ssot)).kind === 'missing') throw new Error(tr("l'elemento non è nell'archivio", 'the item is not in the library'))
  const mode = kind === 'skill' ? await linkDir(ssot, p) : await linkFile(ssot, p)
  // Una copia del riferimento resterebbe indietro e l'agente la prenderebbe per una skill sua.
  if (mode === 'copy' && kind === 'skill' && isReference(await readText(path.join(ssot, 'SKILL.md')))) {
    await fs.rm(p, { recursive: true, force: true })
    throw new Error(tr('impossibile creare il collegamento (junction o symlink) in questa cartella', 'unable to create the link (junction or symlink) in this folder'))
  }
  await recordTarget(state, key, t, mode, ssot)
}

export async function execute(env: ExecEnv, c: Ctx, a: SyncAction, int: Internal, session: BackupSession): Promise<void> {
  if (int.cloud) return executeCloud(env, c, int.cloud, session)
  if (int.restoreHooks) await checkReferenceRepo(c, hookRepo(a.path).repo)
  if (int.reference?.hooks || int.restoreHooks) return applyHooks(env.opts.userData, int.reference?.hooks ?? int.restoreHooks!, session)
  if (int.reference) return applyReference(env.opts.userData, int.reference, session)
  if (int.restoreReference) {
    await checkReferenceRepo(c, path.dirname(path.dirname(path.dirname(a.path))))
    return replaceReference(env.opts.userData, a.path, int.restoreReference.expected, int.restoreReference.next, session)
  }
  if (a.op === 'install') {
    await executeInstall(env.opts, c, int.install!, session)
    // Il comando può durare minuti: le modifiche fatte intanto a polycontext.yaml restano.
    c.manifest = (await loadManifest(c.root)) ?? c.manifest
    return
  }
  if (isPluginKey(a.itemKey) && (a.op === 'adopt' || a.op === 'unmanage')) {
    const id = a.itemKey.slice(7)
    if (a.op === 'adopt') (c.manifest.plugins ??= {})[id] = { targets: ['claude', 'codex'] }
    else delete c.manifest.plugins?.[id]
    return
  }
  if (a.op === 'edit') return executeFileEdit(int.fileEdit!, session)
  if (a.op === 'scope') {
    c.manifest = int.manifest!
    return
  }
  if (a.op === 'repo' || a.op === 'trust' || a.op === 'user' || (a.op === 'restore' && int.edit)) return executeEdit(int.edit!, session)
  // «Elimina»: una voce dentro un file di configurazione, oppure una cartella o un collegamento interi.
  if (a.op === 'delete') return int.edit ? executeEdit(int.edit, session) : session.stash(a.path)
  if (a.itemKey.startsWith('mcp:') && a.op !== 'restore') return executeMcp(env.state, c, a, int, session)
  if (a.op === 'uninstall') {
    try {
      return await (int.uninstallCodex ? executeUninstallCodex(env.opts, c, int.uninstallCodex, session) : executeUninstall(env.opts, c, int.uninstall!, session))
    } finally {
      // Come per l'installazione: il comando può durare, e intanto l'archivio può essere cambiato.
      c.manifest = (await loadManifest(c.root)) ?? c.manifest
    }
  }
  if (a.op === 'rules') {
    if ((await inspect(a.path)).kind === 'missing') await session.keepAbsent(a.path)
    else await session.stash(a.path)
    await fs.mkdir(path.dirname(a.path), { recursive: true })
    await fs.writeFile(a.path, int.rulesText!)
    return
  }
  switch (a.op) {
    case 'unlink': {
      await session.stash(a.path)
      const rec = env.state.items[a.itemKey]
      if (rec && a.target) delete rec.targets[a.target]
      return
    }
    case 'mirror': {
      // Una skill scritta da altri si sposta con tutti i suoi file; un riferimento da aggiornare è un file solo.
      const text = await readText(a.path)
      if (text !== undefined && !isReference(text)) await session.stash(path.dirname(a.path))
      else await session.keepCopy(a.path)
      await writeMirror(path.dirname(a.path), int.mirror!.text)
      return
    }
    case 'adopt': {
      await session.stash(a.path)
      if (int.mirror) await writeMirror(a.path, int.mirror.text)
      else await copyItem(int.source!, a.path)
      env.state.items[a.itemKey] = { ssotHash: await itemHash(a.path), targets: {} }
      return
    }
    case 'link':
      return linkTarget(env.state, c, a.itemKey, a.target!, a.path)
    case 'replace':
    case 'push':
      await session.stash(a.path)
      return linkTarget(env.state, c, a.itemKey, a.target!, a.path)
    case 'pull': {
      const { ssot } = ssotOf(c, a.itemKey)
      const tmp = `${ssot}.polycontext-new`
      await fs.rm(tmp, { recursive: true, force: true })
      await copyItem(a.path, tmp)
      await session.stash(ssot)
      await move(tmp, ssot)
      await session.stash(a.path)
      return linkTarget(env.state, c, a.itemKey, a.target!, a.path)
    }
    case 'stub': {
      const { ssot } = ssotOf(c, a.itemKey)
      const ref = importRef(c.paths.home, ssot)
      const codexPath = targetPath(c.paths, 'codex-agents', 'global')
      const old = int.replaceAll ? '' : ((await readText(a.path)) ?? '')
      const managedCodex = c.manifest.instructions.global?.targets.includes('codex-agents') ?? true
      // L'import di ~/.codex/AGENTS.md diventerebbe un doppione quando anche quel file è collegato all'archivio.
      const kept = old.split(/\r?\n/).filter((l) => {
        const m = /^\s*@(\S+)\s*$/.exec(l)
        if (!m) return true
        const abs = path.resolve(path.dirname(a.path), expandHome(m[1], c.paths.home))
        return !(samePath(abs, ssot) || (managedCodex && samePath(abs, codexPath)))
      })
      const text = [ref, ...kept].join('\n').replace(/\n{3,}/g, '\n\n').replace(/\n*$/, '\n')
      await session.stash(a.path)
      await fs.mkdir(path.dirname(a.path), { recursive: true })
      await fs.writeFile(a.path, text)
      await recordTarget(env.state, a.itemKey, a.target!, 'import', ssot)
      return
    }
    case 'retire':
      await session.stash(a.path)
      if (int.dropSkill) forgetSkill(env.state, c, int.dropSkill)
      return
    case 'remove': {
      // Una skill che esce dall'archivio e dalle app. I collegamenti utente non vanno nel backup: li rifà il ripristino della cartella.
      const { name, ssot } = ssotOf(c, a.itemKey)
      return dropSkill(env.state, c, name, ssot, session)
    }
    case 'unmanage': {
      const { kind, name, ssot } = ssotOf(c, a.itemKey)
      if (kind === 'skill' && (await isMirrored(c, name))) {
        // Il riferimento serve solo all'archivio: via i collegamenti e la cartella, l'originale resta al suo agente.
        return dropSkill(env.state, c, name, ssot, session)
      }
      const entry = kind === 'skill' ? c.manifest.skills[name] : c.manifest.instructions[name]
      if (kind === 'skill')
        for (const p of await projectLinks(c, name)) {
          await removeLink(p)
          await copyItem(ssot, p)
        }
      for (const t of entry?.targets ?? []) {
        if (t === 'claude-md') continue
        const p = targetPath(c.paths, t, name)
        const o = await inspect(p)
        if (o.kind === 'link' && (await pointsTo(p, ssot))) {
          await removeLink(p)
          await copyItem(ssot, p)
        } else if (o.kind === 'file' && (await isHardlinkOf(p, ssot))) {
          // Spezza l'hardlink: da qui in poi è un file indipendente.
          const tmp = `${p}.polycontext-copy`
          await fs.copyFile(ssot, tmp)
          await fs.rm(p)
          await fs.rename(tmp, p)
        }
      }
      if (kind === 'skill') return forgetSkill(env.state, c, name)
      delete c.manifest.instructions[name]
      delete env.state.items[a.itemKey]
      return
    }
    case 'restore': {
      const b = await readBackup(env.backupsRoot, int.backupId!)
      const e = b?.entries[int.entryIndex!]
      if (!b || !e) throw new Error(tr('voce di backup non trovata', 'backup entry not found'))
      if (e.kind === 'absent') {
        if (path.basename(e.originalPath) === '.orphaned_at') await fs.rm(e.originalPath, { force: true })
        else await session.stash(e.originalPath)
        return
      }
      if (e.kind === 'mcp') {
        const t = e.mcpTarget!
        const name = e.mcpName!
        await session.keepMcpEntry(e.originalPath, t, name, await readEntry(t, e.originalPath, name))
        await writeEntry(t, e.originalPath, name, await backupMcpEntry(b.dir, e.stored))
        const m = c.manifest.mcp[name]
        if (m) {
          m.targets = m.targets.filter((x) => x !== t)
          if (!m.targets.length) delete c.manifest.mcp[name]
        }
        return
      }
      const occ = await inspect(e.originalPath)
      if (occ.kind === 'link') await removeLink(e.originalPath)
      else if (occ.kind !== 'missing') await session.stash(e.originalPath)
      if (e.kind === 'link') {
        // Le skill dell'archivio sono sempre cartelle, anche se quella a cui punta il collegamento adesso manca.
        const inLibrary = samePath(path.dirname(e.linkTarget ?? ''), path.join(c.root, 'skills'))
        const isDirTarget = inLibrary || (await isDir(e.linkTarget ?? ''))
        await fs.mkdir(path.dirname(e.originalPath), { recursive: true })
        await fs.symlink(e.linkTarget!, e.originalPath, isDirTarget ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file')
        if (inLibrary && !isUserFile(c.paths, e.originalPath)) {
          // In un progetto torna anche escluso da git, come quando Poly l'ha creato.
          const dir = path.dirname(e.originalPath)
          const ex = excludeRef(await gitLayout(dir), dir, e.originalPath)
          if (ex) await setExcluded(ex, true)
          await restoreInProject(c, path.basename(e.linkTarget!), e.originalPath)
        }
      } else {
        // Di un piano cloud il backup resta intero: si può ripristinare di nuovo.
        await (e.cloudKey ? copyItem : move)(path.join(b.dir, e.stored!), e.originalPath)
        if (e.skill) await restoreMirror(env.state, c, path.basename(e.originalPath), e.skill)
      }
      // La destinazione ripristinata esce dalla gestione: altrimenti il riallineamento la ricollegherebbe subito.
      for (const [name, s] of Object.entries(c.manifest.skills)) {
        const t = SKILL_TARGETS.find((x) => samePath(targetPath(c.paths, x, name), e.originalPath))
        if (!t) continue
        if (s.mirror && e.kind === 'link' && samePath(e.linkTarget ?? '', path.join(c.root, 'skills', name))) {
          // Il collegamento di una skill in mirroring è di Poly, e a livello utente vale per tutti: torna in gestione.
          if (!s.targets.includes(t)) s.targets.push(t)
          if (t === 'agents') delete s.sharedCodex
          delete s.default
        } else if (s.targets.includes(t)) {
          s.targets = s.targets.filter((x) => x !== t)
          if (!s.targets.length && !s.mirror) delete c.manifest.skills[name]
        }
      }
      for (const [name, s] of Object.entries(c.manifest.instructions)) {
        const left = s.targets.filter((t) => !samePath(targetPath(c.paths, t, name), e.originalPath))
        if (left.length === s.targets.length) continue
        s.targets = left
        if (!left.length) delete c.manifest.instructions[name]
      }
      return
    }
  }
}

async function writeMirror(dir: string, text: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'SKILL.md'), text)
}

/** Una skill tolta dall'archivio (mirroring o eliminata) torna com'era: voce del manifest, eccezioni nei progetti e collegamenti a livello utente. */
async function restoreMirror(state: StateFile, c: Ctx, name: string, saved: SavedMirror): Promise<void> {
  if (c.manifest.skills[name]) return
  const k = `skill:${name}`
  c.manifest.skills[name] = saved.entry
  for (const v of ['on', 'off'] as const)
    for (const r of saved[v]) {
      const rules = (c.manifest.repos[repoRulesKey(c.manifest, r) ?? r] ??= {})
      rules[v] = [...(rules[v] ?? []).filter((x) => x !== k), k]
    }
  if (saved.entry.default === 'off') return
  for (const t of saved.entry.targets) {
    const p = targetPath(c.paths, t, name)
    if ((await inspect(p)).kind === 'missing') await linkTarget(state, c, k, t, p)
  }
}

/** Il collegamento di una skill in mirroring torna in un progetto: tornano anche la destinazione e l'eccezione che lo tenevano. */
async function restoreInProject(c: Ctx, name: string, p: string): Promise<void> {
  const s = c.manifest.skills[name]
  const repo = projectOf(p)
  if (!s?.mirror || !repo) return
  const t = mirrorTarget(s.mirror.from)
  if (!s.targets.includes(t)) s.targets.push(t)
  if (t === 'agents') delete s.sharedCodex
  const k = `skill:${name}`
  const { project } = await gitLayout(repo)
  if (isActive(c.manifest, k, project)) return
  const rules = (c.manifest.repos[repoRulesKey(c.manifest, project) ?? project] ??= {})
  rules.off = rules.off?.filter((x) => x !== k)
  rules.on = [...(rules.on ?? []), k]
}

/** Via i collegamenti a livello utente e la cartella dell'archivio, che nel backup porta con sé la sua voce del manifest e le eccezioni. */
async function dropSkill(state: StateFile, c: Ctx, name: string, ssot: string, session: BackupSession): Promise<void> {
  // Due destinazioni possono essere la stessa cartella: il secondo collegamento è già sparito con il primo.
  for (const p of await mirrorLinks(c, name)) if ((await inspect(p)).kind === 'link') await removeLink(p)
  const having = (k: 'on' | 'off') => Object.keys(c.manifest.repos).filter((r) => c.manifest.repos[r][k]?.includes(`skill:${name}`))
  await session.stash(ssot, { entry: c.manifest.skills[name], on: having('on'), off: having('off') })
  forgetSkill(state, c, name)
}

/** La skill esce dall'archivio con le sue eccezioni nei progetti. */
function forgetSkill(state: StateFile, c: Ctx, name: string): void {
  const k = `skill:${name}`
  delete c.manifest.skills[name]
  for (const r of Object.values(c.manifest.repos ?? {})) {
    r.on = r.on?.filter((x) => x !== k)
    r.off = r.off?.filter((x) => x !== k)
  }
  delete state.items[k]
}

/** Il comando di Claude Code, dopo aver messo nel backup quello che cambia. Poi si verifica che l'installazione non ci sia più. */
async function executeUninstall(opts: ExecEnv['opts'], c: Ctx, u: NonNullable<Internal['uninstall']>, session: BackupSession): Promise<void> {
  const run = opts.runClaude
  if (!run) throw new Error(tr('Claude Code non è disponibile in questa app', 'Claude Code is not available in this app'))
  for (const f of u.files) await session.keepCopy(f)
  if (u.inst.installPath && (await isDir(u.inst.installPath))) {
    const mark = path.join(u.inst.installPath, '.orphaned_at')
    if (!(await exists(mark))) await session.keepAbsent(mark)
  }
  const r = await run(['plugin', 'uninstall', u.inst.id, '--scope', u.inst.scope, '--keep-data'], u.cwd)
  const out = r.out.replace(/\s+/g, ' ').trim().slice(-600)
  if (!r.ok) throw new Error(tr(`claude plugin uninstall non è riuscito${out ? `: ${out}` : ''}`, `claude plugin uninstall failed${out ? `: ${out}` : ''}`))
  const left = await claudeInstallations(c.paths).catch(() => undefined)
  if (left?.some((i) => sameInstall(i, u.inst))) throw new Error(tr(`il comando è terminato ma ${u.inst.id} risulta ancora installato${out ? `: ${out}` : ''}`, `the command finished but ${u.inst.id} still shows as installed${out ? `: ${out}` : ''}`))
}

/** Codex cancella la cartella del plugin e la sua voce in config.toml: prima si copiano tutte e due. */
async function executeUninstallCodex(opts: ExecEnv['opts'], c: Ctx, { id, dir }: NonNullable<Internal['uninstallCodex']>, session: BackupSession): Promise<void> {
  const run = opts.runCodex
  if (!run) throw new Error(tr('Codex non è disponibile in questa app', 'Codex is not available in this app'))
  const file = path.join(c.paths.codex.home, 'config.toml')
  await session.keepValue(file, 'toml', ['plugins', id], await readTomlTable(file, ['plugins', id]))
  await session.keepFolder(dir)
  const r = await run(installCommands('codex', id).undo, c.paths.home)
  const out = maskLine(r.out.replace(/\s+/g, ' ').trim(), []).slice(-600)
  if (!r.ok) throw new Error(tr(`codex plugin remove non è riuscito${out ? `: ${out}` : ''}`, `codex plugin remove failed${out ? `: ${out}` : ''}`))
  if ((await installedPlugins(c.paths)).some((p) => p.id === id && p.codex !== undefined))
    throw new Error(tr(`il comando è terminato ma ${id} risulta ancora installato in Codex`, `the command finished but ${id} still shows as installed in Codex`))
}

export async function backupMcpEntry(dir: string, stored?: string): Promise<Record<string, unknown> | undefined> {
  if (!stored) return undefined
  const v = JSON.parse(await fs.readFile(path.join(dir, stored), 'utf8')) as Record<string, unknown> | null
  return v ?? undefined
}

/** def è la versione dell'archivio; nella destinazione si scrive quella con il default applicato (Codex: enabled, OpenCode: disabled). */
function recordMcp(state: StateFile, key: string, t: McpTargetId, def: McpDef, dflt?: ItemDefault): void {
  const rec = (state.items[key] ??= { targets: {} })
  rec.ssotHash = defHash(def)
  rec.targets[t] = { hash: viewHash(withDefault(def, t, dflt), t), base: rec.ssotHash }
}

async function executeMcp(state: StateFile, c: Ctx, a: SyncAction, int: Internal, session: BackupSession): Promise<void> {
  const { name } = parseKey(a.itemKey)
  const ssot = mcpFile(c.root, name)
  switch (a.op) {
    case 'adopt': {
      await session.stash(ssot)
      await writeDef(ssot, int.mcpDef!)
      state.items[a.itemKey] = { ssotHash: defHash(int.mcpDef!), targets: {} }
      // Provvisorio, perché link e replace scrivano già con il default (Codex enabled = false); il manifest definitivo lo scrive applyRecord.
      if (int.adoptDefault) c.manifest.mcp[name] = { targets: (int.targets ?? []) as McpTargetId[], default: int.adoptDefault }
      return
    }
    case 'link':
    case 'replace':
    case 'push': {
      const def = await readDef(ssot)
      if (!def) throw new Error(tr("il server non è nell'archivio", 'the server is not in the library'))
      const t = a.target as McpTargetId
      const dflt = c.manifest.mcp[name]?.default
      await session.keepMcpEntry(a.path, t, name, await readEntry(t, a.path, name))
      await writeEntry(t, a.path, name, toTarget(t, withDefault(def, t, dflt)))
      recordMcp(state, a.itemKey, t, def, dflt)
      return
    }
    case 'unlink': {
      // Spento di default: la voce utente di Claude va tolta (resta nel backup).
      const t = a.target as McpTargetId
      await session.keepMcpEntry(a.path, t, name, await readEntry(t, a.path, name))
      await writeEntry(t, a.path, name, undefined)
      const rec = state.items[a.itemKey]
      if (rec) delete rec.targets[t]
      return
    }
    case 'pull': {
      const t = a.target as McpTargetId
      const cur = await readEntry(t, a.path, name)
      if (!cur) throw new Error(tr('la voce non esiste più', 'the entry no longer exists'))
      if (onlyThere(t, cur)) throw new Error(onlyThereText(t))
      const dflt = c.manifest.mcp[name]?.default
      const incoming = fromTarget(t, cur)
      // Con un default esplicito enabled e disabled li decide PolyContext, non fanno parte della definizione.
      if (dflt && incoming.codex) delete incoming.codex.enabled
      if (dflt) for (const k of ['opencode', 'copilot'] as const) delete incoming[k]?.disabled
      const secrets = literalSecrets(incoming)
      if (secrets.length) throw new Error(tr(`contiene un segreto in chiaro (${secrets.join(', ')})`, `contains a plain-text secret (${secrets.join(', ')})`))
      const old = await readDef(ssot)
      const merged = normalizeDef({
        ...viewFor(incoming, 'core'),
        // Claude non ha cwd: modificando da Claude non lo si perde.
        cwd: t === 'mcp-claude' ? old?.cwd : incoming.cwd,
        ...extrasOf(old),
        [targetApp(t)]: incoming[targetApp(t)]
      })
      await session.stash(ssot)
      await writeDef(ssot, merged)
      recordMcp(state, a.itemKey, t, merged, dflt)
      // Le altre app allineate alla versione precedente ricevono subito quella nuova (come fanno i link per le skill).
      for (const other of c.manifest.mcp[name]?.targets ?? []) {
        if (other === t || !hasTarget(c, other)) continue
        const file = targetPath(c.paths, other, name)
        if (dflt === 'off' && removedWhenOff(other)) continue
        const e = await readEntry(other, file, name).catch(() => undefined)
        if (old && e && !sameEntry(other, e, withDefault(old, other, dflt))) continue
        await session.keepMcpEntry(file, other, name, e)
        await writeEntry(other, file, name, toTarget(other, withDefault(merged, other, dflt)))
        recordMcp(state, a.itemKey, other, merged, dflt)
      }
      return
    }
    case 'unmanage':
      delete c.manifest.mcp[name]
      delete state.items[a.itemKey]
      return
    case 'remove': {
      if ((await inspect(ssot)).kind !== 'missing') await session.stash(ssot)
      delete c.manifest.mcp[name]
      for (const r of Object.values(c.manifest.repos ?? {})) {
        r.on = r.on?.filter((x) => x !== a.itemKey)
        r.off = r.off?.filter((x) => x !== a.itemKey)
      }
      delete state.items[a.itemKey]
      return
    }
    default:
      throw new Error(tr(`operazione ${a.op} non prevista per un server MCP`, `operation ${a.op} not supported for an MCP server`))
  }
}

// ---------------- Modifiche puntuali (interruttori per repo) ----------------

async function executeEdit(e: RepoEdit, session: BackupSession): Promise<void> {
  switch (e.kind) {
    case 'link': {
      const mode = await linkDir(e.ssot, e.path)
      if (mode === 'copy') {
        await fs.rm(e.path, { recursive: true, force: true })
        throw new Error(tr('impossibile creare il collegamento (junction o symlink) in questa cartella', 'unable to create the link (junction or symlink) in this folder'))
      }
      if (e.exclude) await setExcluded(e.exclude, true)
      return
    }
    case 'unlink':
      if ((await inspect(e.path)).kind !== 'link') throw new Error(tr('non è più un collegamento', 'it is no longer a link'))
      await session.stash(e.path)
      if (e.exclude) await setExcluded(e.exclude, false)
      return
    case 'json':
      await session.keepValue(e.file, 'json', e.keyPath, await readJsonPath(e.file, e.keyPath))
      await writeJsonPath(e.file, e.keyPath, e.value)
      if (e.exclude) await setExcluded(e.exclude, true)
      return
    case 'jsonList': {
      const cur = await readJsonPath(e.file, e.keyPath)
      const list = Array.isArray(cur) ? cur.map(String) : []
      await session.keepValue(e.file, 'json', e.keyPath, cur)
      await writeJsonPath(e.file, e.keyPath, e.add ? [...new Set([...list, e.item])] : list.filter((x) => x !== e.item))
      return
    }
    case 'deny': {
      // Le altre regole della lista (per comando o indirizzo, scritte a mano) restano come sono.
      const cur = await readJsonPath(e.file, ['deniedMcpServers'])
      const list = Array.isArray(cur) ? cur : []
      const rest = list.filter((x) => !deniesMcp(e.name)(x))
      const next = !e.add ? rest : rest.length < list.length ? list : [...list, { serverName: e.name }]
      await session.keepValue(e.file, 'json', ['deniedMcpServers'], cur)
      await writeJsonPath(e.file, ['deniedMcpServers'], next.length ? next : undefined)
      if (e.exclude) await setExcluded(e.exclude, true)
      return
    }
    case 'toml':
      await session.keepValue(e.file, 'toml', e.keys, await readTomlTable(e.file, e.keys))
      await writeTomlTable(e.file, e.keys, e.value)
      if (e.exclude) await setExcluded(e.exclude, true)
      return
    case 'skillToggle':
      await session.keepValue(e.file, 'toml-skill', ['skills', 'config', e.name], await readSkillToggle(e.file, e.name))
      await writeSkillToggle(e.file, e.name, e.enabled)
      return
    case 'doc':
      return restoreDocValue(e.file, e.key, e.value, session, e.repo)
    case 'text':
      return restoreDocText(e.file, e.text, session, e.repo, e.mode)
  }
}
