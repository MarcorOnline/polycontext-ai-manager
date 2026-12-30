// Piani che portano elementi nell'archivio: adozione, condivisione da una colonna di Agenti e installazione dal valutatore di skill.
import path from 'node:path'
import type { AdoptCandidate, AdoptRequest, Inventory, McpTargetId, PlanItemInfo, SkillTargetId, SyncPlan, SyncTargetId } from '@shared/types'
import { TARGET_APP_NAMES, targetApp } from '@shared/types'
import { tr } from '@shared/i18n'
import { exists, expandHome, isDir, readText } from '../core/fsutil'
import { findImports } from '../scanner/parsers'
import { fingerprint, inspect, pointsTo, samePath } from './fsops'
import { defHash, entryFp, literalSecrets, mcpFile, normalizeDef, readEntry, sameEntry, unsupported, viewFor, type McpDef } from './mcp'
import { gitLayout } from './repo'
import { adoptionBlock } from '@shared/inventorySets'
import { appBudget } from '@shared/budget'
import { analyzeRepo, editPath, repoRulesKey, withDefault, type ScopeCtx } from './scope'
import type { Manifest } from './store'
import { SKILL_TARGETS, INSTR_TARGETS, MCP_TARGETS, INSTR_FILE, parseKey, targetPath, openCodeOnlyText, codexAlternative, tilde, hasTarget, noOpenCode, ctx, scopeCtx, importRef, type Ctx } from './context'
import { computeCandidates, mcpSources, faithfulTargets, type McpSource } from './candidates'
import { newPlan, push, pushEdit, type Internal, type PlanRecord, type PlanEnv } from './plan'

/** Una skill da installare dalla quarantena: la richiesta di adozione, come chiamarne la sorgente e la riga della scheda. */
export interface InstallItem {
  req: AdoptRequest
  from: string
  info: PlanItemInfo
  /** Il nome di prima, se la skill è stata rinominata: la vecchia esce dall'archivio e dalle app insieme all'installazione. */
  replaces?: string
}

/** Elemento adottato spento di default: serve dopo, per le eccezioni nei progetti. */
type OffAdopt =
  | { kind: 'mcp'; name: string; def: McpDef; targets: McpTargetId[]; repos: string[] }
  | { kind: 'skill'; name: string; targets: SkillTargetId[]; repos: string[]; retiring: string[] }

