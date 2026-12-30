import { useState } from 'react'
import { tr } from '@shared/i18n'
import type { SyncApplyResult, SyncPlan } from '@shared/types'
import { PlanModal, ResultNote } from './SyncView'

/** Il mirroring tocca solo i file di Poly e i suoi collegamenti: parte al rilascio, qui si dice com'è andata. */
function MirrorNote({ plan, onClose }: { plan: SyncPlan; onClose: () => void }) {
  const keys = [...new Set(plan.actions.map((a) => a.itemKey.replace(/^skill:/, '')))]
  const names = keys.length > 3 ? `${keys.length} skill${tr('', 's')}` : keys.join(', ')
  return <div className="callout neutral">
    <div className="small">
      <b>{names}</b>{' · '}{plan.kind === 'adopt'
        ? tr('in archivio, in mirroring. L’originale resta dov’è e Poly tiene aggiornato il riferimento.', 'in the library, mirrored. The original stays where it is and Poly keeps the reference up to date.')
        : tr('fuori dall’archivio. L’originale resta dov’è.', 'out of the library. The original stays where it is.')}
      {plan.notes?.map((n) => <div key={n} className="warn-text">{n}</div>)}
    </div>
    <button className="btn small ghost" onClick={onClose}>{tr('Chiudi', 'Close')}</button>
  </div>
}

export function useInventoryPlan() {
  const [plan, setPlan] = useState<SyncPlan>()
  const [result, setResult] = useState<SyncApplyResult>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [mirrored, setMirrored] = useState<SyncPlan>()
  const run = async (fn: () => Promise<void>) => {
    setBusy(true)
    setError(undefined)
    try {
      await fn()
    } catch (e) {
      setError((e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''))
    } finally {
      setBusy(false)
    }
  }
  const preview = (prepare: () => Promise<SyncPlan>) =>
    void run(async () => {
      setResult(undefined)
      setMirrored(undefined)
      const p = await prepare()
      if (!p.mirror || p.warnings.length) return setPlan(p)
      const r = await window.api.applyPlan(p.id, p.actions.map((a) => a.id))
      if (r.failed.length || r.skipped.length) setResult(r)
      else setMirrored(p)
      await window.api.scanNow()
    })
  const ui = (
    <>
      {error && <div role="alert" className="note err">{error} <button className="btn small" onClick={() => setError(undefined)}>{tr('Chiudi', 'Close')}</button></div>}
      <div role="status" className="inv-done">{mirrored && <MirrorNote plan={mirrored} onClose={() => setMirrored(undefined)} />}</div>
      {result && <ResultNote r={result} onClose={() => setResult(undefined)} />}
      {plan && (
        <PlanModal
          key={plan.id}
          plan={plan}
          moveToLibrary={plan.kind === 'adopt'}
          busy={busy}
          onCancel={() => setPlan(undefined)}
          onApply={(ids) =>
            void run(async () => {
              const r = await window.api.applyPlan(plan.id, ids)
              setPlan(undefined)
              setResult(r)
              await window.api.scanNow()
            })
          }
        />
      )}
    </>
  )
  return { preview, busy, ui }
}
