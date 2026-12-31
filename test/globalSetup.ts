import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Una cartella temporanea per ogni esecuzione, cancellata alla fine: i test creano molte home
// finte e non tutti le tolgono. I processi dei test ereditano queste variabili.
export default async function () {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-run-'))
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = dir
  return async () => {
    // rm toglie i collegamenti senza seguirli. Un file ancora aperto non fa fallire i test.
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch((e) => {
      console.warn(`Cartella temporanea dei test non cancellata: ${dir} (${e.code})`)
    })
  }
}