/** The renderer selects a scanned package, never a path or a destination. */
export async function planShare(env: PlanEnv, inv: Inventory | null, app: string, id: string, repo?: string): Promise<SyncPlan> {
  const stale = tr('La sorgente o il progetto sono cambiati. Ripeti la scansione.', 'The source or project changed. Scan again.')
  const conflict = tr('Ci sono copie o destinazioni da verificare. Confrontale in Elementi → Archivio e backup.', 'Review the copies and targets in Items → Library and backups.')
  if (!inv || (app !== 'claude' && app !== 'codex') || (repo !== undefined && (!repo || !inv.projects.some(p => p.path === repo)))) throw new Error(stale)
  const entry = appBudget(inv, new Map(), app, repo).items.find(e => e.inst.id === id)
  if (!entry || !['skill', 'mcp'].includes(entry.inst.kind)) throw new Error(stale)
  const reason = adoptionBlock(entry, app, repo)
  if (reason) throw new Error(reason)
  const { inst } = entry
  const c = await ctx(env.opts)
  const rec = newPlan(env.plans, 'adopt')
  rec.libraryRoot = c.root
  if (inst.kind === 'mcp') {
    if (!/^[\w.-]+$/.test(inst.name) || inst.name.startsWith('.')) throw new Error(tr('Nome del server non supportato.', 'Unsupported server name.'))
    const target = app === 'claude' ? 'mcp-claude' : 'mcp-codex'
    const source = (await mcpSources(c)).get(inst.name)?.find(s => s.copy.target === target && samePath(s.copy.path, inst.path))
    if (!source) throw new Error(conflict)
    await planAdoptMcp(c, rec, { key: 'mcp:' + inst.name, sourcePath: source.copy.realPath, targets: faithfulTargets(c, source.def) }, inst.name)
    if (rec.plan.actions.some(a => a.op === 'repo' || a.op === 'replace' || a.backup)) throw new Error(conflict)
  } else {
    const name = path.basename(inst.path)
    const cand = (await computeCandidates(env.opts, { skill: name, repo })).find(x => x.key === 'skill:' + name)
    if (!cand || (repo && !cand.projects)) throw new Error(conflict)
    const copies = cand.copies
    const source = copies.find(x => samePath(x.path, inst.path) && samePath(x.realPath, inst.realPath))
    if (!source || copies.some(x => x.authored || x.hash !== source.hash)) throw new Error(conflict)
    const targets: SkillTargetId[] = ['claude', cand.defaultTargets.includes('codex') ? 'codex' : 'agents']
    const offs: OffAdopt[] = []
    await planAdoptFile(c, rec, { key: cand.key, sourcePath: source.realPath, targets, offExcept: repo ? [repo] : undefined }, cand, offs)
    if (offs.length) await planAdoptRepos(c, rec, offs)
    if (rec.plan.actions.some(a => a.op === 'adopt' ? a.backup :
      (a.op === 'replace' || a.op === 'retire') && !copies.some(x => samePath(x.path, a.path) || samePath(x.realPath, a.path)))) throw new Error(conflict)
  }
  rec.plan.notes = [repo ? tr('Poly conserva la skill e la attiva solo nel progetto scelto e nei suoi worktree.', 'Poly stores the skill and enables it only in the selected project and its worktrees.')
    : tr('Poly gestirà questo pacchetto a livello utente.', 'Poly will manage this package at user level.')]
  return rec.plan
}

export async function planAdopt(env: PlanEnv, reqs: AdoptRequest[]): Promise<SyncPlan> {
  const c = await ctx(env.opts)
  const cands = new Map((await computeCandidates(env.opts)).map((x) => [x.key, x]))
  const rec = newPlan(env.plans, 'adopt')
  const offs: OffAdopt[] = []
  for (const req of reqs) {
    const cand = cands.get(req.key)
    if (!cand) {
      rec.plan.warnings.push(tr(`${req.key}: non è più tra gli elementi adottabili`, `${req.key}: no longer among the items that can be adopted`))
      continue
    }
    const { kind, name } = parseKey(req.key)
    if (kind === 'mcp') {
      const off = await planAdoptMcp(c, rec, req, name)
      if (off) offs.push(off)
      continue
    }
    await planAdoptFile(c, rec, req, cand, offs)
  }
  if (offs.length) await planAdoptRepos(c, rec, offs)
  return rec.plan
}

/**
 * Installazione di skill valutate (valutatore di skill): dalla quarantena all'archivio, come un'adozione.
 * Ogni skill è un elemento della scheda, con verdetto, rischio e spunta di partenza; le sue operazioni si scelgono insieme.
 */
