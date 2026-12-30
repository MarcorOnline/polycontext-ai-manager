import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { OrcaMcpProfile, Settings, SyncPlan } from '../src/shared/types'
import { DEFAULT_SETTINGS } from '../src/main/core/settings'
import type { ResolvedPaths } from '../src/main/paths/resolver'
import { scan } from '../src/main/scanner'
import { SyncEngine } from '../src/main/sync/engine'
import { toClaude, writeDef, type McpDef } from '../src/main/sync/mcp'
import { orcaCommand } from '../src/main/sync/orcaMcp'
import { ensureArchive, saveManifest } from '../src/main/sync/store'
import { orcaClaudeSession, orcaCodexSync } from './orcaSim'

// Home finta con due profili Claude e due account Codex di Orca. Orca è simulata (orcaSim.ts): PolyContext non deve mai scrivere nei suoi file.
const redesign: McpDef = { transport: 'stdio', command: 'node', args: ['C:/strumenti/re design/server.js'] }
const brevo: McpDef = { transport: 'http', url: 'https://brevo.example/mcp', bearerTokenEnvVar: 'BREVO_API_KEY' }
const vetrina: McpDef = { transport: 'http', url: 'https://vetrina.example/mcp' }
const mio = { type: 'http', url: 'https://mio.example/mcp', headers: { Authorization: 'Bearer valore-segreto-mio' } }

let home: string
let settings: Settings
let paths: ResolvedPaths
let engine: SyncEngine

const fwd = (p: string) => p.replace(/\\/g, '/')
const at = (...p: string[]) => path.join(home, ...p)
const repo = (n: string) => at('repos', n)
const claudeJson = () => at('.claude.json')
const claudeHome = (id: string) => at('orca', 'claude-profiles', id, 'home')
const codexHome = (id: string) => at('orca', 'codex-accounts', id, 'home')
const localSettings = (dir: string) => path.join(dir, '.claude', 'settings.local.json')
const readJson = async (p: string) => JSON.parse(await fs.readFile(p, 'utf8'))
const ids = (p: SyncPlan) => p.actions.map((a) => a.id)

async function edit(file: string, f: (j: any) => void) {
  const j = await readJson(file)
  f(j)
  await fs.writeFile(file, JSON.stringify(j, null, 2))
}

async function gitRepo(dir: string) {
  await fs.mkdir(path.join(dir, '.git', 'info'), { recursive: true })
  await fs.writeFile(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
}

async function addWorktree(main: string, wt: string) {
  const meta = path.join(main, '.git', 'worktrees', path.basename(wt))
  await fs.mkdir(meta, { recursive: true })
  await fs.mkdir(wt, { recursive: true })
  await fs.writeFile(path.join(meta, 'gitdir'), fwd(path.join(wt, '.git')) + '\n')
  await fs.writeFile(path.join(meta, 'commondir'), '../..\n')
  await fs.writeFile(path.join(wt, '.git'), `gitdir: ${fwd(meta)}\n`)
}

/** Tutti i file di Orca con il loro contenuto. */
async function orcaFiles(): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const f of await fs.readdir(at('orca'), { recursive: true, withFileTypes: true }))
    if (f.isFile()) out[path.join(f.parentPath, f.name)] = await fs.readFile(path.join(f.parentPath, f.name), 'utf8')
  return out
}

async function apply(plan: SyncPlan) {
  const before = await orcaFiles()
  const res = await engine.apply(plan.id, ids(plan))
  expect(res.failed).toEqual([])
  expect(res.skipped).toEqual([])
  expect(await orcaFiles()).toEqual(before)
  return res
}

