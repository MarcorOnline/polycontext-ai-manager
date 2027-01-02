import { execFileSync } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CloudChange, CloudState } from '../src/shared/cloud'
import type { Settings, SyncNotice } from '../src/shared/types'
import { CloudService } from '../src/main/cloud/cloud'
import { IgnoredStore } from '../src/main/core/ignored'
import { DEFAULT_SETTINGS } from '../src/main/core/settings'
import type { ResolvedPaths } from '../src/main/paths/resolver'
import { SyncEngine } from '../src/main/sync/engine'
import { ensureArchive, loadManifest, saveManifest } from '../src/main/sync/store'

// Due PC finti e un repo git vero su disco al posto di GitHub: nessuna rete, nessun account, nessuna cartella reale.

// Ogni giro avvia git più volte: su una macchina lenta 5 secondi non bastano.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 })

const REPO = 'esempio/polycontext-library'
let base: string
let bare: string
let visibility: 'private' | 'public' | 'unknown'
const open: Pc[] = []

const md = (body: string, name = 'note-viaggio', extra = '') => `---\nname: ${name}\ndescription: prova\n${extra}---\n${body}\n`
const git = (...args: string[]) => execFileSync('git', ['--git-dir', bare, ...args], { encoding: 'utf8' })
const onGithub = () => git('ls-tree', '-r', '--name-only', 'main').trim().split('\n')
const fromGithub = (p: string) => git('show', `main:${p}`)
const commits = () => Number(git('rev-list', '--count', 'main'))

class Pc {
  settings: Settings
  readonly notices: SyncNotice[] = []
  readonly engine: SyncEngine
  readonly ignored: IgnoredStore
  cloud: CloudService
  projects: string[] = []
  env: NodeJS.ProcessEnv = {}
  /** I comandi dei client finti. */
  client: (app: 'claude' | 'codex', args: string[]) => Promise<{ ok: boolean; out: string }> = async () => ({ ok: false, out: '' })
  constructor(readonly name: string, readonly home: string) {
    const at = this.at
    this.settings = { ...DEFAULT_SETTINGS, ssotPath: at('polycontext'), sync: { watch: false, autoRealign: true, notify: false }, cloud: { ...DEFAULT_SETTINGS.cloud, pcName: name } }
    const paths: ResolvedPaths = {
      platform: process.platform, home,
      claude: { home: at('.claude'), stateJson: at('.claude.json'), desktopConfigs: [], desktopDataDirs: [] },
      codex: { home: at('.codex'), agentsSkills: at('.agents', 'skills') },
      orca: { claudeHomes: [], codexHomes: [] },
      machine: { claudeManaged: [], codex: [] }
    }
    this.ignored = new IgnoredStore(at('userData', 'ignored.json'))
    this.engine = new SyncEngine({
      userData: at('userData'), getSettings: () => this.settings, getPaths: async () => paths,
      runClaude: (a) => this.client('claude', a), runCodex: (a) => this.client('codex', a),
      cloudLocal: { read: (k) => this.cloud.local.read(k), write: (k, v) => this.cloud.local.write(k, v) }
    })
    this.engine.on('notice', (n) => this.notices.push(n))
    this.engine.on('cloudApplied', (k, p) => this.cloud.applied(k, p))
    this.engine.on('cloudUndone', (k) => this.cloud.undone(k))
    this.cloud = this.service(paths)
    this.restart = async () => {
      this.cloud.dispose()
      this.cloud = this.service(paths)
      await this.cloud.init()
    }
  }
  restart: () => Promise<void>
  private service = (paths: ResolvedPaths) =>
    new CloudService({
      userData: this.at('userData'),
      getSettings: () => this.settings,
      saveCloud: async (p) => void (this.settings = { ...this.settings, cloud: { ...this.settings.cloud, ...p } }),
      writeSetting: async (p) => void (this.settings = { ...this.settings, ...p }),
      sync: this.engine, ignored: this.ignored, ignoredChanged: async () => undefined,
      projects: () => this.projects, paths: async () => paths, changed: () => undefined,
      notice: (n) => this.engine.emit('notice', n), openUrl: async () => undefined, env: this.env,
      github: { allowLocal: true, repoUrl: () => bare, tools: async () => ({ git: true }), createRepo: async () => undefined, checkPrivate: async () => visibility }
    })
  at = (...p: string[]) => path.join(this.home, ...p)
  lib = (...p: string[]) => this.at('polycontext', ...p)
  read = (...p: string[]) => fs.readFile(this.lib(...p), 'utf8')

