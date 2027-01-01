// Piani degli interruttori: default di un elemento, eccezioni per progetto (planScope) e destinazioni (planTarget).
import path from 'node:path'
import type { McpTargetId, ScopeChange, ScopeValue, SyncPlan, SyncTargetId, TargetAppId } from '@shared/types'
import { CODEX_BUNDLED_KEY, isMcpToolApp, isToolTarget, TARGET_APP_NAMES, targetApp } from '@shared/types'
import { tr } from '@shared/i18n'
import { hasAgentGuide } from './agentGuide'
import { isDir } from '../core/fsutil'
import { fingerprint, inspect, pointsTo, samePath } from './fsops'
import { entryFp, hasSse, literalSecrets, mcpFile, readDef, readEntry, sameEntry, unsupported } from './mcp'
import { gitLayout } from './repo'
import { claudeSettingEdits, pickString, skillText } from './claudeSettings'
import { installedPlugins, pluginEdits } from './plugins'
import { analyzeRepo, claudeProjectsWith, claudeResidues, codexTrust, itemDefault, overrideOf, removedWhenOff, repoRulesKey, splitKey, withDefault, type ScopeCtx } from './scope'
import { orcaMcp, orcaPlanWarnings } from './orcaMcp'
import { suspendedMirrors, type Mirror } from './mirror'
import { bundledSkillsEdits, orcaWarnings, pluginDefaultEdits, readSkillToggle, userSkillEdits, type OrcaNote } from './userDefaults'
import { MANIFEST_FILE, type Manifest } from './store'
import { targetPath, codexAlternative, tilde, hasTarget, isMcpTarget, noTarget, offDetail, shadowWarning, ctx, scopeCtx, type Ctx } from './context'
import { newPlan, push, pushEdit, type Internal, type PlanRecord, type PlanEnv } from './plan'

/** I piani degli interruttori conoscono i mirroring fermi: lì non si creano collegamenti. */
type ScopeEnv = PlanEnv & { mirrors?: Map<string, Mirror> }
const pausedText = (name: string, m?: Mirror) => tr(`${name}: mirroring fermo, i collegamenti tornano quando riparte. ${m?.problem ?? ''}`, `${name}: mirroring paused, the links come back when it resumes. ${m?.problem ?? ''}`).trim()

