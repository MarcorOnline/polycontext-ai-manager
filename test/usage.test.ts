import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { collectSkillUsage, emptyUsageCache } from '../src/main/usage/skillUsage'
import { sessionCounts, skillUseCounts } from '../src/renderer/src/lib/model'
import { mcpUseCounts, mcpUseOf } from '../src/shared/budget'

// Cronologie finte di Claude Code e Codex: uso delle skill per repo.
let home: string
const repo = () => path.join(home, 'repos', 'a')
const now = Date.parse('2026-12-10T12:00:00Z')
const iso = (daysAgo: number) => new Date(now - daysAgo * 86_400_000).toISOString()
const line = (o: unknown) => JSON.stringify(o) + '\n'

const claudeDir = () => path.join(home, '.claude', 'projects')
const codexDir = () => path.join(home, '.codex', 'sessions')
const dirs = () => [
  { family: 'claude' as const, dir: claudeDir() },
  { family: 'claude' as const, dir: claudeDir() }, // stessa cartella vista da Orca: non si conta due volte
  { family: 'codex' as const, dir: codexDir() }
]
const claudeFile = () => path.join(claudeDir(), 'C--repos-a', 's1.jsonl')

beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-usage-'))
  await fs.mkdir(path.dirname(claudeFile()), { recursive: true })
  await fs.writeFile(
    claudeFile(),
    [
      line({ type: 'user', cwd: repo(), timestamp: iso(2), message: { role: 'user', content: 'ciao' } }),
      line({ type: 'assistant', cwd: repo(), timestamp: iso(2), message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill: 'team-kit:kit-init' } }] } }),
      line({ type: 'assistant', cwd: repo(), timestamp: iso(1), message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill: 'team-kit:kit-init' } }] } }),
      line({ type: 'user', cwd: path.join(repo(), 'sub'), timestamp: iso(1), message: { role: 'user', content: '<command-name>/brand-x</command-name>' } }),
      // Server MCP: utente e di un plugin.
      line({ type: 'assistant', cwd: repo(), timestamp: iso(1), message: { content: [{ type: 'tool_use', name: 'mcp__shop-oms__cerca_ordini', input: {} }] } }),
      line({ type: 'assistant', cwd: repo(), timestamp: iso(1), message: { content: [{ type: 'tool_use', name: 'mcp__plugin_acme-azure_azure__arm', input: {} }] } }),
      // Nel testo di sistema, non un'invocazione:
      line({ type: 'system', cwd: repo(), timestamp: iso(1), content: 'usa lo strumento "Skill"' })
    ].join('')
  )
  const codexFile = path.join(codexDir(), '2026', '12', '09', 'rollout-1.jsonl')
  await fs.mkdir(path.dirname(codexFile), { recursive: true })
  await fs.writeFile(
    codexFile,
    [
      line({ timestamp: iso(1), type: 'session_meta', payload: { cwd: repo() } }),
      line({ timestamp: iso(1), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<skill>\n<name>brand-x</name>\n<path>x</path>' }] } }),
      line({ timestamp: iso(1), type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', input: "tools.exec_command({cmd:\"Get-Content 'C:/Users/m/.agents/skills/openfilm/SKILL.md'\"})" } }),
      line({ timestamp: iso(1), type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"command":"cat skills\\\\demo-reel\\\\SKILL.md"}' } }),
      line({ timestamp: iso(1), type: 'event_msg', payload: { type: 'item_completed', item: { type: 'McpToolCall', server: 'shop-oms', tool: 'cerca_ordini' } } }),
      line({ timestamp: iso(1), type: 'response_item', payload: { type: 'function_call', name: 'js', namespace: 'mcp__cua_repl', arguments: '{}' } }),
      // Modifica della skill: non è un uso.
      line({ timestamp: iso(1), type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: skills/demo-tiktok/SKILL.md' } })
    ].join('')
  )
  // Sessione vecchia, fuori dalla finestra.
  const old = path.join(claudeDir(), 'C--repos-a', 'old.jsonl')
  await fs.writeFile(old, line({ type: 'assistant', cwd: repo(), timestamp: iso(60), message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill: 'vecchia' } }] } }))
  await fs.utimes(old, new Date(now - 60 * 86_400_000), new Date(now - 60 * 86_400_000))
})

afterAll(async () => {
  await fs.rm(home, { recursive: true, force: true })
})

describe('uso delle skill', () => {
  it('conta una sessione per skill e cartella, da Claude e da Codex', async () => {
    const { usage } = await collectSkillUsage(dirs(), emptyUsageCache(), 30, now)
    const got = usage.uses.map((u) => `${u.family} ${u.skill} ${path.relative(home, u.cwd)}`).sort()
    expect(got).toEqual(
      [
        `claude brand-x ${path.join('repos', 'a', 'sub')}`,
        `claude team-kit:kit-init ${path.join('repos', 'a')}`,
        `codex brand-x ${path.join('repos', 'a')}`,
        `codex demo-reel ${path.join('repos', 'a')}`,
        `codex openfilm ${path.join('repos', 'a')}`
      ].sort()
    )
    expect(usage.uses.find((u) => u.skill === 'team-kit:kit-init')?.t).toBe(iso(1))
    // Per repo: comprende le sottocartelle e toglie il prefisso del plugin.
    const all = skillUseCounts(usage, undefined, repo())
    expect(all.get('brand-x')?.n).toBe(2)
    expect(all.get('kit-init')?.n).toBe(1)
    expect(skillUseCounts(usage, 'codex', path.join(home, 'repos', 'b')).size).toBe(0)
    // Una sessione per cronologia nella finestra, con la sua cartella (Claude dalla prima riga che la riporta).
    expect(usage.sessions.map((s) => `${s.family} ${path.relative(home, s.cwd)}`).sort()).toEqual([`claude ${path.join('repos', 'a')}`, `codex ${path.join('repos', 'a')}`])
    expect(sessionCounts(usage, repo())).toEqual({ claude: 1, codex: 1 })
    expect(sessionCounts(usage, path.join(home, 'repos', 'b'))).toEqual({ claude: 0, codex: 0 })
    // Server MCP chiamati: una voce per sessione, server e cartella.
    expect((usage.mcp ?? []).map((u) => `${u.family} ${u.server}`).sort()).toEqual(['claude plugin_acme-azure_azure', 'claude shop-oms', 'codex cua_repl', 'codex shop-oms'])
    const mcp = mcpUseCounts(usage, undefined, repo())
    expect(mcp.get('shop-oms')?.n).toBe(2)
    expect(mcpUseOf(mcp, 'azure', 'plugin:acme-azure@acme')?.n).toBe(1)
    expect(mcpUseOf(mcp, 'azure')).toBeUndefined()
  })

  it('alla volta dopo legge solo le righe nuove', async () => {
    const first = await collectSkillUsage(dirs(), emptyUsageCache(), 30, now)
    const before = first.cache.files[claudeFile()]
    expect(before.offset).toBe(before.size)
    await fs.appendFile(claudeFile(), line({ type: 'assistant', cwd: repo(), timestamp: iso(0), message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill: 'nuova' } }] } }))
    // Riga a metà (in scrittura): si rilegge la prossima volta.
    await fs.appendFile(claudeFile(), '{"type":"assistant","cwd":')
    const second = await collectSkillUsage(dirs(), first.cache, 30, now)
    const after = second.cache.files[claudeFile()]
    expect(after.offset).toBeGreaterThan(before.offset)
    expect(after.offset).toBeLessThan(after.size)
    expect(second.usage.uses.map((u) => u.skill)).toContain('nuova')
    expect(second.usage.uses.filter((u) => u.skill === 'team-kit:kit-init')).toHaveLength(1)
  })

  it('conta gli SKILL.md letti da Claude, non quelli modificati', async () => {
    const dir = path.join(home, 'letti')
    await fs.mkdir(dir, { recursive: true })
    const call = (name: string, input: object) => line({ type: 'assistant', cwd: repo(), timestamp: iso(1), message: { content: [{ type: 'tool_use', name, input }] } })
    await fs.writeFile(path.join(dir, 'r1.jsonl'), [
      call('Read', { file_path: 'C:\\x\\skills\\letta\\SKILL.md' }),
      call('Bash', { command: 'cat ~/polycontext/skills/da-shell/SKILL.md' }),
      call('Edit', { file_path: 'C:/x/skills/modificata/SKILL.md' }),
      call('Read', { file_path: 'C:/x/skills/altro-file/README.md' })
    ].join(''))
    const { usage } = await collectSkillUsage([{ family: 'claude', dir }], emptyUsageCache(), 90, now)
    expect(usage.uses.map((u) => u.skill).sort()).toEqual(['da-shell', 'letta'])
  })

  it('una chat cancellata resta contata fino a fine finestra; una spostata non conta due volte', async () => {
    const dir = path.join(home, 'sparite')
    await fs.mkdir(path.join(dir, 'archivio'), { recursive: true })
    const write = async (name: string, skill: string) => {
      const f = path.join(dir, name)
      await fs.writeFile(f, line({ type: 'assistant', cwd: repo(), timestamp: iso(40), message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill } }] } }))
      await fs.utimes(f, new Date(now - 40 * 86_400_000), new Date(now - 40 * 86_400_000))
      return f
    }
    const gone = await write('gone.jsonl', 'rara')
    const moved = await write('moved.jsonl', 'spostata')
    const src = [{ family: 'claude' as const, dir }]
    const first = await collectSkillUsage(src, emptyUsageCache(), 90, now)
    await fs.rm(gone)
    await fs.rename(moved, path.join(dir, 'archivio', 'moved.jsonl'))
    const second = await collectSkillUsage(src, first.cache, 90, now)
    expect(second.usage.uses.map((u) => u.skill).sort()).toEqual(['rara', 'spostata'])
    expect(second.usage.sessions).toHaveLength(2)
    const later = await collectSkillUsage(src, second.cache, 90, now + 60 * 86_400_000)
    expect(later.usage.uses).toEqual([])
  })
})
