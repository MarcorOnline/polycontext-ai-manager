import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import type { Entity, Inventory } from '../src/shared/types'
import { copilotTools, type CopilotSource } from '../src/main/copilot/tools'
import type { ResolvedPaths } from '../src/main/paths/resolver'
import { scan } from '../src/main/scanner'
import { askEntity, askStatus } from '../src/renderer/src/copilot/prompts'

// Una voce di <repo>/.codex/config.toml senza url né command accende o spegne il server ereditato:
// è un override, non una copia da confrontare. Una voce con url o command propri invece si confronta.

describe('override di progetto dei server MCP in Codex', () => {
  let home: string
  let inv: Inventory
  const url = (n: string) => `https://${n}.example.com/mcp`
  const entity = (name: string): Entity => inv.entities.find((e) => e.key === `mcp:${name}`)!
  const inRepo = (name: string, repo: string) => inv.instances.find((i) => i.kind === 'mcp' && i.name === name && i.path.includes(`${path.sep}${repo}${path.sep}`))!
  const detail = async (name: string) => {
    const tools = copilotTools({ inventory: () => inv, profiles: () => [] } as unknown as CopilotSource)
    return (await tools.find((t) => t.name === 'dettaglio_elemento')!.run({ chiave: `mcp:${name}` })) as any
  }

  beforeAll(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-override-'))
    const write = async (file: string, text: string) => {
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, text)
    }
    const names = ['spento', 'nonfidato', 'acceso', 'altro', 'altrospento', 'diverso']
    await fs.mkdir(path.join(home, '.claude'), { recursive: true })
    const repo = (n: string) => path.join(home, 'repos', n)
    await write(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: Object.fromEntries(names.map((n) => [n, { type: 'http', url: url(n) }])) }))
    await write(
      path.join(home, '.codex', 'config.toml'),
      [
        ...names.map((n) => `[mcp_servers.${n}]\nurl = "${n === 'diverso' ? url('versione-codex') : url(n)}"`),
        `[projects.'${repo('fidato')}']\ntrust_level = "trusted"`
      ].join('\n')
    )
    await write(
      path.join(repo('fidato'), '.codex', 'config.toml'),
      [
        '[mcp_servers.spento]\nenabled = false',
        '[mcp_servers.acceso]\nenabled = true',
        `[mcp_servers.altro]\nurl = "${url('repo')}"`,
        `[mcp_servers.altrospento]\nurl = "${url('repo')}"\nenabled = false`,
        '[mcp_servers.diverso]\nenabled = false',
        '[mcp_servers.orfano]\nenabled = false'
      ].join('\n')
    )
    await write(path.join(repo('sconosciuto'), '.codex', 'config.toml'), '[mcp_servers.nonfidato]\nenabled = false\n[mcp_servers.orfano]\nenabled = false\nargs = ["--prova"]')
    for (const r of ['fidato', 'sconosciuto']) await fs.mkdir(path.join(repo(r), '.git'), { recursive: true })
    const paths: ResolvedPaths = {
      platform: process.platform,
      home,
      claude: { home: path.join(home, '.claude'), stateJson: path.join(home, '.claude.json'), desktopConfigs: [], desktopDataDirs: [] },
      codex: { home: path.join(home, '.codex'), agentsSkills: path.join(home, '.agents', 'skills') },
      orca: { claudeHomes: [], codexHomes: [] },
      machine: { claudeManaged: [], codex: [] }
    }
    inv = (await scan({ roots: [path.join(home, 'repos')], excludeDirs: [], maxDepth: 2 }, paths)).inventory
  })

  it('definizioni uguali e un override non divergono: spento, acceso o in un progetto non trusted', () => {
    for (const n of ['spento', 'acceso', 'nonfidato']) expect([n, entity(n).status]).toEqual([n, 'ok'])
    expect(entity('spento').apps.sort()).toEqual(['claude', 'codex'])
  })

  it('l’override resta fra le istanze, con il suo acceso o spento', () => {
    expect(entity('spento').instanceIds).toHaveLength(3)
    expect(inRepo('spento', 'fidato')).toMatchObject({ override: 'off', enabled: false })
    expect(inRepo('acceso', 'fidato')).toMatchObject({ override: 'on' })
    // Il motivo è la fiducia del progetto, ma la voce si riconosce dalla definizione.
    expect(inRepo('nonfidato', 'sconosciuto')).toMatchObject({ override: 'off', disabledReason: expect.stringContaining('non trusted') })
  })

  it('una voce di progetto con url proprio si confronta, anche spenta', () => {
    for (const n of ['altro', 'altrospento']) {
      expect(inRepo(n, 'fidato').override).toBeUndefined()
      expect([n, entity(n).status]).toEqual([n, 'divergent'])
    }
  })

  it('definizioni utente diverse divergono, e l’override non conta fra le copie', async () => {
    const e = entity('diverso')
    expect(e.status).toBe('divergent')
    const prompt = askEntity(inv, e)
    expect(prompt).toContain('2 copie con lo stesso nome')
    expect(prompt).not.toContain(path.join('repos', 'fidato'))
    expect(askStatus({ inv, profiles: new Map() }, 'divergent')).toContain('diverso (server MCP, 2 copie')
    const d = await detail('diverso')
    expect(d.nota).toContain('2 contenuti diversi')
    expect(d.copie).toHaveLength(2)
    expect(d.override).toMatchObject([{ valore: 'spento' }])
  })

  it('il dettaglio per il copilota non segnala contenuti diversi per un override', async () => {
    const d = await detail('spento')
    expect(d.nota).toBeUndefined()
    expect(d.copie).toHaveLength(2)
    expect(d.override).toHaveLength(1)
    expect(d.contenuto.definizione.url).toBe(url('spento'))
  })

  it('solo override, senza alcuna definizione: niente da confrontare', () => {
    expect(entity('orfano')).toMatchObject({ status: 'ok', native: false, apps: [] })
  })
})
