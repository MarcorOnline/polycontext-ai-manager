import { z } from 'zod'
import type { UpdateStatus } from '@shared/types'

const repo = 'MarcorOnline/polycontext-ai-manager'
const day = 24 * 60 * 60 * 1000
// Il workflow di release pubblica un tag vX.Y.Z solo dopo aver creato entrambi gli installer.
const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const stableRelease = z.object({
  draft: z.literal(false),
  prerelease: z.literal(false),
  tag_name: z.string().max(64).startsWith('v').refine((tag) => version.test(tag.slice(1)))
})

async function latestRelease(current: string): Promise<UpdateStatus> {
  const response = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'PolyContext' },
    redirect: 'error',
    signal: AbortSignal.timeout(10_000)
  })
  if (!response.ok || !version.test(current)) return { state: 'error' }
  const { tag_name: tag } = stableRelease.parse(await response.json())
  const installed = current.split('.').map(BigInt)
  const latest = tag.slice(1).split('.').map(BigInt)
  for (const [i, part] of latest.entries()) {
    if (part < installed[i]) break
    if (part > installed[i]) return { state: 'available', release: { tag, url: `https://github.com/${repo}/releases/tag/${tag}` } }
  }
  return { state: 'current' }
}

/** Un solo controllo per tutta l'app, anche con la finestra chiusa nella tray. */
export class UpdateChecker {
  private timer?: NodeJS.Timeout
  private status: UpdateStatus = { state: 'idle' }

  constructor(private current: string, private changed: (status: UpdateStatus) => void) {}

  get(): UpdateStatus {
    return this.status
  }

  setAutomatic(enabled: boolean): void {
    if (enabled === !!this.timer) return
    if (enabled) {
      this.timer = setInterval(() => void this.check(), day)
      void this.check()
    } else {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  async check(): Promise<void> {
    if (this.status.state === 'checking') return
    const { release } = this.status
    this.status = { state: 'checking', release }
    this.changed(this.status)
    const result = await latestRelease(this.current).catch(() => ({ state: 'error' as const }))
    this.status = result.state === 'error' ? { state: 'error', release } : result
    this.changed(this.status)
  }
}
