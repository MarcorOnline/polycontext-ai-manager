import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CODEX_BUNDLED_KEY, CODEX_BUNDLED_OFF, CODEX_SKILL_OFF, USER_SKILL_OFF, type Settings, type SyncPlan } from '../src/shared/types'
import { appBudget } from '../src/shared/budget'
import { DEFAULT_SETTINGS } from '../src/main/core/settings'
import type { ResolvedPaths } from '../src/main/paths/resolver'
import { scan } from '../src/main/scanner'
import { SyncEngine } from '../src/main/sync/engine'
import { setSkillToggle } from '../src/main/sync/userDefaults'

// Default a livello utente di plugin e skill fuori dall'archivio (M3), su una home finta senza archivio (come sul PC di Marco oggi).

describe('[[skills.config]] di Codex, per nome', () => {
  const base = ['# config di prova', 'model = "gpt-5"', '', '[[skills.config]]', 'name = "old"', 'enabled = false', '', '# commento della tabella dopo', '[plugins."cx@m"]', 'enabled = true', '']

  it('aggiunge la voce dopo l’ultima rimasta, senza staccare il commento della tabella dopo, e conserva CRLF', () => {
    const raw = base.join('\r\n')
    const out = setSkillToggle(raw, 'idle', false)
    expect(out.split('\r\n')).toEqual([
      '# config di prova',
      'model = "gpt-5"',
      '',
      '[[skills.config]]',
      'name = "old"',
      'enabled = false',
      '',
      '[[skills.config]]',
      'name = "idle"',
      'enabled = false',
      '',
      '# commento della tabella dopo',
      '[plugins."cx@m"]',
      'enabled = true',
      ''
    ])
    expect(out.includes('\n') && !/[^\r]\n/.test(out)).toBe(true)
  })

  it('cambia una voce esistente spostandola in fondo (l’ultima vince) e la toglie senza toccare il resto', () => {
    const raw = [...base.slice(0, 7), '[[skills.config]]', 'path = "C:/x/idle/SKILL.md"', 'enabled = true', '', ...base.slice(7)].join('\n')
    const on = setSkillToggle(raw, 'old', true)
    const t = parseToml(on) as { skills: { config: unknown[] }; plugins: unknown }
    expect(t.skills.config).toEqual([{ path: 'C:/x/idle/SKILL.md', enabled: true }, { name: 'old', enabled: true }])
    expect(on).toContain('# commento della tabella dopo\n[plugins."cx@m"]')
    const removed = setSkillToggle(raw, 'old', undefined)
    expect(removed.split('\n').slice(0, 7)).toEqual(['# config di prova', 'model = "gpt-5"', '', '[[skills.config]]', 'path = "C:/x/idle/SKILL.md"', 'enabled = true', ''])
    expect(removed).toContain('# commento della tabella dopo\n[plugins."cx@m"]')
    expect(setSkillToggle('', 'x', false)).toBe('[[skills.config]]\nname = "x"\nenabled = false\n')
    // L'ultima voce tolta: sparisce anche la tabella skills, il resto resta identico.
    expect(setSkillToggle('a = 1\n\n[[skills.config]]\nname = "x"\nenabled = false\n', 'x', undefined)).toBe('a = 1\n')
  })

  it('non tocca un file in una forma che non sa modificare in sicurezza', () => {
    expect(() => setSkillToggle('[skills]\nconfig = [{ name = "a", enabled = false }]\n', 'b', false)).toThrow(/aggiornalo a mano/)
  })
})

