// Piani che riscrivono file: regole dei suggerimenti (rules.yaml), modifiche ai file di configurazione e ripristino di un backup.
import { unifiedDiff } from '../core/diff'
import path from 'node:path'
import type { Rule, RulesChange, SyncPlan, EditOp } from '@shared/types'
import { fmtList, tr } from '@shared/i18n'
import { exists, expandHome, isDir, normalize } from '../core/fsutil'
import { fingerprint, inspect, samePath } from './fsops'
import { entryFp, readEntry } from './mcp'
import { editRules, loadRules, parseRules, RULES_FILE, rulesYaml } from '../rules/rules'
import { ConfigPathError, configScope, type RepoAccess } from './configFiles'
import { describeOps, planFileEdit, type FileEdit } from './configEdit'
import { DocEditError } from './docEdit'
import { projectOf } from './repo'
import { isUserFile, type RepoEdit } from './scope'
import { readBackup, type SavedMirror } from './store'
import { tilde, hasTarget, noTarget, targetPath, ctx, type Ctx } from './context'
import { newPlan, push, editFp, type PlanEnv } from './plan'
import { backupMcpEntry } from './execute'
import { marketsInUse, planUnmanagePlugin } from './planPlugins'
import { planCloudUndo, type CloudEnv } from './planCloud'

interface RestoreEnv extends CloudEnv {
  backupsRoot: string
}

/**
 * Piano per ~/polycontext/rules.yaml (le regole dei suggerimenti): una sola operazione che scrive il file intero,
 * dopo averne messo la versione attuale nel backup. Le regole proposte si validano qui: se non vanno, nessuna
 * operazione e l'errore negli avvisi. effect descrive cosa cambierebbe nei suggerimenti (lo calcola il service).
 */
export async function planRules(env: PlanEnv, change: RulesChange, effect?: (before: Rule[], after: Rule[], names: string[]) => Promise<string[]>): Promise<SyncPlan> {
  const c = await ctx(env.opts)
  const home = c.paths.home
  const rec = newPlan(env.plans, 'rules')
  const info = await loadRules(c.root)
  const file = path.join(c.root, RULES_FILE)
  const shown = tilde(file, home)
  if (info.error) rec.plan.warnings.push(tr(`${shown} attuale non è valido (${info.error}): si riparte dalla regola predefinita e il file di adesso va nel backup`, `The current ${shown} is not valid (${info.error}): starting over from the default rule, and the current file goes to the backup`))
  const ed = editRules(info.rules, change)
  if (ed.missing.length) rec.plan.warnings.push(tr(`Regole non trovate: ${[...new Set(ed.missing)].join(', ')}`, `Rules not found: ${[...new Set(ed.missing)].join(', ')}`))
  if (!ed.added.length && !ed.changed.length && !ed.removed.length && !ed.reordered && !info.error) return rec.plan
  let rules: Rule[]
  try {
    rules = parseRules(rulesYaml(ed.rules))
  } catch (e) {
    rec.plan.warnings.push(tr(`Le regole proposte non sono valide: ${(e as Error).message}`, `The proposed rules are not valid: ${(e as Error).message}`))
    return rec.plan
  }
  if (!rules.length) {
    rec.plan.warnings.push(tr('Senza regole il file non sarebbe valido e varrebbe la regola predefinita: tienine almeno una', 'Without rules the file would not be valid and the default rule would apply: keep at least one'))
    return rec.plan
  }
  const text = rulesYaml(rules)
  const q = (l: string[]) => l.map((n) => `«${n}»`).join(', ')
  const what = [
    ed.added.length && tr(`aggiunge ${q(ed.added)}`, `adds ${q(ed.added)}`),
    ed.changed.length && tr(`cambia ${q(ed.changed)}`, `changes ${q(ed.changed)}`),
    ed.removed.length && tr(`toglie ${q(ed.removed)}`, `removes ${q(ed.removed)}`),
    ed.reordered && tr(`ordine: ${q(rules.map((r) => r.name))}`, `order: ${q(rules.map((r) => r.name))}`)
  ].filter(Boolean)
  push(
    rec,
    {
      id: `rules:${RULES_FILE}`,
      op: 'rules',
      itemKey: 'rules',
      path: file,
      detail: tr(
        `${info.exists ? 'Riscrivi' : 'Crea'} ${shown}: ${what.join('; ') || 'riscrive il file non valido'}${info.exists ? '. La versione attuale va nel backup' : ''}`,
        `${info.exists ? 'Rewrite' : 'Create'} ${shown}: ${what.join('; ') || 'rewrites the invalid file'}${info.exists ? '. The current version goes to the backup' : ''}`
      ),
      auto: false,
      backup: info.exists,
      preview: text
    },
    { fp: await fingerprint(file), rulesText: text }
  )
  if (!info.exists) rec.plan.warnings.push(tr(`${shown} non c'è: finora valeva la regola predefinita «${info.rules.map((r) => r.name).join('», «')}», che resta solo se è fra quelle proposte`, `${shown} doesn't exist: until now the default rule «${info.rules.map((r) => r.name).join('», «')}» applied, and it stays only if it's among the proposed ones`))
  if (effect) rec.plan.notes = await effect(info.rules, rules, [...ed.added, ...ed.changed]).catch((e) => [tr(`Effetto sui suggerimenti non calcolato: ${(e as Error).message}`, `Effect on suggestions not calculated: ${(e as Error).message}`)])
  return rec.plan
}

