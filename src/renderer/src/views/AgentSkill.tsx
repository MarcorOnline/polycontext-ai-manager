import { useCallback, useEffect, useState } from 'react'
import { tr } from '@shared/i18n'
import type { SyncPlan } from '@shared/types'
import { PlanModal } from './SyncView'

export type AgentSkillState = { state: 'missing' | 'current' | 'outdated'; enabled: boolean }

/**
 * La skill skill-evaluator per Claude Code e Codex: stato nell'archivio e piano per installarla o aggiornarla.
 * Il piano si apre in anteprima e si applica solo con Applica; onAnswered parte quando il piano si chiude, applicato o no.
 */
export function useAgentSkill(onAnswered?: (installed: boolean) => void) {
  const [state, setState] = useState<AgentSkillState>()
  const [plan, setPlan] = useState<SyncPlan>()
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<string>()
  const refresh = useCallback(() => void window.api.agentSkillState().then(setState, () => undefined), [])
  useEffect(refresh, [refresh])

  const propose = () => void window.api.planAgentSkill().then(setPlan)
  const modal = plan && (
    <PlanModal
      plan={plan}
      busy={busy}
      onCancel={() => {
        setPlan(undefined)
        onAnswered?.(false)
      }}
      onApply={async (ids) => {
        setBusy(true)
        let ok = false
        try {
          const r = await window.api.applyPlan(plan.id, ids)
          ok = !r.failed.length
          setResult(ok ? tr('Skill installata', 'Skill installed') : tr('Non riuscito: vedi Inventario → Archivio e backup', 'Failed: see Inventory → Library and backups'))
        } finally {
          setBusy(false)
          setPlan(undefined)
          refresh()
          onAnswered?.(ok)
        }
      }}
    />
  )
  return { state, propose, modal, result, refresh }
}

export const agentSkillLabel = (s: AgentSkillState['state']) =>
  s === 'current' ? tr('installata e aggiornata', 'installed and up to date') : s === 'outdated' ? tr('installata, c’è una versione nuova', 'installed, a new version is available') : tr('non ancora installata', 'not installed yet')

/**
 * Al primo avvio (o dopo l'onboarding): propone skill-evaluator una volta sola, invece di lasciarla in Impostazioni.
 * Qualunque risposta (Non ora, Annulla sul piano, Applica) la segna come data: poi resta nella scheda del valutatore.
 */
export function AgentSkillOffer({ onDone }: { onDone: () => void }) {
  const [planOpen, setPlanOpen] = useState(false)
  const skill = useAgentSkill(() => onDone())
  const s = skill.state
  useEffect(() => {
    // Già installata e aggiornata (per esempio da un'altra versione): niente da proporre.
    if (s?.state === 'current') onDone()
  }, [s?.state]) // eslint-disable-line react-hooks/exhaustive-deps
  if (!s || s.state === 'current') return null
  if (planOpen) return skill.modal ?? null
  const update = s.state === 'outdated'
  return (
    <div className="modal-backdrop">
      <div className="modal agent-offer">
        <h3>{update ? tr('Aggiorna il valutatore di skill negli agenti', 'Update the skill evaluator in the agents') : tr('Il valutatore di skill anche in Claude Code e Codex', 'The skill evaluator in Claude Code and Codex too')}</h3>
        <p>
          {tr(
            'Quando chiedi a Claude Code o a Codex di installare una skill trovata in rete, con «skill-evaluator» la valutano prima (a cosa serve, se si sovrappone a quelle che hai, se è sicura) e lasciano a PolyContext la richiesta. Tu la ritrovi nel pannello di Poly come piano da approvare: niente si installa da sé.',
            'When you ask Claude Code or Codex to install a skill found online, with “skill-evaluator” they evaluate it first (what it’s for, whether it overlaps with yours, whether it’s safe) and leave the request to PolyContext. You find it in Poly’s panel as a plan to approve: nothing installs on its own.'
          )}
        </p>
        <p className="small muted">
          {tr(
            'Prende il posto di skill-installer e pesa circa 100 token in ogni sessione. Puoi toglierla quando vuoi, dalla scheda Valutatore di skill o da Impostazioni.',
            'It replaces skill-installer and costs about 100 tokens per session. You can remove it any time, from the Skill evaluator tab or from Settings.'
          )}
        </p>
        <div className="row end">
          <button className="btn ghost" onClick={onDone}>
            {tr('Non ora', 'Not now')}
          </button>
          <button
            className="btn primary"
            onClick={() => {
              setPlanOpen(true)
              skill.propose()
            }}
          >
            {update ? tr('Vedi l’aggiornamento…', 'See the update…') : tr('Vedi cosa installa…', 'See what it installs…')}
          </button>
        </div>
      </div>
    </div>
  )
}
