// Piano di riallineamento: riporta le app e i progetti allo stato che l'archivio prevede.
import path from 'node:path'
import type { ManagedItemStatus, McpTargetId, SyncStatus } from '@shared/types'
import { tr } from '@shared/i18n'
import type { ResolvedPaths } from '../paths/resolver'
import { fingerprint, inspect, pointsTo, samePath } from './fsops'
import { suspendedMirrors, type Mirror } from './mirror'
import { entryFp, onlyThere, readEntry } from './mcp'
import { analyzeRepo, claudeResidues } from './scope'
import { offDetail, tilde, ctx, scopeCtx } from './context'
import { newPlan, push, pushEdit, type Internal, type PlanRecord, type PlanEnv } from './plan'

export async function buildRealign(env: PlanEnv & { mirrors: Map<string, Mirror> }, st: SyncStatus, paths: ResolvedPaths): Promise<PlanRecord> {
  const rec = newPlan(env.plans, 'realign')
  const home = paths.home
  for (const item of st.items) {
    const mirror = item.mirror && env.mirrors.get(item.name)
    if (mirror?.text && mirror.stale) {
      const file = path.join(item.ssotPath, 'SKILL.md')
      push(rec, { op: 'mirror', itemKey: item.key, path: file, detail: tr(`Aggiorna il mirroring di ${item.name} da ${mirror.label}`, `Refresh the mirroring of ${item.name} from ${mirror.label}`), auto: true, backup: true },
        { fp: await fingerprint(file), mirror: { source: { from: mirror.from, source: mirror.source }, text: mirror.text } })
      if (item.ssotMissing) continue
    }
    if (mirror?.rewritten) {
      const file = path.join(item.ssotPath, 'SKILL.md')
      if (mirror.text)
        push(rec, { id: `conflict:${item.key}:mirror`, op: 'mirror', itemKey: item.key, path: file, detail: tr(`Torna al mirroring di ${item.name} da ${mirror.label}: la versione scritta in archivio va nel backup`, `Go back to mirroring ${item.name} from ${mirror.label}: the version written in the library goes to the backup`), auto: false, backup: true },
          { fp: await fingerprint(file), mirror: { source: { from: mirror.from, source: mirror.source }, text: mirror.text } })
      rec.plan.warnings.push(`${item.name}: ${mirror.problem}`)
      continue
    }
    if (mirror?.problem) rec.plan.warnings.push(tr(`${item.name}: mirroring fermo. ${mirror.problem}`, `${item.name}: mirroring paused. ${mirror.problem}`))
    else if (item.ssotMissing) {
      rec.plan.warnings.push(tr(`${item.name}: manca nell'archivio. Recuperalo dalla cronologia git o smetti di gestirlo.`, `${item.name}: missing from the library. Recover it from the git history or stop managing it.`))
      continue
    }
    if (item.kind === 'mcp') {
      await realignMcp(rec, item, home)
      continue
    }
    for (const t of item.targets) {
      const p = t.path
      const short = tilde(p, home)
      const base = { itemKey: item.key, target: t.target, path: p }
      const fp = await fingerprint(p)
      switch (t.state) {
        case 'ok':
          break
        case 'off-default': {
          const o = await inspect(p)
          if (o.kind === 'link') push(rec, { ...base, op: 'unlink', detail: tr(`Togli il collegamento globale ${short}: ${item.name} è spenta di default`, `Remove the global link ${short}: ${item.name} is off by default`), auto: true, backup: false }, { fp })
          else push(rec, { ...base, op: 'retire', detail: tr(`Sposta nel backup la copia globale ${short}: ${item.name} è spenta di default`, `Move the global copy ${short} to the backup: ${item.name} is off by default`), auto: false, backup: true }, { fp })
          break
        }
        case 'suspended': {
          const o = await inspect(p)
          if (o.kind === 'link' && (samePath(o.target, item.ssotPath) || (await pointsTo(p, item.ssotPath))))
            push(rec, { ...base, op: 'unlink', detail: tr(`Togli il collegamento ${short}: il mirroring di ${item.name} è fermo`, `Remove the link ${short}: the mirroring of ${item.name} is paused`), auto: true, backup: false }, { fp })
          break
        }
        case 'missing':
          if (t.target === 'claude-md') push(rec, { ...base, op: 'stub', detail: tr(`Crea ${short} con l'import dell'archivio`, `Create ${short} with the library import`), auto: true, backup: false }, { fp })
          else push(rec, { ...base, op: 'link', detail: tr(`Ricrea ${short} collegato all'archivio`, `Recreate ${short} linked to the library`), auto: true, backup: false }, { fp })
          break
        case 'no-import':
          push(rec, { ...base, op: 'stub', detail: tr(`Aggiungi in cima a ${short} l'import dell'archivio`, `Add the library import at the top of ${short}`), auto: true, backup: true }, { fp })
          break
        case 'wrong-link':
          push(rec, { ...base, op: 'replace', detail: tr(`${short}: ${t.detail}. Ricollega all'archivio`, `${short}: ${t.detail}. Relink to the library`), auto: true, backup: false }, { fp })
          break
        case 'copy-same':
          push(rec, { ...base, op: 'replace', detail: tr(`${short}: copia identica, sostituiscila con il collegamento`, `${short}: identical copy, replace it with the link`), auto: true, backup: true }, { fp })
          break
        case 'outdated':
          push(rec, { ...base, op: 'push', detail: tr(`${short}: aggiorna dalla versione dell'archivio`, `${short}: update from the library version`), auto: true, backup: true }, { fp })
          break
        case 'external-edit':
          push(rec, { ...base, op: 'pull', detail: tr(`${short} è stato modificato: porta la modifica nell'archivio e ricollega`, `${short} was changed: bring the change into the library and relink`), auto: true, backup: true }, { fp })
          break
        case 'conflict': {
          const group = `conflict:${item.key}:${t.target}`
          push(rec, { ...base, id: `${group}:push`, op: 'push', detail: tr(`${short}: tieni la versione dell'archivio (la copia va nel backup)`, `${short}: keep the library version (the copy goes to the backup)`), auto: false, backup: true }, { fp, group })
          const sameKind = !item.mirror && !/al posto|should be/.test(t.detail ?? '')
          if (sameKind)
            push(rec, { ...base, id: `${group}:pull`, op: 'pull', detail: tr(`${short}: tieni questa versione (quella dell'archivio resta nella cronologia git)`, `${short}: keep this version (the library's stays in the git history)`), auto: false, backup: true }, { fp, group })
          break
        }
      }
    }
    for (const d of item.duplicates) {
      push(rec, { op: 'retire', itemKey: item.key, path: d, detail: tr(`Sposta nel backup il doppione ${tilde(d, home)} per evitare un possibile doppio caricamento in Codex`, `Move the duplicate ${tilde(d, home)} to backup to prevent Codex from potentially loading the skill twice`), auto: false, backup: true }, { fp: await fingerprint(d) })
    }
  }
  // Interruttori per repo: collegamenti mancanti (es. worktree nuovi), residui, valori cambiati a mano.
  const c = await ctx(env.opts)
  const sc = { ...scopeCtx(c), suspended: suspendedMirrors(env.mirrors) }
  const covered: string[] = []
  for (const repo of Object.keys(c.manifest.repos)) {
    const { status, edits } = await analyzeRepo(sc, repo)
    covered.push(status.repo, ...status.worktrees)
    for (const e of edits) await pushEdit(c, rec, e)
  }
  for (const e of await claudeResidues(sc, covered)) await pushEdit(c, rec, e)
  return rec
}

