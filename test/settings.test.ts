import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { SettingsStore } from '../src/main/core/settings'

const fileWith = async (content: unknown) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-settings-'))
  const file = path.join(dir, 'settings.json')
  if (content !== undefined) await fs.writeFile(file, JSON.stringify(content))
  return file
}

describe('fattore di stima di Claude', () => {
  it('passa da 1,25 al valore misurato solo se era quello di partenza', async () => {
    const load = async (content: object) => (await new SettingsStore(await fileWith(content)).load())
    expect((await load({ format: 2, claudeEstimateFactor: 1.25 })).claudeEstimateFactor).toBe(1.6)
    expect((await load({ format: 2, claudeEstimateFactor: 1.4 })).claudeEstimateFactor).toBe(1.4)
    expect((await load({ format: 3, claudeEstimateFactor: 1.25 })).claudeEstimateFactor).toBe(1.25)
    // Il formato nuovo non riaccende l'applicazione automatica a chi l'ha spenta.
    expect((await load({ format: 2, claudeEstimateFactor: 1.25, copilot: { engine: 'claude', model: 'opus', autoApply: false } })).copilot.autoApply).toBe(false)
  })
})

describe('applicazione automatica dei piani a basso rischio', () => {
  it('è accesa al primo avvio e con le impostazioni di prima', async () => {
    expect((await new SettingsStore(await fileWith(undefined)).load()).copilot.autoApply).toBe(true)
    // 0.8.5: la chiave non c'era.
    expect((await new SettingsStore(await fileWith({ onboarded: true, copilot: { engine: 'claude', model: 'opus' } })).load()).copilot.autoApply).toBe(true)
    // 0.8.6: false era il default salvato, non una scelta.
    expect((await new SettingsStore(await fileWith({ onboarded: true, copilot: { engine: 'claude', model: 'opus', autoApply: false } })).load()).copilot.autoApply).toBe(true)
  })

  it('resta spenta se l’utente la spegne', async () => {
    const file = await fileWith({ onboarded: true, copilot: { engine: 'claude', model: 'opus', autoApply: false } })
    const store = new SettingsStore(file)
    await store.load()
    await store.update({ copilot: { ...store.get().copilot, autoApply: false } })
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toMatchObject({ format: 3, copilot: { autoApply: false } })
    expect((await new SettingsStore(file).load()).copilot.autoApply).toBe(false)
    await store.update({ copilot: { ...store.get().copilot, autoApply: true } })
    expect((await new SettingsStore(file).load()).copilot.autoApply).toBe(true)
  })
})

describe('strumenti nascosti', () => {
  it('elementi protetti: solo le righe dell’utente, ripulite; i file di prima partono vuoti', async () => {
    const file = await fileWith({ onboarded: true })
    const store = new SettingsStore(file)
    expect((await store.load()).keep).toEqual([])
    await store.update({ keep: [' skill:a ', '', '!', 'skill:a', '!skill:skill-evaluator'] })
    expect((await new SettingsStore(file).load()).keep).toEqual(['skill:a', '!skill:skill-evaluator'])
  })

  it('di default nessuno, la scelta resta e i valori sconosciuti si scartano', async () => {
    const file = await fileWith({ onboarded: true })
    const store = new SettingsStore(file)
    expect((await store.load()).hiddenTools).toEqual([])
    await store.update({ hiddenTools: ['cursor', 'opencode', 'cursor'] })
    expect((await new SettingsStore(file).load()).hiddenTools).toEqual(['opencode', 'cursor'])
    // Orca è una scelta unica per entrambi i profili.
    expect((await new SettingsStore(await fileWith({ hiddenTools: ['claude', 'codex', 'orca', 'orca-codex', 'x', 'copilot'] })).load()).hiddenTools).toEqual(['claude', 'codex', 'orca', 'copilot'])
    expect((await new SettingsStore(await fileWith({ hiddenTools: 'cursor' })).load()).hiddenTools).toEqual([])
  })
})

describe('tendine di Sonda → Skill', () => {
  it.each([['opencode', 'openCodeProbe'], ['copilot', 'copilotProbe'], ['cursor', 'cursorProbe'], ['antigravity', 'antigravityProbe']] as const)('richiede il consenso per %s e lo revoca quando viene nascosto', async (tool, key) => {
    const file = await fileWith({ [key]: 'true' })
    const store = new SettingsStore(file)
    expect((await store.load())[key]).toBe(false)
    await store.update({ [key]: true })
    expect((await new SettingsStore(file).load())[key]).toBe(true)
    await store.update({ hiddenTools: [tool] })
    expect((await store.update({ hiddenTools: [] })).next[key]).toBe(false)
  })

  it('ricordano la scelta e ripartono dai default se il file è vecchio o rovinato', async () => {
    const legacy = await fileWith({ skillProbe: { claude: 'one', codex: '' } })
    expect((await new SettingsStore(legacy).load()).skillProbe).toEqual({ engine: 'all', claude: ['one'], codex: [] })
    const file = await fileWith({ onboarded: true })
    const store = new SettingsStore(file)
    expect((await store.load()).skillProbe).toEqual({ engine: 'all', claude: [], codex: [] })
    await store.update({ skillProbe: { engine: 'codex', claude: ['acc-1'], codex: ['', 'a', 'b'], cursor: ['office'], antigravity: ['', 'other'] } })
    // Un'altra impostazione salvata dopo non la tocca.
    await store.update({ mascot: false })
    expect((await new SettingsStore(file).load()).skillProbe).toEqual({ engine: 'codex', claude: ['acc-1'], codex: ['', 'a', 'b'], cursor: ['office'], antigravity: ['', 'other'] })
    expect((await new SettingsStore(await fileWith({ skillProbe: { engine: 'x', claude: 3 } })).load()).skillProbe).toEqual({ engine: 'all', claude: [], codex: [] })
    expect((await new SettingsStore(await fileWith({ skillProbe: null })).load()).skillProbe).toEqual({ engine: 'all', claude: [], codex: [] })
  })
})