const claudeSessions = () => Promise.all(['c1', 'c2'].map((id) => orcaClaudeSession(claudeJson(), claudeHome(id))))
const codexSync = (...accounts: string[]) => Promise.all(accounts.map((id) => orcaCodexSync(at('.codex'), codexHome(id))))
const profile = async (account: string): Promise<OrcaMcpProfile> => (await engine.refresh()).orcaMcp!.find((p) => p.account === account)!
/** Le righe da sistemare, in breve: nome@repo voluto/effettivo stato. */
const open = (p: OrcaMcpProfile) => p.rows.filter((r) => r.state !== 'ok').map((r) => `${r.name}${r.dir ? `@${path.basename(r.dir)}` : ''} ${r.want}/${r.now} ${r.state}`)

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-orca-'))
  settings = { ...DEFAULT_SETTINGS, ssotPath: at('polycontext'), sync: { watch: false, autoRealign: true, notify: false } }
  paths = {
    platform: process.platform,
    home,
    claude: { home: at('.claude'), stateJson: claudeJson(), desktopConfigs: [], desktopDataDirs: [] },
    codex: { home: at('.codex'), agentsSkills: at('.agents', 'skills') },
    orca: { claudeHomes: ['c1', 'c2'].map(claudeHome), codexHomes: [...['x1', 'x2'].map(codexHome), at('orca', 'codex-runtime-home', 'home')] },
    machine: { claudeManaged: [], codex: [] }
  }
  const root = at('polycontext')
  await ensureArchive(root)
  for (const [name, def] of Object.entries({ redesign, brevo, vetrina })) await writeDef(path.join(root, 'mcp', `${name}.yaml`), def)
  const targets = ['mcp-claude' as const, 'mcp-codex' as const]
  await saveManifest(root, { version: 1, skills: {}, instructions: {}, mcp: { redesign: { targets }, brevo: { targets }, vetrina: { targets } }, repos: {} })
  for (const n of ['p1', 'p2', 'p3', 'altro']) await gitRepo(repo(n))
  await addWorktree(repo('p1'), at('wt', 'p1-feature'))
  await fs.mkdir(at('.codex'), { recursive: true })
  await fs.mkdir(at('.claude'), { recursive: true })
  await fs.writeFile(at('.codex', 'config.toml'), 'model = "gpt"\n')
  await fs.writeFile(claudeJson(), '{}')
  engine = new SyncEngine({ userData: at('userdata'), getSettings: () => settings, getPaths: async () => paths })
  await engine.init()
  // Tutto acceso ovunque, poi Orca copia. Nel primo profilo c'è anche un server dell'utente con le sue credenziali.
  await fs.mkdir(claudeHome('c1'), { recursive: true })
  await fs.writeFile(path.join(claudeHome('c1'), '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'a@finta.invalid' }, mcpServers: { mio } }))
  await fs.writeFile(path.join(claudeHome('c1'), '.credentials.json'), '{"mcpOAuth":{"brevo":"finto"}}')
  await fs.mkdir(at('orca', 'claude-profiles', 'c2', 'home'), { recursive: true })
  const plan = await engine.planRealign()
  expect((await engine.apply(plan.id, ids(plan))).failed).toEqual([])
  await claudeSessions()
  await codexSync('x1', 'x2')
})

afterEach(async () => {
  engine.dispose()
  await fs.rm(home, { recursive: true, force: true })
})

const offExceptP = (name: string) => [{ key: `mcp:${name}`, value: 'off' as const }, ...['p1', 'p2', 'p3'].map((r) => ({ key: `mcp:${name}`, repo: repo(r), value: 'on' as const }))]