  async write(rel: string, text: string) {
    await fs.mkdir(path.dirname(this.lib(rel)), { recursive: true })
    await fs.writeFile(this.lib(rel), text)
  }
  async skill(name: string, files: Record<string, string>) {
    await ensureArchive(this.lib())
    const m = (await loadManifest(this.lib()))!
    m.skills[name] = { targets: ['claude'] }
    await saveManifest(this.lib(), m)
    for (const [p, t] of Object.entries(files)) await this.write(`skills/${name}/${p}`, t)
    await this.settle()
  }
  /** Come fa l'app: le skill dell'archivio sono collegate agli agenti. */
  async settle() {
    const plan = await this.engine.planRealign()
    await this.engine.apply(plan.id, plan.actions.filter((a) => !a.optional).map((a) => a.id))
  }
  async drop(name: string) {
    const m = (await loadManifest(this.lib()))!
    delete m.skills[name]
    await saveManifest(this.lib(), m)
    await fs.rm(this.lib('skills', name), { recursive: true, force: true })
  }
  async repo(rel: string, url: string) {
    const dir = this.at(...rel.split('/'))
    await fs.mkdir(path.join(dir, '.git', 'info'), { recursive: true })
    await fs.writeFile(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    await fs.writeFile(path.join(dir, '.git', 'config'), `[remote "origin"]\n\turl = ${url}\n`)
    this.projects.push(dir)
    return dir
  }
  async scope(dir: string, item: string, value: 'on' | 'off') {
    const m = (await loadManifest(this.lib()))!
    m.repos[dir] = { [value]: [item] }
    await saveManifest(this.lib(), m)
  }
  async join(excluded: string[] = []): Promise<CloudState> {
    const s = await this.cloud.connect({ repo: REPO })
    expect(s.error).toBeUndefined()
    expect(s.phase).toBe('review')
    return this.cloud.confirm(excluded)
  }
  /** «Applica» nella vista, con l'anteprima. */
  async take(keys: string[]) {
    const plan = await this.cloud.plan(keys)
    const res = await this.engine.apply(plan.id, plan.actions.filter((a) => !a.optional).map((a) => a.id))
    expect(res.failed).toEqual([])
    await this.cloud.idle()
    return res
  }
}

async function pc(name: string): Promise<Pc> {
  const home = path.join(base, name)
  await fs.mkdir(path.join(home, '.claude'), { recursive: true })
  await fs.mkdir(path.join(home, '.codex'), { recursive: true })
  await fs.writeFile(path.join(home, '.claude.json'), '{}')
  const p = new Pc(name, home)
  open.push(p)
  await p.cloud.init()
  await p.engine.init()
  return p
}
const change = (s: CloudState, key: string): CloudChange | undefined => s.changes.find((c) => c.key === key)
/** Due PC con la stessa skill, già allineati. */
async function pair() {
  const a = await pc('fisso')
  await a.skill('note-viaggio', { 'SKILL.md': md('uno') })
  expect((await a.join()).error).toBeUndefined()
  const b = await pc('portatile')
  await b.join()
  await b.take(['skill:note-viaggio'])
  expect((await b.cloud.sync()).changes).toEqual([])
  return { a, b }
}

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-pcs-'))
  bare = path.join(base, 'github.git')
  execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', bare])
  visibility = 'private'
})
afterEach(async () => {
  for (const p of open.splice(0)) {
    p.cloud.dispose()
    await p.cloud.idle()
    p.engine.dispose()
  }
  await fs.rm(base, { recursive: true, force: true, maxRetries: 5 })
})

