// @vitest-environment happy-dom
// Riquadro aggiornamenti: scaricare e installare partono solo da un clic.
import { describe, expect, it } from 'vitest'
import { UpdateCard } from '../../src/renderer/src/views/UpdateCard'
import type { UpdateStatus } from '../../src/shared/types'
import { button, buttons, click, fakeApi, mount } from './helpers'

const url = 'https://example.invalid/release'

async function card(patch: Partial<UpdateStatus>, installer = true) {
  const { api } = fakeApi()
  await mount(<UpdateCard mac={false} updates={{ state: 'idle', release: { tag: 'v9.9.9', url, ...(installer ? { installer: true } : {}) }, ...patch }} />)
  expect(api.downloadUpdate).not.toHaveBeenCalled()
  expect(api.installUpdate).not.toHaveBeenCalled()
  expect(document.querySelector('a')!.getAttribute('href')).toBe(url)
  return api
}

describe('riquadro aggiornamenti', () => {
  it('scarica solo con il clic', async () => {
    const api = await card({})
    await click(button('Scarica'))
    expect(api.downloadUpdate).toHaveBeenCalledOnce()
    expect(api.installUpdate).not.toHaveBeenCalled()
  })

  it('scaricato, installa solo con il clic', async () => {
    const api = await card({ download: { state: 'ready' } })
    await click(button('Riavvia e aggiorna'))
    expect(api.installUpdate).toHaveBeenCalledOnce()
  })

  it('senza installer resta solo il link', async () => {
    await card({}, false)
    expect(buttons(/./)).toEqual([])
    expect(document.querySelector('a')!.textContent).toContain('Scarica da GitHub')
  })
})