export async function planTarget(env: ScopeEnv, key: string, app: TargetAppId, on: boolean): Promise<SyncPlan> {
  const c = await ctx(env.opts)
  const next = structuredClone(c.manifest)
  const { kind, name } = splitKey(key)
  const table = kind === 'skill' ? next.skills : next.mcp
  const invalid = tr('Destinazione non valida o cambiata. Ripeti la scansione.', 'Invalid or changed destination. Scan again.')
  if (!Object.hasOwn(table, name) || !name || name.startsWith('.') || /[\\/:]/.test(name) ||
      !(['claude', 'codex'].includes(app) || (isMcpToolApp(app) && kind === 'mcp')) || typeof on !== 'boolean') throw new Error(invalid)
  const entry = table[name]
  if (kind === 'skill' && next.skills[name].mirror?.from === app) throw new Error(tr('È l’agente che distribuisce la skill: lì c’è già l’originale.', 'This is the agent that distributes the skill: the original is already there.'))
  const targets: SyncTargetId[] = entry.targets
  const shared = kind === 'skill' && (targets.includes('agents') || next.skills[name].sharedCodex)
  const t = kind === 'mcp' ? `mcp-${app}` as const
    : app === 'claude' ? 'claude' : shared ? 'agents' : 'codex'
  if (targets.includes(t) === on) throw new Error(invalid)
  if (!hasTarget(c, t)) throw new Error(noTarget(name, t))
  if (on) targets.push(t)
  else targets.splice(targets.indexOf(t), 1)
  const rec = newPlan(env.plans, 'scope')
  const suspended = suspendedMirrors(env.mirrors)
  rec.plan.targetChange = true
  if (t === 'agents') {
    if (on) delete next.skills[name].sharedCodex
    else next.skills[name].sharedCodex = true
    rec.plan.warnings.push(tr('Anche altri agenti leggono la cartella condivisa .agents/skills.', 'Other agents also read the shared .agents/skills folder.'))
  }
  const file = targetPath(c.paths, t, name)
  const manifest = path.join(c.root, MANIFEST_FILE)
  const agent = TARGET_APP_NAMES[app]
  const detail = on ? tr(`Distribuisci ${name} a ${agent}`, `Distribute ${name} to ${agent}`)
    : tr(`Interrompi la distribuzione di ${name} a ${agent}`, `Stop distributing ${name} to ${agent}`)
  const conflict = tr('La destinazione contiene una copia indipendente o modificata. Controllala in Archivio e backup.', 'The destination has an independent or changed copy. Review Library and backups.')
  const source = kind === 'skill' ? path.join(c.root, 'skills', name) : mcpFile(c.root, name)
  if (on && (await inspect(source)).kind !== (kind === 'skill' ? 'dir' : 'file')) throw new Error(invalid)
  push(rec, { op: 'scope', itemKey: key, path: manifest, detail, auto: false, backup: false },
    { manifest: next, manifestFp: await fingerprint(manifest), source, sourceFp: await fingerprint(source) })
  const op = on ? 'link' : 'unlink'
  const action = { op, itemKey: key, target: t, path: file, detail: tilde(file, c.paths.home), auto: false, backup: !on } as const
  if (isMcpTarget(t)) {
    const def = await readDef(source)
    if (!def || literalSecrets(def).length || (on && t === 'mcp-codex' && def.transport === 'sse')) throw new Error(invalid)
    if (on && def.transport === 'sse' && !hasSse(t)) throw new Error(unsupported(def, t)[0])
    const cur = await readEntry(t, file, name)
    // Una voce già uguale in uno strumento aggiuntivo si registra soltanto: spesso il server c'era prima che lo strumento fosse una destinazione.
    if (cur && ((on && !isToolTarget(t)) || !sameEntry(t, cur, withDefault(def, t, entry.default)))) throw new Error(conflict)
    if (on) rec.plan.warnings.push(...unsupported(def, t))
    else if (cur) rec.plan.warnings.push(...shadowWarning(c, t, name))
    // Spento per tutti in un'app senza interruttore: la voce che c'è si toglie qui, non al riallineamento successivo.
    const off = on && entry.default === 'off' && removedWhenOff(t)
    if (off ? !!cur : on !== !!cur)
      push(rec, off ? { ...action, op: 'unlink', detail: offDetail(t, name, tilde(file, c.paths.home)), backup: true } : action, { mcp: { t, name }, fp: entryFp(cur) })
  } else {
    const dest = await inspect(file)
    if (dest.kind !== 'missing' && (on || dest.kind !== 'link' || !await pointsTo(file, source))) throw new Error(conflict)
    const alt = codexAlternative([t])
    if (on && alt && (await inspect(targetPath(c.paths, alt, name))).kind !== 'missing') throw new Error(conflict)
    const paused = on && suspended.has(name)
    if (paused) rec.plan.warnings.push(pausedText(name, env.mirrors?.get(name)))
    if (on ? entry.default !== 'off' && !paused : dest.kind !== 'missing')
      push(rec, action, { fp: await fingerprint(file) })
  }
  // Ricalcola solo questa destinazione. Alla rimozione ritira le eccezioni locali, conservando le regole.
  const scoped: Manifest = { version: 1, skills: {}, mcp: {}, instructions: {}, repos: on ? next.repos : {} }
  if (isMcpTarget(t)) scoped.mcp[name] = { targets: [t], default: entry.default }
  else scoped.skills[name] = { ...next.skills[name], targets: [t] }
  for (const repo of Object.keys(next.repos)) {
    if (!overrideOf(next, key, repo)) continue
    const { edits, status } = await analyzeRepo({ ...scopeCtx(c, scoped), suspended }, repo, c.manifest)
    for (const e of edits) {
      if (e.op === 'trust' && !(on && t === 'mcp-codex' && (entry.default ?? 'on') !== overrideOf(next, key, repo))) continue
      await pushEdit(c, rec, e)
    }
    for (const a of status.items.find(i => i.key === key)?.apps ?? [])
      if (a.detail) rec.plan.warnings.push(repo + ' · ' + a.detail)
  }
  return rec.plan
}

