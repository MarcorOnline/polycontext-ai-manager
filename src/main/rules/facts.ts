import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { RuleWhen } from '@shared/types'
import { exists } from '../core/fsutil'
import { globRe, hasWildcard } from './rules'
import { tr } from '@shared/i18n'

/** Profondità massima per files con * ed extensions: abbastanza per src/<area>/<file>, senza attraversare i progetti interi. */
const MAX_DEPTH = 4
const MAX_ENTRIES = 20_000
const MAX_TEXT = 256 * 1024
/** Dove si cercano le parole chiave: istruzioni e manifest dei pacchetti, non il codice. */
const KEYWORD_FILES = ['README.md', 'AGENTS.md', 'CLAUDE.md', 'package.json', 'composer.json', 'pyproject.toml', 'Cargo.toml', 'go.mod']

/**
 * Fatti di un repo per le condizioni delle regole. Una visita della cartella per repo, condivisa fra le regole,
 * rifatta a ogni scansione (la cache vive quanto l'inventario). Non segue link e junction.
 */
export class RepoFacts {
  private walks = new Map<string, Promise<string[]>>()
  private texts = new Map<string, Promise<{ file: string; text: string }[]>>()

  constructor(private excludeDirs: string[]) {}

  /** Descrizione di ciò che soddisfa la condizione, o undefined se una delle chiavi non è soddisfatta. */
  async evidence(repo: string, w: RuleWhen): Promise<string | undefined> {
    const found: string[] = []
    if (w.path) {
      const p = repo.replace(/\\/g, '/')
      const hit = w.path.find((g) => globRe(g).test(p))
      if (!hit) return undefined
      found.push(tr(`percorso ${hit}`, `path ${hit}`))
    }
    if (w.files) {
      let hit: string | undefined
      for (const g of w.files) {
        if (!hasWildcard(g)) {
          if (await exists(path.join(repo, g))) hit = g
        } else {
          const re = globRe(g)
          hit = (await this.walk(repo)).find((f) => re.test(f))
        }
        if (hit) break
      }
      if (!hit) return undefined
      found.push(tr(`c'è ${hit}`, `has ${hit}`))
    }
    if (w.extensions) {
      const files = await this.walk(repo)
      const hit = w.extensions.find((e) => files.some((f) => f.toLowerCase().endsWith(`.${e}`)))
      if (!hit) return undefined
      found.push(tr(`file .${hit}`, `.${hit} files`))
    }
    if (w.keywords) {
      const texts = await this.read(repo)
      let hit: string | undefined
      for (const k of w.keywords) {
        const t = texts.find((x) => x.text.includes(k.toLowerCase()))
        if (t) {
          hit = `"${k}" in ${t.file}`
          break
        }
      }
      if (!hit) return undefined
      found.push(hit)
    }
    return found.join(', ')
  }

  private walk(repo: string): Promise<string[]> {
    const k = repo.toLowerCase()
    let p = this.walks.get(k)
    if (!p) {
      p = walkFiles(repo, new Set(this.excludeDirs.map((d) => d.toLowerCase())))
      this.walks.set(k, p)
    }
    return p
  }

  private read(repo: string): Promise<{ file: string; text: string }[]> {
    const k = repo.toLowerCase()
    let p = this.texts.get(k)
    if (!p) {
      p = (async () => {
        const out: { file: string; text: string }[] = []
        for (const f of KEYWORD_FILES) {
          try {
            const full = path.join(repo, f)
            const st = await fs.stat(full)
            if (!st.isFile() || st.size > MAX_TEXT) continue
            out.push({ file: f, text: (await fs.readFile(full, 'utf8')).toLowerCase() })
          } catch {
            // assente
          }
        }
        return out
      })()
      this.texts.set(k, p)
    }
    return p
  }
}

/** Percorsi relativi (con /) dei file fino a MAX_DEPTH, cartelle escluse come lo scanner, senza seguire i link. */
async function walkFiles(root: string, exclude: Set<string>): Promise<string[]> {
  const out: string[] = []
  let level: string[] = ['']
  for (let depth = 1; depth <= MAX_DEPTH && level.length && out.length < MAX_ENTRIES; depth++) {
    const next: string[] = []
    for (const rel of level) {
      let ents: import('node:fs').Dirent[]
      try {
        ents = await fs.readdir(path.join(root, rel), { withFileTypes: true })
      } catch {
        continue
      }
      for (const e of ents) {
        const r = rel ? `${rel}/${e.name}` : e.name
        if (e.isFile()) out.push(r)
        else if (e.isDirectory() && !exclude.has(e.name.toLowerCase())) next.push(r)
        if (out.length >= MAX_ENTRIES) break
      }
    }
    level = next
  }
  return out
}
