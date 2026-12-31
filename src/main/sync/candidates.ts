// Candidati all'adozione e loro sorgenti: skill, istruzioni e server MCP trovati nelle app, nei progetti e in Orca.
// Solo letture.
import { nativeMatcher } from '../core/native'
import { referenceRoot } from './skillReferences'
import fsSync, { promises as fs } from 'node:fs'
import path from 'node:path'
import type { AdoptCandidate, AdoptCopy, McpTargetId, McpToolAppId, SyncTargetId } from '@shared/types'
import { installerName, isMcpToolApp, isToolTarget, TOOL_TARGETS } from '@shared/types'
import { tr } from '@shared/i18n'
import { isDir, normalize, readText } from '../core/fsutil'
import { isTracked } from '../core/gitIndex'
import { originText, skillOrigin } from '../scanner/origin'
import { openCodeConfigFiles } from '../paths/resolver'
import { parseFrontmatter } from '../scanner/parsers'
import { dirHash, fileHash, inspect, samePath } from './fsops'
import { fromTarget, hasSse, isCodexInternal, literalSecrets, onlyThere, readClaudeServers, readCodexServers, readOpenCodeServers, readTargetServers, unsupported, viewHash, type McpDef } from './mcp'
import { isBlueprints } from '@shared/inventorySets'
import { isUserFile } from './scope'
import { SKILL_TARGETS, INSTR_TARGETS, MCP_TARGETS, NOT_A_PROJECT, targetPath, onlyThereText, tilde, hasTarget, ctx, type Ctx, type CtxOptions } from './context'

const SKIP_SKILL_DIRS = new Set(['synced', '.system', '.trash', '.staging'])
type McpSourceKind = 'claude' | 'codex' | McpToolAppId | 'project' | 'orca' | 'mcpjson'

export interface McpSource {
  copy: AdoptCopy
  def: McpDef
  kind: McpSourceKind
  /** kind project: la cartella del progetto in ~/.claude.json; kind mcpjson: il progetto del .mcp.json. */
  project?: string
  /** Voce di uno strumento aggiuntivo che non si può portare nell'archivio senza cambiarne il senso (onlyThere). */
  lossy?: boolean
}

function distributedSource(c: Ctx, real: string) {
  return [referenceRoot(c.opts.userData), ...['plugins', 'skills'].map(d => path.join(c.paths.claude.home, d, 'synced'))]
    .some(d => normalize(real).startsWith(normalize(d) + path.sep))
}

