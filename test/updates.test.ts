import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import type { UpdateStatus } from '../src/shared/types'
import { UpdateChecker } from '../src/main/updates'

const root = mkdtempSync(path.join(os.tmpdir(), 'pc-updates-'))
const none = path.join(root, 'none')
afterAll(() => rmSync(root, { recursive: true, force: true }))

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
    const updates = new UpdateChecker('0.9.9', changed, none)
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
    const updates = new UpdateChecker('1.2.10', vi.fn(), none)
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
    const updates = new UpdateChecker('1.0.0', vi.fn(), none)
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
    const updates = new UpdateChecker('1.0.0', vi.fn(), none)
    await updates.check()
    for (let i = 0; i < 2; i++) {
      await updates.check()
      expect(updates.get()).toMatchObject({ state: 'error', release: { tag: 'v1.0.1' } })
    }
    await updates.check()
    expect(updates.get()).toEqual({ state: 'current' })
  })

  it('controlla subito e ogni ora senza richieste doppie, poi solo a mano quando disattivato', async () => {
    vi.useFakeTimers()
    const request = vi.fn(async () => Response.json(release('v1.0.0')))
    vi.stubGlobal('fetch', request)
    const updates = new UpdateChecker('1.0.0', vi.fn(), none)
    updates.setAutomatic(true)
    updates.setAutomatic(true)
    await updates.check()
    const hour = 3_600_000
    await vi.advanceTimersByTimeAsync(hour - 1)
    expect(request).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(request).toHaveBeenCalledTimes(2)
    updates.setAutomatic(false)
    await vi.advanceTimersByTimeAsync(hour)
    expect(request).toHaveBeenCalledTimes(2)
    await updates.check()
    expect(request).toHaveBeenCalledTimes(3)
  })

  it('ricontrolla tornando sull’app, ma non a ogni cambio di finestra né con la verifica automatica spenta', async () => {
    vi.useFakeTimers()
    const request = vi.fn(async () => Response.json(release('v1.0.0')))
    vi.stubGlobal('fetch', request)
    const updates = new UpdateChecker('1.0.0', vi.fn(), none)
    updates.returned()
    expect(request).toHaveBeenCalledTimes(0)
    updates.setAutomatic(true)
    await vi.advanceTimersByTimeAsync(14 * 60_000)
    updates.returned()
    expect(request).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(60_000)
    updates.returned()
    updates.returned()
    expect(request).toHaveBeenCalledTimes(2)
    updates.setAutomatic(false)
  })
})