export async function planInstall(env: PlanEnv, items: InstallItem[]): Promise<SyncPlan> {
  const c = await ctx(env.opts)
  const rec = newPlan(env.plans, 'install')
  const infos: PlanItemInfo[] = []
  const offs: OffAdopt[] = []
  for (const it of items) {
    const { kind, name } = parseKey(it.req.key)
    if (kind !== 'skill') continue
    if (c.manifest.skills[name])
      rec.plan.warnings.push(
        tr(
          `${name}: nell'archivio c'è già una skill con questo nome. Installandola la sostituisci (la versione di adesso va nel backup)`,
          `${name}: the library already has a skill with this name. Installing replaces it (the current version goes to the backup)`
        )
      )
    const src = it.req.sourcePath
    const cand: AdoptCandidate = {
      key: it.req.key,
      kind: 'skill',
      name,
      copies: [{ path: src, realPath: src, hash: '', mtime: '', linked: false }],
      identical: true,
      defaultTargets: it.req.targets,
      ...(it.req.offExcept?.length ? { projects: it.req.offExcept } : {})
    }
    const before = rec.plan.actions.length
    await planAdoptFile(c, rec, it.req, cand, offs, it.from)
    if (rec.plan.actions.length > before) {
      if (it.replaces && it.replaces !== name) await planRenamed(c, rec, it.req.key, it.replaces)
      infos.push({ ...it.info, verb: c.manifest.skills[name] ? tr('Sostituisci', 'Replace') : tr('Installa', 'Install') })
    }
  }
  if (offs.length) await planAdoptRepos(c, rec, offs)
  if (infos.length) rec.plan.items = infos
  return rec.plan
}

/**
 * La skill che una nuova installazione sostituisce con un altro nome: collegamenti e cartella dell'archivio vanno nel backup,
 * la voce del manifest esce. Le azioni hanno la chiave della nuova, quindi valgono solo se la nuova entra davvero nell'archivio.
 * Una copia con il vecchio nome che non è dell'archivio resta, con un avviso.
 */
async function planRenamed(c: Ctx, rec: PlanRecord, key: string, old: string): Promise<void> {
  const home = c.paths.home
  const ssot = path.join(c.root, 'skills', old)
  const managed = c.manifest.skills[old]?.targets ?? []
  for (const t of SKILL_TARGETS) {
    const p = targetPath(c.paths, t, old)
    const o = await inspect(p)
    if (o.kind === 'missing') continue
    if (!managed.includes(t as SkillTargetId) && !(o.kind === 'link' && (await pointsTo(p, ssot)))) {
      rec.plan.warnings.push(tr(`${tilde(p, home)} non è collegata all'archivio: resta com'è`, `${tilde(p, home)} is not linked to the library: it stays as it is`))
      continue
    }
    push(
      rec,
      { op: 'retire', itemKey: key, target: t, path: p, detail: tr(`Togli ${tilde(p, home)}: ${old} ha cambiato nome`, `Remove ${tilde(p, home)}: ${old} was renamed`), auto: false, backup: o.kind !== 'link' },
      { fp: await fingerprint(p) }
    )
  }
  if ((await inspect(ssot)).kind === 'missing' && !c.manifest.skills[old]) return
  push(
    rec,
    { op: 'retire', itemKey: key, path: ssot, detail: tr(`Sposta nel backup ${old} dall'archivio: ha cambiato nome`, `Move ${old} from the library to the backup: it was renamed`), auto: false, backup: true },
    { fp: await fingerprint(ssot), dropSkill: old }
  )
}

/**
 * Una skill o le istruzioni da portare nell'archivio: copia, collegamenti, copie da togliere, eccezioni per repo.
 * from: come chiamare la sorgente nell'anteprima (installazione dalla quarantena del valutatore).
 */