/**
 * Interruttori: cambia il default di un elemento o l'eccezione di un repo.
 * Il piano contiene la modifica del manifest e tutte le scritture che ne derivano (globali e nei repo).
 */
export async function planScope(env: ScopeEnv, changes: ScopeChange[]): Promise<SyncPlan> {
  const c = await ctx(env.opts)
  const rec = newPlan(env.plans, 'scope')
  const home = c.paths.home
  const prev = c.manifest
  const suspended = suspendedMirrors(env.mirrors)
  const next = structuredClone(prev) as Manifest
  next.repos ??= {}
  const touched: string[] = []
  const lines: string[] = []
  const setOverride = (repo: string, key: string, value: ScopeChange['value']) => {
    const k = repoRulesKey(next, repo) ?? repo
    const r = (next.repos[k] ??= {})
    r.on = (r.on ?? []).filter((x) => x !== key)
    r.off = (r.off ?? []).filter((x) => x !== key)
    if (value === 'on') r.on.push(key)
    if (value === 'off') r.off.push(key)
    if (!touched.some((x) => samePath(x, k))) touched.push(k)
  }
  const orca: OrcaNote[] = []
  // Plugin: niente archivio, si scrive direttamente nei file del repo.
  const pluginChanges = changes.filter((ch) => ch.key.startsWith('plugin:'))
  if (pluginChanges.length) {
    const sc = scopeCtx(c)
    const installed = await installedPlugins(c.paths)
    for (const ch of pluginChanges) {
      const id = ch.key.slice('plugin:'.length)
      const p = installed.find((x) => x.id === id)
      if (!p) {
        rec.plan.warnings.push(tr(`${id}: plugin non installato`, `${id}: plugin not installed`))
        continue
      }
      if (!ch.repo) {
        // Default del plugin: a livello utente, nei file di Claude e Codex.
        const r = await pluginDefaultEdits(sc, p, ch.value, ch.app)
        for (const e of r.edits) await pushEdit(c, rec, e)
        rec.plan.warnings.push(...r.warnings)
        orca.push(...r.orca)
        continue
      }
      if (!(await isDir(ch.repo))) {
        rec.plan.warnings.push(tr(`${ch.repo}: cartella non trovata`, `${ch.repo}: folder not found`))
        continue
      }
      const layout = await gitLayout(ch.repo)
      const r = await pluginEdits(sc, layout, p, ch.value, ch.personal)
      for (const e of r.edits) await pushEdit(c, rec, e)
      rec.plan.warnings.push(...r.warnings)
      if (r.needTrust) {
        const t = await codexTrust(sc, layout)
        if (t.edit) await pushEdit(c, rec, t.edit)
        for (const n of t.notes) rec.plan.warnings.push(`${tilde(layout.project, home)}: ${n}`)
      }
    }
  }
  for (const ch of changes) {
    if (ch.key.startsWith('plugin:')) continue
    if (ch.key === CODEX_BUNDLED_KEY) {
      // Skill incluse con Codex: tutte insieme e solo per l'utente ([skills.bundled] in ~/.codex/config.toml).
      if (ch.repo) {
        rec.plan.warnings.push(tr('Skill incluse con Codex: si accendono e spengono solo per l’utente, non per un repo', 'Skills included with Codex: they turn on and off only for the user, not per repo'))
        continue
      }
      const r = await bundledSkillsEdits(scopeCtx(c), ch.value)
      for (const e of r.edits) await pushEdit(c, rec, e)
      rec.plan.warnings.push(...r.warnings)
      orca.push(...r.orca)
      continue
    }
    let kind: 'skill' | 'mcp'
    let name: string
    try {
      ;({ kind, name } = splitKey(ch.key))
    } catch {
      rec.plan.warnings.push(tr(`${ch.key}: chiave non valida`, `${ch.key}: invalid key`))
      continue
    }
    const entry = kind === 'skill' ? next.skills[name] : next.mcp[name]
    const what = kind === 'skill' ? tr(`la skill ${name}`, `the skill ${name}`) : tr(`il server MCP ${name}`, `the MCP server ${name}`)
    if (!entry && kind === 'skill' && ch.repo) {
      await planOutsideSkill(c, rec, name, ch.repo, ch.value)
      continue
    }
    if (!entry && kind === 'skill') {
      // Skill fuori dall'archivio, default per l'utente: skillOverrides di Claude, [[skills.config]] di Codex.
      const r = await userSkillEdits(scopeCtx(c), name, ch.value, ch.app)
      for (const e of r.edits) await pushEdit(c, rec, e)
      rec.plan.warnings.push(...r.warnings)
      orca.push(...r.orca)
      continue
    }
    if (!entry) {
      rec.plan.warnings.push(tr(`${name}: non è gestito dall'archivio, adottalo prima`, `${name}: not managed by the library, adopt it first`))
      continue
    }
    if (!ch.repo) {
      if (ch.value === 'inherit' || (entry.default ?? 'on') === ch.value) continue
      entry.default = ch.value
      lines.push(ch.value === 'on' ? tr(`${what} acceso ovunque`, `${what} on everywhere`) : tr(`${what} spento di default, acceso solo nei repo scelti`, `${what} off by default, on only in the chosen repos`))
      if (kind === 'mcp' && ch.value === 'off' && (entry.targets as McpTargetId[]).includes('mcp-claude')) {
        for (const p of await claudeProjectsWith(scopeCtx(c), name)) {
          if (overrideOf(next, ch.key, p)) continue
          setOverride(p, ch.key, 'on')
          rec.plan.warnings.push(tr(`${name} è già definito per ${tilde(p, home)} in ~/.claude.json: lì resta acceso (eccezione registrata)`, `${name} is already defined for ${tilde(p, home)} in ~/.claude.json: it stays on there (exception recorded)`))
        }
      }
      continue
    }
    if (!(await isDir(ch.repo))) {
      rec.plan.warnings.push(tr(`${ch.repo}: cartella non trovata`, `${ch.repo}: folder not found`))
      continue
    }
    const repo = (await gitLayout(ch.repo)).project
    if ((overrideOf(next, ch.key, repo) ?? 'inherit') === ch.value) continue
    setOverride(repo, ch.key, ch.value)
    lines.push(`${tilde(repo, home)}: ${name} ${ch.value === 'inherit' ? tr('segue il default', 'follows the default') : ch.value === 'on' ? tr('acceso', 'on') : tr('spento', 'off')}`)
  }
  // Copie di Orca (sola lettura) che non hanno ancora i nuovi default: un avviso per copia.
  if (rec.plan.actions.some((a) => a.op === 'user')) rec.plan.warnings.push(...orcaWarnings(orca))
  if (!lines.length) {
    if (!rec.plan.actions.length) rec.plan.warnings.push(tr('Nessuna modifica da applicare', 'No changes to apply'))
    return rec.plan
  }
  const manifestPath = path.join(c.root, MANIFEST_FILE)
  push(rec, { op: 'scope', itemKey: 'scope', path: manifestPath, detail: tr(`Registra nell'archivio: ${lines.join('; ')}`, `Record in the library: ${lines.join('; ')}`), auto: false, backup: false }, { manifest: next, manifestFp: await fingerprint(manifestPath) })

  // Default cambiati: collegamenti e voci globali.
  for (const [name, e] of Object.entries(next.skills)) {
    const was = prev.skills[name]?.default ?? 'on'
    const now = e.default ?? 'on'
    if (was === now) continue
    const ssot = path.join(c.root, 'skills', name)
    for (const t of e.targets) {
      const p = targetPath(c.paths, t, name)
      const o = await inspect(p)
      const short = tilde(p, home)
      if (now === 'off' && o.kind === 'link' && (await pointsTo(p, ssot)))
        push(rec, { op: 'unlink', itemKey: `skill:${name}`, target: t, path: p, detail: tr(`Togli il collegamento globale ${short}: ${name} si accende solo nei repo scelti`, `Remove the global link ${short}: ${name} turns on only in the chosen repos`), auto: false, backup: false }, { fp: await fingerprint(p) })
      else if (now === 'off' && o.kind !== 'missing') rec.plan.warnings.push(tr(`${short} non è un collegamento all'archivio: resta com'è`, `${short} is not a link to the library: it stays as it is`))
      else if (now === 'on' && o.kind === 'missing' && !suspended.has(name))
        push(rec, { op: 'link', itemKey: `skill:${name}`, target: t, path: p, detail: tr(`Ricrea ${short} collegato all'archivio: ${name} torna accesa ovunque`, `Recreate ${short} linked to the library: ${name} is on everywhere again`), auto: false, backup: false }, { fp: 'missing' })
    }
  }
  for (const [name, e] of Object.entries(next.mcp)) {
    const was = prev.mcp[name]?.default ?? 'on'
    const now = e.default ?? 'on'
    if (was === now) continue
    for (const t of e.targets) {
      if (!hasTarget(c, t)) {
        rec.plan.warnings.push(noTarget(name, t))
        continue
      }
      const p = targetPath(c.paths, t, name)
      const cur = await readEntry(t, p, name).catch(() => undefined)
      const int: Internal = { fp: entryFp(cur), mcp: { t, name } }
      const short = tilde(p, home)
      const appName = TARGET_APP_NAMES[targetApp(t)]
      if (removedWhenOff(t)) {
        if (now === 'off' && cur) push(rec, { op: 'unlink', itemKey: `mcp:${name}`, target: t, path: p, detail: offDetail(t, name, short), auto: false, backup: true }, int)
        if (now === 'on' && !cur) push(rec, { op: 'link', itemKey: `mcp:${name}`, target: t, path: p, detail: tr(`Aggiungi ${name} ai server utente di ${appName} (${short})`, `Add ${name} to ${appName}'s user servers (${short})`), auto: false, backup: false }, int)
      } else {
        const how = t === 'mcp-codex' ? 'enabled = false' : 'disabled'
        push(rec, { op: 'push', itemKey: `mcp:${name}`, target: t, path: p, detail: now === 'off' ? tr(`Spegni ${name} per ${appName} a livello utente (${how} in ${short})`, `Turn off ${name} for ${appName} at the user level (${how} in ${short})`) : tr(`Accendi ${name} per ${appName} a livello utente (${short})`, `Turn on ${name} for ${appName} at the user level (${short})`), auto: false, backup: true }, int)
      }
    }
  }

  // Repo: ricevono le scritture degli elementi cambiati qui, nel default o con un'eccezione. Il resto lo sistema il riallineamento.
  const sc: ScopeCtx = { ...scopeCtx(c, next), suspended }
  for (const name of new Set(changes.filter((ch) => ch.key.startsWith('skill:') && ch.value !== 'off').map((ch) => ch.key.slice(6))))
    if (suspended.has(name)) rec.plan.warnings.push(pausedText(name, env.mirrors?.get(name)))
  const defaults = [...Object.keys(next.skills).map((n) => `skill:${n}`), ...Object.keys(next.mcp).map((n) => `mcp:${n}`)].filter((k) => itemDefault(prev, k) !== itemDefault(next, k))
  const exceptions = (r: string) => [...new Set(changes.map((ch) => ch.key).concat(defaults))].filter((k) => /^(skill|mcp):/.test(k) && overrideOf(prev, k, r) !== overrideOf(next, k, r))
  const covered: string[] = []
  const repos: string[] = []
  for (const r of [...Object.keys(next.repos), ...touched]) if (!repos.some((x) => samePath(x, r))) repos.push(r)
  for (const r of repos) {
    const only = new Set([...defaults, ...exceptions(r)])
    if (!only.size) continue
    const { status, edits } = await analyzeRepo(sc, r, prev, only)
    covered.push(status.repo, ...status.worktrees)
    for (const e of edits) await pushEdit(c, rec, e)
    for (const n of status.notes) rec.plan.warnings.push(`${tilde(status.repo, home)}: ${n}`)
    for (const i of status.items)
      for (const a of i.apps)
        if (a.state === 'unsupported' || a.state === 'conflict') rec.plan.warnings.push(`${tilde(status.repo, home)}: ${i.name} (${TARGET_APP_NAMES[a.app]}) ${a.detail}`)
  }
  for (const e of await claudeResidues(sc, covered, new Set(defaults))) await pushEdit(c, rec, e)
  // Orca: cosa cambia da solo nei suoi profili e cosa resta da fare a mano, solo per gli elementi di questo piano.
  const inOrca = await orcaMcp(sc, { applied: true, want: (key, dir) => defaults.includes(key) || (!!dir && exceptions(dir).includes(key)) })
  rec.plan.warnings.push(...orcaPlanWarnings(inOrca, sc.short))
  return rec.plan
}

