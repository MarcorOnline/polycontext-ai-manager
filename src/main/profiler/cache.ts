import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { McpProfileResult, McpStartWeight } from '@shared/types'
import { reweigh } from '../core/tokens'
import { listedWeight } from './mcpProfiler'

const start = (w: McpStartWeight | undefined) => w && { claude: reweigh(w.claude), codex: reweigh(w.codex) }

/** La stima per Claude dipende dal fattore delle impostazioni, che può cambiare dopo la misura. */
const rescale = (r: McpProfileResult): McpProfileResult => ({
  ...r, total: reweigh(r.total), tools: r.tools.map((t) => ({ ...t, weight: reweigh(t.weight) })),
  ...(r.listed && { listed: start(r.listed) }), ...(r.instructions && { instructions: start(r.instructions) })
})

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
      // Le misure di prima del 25/12/2026 non hanno l'elenco: si ricava dai nomi. Le istruzioni restano da rimisurare.
      for (const r of arr) this.data.set(r.configHash, r.ok && !r.listed ? { ...r, listed: listedWeight(r.serverName, r.tools) } : r)
    } catch {
      // primo avvio o file corrotto: si riparte vuoti
    }
  }

  get(hash: string): McpProfileResult | undefined {
    const r = this.data.get(hash)
    return r && rescale(r)
  }

  all(): McpProfileResult[] {
    return [...this.data.values()].map(rescale)
  }

  async set(r: McpProfileResult): Promise<void> {
    this.data.set(r.configHash, r)
    await fs.mkdir(path.dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp`
    await fs.writeFile(tmp, JSON.stringify(this.all(), null, 1))
    await fs.rename(tmp, this.file)
  }
}