export async function computeCandidates(opts: CtxOptions, pick?: { skill: string; repo?: string }): Promise<AdoptCandidate[]> {
  const c = await ctx(opts)
  const rules = opts.getSettings().native
  const native = nativeMatcher(c.paths.home, rules)
  const hasSkillKeys = rules?.some(rule => /^!?skill:/.test(rule))
  const byName = new Map<string, AdoptCopy[]>()
  for (const t of SKILL_TARGETS) {
    const dir = path.dirname(targetPath(c.paths, t, 'x'))
    let ents: fsSync.Dirent[] = []
    try {
      ents = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of ents) {
      if (pick && e.name !== pick.skill) continue
      if (e.name.startsWith('.') || SKIP_SKILL_DIRS.has(e.name) || c.manifest.skills[e.name]) continue
      if (!e.isDirectory() && !e.isSymbolicLink()) continue
      const full = path.join(dir, e.name)
      const md = path.join(full, 'SKILL.md')
      let real: string
      let mtime: Date
      try {
        real = await fs.realpath(full)
        mtime = (await fs.stat(md)).mtime
      } catch {
        continue // link rotto o cartella senza SKILL.md
      }
      // Già dentro l'archivio (link creato a mano): non è un candidato.
      if (samePath(path.dirname(real), path.join(c.root, 'skills')) || distributedSource(c, real)) continue
      const list = byName.get(e.name) ?? []
      list.push({ path: full, realPath: real, target: t, hash: await dirHash(real), mtime: mtime.toISOString(), linked: e.isSymbolicLink() })
      byName.set(e.name, list)
    }
  }
  const out: AdoptCandidate[] = []
  const { copies: local, managed } = await projectSkillCopies(c, pick ? (pick.repo ? [pick.repo] : []) : (await opts.getProjects?.()) ?? [], pick?.skill)
  for (const name of [...new Set([...byName.keys(), ...local.keys()])].sort((a, b) => a.localeCompare(b))) {
    const user = byName.get(name) ?? []
    const here = local.get(name) ?? []
    const projects: string[] = []
    for (const x of here) if (!projects.some((p) => samePath(p, x.project!))) projects.push(x.project!)
    // In un progetto solo resta locale: si propone di portarla fuori quando è copiata in più progetti o esiste anche per l'utente.
    if (!user.length && projects.length < 2 && !pick?.repo) continue
    // Tutte sorgenti scritte nei repo e nessuna copia utente: non c'è un'installazione da portare fuori.
    if (!user.length && here.every((x) => x.authored)) continue
    const copies = [...user, ...here]
    // Adoption can replace every copy. Protect the entire group if any source is native.
    let protectedCopy = false
    for (const x of copies) {
      const declared = hasSkillKeys && parseFrontmatter(await readText(path.join(x.path, 'SKILL.md')) ?? '').name
      if (native('skill:' + (declared || name), x.path)) {
        protectedCopy = true
        break
      }
    }
    if (protectedCopy) continue
    const has = (t: SyncTargetId) => user.some((x) => x.target === t)
    const inRepo = (d: string) => here.some((x) => x.path.split(path.sep).includes(d))
    const defaults: SyncTargetId[] = []
    if (has('claude') || (!user.length && inRepo('.claude'))) defaults.push('claude')
    if (has('agents') || (!user.length && inRepo('.agents'))) defaults.push('agents')
    else if (has('codex')) defaults.push('codex')
    const notes: string[] = []
    if (projects.length) {
      const installed = here.filter((x) => !x.authored)
      const inst: string[] = []
      for (const x of installed) if (!inst.some((p) => samePath(p, x.project!))) inst.push(x.project!)
      const variants = new Set(installed.map((x) => x.hash)).size
      if (inst.length)
        notes.push(
          tr(
            `copiata in ${inst.length} ${inst.length > 1 ? 'progetti' : 'progetto'}${variants > 1 ? `, ${variants} versioni diverse` : ''}${user.length ? ' e anche per l’utente' : ''}`,
            `copied into ${inst.length} ${inst.length > 1 ? 'projects' : 'project'}${variants > 1 ? `, ${variants} different versions` : ''}${user.length ? ' and also for the user' : ''}`
          )
        )
      const authored = here.filter((x) => x.authored)
      if (authored.length) {
        const repos = authored.map((x) => path.basename(x.project!)).join(', ')
        notes.push(tr(`sorgente scritta nel repo ${repos}: resta dov'è`, `source written in the repo ${repos}: it stays where it is`))
      }
      const tracked = inst.filter((p) => installed.some((x) => x.tracked && samePath(x.project!, p)))
      if (tracked.length)
        notes.push(
          tr(
            `versionata in git in ${tracked.length > 1 ? `${tracked.length} progetti` : path.basename(tracked[0])}: toglierla è una modifica da committare, e i colleghi avranno bisogno dell'installazione generale`,
            `tracked in git in ${tracked.length > 1 ? `${tracked.length} projects` : path.basename(tracked[0])}: removing it is a change to commit, and teammates will need the general installation`
          )
        )
      if (!user.length)
        notes.push(
          tr(
            'si propone spenta di default, accesa solo nei progetti dove c’è già (con un collegamento, per le app scelte)',
            'proposed off by default, on only in the projects where it already is (with a link, for the chosen apps)'
          )
        )
      if (!user.length) projects.splice(0, projects.length, ...inst)
    }
    for (const [installer, dirs] of managed.get(name) ?? []) {
      const where = dirs.length > 1 ? tr(`${dirs.length} progetti`, `${dirs.length} projects`) : path.basename(dirs[0])
      notes.push(tr(`in ${where} la gestisce ${installer}: lì resta com’è`, `managed by ${installer} in ${where}: it stays as it is there`))
    }
    out.push({
      key: `skill:${name}`,
      kind: 'skill',
      name,
      copies,
      identical: new Set(copies.map((x) => x.hash)).size === 1,
      defaultTargets: defaults,
      ...(notes.length ? { notes } : {}),
      ...(!user.length && projects.length ? { projects } : {})
    })
  }
  if (pick) return out
  // Prima istruzioni e MCP (pochi), poi le skill.
  out.unshift(...(await mcpCandidates(c)))
  if (!c.manifest.instructions.global) {
    const copies: AdoptCopy[] = []
    for (const t of INSTR_TARGETS) {
      const p = targetPath(c.paths, t, 'global')
      const text = await readText(p)
      if (text === undefined) continue
      // CLAUDE.md fatto solo di import non è una copia delle istruzioni.
      if (t === 'claude-md' && !text.split(/\r?\n/).some((l) => l.trim() && !/^@\S+$/.test(l.trim()))) continue
      const st = await fs.stat(p)
      copies.push({ path: p, realPath: await fs.realpath(p), target: t, hash: await fileHash(p), mtime: st.mtime.toISOString(), linked: (await inspect(p)).kind === 'link' })
    }
    if (copies.length) {
      out.unshift({
        key: 'instructions:global',
        kind: 'instructions',
        name: tr('AGENTS.md globale', 'Global AGENTS.md'),
        copies,
        identical: new Set(copies.map((x) => x.hash)).size === 1,
        defaultTargets: (await isDir(c.paths.claude.home)) ? ['codex-agents', 'claude-md'] : ['codex-agents']
      })
    }
  }
  return out.filter(item => item.kind === 'skill' || !item.copies.some(x => native(item.kind === 'instructions' ? 'instructions:' + x.realPath : item.key, x.path)))
}