describe('copia e ripristino', () => {
  it('prima della conferma non manda nulla; dopo, un PC nuovo riprende tutto', async () => {
    const a = await pc('fisso')
    await a.skill('note-viaggio', { 'SKILL.md': md('uno'), 'scripts/run.py': 'print(1)\n' })
    const first = await a.cloud.connect({ repo: `https://github.com/${REPO}` })
    expect(first).toMatchObject({ phase: 'review', empty: true })
    expect(change(first, 'skill:note-viaggio')?.direction).toBe('push')
    await a.cloud.sync()
    expect(() => commits()).toThrow()

    const ready = await a.cloud.confirm([])
    expect(ready).toMatchObject({ phase: 'ready', changes: [] })
    expect(ready.pcs).toMatchObject([{ name: 'fisso', current: true }])
    expect(onGithub()).toContain('skills/note-viaggio/scripts/run.py')
    expect(git('log', '--format=%an %ae', 'main').trim()).toBe('PolyContext polycontext@localhost')

    // Il PC formattato: nessun archivio.
    const b = await pc('portatile')
    const s = await b.join()
    // Una skill nuova non si installa da sola.
    expect(change(s, 'skill:note-viaggio')).toMatchObject({ direction: 'pull', change: 'added' })
    expect(change(s, 'skill:note-viaggio')?.auto).toBeUndefined()
    expect(existsSync(b.lib('skills', 'note-viaggio'))).toBe(false)
    await b.take(['skill:note-viaggio'])
    expect(await b.read('skills/note-viaggio/scripts/run.py')).toBe('print(1)\n')
    expect(existsSync(b.at('.claude', 'skills', 'note-viaggio', 'SKILL.md'))).toBe(true)
    expect((await b.cloud.sync()).changes).toEqual([])
  })

  it('un riavvio non perde le versioni concordate', async () => {
    const { a } = await pair()
    await a.restart()
    const n = commits()
    const s = await a.cloud.sync()
    expect(s).toMatchObject({ phase: 'ready', changes: [] })
    expect(commits()).toBe(n)
  })

  it('un segreto resta qui finché l’utente non lo permette', async () => {
    const a = await pc('fisso')
    const token = ['gh', 'p_', 'Zk4Qw9', 'Lp2Xv7', 'Rt8Bn3', 'Hs6Yd1', 'Mf5Gc0', 'Ja7Ue2'].join('')
    await a.skill('chiavi', { 'SKILL.md': md(`usa ${token}`, 'chiavi') })
    const s = await a.join()
    const held = s.skipped.find((x) => x.key === 'skill:chiavi')
    expect(held).toMatchObject({ reason: 'secret' })
    expect(JSON.stringify(s)).not.toContain(token)
    expect(git('rev-list', '--all')).toBe('')
    await a.cloud.allow('skill:chiavi', held!.allow!)
    expect(onGithub()).toContain('skills/chiavi/SKILL.md')
  })
})