async function planAdoptFile(c: Ctx, rec: PlanRecord, req: AdoptRequest, cand: AdoptCandidate, offs: OffAdopt[], from?: string): Promise<void> {
  const home = c.paths.home
  const { kind, name } = parseKey(req.key)
    // A parità di cartella reale, mostra la copia vera e non il link che la raggiunge.
    const matches = cand.copies.filter((x) => samePath(x.realPath, req.sourcePath))
    const source = matches.find((x) => !x.linked) ?? matches[0]
    if (!source) {
      rec.plan.warnings.push(tr(`${cand.name}: la copia sorgente scelta non esiste più`, `${cand.name}: the chosen source copy no longer exists`))
      return
    }
    const allowed: SyncTargetId[] = kind === 'skill' ? SKILL_TARGETS : INSTR_TARGETS
    let targets = [...new Set(req.targets)].filter((t) => allowed.includes(t))
    if (targets.includes('agents') && targets.includes('codex')) {
      targets = targets.filter((t) => t !== 'codex')
      rec.plan.warnings.push(tr(`${cand.name}: scelto ~/.agents/skills, quindi non anche ~/.codex/skills`, `${cand.name}: ~/.agents/skills chosen, so not ~/.codex/skills too`))
    }
    if (!targets.length) {
      rec.plan.warnings.push(tr(`${cand.name}: nessuna destinazione scelta`, `${cand.name}: no destination chosen`))
      return
    }
    const ssot = kind === 'skill' ? path.join(c.root, 'skills', name) : path.join(c.root, INSTR_FILE)
    const satisfied: SyncTargetId[] = []
    // Skill che oggi c'è solo in alcuni progetti: spenta di default (nessun collegamento utente), accesa con un collegamento nei progetti scelti.
    const local = cand.copies.filter((x) => x.project && !x.authored)
    const offSkill = kind === 'skill' && !!req.offExcept?.length && !!cand.projects?.length
    if (kind === 'skill' && req.offExcept?.length && !cand.projects?.length) rec.plan.warnings.push(tr(`${cand.name}: esiste anche per l'utente, quindi resta accesa ovunque`, `${cand.name}: it also exists for the user, so it stays on everywhere`))
    const repos: string[] = []
    if (offSkill)
      for (const r of req.offExcept!) {
        if (!(await isDir(r))) rec.plan.warnings.push(tr(`${cand.name}: ${tilde(r, home)} non trovato, niente eccezione lì`, `${cand.name}: ${tilde(r, home)} not found, no exception there`))
        else {
          const p = (await gitLayout(r)).project
          if (!repos.some((x) => samePath(x, p))) repos.push(p)
        }
      }
    const internal: Internal = { source: source.realPath, sourceFp: await fingerprint(source.realPath), targets, satisfied, ...(offSkill ? { adoptDefault: 'off' as const, repos } : {}) }
    const ssotExists = (await inspect(ssot)).kind !== 'missing'
    push(
      rec,
      {
        op: 'adopt',
        itemKey: req.key,
        path: ssot,
        detail: tr(`Copia ${from ?? tilde(source.path, home)} nell'archivio${ssotExists ? " (la versione già presente nell'archivio va nel backup)" : ''}`, `Copy ${from ?? tilde(source.path, home)} into the library${ssotExists ? ' (the version already in the library goes to the backup)' : ''}`),
        auto: false,
        backup: ssotExists
      },
      internal
    )
    for (const t of targets) {
      const p = targetPath(c.paths, t, name)
      if (offSkill) {
        satisfied.push(t)
        continue
      }
      if (t === 'claude-md') {
        const sourceIsClaudeMd = source.target === 'claude-md'
        const text = await readText(p)
        const codexPath = targetPath(c.paths, 'codex-agents', name)
        const importsCodex =
          text !== undefined &&
          targets.includes('codex-agents') &&
          findImports(text).some((imp) => samePath(path.resolve(path.dirname(p), expandHome(imp, home)), codexPath))
        if (!sourceIsClaudeMd && importsCodex) {
          satisfied.push(t)
          rec.plan.warnings.push(tr(`CLAUDE.md importa già ~/.codex/AGENTS.md, che sarà collegato all'archivio: resta com'è`, `CLAUDE.md already imports ~/.codex/AGENTS.md, which will be linked to the library: it stays as it is`))
          continue
        }
        push(
          rec,
          {
            op: 'stub',
            itemKey: req.key,
            target: t,
            path: p,
            detail: sourceIsClaudeMd
              ? tr(`Sostituisci il contenuto di ${tilde(p, home)} con l'import dell'archivio (il testo passa nell'archivio)`, `Replace the content of ${tilde(p, home)} with the library import (the text moves into the library)`)
              : tr(`Aggiungi in cima a ${tilde(p, home)} la riga ${importRef(home, ssot)}`, `Add the line ${importRef(home, ssot)} at the top of ${tilde(p, home)}`),
            auto: false,
            backup: text !== undefined
          },
          { fp: await fingerprint(p), replaceAll: sourceIsClaudeMd }
        )
        continue
      }
      const o = await inspect(p)
      if (o.kind === 'missing') {
        push(rec, { op: 'link', itemKey: req.key, target: t, path: p, detail: tr(`Crea ${tilde(p, home)} collegato all'archivio`, `Create ${tilde(p, home)} linked to the library`), auto: false, backup: false }, { fp: 'missing' })
      } else {
        const what = o.kind === 'link' ? tr(`il link (verso ${tilde(o.target, home)})`, `the link (to ${tilde(o.target, home)})`) : samePath(p, source.realPath) ? tr('la copia originale', 'the original copy') : tr('questa copia', 'this copy')
        push(
          rec,
          { op: 'replace', itemKey: req.key, target: t, path: p, detail: tr(`In ${tilde(p, home)}: ${what} va nel backup e al suo posto il collegamento all'archivio`, `In ${tilde(p, home)}: ${what} goes to the backup and the link to the library takes its place`), auto: false, backup: o.kind !== 'link' },
          { fp: await fingerprint(p) }
        )
      }
    }
    const alt = kind === 'skill' ? codexAlternative(targets) : undefined
    if (alt) {
      const p = targetPath(c.paths, alt, name)
      if ((await inspect(p)).kind !== 'missing') {
        push(
          rec,
          { op: 'retire', itemKey: req.key, target: alt, path: p, detail: tr(`Sposta nel backup la copia in ${tilde(p, home)} per evitare un possibile doppio caricamento in Codex`, `Move the copy in ${tilde(p, home)} to backup to prevent Codex from potentially loading it twice`), auto: false, backup: true },
          { fp: await fingerprint(p) }
        )
      }
    }
    for (const x of cand.copies) {
      if (x.target && !targets.includes(x.target) && x.target !== alt) rec.plan.warnings.push(tr(`${tilde(x.path, home)} resta fuori dalla gestione`, `${tilde(x.path, home)} stays unmanaged`))
    }
    // Copie nei progetti: vanno nel backup. Quelle versionate restano come modifica da committare.
    const retiring: string[] = []
    // Gli interruttori dei repo partono dal percorso del progetto, non risolto: per un progetto raggiunto
    // attraverso un link (junction, /var su macOS) il percorso reale della copia non basta.
    const gone: string[] = []
    for (const x of local) {
      const p = x.linked ? x.path : x.realPath
      for (const q of [p, x.path]) if (!gone.some((r) => samePath(r, q))) gone.push(q)
      if (retiring.some((r) => samePath(r, p))) continue
      retiring.push(p)
      push(
        rec,
        {
          op: 'retire',
          itemKey: req.key,
          path: p,
          detail: tr(`Sposta nel backup la copia di ${cand.name} in ${tilde(p, home)}${x.tracked ? ': è versionata in git, la rimozione va committata' : ''}`, `Move the copy of ${cand.name} in ${tilde(p, home)} to the backup${x.tracked ? ': it is tracked in git, the removal needs to be committed' : ''}`),
          auto: false,
          backup: true
        },
        { fp: await fingerprint(p) }
      )
    }
    const tracked = local.filter((x) => x.tracked)
    if (tracked.length)
      rec.plan.warnings.push(
        tr(`${cand.name}: ${tracked.length > 1 ? `${tracked.length} copie sono versionate` : `la copia in ${tilde(tracked[0].project!, home)} è versionata`} in git. Dopo l'applicazione git le vede come eliminate: committa la rimozione. I colleghi che usano quel repo avranno bisogno dell'installazione generale${offSkill ? ". Il collegamento che la accende in quel repo si crea dopo il commit, dal riallineamento" : ''}`, `${cand.name}: ${tracked.length > 1 ? `${tracked.length} copies are tracked` : `the copy in ${tilde(tracked[0].project!, home)} is tracked`} in git. After applying, git sees them as deleted: commit the removal. Teammates who use that repo will need the general installation${offSkill ? '. The link that turns it on in that repo is created after the commit, by the realignment' : ''}`)
      )
    if (offSkill) offs.push({ kind: 'skill', name, targets: targets as SkillTargetId[], repos, retiring: gone })
}

