import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AppId, Inventory } from '../src/shared/types'
import { appBudget, claudePluginStates, shadowedPlugins } from '../src/shared/budget'
import { skillMatrix } from '../src/shared/skillProbe'
import { DEFAULT_SETTINGS } from '../src/main/core/settings'
import { copilotTools, type CopilotSource } from '../src/main/copilot/tools'
import type { ResolvedPaths } from '../src/main/paths/resolver'
import { suggest } from '../src/main/rules/suggest'
import { scan } from '../src/main/scanner'
import { SyncEngine } from '../src/main/sync/engine'
import { activeText } from '../src/renderer/src/lib/model'

// Claude Code, "Name conflicts" (https://code.claude.com/docs/en/plugins/loading.md): fra un plugin marketplace e uno @synced
// attivi con lo stesso nome nel manifest si carica solo il primo.

const MARKET = 'team@market'
const SYNCED = 'team@synced'

describe('plugin @synced oscurato da un plugin marketplace con lo stesso nome', () => {
  let home: string
  let paths: ResolvedPaths
  const repo = (n: string) => path.join(home, 'repos', n)
  const orcaHome = (id: string) => path.join(home, 'orca', 'claude-profiles', id, 'home')

  const json = async (file: string, value: unknown) => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, JSON.stringify(value))
  }
  const skill = async (dir: string, name: string, body = 'corpo') => {
    await fs.mkdir(path.join(dir, name), { recursive: true })
    await fs.writeFile(path.join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: skill ${name} di prova\n---\n${body}\n`)
  }
  /** skill: nome → testo. Ogni plugin ha anche il server MCP `wiki`. */
  const plugin = async (dir: string, skills: Record<string, string>, name = 'team', url = 'https://example.test') => {
    await json(path.join(dir, '.claude-plugin', 'plugin.json'), { ...(name && { name }), mcpServers: { wiki: { url } } })
    for (const [n, body] of Object.entries(skills)) await skill(path.join(dir, 'skills'), n, body)
  }
  type Entry = { scope: string; projectPath?: string }
  const market = async (skills: Record<string, string>, o: { at?: string; id?: string; name?: string; entries?: Entry[] } = {}) => {
    const at = o.at ?? paths.claude.home
    const dir = path.join(at, 'plugins', 'cache', 'market', 'team', '1.0.0')
    await plugin(dir, skills, o.name)
    await json(path.join(at, 'plugins', 'installed_plugins.json'), { version: 2, plugins: { [o.id ?? MARKET]: (o.entries ?? [{ scope: 'user' }]).map((e) => ({ ...e, installPath: dir })) } })
  }
  const synced = async (skills: Record<string, string>, o: { at?: string; required?: boolean; url?: string } = {}) => {
    const root = path.join(o.at ?? paths.claude.home, 'plugins', 'synced', 'bucket')
    await json(path.join(root, 'manifest.json'), { plugins: [{ name: 'team', pluginId: 'p', ...(o.required && { installationPreference: 'required' }) }] })
    await plugin(path.join(root, 'team'), skills, 'team', o.url)
  }
  const enabled = (value: Record<string, boolean>, dir = paths.claude.home, file = 'settings.json') => json(path.join(dir, file), { enabledPlugins: value })
  const inRepo = (n: string, value: Record<string, boolean>) => enabled(value, path.join(repo(n), '.claude'), 'settings.local.json')

  const inventory = async () => (await scan({ roots: [path.join(home, 'repos')], excludeDirs: [], maxDepth: 2 }, paths)).inventory
  const entity = (inv: Inventory, key: string) => inv.entities.find((e) => e.key === key)!
  /** Elementi di plugin contati a inizio sessione, con il plugin che li fornisce. */
  const counted = (inv: Inventory, project?: string, app: AppId = 'claude') =>
    appBudget(inv, new Map(), app, project).items.map(({ inst }) => `${inst.source?.slice(7)} ${inst.name}`).sort()

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-conflict-'))
    paths = {
      platform: process.platform,
      home,
      claude: { home: path.join(home, '.claude'), stateJson: path.join(home, '.claude.json'), desktopConfigs: [], desktopDataDirs: [] },
      codex: { home: path.join(home, '.codex'), agentsSkills: path.join(home, '.agents', 'skills') },
      orca: { claudeHomes: [], codexHomes: [] },
      machine: { claudeManaged: [], codex: [] }
    }
    for (const n of ['a', 'b']) await fs.mkdir(path.join(repo(n), '.git', 'info'), { recursive: true })
    await enabled({ [MARKET]: true, [SYNCED]: true })
  })
  afterEach(() => fs.rm(home, { recursive: true, force: true }))

  it('la regola confronta solo marketplace con @synced, per nome', () => {
    const p = (id: string, name = id.split('@')[0]) => ({ id, name })
    expect([...shadowedPlugins([p('x@synced'), p('x@m'), p('y@synced'), p('z@m')])]).toEqual([['x@synced', 'x@m']])
    expect(shadowedPlugins([p('x@m'), p('x@n')]).size).toBe(0)
    expect([...shadowedPlugins([p('x@synced'), p('altro@m', 'x')])]).toEqual([['x@synced', 'altro@m']])
    expect(shadowedPlugins([p('x@synced'), p('x@m', 'altro')]).size).toBe(0)
  })

  it('contenuto identico: nessun doppione, skill e MCP contati una volta', async () => {
    await market({ doc: 'uguale' })
    await synced({ doc: 'uguale' })
    const inv = await inventory()
    expect(entity(inv, 'skill:doc').status).toBe('ok')
    expect(entity(inv, 'mcp:wiki').status).toBe('ok')
    // Tutte e due le copie restano visibili.
    expect(entity(inv, 'skill:doc').instanceIds).toHaveLength(2)
    expect(counted(inv)).toEqual([`${MARKET} doc`, `${MARKET} wiki`])
    expect(appBudget(inv, new Map(), 'claude').doubleLoaded).toEqual([])
  })

  it('versioni diverse: non divergente; la copia oscurata è distinta da una spenta', async () => {
    await market({ doc: 'nuova' })
    await synced({ doc: 'vecchia' }, { url: 'https://old.example.test' })
    const inv = await inventory()
    expect(entity(inv, 'skill:doc').status).toBe('ok')
    expect(entity(inv, 'mcp:wiki').status).toBe('ok')
    expect(counted(inv)).toEqual([`${MARKET} doc`, `${MARKET} wiki`])
    const old = inv.instances.find((i) => i.kind === 'skill' && i.source === `plugin:${SYNCED}`)!
    expect(old).toMatchObject({ enabled: true, pluginName: 'team', shadowedBy: MARKET })
    expect(old.disabledReason).toBeUndefined()
    expect(activeText(old)).toBe(`Non caricato: prevale ${MARKET}`)
    // Il plugin oscurato non risulta attivo in nessuna app.
    expect(entity(inv, `plugin:${SYNCED}`).apps).toEqual([])
    expect(entity(inv, `plugin:${MARKET}`).apps).toEqual(['claude'])
  })

  it('una copia a mano diversa da quella caricata resta divergente', async () => {
    await market({ doc: 'nuova' })
    await synced({ doc: 'vecchia' })
    await skill(path.join(paths.codex.home, 'skills'), 'doc', 'a mano')
    expect(entity(await inventory(), 'skill:doc').status).toBe('divergent')
  })

  it('skill solo nella synced: installata, non prevista', async () => {
    await market({ pr: 'x' })
    await synced({ merge: 'x' })
    const inv = await inventory()
    const row = (n: string) => skillMatrix(inv, 'claude', repo('a')).rows.find((r) => r.name === n)
    expect(row('team:merge')).toMatchObject({ installed: true, expected: false })
    expect(row('team:pr')).toMatchObject({ installed: true, expected: true })
  })

  it('marketplace spento per l’utente: la synced è attiva', async () => {
    await market({ doc: 'uguale' })
    await synced({ doc: 'uguale' })
    await enabled({ [MARKET]: false, [SYNCED]: true })
    const inv = await inventory()
    expect(counted(inv)).toEqual([`${SYNCED} doc`, `${SYNCED} wiki`])
    expect(entity(inv, `plugin:${SYNCED}`).apps).toEqual(['claude'])
    expect(inv.instances.some((i) => i.shadowedBy)).toBe(false)
    // Un "on" per la synced non la riporta dove il marketplace è acceso.
    await inRepo('a', { [MARKET]: true, [SYNCED]: true })
    expect(counted(await inventory(), repo('a'))).toEqual([`${MARKET} doc`, `${MARKET} wiki`])
  })

  it('marketplace spento o acceso solo in un progetto: esito giusto lì e altrove', async () => {
    await market({ doc: 'uguale' })
    await synced({ doc: 'uguale' })
    await inRepo('a', { [MARKET]: false })
    let inv = await inventory()
    expect(counted(inv, repo('a'))).toEqual([`${SYNCED} doc`, `${SYNCED} wiki`])
    expect(counted(inv, repo('b'))).toEqual([`${MARKET} doc`, `${MARKET} wiki`])
    expect(skillMatrix(inv, 'claude', repo('a')).rows.find((r) => r.name === 'team:doc')?.expected).toBe(true)

    await enabled({ [MARKET]: false, [SYNCED]: true })
    await inRepo('a', { [MARKET]: true })
    inv = await inventory()
    expect(counted(inv, repo('a'))).toEqual([`${MARKET} doc`, `${MARKET} wiki`])
    expect(counted(inv, repo('b'))).toEqual([`${SYNCED} doc`, `${SYNCED} wiki`])
  })

  it('installazione con scope project o local: oscura solo nel suo progetto', async () => {
    for (const scope of ['project', 'local']) {
      await market({ doc: 'uguale' }, { entries: [{ scope, projectPath: repo('a') }] })
      await synced({ doc: 'uguale' })
      await enabled({ [SYNCED]: true })
      await inRepo('a', { [MARKET]: true })
      const inv = await inventory()
      expect(counted(inv, repo('a'))).toEqual([`${MARKET} doc`, `${MARKET} wiki`])
      expect(counted(inv, repo('b'))).toEqual([`${SYNCED} doc`, `${SYNCED} wiki`])
      expect(counted(inv)).toEqual([`${SYNCED} doc`, `${SYNCED} wiki`])
      expect(entity(inv, 'skill:doc').status).toBe('ok')
      expect(entity(inv, `plugin:${SYNCED}`).apps).toEqual(['claude'])
    }
    // Con anche un'installazione utente vale ovunque, in qualunque ordine siano le voci.
    await market({ doc: 'uguale' }, { entries: [{ scope: 'project', projectPath: repo('a') }, { scope: 'user' }] })
    await enabled({ [MARKET]: true, [SYNCED]: true })
    expect(counted(await inventory(), repo('b'))).toEqual([`${MARKET} doc`, `${MARKET} wiki`])
  })

  it('id diversi con lo stesso name nel manifest: conflitto riconosciuto', async () => {
    await market({ doc: 'uguale' }, { id: 'altro-id@market' })
    await synced({ doc: 'uguale' })
    await enabled({ 'altro-id@market': true, [SYNCED]: true })
    const inv = await inventory()
    expect(counted(inv)).toEqual(['altro-id@market doc', 'altro-id@market wiki'])
    expect(entity(inv, 'skill:doc').status).toBe('ok')
    // Claude dà alle skill il prefisso del manifest: è lo stesso nome nella sonda.
    expect(skillMatrix(inv, 'claude', repo('a')).rows.map((r) => [r.name, r.expected])).toEqual([['team:doc', true]])
  })

  it('stesso id ma name diverso: nessun conflitto; senza name vale l’id', async () => {
    await market({ doc: 'uguale' }, { name: 'un-altro' })
    await synced({ doc: 'uguale' })
    let inv = await inventory()
    expect(counted(inv)).toEqual(expect.arrayContaining([`${MARKET} doc`, `${SYNCED} doc`]))
    expect(entity(inv, 'skill:doc').status).toBe('duplicate')
    await market({ doc: 'uguale' }, { name: '' })
    inv = await inventory()
    expect(counted(inv)).toEqual([`${MARKET} doc`, `${MARKET} wiki`])
  })

  it('una synced obbligatoria resta oscurata', async () => {
    await market({ doc: 'uguale' })
    await synced({ doc: 'uguale' }, { required: true })
    expect(counted(await inventory())).toEqual([`${MARKET} doc`, `${MARKET} wiki`])
    await enabled({ [MARKET]: false, [SYNCED]: false })
    expect(counted(await inventory())).toEqual([`${SYNCED} doc`, `${SYNCED} wiki`])
  })

  it('due home di Orca: il plugin di un profilo non oscura quello dell’altro', async () => {
    paths.orca.claudeHomes = [orcaHome('p1'), orcaHome('p2')]
    await market({ doc: 'uguale' }, { at: orcaHome('p1') })
    await synced({ doc: 'uguale' }, { at: orcaHome('p1') })
    await synced({ doc: 'uguale' }, { at: orcaHome('p2') })
    for (const id of ['p1', 'p2']) await enabled({ [MARKET]: true, [SYNCED]: true }, orcaHome(id))
    const inv = await inventory()
    const locs = new Map(inv.locations.map((l) => [l.id, l]))
    expect(inv.instances.filter((i) => i.shadowedBy).every((i) => locs.get(i.locationId)?.account === 'p1')).toBe(true)
    const expected = (account: string) => skillMatrix(inv, 'orca-claude', repo('a'), undefined, undefined, account).rows.filter((r) => r.expected).map((r) => r.name)
    expect(expected('p2')).toEqual(['team:doc'])
    expect(expected('p1')).toEqual(['team:doc'])
    const states = claudePluginStates(inv, 'orca-claude')
    expect(states.get(`p1|${SYNCED}`)?.shadowedBy).toBe(MARKET)
    expect(states.get(`p2|${SYNCED}`)).toEqual({ active: true, installed: true })
    expect(entity(inv, 'skill:doc').status).toBe('ok')
  })

  it('un doppione vero resta segnalato, anche accanto a una synced oscurata', async () => {
    await market({ doc: 'uguale' })
    await synced({ doc: 'uguale' })
    await skill(path.join(paths.claude.home, 'skills'), 'vero')
    await skill(path.join(repo('a'), '.claude', 'skills'), 'vero')
    await skill(path.join(paths.claude.home, 'skills'), 'doc', 'uguale')
    const inv = await inventory()
    expect(entity(inv, 'skill:vero').status).toBe('duplicate')
    // La skill utente e quella del plugin marketplace: due copie caricate davvero.
    expect(entity(inv, 'skill:doc').status).toBe('duplicate')
    expect(appBudget(inv, new Map(), 'claude', repo('a')).doubleLoaded.sort()).toEqual(['doc', 'vero'])
  })

  it('interruttori, strumenti del copilota e regole: non caricato, e niente da spegnere', async () => {
    await market({ doc: 'uguale' })
    await synced({ doc: 'uguale' })
    await inRepo('b', { [MARKET]: false })
    const settings = { ...DEFAULT_SETTINGS, ssotPath: path.join(home, 'polycontext'), sync: { watch: false, autoRealign: false, notify: false } }
    const engine = new SyncEngine({ userData: path.join(home, 'userData'), getSettings: () => settings, getProjects: () => [repo('a'), repo('b')], getPaths: async () => paths })
    await engine.init()
    try {
      const item = async (n: string) => (await engine.repoScope(repo(n))).items.find((i) => i.name === SYNCED)
      expect(await item('a')).toMatchObject({ active: false, shadowedBy: MARKET, default: 'on', apps: [{ app: 'claude', detail: `Non caricato: prevale ${MARKET}` }] })
      const b = await item('b')
      expect(b?.active).toBe(true)
      expect(b?.shadowedBy).toBeUndefined()
    } finally {
      engine.dispose()
    }

    const inv = await inventory()
    const src = { inventory: () => inv, profiles: () => [] } as unknown as CopilotSource
    const detail = (await copilotTools(src).find((t) => t.name === 'dettaglio_elemento')!.run({ chiave: `plugin:${SYNCED}` })) as { attivo: boolean; copie: unknown[] }
    expect(detail.attivo).toBe(false)
    expect(detail.copie).toEqual([expect.objectContaining({ attivo: false, perché: `Non caricato: prevale ${MARKET}`, oscuratoDa: MARKET })])

    const r = await suggest({
      inv, usage: undefined, manifest: null, evidence: async () => 'prova',
      rules: { file: '', exists: true, builtin: false, rules: [{ name: 'via', when: { files: ['x'] }, off: ['plugin:*'] }] }
    } as unknown as Parameters<typeof suggest>[0])
    const names = (n: string) => (r.byRepo[repo(n)] ?? []).map((s) => s.name)
    expect(names('a')).toEqual([MARKET])
    expect(names('b')).toEqual([SYNCED])
  })
})
