// Piani che tolgono: fine gestione, rimozione dei server MCP dalle app e disinstallazione dei plugin. «Elimina» li riusa (planDelete.ts).
import path from 'node:path'
import type { SyncPlan, SyncItemKind, UninstallRequest } from '@shared/types'
import { tr } from '@shared/i18n'
import { exists, isDir } from '../core/fsutil'
import { fingerprint, inspect, pointsTo, samePath } from './fsops'
import { entryFp, mcpFile, readDef, readEntry } from './mcp'
import { claudeInstallations, installedPlugins, installedPluginsFile, scopeSettingsFile, type ClaudeInstallation } from './plugins'
import { gitLayout, repoSkillDir } from './repo'
import { analyzeRepo, isUserFile, mcpRemovalEdits, overrideOf } from './scope'
import { SKILL_TARGETS, MCP_TARGETS, INSTR_FILE, parseKey, targetPath, tilde, hasTarget, noTarget, whereList, shadowWarning, ctx, scopeCtx, type Ctx } from './context'
import { isMirrored } from './mirror'
import { newPlan, push, pushEdit, type Gate, type PlanEnv, type PlanRecord } from './plan'
import { isPluginKey, planUnmanagePlugin } from './planPlugins'

const scopeLabel = (s: ClaudeInstallation['scope']): string =>
  s === 'user' ? tr('utente', 'user') : s === 'project' ? tr('progetto, condiviso', 'project, shared') : tr('progetto, personale', 'project, personal')

export const sameInstall = (a: ClaudeInstallation, b: ClaudeInstallation) =>
  a.id === b.id && a.scope === b.scope && (a.scope === 'user' || (!!a.projectPath && !!b.projectPath && samePath(a.projectPath, b.projectPath)))

/** I collegamenti a livello utente di una skill in mirroring. */
export async function mirrorLinks(c: Ctx, name: string): Promise<string[]> {
  const ssot = path.join(c.root, 'skills', name)
  const out: string[] = []
  for (const t of SKILL_TARGETS) {
    const p = targetPath(c.paths, t, name)
    const o = await inspect(p)
    if (o.kind === 'link' && (samePath(o.target, ssot) || (await pointsTo(p, ssot)))) out.push(p)
  }
  return out
}

/** I collegamenti di una skill dell'archivio nei progetti che la accendono, worktree compresi. */
export async function projectLinks(c: Ctx, name: string): Promise<string[]> {
  const ssot = path.join(c.root, 'skills', name)
  const out: string[] = []
  for (const [repo, rules] of Object.entries(c.manifest.repos)) {
    if (!rules.on?.includes(`skill:${name}`)) continue
    for (const dir of (await gitLayout(repo)).dirs)
      for (const app of ['claude', 'codex'] as const) {
        const d = await repoSkillDir(dir, app)
        const p = 'dir' in d ? path.join(d.dir, name) : undefined
        if (!p || isUserFile(c.paths, p) || out.some((x) => samePath(x, p))) continue
        if ((await inspect(p)).kind === 'link' && (await pointsTo(p, ssot))) out.push(p)
      }
  }
  return out
}

/** Una skill che esce dall'archivio: nei progetti i suoi collegamenti e le impostazioni scritte per le sue eccezioni. */
export async function skillRepoEdits(c: Ctx, rec: PlanRecord, name: string, extra: Gate = {}): Promise<void> {
  const key = `skill:${name}`
  const { targets } = c.manifest.skills[name]
  const off = scopeCtx(c, { version: 1, skills: { [name]: { targets, default: 'off' } }, mcp: {}, instructions: {}, repos: {} })
  for (const repo of Object.keys(c.manifest.repos)) if (overrideOf(c.manifest, key, repo)) for (const e of (await analyzeRepo(off, repo, c.manifest, new Set([key]))).edits) {
    // Senza anteprima si tolgono solo i collegamenti di Poly: le impostazioni di un progetto si mostrano prima.
    if (e.edit.kind !== 'unlink') delete rec.plan.mirror
    await pushEdit(c, rec, e, undefined, extra)
  }
}