/** Gli installatori che tengono aggiornata questa skill nei progetti: lì resta, in archivio non va. */
export async function skillInstallers(c: Ctx, name: string): Promise<string[]> {
  return [...((await projectSkillCopies(c, (await c.opts.getProjects?.()) ?? [], name)).managed.get(name)?.keys() ?? [])]
}

/**
 * Skill nelle cartelle dei progetti (.claude/skills, .agents/skills), per nome.
 * Restano fuori la home (lì sono le cartelle utente), l'archivio, le cartelle di backup e i collegamenti all'archivio.
 * managed: quelle messe da un installatore, che le aggiorna lui e non si adottano (nome → installatore → progetti).
 */
async function projectSkillCopies(c: Ctx, projects: string[], only?: string): Promise<{ copies: Map<string, AdoptCopy[]>; managed: Map<string, Map<string, string[]>> }> {
  const out = new Map<string, AdoptCopy[]>()
  const managed = new Map<string, Map<string, string[]>>()
  for (const proj of projects) {
    if (samePath(proj, c.paths.home) || isUserFile(c.paths, proj) || NOT_A_PROJECT.test(path.basename(proj))) continue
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
        if (only && e.name !== only) continue
        if (e.name.startsWith('.') || SKIP_SKILL_DIRS.has(e.name) || c.manifest.skills[e.name]) continue
        if (!e.isDirectory() && !e.isSymbolicLink()) continue
        const full = path.join(dir, e.name)
        const md = path.join(full, 'SKILL.md')
        let real: string
        let mtime: Date
        try {
          real = await fs.realpath(full)
          mtime = (await fs.stat(md)).mtime
        } catch {
          continue
        }
        if (samePath(path.dirname(real), path.join(c.root, 'skills'))) continue
        if (distributedSource(c, real)) continue
        const list = out.get(e.name) ?? []
        // .claude/skills e .agents/skills che puntano alla stessa cartella skills/ del repo: una copia sola.
        if (list.some((x) => samePath(x.realPath, real))) continue
        const text = (await readText(md)) ?? ''
        // Con un collegamento per skill il manifest dell'installatore sta accanto alla cartella vera.
        const origin = originText((await skillOrigin(full, text, proj)) ?? (await skillOrigin(real, text, proj)))
        if (isBlueprints(origin)) continue
        if (origin) {
          const by = managed.get(e.name) ?? new Map<string, string[]>()
          const dirs = by.get(installerName(origin)) ?? []
          if (!dirs.includes(proj)) dirs.push(proj)
          managed.set(e.name, by.set(installerName(origin), dirs))
          continue
        }
        const tracked = (await isTracked(full)) || (!samePath(real, full) && (await isTracked(real)))
        // Installata: la cartella vera sta in .claude/skills o .agents/skills, oppure è un collegamento. Altrimenti è la sorgente del repo (skills/).
        const authored = !e.isSymbolicLink() && !/[\\/]\.(claude|agents)[\\/]skills$/i.test(path.dirname(real))
        list.push({
          path: full,
          realPath: real,
          label: tr(`progetto ${path.basename(proj)}`, `project ${path.basename(proj)}`),
          hash: await dirHash(real),
          mtime: mtime.toISOString(),
          linked: e.isSymbolicLink(),
          project: proj,
          ...(tracked ? { tracked } : {}),
          ...(authored ? { authored } : {})
        })
        out.set(e.name, list)
      }
    }
  }
  return { copies: out, managed }
}

