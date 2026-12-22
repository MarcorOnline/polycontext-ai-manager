import { useState } from 'react'
import { tr } from '@shared/i18n'
import type { SyncApplyResult, SyncPlan } from '@shared/types'
import { PlanModal, ResultNote } from './SyncView'

export function useInventoryPlan() {
  const [plan, setPlan] = useState<SyncPlan>()
  const [result, setResult] = useState<SyncApplyResult>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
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
      setPlan(await prepare())
    })
  const ui = (
    <>
      {error && <div role="alert" className="note err">{error} <button className="btn small" onClick={() => setError(undefined)}>{tr('Chiudi', 'Close')}</button></div>}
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
