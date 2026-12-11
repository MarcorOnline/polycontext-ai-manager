import { promises as fs } from 'node:fs'
import path from 'node:path'

/**
 * File tracciati da git, letti da .git/index senza avviare git (lo scanner non avvia processi).
 * Formati 2, 3 e 4 (percorsi compressi). Serve a dire se una skill di progetto è versionata:
 * toglierla dal repo è allora una modifica da committare, che arriva anche ai colleghi.
 */

interface Cached {
  stamp: string
  paths: string[]
}
const cache = new Map<string, Cached>()

/** Cartella git del worktree che contiene p (quella con l'index), e la radice del worktree. */
async function gitDirOf(p: string): Promise<{ gitDir: string; top: string } | undefined> {
  let cur = path.resolve(p)
  for (;;) {
    const dotgit = path.join(cur, '.git')
    const st = await fs.lstat(dotgit).catch(() => undefined)
    if (st?.isDirectory()) return { gitDir: dotgit, top: cur }
    if (st?.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(await fs.readFile(dotgit, 'utf8').catch(() => ''))
      return m ? { gitDir: path.resolve(cur, m[1].trim()), top: cur } : undefined
    }
    const up = path.dirname(cur)
    if (up === cur) return undefined
    cur = up
  }
}

/** Percorsi dell'index (con le barre in avanti, relativi alla radice del worktree), ordinati come li scrive git. */
export function parseIndex(buf: Buffer): string[] {
  if (buf.length < 12 || buf.toString('latin1', 0, 4) !== 'DIRC') throw new Error('index git non valido')
  const version = buf.readUInt32BE(4)
  if (version < 2 || version > 4) throw new Error(`index git versione ${version} non supportata`)
  const count = buf.readUInt32BE(8)
  const out: string[] = []
  let off = 12
  let prev = ''
  for (let n = 0; n < count; n++) {
    const start = off
    const flags = buf.readUInt16BE(start + 60)
    off = start + 62
    if (version >= 3 && flags & 0x4000) off += 2
    let name: string
    if (version === 4) {
      // Numero di byte da togliere dalla fine del percorso precedente (intero a lunghezza variabile di git), poi il suffisso.
      let c = buf[off++]
      let strip = c & 127
      while (c & 128) {
        c = buf[off++]
        strip = ((strip + 1) << 7) | (c & 127)
      }
      const end = buf.indexOf(0, off)
      name = Buffer.concat([Buffer.from(prev, 'utf8').subarray(0, Math.max(0, Buffer.byteLength(prev) - strip)), buf.subarray(off, end)]).toString('utf8')
      off = end + 1
    } else {
      const end = buf.indexOf(0, off)
      name = buf.toString('utf8', off, end)
      // Voce allineata a 8 byte, con almeno un NUL finale.
      off = start + Math.ceil((end - start + 1) / 8) * 8
    }
    out.push(name)
    prev = name
  }
  return out
}

async function trackedPaths(gitDir: string): Promise<string[]> {
  const file = path.join(gitDir, 'index')
  const st = await fs.stat(file).catch(() => undefined)
  if (!st) return []
  const stamp = `${st.mtimeMs}:${st.size}`
  const hit = cache.get(file)
  if (hit?.stamp === stamp) return hit.paths
  let paths: string[]
  try {
    paths = parseIndex(await fs.readFile(file))
  } catch {
    paths = []
  }
  cache.set(file, { stamp, paths })
  return paths
}

/** true se git traccia almeno un file dentro p (cartella) o p stesso (file). */
export async function isTracked(p: string): Promise<boolean> {
  const g = await gitDirOf(path.dirname(path.resolve(p)))
  if (!g) return false
  const rel = path.relative(g.top, path.resolve(p)).split(path.sep).join('/')
  if (!rel || rel.startsWith('..')) return false
  const paths = await trackedPaths(g.gitDir)
  const low = process.platform === 'win32'
  const want = low ? rel.toLowerCase() : rel
  return paths.some((x) => {
    const y = low ? x.toLowerCase() : x
    return y === want || y.startsWith(want + '/')
  })
}
