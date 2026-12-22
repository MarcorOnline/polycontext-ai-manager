import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, promises as fs } from 'node:fs'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'
import type { UpdateStatus } from '@shared/types'
import type { Diagnostics } from './core/diagnostics'

const repo = 'MarcorOnline/polycontext-ai-manager'
const hour = 60 * 60 * 1000
/** Tornando sulla finestra si ricontrolla, ma non a ogni cambio di finestra. */
const stale = 15 * 60 * 1000
const stall = 60_000
// Il workflow di release pubblica un tag vX.Y.Z solo dopo aver creato entrambi gli installer.
const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const stableRelease = z.object({
  draft: z.literal(false),
  prerelease: z.literal(false),
  tag_name: z.string().max(64).startsWith('v').refine((tag) => version.test(tag.slice(1))),
  assets: z.array(z.object({ name: z.string(), size: z.number(), digest: z.string().nullish() })).optional().catch(undefined)
})

interface Asset {
  name: string
  url: string
  size: number
  sha256: string
}

/** L'installer di questo sistema. Senza dimensione e impronta pubblicate da GitHub resta solo il link alla release. */
function installerOf(tag: string, assets: z.infer<typeof stableRelease>['assets'], platform: NodeJS.Platform): Asset | undefined {
  const v = tag.slice(1)
  const name = platform === 'win32' ? `PolyContext-Setup-${v}.exe` : platform === 'darwin' ? `PolyContext-${v}-universal.dmg` : undefined
  const found = name && assets?.find((a) => a.name === name)
  const sha256 = found && found.digest?.match(/^sha256:([0-9a-f]{64})$/)?.[1]
  if (!name || !found || !sha256 || !Number.isSafeInteger(found.size) || found.size <= 0) return
  return { name, size: found.size, sha256, url: `https://github.com/${repo}/releases/download/${tag}/${name}` }
}

/** Un solo controllo per tutta l'app, anche con la finestra chiusa nella tray. */
export class UpdateChecker {
  private timer?: NodeJS.Timeout
  private status: UpdateStatus = { state: 'idle' }
  private asset?: Asset
  private checkedAt = 0

  constructor(
    private current: string,
    private changed: (status: UpdateStatus) => void,
    /** Cartella solo per gli installer scaricati: viene svuotata. */
    private dir: string,
    private diagnostics?: Diagnostics,
    private platform: NodeJS.Platform = process.platform
  ) {}

  get(): UpdateStatus {
    return this.status
  }

