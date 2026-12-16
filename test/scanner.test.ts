import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Location } from '@shared/types'
import { maskDef, maskSecrets } from '../src/main/core/secrets'
import { Collector } from '../src/main/scanner/collector'
import { findImports, parseClaudeMcpMap, parseCodexToml, parseFrontmatter, resolveInstructions } from '../src/main/scanner/parsers'

async function tmpdir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'pc-scan-'))
}
async function skill(dir: string, name: string, desc: string, body = 'corpo') {
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${desc}\n---\n${body}\n`)
}

describe('parser', () => {
  it('frontmatter con description multilinea YAML', () => {
    const fm = parseFrontmatter('---\nname: orca-cli\ndescription: >-\n  Riga uno\n  riga due\n---\n# Corpo')
    expect(fm.name).toBe('orca-cli')
    expect(fm.description).toBe('Riga uno riga due')
    expect(fm.body.trim()).toBe('# Corpo')
  })

  it('import @path: ignora menzioni e blocchi di codice', () => {
    const t = 'Vedi @AGENTS.md e @../.codex/AGENTS.md\nscrivi a @marco\n```\n@ignorato.md\n```\nusa `@inline.md` e @types/node'
    expect(findImports(t)).toEqual(['AGENTS.md', '../.codex/AGENTS.md'])
  })

  it('risolve la catena di import senza cicli', async () => {
    const d = await tmpdir()
    await fs.writeFile(path.join(d, 'A.md'), '@B.md\nA')
    await fs.writeFile(path.join(d, 'B.md'), '@A.md\n@manca.md\nB')
    const r = await resolveInstructions(path.join(d, 'A.md'), d)
    expect(r.imports.map((p) => path.basename(p))).toEqual(['B.md'])
    expect(r.missing).toEqual(['manca.md'])
    expect(r.text).toContain('B')
  })

  it('config.toml di Codex: mcp, env_vars, bearer, plugin, toggle skill, trust', () => {
    const cfg = parseCodexToml(`
[mcp_servers.a]
command = "npx"
args = ["-y", "a"]
env_vars = ["A_KEY"]
[mcp_servers.a.env]
X = "1"
[mcp_servers.b]
url = "https://b/mcp"
bearer_token_env_var = "B_TOKEN"
[mcp_servers.c]
enabled = false
[plugins."p@m"]
enabled = false
[[skills.config]]
name = "s1"
enabled = false
[projects.'C:\\x']
trust_level = "trusted"
`)
    expect(cfg.mcp.map((m) => [m.name, m.def.transport, m.enabled])).toEqual([
      ['a', 'stdio', true],
      ['b', 'http', true],
      ['c', 'stdio', false]
    ])
    expect(cfg.mcp[0].def.envPassthrough).toEqual(['A_KEY'])
    expect(cfg.mcp[1].def.bearerTokenEnvVar).toBe('B_TOKEN')
    expect(cfg.mcp[2].disabledReason).toMatch(/override/)
    expect(cfg.plugins).toEqual([{ id: 'p@m', enabled: false, explicit: true }])
    expect(cfg.skillToggles).toEqual([{ name: 's1', path: undefined, enabled: false }])
    expect(cfg.trustedProjects).toEqual(['C:\\x'])
  })

  it('mappa MCP Claude: wrapper mcpServers, tipo http e variabili del plugin', () => {
    const r = parseClaudeMcpMap({ mcpServers: { x: { type: 'http', url: 'https://x' }, y: { command: '${CLAUDE_PLUGIN_ROOT}/bin/y' } } }, { CLAUDE_PLUGIN_ROOT: '/p' })
    expect(r.map((m) => m.def.transport)).toEqual(['http', 'stdio'])
    expect(r[1].def.command).toBe('/p/bin/y')
  })
})

describe('segreti', () => {
  it('maschera env sensibili, credenziali nell’URL e query token', () => {
    const d = maskDef({ name: 'x', transport: 'http', url: 'https://u:pass123@h/mcp?token=abc', env: { API_KEY: 'sk-1234567890abcdef', LOG_LEVEL: 'debug' } })
    expect(d.url).toBe('https://u:***@h/mcp?token=***')
    expect(d.env?.API_KEY).not.toContain('1234567890')
    expect(d.env?.LOG_LEVEL).toBe('debug')
    expect(maskSecrets('Authorization: Bearer abcdefghijkl', [])).toBe('Authorization: Bearer ***')
  })
})

describe('collector: stati delle entità', () => {
  it('collegato, duplicato, divergente, disattivato', async () => {
    const d = await tmpdir()
    const c = new Collector(d)
    const L = (id: string, p: string, consumers: Location['consumers']) => c.location(id, id, 'user', p, consumers)
    const src = path.join(d, 'src')
    await skill(path.join(src, 'linked'), 'linked', 'desc L')
    await skill(path.join(src, 'same'), 'same', 'desc S')
    await skill(path.join(src, 'diff'), 'diff', 'desc A')
    const other = path.join(d, 'other')
    await fs.mkdir(other)
    await fs.symlink(path.join(src, 'linked'), path.join(other, 'linked'), 'junction')
    await skill(path.join(other, 'same'), 'same', 'desc S')
    await skill(path.join(other, 'diff'), 'diff', 'desc B')
    await skill(path.join(other, 'off'), 'off', 'desc O')

    // Codex carica sia ~/.codex/skills sia ~/.agents/skills: lì la stessa skill c'è due volte.
    const agents = path.join(d, 'agents')
    await skill(path.join(agents, 'same'), 'same', 'desc S')
    await skill(path.join(agents, 'off'), 'off', 'desc O')

    await c.skillsDir(src, L('a', src, ['claude']))
    await c.skillsDir(other, L('b', other, ['codex']), { toggles: [{ name: 'off', enabled: false }] })
    // Solo fra app diverse: ognuna carica la sua copia, nessun doppione in contesto.
    expect(Object.fromEntries(c.entities().map((x) => [x.name, x.status])).same).toBe('ok')
    await c.skillsDir(agents, L('c', agents, ['codex', 'opencode']), { toggles: [{ name: 'off', enabled: false }] })
    const e = Object.fromEntries(c.entities().map((x) => [x.name, x]))
    expect(e.linked.status).toBe('linked')
    expect(e.same.status).toBe('duplicate')
    // Due copie spente non si caricano: non sono doppioni.
    expect(e.off.status).toBe('ok')

    // Divergenza fra copie che aggiorna il fornitore (claude.ai, plugin): solo se la stessa app le carica insieme.
    const c2 = new Collector(d)
    const ai = path.join(d, 'ai')
    const plug = path.join(d, 'plug')
    await skill(path.join(ai, 'pdf'), 'pdf', 'Anthropic')
    await skill(path.join(plug, 'pdf'), 'pdf', 'OpenAI')
    await c2.skillsDir(ai, c2.location('ai', 'ai', 'user', ai, ['claude']), { source: 'claude.ai' })
    await c2.skillsDir(plug, c2.location('plug', 'plug', 'user', plug, ['codex']), { source: 'plugin:pdf@openai' })
    expect(c2.entities().find((x) => x.name === 'pdf')?.status).toBe('ok')
    const own = path.join(d, 'own')
    await skill(path.join(own, 'pdf'), 'pdf', 'a mano')
    await c2.skillsDir(own, c2.location('own', 'own', 'user', own, ['codex']))
    expect(c2.entities().find((x) => x.name === 'pdf')?.status).toBe('divergent')
    expect(e.diff.status).toBe('divergent')
    expect(e.same.apps.sort()).toEqual(['claude', 'codex', 'opencode'])
    expect(e.off.apps).toEqual([])
    expect(c.instances.find((i) => i.name === 'linked' && i.locationId === 'b')?.linked).toBe(true)
  })
})

describe('collector: struttura delle cartelle skill', () => {
  it('scende in synced/<bucket>/ ma non nelle sottocartelle dei plugin; segnala link rotti', async () => {
    const d = await tmpdir()
    const c = new Collector(d)
    const loc = c.location('x', 'X', 'user', d, ['claude'])
    await skill(path.join(d, 'synced', 'bucket1', 'from-claude-ai'), 'from-claude-ai', 'D')
    await fs.mkdir(path.join(d, 'synced', 'bucket1', '.staging', 'tmp'), { recursive: true })
    await skill(path.join(d, 'plain'), 'plain', 'D')
    await skill(path.join(d, 'v1', 'nested'), 'nested', 'D')
    await fs.symlink(path.join(d, 'non-esiste'), path.join(d, 'broken'), 'junction')
    const found = await c.skillsDir(d, loc)
    expect(found.map((s) => s.name).sort()).toEqual(['from-claude-ai', 'plain'])
    expect(found.find((s) => s.name === 'from-claude-ai')?.source).toBe('claude.ai')
    expect(c.issues.some((i) => i.message.includes('link non risolvibile'))).toBe(true)
  })
})
