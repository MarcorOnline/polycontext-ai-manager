import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CopilotChoiceOption, CopilotItem, SyncPlan } from '../src/shared/types'
import { createCopilot, type Copilot, type CopilotDeps } from '../src/main/copilot/chat'

// La scheda di scelta nella chat: cosa fa ogni clic, con un Claude Code finto.

type Choice = Extract<CopilotItem, { kind: 'choice' }>
const msg = (m: object) => m as unknown as SDKMessage
let dir: string
let sent: string[]
let applied: string[]
let made: string[]
let ignored: string[]

const plan = (id: string, n = 1): SyncPlan => ({
  id, kind: 'edit', createdAt: new Date().toISOString(), warnings: [],
  actions: Array.from({ length: n }, (_, k) => ({ id: `a${k}`, op: 'edit' as const, itemKey: '', path: 'x', detail: 'Modifica x', auto: false, backup: true }))
})
const edit = (title: string) => ({ title, request: { kind: 'edit' as const, ops: [{ op: 'set' as const, file: title, key: ['a'], value: 1 }] } })
const OPTIONS: CopilotChoiceOption[] = [
  { id: 'o1', title: 'Allinea', effect: 'Copia la versione di Claude.', recommended: true, action: { type: 'plan', plans: [edit('uno'), edit('due')] } },
  { id: 'o2', title: 'Ignora', effect: 'Non la segnala più.', action: { type: 'ignore', items: [{ key: 'skill:pdf', print: 'p1' }], reason: 'voluta' } },
  { id: 'o3', title: 'Lascia così', effect: 'Non cambia nulla.', action: { type: 'none' } },
  { id: 'o4', title: 'Confronta prima', effect: 'Poly confronta le copie.', action: { type: 'reply', text: 'Confronta prima le due copie' } }
]

