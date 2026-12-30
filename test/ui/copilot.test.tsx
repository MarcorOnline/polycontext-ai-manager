// @vitest-environment happy-dom
// Chat di Poly: il tasto Esegui, le schede di scelta e i piani. Niente parte senza clic.
import { describe, expect, it } from 'vitest'
import { CopilotPanel } from '../../src/renderer/src/copilot/CopilotPanel'
import type { CopilotItem, CopilotState } from '../../src/shared/types'
import { action, button, buttons, checkbox, click, fakeApi, idleState, mount, plan, text } from './helpers'

const at = '2026-01-01T00:00:00Z'
const reply = (md: string, done = true): CopilotItem => ({ id: 'r', kind: 'assistant', text: md, done, at })
const block = (lang: string, code = 'echo ciao') => '```' + lang + '\n' + code + '\n```'

async function panel(patch: Partial<CopilotState>) {
  const fake = fakeApi()
  fake.api.copilotState.mockResolvedValue(idleState(patch))
  await mount(<CopilotPanel context="prova" onClose={() => {}} onAnalyzed={() => {}} starters={[]} />)
  return fake
}

describe('tasto Esegui', () => {
  it('parte solo con il clic, con il codice e la cartella del blocco', async () => {
    const { api } = await panel({ items: [reply(block('bash cwd=/finto/sito'))] })
    expect(api.copilotRunScript).not.toHaveBeenCalled()
    await click(button('Esegui'))
    expect(api.copilotRunScript.mock.calls).toEqual([['r', 'bash', 'echo ciao', '/finto/sito']])
  })

  it.each(['powershell', 'pwsh', 'bash', 'sh'])('c’è per i blocchi %s', async (lang) => {
    await panel({ items: [reply(block(lang))] })
    expect(buttons('Esegui')).toHaveLength(1)
  })

  it.each(['', 'json', 'js', 'python'])('non c’è per i blocchi «%s»', async (lang) => {
    await panel({ items: [reply(block(lang))] })
    expect(buttons('Copia')).toHaveLength(1)
    expect(buttons('Esegui')).toEqual([])
  })

  it.each([
    ['la risposta sta ancora arrivando', { items: [reply(block('bash'), false)] }],
    ['Poly sta lavorando', { status: 'running' as const, items: [reply(block('bash'))] }]
  ])('non c’è mentre %s', async (_, patch) => {
    await panel(patch)
    expect(buttons('Copia')).toHaveLength(1)
    expect(buttons('Esegui')).toEqual([])
  })
})

const choice: CopilotItem = {
  id: 'scelta', kind: 'choice', at, question: 'Come sistemo le copie?', status: 'ask',
  options: [{ id: 'collega', title: 'Collega le copie', effect: 'una sola sorgente', action: { type: 'plan', plans: [{ title: 'Riallinea', request: { kind: 'realign' } }] } }]
}

const planItem = (p = plan({ actions: [action('uno'), action('due')] }), id = 'scheda'): CopilotItem =>
  ({ id, kind: 'plan', at, title: 'Riallinea', request: { kind: 'realign' }, plan: p, status: 'ready' })

describe('schede di scelta', () => {
  it('un’opzione con un piano apre l’anteprima e non applica', async () => {
    const { api, emit } = await panel({ items: [choice] })
    await click(button(/Collega le copie/))
    expect(api.copilotChoose.mock.calls).toEqual([['scelta', 'collega']])
    // Il main risponde con la riga del piano, come in chat.
    await emit({ item: planItem() })
    expect(text()).toContain('operazione uno')
    expect(button('Applica 2 operazioni').disabled).toBe(false)
    expect(api.copilotApplyPlan).not.toHaveBeenCalled()
    expect(api.applyPlan).not.toHaveBeenCalled()
  })
})

const risky = () => plan({
  id: 'rischio', kind: 'install', actions: [action('rischiosa')],
  items: [{ key: 'rischiosa', title: 'skill-rischiosa', risk: 'high', checked: true }]
})

describe('piani nella chat', () => {
  it('Applica manda solo gli id spuntati', async () => {
    const { api } = await panel({ items: [planItem()] })
    await click(checkbox('operazione uno'))
    await click(button('Applica 1 operazione'))
    expect(api.copilotApplyPlan.mock.calls).toEqual([['scheda', ['due']]])
  })

  it.each([
    ['dalla scheda', /Installa 1 skill/],
    ['dal riepilogo in fondo', 'Applica l’unico piano']
  ])('il rischio alto %s chiede la seconda conferma', async (_, label) => {
    const { api } = await panel({ items: [planItem(risky())] })
    await click(button(label))
    expect(text()).toContain('Sei proprio sicuro?')
    expect(api.copilotApplyPlan).not.toHaveBeenCalled()
    await click(button('Sì, installa lo stesso'))
    expect(api.copilotApplyPlan.mock.calls).toEqual([['scheda', ['rischiosa']]])
  })
})
