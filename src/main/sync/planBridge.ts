// Piani di Poly Bridge: skill e hook di un agente collegati a un altro, in una repo per volta.
import { unifiedDiff } from '../core/diff'
import { hookRepo } from './bridgeHooks'
import { references } from './skillReferences'
import path from 'node:path'
import type { BridgeTarget, PlanItemInfo, SyncPlan } from '@shared/types'
import { bridgeAvailable, BRIDGE_ROUTES } from '@shared/types'
import { tr } from '@shared/i18n'
import { normalize } from '../core/fsutil'
import { samePath } from './fsops'
import { isUserFile } from './scope'
import { ctx, type SyncEngineOptions, type Ctx, type CtxOptions } from './context'
import { newPlan, push, type PlanRecord, type PlanEnv } from './plan'

type BridgeOptions = CtxOptions & Pick<SyncEngineOptions, 'getProbes' | 'getProfiles'>

interface BridgeEnv extends PlanEnv {
  opts: BridgeOptions
}

export async function checkReferenceRepo(c: Ctx, repo: string) {
  const projects = await c.opts.getProjects?.()
  const protectedDirs = [c.root, c.opts.userData, ...c.paths.orca.claudeHomes, ...c.paths.orca.codexHomes,
    ...(c.paths.orca.root ? [c.paths.orca.root] : []), ...Object.values(c.paths.tools ?? {}).filter((p): p is string => !!p)]
  if (!projects?.includes(repo) || samePath(repo, c.paths.home) || isUserFile(c.paths, repo) ||
    protectedDirs.some(d => samePath(repo, d) || normalize(repo).startsWith(normalize(d) + path.sep)))
    throw new Error(tr('Scegli una repo dall’inventario.', 'Select a repository from inventory.'))
}

export async function referenceChanges(opts: BridgeOptions, c: Ctx, { repo, only, remove, target, sourceIds }: NonNullable<PlanRecord['references']>) {
  await checkReferenceRepo(c, repo)
  const { native, hiddenTools } = opts.getSettings()
  if (!remove && !bridgeAvailable(target, hiddenTools))
    throw new Error(tr('Direzione nascosta nelle impostazioni', 'Direction hidden in settings'))
  return references(c.paths, opts.userData, repo, target, opts.getProbes?.() ?? [], Object.keys(c.manifest.skills), only, remove, opts.getProfiles?.() ?? [], native, sourceIds, hiddenTools)
}

export async function planReferences(env: BridgeEnv, repo: string, only?: string[], remove = false, target: BridgeTarget = 'codex', sourceIds?: string[]): Promise<SyncPlan> {
  if (typeof target !== 'string' || !Object.hasOwn(BRIDGE_ROUTES, target)) throw new Error(tr('Destinazione non valida', 'Invalid target'))
  const agent = { claude: 'Claude', codex: 'Codex', opencode: 'OpenCode' }[target]
  const request = { repo, only, remove, target, sourceIds }
  const { changes, warnings } = await referenceChanges(env.opts, await ctx(env.opts), request)
  const rec = newPlan(env.plans, 'scope')
  rec.references = request
  rec.plan.referenceRepo = repo
  rec.plan.referenceTarget = target
  rec.plan.warnings.push(...warnings)
  rec.plan.items = changes.map(({ name, next, reason, group, hooks }): PlanItemInfo => hooks ? {
    key: 'bridge:hooks', title: hooks.next ? tr('Adatta hook · ', 'Adapt hooks · ') + name : tr('Rimuovi gli hook di Poly Bridge', 'Remove Poly Bridge hooks'),
    risk: hooks.next ? 'high' : undefined, checked: false,
    reason: tr('Tutto il progetto · ', 'Entire project · ') + hookRepo(hooks.target).file +
      (target === 'opencode' ? tr(' · caricamento automatico in OpenCode 2', ' · auto-loaded by OpenCode 2') : tr(' · controlla /hooks in ', ' · review /hooks in ') + agent),
    riskReasons: hooks.adapters.map(v => v.event + (v.allowed ? ' (' + v.allowed.join('|') + ')' : v.matcher ? ' (' + v.matcher + ')' : '') + ' · ' + v.script + ' · ' + v.timeout + ' s')
  } : ({
    reason,
    ...(group ? { group } : {}),
    ...(next ? { verb: tr('Collega', 'Link') } : {}),
    key: 'skill:' + name, title: next ? name + ' · ' + next.label : tr('Scollega ', 'Unlink ') + name,
    checked: next?.recommended ?? true
  })).sort((a, b) => Number(b.key === 'bridge:hooks') - Number(a.key === 'bridge:hooks') || Number(b.checked) - Number(a.checked) || (a.group ?? '').localeCompare(b.group ?? '') || a.title.localeCompare(b.title))
  for (const ref of changes) {
    const { name, target, next, hooks } = ref
    if (hooks) {
      push(rec, {
        op: 'repo', itemKey: 'bridge:hooks', path: target, auto: false, backup: true,
        detail: hooks.next ? tr('Esegui gli hook indicati in ', 'Run the listed hooks in ') + agent : tr('Rimuovi gli hook di Poly Bridge', 'Remove Poly Bridge hooks'),
        diff: unifiedDiff(hooks.previous ?? '', hooks.next ?? '')
      }, { reference: ref })
      continue
    }
    push(rec, {
      op: 'repo', itemKey: 'skill:' + name, path: target, auto: false, backup: true,
      detail: next
        ? tr(`Collega ${name} a ${agent} · ${next.label} → ${next.source}`, `Link ${name} to ${agent} · ${next.label} → ${next.source}`)
        : tr(`Rimuovi solo il collegamento di Poly a ${name}`, `Remove Poly’s link to ${name} only`)
    }, { reference: ref })
  }
  return rec.plan
}
