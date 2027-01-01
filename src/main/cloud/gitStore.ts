import { createHash } from 'node:crypto'
import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'
import { tr } from '@shared/i18n'
import { CloudError, type GitConfig, type GitRun, gitError, isCorrupt, networkConfig, runGit, type RunOptions } from './git'

/**
 * Il repo *bare* con la copia di GitHub. Il contenuto remoto è ostile: niente checkout, filtri, attributi, hook,
 * tag o sottomoduli, e ogni albero si controlla prima di leggerne i file. È solo una copia: se è rovinata si ricrea.
 */

export type TreeEntry = { sha: string; exec: boolean; size: number }
export type CommitFile = { content: Buffer; exec?: boolean } | { sha: string; exec?: boolean }

export const LIMITS = { files: 20_000, total: 300 * 1024 * 1024, file: 50 * 1024 * 1024 }
/** Un albero che cita molte volte gli stessi sottoalberi può produrre un elenco senza fine. */
const TREE_OUT = 32 * 1024 * 1024
const SHA = /^[0-9a-f]{40}$/
const MAIN = 'refs/heads/main'
const TRACKING = 'refs/remotes/origin/main'

export const blobSha = (content: Uint8Array): string => createHash('sha1').update(`blob ${content.byteLength}\0`).update(content).digest('hex')

const invalid = (it: string, en: string) => new CloudError('invalid', tr(it, en))
const CONTROL = /[\x00-\x1f\x7f-\x9f]/
const show = (p: string) => p.replace(new RegExp(CONTROL, 'g'), '?').slice(0, 200)

/** Un percorso che si può scrivere su ogni sistema senza uscire dalla cartella. */
export function safePath(p: string): boolean {
  if (/[\\:]/.test(p) || CONTROL.test(p)) return false
  return p.split('/').every((c) => {
    if (!c || /[. ]$/.test(c)) return false // comprende «.», «..», la barra iniziale e quella finale
    if (/^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[0-9¹²³]) *(\.|$)/i.test(c)) return false
    // macOS ignora i caratteri invisibili nei nomi; git~1 è il nome corto di .git su Windows.
    return !/^(\.git|git~\d+)$/i.test(c.replace(/\p{Default_Ignorable_Code_Point}/gu, ''))
  })
}

/** Percorsi sicuri e distinti anche dove maiuscole e normalizzazione Unicode non contano, cartelle comprese. */
export function checkPaths(paths: Iterable<string>): void {
  const seen = new Map<string, string>()
  for (const p of paths) {
    if (!safePath(p)) throw invalid(`Percorso non ammesso nel repository: ${show(p)}`, `Path not allowed in the repository: ${show(p)}`)
    for (let end = p.indexOf('/'); ; end = p.indexOf('/', end + 1)) {
      const isFile = end < 0
      const part = isFile ? p : p.slice(0, end)
      const key = part.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC')
      const mine = isFile ? part : `${part}/`
      const other = seen.get(key)
      if (other !== undefined && (isFile || other !== mine))
        throw invalid(`Due percorsi del repository sono uguali su Windows o macOS: ${show(other)} e ${show(mine)}`, `Two repository paths are the same on Windows or macOS: ${show(other)} and ${show(mine)}`)
      seen.set(key, mine)
      if (isFile) break
    }
  }
}

export class GitStore {
  private readonly dir: string

  constructor(
    dir: string,
    private readonly o: {
      /** Configurazione git in più per la rete, per esempio l'accesso di gh. */
      credentials?: () => Promise<GitConfig>
      /** SOLO PER LE PROVE: accetta un repo su disco al posto di https. */
      allowLocal?: boolean
    } = {}
  ) {
    this.dir = path.resolve(dir)
  }

  /** Prepara la copia per questo indirizzo; la ricrea se è di un altro repo o rovinata. Da chiamare prima di ogni giro. */
  async open(url: string): Promise<void> {
    if (!this.o.allowLocal && !/^https:\/\/[^\s@/]+\/[^\s@]+$/.test(url)) throw invalid('Indirizzo del repository non valido.', 'Invalid repository address.')
    if (await this.healthy(url)) return
    await this.clear()
    await fs.mkdir(this.dir, { recursive: true })
    await this.ok(['init', '--quiet', '--bare', '--object-format=sha1', '--template=', '--initial-branch=main'], { env: { GIT_DEFAULT_REF_FORMAT: 'files' } })
    await this.ok(['config', 'remote.origin.url', url])
    await this.ok(['config', 'remote.origin.fetch', `+${MAIN}:${TRACKING}`])
  }

  /** L'ultimo commit di main. null: main non c'è, cioè il repo è vuoto o ha solo altri rami. */
  async fetch({ interactive }: { interactive: boolean }): Promise<string | null> {
    // Basta l'ultima versione: la cronologia resta su GitHub.
    const r = await this.net(['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--depth=1', 'origin', `+${MAIN}:${TRACKING}`], interactive)
    if (/couldn't find remote ref/i.test(r.err)) {
      await this.ok(['update-ref', '-d', TRACKING])
      return null
    }
    if (r.code !== 0) return this.fail(r, interactive)
    return (await this.ok(['rev-parse', '--verify', `${TRACKING}^{commit}`])).toString('utf8').trim()
  }

