import { promises as fs } from 'node:fs'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { tr } from '@shared/i18n'

/**
 * Estrazione di un archivio .tar.gz scaricato (codice di terzi): solo file e cartelle normali,
 * niente link, niente percorsi assoluti o con "..", limiti su numero di file e dimensione.
 * Il primo livello (es. "repo-HEAD/" negli archivi di GitHub) si toglie.
 */

export interface TarLimits {
  maxFiles: number
  maxBytes: number
}

export interface TarResult {
  files: number
  bytes: number
  /** Commit dell'archivio di GitHub (intestazione pax globale "comment"). */
  commit?: string
  /** Voci saltate: link, tipi speciali, percorsi non validi. */
  skipped: string[]
}

const DEFAULT_LIMITS: TarLimits = { maxFiles: 5000, maxBytes: 60 * 1024 * 1024 }

function str(buf: Buffer, start: number, len: number): string {
  const end = buf.indexOf(0, start)
  return buf.toString('utf8', start, end >= 0 && end < start + len ? end : start + len)
}

function octal(buf: Buffer, start: number, len: number): number {
  const s = str(buf, start, len).trim()
  return s ? parseInt(s, 8) : 0
}

/** Le voci "chiave=valore" di un'intestazione pax. */
function pax(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {}
  let i = 0
  while (i < data.length) {
    const sp = data.indexOf(0x20, i)
    if (sp < 0) break
    const len = parseInt(data.toString('utf8', i, sp), 10)
    if (!len || len <= 0) break
    const rec = data.toString('utf8', sp + 1, i + len - 1)
    const eq = rec.indexOf('=')
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1)
    i += len
  }
  return out
}

/** Percorso relativo sicuro, senza il primo livello; undefined se va scartato. */
export function safeRel(name: string): string | undefined {
  const parts = name.replace(/\\/g, '/').split('/').filter((p) => p && p !== '.')
  if (parts.length < 2) return undefined
  const rest = parts.slice(1)
  if (rest.some((p) => p === '..' || /^[a-zA-Z]:$/.test(p) || /[<>:"|?*\x00-\x1f]/.test(p))) return undefined
  return rest.join('/')
}

export async function extractTarGz(gz: Buffer, dest: string, limits: TarLimits = DEFAULT_LIMITS): Promise<TarResult> {
  const buf = gunzipSync(gz, { maxOutputLength: limits.maxBytes + 10 * 1024 * 1024 })
  const res: TarResult = { files: 0, bytes: 0, skipped: [] }
  let off = 0
  let longName: string | undefined
  let paxNext: Record<string, string> = {}
  const root = path.resolve(dest)
  await fs.mkdir(root, { recursive: true })
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512)
    if (h.every((b) => b === 0)) break
    const size = octal(h, 124, 12)
    const type = String.fromCharCode(h[156] || 0x30)
    const prefix = str(h, 345, 155)
    let name = str(h, 0, 100)
    if (prefix) name = `${prefix}/${name}`
    const data = buf.subarray(off + 512, off + 512 + size)
    off += 512 + Math.ceil(size / 512) * 512
    if (type === 'g') {
      const g = pax(data)
      if (g.comment && /^[0-9a-f]{40}$/.test(g.comment)) res.commit = g.comment
      continue
    }
    if (type === 'x') {
      paxNext = pax(data)
      continue
    }
    if (type === 'L') {
      longName = data.toString('utf8').replace(/\0+$/, '')
      continue
    }
    const full = paxNext.path ?? longName ?? name
    paxNext = {}
    longName = undefined
    const rel = safeRel(full)
    if (type === '5') {
      if (rel) await fs.mkdir(path.join(root, rel), { recursive: true })
      continue
    }
    if (type !== '0' && type !== '\0' && type !== '7') {
      res.skipped.push(full)
      continue
    }
    if (!rel) {
      if (full.replace(/\\/g, '/').split('/').filter(Boolean).length > 1) res.skipped.push(full)
      continue
    }
    const target = path.resolve(root, rel)
    if (!target.startsWith(root + path.sep)) {
      res.skipped.push(full)
      continue
    }
    res.files++
    res.bytes += size
    if (res.files > limits.maxFiles) throw new Error(tr(`troppi file (oltre ${limits.maxFiles})`, `too many files (over ${limits.maxFiles})`))
    if (res.bytes > limits.maxBytes) throw new Error(tr(`troppo grande (oltre ${Math.round(limits.maxBytes / 1024 / 1024)} MB)`, `too large (over ${Math.round(limits.maxBytes / 1024 / 1024)} MB)`))
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, data)
  }
  return res
}
