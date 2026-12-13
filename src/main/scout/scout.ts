import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { ScoutFetch, ScoutSkill } from '@shared/types'
import { tr } from '@shared/i18n'
import { estimateWeight } from '../core/tokens'
import { parseFrontmatter } from '../scanner/parsers'
import { checkSkill } from './checks'
import { extractTarGz } from './tar'

/**
 * Valutatore di skill: scarica una skill trovata in rete in una cartella di quarantena (userData/scout/<id>/),
 * senza eseguire nulla e senza toccare le cartelle delle skill, e ne prepara i dati per la valutazione.
 * L'installazione passa da un piano (planInstall), come ogni scrittura.
 */

export type ScoutSource =
  | { kind: 'github'; owner: string; repo: string; ref?: string; sub?: string; only?: string }
  | { kind: 'file'; url: string }

/** Un link a una skill: GitHub (repo, cartella, file), raw.githubusercontent, skills.sh, o un SKILL.md qualunque. */
export function parseSource(input: string): ScoutSource {
  let u: URL
  try {
    u = new URL(input.trim())
  } catch {
    // owner/repo scritto a mano
    const m = /^([\w.-]+)\/([\w.-]+)$/.exec(input.trim())
    if (m) return { kind: 'github', owner: m[1], repo: m[2].replace(/\.git$/, '') }
    throw new Error(tr(`"${input}" non è un link valido`, `"${input}" is not a valid link`))
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(tr('Solo link http e https', 'Only http and https links'))
  const parts = u.pathname.split('/').filter(Boolean).map(decodeURIComponent)
  const host = u.hostname.toLowerCase().replace(/^www\./, '')
  if (host === 'github.com' && parts.length >= 2) {
    const [owner, repo, mode, ref, ...rest] = parts
    const base = { kind: 'github' as const, owner, repo: repo.replace(/\.git$/, '') }
    if ((mode === 'tree' || mode === 'blob') && ref) {
      let sub = rest.join('/')
      if (mode === 'blob' && /(^|\/)SKILL\.md$/i.test(sub)) sub = sub.replace(/\/?SKILL\.md$/i, '')
      else if (mode === 'blob') sub = path.posix.dirname(sub) === '.' ? '' : path.posix.dirname(sub)
      return { ...base, ref, ...(sub ? { sub } : {}) }
    }
    return base
  }
  if (host === 'raw.githubusercontent.com' && parts.length >= 4) {
    const [owner, repo, ref, ...rest] = parts
    const sub = path.posix.dirname(rest.join('/'))
    return { kind: 'github', owner, repo, ref, ...(sub && sub !== '.' ? { sub } : {}) }
  }
  // skills.sh/<owner>/<repo>/<skill>: le skill stanno nel repo GitHub con lo stesso nome.
  if (host === 'skills.sh' && parts.length >= 2) return { kind: 'github', owner: parts[0], repo: parts[1], ...(parts[2] ? { only: parts[2] } : {}) }
  if (/SKILL\.md$/i.test(u.pathname)) return { kind: 'file', url: u.toString() }
  throw new Error(
    tr(
      `Non so scaricare una skill da ${host}: serve un link a un repo GitHub (anche a una cartella o a un SKILL.md) o a un file SKILL.md. Se è una pagina che parla di skill, leggila e cerca lì i link ai repo.`,
      `I can't download a skill from ${host}: I need a link to a GitHub repo (also a folder or a SKILL.md) or to a SKILL.md file. If it's a page about skills, read it and look for the repo links there.`
    )
  )
}

const LIMIT = 40 * 1024 * 1024

async function download(url: string, fetchFn: typeof fetch): Promise<Buffer> {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 60_000)
  try {
    const r = await fetchFn(url, { signal: ctl.signal, redirect: 'follow', headers: { 'User-Agent': 'PolyContext' } })
    if (r.status === 404) throw new Error(tr('non trovato (404): repo privato, nome sbagliato o ramo inesistente', 'not found (404): private repo, wrong name or missing branch'))
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const len = Number(r.headers.get('content-length') ?? 0)
    if (len > LIMIT) throw new Error(tr('archivio troppo grande', 'archive too large'))
    const buf = Buffer.from(await r.arrayBuffer())
    if (buf.length > LIMIT) throw new Error(tr('archivio troppo grande', 'archive too large'))
    return buf
  } finally {
    clearTimeout(timer)
  }
}