  setAutomatic(enabled: boolean): void {
    if (enabled === !!this.timer) return
    if (enabled) {
      this.timer = setInterval(() => void this.check(true), hour)
      void this.check(true)
    } else {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  /** L'utente è tornato sull'app: con il PC sospeso il timer resta indietro. */
  returned(): void {
    if (this.timer && Date.now() - this.checkedAt >= stale) void this.check(true)
  }

  async check(automatic = false): Promise<void> {
    if (this.status.state === 'checking' || this.busy()) return
    this.checkedAt = Date.now()
    const { release } = this.status
    this.set({ ...this.status, state: 'checking' })
    const started = Date.now()
    let http: number | undefined
    let error: unknown
    let result: UpdateStatus
    let asset: Asset | undefined
    try {
      const response = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'PolyContext' },
        redirect: 'error',
        signal: AbortSignal.timeout(10_000)
      })
      http = response.status
      ;({ result, asset } = await this.latest(response))
    } catch (e) {
      error = e
      result = { state: 'error' }
    }
    this.diagnostics?.record('updates', result.state === 'error' ? 'error' : result.release ? 'available' : 'ok', {
      automatic, durationMs: Date.now() - started, http, error
    })
    // L'utente ha premuto Scarica o Riavvia durante la verifica: vale la release che ha scelto.
    if (this.busy()) return this.set({ ...this.status, state: 'available' })
    const { download } = this.status
    if (result.state === 'error') return this.set({ ...this.status, state: 'error' })
    this.asset = asset
    const same = download && release?.tag === result.release?.tag
    this.set({ ...result, ...(same && { download }) })
    // Aggiornamento fatto (o release ritirata): l'installer scaricato non serve più. Se è ancora in uso, al prossimo controllo.
    if (result.state === 'current') await fs.rm(this.dir, { recursive: true, force: true }).catch(() => undefined)
  }

  /** Scarica l'installer senza avviarlo. Pronto solo se dimensione e SHA-256 sono quelli pubblicati da GitHub. */
  async download(): Promise<void> {
    const { asset } = this
    const state = this.status.download?.state
    if (!asset || this.busy() || state === 'ready') return
    const file = path.join(this.dir, asset.name)
    const started = Date.now()
    this.progress('running', 0)
    const abort = new AbortController()
    let timer = setTimeout(() => abort.abort(new Error('timeout')), stall)
    try {
      // Già scaricato prima di un riavvio dell'app.
      if (!(await intact(file, asset))) {
        await fs.rm(this.dir, { recursive: true, force: true })
        await fs.mkdir(this.dir, { recursive: true })
        const response = await fetch(asset.url, { headers: { 'User-Agent': 'PolyContext' }, signal: abort.signal })
        if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
        let bytes = 0
        let percent = 0
        const count = new Transform({
          transform: (chunk: Buffer, _enc, done) => {
            clearTimeout(timer)
            timer = setTimeout(() => abort.abort(new Error('timeout')), stall)
            bytes += chunk.length
            if (bytes > asset.size) return done(new Error('invalid size'))
            const p = Math.floor((bytes / asset.size) * 100)
            if (p > percent) this.progress('running', (percent = p))
            done(null, chunk)
          }
        })
        await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), count, createWriteStream(file + '.part'), { signal: abort.signal })
        if (!(await intact(file + '.part', asset))) throw new Error('invalid checksum')
        await fs.rename(file + '.part', file)
      }
      this.progress('ready')
      this.diagnostics?.record('updates', 'ready', { durationMs: Date.now() - started })
    } catch (error) {
      await fs.rm(file + '.part', { force: true }).catch(() => undefined)
      this.failed(error, started)
    } finally {
      clearTimeout(timer)
    }
  }

  /** Avvia l'installer scaricato, ricontrollato in quel momento. Vero se è partito: l'app deve chiudersi. */
  async install(launch: (file: string) => Promise<void>): Promise<boolean> {
    const { asset } = this
    if (!asset || this.status.download?.state !== 'ready') return false
    const started = Date.now()
    const file = path.join(this.dir, asset.name)
    this.progress('installing')
    try {
      if (!(await intact(file, asset))) throw new Error('invalid checksum')
      await launch(file)
      this.diagnostics?.record('updates', 'applied')
      return true
    } catch (error) {
      this.failed(error, started)
      return false
    }
  }

  private async latest(response: Response): Promise<{ result: UpdateStatus; asset?: Asset }> {
    if (!response.ok || !version.test(this.current)) return { result: { state: 'error' } }
    const { tag_name: tag, assets } = stableRelease.parse(await response.json())
    const installed = this.current.split('.').map(BigInt)
    const latest = tag.slice(1).split('.').map(BigInt)
    for (const [i, part] of latest.entries()) {
      if (part < installed[i]) break
      if (part > installed[i]) {
        const asset = installerOf(tag, assets, this.platform)
        const url = `https://github.com/${repo}/releases/tag/${tag}`
        return { asset, result: { state: 'available', release: { tag, url, ...(asset && { installer: true }) } } }
      }
    }
    return { result: { state: 'current' } }
  }

  private busy(): boolean {
    const state = this.status.download?.state
    return state === 'running' || state === 'installing'
  }

  private failed(error: unknown, started: number): void {
    this.diagnostics?.record('updates', 'error', { error, durationMs: Date.now() - started })
    this.progress('error')
  }

  private progress(state: NonNullable<UpdateStatus['download']>['state'], percent?: number): void {
    this.set({ ...this.status, download: { state, ...(percent !== undefined && { percent }) } })
  }

  private set(status: UpdateStatus): void {
    this.status = status
    this.changed(status)
  }
}

async function intact(file: string, asset: Asset): Promise<boolean> {
  const stat = await fs.stat(file).catch(() => undefined)
  if (stat?.size !== asset.size) return false
  const hash = createHash('sha256')
  await pipeline(createReadStream(file), hash)
  return hash.digest('hex') === asset.sha256
}
