import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tr } from '@shared/i18n'
import type { LinkMode } from '@shared/types'
import { normalize } from '../core/fsutil'

export type Occupant =
  | { kind: 'missing' }
  | { kind: 'link'; target: string; broken: boolean }
  | { kind: 'dir' }
  | { kind: 'file' }

/** Destinazione assoluta di un link. Le junction Windows possono arrivare con il prefisso \\?\. */
export async function readLinkAbs(p: string): Promise<string> {
  const raw = (await fs.readlink(p)).replace(/^\\\\\?\\/, '')
  return path.resolve(path.dirname(p), raw)
}

export async function inspect(p: string): Promise<Occupant> {
  let st
  try {
    st = await fs.lstat(p)
  } catch {
    return { kind: 'missing' }
  }
  if (st.isSymbolicLink()) {
    const target = await readLinkAbs(p).catch(() => '')
    const broken = await fs.stat(p).then(
      () => false,
      () => true
    )
    return { kind: 'link', target, broken }
  }
  return st.isDirectory() ? { kind: 'dir' } : { kind: 'file' }
}

export function samePath(a: string, b: string): boolean {
  return normalize(a) === normalize(b)
}

/** Vero se `p` (link, junction o hardlink) porta allo stesso oggetto di `ssot`. */
export async function pointsTo(p: string, ssot: string): Promise<boolean> {
  try {
    if (samePath(await fs.realpath(p), await fs.realpath(ssot))) return true
    const [a, b] = await Promise.all([fs.stat(p, { bigint: true }), fs.stat(ssot, { bigint: true })])
    return a.isFile() && a.ino === b.ino && a.dev === b.dev && a.ino !== 0n
  } catch {
    return false
  }
}

export async function isHardlinkOf(p: string, ssot: string): Promise<boolean> {
  try {
    const [a, b] = await Promise.all([fs.lstat(p, { bigint: true }), fs.stat(ssot, { bigint: true })])
    return a.isFile() && a.ino === b.ino && a.dev === b.dev && a.ino !== 0n
  } catch {
    return false
  }
}

/**
 * Rimuove solo il link, mai il contenuto a cui punta.
 * Su Windows le junction sono cartelle reparse: unlink le gestisce tramite libuv, rmdir come ripiego.
 */
export async function removeLink(p: string): Promise<void> {
  const st = await fs.lstat(p)
  if (!st.isSymbolicLink()) throw new Error(tr(`non è un link: ${p}`, `not a link: ${p}`))
  try {
    await fs.unlink(p)
  } catch {
    await fs.rmdir(p)
  }
}

/** Collegamento a cartella: junction su Windows (nessun privilegio), symlink assoluto altrove, copia come ultima risorsa. */
export async function linkDir(src: string, dst: string): Promise<LinkMode> {
  await fs.mkdir(path.dirname(dst), { recursive: true })
  try {
    if (process.platform === 'win32') {
      await fs.symlink(src, dst, 'junction')
      return 'junction'
    }
    await fs.symlink(src, dst, 'dir')
    return 'symlink'
  } catch {
    await fs.cp(src, dst, { recursive: true, verbatimSymlinks: true })
    return 'copy'
  }
}

/** Collegamento a file: symlink se consentito, poi hardlink (stesso volume), poi copia. */
export async function linkFile(src: string, dst: string): Promise<LinkMode> {
  await fs.mkdir(path.dirname(dst), { recursive: true })
  try {
    await fs.symlink(src, dst, 'file')
    return 'symlink'
  } catch {
    // Windows senza Modalità sviluppatore: EPERM
  }
  try {
    await fs.link(src, dst)
    return 'hardlink'
  } catch {
    // volumi diversi: EXDEV
  }
  await fs.copyFile(src, dst)
  return 'copy'
}