  async tree(commit: string): Promise<Map<string, TreeEntry>> {
    const r = await this.lsTree(commit)
    if (r.failed) throw invalid("L'elenco dei file del repository è troppo grande.", 'The repository file list is too large.')
    if (r.code !== 0) return this.fail(r)
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(r.out)
    } catch {
      throw invalid('Il repository contiene nomi di file non validi.', 'The repository contains invalid file names.')
    }
    const rows = text.split('\0').filter(Boolean)
    if (rows.length > LIMITS.files) throw invalid(`Il repository ha più di ${LIMITS.files} file.`, `The repository has more than ${LIMITS.files} files.`)
    const out = new Map<string, TreeEntry>()
    const paths: string[] = []
    let total = 0
    for (const row of rows) {
      const tab = row.indexOf('\t')
      const [mode, type, sha, n] = row.slice(0, tab).split(/ +/)
      const p = row.slice(tab + 1)
      if (type !== 'blob' || !/^100(644|755|664)$/.test(mode)) throw invalid(`Il repository contiene un collegamento o un sottomodulo: ${show(p)}`, `The repository contains a link or a submodule: ${show(p)}`)
      const size = Number(n)
      if (!Number.isSafeInteger(size)) return this.fail({ ...r, err: 'fatal: bad object' })
      if (size > LIMITS.file) throw invalid(`Un file del repository supera ${LIMITS.file >> 20} MB: ${show(p)}`, `A repository file exceeds ${LIMITS.file >> 20} MB: ${show(p)}`)
      total += size
      paths.push(p)
      out.set(p, { sha, exec: mode === '100755', size })
    }
    if (total > LIMITS.total) throw invalid(`Il repository supera ${LIMITS.total >> 20} MB.`, `The repository exceeds ${LIMITS.total >> 20} MB.`)
    checkPaths(paths)
    return out
  }

  /** I contenuti, da id presi da `tree` (che ha già controllato le dimensioni). */
  async blobs(shas: string[]): Promise<Map<string, Buffer>> {
    const ids = [...new Set(shas)]
    const out = new Map<string, Buffer>()
    if (!ids.length) return out
    ids.forEach(assertSha)
    const r = await this.git(['cat-file', '--batch', '--buffer'], { input: ids.join('\n') + '\n', maxOut: LIMITS.total + ids.length * 100 })
    if (r.failed === 'too-big') throw invalid(`I file richiesti superano ${LIMITS.total >> 20} MB.`, `The requested files exceed ${LIMITS.total >> 20} MB.`)
    if (r.code !== 0) return this.fail(r)
    let at = 0
    for (const id of ids) {
      const nl = r.out.indexOf(10, at)
      const [sha, type, n] = r.out.toString('latin1', at, Math.max(at, nl)).split(' ')
      const end = nl + 1 + Number(n)
      if (sha !== id || type !== 'blob' || !(end < r.out.length)) return this.fail({ ...r, err: 'fatal: bad object' })
      // Copia: una vista terrebbe in memoria l'intera uscita.
      out.set(id, Buffer.from(r.out.subarray(nl + 1, end)))
      at = end + 1
    }
    return out
  }

  /** Un commit con esattamente questi file. Chi passa `sha` usa un blob già presente (da `tree`). */
  async commit(files: Map<string, CommitFile>, parent: string | null, message: string): Promise<string> {
    checkPaths(files.keys())
    if (parent) assertSha(parent)
    const tmp = await fs.mkdtemp(path.join(this.dir, 'tmp-'))
    try {
      // File d'appoggio con nomi nostri: un solo processo per tutti i blob.
      const contents = new Map<string, Buffer>()
      const rows: string[] = []
      for (const [p, f] of files) {
        const sha = 'sha' in f ? f.sha : blobSha(f.content)
        assertSha(sha)
        if ('content' in f) contents.set(sha, f.content)
        rows.push(`${f.exec ? '100755' : '100644'} ${sha}\t${p}\0`)
      }
      for (const [sha, content] of contents) await fs.writeFile(path.join(tmp, sha), content)
      if (contents.size) {
        const written = await this.ok(['hash-object', '-w', '--no-filters', '--stdin-paths'], { cwd: tmp, input: [...contents.keys()].join('\n') + '\n', timeoutMs: 300_000 })
        if (written.toString('utf8').trim() !== [...contents.keys()].join('\n')) throw new CloudError('git', tr('Git non ha scritto i file come previsto.', 'Git did not write the files as expected.'))
      }
      const env = { GIT_INDEX_FILE: path.join(tmp, 'index') }
      // Su Windows git salterebbe i nomi che lì non si possono scrivere (per esempio con «?»), già su GitHub da un Mac.
      await this.ok(['update-index', '-z', '--index-info'], { env, input: rows.join(''), config: [['core.protectNTFS', 'false']] })
      const tree = (await this.ok(['write-tree'], { env })).toString('utf8').trim()
      // Identità fissa e ora UTC: mail e fuso dell'utente non escono.
      const when = `${Math.floor(Date.now() / 1000)} +0000`
      const who = Object.fromEntries(['AUTHOR', 'COMMITTER'].flatMap((w) => [[`GIT_${w}_NAME`, 'PolyContext'], [`GIT_${w}_EMAIL`, 'polycontext@localhost'], [`GIT_${w}_DATE`, when]]))
      const commit = (await this.ok(['commit-tree', '--no-gpg-sign', tree, ...(parent ? ['-p', parent] : [])], { env: who, input: message })).toString('utf8').trim()
      // Gli stessi limiti di chi leggerà: un commit che gli altri PC rifiutano non deve partire.
      if ((await this.tree(commit)).size !== files.size) throw new CloudError('git', tr('Git non ha scritto i file come previsto.', 'Git did not write the files as expected.'))
      return commit
    } finally {
      await rmrf(tmp).catch(() => {}) // lo toglie la prossima open
    }
  }

  async push(commit: string, { interactive }: { interactive: boolean }): Promise<'ok' | 'rejected'> {
    assertSha(commit)
    const r = await this.net(['push', '--porcelain', '--no-verify', '--no-signed', '--no-follow-tags', '--recurse-submodules=no', 'origin', `${commit}:${MAIN}`], interactive)
    if (r.code === 0) return 'ok'
    // Anche un altro invio nello stesso istante: il server trova il ramo bloccato o già spostato.
    if (/^!.*(\((fetch first|non-fast-forward|stale info|needs force)\)|cannot lock ref|failed to update ref|shallow update not allowed|incorrect old value)/m.test(r.out.toString('utf8'))) return 'rejected'
    return this.fail(r, interactive)
  }

  async clear(): Promise<void> {
    await rmrf(this.dir)
  }

  private async healthy(url: string): Promise<boolean> {
    if (!existsSync(path.join(this.dir, 'HEAD'))) return false
    await this.unlock()
    const got = await this.git(['config', '--get', 'remote.origin.url'])
    if (got.code !== 0 || got.out.toString('utf8').trim() !== url) return false
    const shape = await this.git(['rev-parse', '--is-bare-repository', '--show-object-format'])
    if (shape.code !== 0 || !/^true\s+sha1\s*$/.test(shape.out.toString('utf8'))) return false
    const refs = await this.git(['for-each-ref', '--format=%(objectname)', TRACKING])
    if (refs.code !== 0 || refs.err.trim()) return false
    const head = refs.out.toString('utf8').trim()
    if (!head) return true
    // Legge la dimensione di ogni file, quindi trova gli oggetti mancanti. Un albero enorme non è un danno: lo rifiuta tree.
    const t = await this.lsTree(head)
    return t.failed !== undefined || (t.code === 0 && !/^\S+ \S+ \S+ +BAD\t/m.test(t.out.toString('latin1').replaceAll('\0', '\n')))
  }

  /** Toglie lock e file a metà di un processo chiuso: le chiamate sono in fila, quindi non sono di nessuno. */
  private async unlock(): Promise<void> {
    for (const e of await fs.readdir(this.dir, { withFileTypes: true, recursive: true }).catch(() => []))
      if (/\.lock$|^tmp[-_]/.test(e.name)) await rmrf(path.join(e.parentPath, e.name)).catch(() => {})
  }

  private lsTree(commit: string): Promise<GitRun> {
    assertSha(commit)
    return this.git(['ls-tree', '-r', '-z', '-l', '--full-tree', commit], { maxOut: TREE_OUT })
  }

  private async git(args: string[], o: RunOptions = {}): Promise<GitRun> {
    const config: GitConfig = [['core.hooksPath', path.join(this.dir, 'no-hooks')], ...(o.config ?? [])]
    const r = await runGit(['--git-dir', this.dir, ...args], { cwd: this.dir, ...o, config })
    if (r.failed) await this.unlock()
    return r
  }

  private async ok(args: string[], o?: RunOptions): Promise<Buffer> {
    const r = await this.git(args, o)
    return r.code === 0 ? r.out : this.fail(r)
  }

  private async net(args: string[], interactive: boolean): Promise<GitRun> {
    const config: GitConfig = [...(await networkConfig({ gitDir: this.dir })), ...((await this.o.credentials?.()) ?? []), ...(this.o.allowLocal ? ([['protocol.file.allow', 'always']] as GitConfig) : [])]
    return this.git(args, { interactive, config })
  }

  /** Una copia rovinata si cancella subito: la prossima open la ricrea. */
  private async fail(r: GitRun, interactive?: boolean): Promise<never> {
    if (isCorrupt(r)) await this.clear().catch(() => {})
    throw gitError(r, interactive)
  }
}

function assertSha(s: string): void {
  if (!SHA.test(s)) throw invalid('Identificativo git non valido.', 'Invalid git identifier.')
}

const rmrf = (p: string) => fs.rm(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