/**
 * Modifiche ai file di configurazione proposte dal copilota (proponi_modifica): un'operazione per file, con il diff.
 * Solo nei percorsi che il copilota può leggere, mai nei profili di Orca; il backup tiene le chiavi toccate o il file intero.
 */
export async function planEdit(env: PlanEnv, ops: EditOp[], access?: RepoAccess): Promise<SyncPlan> {
  const c = await ctx(env.opts)
  const home = c.paths.home
  const rec = newPlan(env.plans, 'edit')
  const scope = configScope(c.paths, (await env.opts.getProjects?.()) ?? [], c.root)
  if (access) scope.access = (root, file) => {
    rec.repoAccessRequested = true
    return access(root, file)
  }
  const groups = new Map<string, EditOp[]>()
  for (const o of ops) {
    const k = normalize(path.resolve(expandHome(o.file.trim(), home)))
    groups.set(k, [...(groups.get(k) ?? []), o])
  }
  for (const list of groups.values()) {
    const file = list[0].file
    let fe: FileEdit | undefined
    try {
      fe = await planFileEdit(scope, file, list)
    } catch (e) {
      if (e instanceof ConfigPathError) rec.plan.warnings.push(e.message)
      else if (e instanceof DocEditError) rec.plan.warnings.push(`${file}: ${e.message}`)
      else rec.plan.warnings.push(tr(`${file}: non riuscito (${(e as Error).message})`, `${file}: failed (${(e as Error).message})`))
      continue
    }
    if (!fe) {
      rec.plan.warnings.push(tr(`${file}: nessuna modifica, è già così`, `${file}: no change, it is already like that`))
      continue
    }
    const shown = tilde(fe.path, home)
    const via = normalize(fe.real) !== normalize(fe.path) ? tr(` (porta a ${tilde(fe.real, home)})`, ` (leads to ${tilde(fe.real, home)})`) : ''
    const detail =
      fe.kind === 'delete'
        ? tr(`Elimina ${shown}${via}: il file va nel backup`, `Delete ${shown}${via}: the file goes to the backup`)
        : fe.kind === 'write'
          ? fe.creates
            ? tr(`Crea ${shown}${via}`, `Create ${shown}${via}`)
            : tr(`Riscrivi ${shown}${via}: la versione di adesso va nel backup`, `Rewrite ${shown}${via}: the current version goes to the backup`)
          : tr(`${fe.creates ? 'Crea' : 'Modifica'} ${shown}${via}: ${describeOps(list).join('; ')}`, `${fe.creates ? 'Create' : 'Change'} ${shown}${via}: ${describeOps(list).join('; ')}`)
    push(rec, { id: `edit:${fe.path}`, op: 'edit', itemKey: '', path: fe.path, detail, auto: false, backup: true, diff: fe.diff }, { fileEdit: fe })
  }
  return rec.plan
}