describe('server MCP nei profili di Orca', () => {
  it('spento di default e acceso in tre repo: ogni profilo ha il suo stato, e il residuo si toglie solo a mano', async () => {
    const plan = await engine.planScope(offExceptP('redesign'))
    const w = plan.warnings.join('\n')
    expect(w).toMatch(/Orca·Claude \(profilo c1\): dopo l'applicazione resta da sistemare a mano redesign,/)
    expect(w).toMatch(/Orca·Claude \(profilo c2\): dopo/)
    expect(w).toMatch(/Orca·Codex \(account x1\): si allinea da solo/)
    expect(w).not.toMatch(/brevo|vetrina|runtime/)
    await apply(plan)

    // Prima che Orca riparta: Codex aspetta, Claude ha il server utente da togliere a mano.
    expect(open(await profile('x1'))).toEqual(['redesign off/on waiting', ...['p1', 'p2', 'p3'].map((r) => `redesign@${r} on/on waiting`)])
    // Un account usato, l'altro no: gli stati restano separati.
    await codexSync('x1')
    expect(open(await profile('x1'))).toEqual([])
    expect(open(await profile('x2'))).toContain('redesign off/on waiting')
    await claudeSessions()
    for (const id of ['c1', 'c2']) {
      const p = await profile(id)
      expect(open(p).filter((r) => r.startsWith('redesign'))).toEqual(['redesign off/on manual'])
      const row = p.rows.find((r) => r.name === 'redesign' && !r.dir)!
      expect(row.command).toContain('claude mcp remove --scope user \'redesign\'')
      expect(row.command).toContain(claudeHome(id))
    }
    // Le note dell'elemento dicono la stessa cosa, e i nomi degli altri server dell'utente non compaiono mai.
    const st = await engine.refresh()
    expect(st.items.find((i) => i.name === 'redesign')!.notes!.join('\n')).toMatch(/profilo c1\): redesign resta acceso in ogni repo/)
    expect(JSON.stringify(st)).not.toMatch(/valore-segreto|mio\.example|finta\.invalid/)

    // Quello che fa il comando. Alla sessione dopo Orca non lo rimette, e nei tre repo resta acceso.
    await edit(path.join(claudeHome('c1'), '.claude.json'), (j) => delete j.mcpServers.redesign)
    await claudeSessions()
    const c1 = await profile('c1')
    expect(open(c1).filter((r) => r.startsWith('redesign'))).toEqual([])
    expect(c1.rows.filter((r) => r.name === 'redesign' && r.dir).map((r) => r.now)).toEqual(['on', 'on', 'on'])
    expect(open(await profile('c2'))).toContain('redesign off/on manual')
    expect((await readJson(path.join(claudeHome('c1'), '.claude.json'))).mcpServers.mio).toEqual(mio)
    // Nel worktree Claude usa la voce del repo principale: niente righe doppie.
    expect(c1.rows.some((r) => r.dir?.includes('p1-feature'))).toBe(false)
  })

  it('le credenziali che Orca non copia: il comando le rimette come riferimento a una variabile', async () => {
    await apply(await engine.planScope(offExceptP('brevo')))
    await claudeSessions()
    let p = await profile('c1')
    expect(open(p)).toEqual(['brevo off/on manual', ...['p1', 'p2', 'p3'].map((r) => `brevo@${r} on/on manual`)])
    const row = p.rows.find((r) => r.name === 'brevo' && r.dir === repo('p1'))!
    expect(row.detail).toMatch(/senza Authorization/)
    expect(row.command).toContain("claude mcp remove --scope local 'brevo'")
    expect(row.command).toContain("claude mcp add --scope local --transport http 'brevo' 'https://brevo.example/mcp' --header 'Authorization: Bearer ${BREVO_API_KEY}'")
    expect(row.command).toContain(repo('p1'))
    // Il comando unico del profilo comprende tutte le righe.
    for (const r of ['p1', 'p2', 'p3']) expect(p.command).toContain(repo(r))
    expect(p.command!.match(/claude mcp remove --scope user/g)).toHaveLength(1)

    // Quello che fanno i comandi: poi Orca non tocca più la voce.
    await edit(path.join(claudeHome('c1'), '.claude.json'), (j) => {
      delete j.mcpServers.brevo
      for (const r of ['p1', 'p2', 'p3']) j.projects[fwd(repo(r))].mcpServers.brevo = toClaude(brevo)
    })
    await claudeSessions()
    p = await profile('c1')
    expect(open(p)).toEqual([])
    expect(p.command).toBeUndefined()
  })

  it('acceso di default e spento in un repo: deniedMcpServers vale anche in Orca, nel repo e nei worktree, con backup e ripristino', async () => {
    // Regole scritte a mano: restano com'erano.
    await fs.mkdir(path.dirname(localSettings(repo('p1'))), { recursive: true })
    const mine = { permissions: { allow: ['Read'] }, deniedMcpServers: [{ serverUrl: 'https://vietato.example/*' }] }
    await fs.writeFile(localSettings(repo('p1')), JSON.stringify(mine))
    const plan = await engine.planScope([{ key: 'mcp:vetrina', repo: repo('p1'), value: 'off' }])
    expect(plan.actions.filter((a) => /deniedMcpServers/.test(a.detail)).map((a) => a.path).sort()).toEqual([localSettings(repo('p1')), localSettings(at('wt', 'p1-feature'))].sort())
    expect(plan.actions.filter((a) => /deniedMcpServers/.test(a.detail)).every((a) => a.backup && !a.auto)).toBe(true)
    const res = await apply(plan)
    expect(await readJson(localSettings(repo('p1')))).toEqual({ ...mine, deniedMcpServers: [...mine.deniedMcpServers, { serverName: 'vetrina' }] })
    expect(await readJson(localSettings(at('wt', 'p1-feature')))).toEqual({ deniedMcpServers: [{ serverName: 'vetrina' }] })
    expect(await fs.readFile(path.join(repo('p1'), '.git', 'info', 'exclude'), 'utf8')).toContain('/.claude/settings.local.json')
    for (const id of ['c1', 'c2']) expect((await profile(id)).rows.find((r) => r.name === 'vetrina' && r.dir)).toMatchObject({ want: 'off', now: 'off', state: 'ok' })
    // Lo scanner lo vede spento sia in Claude sia in Orca · Claude.
    const { inventory } = await scan({ roots: [at('repos')], excludeDirs: [], maxDepth: 2 }, paths)
    const off = inventory.projects.find((p) => p.name === 'p1')!.overrides!.filter((o) => o.kind === 'mcp' && o.name === 'vetrina' && o.value === 'off').flatMap((o) => o.apps)
    expect(off).toEqual(expect.arrayContaining(['claude', 'orca-claude']))

    // Un worktree nuovo riceve la regola dal riallineamento automatico.
    await addWorktree(repo('p1'), at('wt', 'p1-nuovo'))
    await engine.verifyAndHeal('scansione')
    expect(await readJson(localSettings(at('wt', 'p1-nuovo')))).toEqual({ deniedMcpServers: [{ serverName: 'vetrina' }] })

    // Ripristino del backup, poi ritorno al default: si toglie solo la regola di PolyContext.
    const restore = await engine.planRestore(res.backupId!)
    const mainOnly = restore.actions.filter((a) => a.path === localSettings(repo('p1')))
    expect(mainOnly).toHaveLength(1)
    expect((await engine.apply(restore.id, ids({ ...restore, actions: mainOnly }))).failed).toEqual([])
    expect(await readJson(localSettings(repo('p1')))).toEqual(mine)
    expect((await profile('c1')).rows.find((r) => r.name === 'vetrina' && r.dir)).toMatchObject({ now: 'on', state: 'plan' })
    const again = await engine.planRealign()
    expect(again.actions.map((a) => [a.path, a.auto])).toEqual([[localSettings(repo('p1')), false]])
    await apply(again)
    await apply(await engine.planScope([{ key: 'mcp:vetrina', repo: repo('p1'), value: 'inherit' }]))
    expect(await readJson(localSettings(repo('p1')))).toEqual(mine)
    expect(await readJson(localSettings(at('wt', 'p1-nuovo')))).toEqual({})
  })

  it('una regola scritta a mano non si toglie: si segnala', async () => {
    await fs.mkdir(path.dirname(localSettings(repo('p2'))), { recursive: true })
    await fs.writeFile(localSettings(repo('p2')), JSON.stringify({ deniedMcpServers: [{ serverName: 'vetrina' }] }))
    const st = await engine.repoScope(repo('p2'))
    expect(st.items.find((i) => i.name === 'vetrina')!.apps[0]).toMatchObject({ app: 'claude', state: 'conflict', detail: expect.stringMatching(/spento da deniedMcpServers/) })
    expect((await engine.planRealign()).actions).toEqual([])
  })

  it('un piano degli interruttori contiene solo gli elementi richiesti', async () => {
    await apply(await engine.planScope([...offExceptP('redesign'), { key: 'mcp:vetrina', repo: repo('p1'), value: 'off' }]))
    // Disallineamenti estranei: una voce tolta a mano, una regola sparita, un residuo in un altro progetto.
    await edit(claudeJson(), (j) => {
      delete j.projects[fwd(repo('p1'))].mcpServers.redesign
      delete j.projects[fwd(repo('p1'))].disabledMcpServers
      j.projects[fwd(repo('altro'))] = { mcpServers: { redesign: toClaude(redesign) } }
    })
    await fs.rm(localSettings(repo('p1')))
    const plan = await engine.planScope([{ key: 'mcp:brevo', repo: repo('p1'), value: 'off' }])
    expect([...new Set(plan.actions.map((a) => a.itemKey))].sort()).toEqual(['mcp:brevo', 'scope'])
    expect(plan.warnings.join('\n')).not.toMatch(/redesign|vetrina/)
    // Cambiare il default di un altro elemento non tira dentro le eccezioni di questi.
    const dflt = await engine.planScope([{ key: 'mcp:brevo', value: 'off' }])
    expect([...new Set(dflt.actions.map((a) => a.itemKey))].sort()).toEqual(['mcp:brevo', 'scope'])
    // Restano nel riallineamento, che è il loro posto.
    expect([...new Set((await engine.planRealign()).actions.map((a) => a.itemKey))].sort()).toEqual(['mcp:redesign', 'mcp:vetrina'])
  })

  it('eccezione tolta: la copia di progetto sparisce da sola, tranne quella cambiata a mano', async () => {
    await apply(await engine.planScope(offExceptP('redesign')))
    await claudeSessions()
    for (const id of ['c1', 'c2']) await edit(path.join(claudeHome(id), '.claude.json'), (j) => delete j.mcpServers.redesign)
    await edit(path.join(claudeHome('c2'), '.claude.json'), (j) => (j.projects[fwd(repo('p1'))].mcpServers.redesign = { ...toClaude(redesign), args: ['mio.js'] }))
    await apply(await engine.planScope([{ key: 'mcp:redesign', repo: repo('p1'), value: 'inherit' }]))
    const mine = (p: OrcaMcpProfile) => open(p).filter((r) => r.startsWith('redesign'))
    expect(mine(await profile('c1'))).toEqual(['redesign@p1 off/on waiting'])
    const p = await profile('c2')
    expect(mine(p)).toEqual(['redesign@p1 off/on manual'])
    // Diversa dall'archivio: potrebbe essere una scelta dell'utente, quindi nessun comando pronto.
    expect(p.rows.find((r) => r.name === 'redesign' && r.state === 'manual')!.command).toBeUndefined()
    await claudeSessions()
    expect(mine(await profile('c1'))).toEqual([])
  })

  it('un server con credenziali proprie nel profilo non ha un comando per toglierlo', async () => {
    await edit(path.join(claudeHome('c1'), '.claude.json'), (j) => (j.mcpServers.vetrina = { ...toClaude(vetrina), headers: { 'X-Api-Key': 'valore-segreto-mio' } }))
    const row = async () => (await profile('c1')).rows.find((r) => r.name === 'vetrina')!
    expect(await row()).toMatchObject({ want: 'on', now: 'on', state: 'manual' })
    await apply(await engine.planScope([{ key: 'mcp:vetrina', value: 'off' }]))
    expect(await row()).toMatchObject({ want: 'off', now: 'on', state: 'manual' })
    expect((await row()).command).toBeUndefined()
    expect(JSON.stringify(await engine.getStatus())).not.toContain('valore-segreto')
  })

  it('spento dal pannello /mcp di Orca, file illeggibile e fiducia negata si segnalano nel loro profilo', async () => {
    await apply(await engine.planScope(offExceptP('redesign')))
    await claudeSessions()
    await codexSync('x1', 'x2')
    await edit(path.join(claudeHome('c1'), '.claude.json'), (j) => (j.projects[fwd(repo('p2'))].disabledMcpServers = ['redesign']))
    await fs.writeFile(path.join(claudeHome('c2'), '.claude.json'), '{ rotto')
    const cfg = path.join(codexHome('x2'), 'config.toml')
    await fs.writeFile(cfg, (await fs.readFile(cfg, 'utf8')).replace(/trust_level = "trusted"/, 'trust_level = "untrusted"'))
    expect((await profile('c1')).rows.find((r) => r.name === 'redesign' && r.dir === repo('p2'))).toMatchObject({ want: 'on', now: 'off', state: 'manual', detail: expect.stringMatching(/pannello \/mcp/) })
    expect(await profile('c2')).toMatchObject({ error: 'file non leggibile', rows: [] })
    expect(open(await profile('x1'))).toEqual([])
    expect(open(await profile('x2'))).toEqual([expect.stringMatching(/^redesign@p\d on\/off manual$/)])
  })

  it('la rimozione dall’archivio dice cosa resta in Orca, account per account', async () => {
    const x2 = path.join(codexHome('x2'), '.orca-config-settings-baseline.json')
    await edit(x2, (j) => (j.mcpServers = []))
    const w = (await engine.planRemove(['mcp:vetrina'])).warnings.join('\n')
    expect(w).toMatch(/Orca·Claude \(profilo c1\) lo tiene fra i server utente .*claude mcp remove --scope user 'vetrina'/)
    expect(w).toMatch(/Orca·Codex \(account x1\) lo perde quando Orca riparte/)
    expect(w).toMatch(/Orca·Codex \(account x2\) lo tiene nel suo config\.toml/)
  })

  it('con Orca nascosta non si confronta e non si scrive niente per lei', async () => {
    settings = { ...settings, hiddenTools: ['orca'] }
    expect((await engine.refresh()).orcaMcp).toBeUndefined()
    const plan = await engine.planScope([{ key: 'mcp:vetrina', repo: repo('p1'), value: 'off' }])
    expect(plan.actions.some((a) => /deniedMcpServers/.test(a.detail))).toBe(false)
    expect(plan.warnings.join('\n')).not.toMatch(/Orca/)
  })
})

describe('comandi per i profili di Orca', () => {
  const steps = [{ cmds: ["claude mcp remove --scope user 'a'"] }, { dir: "/repo/l'altro", cmds: ['uno', 'due'] }]
  it('PowerShell: rimette CLAUDE_CONFIG_DIR com’era', () => {
    expect(orcaCommand("C:\\Orca d'uso\\home", steps, true).split('\n')).toEqual([
      '$old = $env:CLAUDE_CONFIG_DIR',
      "$env:CLAUDE_CONFIG_DIR = 'C:\\Orca d''uso\\home'",
      "claude mcp remove --scope user 'a'",
      "Push-Location -LiteralPath '/repo/l''altro'; uno; due; Pop-Location",
      '$env:CLAUDE_CONFIG_DIR = $old'
    ])
  })
  it('shell POSIX: tutto in una sottoshell', () => {
    expect(orcaCommand('/orca/home', steps, false)).toBe("(export CLAUDE_CONFIG_DIR='/orca/home'\nclaude mcp remove --scope user 'a'\ncd '/repo/l'\\''altro' && uno && due)")
  })
})