/**
 * Elementi adottati spenti di default: le scritture nei progetti che li accendono, calcolate sul manifest come sarà dopo l'adozione.
 * Si prendono solo le modifiche di questi elementi (e la fiducia di Codex): il resto del repo non cambia con questo piano.
 * Le copie delle skill che il piano sposta nel backup contano come già tolte: al loro posto va il collegamento.
 */
async function planAdoptRepos(c: Ctx, rec: PlanRecord, offs: OffAdopt[]): Promise<void> {
  const home = c.paths.home
  const next = structuredClone(c.manifest) as Manifest
  next.repos ??= {}
  const repos: string[] = []
  for (const o of offs) {
    const key = `${o.kind}:${o.name}`
    if (o.kind === 'mcp') next.mcp[o.name] = { targets: o.targets, default: 'off' }
    else next.skills[o.name] = { targets: o.targets, default: 'off' }
    for (const r of o.repos) {
      const k = repoRulesKey(next, r) ?? r
      const rules = (next.repos[k] ??= {})
      rules.on = [...(rules.on ?? []).filter((x) => x !== key), key]
      rules.off = (rules.off ?? []).filter((x) => x !== key)
      if (!repos.some((x) => samePath(x, k))) repos.push(k)
    }
  }
  const retiring = offs.flatMap((o) => (o.kind === 'skill' ? o.retiring : []))
  const sc: ScopeCtx = { ...scopeCtx(c, next), defs: new Map(offs.flatMap((o) => (o.kind === 'mcp' ? [[o.name, o.def] as const] : []))), retiring }
  const keys = new Set(offs.map((o) => `${o.kind}:${o.name}`))
  for (const r of repos) {
    const { status, edits } = await analyzeRepo(sc, r)
    for (const e of edits)
      if (keys.has(e.itemKey) || e.op === 'trust') await pushEdit(c, rec, e, retiring.some((x) => samePath(x, editPath(e.edit))) ? 'missing' : undefined)
    for (const n of status.notes) rec.plan.warnings.push(`${tilde(status.repo, home)}: ${n}`)
    for (const i of status.items.filter((x) => keys.has(x.key)))
      for (const a of i.apps)
        if (a.state === 'unsupported' || a.state === 'conflict') rec.plan.warnings.push(`${tilde(status.repo, home)}: ${i.name} (${TARGET_APP_NAMES[a.app]}) ${a.detail}`)
  }
}

