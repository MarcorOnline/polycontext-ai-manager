import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { collectSkillUsage, emptyUsageCache } from '../src/main/usage/skillUsage'
import { validSkillName } from '../src/main/usage/skillListings'

let home: string
const now = Date.parse('2026-12-18T12:00:00Z')
const iso = (days: number) => new Date(now - days * 86_400_000).toISOString()
const line = (o: unknown) => JSON.stringify(o) + '\n'
const repo = () => path.join(home, 'repo')
const dirs = () => (['claude', 'codex'] as const).map(family => ({ family, dir: path.join(home, family) }))
const read = (cache = emptyUsageCache()) => collectSkillUsage(dirs(), cache, 30, now)

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-listings-'))
  for (const { dir } of dirs()) await fs.mkdir(dir)
})
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true })
})

const claude = (names: string[], days: number, extra = {}) => ({
  type: 'attachment', cwd: repo(), timestamp: iso(days),
  attachment: { type: 'skill_listing', isInitial: true, skillCount: names.length, names, content: names.map(n => `- ${n}: PRIVATE`).join('\n'), ...extra }
})
const meta = (subagent = false) => line({ type: 'session_meta', payload: { cwd: repo(), source: subagent ? { subagent: {} } : 'cli' } })
const block = (rows: string) => `<skills_instructions>\n## Skills\n### Available skills\n${rows}\n</skills_instructions>`
const codex = (text: string, days: number, role = 'developer') => line({
  type: 'response_item', timestamp: iso(days), payload: { type: 'message', role, content: [
    { type: 'input_text', text: 'PRIVATE' }, { type: 'input_text', text }, { type: 'input_text', text: 'PRIVATE' }
  ] }
})