/** Le cartelle con un SKILL.md, fino a 6 livelli (repo di una skill sola, skills/<nome>, plugin con skills/). */
async function findSkillDirs(root: string, depth = 0, out: string[] = []): Promise<string[]> {
  if (depth > 6) return out
  let entries: import('node:fs').Dirent[]
  try {
    entries = await fs.readdir(root, { withFileTypes: true })
  } catch {
    return out
  }
  if (entries.some((e) => e.isFile() && e.name === 'SKILL.md')) {
    out.push(root)
    return out
  }
  for (const e of entries) if (e.isDirectory() && !e.name.startsWith('.git') && e.name !== 'node_modules') await findSkillDirs(path.join(root, e.name), depth + 1, out)
  return out
}

/** Nome valido per una cartella di skill: lo stesso che si userà nell'archivio. */
export function skillDirName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 64)
}

export class Scout {
  private cache = new Map<string, ScoutFetch>()

  constructor(
    private dir: string,
    private fetchFn: typeof fetch = fetch
  ) {}

  /** Toglie gli scaricamenti più vecchi di 14 giorni (le skill installate sono già nell'archivio). */
  async cleanup(days = 14): Promise<void> {
    const limit = Date.now() - days * 86_400_000
    for (const e of await fs.readdir(this.dir, { withFileTypes: true }).catch(() => [])) {
      if (!e.isDirectory()) continue
      const p = path.join(this.dir, e.name)
      const st = await fs.stat(p).catch(() => undefined)
      if (st && st.mtimeMs < limit) await fs.rm(p, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  /** Scarica e prepara: nessun file eseguito, solo letto. */
  async fetch(url: string, onlyNames?: string[]): Promise<ScoutFetch> {
    const src = parseSource(url)
    const id = `${Date.now().toString(36)}${randomBytes(3).toString('hex')}`
    const base = path.join(this.dir, id)
    const repoDir = path.join(base, 'src')
    await fs.mkdir(repoDir, { recursive: true })
    let commit: string | undefined
    let skipped = 0
    let label: string
    try {
      if (src.kind === 'github') {
        label = `github.com/${src.owner}/${src.repo}`
        const ref = src.ref ?? 'HEAD'
        const gz = await download(`https://codeload.github.com/${encodeURIComponent(src.owner)}/${encodeURIComponent(src.repo)}/tar.gz/${ref.split('/').map(encodeURIComponent).join('/')}`, this.fetchFn)
        const r = await extractTarGz(gz, repoDir)
        commit = r.commit
        skipped = r.skipped.length
      } else {
        label = new URL(src.url).hostname
        const text = (await download(src.url, this.fetchFn)).toString('utf8')
        const name = skillDirName(parseFrontmatter(text).name ?? path.posix.basename(path.posix.dirname(new URL(src.url).pathname))) || 'skill'
        await fs.mkdir(path.join(repoDir, name), { recursive: true })
        await fs.writeFile(path.join(repoDir, name, 'SKILL.md'), text)
      }
    } catch (e) {
      await fs.rm(base, { recursive: true, force: true }).catch(() => undefined)
      throw new Error(tr(`Scaricamento non riuscito: ${(e as Error).message}`, `Download failed: ${(e as Error).message}`))
    }
    const start = src.kind === 'github' && src.sub ? path.join(repoDir, ...src.sub.split('/')) : repoDir
    if (!start.startsWith(repoDir)) throw new Error(tr('Percorso non valido', 'Invalid path'))
    const dirs = await findSkillDirs(start)
    const wanted = [...(onlyNames ?? []), ...(src.kind === 'github' && src.only ? [src.only] : [])].map((n) => n.toLowerCase())
    const skills: ScoutSkill[] = []
    for (const d of dirs) {
      const text = (await fs.readFile(path.join(d, 'SKILL.md'), 'utf8')).replace(/\r\n/g, '\n')
      const fm = parseFrontmatter(text)
      const name = skillDirName(fm.name ?? path.basename(d)) || path.basename(d)
      if (wanted.length && !wanted.includes(name) && !wanted.includes(path.basename(d).toLowerCase())) continue
      // Due cartelle con lo stesso nome di skill: nell'archivio ce ne sta una sola, vale la prima.
      if (skills.some((x) => x.name === name)) continue
      const checks = await checkSkill(d)
      skills.push({
        id: `${id}:${name}`,
        name,
        ...(fm.description ? { description: fm.description } : {}),
        dir: d,
        rel: path.relative(repoDir, d).replace(/\\/g, '/') || '.',
        files: checks.files,
        bytes: checks.bytes,
        scripts: checks.scripts,
        weight: estimateWeight(`- ${name}: ${fm.description ?? ''}`),
        onDemandWeight: estimateWeight(fm.body),
        findings: checks.findings,
        risk: checks.risk
      })
    }
    const rec: ScoutFetch = { id, url, source: label, ...(src.kind === 'github' && src.ref ? { ref: src.ref } : {}), ...(commit ? { commit } : {}), at: new Date().toISOString(), skills, ...(skipped ? { skipped } : {}) }
    await fs.writeFile(path.join(base, 'scout.json'), JSON.stringify(rec, null, 1))
    this.cache.set(id, rec)
    return rec
  }

  async get(id: string): Promise<ScoutFetch | undefined> {
    if (!/^[a-z0-9]+$/.test(id)) return undefined
    const c = this.cache.get(id)
    if (c) return c
    try {
      const rec = JSON.parse(await fs.readFile(path.join(this.dir, id, 'scout.json'), 'utf8')) as ScoutFetch
      this.cache.set(id, rec)
      return rec
    } catch {
      return undefined
    }
  }

  /** Una skill scaricata, dato il suo id (<scaricamento>:<nome>). */
  async skill(skillId: string): Promise<ScoutSkill> {
    const [fid] = skillId.split(':')
    const s = (await this.get(fid))?.skills.find((x) => x.id === skillId)
    if (!s) throw new Error(tr(`"${skillId}" non è una skill scaricata: usa scarica_skill.`, `"${skillId}" is not a downloaded skill: use scarica_skill.`))
    return s
  }

  /** Aggiorna una skill scaricata (es. con il risultato di SkillSpector). */
  async update(skillId: string, fn: (s: ScoutSkill) => ScoutSkill): Promise<ScoutSkill> {
    const [fid] = skillId.split(':')
    const rec = await this.get(fid)
    const k = rec?.skills.findIndex((x) => x.id === skillId) ?? -1
    if (!rec || k < 0) throw new Error(tr(`"${skillId}" non è una skill scaricata`, `"${skillId}" is not a downloaded skill`))
    rec.skills[k] = fn(rec.skills[k])
    await fs.writeFile(path.join(this.dir, fid, 'scout.json'), JSON.stringify(rec, null, 1))
    return rec.skills[k]
  }

  /** I file di una skill scaricata (relativi alla sua cartella). */
  async files(skillId: string): Promise<string[]> {
    const s = await this.skill(skillId)
    const out: string[] = []
    const walk = async (d: string) => {
      for (const e of await fs.readdir(d, { withFileTypes: true })) {
        const p = path.join(d, e.name)
        if (e.isDirectory()) await walk(p)
        else if (e.isFile()) out.push(path.relative(s.dir, p).replace(/\\/g, '/'))
      }
    }
    await walk(s.dir)
    return out.sort()
  }

  /** Testo di un file della skill scaricata, solo dentro la sua cartella. */
  async read(skillId: string, file = 'SKILL.md'): Promise<{ file: string; text: string; size: number }> {
    const s = await this.skill(skillId)
    const p = path.resolve(s.dir, file)
    if (!p.startsWith(path.resolve(s.dir) + path.sep)) throw new Error(tr('Il file deve stare nella cartella della skill', 'The file must be inside the skill folder'))
    const buf = await fs.readFile(p).catch(() => undefined)
    if (!buf) throw new Error(tr(`"${file}" non esiste nella skill`, `"${file}" does not exist in the skill`))
    if (buf.includes(0)) return { file, text: tr('(file binario, non leggibile come testo)', '(binary file, not readable as text)'), size: buf.length }
    return { file, text: buf.toString('utf8'), size: buf.length }
  }
}
