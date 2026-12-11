import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { McpProfileResult } from '@shared/types'

/** Risultati del profiler indicizzati per hash della configurazione del server. */
export class ProfileCache {
  private data = new Map<string, McpProfileResult>()
  private loaded = false

  constructor(private file: string) {}

  async load(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    try {
      const arr = JSON.parse(await fs.readFile(this.file, 'utf8')) as McpProfileResult[]
      for (const r of arr) this.data.set(r.configHash, r)
    } catch {
      // primo avvio o file corrotto: si riparte vuoti
    }
  }

  get(hash: string): McpProfileResult | undefined {
    return this.data.get(hash)
  }

  all(): McpProfileResult[] {
    return [...this.data.values()]
  }

  async set(r: McpProfileResult): Promise<void> {
    this.data.set(r.configHash, r)
    await fs.mkdir(path.dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp`
    await fs.writeFile(tmp, JSON.stringify(this.all(), null, 1))
    await fs.rename(tmp, this.file)
  }
}