function make(extra: Partial<CopilotDeps> = {}): Copilot {
  let copilot!: Copilot
  const runQuery = (({ prompt }: { prompt: AsyncIterable<SDKUserMessage> | string }) => {
    async function* run(): AsyncGenerator<SDKMessage> {
      if (typeof prompt === 'string') return
      for await (const m of prompt) {
        const t = String(m.message.content)
        sent.push(t)
        if (t.endsWith('proponi')) copilot.addChoice('Quale versione tengo?', OPTIONS)
        yield msg({ type: 'system', subtype: 'init', session_id: 's', model: 'claude-opus-5-6' })
        yield msg({ type: 'result', subtype: 'success' })
      }
    }
    return Object.assign(run(), {
      initializationResult: async () => ({}),
      supportedModels: async () => [{ value: 'claude-opus-5-6', displayName: 'Opus 5.6', description: '', supportedEffortLevels: ['high'] }],
      interrupt: async () => undefined,
      close: () => undefined
    }) as unknown as Query
  }) as unknown as CopilotDeps['runQuery']
  copilot = createCopilot({
    dir, version: '1', runQuery,
    send: () => undefined,
    log: () => undefined,
    // Con l'applicazione automatica accesa: una scelta apre comunque solo l'anteprima.
    getOptions: () => ({ engine: 'claude', model: 'claude-opus-5-6', effort: 'high', autoApply: true }),
    saveOptions: async () => undefined,
    startMcp: async () => ({ url: 'http://127.0.0.1:1/mcp', token: 't', close: async () => undefined }),
    probe: async () => ({ path: 'claude', version: '2.1.341', loggedIn: true }),
    makePlan: async (req) => {
      made.push(req.kind === 'edit' ? req.ops[0].file : req.kind)
      await new Promise((r) => setTimeout(r, 5))
      return plan(`p${made.length}`)
    },
    applyPlan: async (id) => {
      applied.push(id)
      return { applied: 1, skipped: [], failed: [], backupId: 'b', committed: false }
    },
    autoApplyBlock: async () => undefined,
    ignoreStatus: async (items, reason) => void ignored.push(`+${items.map((i) => `${i.key}@${i.print}`)} ${reason}`),
    restoreStatus: async (keys) => void ignored.push(`-${keys}`),
    env: () => ({}),
    ...extra
  })
  return copilot
}
const until = async (cond: () => boolean) => {
  for (let i = 0; !cond(); i++) {
    if (i > 400) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 5))
  }
}
const idle = (c: Copilot) => until(() => c.state(true).status === 'idle')
const card = (c: Copilot) => c.state(true).items.find((i): i is Choice => i.kind === 'choice')!
const plans = (c: Copilot) => c.state(true).items.filter((i) => i.kind === 'plan')
const say = async (c: Copilot, t: string) => {
  await c.say(t)
  await idle(c)
}
async function withCard(extra: Partial<CopilotDeps> = {}) {
  const c = make(extra)
  c.state()
  await idle(c)
  await say(c, 'proponi')
  return { c, id: card(c).id }
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'pc-choice-'))
  sent = []
  applied = []
  made = []
  ignored = []
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('scheda di scelta nella chat', () => {
  it('compare solo durante un turno', async () => {
    const c = make()
    expect(() => c.addChoice('x', OPTIONS)).toThrow(/chiusa/)
    const { c: open } = await withCard()
    expect(card(open)).toMatchObject({ question: 'Quale versione tengo?', status: 'ask' })
  })

  it('un piano apre le anteprime senza applicarle, e un doppio clic conta una volta', async () => {
    const { c, id } = await withCard()
    await Promise.all([c.choose(id, 'o1'), c.choose(id, 'o1'), c.choose(id, 'o3')])
    await c.choose(id, 'o2')
    expect(card(c)).toMatchObject({ status: 'done', chosen: 'o1' })
    expect(made).toEqual(['uno', 'due'])
    expect(plans(c)).toMatchObject([{ title: 'uno', status: 'ready' }, { title: 'due', status: 'ready' }])
    expect(applied).toEqual([])
    expect(ignored).toEqual([])
    // Nessun turno del modello: l'esito parte con il messaggio dopo, una volta sola.
    expect(sent).toHaveLength(1)
    await say(c, 'ok')
    expect(sent[1]).toMatch(/^<esito dei piani>\nScelta «Quale versione tengo\?»: l’utente ha scelto «Allinea»\. Anteprime aperte nella chat, da applicare con un altro clic: «uno», «due»\.\n<\/esito dei piani>/)
    await say(c, 'e poi')
    expect(sent[2]).toBe('e poi')
  })

  it('se una sola anteprima non si può più fare non ne apre nessuna, e la scheda resta aperta', async () => {
    let empty = true
    const { c, id } = await withCard({ makePlan: async (req) => plan('p', empty && req.kind === 'edit' && req.ops[0].file === 'due' ? 0 : 1) })
    await c.choose(id, 'o1')
    expect(card(c)).toMatchObject({ status: 'ask', error: expect.stringMatching(/«due».*più nulla/) })
    expect(plans(c)).toEqual([])
    empty = false
    await c.choose(id, 'o1')
    expect(card(c).status).toBe('done')
    expect(card(c).error).toBeUndefined()
    expect(plans(c)).toHaveLength(2)
  })

  it('Ignora registra il motivo e l’impronta, e si annulla', async () => {
    const { c, id } = await withCard()
    await c.choose(id, 'o2')
    expect(ignored).toEqual(['+skill:pdf@p1 voluta'])
    // Annullata prima che Poly lo sappia: non c'è niente da riferire.
    await c.undoChoice(id)
    expect(ignored.at(-1)).toBe('-skill:pdf')
    expect(card(c)).toMatchObject({ status: 'ask' })
    expect(card(c).chosen).toBeUndefined()
    await say(c, 'ok')
    expect(sent.at(-1)).toBe('ok')

    await c.choose(id, 'o2')
    await say(c, 'avanti')
    expect(sent.at(-1)).toContain('l’utente ha scelto «Ignora». Segnalazione ignorata per skill:pdf.')
    await c.undoChoice(id)
    await say(c, 'ripensato')
    expect(sent.at(-1)).toContain('ha annullato l’esclusione')
  })

  it('se la situazione è cambiata non ignora e dice perché', async () => {
    const { c, id } = await withCard({ ignoreStatus: async () => { throw new Error('«skill:pdf» è cambiato') } })
    await c.choose(id, 'o2')
    expect(card(c)).toMatchObject({ status: 'ask', error: '«skill:pdf» è cambiato' })
  })

  it('Lascia così chiude la scheda; un’altra scelta non si annulla', async () => {
    const { c, id } = await withCard()
    await c.choose(id, 'o3')
    expect(card(c)).toMatchObject({ status: 'done', chosen: 'o3' })
    await expect(c.undoChoice(id)).rejects.toThrow(/non si può annullare/)
    await say(c, 'ok')
    expect(sent.at(-1)).toContain('l’utente ha scelto «Lascia così». Resta tutto com’è.')
  })

  it('una risposta parte subito, una volta sola', async () => {
    const { c, id } = await withCard()
    await Promise.all([c.choose(id, 'o4'), c.choose(id, 'o4')])
    await idle(c)
    expect(sent.slice(1)).toEqual(['Confronta prima le due copie'])
    expect(card(c)).toMatchObject({ status: 'done', chosen: 'o4' })
  })

  it('Altro… lascia rispondere a parole, e si può ancora scegliere', async () => {
    const { c, id } = await withCard()
    await c.choose(id, null)
    expect(card(c).status).toBe('skipped')
    await say(c, 'preferisco un’altra cosa')
    expect(sent.at(-1)).toContain('nessuna opzione scelta, l’utente risponde scrivendo')
    await c.choose(id, 'o3')
    expect(card(c)).toMatchObject({ status: 'done', chosen: 'o3' })
  })

  it('rifiuta un’opzione che non c’è', async () => {
    const { c, id } = await withCard()
    await expect(c.choose(id, 'o9')).rejects.toThrow(/non è nella scheda/)
    await expect(c.choose('altro', 'o1')).rejects.toThrow(/non è più in questa conversazione/)
  })

  it('resta da decidere dopo un riavvio, e il clic rifà le anteprime', async () => {
    const { c } = await withCard()
    c.close()
    const again = make()
    again.state()
    await idle(again)
    expect(card(again)).toMatchObject({ status: 'ask', options: OPTIONS })
    await again.choose(card(again).id, 'o1')
    expect(plans(again)).toMatchObject([{ status: 'ready' }, { status: 'ready' }])
    again.close()
    // Le anteprime non sopravvivono al riavvio, la scelta fatta sì.
    const third = make()
    expect(plans(third)).toMatchObject([{ status: 'expired' }, { status: 'expired' }])
    expect(card(third)).toMatchObject({ status: 'done', chosen: 'o1' })
  })

  it('se nel frattempo si apre un’altra conversazione le anteprime non ci finiscono dentro', async () => {
    const { c, id } = await withCard()
    const click = c.choose(id, 'o1')
    c.reset()
    await click
    expect(c.state(true).items).toEqual([])
  })
})
