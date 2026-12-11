import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

export async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

export async function isDir(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory()
  } catch {
    return false
  }
}

export async function readText(p: string): Promise<string | undefined> {
  try {
    return await fs.readFile(p, 'utf8')
  } catch {
    return undefined
  }
}

export async function readJson<T = unknown>(p: string): Promise<T | undefined> {
  const t = await readText(p)
  if (t === undefined) return undefined
  try {
    return JSON.parse(t.replace(/^﻿/, '')) as T
  } catch {
    return undefined
  }
}

/** Junction e symlink: su Windows Node li riporta entrambi come symbolic link in lstat. */
export async function isLink(p: string): Promise<boolean> {
  try {
    return (await fs.lstat(p)).isSymbolicLink()
  } catch {
    return false
  }
}

export async function realPath(p: string): Promise<string> {
  try {
    return await fs.realpath(p)
  } catch {
    return p
  }
}

/** True se `p` o una cartella sopra di lui è un link (es. ~/.claude/skills/x dentro una junction). */
export async function linkInfo(p: string): Promise<{ real: string; linked: boolean }> {
  const real = await realPath(p)
  return { real, linked: normalize(real) !== normalize(path.resolve(p)) }
}

export function normalize(p: string): string {
  const r = path.resolve(p)
  return process.platform === 'win32' ? r.toLowerCase() : r
}

export async function listDirs(p: string): Promise<string[]> {
  try {
    const ents = await fs.readdir(p, { withFileTypes: true })
    // isSymbolicLink copre junction e symlink a cartelle: le includiamo e verifichiamo che puntino a una cartella.
    const out: string[] = []
    for (const e of ents) {
      const full = path.join(p, e.name)
      if (e.isDirectory() || (e.isSymbolicLink() && (await isDir(full)))) out.push(full)
    }
    return out
  } catch {
    return []
  }
}

export function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex')
}

/** JSON con chiavi ordinate: hash stabile indipendente dall'ordine. */
export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(v)
}

/** Fine riga normalizzati: CRLF vs LF non deve risultare "divergente". */
export function contentHash(text: string): string {
  return sha256(text.replace(/\r\n/g, '\n').trim())
}

export function expandHome(p: string, home: string): string {
  if (p === '~') return home
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(home, p.slice(2))
  return p
}