/**
 * Skill fuori dall'archivio in un repo: per Claude skillOverrides nei settings del repo (come i plugin).
 * Codex non ha un interruttore per repo per le skill: resta accesa, il piano lo dice.
 * Le skill dei plugin non si spengono così (skillOverrides non vale per loro): passano dal plugin.
 */
async function planOutsideSkill(c: Ctx, rec: PlanRecord, name: string, repo: string, value: ScopeValue): Promise<void> {
  if (!(await isDir(repo))) {
    rec.plan.warnings.push(tr(`${repo}: cartella non trovata`, `${repo}: folder not found`))
    return
  }
  const sc = scopeCtx(c)
  const layout = await gitLayout(repo)
  const guide = name === 'polycontext' && await hasAgentGuide(c.paths)
  const want = value === 'inherit' ? undefined : value
  for (const dir of layout.dirs)
    for (const e of await claudeSettingEdits(sc, layout, dir, { itemKey: `skill:${name}`, keyPath: ['skillOverrides', name], pick: pickString, want, personal: guide, text: skillText(name) })) await pushEdit(c, rec, e)
  if (guide && want === 'off') {
    rec.plan.warnings.push(tr('Claude disattiva la skill. Negli altri agenti resta visibile e la guida chiede di rispettare l’esclusione locale.', 'Claude disables the skill. In other agents it remains visible and the guide instructs them to respect the local opt-out.'))
  } else if (want === 'off') {
    const codexDirs = [path.join(c.paths.codex.home, 'skills'), path.join(c.paths.codex.home, 'skills', '.system'), c.paths.codex.agentsSkills]
    for (const d of codexDirs)
      if ((await inspect(path.join(d, name))).kind !== 'missing') {
        rec.plan.warnings.push(tr(`${name}: per Codex resta accesa, perché Codex non ha un interruttore per repo per le skill (serve una skill dell'archivio spenta di default)`, `${name}: it stays on for Codex, because Codex has no per-repo switch for skills (it needs a library skill that is off by default)`))
        break
      }
  }
  if (want === 'on' && (await readSkillToggle(path.join(c.paths.codex.home, 'config.toml'), name).catch(() => undefined)) === false)
    rec.plan.warnings.push(tr(`${name}: per Codex resta spenta, perché [[skills.config]] in ~/.codex/config.toml la spegne per l'utente in tutti i repo`, `${name}: it stays off for Codex, because [[skills.config]] in ~/.codex/config.toml turns it off for the user in all repos`))
}
