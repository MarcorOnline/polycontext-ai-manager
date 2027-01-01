import { describe, expect, it } from 'vitest'
import type { CloudItem, CloudItemMeta } from '../src/shared/cloud'
import { DEFAULT_SETTINGS } from '../src/main/core/settings'
import { autoApplies, compare, heldAt, outgoing, type CloudBase } from '../src/main/cloud/merge'
import { blobSha } from '../src/main/cloud/gitStore'
import { makeItem } from '../src/main/cloud/snapshot'

// Confronto a tre vie e applicazione automatica: funzioni pure, nessun file.

const texts = new Map<string, string>()
const file = (path: string, text: string, exec?: boolean) => {
  const sha = blobSha(Buffer.from(text))
  texts.set(sha, text)
  return { path, sha, size: text.length, ...(exec === undefined ? {} : { exec }) }
}
const skill = (files: Record<string, string>, meta: CloudItemMeta = { targets: ['claude'] }) => makeItem('skill:a', meta, Object.entries(files).map(([p, t]) => file(p, t)))
const [v1, v2, v3] = ['uno', 'due', 'tre'].map((t) => skill({ 'SKILL.md': t }))

const one = (base: CloudItem | undefined, local: CloudItem | undefined, remote: CloudItem | undefined, more: { held?: Record<string, string>; skip?: string[]; unresolved?: string[] } = {}) => {
  const key = (local ?? remote ?? base)!.key
  const b: CloudBase = base ? { [key]: base.hash } : {}
  return compare({ base: b, local: new Map(local ? [[key, local]] : []), remote: new Map(remote ? [[key, remote]] : []), held: more.held ?? {}, skip: new Set(more.skip), unresolved: new Set(more.unresolved) })
}