describe('novità', () => {
  it('un testo cambiato arriva da solo, con avviso; uno script aspetta', async () => {
    const { a, b } = await pair()
    await a.write('skills/note-viaggio/SKILL.md', md('due'))
    await a.cloud.sync()
    b.notices.length = 0
    expect((await b.cloud.sync()).changes).toEqual([])
    expect(await b.read('skills/note-viaggio/SKILL.md')).toBe(md('due'))
    expect(b.notices.some((n) => n.detail?.includes('note-viaggio'))).toBe(true)

    await a.write('skills/note-viaggio/run.sh', 'echo ciao\n')
    await a.cloud.sync()
    const s = await b.cloud.sync()
    expect(change(s, 'skill:note-viaggio')).toMatchObject({ direction: 'pull', files: ['run.sh'] })
    expect(existsSync(b.lib('skills', 'note-viaggio', 'run.sh'))).toBe(false)
  })

  it('una modifica fatta fra il confronto e l’applicazione automatica non si perde', async () => {
    const { a, b } = await pair()
    await a.write('skills/note-viaggio/SKILL.md', md('di a'))
    await a.cloud.sync()
    const plan = b.engine.planCloud.bind(b.engine)
    b.engine.planCloud = async (items) => {
      await b.write('skills/note-viaggio/SKILL.md', md('di b'))
      b.engine.planCloud = plan
      return plan(items)
    }
    await b.cloud.sync()
    expect(await b.read('skills/note-viaggio/SKILL.md')).toBe(md('di b'))
    expect(change(await b.cloud.sync(), 'skill:note-viaggio')?.direction).toBe('conflict')
  })

  it('con l’applicazione automatica spenta nulla arriva da solo', async () => {
    const { a, b } = await pair()
    b.settings = { ...b.settings, cloud: { ...b.settings.cloud, auto: false } }
    await a.write('skills/note-viaggio/SKILL.md', md('due'))
    await a.cloud.sync()
    await b.cloud.sync()
    expect(await b.read('skills/note-viaggio/SKILL.md')).toBe(md('uno'))
  })

  it('modificata su entrambi: non si tocca nulla finché l’utente non sceglie', async () => {
    const { a, b } = await pair()
    await a.write('skills/note-viaggio/SKILL.md', md('di a'))
    await a.cloud.sync()
    await b.write('skills/note-viaggio/SKILL.md', md('di b'))
    expect(change(await b.cloud.sync(), 'skill:note-viaggio')?.direction).toBe('conflict')
    expect(await b.read('skills/note-viaggio/SKILL.md')).toBe(md('di b'))
    expect(fromGithub('skills/note-viaggio/SKILL.md')).toBe(md('di a'))

    await b.cloud.keepMine(['skill:note-viaggio'])
    expect(fromGithub('skills/note-viaggio/SKILL.md')).toBe(md('di b'))
    await a.cloud.sync()
    expect(await a.read('skills/note-viaggio/SKILL.md')).toBe(md('di b'))
  })

  it('un’eliminazione si propone, non si applica; «non ora» la zittisce', async () => {
    const { a, b } = await pair()
    await a.drop('note-viaggio')
    await a.cloud.sync()
    expect(onGithub().some((f) => f.startsWith('skills/'))).toBe(false)
    const s = await b.cloud.sync()
    expect(change(s, 'skill:note-viaggio')).toMatchObject({ direction: 'pull', change: 'removed' })
    expect(change(s, 'skill:note-viaggio')?.auto).toBeUndefined()
    expect(change(await b.cloud.hold(['skill:note-viaggio'], true), 'skill:note-viaggio')?.held).toBe(true)
    expect(existsSync(b.lib('skills', 'note-viaggio'))).toBe(true)
    await b.cloud.hold(['skill:note-viaggio'], false)
    await b.take(['skill:note-viaggio'])
    expect(existsSync(b.lib('skills', 'note-viaggio'))).toBe(false)
  })

  it('un annullamento resta: la versione vecchia non risale e la nuova non torna', async () => {
    const { a, b } = await pair()
    await a.write('skills/note-viaggio/run.sh', 'echo ciao\n')
    await a.cloud.sync()
    await b.cloud.sync()
    const res = await b.take(['skill:note-viaggio'])
    const back = await b.engine.planRestore(res.backupId!)
    await b.engine.apply(back.id, back.actions.map((x) => x.id))
    await b.cloud.idle()
    const n = commits()
    const s = await b.cloud.sync()
    expect(change(s, 'skill:note-viaggio')).toMatchObject({ direction: 'pull', held: true })
    expect(existsSync(b.lib('skills', 'note-viaggio', 'run.sh'))).toBe(false)
    expect(commits()).toBe(n)
    expect(onGithub()).toContain('skills/note-viaggio/run.sh')
  })

  it('un’anteprima vecchia non fa risalire la versione superata', async () => {
    const { a, b } = await pair()
    await a.write('skills/note-viaggio/run.sh', 'echo 1\n')
    await a.cloud.sync()
    await b.cloud.sync()
    const plan = await b.cloud.plan(['skill:note-viaggio'])
    await a.write('skills/note-viaggio/run.sh', 'echo 2\n')
    await a.cloud.sync()
    await b.cloud.sync()
    await b.cloud.plan(['skill:note-viaggio'])
    await b.engine.apply(plan.id, plan.actions.map((x) => x.id))
    await b.cloud.idle()
    expect(change(await b.cloud.sync(), 'skill:note-viaggio')?.direction).toBe('pull')
    expect(fromGithub('skills/note-viaggio/run.sh')).toBe('echo 2\n')
  })
})

