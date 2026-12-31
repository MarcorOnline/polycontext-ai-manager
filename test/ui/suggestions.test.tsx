// @vitest-environment happy-dom
// Suggerimenti in Progetti e segnalazioni ignorate in Elementi.
import { describe, expect, it } from 'vitest'
import { InventoryView } from '../../src/renderer/src/views/InventoryView'
import { Projects } from '../../src/renderer/src/views/Projects'
import type { RepoSuggestion } from '../../src/shared/types'
import { context, smallInventory } from './fixtures'
import { action, button, buttons, checkbox, click, fakeApi, mount, plan, text, type } from './helpers'

const repo = '/finto/repos/demo'
const suggestion = (name: string, rule: string, patch: Partial<RepoSuggestion> = {}): RepoSuggestion => ({
  id: `${repo}|skill:${name}|off`, repo, key: `skill:${name}`, kind: 'skill', name, action: 'off', rule, reason: 'motivo finto',
  changes: [{ key: `skill:${name}`, repo, value: 'off' }], simulate: [], effects: [], ...patch
})

async function projects(list: RepoSuggestion[]) {
  const { api } = fakeApi()
  api.getSuggestions.mockResolvedValue({
    computedAt: '2026-01-01T00:00:00Z',
    rules: { file: '/finto/rules.yaml', exists: true, builtin: false, rules: [{ name: 'poco-uso', unused: 30 }, { name: 'tecnologia' }] },
    byRepo: { [repo]: list }, user: [], align: [], stuck: {}
  })
  api.planScope.mockResolvedValue(plan({ actions: [action('spegni'), action('altro')] }))
  await mount(<Projects ctx={context()} inv={smallInventory()} />)
  await click(document.querySelector<HTMLElement>('tbody tr')!)
  // Il riquadro dei suggerimenti del progetto: sotto ci sono anche gli interruttori, con la loro Anteprima.
  return { api, box: checkbox('Seleziona tutti i suggerimenti').closest('table')!.parentElement! }
}

describe('suggerimenti in Progetti', () => {
  it('quelli dovuti solo al poco uso partono deselezionati', async () => {
    const { api, box } = await projects([
      suggestion('poco-usata', 'poco-uso'),
      suggestion('per-tecnologia', 'tecnologia'),
      suggestion('doppia', 'poco-uso', { duplicate: true })
    ])
    expect(checkbox('poco-usata').checked).toBe(false)
    expect(checkbox('per-tecnologia').checked).toBe(true)
    expect(checkbox('doppia').checked).toBe(true)

    await click(button('Anteprima (2)…', box))
    expect(api.planScope.mock.calls[0][0].map((c) => c.key).sort()).toEqual(['skill:doppia', 'skill:per-tecnologia'])
    expect(api.applyPlan).not.toHaveBeenCalled()

    await click(checkbox('operazione altro'))
    await click(button('Applica 1 operazione'))
    expect(api.applyPlan.mock.calls).toEqual([['piano', ['spegni']]])
  })

  it('con soli indizi d’uso l’anteprima è spenta finché non si spunta', async () => {
    const { box } = await projects([suggestion('poco-usata', 'poco-uso')])
    expect(button('Anteprima…', box).disabled).toBe(true)
    await click(checkbox('poco-usata'))
    expect(button('Anteprima (1)…', box).disabled).toBe(false)
  })
})

describe('segnalazione ignorata', () => {
  it('chiede sempre un motivo', async () => {
    const { api } = fakeApi()
    await mount(<InventoryView ctx={context()} inv={smallInventory()} />)
    await click(button('revisione'))
    await click(button('ignora…'))
    const reason = document.querySelector<HTMLInputElement>('input[aria-label="Perché la ignori"]')!

    expect(button('Ignora').disabled).toBe(true)
    await type(reason, '   ')
    expect(button('Ignora').disabled).toBe(true)
    await click(button('Ignora'))
    expect(api.ignoreStatus).not.toHaveBeenCalled()

    await type(reason, 'copie volute')
    await click(button('Ignora'))
    expect(api.ignoreStatus.mock.calls).toEqual([['skill:revisione', 'copie volute']])
  })

  it('già ignorata mostra il motivo e si ripristina', async () => {
    const { api } = fakeApi()
    const inv = smallInventory()
    inv.entities[0].ignored = { reason: 'copie volute', at: '2026-01-01T00:00:00Z' }
    await mount(<InventoryView ctx={context()} inv={inv} />)
    await click(button('revisione'))
    expect(text()).toContain('copie volute')
    expect(buttons('ignora…')).toEqual([])
    await click(button('ripristina'))
    expect(api.ignoreStatus.mock.calls).toEqual([['skill:revisione', null]])
  })
})
