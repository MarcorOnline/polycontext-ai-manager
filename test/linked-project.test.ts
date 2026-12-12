import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Settings, SyncPlan } from '../src/shared/types'
import { DEFAULT_SETTINGS } from '../src/main/core/settings'
import { withToolDirs } from '../src/main/core/toolPath'
import type { ResolvedPaths } from '../src/main/paths/resolver'
import { SyncEngine } from '../src/main/sync/engine'
import { pointsTo } from '../src/main/sync/fsops'
import { ensureArchive } from '../src/main/sync/store'

// Home finta: progetti raggiunti attraverso un link (una junction su Windows, come /var → /private/var su macOS).
let home: string
let engine: SyncEngine

const linkType = process.platform === 'win32' ? 'junction' : 'dir'
const H = {
  root: () => path.join(home, 'polycontext'),
  real: () => path.join(home, 'real'),
  link: () => path.join(home, 'link'),
  p: (n: string) => path.join(home, 'link', n)
}
const ids = (p: SyncPlan) => p.actions.map((a) => a.id)

beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-linked-'))
  const settings: Settings = { ...DEFAULT_SETTINGS, ssotPath: H.root(), sync: { watch: false, autoRealign: false, notify: false } }
  const paths: ResolvedPaths = {
    platform: process.platform,
    home,
    claude: { home: path.join(home, '.claude'), stateJson: path.join(home, '.claude.json'), desktopConfigs: [], desktopDataDirs: [] },
    codex: { home: path.join(home, '.codex'), agentsSkills: path.join(home, '.agents', 'skills') },
    orca: { claudeHomes: [], codexHomes: [] },
    machine: { claudeManaged: [], codex: [] }
  }
  await ensureArchive(H.root())
  for (const n of ['p1', 'p2']) {
    const dir = path.join(H.real(), n)
    await fs.mkdir(path.join(dir, '.git', 'info'), { recursive: true })
    await fs.writeFile(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    await fs.mkdir(path.join(dir, '.claude', 'skills', 'bar'), { recursive: true })
    await fs.writeFile(path.join(dir, '.claude', 'skills', 'bar', 'SKILL.md'), '---\nname: bar\ndescription: prova bar\n---\ncorpo\n')
  }
  await fs.symlink(H.real(), H.link(), linkType)
  engine = new SyncEngine({ userData: path.join(home, 'userData'), getSettings: () => settings, getPaths: async () => paths, getProjects: () => [H.p('p1'), H.p('p2')] })
  await engine.init()
})

afterAll(async () => {
  engine?.dispose()
  await fs.rm(home, { recursive: true, force: true })
})

describe('progetti raggiunti attraverso un link', () => {
  it('portando fuori una skill spenta di default, il collegamento nel repo prende il posto della copia', async () => {
    const bar = (await engine.candidates()).find((c) => c.key === 'skill:bar')!
    expect(bar).toBeDefined()
    const plan = await engine.planAdopt([{ key: bar.key, sourcePath: bar.copies[0].realPath, targets: ['claude'], offExcept: bar.projects }])
    expect(plan.actions.map((a) => a.op).sort()).toEqual(['adopt', 'repo', 'repo', 'retire', 'retire'])
    expect(plan.warnings.join('\n')).not.toMatch(/stesso nome/)
    const res = await engine.apply(plan.id, ids(plan))
    expect(res.failed).toEqual([])
    expect(res.skipped).toEqual([])
    for (const n of ['p1', 'p2']) expect(await pointsTo(path.join(H.p(n), '.claude', 'skills', 'bar'), path.join(H.root(), 'skills', 'bar'))).toBe(true)
  })
})

describe('PATH di un’app avviata dal Dock', () => {
  it('aggiunge in fondo le cartelle note che esistono, senza toccare il PATH su Windows', async () => {
    const h = path.join(home, 'fake-home')
    await fs.mkdir(path.join(h, '.local', 'bin'), { recursive: true })
    await fs.mkdir(path.join(h, '.nvm', 'versions', 'node', 'v20.11.0', 'bin'), { recursive: true })
    await fs.mkdir(path.join(h, '.nvm', 'versions', 'node', 'v22.3.1', 'bin'), { recursive: true })
    await fs.mkdir(path.join(h, 'npm-global', 'bin'), { recursive: true })
    await fs.writeFile(path.join(h, '.npmrc'), 'registry=https://registry.npmjs.org/\nprefix=~/npm-global\n')
    // Su Windows la home finta contiene "C:": si confronta la stringa, non le parti.
    const j = (...xs: string[]) => path.posix.join(h, ...xs)
    const out = withToolDirs('/usr/bin:/bin', h, 'darwin')
    expect(out.startsWith('/usr/bin:/bin:')).toBe(true)
    expect(out).toContain(j('.local', 'bin'))
    expect(out).toContain(j('npm-global', 'bin'))
    expect(out).toContain(j('.nvm', 'versions', 'node', 'v22.3.1', 'bin'))
    expect(out).not.toContain('v20.11.0')
    expect(out).not.toContain('.volta')
    // Già presente: non si ripete (solo dove la home non contiene "C:", che il separatore spezzerebbe).
    if (process.platform !== 'win32') expect(withToolDirs(`${j('.local', 'bin')}:/usr/bin`, h, 'darwin').split('.local/bin').length).toBe(2)
    expect(withToolDirs('C:\\a;C:\\b', h, 'win32')).toBe('C:\\a;C:\\b')
  })
})
