import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { tr } from '@shared/i18n'

/**
 * Chi ha installato una skill di progetto, letto dai file che lasciano gli installatori:
 * - un manifest nella cartella delle skill (es. .acme-blueprints.json: app, versione, hash di ogni file);
 * - spec-kit: metadata.author github-spec-kit nel SKILL.md, versione in .specify/init-options.json del progetto.
 * Nessun processo avviato.
 */
export interface SkillOrigin {
  /** Es. "acme-blueprints 0.4.0-beta.4", "spec-kit 1.1.0". */
  label: string
  /** Solo con un manifest di hash: true se almeno un file non è più quello installato. */
  modified?: boolean
}

interface InstallManifest {
  app: string
  version?: string
  files: Record<string, string>
}

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')

interface FoundManifest extends InstallManifest {
  file: string
}

async function manifests(skillsDir: string): Promise<FoundManifest[]> {
  let names: string[]
  try {
    names = await fs.readdir(skillsDir)
  } catch {
    return []
  }
  const out: FoundManifest[] = []
  for (const n of names.filter((x) => /^\.[\w.-]+\.json$/.test(x))) {
    try {
      const j = JSON.parse(await fs.readFile(path.join(skillsDir, n), 'utf8')) as Partial<InstallManifest>
      if (typeof j.app === 'string' && j.files && typeof j.files === 'object')
        out.push({ file: path.join(skillsDir, n), app: j.app, version: typeof j.version === 'string' ? j.version : undefined, files: j.files })
    } catch {
      // non è un manifest di installazione
    }
  }
  return out
}

async function sameAsInstalled(file: string, hash: string): Promise<boolean> {
  const b = await fs.readFile(file).catch(() => undefined)
  if (!b) return false
  const h = hash.toLowerCase()
  // Con autocrlf il checkout può aver cambiato i fine riga: vale anche l'hash con i soli LF.
  return sha(b) === h || sha(b.toString('utf8').replace(/\r\n/g, '\n')) === h
}

export async function skillOrigin(dir: string, skillText: string, project?: string): Promise<SkillOrigin | undefined> {
  const folder = path.basename(dir)
  for (const m of await manifests(path.dirname(dir))) {
    const mine = Object.entries(m.files).filter(([k]) => k.replace(/\\/g, '/').startsWith(`${folder}/`))
    if (!mine.length) continue
    let modified = false
    for (const [k, h] of mine) if (!(await sameAsInstalled(path.join(path.dirname(dir), k), String(h)))) modified = true
    return { label: m.version ? `${m.app} ${m.version}` : m.app, modified }
  }
  if (/^\s*author:\s*["']?github-spec-kit/m.test(skillText)) {
    let v: string | undefined
    if (project) {
      try {
        const j = JSON.parse(await fs.readFile(path.join(project, '.specify', 'init-options.json'), 'utf8')) as Record<string, unknown>
        if (typeof j.speckit_version === 'string') v = j.speckit_version
      } catch {
        // progetto senza init-options.json
      }
    }
    return { label: v ? `spec-kit ${v}` : 'spec-kit' }
  }
  return undefined
}

export function originText(o: SkillOrigin | undefined): string | undefined {
  return o && `${o.label}${o.modified ? tr(', modificata', ', modified') : ''}`
}

/**
 * Installatore che ha riscritto una skill già portata fuori (collegamento all'archivio in `skillsDir/name`):
 * il suo manifest è più recente del collegamento (e di `after`, l'ultima volta segnalata) e i file nell'archivio sono
 * quelli che dichiara di aver installato, quindi ha scritto attraverso il collegamento.
 */
export async function rewroteThroughLink(skillsDir: string, name: string, archiveDir: string, after = 0): Promise<{ label: string; at: number } | undefined> {
  let linkTime: number
  try {
    linkTime = (await fs.lstat(path.join(skillsDir, name))).mtimeMs
  } catch {
    return undefined
  }
  for (const m of await manifests(skillsDir)) {
    const mine = Object.entries(m.files).filter(([k]) => k.replace(/\\/g, '/').startsWith(`${name}/`))
    if (!mine.length) continue
    const at = (await fs.stat(m.file).catch(() => undefined))?.mtimeMs ?? 0
    if (at <= Math.max(linkTime, after)) continue
    let same = true
    for (const [k, h] of mine) if (!(await sameAsInstalled(path.join(archiveDir, k.replace(/\\/g, '/').slice(name.length + 1)), String(h)))) same = false
    if (same) return { label: m.version ? `${m.app} ${m.version}` : m.app, at }
  }
  return undefined
}