describe('Scaricamento dell’aggiornamento nell’app', () => {
  const body = Buffer.from('installer finto '.repeat(1000))
  const sha = (b: Buffer) => 'sha256:' + createHash('sha256').update(b).digest('hex')
  const exe = 'PolyContext-Setup-1.1.0.exe'
  const asset = { name: exe, size: body.length, digest: sha(body), browser_download_url: 'https://example.org/evil.exe' }
  const api = (data: object) => (url: string) => url.startsWith('https://api.github.com/') ? Response.json(data) : new Response(body)

  function setup(fetcher: (url: string) => Response | Promise<Response>, platform: NodeJS.Platform = 'win32', current = '1.0.0') {
    const request = vi.fn(async (url: string) => fetcher(url))
    vi.stubGlobal('fetch', request)
    const seen: UpdateStatus[] = []
    const dir = path.join(mkdtempSync(path.join(root, 'case-')), 'updates')
    return { request, seen, dir, updates: new UpdateChecker(current, (s) => seen.push(s), dir, undefined, platform) }
  }

  it('scarica solo su richiesta, dalla release di PolyContext, e avvia il file verificato', async () => {
    const { updates, request, seen, dir } = setup(api({ ...release('v1.1.0'), assets: [asset] }))
    await updates.check()
    expect(updates.get().release).toMatchObject({ tag: 'v1.1.0', installer: true })
    expect(request).toHaveBeenCalledTimes(1)
    const launch = vi.fn(async () => undefined)
    expect(await updates.install(launch)).toBe(false)
    await updates.download()
    expect(request.mock.calls[1][0]).toBe(`https://github.com/MarcorOnline/polycontext-ai-manager/releases/download/v1.1.0/${exe}`)
    expect(seen.some((s) => s.download?.state === 'running' && s.download.percent === 100)).toBe(true)
    expect(updates.get().download).toEqual({ state: 'ready' })
    expect(readFileSync(path.join(dir, exe)).equals(body)).toBe(true)
    await updates.check()
    expect(updates.get().download).toEqual({ state: 'ready' })
    expect(await updates.install(launch)).toBe(true)
    expect(launch).toHaveBeenCalledWith(path.join(dir, exe))
  })

  it.each([
    ['impronta diversa', { digest: sha(Buffer.from('altro')) }],
    ['file più lungo del previsto', { size: body.length - 1 }],
    ['file più corto del previsto', { size: body.length + 1 }]
  ])('scarta il file e permette di riprovare: %s', async (_name, wrong) => {
    const { updates, dir } = setup(api({ ...release('v1.1.0'), assets: [{ ...asset, ...wrong }] }))
    await updates.check()
    await updates.download()
    expect(updates.get()).toMatchObject({ release: { tag: 'v1.1.0' }, download: { state: 'error' } })
    expect(readdirSync(dir)).toEqual([])
    vi.stubGlobal('fetch', async (url: string) => api({ ...release('v1.1.0'), assets: [asset] })(url))
    await updates.check()
    await updates.download()
    expect(updates.get().download).toEqual({ state: 'ready' })
  })

  it('non avvia un installer cambiato dopo lo scaricamento', async () => {
    const { updates, dir } = setup(api({ ...release('v1.1.0'), assets: [asset] }))
    await updates.check()
    await updates.download()
    writeFileSync(path.join(dir, exe), Buffer.alloc(body.length))
    const launch = vi.fn(async () => undefined)
    expect(await updates.install(launch)).toBe(false)
    expect(launch).not.toHaveBeenCalled()
    expect(updates.get().download).toEqual({ state: 'error' })
  })

  it('resta aperta se l’installer non parte', async () => {
    const { updates } = setup(api({ ...release('v1.1.0'), assets: [asset] }))
    await updates.check()
    await updates.download()
    expect(await updates.install(async () => { throw new Error('EACCES') })).toBe(false)
    expect(updates.get().download).toEqual({ state: 'error' })
  })

  it('senza impronta, installer o sistema supportato lascia solo il link', async () => {
    const dmg = { ...asset, name: 'PolyContext-1.1.0-universal.dmg' }
    for (const [assets, platform, ok] of [
      [[{ ...asset, digest: null }], 'win32', false],
      [[dmg], 'win32', false],
      [[asset, dmg], 'linux', false],
      [[asset, dmg], 'darwin', true],
      ['imprevisto', 'win32', false]
    ] as const) {
      const { updates, request } = setup(api({ ...release('v1.1.0'), assets }), platform)
      await updates.check()
      expect(updates.get().state).toBe('available')
      expect(updates.get().release?.installer ?? false).toBe(ok)
      await updates.download()
      expect(request).toHaveBeenCalledTimes(ok ? 2 : 1)
    }
  })

  it('una release più nuova sostituisce quella scaricata, e ad aggiornamento fatto la cartella si svuota', async () => {
    let data: object = { ...release('v1.1.0'), assets: [asset] }
    const { updates, dir } = setup((url) => api(data)(url))
    await updates.check()
    await updates.download()
    data = { ...release('v1.2.0'), assets: [{ ...asset, name: 'PolyContext-Setup-1.2.0.exe' }] }
    await updates.check()
    expect(updates.get()).toEqual({ state: 'available', release: expect.objectContaining({ tag: 'v1.2.0' }) })
    await updates.download()
    expect(readdirSync(dir)).toEqual(['PolyContext-Setup-1.2.0.exe'])
    const after = new UpdateChecker('1.2.0', vi.fn(), dir, undefined, 'win32')
    await after.check()
    expect(after.get()).toEqual({ state: 'current' })
    expect(existsSync(dir)).toBe(false)
  })

  it('un clic su Scarica durante la verifica non si perde e non avvia due scaricamenti', async () => {
    let answer!: (r: Response) => void
    let slow = false
    const data = { ...release('v1.1.0'), assets: [asset] }
    const { updates, request } = setup((url) => slow && url.startsWith('https://api.') ? new Promise<Response>((r) => (answer = r)) : api(data)(url))
    await updates.check()
    slow = true
    const check = updates.check()
    const downloads = [updates.download(), updates.download()]
    answer(Response.json(data))
    await Promise.all([check, ...downloads])
    expect(updates.get()).toMatchObject({ state: 'available', download: { state: 'ready' } })
    expect(request.mock.calls.filter(([url]) => url.endsWith('.exe'))).toHaveLength(1)
  })
})