/** Tutte le definizioni MCP trovate nelle configurazioni (Orca in sola lettura), per nome. */
export async function mcpSources(c: Ctx): Promise<Map<string, McpSource[]>> {
  const byName = new Map<string, McpSource[]>()
  const add = (name: string, src: McpSource) => {
    if (c.manifest.mcp[name]) return
    const list = byName.get(name) ?? []
    list.push(src)
    byName.set(name, list)
  }
  const mtime = async (f: string) => (await fs.stat(f).catch(() => undefined))?.mtime.toISOString() ?? new Date(0).toISOString()
  const copy = (file: string, at: string, m: string, def: McpDef, target?: SyncTargetId, label?: string): AdoptCopy => ({
    path: file,
    realPath: `${file}#${at}`,
    target,
    label,
    hash: viewHash(def, 'core'),
    mtime: m,
    linked: false
  })
  const claudeFile = c.paths.claude.stateJson
  const claude = await readClaudeServers(claudeFile).catch(() => undefined)
  if (claude) {
    const m = await mtime(claudeFile)
    for (const [n, e] of Object.entries(claude.user)) {
      const def = fromTarget('mcp-claude', e)
      add(n, { copy: copy(claudeFile, `mcpServers.${n}`, m, def, 'mcp-claude'), def, kind: 'claude' })
    }
    for (const [proj, servers] of Object.entries(claude.projects))
      for (const [n, e] of Object.entries(servers)) {
        const def = fromTarget('mcp-claude', e)
        add(n, { copy: copy(claudeFile, `projects.${proj}.${n}`, m, def, undefined, tr(`progetto ${tilde(proj, c.paths.home)}`, `project ${tilde(proj, c.paths.home)}`)), def, kind: 'project', project: path.resolve(proj) })
      }
  }
  const codexFile = targetPath(c.paths, 'mcp-codex', '')
  const codex = await readCodexServers(codexFile).catch(() => undefined)
  if (codex) {
    const m = await mtime(codexFile)
    for (const [n, e] of Object.entries(codex)) {
      if (isCodexInternal(e, c.paths.codex.home)) continue
      const def = fromTarget('mcp-codex', e)
      add(n, { copy: copy(codexFile, `mcp_servers.${n}`, m, def, 'mcp-codex'), def, kind: 'codex' })
    }
  }
  if (hasTarget(c, 'mcp-opencode')) {
    // Con lo stesso nome in entrambi i file conta solo la voce che OpenCode usa.
    for (const f of openCodeConfigFiles(c.paths.tools!.opencode!)) {
      const servers = await readOpenCodeServers(f).catch(() => undefined)
      const m = await mtime(f)
      for (const [n, e] of Object.entries(servers ?? {})) {
        if (!samePath(targetPath(c.paths, 'mcp-opencode', n), f)) continue
        const def = fromTarget('mcp-opencode', e)
        add(n, { copy: copy(f, `mcp.${n}`, m, def, 'mcp-opencode'), def, kind: 'opencode', lossy: onlyThere('mcp-opencode', e) })
      }
    }
  }
  for (const t of ['mcp-cursor', 'mcp-copilot'] as const) {
    if (!hasTarget(c, t)) continue
    const f = targetPath(c.paths, t, '')
    const m = await mtime(f)
    for (const [n, e] of Object.entries((await readTargetServers(t, f).catch(() => undefined)) ?? {})) {
      const def = fromTarget(t, e)
      add(n, { copy: copy(f, `mcpServers.${n}`, m, def, t), def, kind: TOOL_TARGETS[t], lossy: onlyThere(t, e) })
    }
  }
  // .mcp.json dei progetti (spesso versionati): restano fuori la home, l'archivio, le cartelle di backup
  // e i server che usano ${CLAUDE_PROJECT_DIR}, che dipendono dal progetto.
  for (const proj of (await c.opts.getProjects?.()) ?? []) {
    if (samePath(proj, c.paths.home) || isUserFile(c.paths, proj) || NOT_A_PROJECT.test(path.basename(proj))) continue
    const rel = path.relative(c.root, proj)
    if (!rel || (!rel.startsWith('..') && !path.isAbsolute(rel))) continue
    const f = path.join(proj, '.mcp.json')
    const servers = (await readClaudeServers(f).catch(() => undefined))?.user
    if (!servers || !Object.keys(servers).length) continue
    const m = await mtime(f)
    const tracked = await isTracked(f)
    for (const [n, e] of Object.entries(servers)) {
      if (JSON.stringify(e).includes('CLAUDE_PROJECT_DIR')) continue
      const def = fromTarget('mcp-claude', e)
      const cp = { ...copy(f, `mcpServers.${n}`, m, def, undefined, tr(`.mcp.json di ${path.basename(proj)}`, `.mcp.json of ${path.basename(proj)}`)), project: proj, ...(tracked ? { tracked } : {}) }
      add(n, { copy: cp, def, kind: 'mcpjson', project: proj })
    }
  }
  for (const h of c.paths.orca.claudeHomes) {
    const f = path.join(h, '.claude.json')
    const orca = await readClaudeServers(f).catch(() => undefined)
    if (!orca) continue
    const m = await mtime(f)
    for (const [n, e] of Object.entries(orca.user)) {
      const def = fromTarget('mcp-claude', e)
      // Orca copia i server di ~/.claude.json nel suo profilo: interessa solo ciò che c'è solo lì o è diverso.
      const mine = claude?.user[n]
      if (mine && viewHash(fromTarget('mcp-claude', mine), 'mcp-claude') === viewHash(def, 'mcp-claude')) continue
      add(n, { copy: copy(f, `mcpServers.${n}`, m, def, undefined, 'Orca·Claude'), def, kind: 'orca' })
    }
  }
  return byName
}

