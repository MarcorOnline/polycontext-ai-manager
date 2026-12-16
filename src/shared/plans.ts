import type { CopilotPlan, PlanItemInfo, SyncAction, SyncPlan } from './types'

/** Le alternative di un conflitto (push o pull dello stesso file) formano un gruppo: se ne sceglie una. */
export const checkGroup = (a: SyncAction) => (a.id.startsWith('conflict:') ? a.id.replace(/:(push|pull)$/, '') : undefined)

/**
 * Spunte di partenza: le scelte di conflitto partono vuote, nessuna versione si scarta senza una decisione esplicita.
 * Nei piani a elementi (installazione di skill) partono vuote le operazioni degli elementi senza spunta.
 */
export function defaultChecks(plan: SyncPlan): Set<string> {
  const off = new Set(plan.items?.filter((i) => !i.checked).map((i) => i.key))
  return new Set(plan.actions.filter((a) => !checkGroup(a) && !off.has(a.itemKey)).map((a) => a.id))
}

/** Elementi a rischio alto con almeno un'operazione spuntata: chiedono una conferma in più prima di applicare. */
export const riskyChecked = (plan: SyncPlan, checked: Set<string>): PlanItemInfo[] =>
  (plan.items ?? []).filter((i) => i.risk === 'high' && plan.actions.some((a) => a.itemKey === i.key && checked.has(a.id)))

/**
 * Un piano applicato nella chat si annulla ripristinando il suo backup: solo se ogni operazione eseguita ne aveva uno
 * (installazioni, disinstallazioni e ripristini no) e non è già stato annullato.
 */
export function canUndo(p: CopilotPlan): boolean {
  if (p.status !== 'applied' || !p.result?.backupId || p.undo?.result) return false
  if (p.plan.kind === 'install' || p.plan.kind === 'uninstall' || p.plan.kind === 'restore') return false
  const r = p.result
  const ids = new Set(p.appliedIds ?? [])
  const done = p.plan.actions.filter((a) => ids.has(a.id) && !r.failed.some((f) => f.id === a.id) && !r.skipped.some((x) => x.id === a.id))
  return done.length > 0 && done.every((a) => a.backup)
}