let fileLinkProbe: Promise<LinkMode> | undefined
/** Modalità effettiva dei collegamenti a file su questa macchina (prova una volta in una cartella temporanea). */
export function probeFileLinkMode(): Promise<LinkMode> {
  fileLinkProbe ??= (async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-probe-'))
    try {
      const src = path.join(dir, 'a.txt')
      await fs.writeFile(src, 'x')
      return await linkFile(src, path.join(dir, 'b.txt'))
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })()
  return fileLinkProbe
}

/** Sposta file o cartella. Fra volumi diversi copia e poi elimina l'originale (mai un link). */
export async function move(src: string, dst: string): Promise<void> {
  await fs.mkdir(path.dirname(dst), { recursive: true })
  try {
    await fs.rename(src, dst)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e
    await fs.cp(src, dst, { recursive: true, verbatimSymlinks: true })
    await fs.rm(src, { recursive: true, force: true })
  }
}

export async function copyItem(src: string, dst: string): Promise<void> {
  await fs.mkdir(path.dirname(dst), { recursive: true })
  const st = await fs.stat(src)
  if (st.isDirectory()) await fs.cp(src, dst, { recursive: true, verbatimSymlinks: true, force: true })
  else await fs.copyFile(src, dst)
}

// ---------------- Hash del contenuto (byte esatti) ----------------

const HASH_SKIP = new Set(['.git', 'node_modules', '__pycache__', '.DS_Store', 'Thumbs.db'])
const hashCache = new Map<string, { sig: string; hash: string }>()

interface Entry {
  rel: string
  full: string
  link?: string
  size: number
  mtime: number
}

async function walk(root: string, rel = '', out: Entry[] = []): Promise<Entry[]> {
  const ents = await fs.readdir(path.join(root, rel), { withFileTypes: true })
  ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  for (const e of ents) {
    if (HASH_SKIP.has(e.name)) continue
    const r = rel ? `${rel}/${e.name}` : e.name
    const full = path.join(root, r)
    if (e.isSymbolicLink()) out.push({ rel: r, full, link: await fs.readlink(full).catch(() => '?'), size: 0, mtime: 0 })
    else if (e.isDirectory()) await walk(root, r, out)
    else if (e.isFile()) {
      const st = await fs.stat(full)
      out.push({ rel: r, full, size: st.size, mtime: st.mtimeMs })
    }
  }
  return out
}

/** Hash di cartella (percorsi relativi + byte). Ricalcolato solo se cambia la firma dimensione/mtime. */
export async function dirHash(dir: string): Promise<string> {
  const entries = await walk(dir)
  const sig = entries.map((e) => `${e.rel}|${e.size}|${e.mtime}|${e.link ?? ''}`).join('\n')
  const key = normalize(dir)
  const hit = hashCache.get(key)
  if (hit && hit.sig === sig) return hit.hash
  const h = createHash('sha256')
  for (const e of entries) {
    h.update(`${e.rel}\0`)
    if (e.link !== undefined) h.update(`link:${e.link}\0`)
    else h.update(await fs.readFile(e.full))
    h.update('\0')
  }
  const hash = h.digest('hex')
  hashCache.set(key, { sig, hash })
  return hash
}

export async function fileHash(p: string): Promise<string> {
  return createHash('sha256').update(await fs.readFile(p)).digest('hex')
}

/** Hash di file o cartella; '' se il percorso non esiste. */
export async function itemHash(p: string): Promise<string> {
  try {
    const st = await fs.stat(p)
    return st.isDirectory() ? await dirHash(p) : await fileHash(p)
  } catch {
    return ''
  }
}

/** Impronta per verificare, al momento di applicare, che nulla sia cambiato dopo l'anteprima. */
export async function fingerprint(p: string): Promise<string> {
  const o = await inspect(p)
  if (o.kind === 'missing') return 'missing'
  if (o.kind === 'link') return `link:${normalize(o.target)}:${o.broken}`
  return `${o.kind}:${await itemHash(p)}`
}
