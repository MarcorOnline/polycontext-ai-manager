import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { installerSkills } from '../src/shared/installers'
import { inventorySets } from '../src/shared/inventorySets'
import type { Inventory, Settings, SyncPlan } from '../src/shared/types'
import { type CopilotSource, copilotTools } from '../src/main/copilot/tools'
import { isTracked } from '../src/main/core/gitIndex'
import { DEFAULT_SETTINGS } from '../src/main/core/settings'
import type { ResolvedPaths } from '../src/main/paths/resolver'
import { scan } from '../src/main/scanner'
import { skillOrigin } from '../src/main/scanner/origin'
import { SyncEngine } from '../src/main/sync/engine'
import { inspect } from '../src/main/sync/fsops'
import { ensureArchive, loadManifest } from '../src/main/sync/store'

// Home finta: skill locali copiate in più progetti (una versionata in git, una no) da portare fuori.
let home: string
let paths: ResolvedPaths
let engine: SyncEngine

const H = {
  root: () => path.join(home, 'polycontext'),
  tracked: () => path.join(home, 'repos', 'tracked'),
  loose: () => path.join(home, 'repos', 'loose'),
  solo: () => path.join(home, 'repos', 'solo'),
  authored: () => path.join(home, 'repos', 'authored'),
  backup: () => path.join(home, 'repos', 'backup-skill-copie-20261204'),
  kitA: () => path.join(home, 'repos', 'kit-a'),
  kitB: () => path.join(home, 'repos', 'kit-b')
}
const ids = (p: SyncPlan) => p.actions.map((a) => a.id)
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, stdio: 'pipe' })
const skill = async (dir: string, name: string, body = 'corpo') => {
  await fs.mkdir(path.join(dir, name), { recursive: true })
  await fs.writeFile(path.join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: prova ${name}\n---\n${body}\n`)
}
const sourceOf = async (key: string) => (await engine.candidates()).find((c) => c.key === key)

beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-local-'))
  const settings: Settings = { ...DEFAULT_SETTINGS, ssotPath: H.root(), sync: { watch: false, autoRealign: false, notify: false } }
  paths = {
    platform: process.platform,
    home,
    claude: { home: path.join(home, '.claude'), stateJson: path.join(home, '.claude.json'), desktopConfigs: [], desktopDataDirs: [] },
    codex: { home: path.join(home, '.codex'), agentsSkills: path.join(home, '.agents', 'skills') },
    orca: { claudeHomes: [], codexHomes: [] },
    machine: { claudeManaged: [], codex: [] }
  }
  await ensureArchive(H.root())
  // tracked: repo git con la skill versionata; loose: repo git con la skill non versionata.
  await skill(path.join(H.tracked(), '.claude', 'skills'), 'foo')
  await skill(path.join(H.tracked(), '.claude', 'skills'), 'gemella')
  git(H.tracked(), 'init', '-q')
  git(H.tracked(), 'add', '.')
  git(H.tracked(), 'commit', '-qm', 'skill')
  await skill(path.join(H.loose(), '.claude', 'skills'), 'foo')
  await skill(path.join(H.loose(), '.claude', 'skills'), 'gemella', 'altra versione')
  git(H.loose(), 'init', '-q')
  // solo: una skill in un progetto solo, resta locale. authored: sorgente in skills/ con .claude/skills collegato.
  await skill(path.join(H.solo(), '.claude', 'skills'), 'unica')
  await skill(path.join(H.authored(), 'skills'), 'foo')
  await fs.mkdir(path.join(H.authored(), '.claude'), { recursive: true })
  await fs.symlink(path.join(H.authored(), 'skills'), path.join(H.authored(), '.claude', 'skills'), 'junction')
  await skill(path.join(H.backup(), '.claude', 'skills'), 'foo')
  engine = new SyncEngine({
    userData: path.join(home, 'userData'),
    getSettings: () => settings,
    getPaths: async () => paths,
    getProjects: () => [H.tracked(), H.loose(), H.solo(), H.authored(), H.backup(), H.kitA(), H.kitB(), home]
  })
  await engine.init()
})

afterAll(async () => {
  engine?.dispose()
  await fs.rm(home, { recursive: true, force: true })
})

describe('index di git', () => {
  it('riconosce i file tracciati, anche con l’index in formato 4', async () => {
    expect(await isTracked(path.join(H.tracked(), '.claude', 'skills', 'foo'))).toBe(true)
    expect(await isTracked(path.join(H.tracked(), '.claude', 'skills', 'fo'))).toBe(false)
    expect(await isTracked(path.join(H.loose(), '.claude', 'skills', 'foo'))).toBe(false)
    expect(await isTracked(path.join(H.solo(), '.claude', 'skills', 'unica'))).toBe(false)
    const v4 = path.join(home, 'v4')
    await skill(path.join(v4, '.claude', 'skills'), 'aaa-lunga-skill')
    await skill(path.join(v4, '.claude', 'skills'), 'aaa-lunga-skill-due')
    await skill(path.join(v4, 'docs'), 'zzz')
    git(v4, 'init', '-q')
    git(v4, 'update-index', '--index-version', '4')
    git(v4, 'add', '.')
    expect(await isTracked(path.join(v4, '.claude', 'skills', 'aaa-lunga-skill-due'))).toBe(true)
    expect(await isTracked(path.join(v4, 'docs', 'zzz', 'SKILL.md'))).toBe(true)
    expect(await isTracked(path.join(v4, '.claude', 'skills', 'aaa'))).toBe(false)
  })
})

describe('origine delle skill', () => {
  it('legge il manifest dell’installatore e si accorge delle modifiche', async () => {
    const dir = path.join(home, 'orig', '.claude', 'skills')
    await skill(dir, 'kit-x')
    const text = await fs.readFile(path.join(dir, 'kit-x', 'SKILL.md'))
    const sha = createHash('sha256').update(text).digest('hex')
    await fs.writeFile(path.join(dir, '.acme-blueprints.json'), JSON.stringify({ app: 'acme-blueprints', version: '0.4.0', files: { 'kit-x/SKILL.md': sha } }))
    expect(await skillOrigin(path.join(dir, 'kit-x'), text.toString())).toEqual({ label: 'acme-blueprints 0.4.0', modified: false })
    await fs.appendFile(path.join(dir, 'kit-x', 'SKILL.md'), 'ritocco\n')
    expect((await skillOrigin(path.join(dir, 'kit-x'), ''))?.modified).toBe(true)
  })

  it('riconosce spec-kit e la versione del progetto', async () => {
    const proj = path.join(home, 'spec')
    await fs.mkdir(path.join(proj, '.specify'), { recursive: true })
    await fs.writeFile(path.join(proj, '.specify', 'init-options.json'), JSON.stringify({ speckit_version: '1.1.0' }))
    const text = '---\nname: speckit-plan\nmetadata:\n  author: "github-spec-kit"\n---\n'
    expect(await skillOrigin(path.join(proj, '.claude', 'skills', 'speckit-plan'), text, proj)).toEqual({ label: 'spec-kit 1.1.0' })
    expect(await skillOrigin(path.join(proj, '.claude', 'skills', 'altra'), '---\nname: altra\n---\n', proj)).toBeUndefined()
  })
})

describe('skill locali da portare fuori', () => {
  it('propone solo le skill copiate in più progetti, senza home, backup e sorgenti', async () => {
    expect(await sourceOf('skill:unica')).toBeUndefined()
    const foo = (await sourceOf('skill:foo'))!
    expect(foo.projects?.map((p) => p.toLowerCase()).sort()).toEqual([H.loose(), H.tracked()].map((p) => p.toLowerCase()).sort())
    expect(foo.copies.map((x) => x.project?.toLowerCase())).not.toContain(H.backup().toLowerCase())
    expect(foo.copies.find((x) => x.authored)?.realPath.toLowerCase()).toBe(path.join(H.authored(), 'skills', 'foo').toLowerCase())
    expect(foo.copies.find((x) => x.tracked)?.project?.toLowerCase()).toBe(H.tracked().toLowerCase())
    expect(foo.defaultTargets).toEqual(['claude'])
    const n = foo.notes!.join('\n')
    expect(n).toMatch(/copiata in 2 progetti/)
    expect(n).toMatch(/versionata in git in tracked/)
    expect(n).toMatch(/sorgente scritta nel repo authored/)
    expect((await sourceOf('skill:gemella'))!.identical).toBe(false)
  })

  it('porta fuori spenta di default: copie nel backup, collegamento dove non è versionata', async () => {
    const foo = (await sourceOf('skill:foo'))!
    const src = foo.copies.find((x) => x.project?.toLowerCase() === H.loose().toLowerCase())!
    const plan = await engine.planAdopt([{ key: foo.key, sourcePath: src.realPath, targets: ['claude'], offExcept: foo.projects }])
    expect(plan.actions.map((a) => a.op).sort()).toEqual(['adopt', 'repo', 'retire', 'retire'])
    expect(plan.actions.find((a) => a.op === 'repo')!.path.toLowerCase()).toBe(path.join(H.loose(), '.claude', 'skills', 'foo').toLowerCase())
    expect(plan.actions.some((a) => a.path.toLowerCase().startsWith(H.authored().toLowerCase()))).toBe(false)
    const w = plan.warnings.join('\n')
    expect(w).toMatch(/versionata in git\. Dopo l'applicazione git le vede come eliminate: committa la rimozione/)
    expect(w).toMatch(/ancora versionata in git: committa la rimozione, poi il riallineamento crea il collegamento/)

    // Senza l'adozione le copie restano dove sono.
    const partial = await engine.apply(plan.id, ids(plan).filter((id) => !id.startsWith('adopt:')))
    expect(partial.skipped.every((s) => s.reason === "serve anche l'adozione nell'archivio")).toBe(true)
    expect((await inspect(path.join(H.tracked(), '.claude', 'skills', 'foo'))).kind).toBe('dir')

    const again = await engine.planAdopt([{ key: foo.key, sourcePath: src.realPath, targets: ['claude'], offExcept: foo.projects }])
    const res = await engine.apply(again.id, ids(again))
    expect(res.failed).toEqual([])
    expect(res.skipped).toEqual([])
    const m = (await loadManifest(H.root()))!
    expect(m.skills.foo).toEqual({ targets: ['claude'], default: 'off' })
    for (const r of [H.tracked(), H.loose()]) expect(Object.entries(m.repos).find(([k]) => k.toLowerCase() === r.toLowerCase())?.[1].on).toEqual(['skill:foo'])
    expect((await inspect(path.join(home, '.claude', 'skills', 'foo'))).kind).toBe('missing')
    expect((await inspect(path.join(H.tracked(), '.claude', 'skills', 'foo'))).kind).toBe('missing')
    expect((await inspect(path.join(H.loose(), '.claude', 'skills', 'foo'))).kind).toBe('link')
    expect(await fs.readFile(path.join(H.loose(), '.git', 'info', 'exclude'), 'utf8')).toMatch(/\/\.claude\/skills\/foo/)
    expect((await inspect(path.join(H.authored(), 'skills', 'foo'))).kind).toBe('dir')
    expect(await sourceOf('skill:foo')).toBeUndefined()

    // Dopo il commit della rimozione il riallineamento crea il collegamento anche nel repo versionato.
    git(H.tracked(), 'commit', '-qam', 'via foo')
    const realign = await engine.planRealign()
    expect(realign.actions.map((a) => a.path.toLowerCase())).toContain(path.join(H.tracked(), '.claude', 'skills', 'foo').toLowerCase())
  })

  it('porta fuori accesa ovunque: collegamento utente e copie nel backup', async () => {
    const g = (await sourceOf('skill:gemella'))!
    const src = g.copies.find((x) => x.project?.toLowerCase() === H.tracked().toLowerCase())!
    const plan = await engine.planAdopt([{ key: g.key, sourcePath: src.realPath, targets: ['claude'] }])
    expect(plan.actions.map((a) => a.op).sort()).toEqual(['adopt', 'link', 'retire', 'retire'])
    const res = await engine.apply(plan.id, ids(plan))
    expect(res.failed).toEqual([])
    expect((await loadManifest(H.root()))!.skills.gemella).toEqual({ targets: ['claude'] })
    expect((await inspect(path.join(home, '.claude', 'skills', 'gemella'))).kind).toBe('link')
    for (const r of [H.tracked(), H.loose()]) expect((await inspect(path.join(r, '.claude', 'skills', 'gemella'))).kind).toBe('missing')
    expect(await fs.readFile(path.join(H.root(), 'skills', 'gemella', 'SKILL.md'), 'utf8')).toMatch(/^corpo/m)
  })
})

describe('skill di un installatore: restano nei progetti', () => {
  const same = (a: string[] | undefined, b: string[]) => expect(a?.map((p) => p.toLowerCase()).sort()).toEqual(b.map((p) => p.toLowerCase()).sort())
  let inv: Inventory

  // Due progetti con le stesse skill versionate in git: speckit-* da spec-kit, le altre dal manifest di acme-kit.
  beforeAll(async () => {
    for (const [proj, version] of [[H.kitA(), '1.1.0'], [H.kitB(), '1.2.0']]) {
      const dir = path.join(proj, '.claude', 'skills')
      for (const n of ['speckit-piano', 'speckit-prove']) {
        await fs.mkdir(path.join(dir, n), { recursive: true })
        await fs.writeFile(path.join(dir, n, 'SKILL.md'), `---\nname: ${n}\ndescription: prova ${n}\nmetadata:\n  author: "github-spec-kit"\n---\ncorpo\n`)
      }
      await fs.mkdir(path.join(proj, '.specify'))
      await fs.writeFile(path.join(proj, '.specify', 'init-options.json'), JSON.stringify({ speckit_version: version }))
      const files: Record<string, string> = {}
      for (const n of ['acme-rivedi', 'mista', 'in-due', 'quasi']) {
        await skill(dir, n)
        files[`${n}/SKILL.md`] = createHash('sha256').update(await fs.readFile(path.join(dir, n, 'SKILL.md'))).digest('hex')
      }
      await fs.writeFile(path.join(dir, '.acme-kit.json'), JSON.stringify({ app: 'acme-kit', version: '2.0.0', files }))
      git(proj, 'init', '-q')
      git(proj, 'add', '.')
      git(proj, 'commit', '-qm', 'skill')
    }
    await fs.appendFile(path.join(H.kitB(), '.claude', 'skills', 'acme-rivedi', 'SKILL.md'), 'ritocco\n')
    // Copie scritte a mano con gli stessi nomi: per l'utente, in due progetti, in uno solo.
    await skill(path.join(home, '.claude', 'skills'), 'mista', 'scritta a mano')
    for (const p of [H.loose(), H.solo()]) await skill(path.join(p, '.claude', 'skills'), 'in-due', 'scritta a mano')
    await skill(path.join(H.solo(), '.claude', 'skills'), 'quasi', 'scritta a mano')
    // Skill in .agents/skills con il manifest lì, e .claude/skills con un collegamento a ciascuna.
    for (const p of [H.kitA(), H.kitB()]) {
      const agents = path.join(p, '.agents', 'skills')
      await skill(agents, 'collegata')
      await fs.writeFile(path.join(agents, '.acme-kit.json'), JSON.stringify({ app: 'acme-kit', files: { 'collegata/SKILL.md': 'x' } }))
      await fs.symlink(path.join(agents, 'collegata'), path.join(p, '.claude', 'skills', 'collegata'), 'junction')
    }
    inv = (await scan({ roots: [path.join(home, 'repos')], excludeDirs: [], maxDepth: 2 }, paths)).inventory
  })

  it('non sono candidate, nemmeno versionate in git o ritoccate, e si vedono come gestite', async () => {
    const keys = (await engine.candidates()).map((c) => c.key)
    for (const n of ['speckit-piano', 'speckit-prove', 'acme-rivedi', 'collegata']) expect(keys).not.toContain(`skill:${n}`)
    const list = installerSkills(inv)
    expect(list.map((x) => [x.installer, x.skills])).toEqual([
      ['acme-kit', ['acme-rivedi', 'collegata', 'in-due', 'mista', 'quasi']],
      ['spec-kit', ['speckit-piano', 'speckit-prove']]
    ])
    for (const x of list) same(x.projects, [H.kitA(), H.kitB()])
    // Quelle già in archivio seguono le regole di sempre; un server MCP con lo stesso nome non c'entra.
    const library = [{ kind: 'skill' as const, name: 'speckit-piano' }, { kind: 'mcp' as const, name: 'speckit-prove' }]
    expect(installerSkills(inv, library)[1].skills).toEqual(['speckit-prove'])
  })

  it('accanto a una copia dell’utente si propone solo quella', async () => {
    const c = (await sourceOf('skill:mista'))!
    expect(c.copies.map((x) => x.target)).toEqual(['claude'])
    expect(c.projects).toBeUndefined()
    expect(c.notes).toEqual(['in 2 progetti la gestisce acme-kit: lì resta com’è'])
    const plan = await engine.planAdopt([{ key: c.key, sourcePath: c.copies[0].realPath, targets: ['claude'] }])
    expect(plan.actions.map((a) => a.op).sort()).toEqual(['adopt', 'replace'])
    expect(plan.actions.some((a) => a.path.toLowerCase().includes('kit-'))).toBe(false)
  })

  it('per le copie scritte a mano nei progetti valgono le regole di sempre', async () => {
    const c = (await sourceOf('skill:in-due'))!
    same(c.projects, [H.loose(), H.solo()])
    same(c.copies.map((x) => x.project!), [H.loose(), H.solo()])
    expect(c.identical).toBe(true)
    expect(c.notes!.join('\n')).toMatch(/copiata in 2 progetti\n[\s\S]*in 2 progetti la gestisce acme-kit/)
    expect(await sourceOf('skill:quasi')).toBeUndefined() // a mano in un progetto solo
  })

  it('chieste per chiave o dalla vista Agenti si rifiutano con il motivo', async () => {
    const dir = path.join(H.kitA(), '.claude', 'skills', 'speckit-piano')
    const plan = await engine.planAdopt([{ key: 'skill:speckit-piano', sourcePath: dir, targets: ['claude'] }])
    expect(plan.actions).toEqual([])
    expect(plan.warnings).toEqual(['skill:speckit-piano: nei progetti la gestisce e la aggiorna spec-kit, quindi non va in archivio'])
    const repo = inv.projects.find((p) => p.path.toLowerCase() === H.kitA().toLowerCase())!.path
    const { columns } = inventorySets(inv, new Map(), await engine.getStatus(), repo)
    const pack = columns.find((c) => c.app === 'claude')!.packages.find((p) => p.name === 'speckit-piano')!
    expect(pack.reason).toBe('Gestita da spec-kit nel progetto: la aggiorna lui.')
    await expect(engine.planShare(inv, 'claude', pack.entries[0].inst.id, repo)).rejects.toThrow(/Gestita da spec-kit/)
    expect((await inspect(dir)).kind).toBe('dir')
  })

  it('il copilota le vede a parte, fuori dal conto dei candidati', async () => {
    const src = { inventory: () => inv, adoptCandidates: () => engine.candidates(), syncStatus: () => engine.getStatus() } as unknown as CopilotSource
    const r = (await copilotTools(src).find((t) => t.name === 'candidati_adozione')!.run({ chiave: 'skill:speckit-piano' })) as Record<string, unknown>
    expect(r).toMatchObject({ totale: 0, candidati: [], gestiteDaInstallatori: [{ installatore: 'spec-kit', skill: ['speckit-piano'], progetti: 2 }] })
  })
})

describe('installatori che riscrivono una skill già portata fuori', () => {
  it('avvisa una volta sola quando scrive nell’archivio attraverso il collegamento', async () => {
    const dir = path.join(H.loose(), '.claude', 'skills')
    const text = '---\nname: foo\ndescription: prova foo\n---\nversione dell’installatore\n'
    // L'installatore riscrive la skill (attraverso la junction) e il suo manifest, dopo il collegamento.
    await fs.writeFile(path.join(dir, 'foo', 'SKILL.md'), text)
    const manifest = path.join(dir, '.acme-blueprints.json')
    await fs.writeFile(manifest, JSON.stringify({ app: 'acme-blueprints', version: '0.5.0', files: { 'foo/SKILL.md': createHash('sha256').update(text).digest('hex') } }))
    const later = new Date(Date.now() + 60_000)
    await fs.utimes(manifest, later, later)
    const notices: string[] = []
    engine.on('notice', (n) => notices.push(`${n.title}\n${n.detail}`))
    await engine.verifyAndHeal('watcher')
    expect(notices.join('\n')).toMatch(/riscritta da un installatore[\s\S]*foo: acme-blueprints 0\.5\.0 ha riscritto la skill attraverso il collegamento/)
    expect((await engine.getLog(20)).some((e) => e.op === 'conflict' && e.itemKey === 'skill:foo')).toBe(true)
    expect(execFileSync('git', ['log', '-1', '--format=%s'], { cwd: H.root() }).toString()).toMatch(/foo riscritta da acme-blueprints 0\.5\.0/)
    // Già segnalato: niente di nuovo, finché l'installatore non riscrive ancora.
    notices.length = 0
    await engine.verifyAndHeal('watcher')
    expect(notices.join('\n')).not.toMatch(/installatore/)
  })

  it('segnala la copia rimessa nel repo accanto alla skill dell’archivio', async () => {
    await skill(path.join(H.loose(), '.claude', 'skills'), 'gemella')
    const st = await engine.refresh()
    expect(st.reinstalled?.join('\n')).toMatch(/^gemella: copia in .*loose.*: qui potrebbe essere caricata insieme alla copia generale dell’archivio\. Verifica quale copia usa il progetto/m)
  })
})

describe('server MCP nei .mcp.json dei progetti', () => {
  it('copiato in due progetti: candidato spento di default, il piano toglie le voci dai .mcp.json', async () => {
    const def = { command: 'npx', args: ['-y', 'brevo-mcp'] }
    const write = (p: string, servers: Record<string, unknown>) => fs.writeFile(path.join(p, '.mcp.json'), JSON.stringify({ mcpServers: servers }, null, 2) + '\n')
    await write(H.tracked(), { 'brevo-x': def, locale: { command: 'node', args: ['${CLAUDE_PROJECT_DIR}/srv.js'] } })
    git(H.tracked(), 'add', '.mcp.json')
    git(H.tracked(), 'commit', '-qm', 'mcp')
    await write(H.loose(), { 'brevo-x': def, locale: { command: 'node', args: ['${CLAUDE_PROJECT_DIR}/srv.js'] } })
    await write(H.solo(), { 'solo-qui': def })

    expect(await sourceOf('mcp:solo-qui')).toBeUndefined() // un progetto solo: resta locale
    expect(await sourceOf('mcp:locale')).toBeUndefined() // dipende dalla cartella del progetto
    const c = (await sourceOf('mcp:brevo-x'))!
    expect(c.identical).toBe(true)
    expect(c.projects?.map((p) => p.toLowerCase()).sort()).toEqual([H.loose(), H.tracked()].map((p) => p.toLowerCase()).sort())
    expect(c.notes!.join('\n')).toMatch(/nel \.mcp\.json di 2 progetti[\s\S]*versionato in git in tracked/)

    const plan = await engine.planAdopt([{ key: c.key, sourcePath: c.copies[0].realPath, targets: ['mcp-claude'], offExcept: c.projects }])
    const removals = plan.actions.filter((a) => a.op === 'repo' && a.path.endsWith('.mcp.json'))
    expect(removals.map((a) => a.path.toLowerCase()).sort()).toEqual([H.loose(), H.tracked()].map((p) => path.join(p, '.mcp.json').toLowerCase()).sort())
    expect(plan.warnings.join('\n')).toMatch(/\.mcp\.json è versionato in git: dopo l'applicazione committa la modifica/)
    const res = await engine.apply(plan.id, ids(plan))
    expect(res.failed).toEqual([])
    for (const r of [H.tracked(), H.loose()]) {
      const j = JSON.parse(await fs.readFile(path.join(r, '.mcp.json'), 'utf8'))
      expect(Object.keys(j.mcpServers)).toEqual(['locale'])
    }
    expect((await loadManifest(H.root()))!.mcp['brevo-x']).toMatchObject({ default: 'off' })
    // Acceso nei due progetti dall'archivio: voce del progetto in ~/.claude.json.
    const state = JSON.parse(await fs.readFile(paths.claude.stateJson, 'utf8'))
    const on = Object.entries(state.projects ?? {}).filter(([, v]) => (v as { mcpServers?: Record<string, unknown> }).mcpServers?.['brevo-x'])
    expect(on).toHaveLength(2)
  })
})