/** Le destinazioni proposte per un server: Codex non ha SSE, gli strumenti aggiuntivi solo se ci sono e se il server si traduce fedelmente. */
export function faithfulTargets(c: Ctx, def: McpDef): McpTargetId[] {
  return MCP_TARGETS.filter((t) => (isToolTarget(t) ? hasTarget(c, t) && !unsupported(def, t).length : hasSse(t) || def.transport !== 'sse'))
}

async function mcpCandidates(c: Ctx): Promise<AdoptCandidate[]> {
  const out: AdoptCandidate[] = []
  for (const [name, srcs] of [...(await mcpSources(c))].sort(([a], [b]) => a.localeCompare(b))) {
    // Solo nei .mcp.json: candidato quando è copiato in almeno due progetti, come le skill locali.
    const jsons = srcs.filter((s) => s.kind === 'mcpjson')
    if (jsons.length === srcs.length && new Set(jsons.map((s) => s.project!.toLowerCase())).size < 2) continue
    const clean = srcs.filter((s) => !s.lossy && !literalSecrets(s.def).length)
    const first = clean[0] ?? srcs[0]
    const notes: string[] = []
    // Nessuna voce utente nelle app: si propone spento di default, acceso solo nei progetti che lo definiscono.
    const projects: string[] = []
    if (!srcs.some((s) => s.kind === 'claude' || s.kind === 'codex' || isMcpToolApp(s.kind)))
      for (const s of srcs) if (s.project && (await isDir(s.project)) && !projects.some((x) => samePath(x, s.project!))) projects.push(s.project)
    const where = (x: string) => (samePath(x, c.paths.home) ? tr('~ (la home)', '~ (home)') : tilde(x, c.paths.home))
    if (projects.length) {
      const list = projects.map(where).join(', ')
      notes.push(
        tr(
          `definito solo per ${projects.length > 1 ? 'i progetti' : 'il progetto'} ${list}: si propone spento di default, acceso solo lì`,
          `defined only for the ${projects.length > 1 ? 'projects' : 'project'} ${list}: proposed off by default, on only there`
        )
      )
    } else if (srcs.every((s) => s.kind === 'project')) notes.push(tr('definito solo per un progetto: adottandolo diventa globale', 'defined only for one project: adopting it makes it global'))
    if (srcs.every((s) => s.kind === 'orca')) notes.push(tr('oggi esiste solo in Orca', 'it currently exists only in Orca'))
    if (jsons.length) {
      const differ = new Set(jsons.map((s) => s.copy.hash)).size > 1
      notes.push(
        tr(
          `nel .mcp.json di ${jsons.length} ${jsons.length > 1 ? 'progetti' : 'progetto'}${differ ? ', con definizioni diverse' : ''}: adottandolo la voce si toglie da lì`,
          `in the .mcp.json of ${jsons.length} ${jsons.length > 1 ? 'projects' : 'project'}${differ ? ', with different definitions' : ''}: adopting it removes the entry from there`
        )
      )
      const tracked = jsons.filter((s) => s.copy.tracked)
      if (tracked.length)
        notes.push(
          tr(
            `.mcp.json versionato in git in ${tracked.length > 1 ? `${tracked.length} progetti` : path.basename(tracked[0].project!)}: toglierlo è una modifica da committare, e i colleghi avranno bisogno dell'installazione generale`,
            `.mcp.json tracked in git in ${tracked.length > 1 ? `${tracked.length} projects` : path.basename(tracked[0].project!)}: removing it is a change to commit, and teammates will need the general installation`
          )
        )
    }
    out.push({
      key: `mcp:${name}`,
      kind: 'mcp',
      name,
      copies: srcs.map((s) => s.copy),
      identical: new Set(srcs.map((s) => s.copy.hash)).size === 1,
      defaultTargets: faithfulTargets(c, first.def),
      blocked: clean.length ? undefined : !literalSecrets(first.def).length ? onlyThereText(first.copy.target as McpTargetId) : tr(`contiene un segreto in chiaro (${literalSecrets(first.def).join(', ')}): spostalo in una variabile d'ambiente, poi riprova`, `contains a plain-text secret (${literalSecrets(first.def).join(', ')}): move it to an environment variable, then try again`),
      notes,
      ...(projects.length ? { projects } : {})
    })
  }
  return out
}
