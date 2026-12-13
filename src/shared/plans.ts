import type { PlanItemInfo, SyncAction, SyncPlan } from './types'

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
