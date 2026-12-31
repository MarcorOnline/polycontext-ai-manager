import { promises as fs } from 'node:fs'
import path from 'node:path'
import { tr } from '@shared/i18n'
import type { ScopeAppId } from '@shared/types'
import { isDir, listDirs, readText } from '../core/fsutil'
import { inspect, samePath } from './fsops'

/**
 * Struttura git di un progetto letta dai file (.git, commondir, worktrees/*\/gitdir): nessun processo avviato.
 * dirs: il progetto e le sue copie nei worktree collegati, che ricevono gli stessi interruttori.
 * I worktree che Orca sta preparando (.orca-preparing/<id>) restano fuori: li sposta appena servono, o li cancella.
 */
export interface GitLayout {
  /** Cartella del progetto nel repo principale (se è stato scelto un worktree, quella corrispondente nel principale). */
  project: string
  isGit: boolean
  /** Radice del worktree principale. */
  root?: string
  /** Cartella git condivisa fra i worktree (contiene info/exclude). */
  commonDir?: string
  /** project seguito dalle cartelle corrispondenti negli altri worktree. */
  dirs: string[]
}

async function findDotGit(dir: string): Promise<string | undefined> {
  let cur = path.resolve(dir)
  for (;;) {
    try {
      await fs.lstat(path.join(cur, '.git'))
      return cur
    } catch {
      const up = path.dirname(cur)
      if (up === cur) return undefined
      cur = up
    }
  }
}

export async function gitLayout(dir: string): Promise<GitLayout> {
  const project = path.resolve(dir)
  const top = await findDotGit(project)
  if (!top) return { project, isGit: false, dirs: [project] }
  const dotgit = path.join(top, '.git')
  let commonDir: string
  if (await isDir(dotgit)) commonDir = dotgit
  else {
    const m = /^gitdir:\s*(.+)$/m.exec((await readText(dotgit)) ?? '')
    if (!m) return { project, isGit: false, dirs: [project] }
    const gitDir = path.resolve(top, m[1].trim())
    const cd = (await readText(path.join(gitDir, 'commondir')))?.trim()
    commonDir = cd ? path.resolve(gitDir, cd) : gitDir
  }
  // Repo non bare: la cartella git condivisa è <principale>/.git. Altrimenti (sottomodulo, bare) si resta su top.
  const root = path.basename(commonDir).toLowerCase() === '.git' ? path.dirname(commonDir) : top
  const rel = path.relative(top, project)
  const main = path.join(root, rel)
  const dirs = [main]
  for (const w of await listDirs(path.join(commonDir, 'worktrees'))) {
    const g = (await readText(path.join(w, 'gitdir')))?.trim()
    if (!g) continue
    const wt = path.dirname(path.resolve(w, g))
    if (path.basename(path.dirname(wt)) === '.orca-preparing') continue
    const d = path.join(wt, rel)
    if (!samePath(d, main) && (await isDir(d))) dirs.push(d)
  }
  return { project: main, isGit: true, root, commonDir, dirs }
}

// ---------------- .git/info/exclude ----------------

const MARK_START = '# >>> PolyContext: collegamenti e file locali, non versionati'
const MARK_END = '# <<< PolyContext'

export interface ExcludeRef {
  file: string
  /** Riga in stile gitignore, relativa alla radice del worktree (es. /.agents/skills/nome). */
  line: string
}

/** Riferimento di esclusione per un percorso dentro un worktree; undefined se il progetto non è un repo git. */
export function excludeRef(layout: GitLayout, worktreeDir: string, p: string): ExcludeRef | undefined {
  if (!layout.commonDir || !layout.root) return undefined
  // Le righe di exclude sono relative alla radice del worktree, che sta sopra worktreeDir come root sta sopra project.
  const top = path.resolve(worktreeDir, path.relative(layout.project, layout.root))
  const fromTop = path.relative(top, p)
  if (!fromTop || fromTop.startsWith('..') || path.isAbsolute(fromTop)) return undefined
  return { file: path.join(layout.commonDir, 'info', 'exclude'), line: '/' + fromTop.split(path.sep).join('/') }
}

/** Aggiunge o toglie una riga nel blocco di PolyContext; le righe scritte da altri non vengono toccate. */
export async function setExcluded(ref: ExcludeRef, on: boolean): Promise<void> {
  const raw = (await readText(ref.file)) ?? ''
  const eol = raw.includes('\r\n') ? '\r\n' : '\n'
  const lines = raw.length ? raw.split(/\r?\n/) : []
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  const start = lines.indexOf(MARK_START)
  const end = start >= 0 ? lines.indexOf(MARK_END, start) : -1
  const block = start >= 0 && end > start ? lines.slice(start + 1, end) : []
  const outside = start >= 0 && end > start ? [...lines.slice(0, start), ...lines.slice(end + 1)] : lines
  let next: string[]
  if (on) {
    if (lines.some((l) => l.trim() === ref.line)) return
    next = [...block, ref.line]
  } else {
    if (!block.includes(ref.line)) return
    next = block.filter((l) => l !== ref.line)
  }
  const out = next.length ? [...outside, ...(outside.length && outside[outside.length - 1].trim() ? [''] : []), MARK_START, ...next.sort(), MARK_END] : outside
  while (out.length && out[out.length - 1].trim() === '') out.pop()
  await fs.mkdir(path.dirname(ref.file), { recursive: true })
  await fs.writeFile(ref.file, out.length ? out.join(eol) + eol : '')
}

// ---------------- Cartelle delle skill nel repo ----------------

/**
 * Cartella in cui va il collegamento di una skill per un'app, dentro un worktree.
 * Con la convenzione .agents/skills e .claude/skills → ../skills, il collegamento finisce in skills/ del repo.
 */
export async function repoSkillDir(dir: string, app: ScopeAppId): Promise<{ dir: string } | { error: string }> {
  const base = path.join(dir, app === 'claude' ? '.claude' : '.agents', 'skills')
  const o = await inspect(base)
  if (o.kind === 'file') return { error: tr(`${base} è un file, non una cartella`, `${base} is a file, not a folder`) }
  if (o.kind !== 'link') return { dir: base }
  if (o.broken) return { error: tr(`${base} è un collegamento rotto`, `${base} is a broken link`) }
  const [real, realDir] = await Promise.all([fs.realpath(base), fs.realpath(dir)])
  const rel = path.relative(realDir, real)
  if (rel.startsWith('..') || path.isAbsolute(rel)) return { error: tr(`${base} punta fuori dal progetto (${real})`, `${base} points outside the project (${real})`) }
  return { dir: path.join(dir, rel) }
}

/** Il progetto di un percorso <progetto>/.agents/skills/<nome>, .claude/skills/<nome> o skills/<nome>. */
export function projectOf(p: string): string | undefined {
  const skills = path.dirname(p)
  if (path.basename(skills) !== 'skills') return undefined
  const up = path.dirname(skills)
  return ['.agents', '.claude', '.opencode'].includes(path.basename(up)) ? path.dirname(up) : up
}

/** Chiave di progetto in ~/.claude.json: Claude Code usa il percorso con le barre in avanti. */
export const claudeProjectKey = (p: string): string => p.replace(/\\/g, '/')