/** Con la cartella di una skill tolta dall'archivio tornano la voce dell'archivio, i collegamenti a livello utente e le eccezioni. */
function mirrorBack(c: Ctx, name: string, { entry, on, off }: SavedMirror): string {
  const short = (p: string) => tilde(p, c.paths.home)
  const links = entry.default === 'off' ? [] : entry.targets.map((t) => short(targetPath(c.paths, t, name)))
  return [
    entry.mirror ? tr('. Riparte il mirroring', '. Mirroring starts again') : tr('. La skill torna in archivio', '. The skill goes back to the library'),
    links.length && tr(`collegamento in ${links.join(', ')}`, `link in ${links.join(', ')}`),
    on.length && tr(`accesa in ${on.map(short).join(', ')}`, `on in ${on.map(short).join(', ')}`),
    off.length && tr(`spenta in ${off.map(short).join(', ')}`, `off in ${off.map(short).join(', ')}`)
  ].filter(Boolean).join(', ')
}

export async function planRestore(env: RestoreEnv, backupId: string): Promise<SyncPlan> {
  const b = await readBackup(env.backupsRoot, backupId)
  const rec = newPlan(env.plans, 'restore')
  if (!b) {
    rec.plan.warnings.push(tr('Backup non trovato', 'Backup not found'))
    return rec.plan
  }
  const home = (await env.opts.getPaths()).home
  // I collegamenti per ultimi: prima deve tornare la cartella a cui puntano.
  const entries = [...b.entries.entries()].sort(([, x], [, y]) => Number(x.kind === 'link') - Number(y.kind === 'link'))
  // Un'installazione di plugin: con le sue voci esce anche quella dell'archivio, ma non un marketplace che ormai serve ad altri.
  const added = (await Promise.all(b.entries.map(async (e) => (e.kind === 'value' && (e.format === 'json' || e.format === 'toml') && (await backupMcpEntry(b.dir, e.stored)) === undefined ? [e] : [])))).flat()
  const used = await marketsInUse(await env.opts.getPaths(), added)
  for (const m of new Map(used.map((u) => [u.market, u])).values())
    rec.plan.warnings.push(tr(`Il marketplace ${m.market} resta registrato: lo usa anche ${fmtList(m.by)}.`, `The ${m.market} marketplace stays registered: ${fmtList(m.by)} uses it too.`))
  // Solo un'installazione salva insieme il plugin e il suo marketplace: un interruttore in un progetto ha la stessa chiave ma non c'entra.
  const installed = added.filter((e) => e.keyPath?.length === 2 && e.keyPath[0] === 'plugins' &&
    b.entries.some((x) => x.keyPath?.length === 2 && ['marketplaces', 'extraKnownMarketplaces'].includes(x.keyPath[0]) && x.keyPath[1] === e.keyPath![1].split('@')[1]))
  const c = installed.length ? await ctx(env.opts).catch(() => undefined) : undefined
  if (c) for (const id of new Set(installed.map((e) => e.keyPath![1]))) planUnmanagePlugin(c, rec, id)
  // Un piano cloud riporta indietro gli elementi, e il riallineamento rifà collegamenti e voci: restano da rimettere poche altre cose.
  const cloud = b.entries.some((e) => e.cloudKey) ? await planCloudUndo(env, rec, b) : undefined
  for (const [i, e] of entries) {
    const extra = cloud?.get(i)
    if (cloud && !extra) continue
    if (e.kind === 'value' && used.some((u) => u.file === e.originalPath && u.key === e.keyPath?.join('/'))) continue
    if (e.bridgeHooks) {
      const { previous, next } = e.bridgeHooks
      if (previous) rec.plan.items = [{ key: 'bridge:hooks', title: tr('Ripristina gli hook di Poly Bridge', 'Restore Poly Bridge hooks'), checked: false, risk: 'high' }]
      push(rec, {
        id: 'restore:' + b.id + ':' + i, op: 'restore', itemKey: 'bridge:hooks', path: e.originalPath, auto: false, backup: true,
        detail: tr('Ripristina gli hook di Poly Bridge · ', 'Restore Poly Bridge hooks · ') + tilde(e.originalPath, home),
        diff: unifiedDiff(next ?? '', previous ?? '')
      }, { restoreHooks: { target: e.originalPath, previous: next, next: previous, adapters: [] } })
      continue
    }
    if (e.reference) {
      push(rec, {
        id: `restore:${b.id}:${i}`, op: 'restore', itemKey: '', path: e.originalPath, auto: false, backup: true,
        detail: tr(`Ripristina il collegamento di Poly Bridge in ${tilde(e.originalPath, home)}`, `Restore Poly Bridge link state at ${tilde(e.originalPath, home)}`)
      }, { restoreReference: { expected: e.reference.expected, next: e.linkTarget } })
      continue
    }
    if (e.kind === 'value' && (e.format === 'doc' || e.format === 'text')) {
      const stored = (await backupMcpEntry(b.dir, e.stored)) ?? {}
      const shown = tilde(e.originalPath, home)
      const key = e.keyPath ?? []
      const repo = typeof stored.repo === 'string' ? stored.repo : undefined
      const mode = typeof stored.mode === 'number' ? stored.mode & 0o777 : undefined
      const edit: RepoEdit =
        e.format === 'doc'
          ? { kind: 'doc', file: e.originalPath, key, value: 'v' in stored ? { v: stored.v } : undefined, repo }
          : { kind: 'text', file: e.originalPath, text: typeof stored.text === 'string' ? stored.text : undefined, repo, mode }
      const back = e.format === 'doc' ? 'v' in stored : typeof stored.text === 'string'
      const detail =
        e.format === 'doc'
          ? back
            ? tr(`Rimetti ${key.join('.')} in ${shown} com'era`, `Put ${key.join('.')} in ${shown} back as it was`)
            : tr(`Togli ${key.join('.')} da ${shown}: prima non c'era`, `Remove ${key.join('.')} from ${shown}: it wasn't there before`)
          : back
            ? tr(`Rimetti ${shown} com'era (la versione di adesso va in un nuovo backup)`, `Put ${shown} back as it was (the current version goes to a new backup)`)
            : tr(`Togli ${shown}: prima non c'era (va in un nuovo backup)`, `Remove ${shown}: it wasn't there before (it goes to a new backup)`)
      push(rec, { id: `restore:${b.id}:${i}`, op: 'restore', itemKey: '', path: e.originalPath, detail, auto: false, backup: true }, { backupId: b.id, entryIndex: i, edit, editFp: await editFp(edit) })
      continue
    }
    if (e.kind === 'value') {
      const prevValue = await backupMcpEntry(b.dir, e.stored)
      const edit: RepoEdit =
        e.format === 'toml'
          ? { kind: 'toml', file: e.originalPath, keys: e.keyPath as [string, string], value: prevValue }
          : e.format === 'toml-skill'
            ? { kind: 'skillToggle', file: e.originalPath, name: e.keyPath?.[2] ?? '', enabled: typeof prevValue === 'boolean' ? prevValue : undefined }
            : { kind: 'json', file: e.originalPath, keyPath: e.keyPath ?? [], value: prevValue }
      push(
        rec,
        {
          id: `restore:${b.id}:${i}`,
          op: 'restore',
          itemKey: '',
          path: e.originalPath,
          detail: tr(`Rimetti ${(e.keyPath ?? []).join(' › ')} in ${tilde(e.originalPath, home)} com'era${prevValue === undefined ? ' (prima non c’era)' : ''}`, `Put ${(e.keyPath ?? []).join(' › ')} in ${tilde(e.originalPath, home)} back as it was${prevValue === undefined ? ' (it wasn’t there before)' : ''}`),
          auto: false,
          backup: true,
          ...(extra?.optional ? { optional: true } : {})
        },
        { backupId: b.id, entryIndex: i, edit, editFp: await editFp(edit), ...extra?.gate }
      )
      continue
    }
    if (e.kind === 'absent') {
      // Un file che prima non c'era: si toglie. .orphaned_at è il segno scritto da una disinstallazione di plugin.
      const dir = path.dirname(e.originalPath)
      const orphan = path.basename(e.originalPath) === '.orphaned_at'
      if (orphan && !(await isDir(dir))) rec.plan.warnings.push(tr(`${tilde(dir, home)} non c'è più: Claude Code l'ha già cancellata, per riavere il plugin va reinstallato`, `${tilde(dir, home)} no longer exists: Claude Code has already deleted it, to get the plugin back you need to reinstall it`))
      else if (await exists(e.originalPath))
        push(
          rec,
          {
            id: `restore:${b.id}:${i}`,
            op: 'restore',
            itemKey: '',
            path: e.originalPath,
            detail: orphan
              ? tr(`Togli .orphaned_at da ${tilde(dir, home)}: Claude Code non cancella più la cartella del plugin`, `Remove .orphaned_at from ${tilde(dir, home)}: Claude Code no longer deletes the plugin folder`)
              : tr(`Togli ${tilde(e.originalPath, home)}: prima non c'era (ciò che c'è ora va in un nuovo backup)`, `Remove ${tilde(e.originalPath, home)}: it wasn't there before (what's there now goes to a new backup)`),
            auto: false,
            backup: !orphan
          },
          { backupId: b.id, entryIndex: i, fp: await fingerprint(e.originalPath) }
        )
      continue
    }
    if (e.kind === 'mcp') {
      const t = e.mcpTarget!
      if (!hasTarget({ opts: env.opts, paths: await env.opts.getPaths() }, t)) {
        rec.plan.warnings.push(noTarget(e.mcpName!, t))
        continue
      }
      const prev = await backupMcpEntry(b.dir, e.stored)
      push(
        rec,
        {
          id: `restore:${b.id}:${i}`,
          op: 'restore',
          itemKey: `mcp:${e.mcpName}`,
          path: e.originalPath,
          detail:
            prev === undefined
              ? tr(`Togli ${e.mcpName} da ${tilde(e.originalPath, home)} (prima non c'era) e smetti di sincronizzarlo lì`, `Remove ${e.mcpName} from ${tilde(e.originalPath, home)} (it wasn't there before) and stop syncing it there`)
              : tr(`Rimetti in ${tilde(e.originalPath, home)} la voce ${e.mcpName} com'era e smetti di sincronizzarla lì`, `Put the ${e.mcpName} entry in ${tilde(e.originalPath, home)} back as it was and stop syncing it there`),
          auto: false,
          backup: true
        },
        { backupId: b.id, entryIndex: i, fp: entryFp(await readEntry(t, e.originalPath, e.mcpName!).catch(() => undefined)), mcp: { t, name: e.mcpName! } }
      )
      continue
    }
    const lib = await ctx(env.opts)
    const project = e.kind === 'link' && samePath(path.dirname(e.linkTarget ?? ''), path.join(lib.root, 'skills')) && !isUserFile(lib.paths, e.originalPath) ? projectOf(e.originalPath) : undefined
    if (project && !(await isDir(project))) {
      rec.plan.warnings.push(tr(`${tilde(project, home)} non c’è più: il suo collegamento ${path.basename(e.originalPath)} non torna`, `${tilde(project, home)} no longer exists: its link ${path.basename(e.originalPath)} does not come back`))
      continue
    }
    if (e.skill && lib.manifest.skills[path.basename(e.originalPath)]) {
      const name = path.basename(e.originalPath)
      rec.plan.warnings.push(tr(`${name}: in archivio c’è già una skill con questo nome. Toglila dall’archivio, poi ripeti il ripristino`, `${name}: the library already has a skill with this name. Remove it from the library, then restore again`))
      continue
    }
    const mirror = e.skill ? mirrorBack(lib, path.basename(e.originalPath), e.skill) : ''
    const occ = await inspect(e.originalPath)
    const what = e.kind === 'link' ? tr(`il link verso ${tilde(e.linkTarget ?? '?', home)}`, `the link to ${tilde(e.linkTarget ?? '?', home)}`) : e.kind === 'dir' ? tr('la cartella', 'the folder') : tr('il file', 'the file')
    push(
      rec,
      {
        id: `restore:${b.id}:${i}`,
        op: 'restore',
        itemKey: '',
        path: e.originalPath,
        detail: tr(`Rimetti in ${tilde(e.originalPath, home)} ${what}${occ.kind !== 'missing' ? ' (ciò che c’è ora va in un nuovo backup)' : ''}${mirror}`, `Put ${what} back in ${tilde(e.originalPath, home)}${occ.kind !== 'missing' ? ' (what’s there now goes to a new backup)' : ''}${mirror}`),
        auto: false,
        backup: occ.kind !== 'missing' && occ.kind !== 'link'
      },
      { backupId: b.id, entryIndex: i, fp: extra?.fp ?? (await fingerprint(e.originalPath)), project, ...extra?.gate }
    )
  }
  return rec.plan
}