describe('confronto a tre vie', () => {
  it.each([
    // base, qui, GitHub → direzione, tipo
    ['cambiato solo qui', v1, v2, v1, 'push', 'changed'],
    ['cambiato solo su GitHub', v1, v1, v2, 'pull', 'changed'],
    ['cambiato in modi diversi', v1, v2, v3, 'conflict', 'changed'],
    ['eliminato qui', v1, undefined, v1, 'push', 'removed'],
    ['eliminato su GitHub', v1, v1, undefined, 'pull', 'removed'],
    ['eliminato qui e cambiato su GitHub', v1, undefined, v2, 'conflict', 'removed'],
    ['cambiato qui ed eliminato su GitHub', v1, v2, undefined, 'conflict', 'removed'],
    ['nuovo qui', undefined, v1, undefined, 'push', 'added'],
    ['nuovo su GitHub', undefined, undefined, v1, 'pull', 'added'],
    ['diverso senza versione concordata', undefined, v1, v2, 'conflict', 'changed']
  ])('%s', (_, base, local, remote, direction, change) => {
    const r = one(base, local, remote)
    expect(r.changes).toEqual([expect.objectContaining({ key: 'skill:a', kind: 'skill', title: 'a', direction, change })])
    expect(r.changes[0].remoteHash).toBe(remote?.hash)
    expect(r.agreed).toEqual(base ? { 'skill:a': base.hash } : {})
  })

  it('uguali da entrambe le parti: si registra, anche se la base era un’altra o mancava', () => {
    for (const base of [undefined, v1, v2]) expect(one(base, v2, v2)).toEqual({ changes: [], agreed: { 'skill:a': v2.hash } })
  })

  it('eliminati da entrambe le parti: escono dalla base', () => {
    expect(one(v1, undefined, undefined)).toEqual({ changes: [], agreed: {} })
  })

  it('un elemento fermato o senza cartella non è eliminato e non si aggiorna', () => {
    for (const more of [{ skip: ['skill:a'] }, { unresolved: ['skill:a'] }])
      for (const [local, remote] of [[undefined, v1], [undefined, v2], [v1, undefined], [v2, v1]]) expect(one(v1, local, remote, more)).toEqual({ changes: [], agreed: { 'skill:a': v1.hash } })
  })

  it('un rinvio vale finché non cambia una delle due parti', () => {
    const at = { held: { 'skill:a': heldAt(v2.hash, v1.hash) } }
    expect(one(v1, v1, v2, at).changes[0].held).toBe(true)
    expect(one(v1, v1, v3, at).changes[0].held).toBeUndefined()
    // Modificato qui dopo il rinvio: si torna a chiedere, altrimenti non salirebbe più senza dirlo.
    expect(one(v1, v3, v2, at).changes[0]).toMatchObject({ direction: 'conflict' })
    expect(one(v1, v3, v2, at).changes[0].held).toBeUndefined()
    expect(one(v1, v1, undefined, { held: { 'skill:a': heldAt(undefined, v1.hash) } }).changes[0].held).toBe(true)
    // Piano annullato: qui è tornata la versione vecchia, che non deve ripartire.
    expect(one(v2, v1, v2, at).changes[0]).toMatchObject({ direction: 'push', held: true })
  })

  it('dice quali file e quali metadati cambiano', () => {
    const a = skill({ 'SKILL.md': 'x', 'a.md': '1', 'b.md': '2' })
    const b = skill({ 'SKILL.md': 'x', 'a.md': '9', 'c.md': '3' }, { targets: ['claude', 'agents'], default: 'off' })
    expect(one(a, a, b).changes[0]).toMatchObject({ files: ['a.md', 'b.md', 'c.md'], detail: 'cambiano le destinazioni, spento di default' })
  })

  it('le impostazioni ai default di un PC nuovo non sono una scelta, un ritorno al default sì', () => {
    const at = (v: number) => makeItem('setting:maxDepth', { value: v })
    const dflt = at(DEFAULT_SETTINGS.maxDepth)
    expect(one(undefined, dflt, undefined)).toEqual({ changes: [], agreed: {} })
    expect(one(undefined, dflt, at(9)).changes[0]).toMatchObject({ direction: 'pull', change: 'added' })
    expect(one(undefined, at(3), at(9)).changes[0]).toMatchObject({ direction: 'conflict' })
    expect(one(at(9), dflt, at(9)).changes[0]).toMatchObject({ direction: 'push', change: 'changed' })
    expect(one(at(9), at(9), dflt).changes[0]).toMatchObject({ direction: 'pull', change: 'changed' })
    expect(one(undefined, dflt, dflt).agreed).toEqual({ 'setting:maxDepth': dflt.hash })
  })

  it('di un plugin contano solo gli agenti che lo hanno qui, e l’invio conserva gli altri', () => {
    const p = (value: unknown) => makeItem('plugin:x@m', { value })
    const both = p({ claude: { enabled: true }, codex: { enabled: true } })
    const here = p({ claude: { enabled: true } })
    const off = p({ claude: { enabled: false } })
    const r = one(undefined, here, both)
    expect(r).toEqual({ changes: [], agreed: { 'plugin:x@m': here.hash } })
    expect(one(here, here, p({ claude: { enabled: false }, codex: { enabled: true } })).changes[0].direction).toBe('pull')
    expect(one(here, off, both).changes[0].direction).toBe('push')
    expect(outgoing(off, both).meta.value).toEqual({ claude: { enabled: false }, codex: { enabled: true } })
  })

  it('chi invia da Windows conserva il permesso di esecuzione che c’è già', () => {
    const remote = makeItem('skill:a', {}, [file('SKILL.md', 'x', true), file('run.sh', 'echo', true)])
    const win = makeItem('skill:a', {}, [file('SKILL.md', 'y'), file('run.sh', 'echo 2')])
    const unix = makeItem('skill:a', {}, [file('SKILL.md', 'y', false), file('run.sh', 'echo 2', true)])
    expect(outgoing(win, remote).files.map((f) => !!f.exec)).toEqual([true, true])
    expect(outgoing(unix, remote).files.map((f) => !!f.exec)).toEqual([false, true])
    expect(outgoing(win, remote).hash).toBe(unix.hash)
  })
})