async function realignMcp(rec: PlanRecord, item: ManagedItemStatus, home: string): Promise<void> {
  const name = item.name
  for (const t of item.targets) {
    const target = t.target as McpTargetId
    const short = tilde(t.path, home)
    const base = { itemKey: item.key, target, path: t.path }
    const cur = await readEntry(target, t.path, name).catch(() => undefined)
    const int: Internal = { fp: entryFp(cur), mcp: { t: target, name } }
    switch (t.state) {
      case 'off-default':
        push(rec, { ...base, op: 'unlink', detail: offDetail(target, name, short), auto: true, backup: true }, int)
        break
      case 'missing':
        push(rec, { ...base, op: 'link', detail: tr(`Aggiungi ${name} a ${short}`, `Add ${name} to ${short}`), auto: true, backup: false }, int)
        break
      case 'outdated':
        push(rec, { ...base, op: 'push', detail: tr(`${short}: aggiorna ${name} dalla versione dell'archivio`, `${short}: update ${name} from the library version`), auto: true, backup: true }, int)
        break
      case 'external-edit':
        push(rec, { ...base, op: 'pull', detail: tr(`${name} è stato modificato in ${short}: porta la modifica nell'archivio e nelle altre app`, `${name} was changed in ${short}: bring the change into the library and the other apps`), auto: true, backup: true }, int)
        break
      case 'conflict': {
        if (/non leggibile|unreadable/.test(t.detail ?? '')) {
          rec.plan.warnings.push(`${name}: ${short} ${t.detail}`)
          break
        }
        const group = `conflict:${item.key}:${target}`
        push(rec, { ...base, id: `${group}:push`, op: 'push', detail: tr(`${short}: tieni la versione di ${name} dell'archivio (quella attuale va nel backup)`, `${short}: keep the library version of ${name} (the current one goes to the backup)`), auto: false, backup: true }, { ...int, group })
        if (!/in chiaro|plain-text/.test(t.detail ?? '') && !(cur && onlyThere(target, cur)))
          push(rec, { ...base, id: `${group}:pull`, op: 'pull', detail: tr(`${short}: tieni questa versione di ${name} e portala nelle altre app`, `${short}: keep this version of ${name} and bring it to the other apps`), auto: false, backup: true }, { ...int, group })
        break
      }
      default:
        break
    }
  }
}