describe('elenchi di skill delle sessioni reali', () => {
  it('confronta gli orari dei record per famiglia e cartella esatta, senza sommare sessioni o contare usi', async () => {
    const sub = path.join(repo(), 'sub')
    await fs.writeFile(path.join(home, 'claude', 'a.jsonl'), [
      claude(['remote:doc', 'doc'], 2),
      claude(['delta'], 1, { isInitial: false }),
      { ...claude(['side'], 1), isSidechain: true },
      { ...claude(['local'], 3), cwd: sub }
    ].map(line).join(''))
    await fs.writeFile(path.join(home, 'claude', 'b.jsonl'), line(claude(['old'], 5)))
    const listing = block('- remote:doc: (file: r2/doc/SKILL.md)\n- agent: PRIVATE <skill><name>hidden</name> (file: C:/PRIVATE/SKILL.md)')
    await fs.writeFile(path.join(home, 'codex', 'a.jsonl'), meta() + codex(listing, 4))
    // Il fork ricopia l'intestazione del padre, ma resta una sessione di subagente.
    await fs.writeFile(path.join(home, 'codex', 'b.jsonl'), meta(true) + meta() + codex(listing, 1))
    const result = await read()
    expect(result.usage.observations).toHaveLength(3)
    expect(result.usage.observations).toEqual(expect.arrayContaining([
      { cwd: repo(), family: 'claude', t: iso(1), names: ['remote:doc', 'doc', 'delta'] },
      { cwd: sub, family: 'claude', t: iso(3), names: ['local'] },
      { cwd: repo(), family: 'codex', t: iso(4), names: ['remote:doc', 'agent'] }
    ]))
    expect(result.usage.uses).toEqual([])
    expect(JSON.stringify(result)).not.toContain('PRIVATE')
  })

  it('Claude distingue uno zero dichiarato da un conteggio incompleto e da una riga illeggibile', async () => {
    await fs.writeFile(path.join(home, 'claude', 'a.jsonl'), [
      claude([], 1),
      { ...claude(['only'], 1, { skillCount: 2 }), cwd: path.join(repo(), 'other') },
      { ...claude(['missing'], 1, { content: '' }), cwd: path.join(repo(), 'none') }
    ].map(line).join(''))
    const result = await read()
    expect(result.usage.observations).toEqual([
      { cwd: repo(), family: 'claude', t: iso(1), names: [] },
      { cwd: path.join(repo(), 'other'), family: 'claude', t: iso(1), names: ['only'], partial: true }
    ])
  })

  it('ignora messaggi degli utenti, righe incomplete, nomi anomali e istanti assenti o scaduti', async () => {
    const row = '- doc: (file: r2/doc/SKILL.md)'
    await fs.writeFile(path.join(home, 'codex', 'a.jsonl'), meta() + codex(block(row), 1, 'user') +
      codex(block(row + '\n- INVALID'), 1) + codex(block(row).replace('</skills_instructions>', ''), 1))
    await fs.writeFile(path.join(home, 'claude', 'a.jsonl'), [
      claude(['expired'], 40), claude(['doc'], 1, { content: 'PRIVATE' }), claude(['PRIVATE value'], 1),
      { ...claude(['undated'], 1), timestamp: undefined }
    ].map(line).join(''))
    const result = await read()
    expect(result.usage.observations).toEqual([])
    expect(JSON.stringify(result)).not.toContain('PRIVATE')
    for (const bad of [null, 1, '../a', 'text here', 'a\nb', 'sk-123456789012345', 'x'.repeat(500)]) expect(validSkillName(bad)).toBe(false)
  })

  it('Claude riconosce le voci solo nome e scarta quelle fuori dal contenuto. Somma i delta della stessa sessione anche dalla cache', async () => {
    const file = path.join(home, 'claude', 'a.jsonl')
    await fs.writeFile(file, line(claude(['doc', 'plug:pdf', 'hidden'], 5, {
      content: '- doc\r\n- plug:pdf: PRIVATE\r\n- spurious: PRIVATE'
    })))
    const first = await read()
    expect(first.cache.v).toBe(7)
    expect(first.usage.observations).toEqual([{ cwd: repo(), family: 'claude', t: iso(5), names: ['doc', 'plug:pdf'], partial: true }])
    await fs.appendFile(file, [
      { ...claude(['added', 'doc'], 4, { isInitial: false }), sessionId: 'a' },
      { ...claude(['other'], 3, { isInitial: false }), sessionId: 'foreign' },
      { ...claude(['sub'], 3, { isInitial: false }), cwd: path.join(repo(), 'sub') }
    ].map(line).join(''))
    const second = await read(first.cache)
    expect(second.usage.observations).toEqual([
      { cwd: repo(), family: 'claude', t: iso(4), names: ['doc', 'plug:pdf', 'added'], partial: true },
      { cwd: path.join(repo(), 'sub'), family: 'claude', t: iso(3), names: ['sub'], partial: true }
    ])
    await fs.appendFile(file, line(claude(['reset'], 2)))
    const reset = await read(second.cache)
    expect(reset.usage.observations?.[0]).toEqual({ cwd: repo(), family: 'claude', t: iso(2), names: ['reset'] })
    await fs.writeFile(path.join(home, 'claude', 'b.jsonl'), line(claude(['orphan'], 1, { isInitial: false })))
    const last = await read(reset.cache)
    expect(last.usage.observations?.[0]).toEqual({ cwd: repo(), family: 'claude', t: iso(1), names: ['orphan'], partial: true })
    expect(JSON.stringify(last)).not.toContain('PRIVATE')
  })

  it('Codex attribuisce solo provenienze non ambigue nei blocchi developer completi, senza tenere radici né descrizioni', async () => {
    const roots = [
      '### Skill roots',
      '- `r4` = `C:/PRIVATE/plugins/cache/openai-curated-remote/canva/17.0/skills`',
      '- `r5` = `C:\\PRIVATE\\Orca\\resources\\native-chat-visuals\\skills`'
    ]
    const rows = [
      '- canva:thumb: (file: r4/thumb/SKILL.md)',
      '- orca-native-chat:visuals: PRIVATE (file: r5/visuals/SKILL.md)',
      '- drive:doc: (file: /PRIVATE/plugins/cache/openai-curated-remote/drive/skills/doc/SKILL.md)',
      '- guess: (file: r7/drive/SKILL.md)',
      '- escape: (file: r4/../../local/SKILL.md)',
      '- ambiguous: (file: r4/ambiguous/SKILL.md)',
      '- ambiguous: (file: r5/ambiguous/SKILL.md)'
    ]
    const listing = block(rows.join('\n')).replace('### Available skills', [...roots, '### Available skills'].join('\n'))
    await fs.writeFile(path.join(home, 'codex', 'a.jsonl'), meta() + codex(block('- old: (file: r5/old/SKILL.md)'), 2) +
      codex(listing, 1) + codex(block('- bad: (file: r4/bad/SKILL.md)\n- ...'), 0))
    const result = await read()
    expect(result.usage.observations).toEqual([{
      family: 'codex', cwd: repo(), t: iso(1),
      names: ['canva:thumb', 'orca-native-chat:visuals', 'drive:doc', 'guess', 'escape', 'ambiguous', 'ambiguous'],
      origins: { 'canva:thumb': 'curated', 'orca-native-chat:visuals': 'orca', 'drive:doc': 'curated' }
    }])
    expect(result.usage.uses).toEqual([])
    expect(JSON.stringify(result)).not.toContain('PRIVATE')
  })

  it('rilegge una riga in corso solo quando completa, con la cartella in cache', async () => {
    const file = path.join(home, 'codex', 'session.jsonl')
    const row = (name: string) => block(`- ${name}: (file: r2/dir/SKILL.md)`)
    await fs.writeFile(file, meta() + codex(row('first'), 3) + codex(row('next'), 2).trimEnd())
    const first = await read()
    expect(first.usage.observations?.[0]?.names).toEqual(['first'])
    await fs.appendFile(file, '\n')
    const second = await read(first.cache)
    expect(second.usage.observations).toEqual([{ cwd: repo(), family: 'codex', t: iso(2), names: ['next'] }])
    expect((await read(second.cache)).usage.observations).toEqual(second.usage.observations)
  })
})
