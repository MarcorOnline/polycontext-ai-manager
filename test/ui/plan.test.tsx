// @vitest-environment happy-dom
// Anteprima di un piano: cosa parte con Applica, e cosa non può partire.
import { describe, expect, it, vi } from 'vitest'
import { PlanModal } from '../../src/renderer/src/views/SyncView'
import type { SyncPlan } from '../../src/shared/types'
import { action, button, buttons, checkbox, click, mount, plan, text } from './helpers'

const open = async (p: SyncPlan) => {
  const onApply = vi.fn()
  await mount(<PlanModal plan={p} busy={false} onCancel={() => {}} onApply={onApply} />)
  return onApply
}

/** Installazione: la skill a rischio alto arriva dal main senza spunta (`checked: false`). */
const install = () => plan({
  kind: 'install',
  actions: [action('sicura'), action('rischiosa')],
  items: [
    { key: 'sicura', title: 'skill-sicura', risk: 'low', checked: true },
    { key: 'rischiosa', title: 'skill-rischiosa', risk: 'high', riskReasons: ['esegue comandi'], checked: false }
  ]
})

describe('anteprima di un piano', () => {
  it('Applica manda solo gli id spuntati', async () => {
    const onApply = await open(plan({ actions: [action('uno'), action('due'), action('tre')] }))
    await click(checkbox('operazione due'))
    await click(button('Applica 2 operazioni'))
    expect(onApply.mock.calls).toEqual([[['uno', 'tre']]])
  })

  it('le alternative di un conflitto partono vuote e senza scelta non si applica', async () => {
    const onApply = await open(plan({ actions: [action('conflict:x:push', { itemKey: 'x' }), action('conflict:x:pull', { itemKey: 'x' })] }))
    expect(button('Applica 0 operazioni').disabled).toBe(true)
    await click(checkbox('operazione conflict:x:push'))
    await click(checkbox('operazione conflict:x:pull'))
    await click(button('Applica 1 operazione'))
    expect(onApply.mock.calls).toEqual([[['conflict:x:pull']]])
  })

  it('un elemento senza spunta di partenza resta fuori', async () => {
    const onApply = await open(install())
    expect(checkbox(/skill-rischiosa/).checked).toBe(false)
    await click(button('Installa 1 skill'))
    expect(onApply.mock.calls).toEqual([[['sicura']]])
  })

  it('il rischio alto spuntato chiede una seconda conferma', async () => {
    const onApply = await open(install())
    await click(checkbox(/skill-rischiosa/))
    await click(button('Installa 2 skill'))
    expect(text()).toContain('Sei proprio sicuro?')
    expect(onApply).not.toHaveBeenCalled()
    await click(button('No, torna indietro'))
    expect(onApply).not.toHaveBeenCalled()
  })

  it('confermata la seconda volta, applica anche il rischio alto', async () => {
    const onApply = await open(install())
    // Tornando dall'anteprima le spunte restano quelle scelte.
    await click(checkbox(/skill-rischiosa/))
    await click(button('Installa 2 skill'))
    await click(button('Sì, installa lo stesso'))
    expect(onApply.mock.calls).toEqual([[['sicura', 'rischiosa']]])
  })

  it('Poly Bridge tiene chiusi e senza spunta i gruppi con una strada migliore', async () => {
    const onApply = await open(plan({
      kind: 'scope', referenceRepo: '/repos/a', referenceTarget: 'claude',
      actions: [action('synced'), action('plugin')],
      items: [{ key: 'synced', title: 'skill-synced', checked: true }, { key: 'plugin', title: 'skill-plugin', group: 'plugin', checked: false }]
    }))
    const group = document.querySelector<HTMLDetailsElement>('.plan-group')!
    expect(group.open).toBe(false)
    expect(group.textContent).toContain('Plugin disponibili anche per Claude')
    expect(group.textContent).toContain('skill-plugin')
    expect(group.textContent).not.toContain('skill-synced')
    await click(button('Applica 1 operazione'))
    expect(onApply.mock.calls).toEqual([[['synced']]])
  })

  it.each([
    ['vuoto', plan()],
    ['con soli avvisi', plan({ warnings: ['cartella protetta'] })]
  ])('un piano %s non ha il pulsante che applica', async (_, p) => {
    await open(p)
    expect(text()).toContain('Nessuna operazione da fare.')
    expect(buttons(/^(Applica|Installa)/)).toEqual([])
    for (const w of p.warnings) expect(text()).toContain(w)
  })
})
