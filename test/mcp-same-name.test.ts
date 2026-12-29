import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { appBudget } from '../src/shared/budget'
import type { AppId, Inventory } from '../src/shared/types'
import type { ResolvedPaths } from '../src/main/paths/resolver'
import { scan } from '../src/main/scanner'

// Claude si collega una volta sola a un server definito in più file (https://code.claude.com/docs/en/mcp): stesso nome non vuol
// dire doppio caricamento, e nel conto entra solo la definizione che prevale. Le skill doppie restano doppie.

describe('server MCP con lo stesso nome in più file', () => {
  let home: string
  let inv: Inventory
  const repo = (n: string) => path.join(home, 'repos', n)
  const http = (n: string) => ({ type: 'http', url: `https://${n}.example.com/mcp` })
  const write = async (file: string, value: unknown) => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value))
  }
  const status = (key: string) => inv.entities.find((e) => e.key === key)?.status
  /** Url dei server con quel nome che l'app conta. */
  const counted = (name: string, app: AppId, project?: string) =>
    appBudget(inv, new Map(), app, project).items.filter((i) => i.inst.kind === 'mcp' && i.inst.name === name).map((i) => i.inst.mcp?.url)

  beforeAll(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-samename-'))
    const skill = '---\nname: doppia\ndescription: Una skill\n---\nTesto'
    await write(path.join(home, '.claude.json'), {
      mcpServers: { uguale: http('uguale'), diverso: http('utente'), locale: http('locale'), tre: http('utente'), spento: http('utente'), plug: http('plug') },
      projects: {
        [repo('a')]: { mcpServers: { locale: http('locale'), tre: http('locale') } },
        [repo('b')]: { disabledMcpjsonServers: ['spento'] }
      }
    })
    await write(path.join(repo('a'), '.mcp.json'), { mcpServers: { uguale: http('uguale'), diverso: http('progetto'), tre: http('progetto') } })
    await write(path.join(repo('b'), '.mcp.json'), { mcpServers: { tre: http('progetto'), spento: http('progetto') } })
    await write(path.join(home, '.claude', 'skills', 'doppia', 'SKILL.md'), skill)
    await write(path.join(repo('a'), '.claude', 'skills', 'doppia', 'SKILL.md'), skill)
    const plugin = path.join(home, '.claude', 'plugins', 'cache', 'm', 'p', '1.0.0')
    await write(path.join(plugin, '.claude-plugin', 'plugin.json'), { name: 'p' })
    await write(path.join(plugin, '.mcp.json'), { mcpServers: { plug: http('plug') } })
    await write(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), { version: 2, plugins: { 'p@m': [{ scope: 'user', installPath: plugin, version: '1.0.0' }] } })
    await write(path.join(home, '.claude', 'settings.json'), { enabledPlugins: { 'p@m': true } })
    await write(path.join(home, '.codex', 'config.toml'), `[mcp_servers.solocodex]\nurl = "${http('utente').url}"\n[projects.'${repo('a')}']\ntrust_level = "trusted"`)
    await write(path.join(repo('a'), '.codex', 'config.toml'), `[mcp_servers.solocodex]\nurl = "${http('progetto').url}"`)
    for (const r of ['a', 'b']) await fs.mkdir(path.join(repo(r), '.git'), { recursive: true })
    const paths: ResolvedPaths = {
      platform: process.platform, home,
      claude: { home: path.join(home, '.claude'), stateJson: path.join(home, '.claude.json'), desktopConfigs: [], desktopDataDirs: [] },
      codex: { home: path.join(home, '.codex'), agentsSkills: path.join(home, '.agents', 'skills') },
      tools: {}, orca: { claudeHomes: [], codexHomes: [] }, machine: { claudeManaged: [], codex: [] }
    }
    inv = (await scan({ roots: [path.join(home, 'repos')], excludeDirs: [], maxDepth: 2 }, paths)).inventory
  })
  afterAll(() => fs.rm(home, { recursive: true, force: true }))

  it('una definizione identica in ~/.claude.json e .mcp.json è ok', () => {
    expect(status('mcp:uguale')).toBe('ok')
    // Utente e locale stanno nello stesso file: non è un collegamento.
    expect(status('mcp:locale')).toBe('ok')
  })

  it('definizioni diverse restano divergenti', () => {
    expect(status('mcp:diverso')).toBe('divergent')
    expect(status('mcp:tre')).toBe('divergent')
  })

  it('restano doppi le skill e il server che arriva anche da un plugin', () => {
    expect(status('skill:doppia')).toBe('duplicate')
    expect(status('mcp:plug')).toBe('duplicate')
  })

  it('nel conto di Claude entra solo la definizione che prevale: locale, progetto, utente', () => {
    expect(counted('tre', 'claude')).toEqual([http('utente').url])
    expect(counted('tre', 'claude', repo('b'))).toEqual([http('progetto').url])
    expect(counted('tre', 'claude', repo('a'))).toEqual([http('locale').url])
    expect(counted('diverso', 'claude', repo('a'))).toEqual([http('progetto').url])
    expect(counted('uguale', 'claude', repo('a'))).toHaveLength(1)
  })

  it('una definizione di progetto spenta lascia il posto a quella utente', () => {
    expect(counted('spento', 'claude', repo('b'))).toEqual([http('utente').url])
  })

  it('in Codex la voce del progetto prende il posto di quella utente', () => {
    expect(counted('solocodex', 'codex')).toEqual([http('utente').url])
    expect(counted('solocodex', 'codex', repo('a'))).toEqual([http('progetto').url])
  })
})