describe('progetti', () => {
  it('un progetto spostato non toglie le sue esclusioni agli altri PC', async () => {
    const { a, b } = await pair()
    const url = 'https://github.com/esempio/app'
    const [da, db] = [await a.repo('x/app', url), await b.repo('y/app', url)]
    await a.ignored.set(`${da}|skill:note-viaggio|off`, true)
    await a.cloud.sync()
    await b.cloud.sync()
    expect(await b.ignored.raw()).toContain(`${db}|skill:note-viaggio|off`)
    await fs.rename(da, `${da}-nuovo`)
    a.projects = [`${da}-nuovo`]
    for (let i = 0; i < 3; i++) await a.cloud.sync()
    await b.cloud.sync()
    expect(await b.ignored.raw()).toContain(`${db}|skill:note-viaggio|off`)
  })

  it('lo stesso repo in cartelle diverse; senza cartella si chiede', async () => {
    const { a, b } = await pair()
    await a.scope(await a.repo('lavoro/app', 'git@github.com:esempio/app.git'), 'skill:note-viaggio', 'off')
    await a.scope(await a.repo('lavoro/altro', 'https://github.com/esempio/altro'), 'skill:note-viaggio', 'off')
    await a.cloud.sync()
    const dir = await b.repo('codice/app', 'https://github.com/Esempio/App.git')
    const s = await b.cloud.sync()
    expect(s.error).toBeUndefined()
    expect((await loadManifest(b.lib()))!.repos[dir]).toEqual({ off: ['skill:note-viaggio'] })
    expect(s.repos).toMatchObject([{ id: 'github.com/esempio/altro', candidates: [] }])
    expect(git('show', 'main')).not.toContain(a.home)

    const other = b.at('codice', 'rinominato')
    await fs.mkdir(path.join(other, '.git', 'info'), { recursive: true })
    await b.cloud.mapRepo('github.com/esempio/altro', other)
    expect((await loadManifest(b.lib()))!.repos[other]).toEqual({ off: ['skill:note-viaggio'] })
    const n = commits()
    expect((await b.cloud.sync()).changes).toEqual([])
    expect(commits()).toBe(n)
  })
})