/** Un mirroring che finisce: riferimento, collegamenti ed eccezioni nei progetti. extra: da cosa dipendono le operazioni. gone: se ne va anche l'originale. */
export async function unmanageMirror(c: Ctx, rec: PlanRecord, name: string, extra: Gate = {}, gone = false): Promise<void> {
  const key = `skill:${name}`
  const { mirror } = c.manifest.skills[name]
  const agent = mirror?.from === 'codex' ? 'Codex' : 'Claude'
  const links = (await mirrorLinks(c, name)).map((p) => tilde(p, c.paths.home)).join(', ')
  push(rec, { op: 'unmanage', itemKey: key, path: path.join(c.root, 'skills', name), auto: false, backup: true,
    detail: tr(`Togli ${name} dall'archivio${links ? ` e da ${links}` : ''}: il mirroring finisce, ${gone ? `perché l'originale esce da ${agent}` : `la skill resta in ${agent}`}`, `Remove ${name} from the library${links ? ` and from ${links}` : ''}: mirroring ends, ${gone ? `because the original leaves ${agent}` : `the skill stays in ${agent}`}`) }, extra)
  await skillRepoEdits(c, rec, name, extra)
}

export async function planUnmanage(env: PlanEnv, keys: string[]): Promise<SyncPlan> {
  const c = await ctx(env.opts)
  const rec = newPlan(env.plans, 'unmanage')
  const mirrored = new Set<string>()
  for (const k of keys) if (k.startsWith('skill:') && (await isMirrored(c, k.slice(6)))) mirrored.add(k)
  if (keys.length && keys.every((k) => mirrored.has(k))) rec.plan.mirror = true
  for (const key of keys) {
    if (isPluginKey(key)) {
      planUnmanagePlugin(c, rec, key.slice(7))
      continue
    }
    const { kind, name } = parseKey(key)
    if (mirrored.has(key)) {
      await unmanageMirror(c, rec, name)
      continue
    }
    if (kind === 'mcp') {
      const m = c.manifest.mcp[name]
      if (!m) continue
      const where = whereList(c, m.targets, name)
      push(rec, {
        op: 'unmanage',
        itemKey: key,
        path: mcpFile(c.root, name),
        detail: tr(`Smetti di gestire il server MCP ${name}: le voci in ${where} restano come sono, l'archivio pure`, `Stop managing the MCP server ${name}: the entries in ${where} stay as they are, and so does the library`),
        auto: false,
        backup: false
      })
      continue
    }
    const entry = kind === 'skill' ? c.manifest.skills[name] : c.manifest.instructions[name]
    if (!entry) continue
    // Una skill accesa solo in alcuni progetti ha lì i suoi collegamenti, non a livello utente.
    const off = kind === 'skill' && c.manifest.skills[name].default === 'off'
    const where = off ? (await projectLinks(c, name)).map((p) => tilde(p, c.paths.home)).join(', ') || tr('nessuno', 'none') : whereList(c, entry.targets, name)
    push(rec, {
      op: 'unmanage',
      itemKey: key,
      path: kind === 'skill' ? path.join(c.root, 'skills', name) : path.join(c.root, entry && 'file' in entry ? entry.file : INSTR_FILE),
      detail: tr(`Smetti di gestire ${kind === 'skill' ? `la skill ${name}` : 'le istruzioni globali'}: i collegamenti (${where}) diventano copie normali, l'archivio resta com'è`, `Stop managing ${kind === 'skill' ? `the skill ${name}` : 'the global instructions'}: the links (${where}) become regular copies, the library stays as it is`),
      auto: false,
      backup: false
    })
    if (kind === 'instructions' && entry.targets.includes('claude-md' as never))
      rec.plan.warnings.push(tr("CLAUDE.md continua a importare il file dell'archivio: toglilo a mano se non serve più", "CLAUDE.md keeps importing the library file: remove it by hand if it's no longer needed"))
  }
  return rec.plan
}

/**
 * Rimozione di server MCP dell'archivio da tutte le app: il file dell'archivio e le eccezioni nel manifest,
 * le voci utente di Claude, Codex e OpenCode, le voci per progetto e le eccezioni nei repo scritte da PolyContext.
 * Tutto va nel backup. Le copie di Orca (sola lettura) e le definizioni locali diverse restano, con un avviso.
 */
export async function planRemove(env: PlanEnv, keys: string[]): Promise<SyncPlan> {
  const c = await ctx(env.opts)
  const rec = newPlan(env.plans, 'remove')
  const projects = (await env.opts.getProjects?.()) ?? []
  for (const key of keys) {
    let kind: SyncItemKind
    let name: string
    try {
      ;({ kind, name } = parseKey(key))
    } catch {
      rec.plan.warnings.push(tr(`${key}: chiave non valida`, `${key}: invalid key`))
      continue
    }
    if (kind !== 'mcp') {
      rec.plan.warnings.push(tr(`${name}: si rimuovono dalle app solo i server MCP; per skill e istruzioni c'è Smetti di gestire`, `${name}: only MCP servers can be removed from the apps; for skills and instructions use Stop managing`))
      continue
    }
    if (!c.manifest.mcp[name]) {
      rec.plan.warnings.push(tr(`${name}: non è gestito dall'archivio`, `${name}: not managed by the library`))
      continue
    }
    rec.plan.warnings.push(...(await removeMcp(c, rec, name, projects)))
  }
  return rec.plan
}

/** Un server MCP che esce dall'archivio e dalle app in cui l'archivio lo scrive. Torna le definizioni che restano perché non sono sue. */
export async function removeMcp(c: Ctx, rec: PlanRecord, name: string, projects: string[]): Promise<string[]> {
  const key = `mcp:${name}`
  const m = c.manifest.mcp[name]
  const kept: string[] = []
  const ssot = mcpFile(c.root, name)
  const def = await readDef(ssot).catch(() => undefined)
  const fp = await fingerprint(ssot)
  const id = `remove:${key}:${ssot}`
  push(
    rec,
    {
      id,
      op: 'remove',
      itemKey: key,
      path: ssot,
      detail: tr(`Togli il server MCP ${name} dall'archivio, con le sue eccezioni per repo`, `Remove the MCP server ${name} from the library, with its per-repo exceptions`),
      auto: false,
      backup: fp !== 'missing'
    },
    { fp }
  )
  // Se il server restasse nell'archivio, il riallineamento rimetterebbe le voci.
  const gate: Gate = { needs: id }
  for (const t of MCP_TARGETS) {
    if (!hasTarget(c, t)) {
      if (m.targets.includes(t)) rec.plan.warnings.push(noTarget(name, t))
      continue
    }
    const file = targetPath(c.paths, t, name)
    const short = tilde(file, c.paths.home)
    let cur: Record<string, unknown> | undefined
    try {
      cur = await readEntry(t, file, name)
    } catch (e) {
      rec.plan.warnings.push(tr(`${short} non leggibile: ${(e as Error).message}`, `${short} unreadable: ${(e as Error).message}`))
      continue
    }
    if (!cur) continue
    if (!m.targets.includes(t)) {
      kept.push(tr(`${name}: resta in ${short}, dove l'archivio non lo gestisce`, `${name}: stays in ${short}, where the library doesn't manage it`))
      continue
    }
    rec.plan.warnings.push(...shadowWarning(c, t, name))
    push(rec, { op: 'unlink', itemKey: key, target: t, path: file, detail: tr(`Togli ${name} da ${short}`, `Remove ${name} from ${short}`), auto: false, backup: true }, { fp: entryFp(cur), mcp: { t, name }, ...gate })
  }
  const r = await mcpRemovalEdits(scopeCtx(c), name, def, projects)
  for (const e of r.edits) await pushEdit(c, rec, e, undefined, gate)
  rec.plan.warnings.push(...r.warnings)
  return [...kept, ...r.kept]
}

/**
 * Disinstallazione di plugin di Claude Code, una operazione per installazione (scope e progetto).
 * Applicarla avvia `claude plugin uninstall <id> --scope <scope> --keep-data`.
 * Prima i file che il comando cambia (settings dello scope, installed_plugins.json) vanno copiati nel backup;
 * il ripristino li rimette e toglie .orphaned_at dalla cartella in cache, se l'ha scritto il comando.
 */
export async function planUninstall(env: PlanEnv, reqs: UninstallRequest[]): Promise<SyncPlan> {
  const c = await ctx(env.opts)
  const home = c.paths.home
  const rec = newPlan(env.plans, 'uninstall')
  let all: ClaudeInstallation[]
  try {
    all = await claudeInstallations(c.paths)
  } catch (e) {
    rec.plan.warnings.push(tr(`installed_plugins.json non leggibile: ${(e as Error).message}`, `installed_plugins.json unreadable: ${(e as Error).message}`))
    return rec.plan
  }
  const codex = new Set((await installedPlugins(c.paths).catch(() => [])).filter((p) => p.codex !== undefined).map((p) => p.id))
  const chosen: ClaudeInstallation[] = []
  for (const r of reqs) {
    const found = all.filter((i) => i.id === r.id && (!r.scope || i.scope === r.scope) && (!r.project || (!!i.projectPath && samePath(i.projectPath, r.project))))
    if (!found.length) {
      const where = r.scope ? ` (scope ${r.scope}${r.project ? `, ${tilde(r.project, home)}` : ''})` : ''
      rec.plan.warnings.push(
        all.some((i) => i.id === r.id)
          ? tr(`${r.id} non è installato per Claude${where}`, `${r.id} is not installed for Claude${where}`)
          : codex.has(r.id)
            ? tr(`${r.id} è un plugin di Codex: si disinstalla con il cestino in Elementi o in Agenti`, `${r.id} is a Codex plugin: uninstall it with the trash button in Items or Agents`)
            : tr(`${r.id} non è installato per Claude`, `${r.id} is not installed for Claude`)
      )
      continue
    }
    for (const i of found) if (!chosen.some((x) => sameInstall(x, i))) chosen.push(i)
  }
  await uninstallClaude(c, rec, chosen, all)
  return rec.plan
}

/** Le operazioni che tolgono le installazioni scelte, con gli avvisi. all: tutte quelle di Claude Code. Torna gli id delle operazioni. */
export async function uninstallClaude(c: Ctx, rec: PlanRecord, chosen: ClaudeInstallation[], all: ClaudeInstallation[], optional = false): Promise<string[]> {
  const home = c.paths.home
  const ids: string[] = []
  const pluginsFile = installedPluginsFile(c.paths)
  for (const i of chosen) {
    const settings = scopeSettingsFile(c.paths, i)
    if (!settings) {
      rec.plan.warnings.push(tr(`${i.id}: installazione di progetto senza cartella del progetto in installed_plugins.json`, `${i.id}: project installation without a project folder in installed_plugins.json`))
      continue
    }
    const cwd = i.scope === 'user' ? home : i.projectPath!
    if (!(await isDir(cwd))) {
      rec.plan.warnings.push(tr(`${i.id}: la cartella del progetto ${tilde(cwd, home)} non c'è più`, `${i.id}: the project folder ${tilde(cwd, home)} no longer exists`))
      continue
    }
    const files = [settings, pluginsFile]
    const kept = (await Promise.all(files.map(async (f) => ((await exists(f)) ? tilde(f, home) : undefined)))).filter(Boolean)
    const where = i.scope === 'user' ? scopeLabel('user') : `${scopeLabel(i.scope)}: ${tilde(i.projectPath!, home)}`
    const id = `uninstall:${i.id}:${i.scope}:${i.projectPath ?? ''}`
    ids.push(id)
    push(
      rec,
      {
        id,
        op: 'uninstall',
        itemKey: `plugin:${i.id}`,
        path: settings,
        detail: tr(`Disinstalla il plugin ${i.id}${i.version ? ` ${i.version}` : ''} da Claude (${where}) con claude plugin uninstall --scope ${i.scope} --keep-data. Prima copia nel backup ${kept.join(' e ')}`, `Uninstall the plugin ${i.id}${i.version ? ` ${i.version}` : ''} from Claude (${where}) with claude plugin uninstall --scope ${i.scope} --keep-data. First copy ${kept.join(' and ')} to the backup`),
        auto: false,
        backup: true,
        ...(optional ? { optional } : {})
      },
      { uninstall: { inst: i, files, cwd } }
    )
    if (i.scope === 'project') rec.plan.warnings.push(tr(`${tilde(settings, home)} è il file condiviso del progetto: la modifica arriva ai colleghi quando la committi`, `${tilde(settings, home)} is the project's shared file: the change reaches your teammates when you commit it`))
  }
  if (!ids.length) return ids
  for (const id of new Set(chosen.map((i) => i.id)))
    if (all.filter((i) => i.id === id).every((i) => chosen.some((x) => sameInstall(x, i))))
      rec.plan.warnings.push(
        tr(`${id}: è l'ultima installazione. Claude Code cancella anche le opzioni e i segreti salvati del plugin, che il ripristino non rimette; i dati in ~/.claude/plugins/data restano (--keep-data). La cartella della versione resta in cache per 14 giorni, poi Claude Code la cancella: dopo, per tornare indietro serve reinstallarlo`, `${id}: it's the last installation. Claude Code also deletes the plugin's saved options and secrets, which a restore doesn't bring back; the data in ~/.claude/plugins/data stays (--keep-data). The version folder stays in the cache for 14 days, then Claude Code deletes it: after that, going back requires reinstalling it`)
      )
  rec.plan.warnings.push(
    tr("Applicare avvia Claude Code, una volta per operazione (claude plugin uninstall). Vale anche per Orca·Claude, che usa la stessa cartella dei plugin. Se Claude Code è aperto, il plugin resta caricato fino alla prossima sessione", 'Applying starts Claude Code, once per operation (claude plugin uninstall). This also applies to Orca·Claude, which uses the same plugin folder. If Claude Code is open, the plugin stays loaded until the next session')
  )
  return ids
}