describe('applicazione automatica', () => {
  const o = { text: (sha: string) => texts.get(sha), has: (k: string) => k === 'skill:a' }
  const auto = (a: CloudItem | undefined, b: CloudItem | undefined) => autoApplies((a ?? b)!.key, a, b, o)
  const md = (front: string, body = 'corpo') => `---\nname: a\ndescription: prova\n${front}---\n${body}\n`
  const change = (a: string, b: string, path = 'SKILL.md') => auto(skill({ 'SKILL.md': 'x', [path]: a }), skill({ 'SKILL.md': 'x', [path]: b }))

  it('skill presente: solo testi e default', () => {
    expect(change(md(''), md('', 'altro'))).toBe(true)
    expect(change(md(''), md('version: 2\nlicense: MIT\nargument-hint: x\nmetadata:\n  a: 1\n'))).toBe(true)
    expect(change('a', 'b', 'note.md')).toBe(true)
    expect(auto(skill({ 'SKILL.md': 'x' }), skill({ 'SKILL.md': 'x', 'references/a.md': 'nuovo' }))).toBe(true)
    expect(auto(skill({ 'SKILL.md': 'x' }), skill({ 'SKILL.md': 'x' }, { targets: ['claude'], default: 'off' }))).toBe(true)
  })

  it.each(['requirements.txt', 'run.sh', 'a.py', 'a.html', 'a.json', 'a.yaml', 'senza-estensione', 'a.md.js'])('mai con %s', (p) => expect(change('a', 'b', p)).toBe(false))

  it('mai con chiavi del frontmatter che danno permessi o avviano comandi, nuove, cambiate o tolte', () => {
    for (const k of ['allowed-tools: Bash', 'hooks:\n  Stop: []', 'model: opus', 'Allowed-Tools: Bash', 'disable-model-invocation: true', 'user-invocable: false', 'paths: "**"', 'context: fork', 'shell: bash']) {
      expect(change(md(''), md(`${k}\n`)), k).toBe(false)
      expect(change(md(`${k}\n`), md('')), k).toBe(false)
      expect(change(md(`${k}\n`), md(`${k}\n`, 'altro')), k).toBe(true)
    }
    expect(change(md('allowed-tools: Read\n'), md('allowed-tools: Bash\n'))).toBe(false)
    // Frontmatter che non si legge con certezza.
    for (const bad of ['---\nname: [a\n---\n', '---\nname: a\n', '\n---\nallowed-tools: Bash\n---\n', '---\nname: a\nname: b\n---\n', '---\n- a\n---\n']) expect(change('x', bad), bad).toBe(false)
    expect(auto(skill({ 'SKILL.md': 'x' }), skill({ 'SKILL.md': 'x', 'agents/b.md': md('tools: Bash\n') }))).toBe(false)
  })

  it('mai con comandi aggiunti o cambiati', () => {
    expect(change('a', 'a !`whoami`')).toBe(false)
    expect(change('a', 'a\n```!\nwhoami\n```\n')).toBe(false)
    expect(change('a', 'a\n~~~ !\nwhoami\n~~~\n')).toBe(false)
    expect(change('!`git status`', '!`git status; whoami`')).toBe(false)
    expect(change('! `whoami`', '!`whoami`')).toBe(false)
    expect(change('!`date`', '!`date` !`date`')).toBe(false)
    expect(change('```!\na\n```\nb', '```!\na\nb\n```')).toBe(false)
    expect(change('a', '!`whoami`', 'note.md')).toBe(false)
    expect(change('uno !`date`', 'due !`date`')).toBe(true)
  })

  it('mai per skill nuove, eliminate, con altre destinazioni, con file tolti o non letti', () => {
    expect(auto(undefined, v1)).toBe(false)
    expect(auto(v1, undefined)).toBe(false)
    expect(auto(skill({ 'SKILL.md': 'x' }), skill({ 'SKILL.md': 'x' }, { targets: ['claude', 'agents'] }))).toBe(false)
    expect(auto(skill({ 'SKILL.md': 'x' }), skill({ 'SKILL.md': 'x' }, { targets: ['claude'], sharedCodex: true }))).toBe(false)
    expect(auto(skill({ 'SKILL.md': 'x', 'a.md': '1' }), skill({ 'SKILL.md': 'x' }))).toBe(false)
    expect(autoApplies('skill:a', v1, v2, { ...o, text: () => undefined })).toBe(false)
  })

  it('server MCP: solo il default; istruzioni e plugin mai', () => {
    const mcp = (text: string, meta: CloudItemMeta = { targets: ['mcp-claude'] }) => makeItem('mcp:s', meta, [file('s.yaml', text)])
    expect(auto(mcp('a'), mcp('a', { targets: ['mcp-claude'], default: 'off' }))).toBe(true)
    expect(auto(mcp('a'), mcp('a', { targets: ['mcp-claude', 'mcp-codex'] }))).toBe(false)
    expect(auto(mcp('a'), mcp('b'))).toBe(false)
    expect(auto(undefined, mcp('a'))).toBe(false)
    const ins = (t: string) => makeItem('instructions:global', { targets: ['claude-md'] }, [file('global.md', t)])
    expect(auto(ins('a'), ins('b'))).toBe(false)
    expect(auto(makeItem('plugin:x@m', { value: { claude: { enabled: true } } }), makeItem('plugin:x@m', { value: { claude: { enabled: false } } }))).toBe(false)
  })

  it('eccezioni di elementi presenti ed esclusioni, anche tolte; regole e impostazioni, mai se eliminate', () => {
    const scope = (item: string) => makeItem(`scope:github.com/acme/sito-c|${item}`, { value: 'off' })
    expect(auto(undefined, scope('skill:a'))).toBe(true)
    expect(auto(scope('skill:a'), undefined)).toBe(true)
    expect(auto(undefined, scope('skill:b'))).toBe(false)
    for (const i of [makeItem('ignored:extra|pandoc', { value: true }), makeItem('setting:mascot', { value: false }), makeItem('rules', {}, [file('rules.yaml', 'r')])]) {
      expect(auto(undefined, i)).toBe(true)
      expect(auto(i, undefined)).toBe(i.key.startsWith('ignored:'))
    }
  })
})