describe('protezioni', () => {
  it('un repo pubblico non riceve nulla, né al collegamento né dopo', async () => {
    const { a } = await pair()
    visibility = 'public'
    const n = commits()
    await a.write('skills/note-viaggio/SKILL.md', md('due'))
    expect((await a.cloud.sync()).error?.code).toBe('public')
    visibility = 'unknown'
    expect((await a.cloud.sync()).error?.code).toBe('unverified')
    expect(commits()).toBe(n)
    const c = await pc('terzo')
    visibility = 'public'
    expect(await c.cloud.connect({ repo: REPO })).toMatchObject({ phase: 'off', error: { code: 'public' } })
    expect(c.settings.cloud.repo).toBeNull()
  })

  it('un archivio rifatto o spostato non svuota GitHub', async () => {
    const a = await pc('fisso')
    for (const n of ['uno', 'due', 'tre']) await a.skill(n, { 'SKILL.md': md(n, n) })
    await a.join()
    for (const n of ['uno', 'due', 'tre']) await a.drop(n)
    const s = await a.cloud.sync()
    expect(s.changes.filter((c) => c.kind === 'skill').map((c) => c.direction)).toEqual(['pull', 'pull', 'pull'])
    expect(s.gone).toHaveLength(3)
    // Con il consenso si tolgono davvero.
    const t = await a.cloud.removeRemote(['skill:tre'])
    expect(t.gone).toHaveLength(2)
    expect(onGithub()).not.toContain('skills/tre/SKILL.md')
    a.settings = { ...a.settings, ssotPath: a.at('nuovo') }
    await ensureArchive(a.at('nuovo'))
    await a.cloud.sync()
    expect(onGithub()).toContain('skills/uno/SKILL.md')
    await fs.rm(a.at('nuovo'), { recursive: true, force: true, maxRetries: 5 })
    expect((await a.cloud.sync()).error).toBeDefined()
    expect(onGithub()).toContain('skills/uno/SKILL.md')
  })

  it('un archivio rifatto con un solo elemento non elimina gli altri', async () => {
    const a = await pc('fisso')
    for (const n of ['uno', 'due']) await a.skill(n, { 'SKILL.md': md(n, n) })
    await a.join()
    await fs.rm(a.lib(), { recursive: true, force: true, maxRetries: 5 })
    await a.skill('uno', { 'SKILL.md': md('uno', 'uno') })
    expect(change(await a.cloud.sync(), 'skill:due')).toMatchObject({ direction: 'pull', change: 'added' })
    expect(onGithub()).toContain('skills/due/SKILL.md')
  })

  it('una copia vecchia dell’archivio non toglie eccezioni e non fa risalire testi superati', async () => {
    const { a, b } = await pair()
    const url = 'https://github.com/esempio/app'
    const [da, db] = [await a.repo('x/app', url), await b.repo('y/app', url)]
    await a.cloud.sync()
    await fs.cp(a.lib(), a.at('copia'), { recursive: true })
    const more = ['uno', 'due', 'tre']
    for (const n of more) await a.skill(n, { 'SKILL.md': md(n, n) })
    await a.write('skills/note-viaggio/SKILL.md', md('nuovo'))
    await a.scope(da, 'skill:uno', 'off')
    await a.cloud.sync()
    await b.cloud.sync()
    await b.take(more.map((n) => `skill:${n}`))
    await b.cloud.sync()
    expect((await loadManifest(b.lib()))!.repos[db]).toEqual({ off: ['skill:uno'] })
    await fs.rm(a.lib(), { recursive: true, force: true, maxRetries: 5 })
    await fs.rename(a.at('copia'), a.lib())
    const s = await a.cloud.sync()
    expect(s.gone).toHaveLength(3)
    expect(change(s, 'skill:note-viaggio')?.direction).toBe('conflict')
    expect(fromGithub('skills/note-viaggio/SKILL.md')).toBe(md('nuovo'))
    await b.cloud.sync()
    expect((await loadManifest(b.lib()))!.repos[db]).toEqual({ off: ['skill:uno'] })
  })

  it('tenuto solo qui, eliminato e poi ripreso: torna da GitHub', async () => {
    const { a, b } = await pair()
    await b.cloud.exclude(['skill:note-viaggio'], true)
    await b.drop('note-viaggio')
    expect((await b.cloud.sync()).skipped).toMatchObject([{ key: 'skill:note-viaggio', onGithub: true }])
    expect(change(await b.cloud.exclude(['skill:note-viaggio'], false), 'skill:note-viaggio')).toMatchObject({ direction: 'pull', change: 'added' })
    expect(onGithub()).toContain('skills/note-viaggio/SKILL.md')
    await a.cloud.sync()
    expect(existsSync(a.lib('skills', 'note-viaggio'))).toBe(true)
  })

  it('l’annullamento di un’eliminazione resta anche dopo un riavvio', async () => {
    const { a, b } = await pair()
    await a.drop('note-viaggio')
    await a.cloud.sync()
    await b.cloud.sync()
    const res = await b.take(['skill:note-viaggio'])
    await b.restart()
    const back = await b.engine.planRestore(res.backupId!)
    await b.engine.apply(back.id, back.actions.map((x) => x.id))
    await b.cloud.idle()
    await b.restart()
    expect(change(await b.cloud.sync(), 'skill:note-viaggio')).toMatchObject({ direction: 'pull', change: 'removed', held: true })
    expect(existsSync(b.lib('skills', 'note-viaggio'))).toBe(true)
    expect(onGithub().some((f) => f.startsWith('skills/'))).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('un manifest collegato resta un collegamento', async () => {
    const a = await pc('fisso')
    await ensureArchive(a.lib())
    await fs.rename(a.lib('polycontext.yaml'), a.at('vero.yaml'))
    await fs.symlink(a.at('vero.yaml'), a.lib('polycontext.yaml'))
    await saveManifest(a.lib(), (await loadManifest(a.lib()))!)
    expect((await fs.lstat(a.lib('polycontext.yaml'))).isSymbolicLink()).toBe(true)
  })

  it('un manifest troncato ferma tutto', async () => {
    const { a } = await pair()
    await a.skill('altra', { 'SKILL.md': md('x', 'altra') })
    await a.cloud.sync()
    const text = await a.read('polycontext.yaml')
    await a.write('polycontext.yaml', text.slice(0, text.indexOf('note-viaggio')))
    expect((await a.cloud.sync()).error?.code).toBe('local')
    expect(onGithub()).toEqual(expect.arrayContaining(['skills/altra/SKILL.md', 'skills/note-viaggio/SKILL.md']))
  })

  it('un annullamento è sul disco appena finisce, anche se l’app si chiude subito', async () => {
    const { a, b } = await pair()
    await a.write('skills/note-viaggio/run.sh', 'echo ciao\n')
    await a.cloud.sync()
    await b.cloud.sync()
    const res = await b.take(['skill:note-viaggio'])
    const back = await b.engine.planRestore(res.backupId!)
    await b.engine.apply(back.id, back.actions.map((x) => x.id))
    const saved = JSON.parse(await fs.readFile(b.at('userData', 'cloud', 'state.json'), 'utf8'))
    expect(Object.keys({ ...saved.undone, ...saved.held })).toContain('skill:note-viaggio')
  })

  it('un nome che si confonde con uno su GitHub ferma solo quell’elemento', async () => {
    const { a, b } = await pair()
    await a.skill('Grafici', { 'SKILL.md': md('a', 'Grafici') })
    await a.cloud.sync()
    await b.skill('grafici', { 'SKILL.md': md('b', 'grafici') })
    await b.skill('altra', { 'SKILL.md': md('b', 'altra') })
    const s = await b.cloud.sync()
    expect(s.error).toBeUndefined()
    expect(s.skipped.find((x) => x.key === 'skill:grafici')?.details[0]).toContain('Grafici')
    expect(onGithub()).toContain('skills/altra/SKILL.md')
  })

  it('due invii insieme: nessuno dei due si perde', async () => {
    const { a, b } = await pair()
    await a.skill('di-a', { 'SKILL.md': md('a', 'di-a') })
    await b.skill('di-b', { 'SKILL.md': md('b', 'di-b') })
    const [x, y] = await Promise.all([a.cloud.sync(), b.cloud.sync()])
    expect([x.error, y.error]).toEqual([undefined, undefined])
    expect(onGithub()).toEqual(expect.arrayContaining(['skills/di-a/SKILL.md', 'skills/di-b/SKILL.md', 'skills/note-viaggio/SKILL.md']))
  })

  it('«Tieni solo qui» lascia la copia su GitHub, che si toglie a parte', async () => {
    const { a, b } = await pair()
    const s = await a.cloud.exclude(['skill:note-viaggio'], true)
    expect(s.skipped.find((x) => x.key === 'skill:note-viaggio')).toMatchObject({ reason: 'excluded', onGithub: true })
    await a.write('skills/note-viaggio/SKILL.md', md('privata'))
    await a.cloud.sync()
    expect(fromGithub('skills/note-viaggio/SKILL.md')).toBe(md('uno'))
    // Eliminato qui dopo averlo tenuto solo qui: resta raggiungibile dalla vista.
    await a.restart()
    expect((await a.cloud.state()).stale).toBe(true)
    expect((await a.cloud.sync()).stale).toBeUndefined()
    await a.cloud.removeRemote(['skill:note-viaggio'])
    expect(onGithub().some((f) => f.startsWith('skills/'))).toBe(false)
    expect(existsSync(a.lib('skills', 'note-viaggio'))).toBe(true)
    await b.cloud.sync()
    expect(existsSync(b.lib('skills', 'note-viaggio'))).toBe(true)
  })

  it('scollegare lascia tutto com’è, e ricollegare non trova differenze', async () => {
    const { a } = await pair()
    expect(await a.cloud.disconnect()).toMatchObject({ phase: 'off', changes: [] })
    expect(existsSync(a.lib('skills', 'note-viaggio'))).toBe(true)
    expect((await a.join()).changes).toEqual([])
  })

  it('un repo sparito è un errore, non un’eliminazione', async () => {
    const { a } = await pair()
    await fs.rename(bare, `${bare}.via`)
    expect((await a.cloud.sync()).error).toBeDefined()
    expect(existsSync(a.lib('skills', 'note-viaggio'))).toBe(true)
  })
})

describe('plugin', () => {
  it('«Installa» esegue solo i comandi mostrati', async () => {
    const a = await pc('fisso')
    await a.skill('note-viaggio', { 'SKILL.md': md('uno') })
    await install(a, true)
    await a.join()
    const b = await pc('portatile')
    const calls: string[] = []
    b.client = async (app, args) => {
      calls.push([app, ...args].join(' '))
      await install(b, args[1] === 'install')
      return { ok: true, out: '' }
    }
    const { commands } = (await b.join()).plugins[0].apps[0]
    await expect(b.cloud.install([{ id: 'mappe@negozio', commands: [...commands, 'altro'] }])).rejects.toThrow(/è cambiato/)
    await expect(b.cloud.install([{ id: 'inventato@negozio', commands: [] }])).rejects.toThrow(/è cambiato/)
    expect(calls).toEqual([])
    const r = await b.cloud.install([{ id: 'mappe@negozio', commands }])
    expect(calls).toEqual(commands)
    expect(r.result).toMatchObject({ applied: 1, failed: [], skipped: [] })
    expect(r.state.plugins).toEqual([])
  })

  const install = async (p: Pc, on: boolean) => {
    await fs.mkdir(p.at('.claude', 'plugins'), { recursive: true })
    await fs.writeFile(p.at('.claude', 'plugins', 'known_marketplaces.json'), JSON.stringify({ negozio: { source: { source: 'github', repo: 'esempio/negozio' } } }))
    await fs.writeFile(p.at('.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: on ? { 'mappe@negozio': [{ scope: 'user', installPath: p.at('x'), version: '1' }] } : {} }))
    await fs.writeFile(p.at('.claude', 'settings.json'), JSON.stringify({ enabledPlugins: on ? { 'mappe@negozio': true } : {} }))
  }
  it('un PC nuovo elenca quelli che mancano; disinstallarne uno non lo toglie a chi lo ha ancora', async () => {
    const a = await pc('fisso')
    await a.skill('note-viaggio', { 'SKILL.md': md('uno') })
    await install(a, true)
    await a.join()
    const b = await pc('portatile')
    expect((await b.join()).plugins).toMatchObject([{ id: 'mappe@negozio', apps: [{ app: 'claude', enabled: true }] }])
    expect((await b.cloud.state()).plugins[0].apps[0].commands.join(' ')).toContain('esempio/negozio')
    await install(b, true)
    expect((await b.cloud.sync()).plugins).toEqual([])
    await install(b, false)
    await b.cloud.sync()
    await a.cloud.sync()
    expect(fromGithub('polycontext.json')).toContain('mappe@negozio')
    const n = commits()
    await b.cloud.sync()
    await a.cloud.sync()
    expect(commits()).toBe(n)
  })
})

describe('esclusioni e impostazioni', () => {
  it('arrivano da sole e nella forma di questo PC', async () => {
    const { a, b } = await pair()
    const [da, db] = [await a.repo('x/app', 'https://github.com/esempio/app'), await b.repo('y/app', 'https://github.com/esempio/app')]
    await a.ignored.set(`${da}|skill:note-viaggio|off`, true)
    a.settings = { ...a.settings, maxDepth: a.settings.maxDepth + 1 }
    await a.cloud.sync()
    await b.cloud.sync()
    expect(await b.ignored.raw()).toContain(`${db}|skill:note-viaggio|off`)
    expect(b.settings.maxDepth).toBe(a.settings.maxDepth)
    await b.ignored.set(`${db}|skill:note-viaggio|off`, false)
    await b.cloud.sync()
    await a.cloud.sync()
    expect(await a.ignored.raw()).not.toContain(`${da}|skill:note-viaggio|off`)
  })

  it('elenca le variabili d’ambiente che mancano, solo per nome', async () => {
    const a = await pc('fisso')
    await a.skill('note-viaggio', { 'SKILL.md': md('uno') })
    const m = (await loadManifest(a.lib()))!
    m.mcp.meteo = { targets: [] }
    await saveManifest(a.lib(), m)
    await a.write('mcp/meteo.yaml', 'transport: stdio\ncommand: npx\nargs: ["-y", "meteo-mcp"]\nenvVars: [METEO_KEY, PRESENTE]\n')
    a.env.PRESENTE = 'x'
    expect((await a.join()).missingEnv).toEqual([{ name: 'METEO_KEY', servers: ['meteo'] }])
  })
})
