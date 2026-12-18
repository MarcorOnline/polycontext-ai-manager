import { afterEach, describe, expect, it, vi } from 'vitest'
import { UpdateChecker } from '../src/main/updates'

const release = (tag_name: string) => ({ tag_name, draft: false, prerelease: false })

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Verifica aggiornamenti di PolyContext', () => {
  it('legge solo la release pubblica e costruisce il link dal tag, ignorando URL esterni', async () => {
    const request = vi.fn().mockResolvedValue(Response.json({ ...release('v0.10.0'), html_url: 'https://example.org' }))
    vi.stubGlobal('fetch', request)
    const changed = vi.fn()
    const updates = new UpdateChecker('0.9.9', changed)
    await updates.check()
    expect(request).toHaveBeenCalledWith('https://api.github.com/repos/MarcorOnline/polycontext-ai-manager/releases/latest', {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'PolyContext' },
      redirect: 'error',
      signal: expect.any(AbortSignal)
    })
    expect(changed).toHaveBeenNthCalledWith(1, { state: 'checking' })
    expect(updates.get()).toEqual({
      state: 'available',
      release: { tag: 'v0.10.0', url: 'https://github.com/MarcorOnline/polycontext-ai-manager/releases/tag/v0.10.0' }
    })
  })

  it.each(['v1.2.10', 'v1.2.9', 'v1.1.99', 'v0.99.99'])('non suggerisce di installare %s sulla 1.2.10', async (tag) => {
    vi.stubGlobal('fetch', async () => Response.json(release(tag)))
    const updates = new UpdateChecker('1.2.10', vi.fn())
    await updates.check()
    expect(updates.get()).toEqual({ state: 'current' })
  })

  it.each([
    { ...release('v2.0.0'), draft: true },
    { ...release('v2.0.0'), prerelease: true },
    release('v2.0.0-beta.1'),
    release('v2.0.0/../../other'),
    {}
  ])('scarta una risposta inattesa senza indicare che l’app è aggiornata (%j)', async (data) => {
    vi.stubGlobal('fetch', async () => Response.json(data))
    const updates = new UpdateChecker('1.0.0', vi.fn())
    await updates.check()
    expect(updates.get().state).toBe('error')
    expect(updates.get().release).toBeUndefined()
  })

  it('conserva l’avviso in caso di timeout o limite di richieste e lo rimuove se la release viene ritirata', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json(release('v1.0.1')))
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(Response.json(release('v1.0.0'))))
    const updates = new UpdateChecker('1.0.0', vi.fn())
    await updates.check()
    for (let i = 0; i < 2; i++) {
      await updates.check()
      expect(updates.get()).toMatchObject({ state: 'error', release: { tag: 'v1.0.1' } })
    }
    await updates.check()
    expect(updates.get()).toEqual({ state: 'current' })
  })

  it('controlla subito e ogni 24 ore senza richieste doppie, poi solo a mano quando disattivato', async () => {
    vi.useFakeTimers()
    const request = vi.fn(async () => Response.json(release('v1.0.0')))
    vi.stubGlobal('fetch', request)
    const updates = new UpdateChecker('1.0.0', vi.fn())
    updates.setAutomatic(true)
    updates.setAutomatic(true)
    await updates.check()
    const day = 86_400_000
    await vi.advanceTimersByTimeAsync(day - 1)
    expect(request).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(request).toHaveBeenCalledTimes(2)
    updates.setAutomatic(false)
    await vi.advanceTimersByTimeAsync(day)
    expect(request).toHaveBeenCalledTimes(2)
    await updates.check()
    expect(request).toHaveBeenCalledTimes(3)
  })
})