async function planAdoptMcp(c: Ctx, rec: PlanRecord, req: AdoptRequest, name: string): Promise<OffAdopt | undefined> {
  const home = c.paths.home
  const srcs = (await mcpSources(c)).get(name) ?? []
  const source = srcs.find((s) => s.copy.realPath === req.sourcePath)
  if (!source) {
    rec.plan.warnings.push(tr(`${name}: la definizione scelta non esiste più`, `${name}: the chosen definition no longer exists`))
    return
  }
  // Spento di default, acceso solo nei progetti scelti: niente voce utente in Claude, enabled = false in Codex.
  const repos: string[] = []
  for (const r of req.offExcept ?? []) {
    if (!(await isDir(r))) rec.plan.warnings.push(tr(`${name}: ${tilde(r, home)} non trovato, niente eccezione lì`, `${name}: ${tilde(r, home)} not found, no exception there`))
    else {
      const p = (await gitLayout(r)).project
      if (!repos.some((x) => samePath(x, p))) repos.push(p)
    }
  }
  const off = !!req.offExcept?.length
  const fromLabel = source.copy.label ?? tilde(source.copy.path, home)
  // Gli extra di ciascuna app vengono dalla copia di quell'app, così non si perdono (es. tool_timeout_sec di Codex).
  const codexCopy = source.kind === 'codex' ? source : srcs.find((s) => s.kind === 'codex')
  const openCodeCopy = source.kind === 'opencode' ? source : srcs.find((s) => s.kind === 'opencode' && !s.lossy)
  const likeClaude = (s: McpSource) => s.kind !== 'codex' && s.kind !== 'opencode'
  const claudeCopy = likeClaude(source) ? source : (srcs.find((s) => s.kind === 'claude') ?? srcs.find(likeClaude))
  const def = normalizeDef({ ...viewFor(source.def, 'core'), claude: claudeCopy?.def.claude, codex: codexCopy?.def.codex, opencode: openCodeCopy?.def.opencode })
  if (source.lossy) {
    rec.plan.warnings.push(`${name}: ${openCodeOnlyText()}`)
    return
  }
  const secrets = literalSecrets(def)
  if (secrets.length) {
    rec.plan.warnings.push(tr(`${name}: contiene un segreto in chiaro (${secrets.join(', ')}). Spostalo in una variabile d'ambiente e riprova`, `${name}: contains a plain-text secret (${secrets.join(', ')}). Move it to an environment variable and try again`))
    return
  }
  let targets = [...new Set(req.targets)].filter((t): t is McpTargetId => MCP_TARGETS.includes(t as McpTargetId))
  if (targets.some((t) => !hasTarget(c, t))) {
    targets = targets.filter((t) => hasTarget(c, t))
    rec.plan.warnings.push(noOpenCode(name))
  }
  if (def.transport === 'sse') {
    const no = targets.filter((t) => t !== 'mcp-claude').map((t) => TARGET_APP_NAMES[targetApp(t)])
    targets = targets.filter((t) => t === 'mcp-claude')
    for (const app of no) rec.plan.warnings.push(tr(`${name}: ${app} non supporta SSE, resta solo in Claude`, `${name}: ${app} doesn't support SSE, it stays only in Claude`))
  }
  if (!targets.length) {
    rec.plan.warnings.push(tr(`${name}: nessuna destinazione scelta`, `${name}: no destination chosen`))
    return
  }
  const ssot = mcpFile(c.root, name)
  const ssotExists = await exists(ssot)
  const satisfied: SyncTargetId[] = []
  push(
    rec,
    {
      op: 'adopt',
      itemKey: req.key,
      path: ssot,
      detail: tr(`Scrivi il server MCP ${name} nell'archivio, partendo da ${fromLabel}${ssotExists ? " (la versione già nell'archivio va nel backup)" : ''}`, `Write the MCP server ${name} into the library, starting from ${fromLabel}${ssotExists ? ' (the version already in the library goes to the backup)' : ''}`),
      auto: false,
      backup: ssotExists
    },
    { mcpDef: def, targets, satisfied, mcpSrc: { realPath: source.copy.realPath, hash: defHash(source.def) }, ...(off ? { adoptDefault: 'off' as const, repos } : {}) }
  )
  for (const t of targets) {
    const file = targetPath(c.paths, t, name)
    const short = tilde(file, home)
    for (const r of unsupported(def, t)) rec.plan.warnings.push(`${name} in ${short}: ${r}`)
    let cur: Record<string, unknown> | undefined
    try {
      cur = await readEntry(t, file, name)
    } catch (e) {
      rec.plan.warnings.push(tr(`${short} non leggibile: ${(e as Error).message}`, `${short} unreadable: ${(e as Error).message}`))
      continue
    }
    if (off && t === 'mcp-claude') {
      if (!cur) satisfied.push(t)
      else push(rec, { op: 'unlink', itemKey: req.key, target: t, path: file, detail: tr(`Togli ${name} dai server utente di Claude (${short}): spento di default, resta solo nei progetti scelti`, `Remove ${name} from Claude's user servers (${short}): off by default, it stays only in the chosen projects`), auto: false, backup: true }, { fp: entryFp(cur), mcp: { t, name } })
      continue
    }
    const want = withDefault(def, t, off ? 'off' : undefined)
    if (cur && sameEntry(t, cur, want)) {
      satisfied.push(t)
      continue
    }
    const state = !off ? '' : t === 'mcp-codex' ? tr(', spento (enabled = false)', ', off (enabled = false)') : tr(', spento (disabled)', ', off (disabled)')
    push(
      rec,
      cur
        ? { op: 'replace', itemKey: req.key, target: t, path: file, detail: tr(`In ${short}: sostituisci la voce ${name} con quella dell'archivio${state} (la precedente va nel backup)`, `In ${short}: replace the ${name} entry with the library's${state} (the previous one goes to the backup)`), auto: false, backup: true }
        : { op: 'link', itemKey: req.key, target: t, path: file, detail: tr(`Aggiungi ${name} a ${short}${state}`, `Add ${name} to ${short}${state}`), auto: false, backup: false },
      { fp: entryFp(cur), mcp: { t, name } }
    )
  }
  if (!off) for (const s of srcs) if (s.kind === 'project') rec.plan.warnings.push(tr(`${name}: resta anche la definizione nel ${s.copy.label} di ~/.claude.json, che lì ha la precedenza`, `${name}: the definition for the ${s.copy.label} in ~/.claude.json also stays, and takes precedence there`))
  // Voci nei .mcp.json dei progetti: si tolgono dove l'archivio lo accende (o ovunque, se acceso per tutti).
  for (const s of srcs.filter((x) => x.kind === 'mcpjson')) {
    const file = s.copy.path
    const short = tilde(file, home)
    if (off && !repos.some((r) => samePath(r, s.project!))) {
      rec.plan.warnings.push(tr(`${name}: resta nel ${short}, perché lì non si accende dall'archivio`, `${name}: stays in ${short}, because the library doesn't turn it on there`))
      continue
    }
    await pushEdit(c, rec, {
      op: 'repo',
      itemKey: req.key,
      edit: { kind: 'json', file, keyPath: ['mcpServers', name], value: undefined },
      detail: tr(`Togli ${name} da ${short}: lo fornisce l'archivio${s.copy.tracked ? ' (file versionato: modifica da committare)' : ''}`, `Remove ${name} from ${short}: the library provides it${s.copy.tracked ? ' (file tracked in git: change to commit)' : ''}`),
      auto: false
    })
    if (s.copy.tracked) rec.plan.warnings.push(tr(`${short} è versionato in git: dopo l'applicazione committa la modifica, e chi usa il repo senza PolyContext avrà bisogno del server installato a parte`, `${short} is tracked in git: after applying, commit the change; anyone using the repo without PolyContext will need the server installed separately`))
  }
  if (targets.includes('mcp-claude') && c.paths.orca.claudeHomes.length) {
    if (!off) rec.plan.warnings.push(tr(`${name}: Orca·Claude lo riceve da ~/.claude.json al prossimo avvio di una sessione Orca`, `${name}: Orca·Claude gets it from ~/.claude.json the next time an Orca session starts`))
    else if (srcs.some((s) => s.kind === 'orca'))
      rec.plan.warnings.push(tr(`${name}: Orca·Claude lo ha anche fra i server utente del suo profilo, e Orca non toglie le voci: nelle sessioni Orca resta acceso ovunque finché non lo togli lì`, `${name}: Orca·Claude also has it among its profile's user servers, and Orca doesn't remove entries: in Orca sessions it stays on everywhere until you remove it there`))
  }
  return off ? { kind: 'mcp', name, def, targets, repos } : undefined
}
