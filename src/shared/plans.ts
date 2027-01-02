import { tr } from './i18n'
import type { CopilotPlan, PlanItemInfo, SyncAction, SyncPlan } from './types'

/** Il verbo accanto a un'operazione da spuntare: cosa succede se la si seleziona. */
export function actionVerb(a: SyncAction): string {
  switch (a.op) {
    case 'adopt':
      return tr('Archivia', 'Store')
    case 'link':
      return tr('Collega', 'Link')
    case 'replace':
      return tr('Sostituisci', 'Replace')
    case 'pull':
      return tr('Adotta la modifica', 'Adopt the change')
    case 'push':
    case 'mirror':
    case 'cloud':
      return tr('Aggiorna', 'Update')
    case 'stub':
      return tr('Importa', 'Import')
    case 'retire':
      return tr('Rimuovi', 'Remove')
    case 'remove':
      return a.itemKey.startsWith('skill:') ? tr('Elimina', 'Delete') : tr('Rimuovi', 'Remove')
    case 'delete':
      return tr('Elimina', 'Delete')
    case 'unlink':
      return tr('Scollega', 'Unlink')
    case 'unmanage':
      return tr('Smetti di gestire', 'Stop managing')
    case 'restore':
      return tr('Ripristina', 'Restore')
    case 'install':
      return tr('Installa', 'Install')
    case 'uninstall':
      return tr('Disinstalla', 'Uninstall')
    case 'scope':
      return tr('Registra', 'Record')
    case 'repo':
      return tr('Cambia nel progetto', 'Change in project')
    case 'user':
      return tr('Cambia per l’utente', 'Change for user')
    case 'trust':
      return tr('Autorizza', 'Trust')
    case 'rules':
      return tr('Cambia le regole', 'Change rules')
    case 'edit':
      // planEdit fa cominciare il dettaglio con Crea, Modifica, Riscrivi o Elimina.
      return a.detail.split(' ')[0]
  }
}

/** Il dettaglio da mettere dopo il verbo, senza ripeterlo se comincia già così. */
export function actionText(a: SyncAction): string {
  const verb = `${actionVerb(a)} `
  return a.detail.startsWith(verb) ? a.detail.slice(verb.length) : a.detail
}

/** Il titolo di un piano lo scrive il copilota: per un'installazione deve sempre dire che installa. */
export const planLabel = (title: string, plan: SyncPlan): string =>
  plan.kind === 'install' && !/^install/i.test(title.trim()) ? tr(`Installa · ${title}`, `Install · ${title}`) : title

/** Gli elementi di un piano con almeno un'operazione spuntata. */
export const checkedItems = (plan: SyncPlan, checked: Set<string>): PlanItemInfo[] =>
  (plan.items ?? []).filter((i) => plan.actions.some((a) => a.itemKey === i.key && checked.has(a.id)))

/** Il pulsante che applica: per un'installazione conta le skill, non le operazioni. */
export function applyLabel(plan: SyncPlan, checked: Set<string>): string {
  const n = checked.size
  if (plan.kind === 'install' && plan.items?.length) {
    const k = checkedItems(plan, checked).length
    if (k || !n) return k ? tr(`Installa ${k} skill`, k === 1 ? 'Install 1 skill' : `Install ${k} skills`) : tr('Nessuna skill spuntata', 'No skills checked')
  }
  return n === 1 ? tr('Applica 1 operazione', 'Apply 1 operation') : tr(`Applica ${n} operazioni`, `Apply ${n} operations`)
}

/** Cosa vuol dire la spunta in questo piano. */
export function checkHint(plan: SyncPlan): string {
  const nothing = tr('Niente è stato ancora modificato.', 'Nothing has been changed yet.')
  if (plan.kind !== 'install' || !plan.items?.length) return `${nothing} ${tr('Spunta le operazioni da eseguire.', 'Check the operations to run.')}`
  const none = plan.items.every((i) => i.verdict && i.verdict !== 'recommended')
  return [
    nothing,
    tr('Le skill con la spunta vengono installate, le altre no.', 'Checked skills get installed, the others don’t.'),
    ...(none ? [tr('Poly non ne consiglia nessuna: se sei d’accordo, scarta il piano.', 'Poly recommends none of them: if you agree, discard the plan.')] : [])
  ].join(' ')
}

/** Le alternative di un conflitto (push o pull dello stesso file) formano un gruppo: se ne sceglie una. */
export const checkGroup = (a: SyncAction) => (a.id.startsWith('conflict:') ? a.id.replace(/:(push|pull)$/, '') : undefined)

/**
 * Spunte di partenza: le scelte di conflitto e le operazioni facoltative partono vuote, nessuna versione si scarta senza una decisione esplicita.
 * Nei piani a elementi (installazione di skill) partono vuote le operazioni degli elementi senza spunta.
 */
export function defaultChecks(plan: SyncPlan): Set<string> {
  const off = new Set(plan.items?.filter((i) => !i.checked).map((i) => i.key))
  return new Set(plan.actions.filter((a) => !a.optional && !checkGroup(a) && !off.has(a.itemKey)).map((a) => a.id))
}

/** Elementi a rischio alto con almeno un'operazione spuntata: chiedono una conferma in più prima di applicare. */
export const riskyChecked = (plan: SyncPlan, checked: Set<string>): PlanItemInfo[] =>
  checkedItems(plan, checked).filter((i) => i.risk === 'high')

/**
 * Un piano applicato nella chat si annulla ripristinando il suo backup: solo se ogni operazione eseguita ne aveva uno
 * (installazioni, disinstallazioni e ripristini no) e non è già stato annullato.
 */
export function canUndo(p: CopilotPlan): boolean {
  if (p.status !== 'applied' || !p.result?.backupId || p.undo?.result) return false
  if (['install', 'plugin', 'uninstall', 'restore', 'cloud'].includes(p.plan.kind)) return false
  const r = p.result
  const ids = new Set(p.appliedIds ?? [])
  const done = p.plan.actions.filter((a) => ids.has(a.id) && !r.failed.some((f) => f.id === a.id) && !r.skipped.some((x) => x.id === a.id))
  return done.length > 0 && done.every((a) => a.backup)
}