describe('default per l’utente su home finta', () => {
  let home: string
  let paths: ResolvedPaths
  let settings: Settings
  let engine: SyncEngine
  const claudeSettings = () => path.join(home, '.claude', 'settings.json')
  const codexCfg = () => path.join(home, '.codex', 'config.toml')
  const orcaClaude = () => path.join(home, 'orca', 'claude-profiles', 'p1', 'home')
  const orcaCodex = () => path.join(home, 'orca', 'codex-accounts', 'a1', 'home')
  const repo = () => path.join(home, 'repos', 'r')
  const readJson = async (p: string) => JSON.parse(await fs.readFile(p, 'utf8'))
  const readToml = async (p: string) => parseToml(await fs.readFile(p, 'utf8')) as Record<string, any>
  const ids = (p: SyncPlan) => p.actions.map((a) => a.id)
  const skill = async (dir: string, name: string) => {
    await fs.mkdir(path.join(dir, name), { recursive: true })
    await fs.writeFile(path.join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: skill ${name} di prova\n---\ncorpo\n`)
  }
  const codexText = ['# config di prova', 'model = "gpt-5"', '', '[[skills.config]]', 'name = "old"', 'enabled = false', '', '[plugins."cx@m"]', 'enabled = true', ''].join('\r\n')

  beforeAll(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-user-'))
    paths = {
      platform: process.platform,
      home,
      claude: { home: path.join(home, '.claude'), stateJson: path.join(home, '.claude.json'), desktopConfigs: [], desktopDataDirs: [] },
      codex: { home: path.join(home, '.codex'), agentsSkills: path.join(home, '.agents', 'skills') },
      orca: { claudeHomes: [orcaClaude()], codexHomes: [orcaCodex()] },
      machine: { claudeManaged: [], codex: [] }
    }
    settings = { ...DEFAULT_SETTINGS, ssotPath: path.join(home, 'polycontext'), sync: { watch: false, autoRealign: false, notify: false } }
    const pluginDir = path.join(home, '.claude', 'plugins', 'cache', 'm', 'pl', '1.0.0')
    await skill(path.join(pluginDir, 'skills'), 'pl-skill')
    await fs.writeFile(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'pl@m': [{ scope: 'user', installPath: pluginDir }] } }))
    await fs.writeFile(claudeSettings(), JSON.stringify({ env: { X: '1' }, enabledPlugins: { 'pl@m': true } }, null, 2))
    await skill(path.join(home, '.claude', 'skills'), 'idle-c')
    await skill(path.join(home, '.claude', 'skills'), 'both-c')
    await skill(path.join(home, '.claude', 'skills', 'synced', 'b1'), 'pdf')
    await skill(path.join(home, '.agents', 'skills'), 'both-c')
    await fs.mkdir(path.dirname(codexCfg()), { recursive: true })
    await fs.writeFile(codexCfg(), codexText)
    await fs.writeFile(path.join(home, '.claude.json'), '{}')
    // Copie di Orca: sola lettura, senza le nuove voci.
    await fs.mkdir(orcaClaude(), { recursive: true })
    await fs.writeFile(path.join(orcaClaude(), 'settings.json'), JSON.stringify({ enabledPlugins: { 'pl@m': true } }))
    await fs.mkdir(orcaCodex(), { recursive: true })
    await fs.writeFile(path.join(orcaCodex(), 'config.toml'), '[plugins."cx@m"]\nenabled = true\n')
    await fs.mkdir(path.join(repo(), '.git', 'info'), { recursive: true })
    await fs.writeFile(path.join(repo(), '.git', 'HEAD'), 'ref: refs/heads/main\n')
    engine = new SyncEngine({ userData: path.join(home, 'userData'), getSettings: () => settings, getPaths: async () => paths })
    await engine.init()
  })

  afterAll(async () => {
    engine?.dispose()
    await fs.rm(home, { recursive: true, force: true })
  })

  it('spegne un plugin per l’utente, app per app, e avvisa per le copie di Orca', async () => {
    const plan = await engine.planScope([
      { key: 'plugin:pl@m', value: 'off', app: 'claude' },
      { key: 'plugin:cx@m', value: 'off' }
    ])
    expect(plan.actions.map((a) => [a.op, a.itemKey, path.basename(a.path)])).toEqual([
      ['user', 'plugin:pl@m', 'settings.json'],
      ['user', 'plugin:cx@m', 'config.toml']
    ])
    expect(plan.warnings).toEqual([
      'Orca·Claude (profilo p1): non ha ancora il nuovo valore per pl@m. Orca copia ~/.claude/settings.json nel suo profilo: se resta diverso compare nelle segnalazioni di Poly',
      "Orca·Codex (account a1): non ha ancora il nuovo valore per cx@m. Orca copia ~/.codex/config.toml quando usi quell'account: se resta diverso compare nelle segnalazioni di Poly"
    ])
    const res = await engine.apply(plan.id, ids(plan))
    expect(res.failed).toEqual([])
    const s = await readJson(claudeSettings())
    expect(s).toEqual({ env: { X: '1' }, enabledPlugins: { 'pl@m': false } })
    const raw = await fs.readFile(codexCfg(), 'utf8')
    expect(raw.startsWith('# config di prova\r\nmodel = "gpt-5"')).toBe(true)
    expect((await readToml(codexCfg())).plugins['cx@m']).toEqual({ enabled: false })
    // I file di Orca restano com'erano.
    expect(await readJson(path.join(orcaClaude(), 'settings.json'))).toEqual({ enabledPlugins: { 'pl@m': true } })

    // Riaccendere riporta il valore; "come il default" non ha senso per il default stesso.
    const back = await engine.planScope([{ key: 'plugin:pl@m', value: 'on' }, { key: 'plugin:cx@m', value: 'inherit' }])
    expect(back.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/cx@m: per il default di un plugin scegli acceso o spento/)]))
    await engine.apply(back.id, ids(back))
    expect((await readJson(claudeSettings())).enabledPlugins['pl@m']).toBe(true)
  })

  it('spegne skill fuori dall’archivio per l’utente: Claude skillOverrides, Codex [[skills.config]] per nome', async () => {
    const plan = await engine.planScope([
      { key: 'skill:both-c', value: 'off', app: 'claude' },
      { key: 'skill:both-c', value: 'off', app: 'codex' },
      { key: 'skill:idle-c', value: 'off', app: 'claude' },
      { key: 'skill:pdf', value: 'off', app: 'claude' }
    ])
    expect(plan.warnings.filter((w) => w.startsWith('Orca·Claude'))).toEqual([expect.stringContaining('3 elementi (both-c, idle-c, pdf)')])
    expect(plan.actions.map((a) => [a.itemKey, path.basename(a.path)])).toEqual([
      ['skill:both-c', 'settings.json'],
      ['skill:both-c', 'config.toml'],
      ['skill:idle-c', 'settings.json'],
      ['skill:pdf', 'settings.json']
    ])
    const res = await engine.apply(plan.id, ids(plan))
    expect(res.failed).toEqual([])
    expect((await readJson(claudeSettings())).skillOverrides).toEqual({ 'both-c': 'off', 'idle-c': 'off', pdf: 'off' })
    expect((await readToml(codexCfg())).skills.config).toEqual([
      { name: 'old', enabled: false },
      { name: 'both-c', enabled: false }
    ])

    // Lo scanner le vede spente; Poly segnala che Orca non ha ancora le stesse voci.
    const { inventory } = await scan({ roots: [path.join(home, 'repos')], excludeDirs: [], maxDepth: 2 }, paths)
    const off = inventory.instances.filter((i) => i.kind === 'skill' && !i.enabled).map((i) => `${i.name}|${i.disabledReason}`)
    expect(off).toEqual(expect.arrayContaining([`both-c|${USER_SKILL_OFF}`, `idle-c|${USER_SKILL_OFF}`, `pdf|${USER_SKILL_OFF}`, `both-c|${CODEX_SKILL_OFF}`]))
    expect(inventory.drift.map((d) => d.title)).toEqual(expect.arrayContaining(['Skill spente diversamente fra Claude e Orca · Claude', 'Skill spente diversamente fra Codex Desktop e Orca · Codex']))

    // Un repo può riaccenderla per Claude (skillOverrides "on" vince sull'utente); per Codex no, e il piano lo dice.
    const st = await engine.repoScope(repo())
    expect(st.items.find((i) => i.key === 'skill:both-c')).toMatchObject({
      outside: true,
      default: 'off',
      active: false,
      apps: [
        { app: 'claude', state: 'ok' },
        { app: 'codex', state: 'unsupported' }
      ]
    })
    expect(st.items.find((i) => i.key === 'skill:both-c')?.override).toBeUndefined()
    const on = await engine.planScope([{ key: 'skill:both-c', repo: repo(), value: 'on' }])
    expect(on.warnings.join('\n')).toMatch(/both-c: per Codex resta spenta/)
    await engine.apply(on.id, ids(on))
    expect(await readJson(path.join(repo(), '.claude', 'settings.local.json'))).toEqual({ skillOverrides: { 'both-c': 'on' } })
    const after = await scan({ roots: [path.join(home, 'repos')], excludeDirs: [], maxDepth: 2 }, paths)
    const names = (project?: string) =>
      appBudget(after.inventory, new Map(), 'claude', project)
        .items.filter((i) => i.inst.kind === 'skill')
        .map((i) => i.inst.name)
    expect(names()).not.toContain('both-c')
    expect(names(repo())).toContain('both-c')
    expect(names(repo())).not.toContain('idle-c')
  })

  it('riaccende per l’utente e il ripristino dal backup rimette le voci com’erano', async () => {
    const before = await fs.readFile(codexCfg(), 'utf8')
    const plan = await engine.planScope([{ key: 'skill:both-c', value: 'on' }])
    expect(plan.actions.map((a) => path.basename(a.path))).toEqual(['settings.json', 'config.toml'])
    const res = await engine.apply(plan.id, ids(plan))
    expect(res.failed).toEqual([])
    expect((await readJson(claudeSettings())).skillOverrides).toEqual({ 'idle-c': 'off', pdf: 'off' })
    expect((await readToml(codexCfg())).skills.config).toEqual([{ name: 'old', enabled: false }])

    const restore = await engine.planRestore(res.backupId!)
    expect(restore.actions).toHaveLength(2)
    await engine.apply(restore.id, ids(restore))
    expect((await readJson(claudeSettings())).skillOverrides['both-c']).toBe('off')
    expect(await fs.readFile(codexCfg(), 'utf8')).toBe(before)
  })

  it('spegne e riaccende le skill incluse con Codex tutte insieme ([skills.bundled]), senza toccare la cartella', async () => {
    await skill(path.join(home, '.codex', 'skills', '.system'), 'sys-a')
    await skill(path.join(home, '.codex', 'skills', '.system'), 'sys-b')
    const before = await fs.readFile(codexCfg(), 'utf8')
    expect((await engine.planScope([{ key: CODEX_BUNDLED_KEY, repo: repo(), value: 'off' }])).actions).toEqual([])
    const plan = await engine.planScope([{ key: CODEX_BUNDLED_KEY, value: 'off' }])
    expect(plan.actions.map((a) => [a.op, a.itemKey, path.basename(a.path)])).toEqual([['user', CODEX_BUNDLED_KEY, 'config.toml']])
    expect(plan.warnings).toEqual([expect.stringMatching(/^Orca·Codex \(account a1\): non ha ancora il nuovo valore per le skill incluse/)])
    const res = await engine.apply(plan.id, ids(plan))
    expect(res.failed).toEqual([])
    const raw = await fs.readFile(codexCfg(), 'utf8')
    expect(raw.startsWith(before.replace(/\s+$/, ''))).toBe(true)
    const t = await readToml(codexCfg())
    expect(t.skills.bundled).toEqual({ enabled: false })
    expect(t.skills.config).toEqual((parseToml(before) as Record<string, any>).skills.config)
    expect(await fs.readdir(path.join(home, '.codex', 'skills', '.system'))).toEqual(['sys-a', 'sys-b'])

    // Lo scanner le vede spente, e Poly segnala che Orca·Codex le ha ancora accese.
    const { inventory } = await scan({ roots: [path.join(home, 'repos')], excludeDirs: [], maxDepth: 2 }, paths)
    const sys = inventory.instances.filter((i) => i.source === 'system').map((i) => `${i.name}|${i.enabled}|${i.disabledReason}`)
    expect(sys.sort()).toEqual([`sys-a|false|${CODEX_BUNDLED_OFF}`, `sys-b|false|${CODEX_BUNDLED_OFF}`])
    expect(inventory.drift.find((d) => d.title === 'Skill spente diversamente fra Codex Desktop e Orca · Codex')?.detail).toContain('skill incluse ([skills.bundled]): Codex=off · Orca=on')

    const on = await engine.planScope([{ key: CODEX_BUNDLED_KEY, value: 'on' }])
    const back = await engine.apply(on.id, ids(on))
    expect(back.failed).toEqual([])
    // Torna com'era, salvo l'a capo in fondo che la riscrittura di una tabella TOML aggiunge.
    expect((await fs.readFile(codexCfg(), 'utf8')).trimEnd()).toBe(before.trimEnd())
    const restore = await engine.planRestore(back.backupId!)
    await engine.apply(restore.id, ids(restore))
    expect((await readToml(codexCfg())).skills.bundled).toEqual({ enabled: false })
  })
})
