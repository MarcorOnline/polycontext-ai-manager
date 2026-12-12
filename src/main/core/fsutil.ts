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

/** JSON con commenti e virgole finali (opencode.jsonc, config.json di Copilot, mcp.json di VS Code). */
export function parseJsonc(text: string): unknown {
  // Due passaggi che saltano le stringhe: via i commenti, poi via le virgole prima di } e ].
  const walk = (src: string, onCode: (i: number, emit: (t: string) => void) => number): string => {
    let out = ''
    const emit = (t: string) => (out += t)
    for (let i = 0; i < src.length; i++) {
      if (src[i] === '"') {
        let j = i + 1
        while (j < src.length && src[j] !== '"') j += src[j] === '\\' ? 2 : 1
        out += src.slice(i, j + 1)
        i = j
      } else i = onCode(i, emit)
    }
    return out
  }
  const src = text.replace(/^\uFEFF/, '')
  const noComments = walk(src, (i, emit) => {
    if (src[i] === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++
      emit('\n')
      return i
    }
    if (src[i] === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2)
      return end < 0 ? src.length : end + 1
    }
    emit(src[i])
    return i
  })
  const clean = walk(noComments, (i, emit) => {
    if (noComments[i] === ',' && /^\s*[}\]]/.test(noComments.slice(i + 1))) return i
    emit(noComments[i])
    return i
  })
  return JSON.parse(clean)
}

export async function readJsonc<T = unknown>(p: string): Promise<T | undefined> {
  const t = await readText(p)
  if (t === undefined) return undefined
  try {
    return parseJsonc(t) as T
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
