import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { EditOp, Settings } from '../src/shared/types'
import { DEFAULT_SETTINGS } from '../src/main/core/settings'
import type { ResolvedPaths } from '../src/main/paths/resolver'
import { unifiedDiff } from '../src/main/core/diff'
import { applyDocOps, DocEditError, parseDoc } from '../src/main/sync/docEdit'
import { checkConfigPath, configScope, hasSecrets, maskConfigText, readConfig, type ConfigScope } from '../src/main/sync/configFiles'
import { initializeAgentGuide } from '../src/main/sync/agentGuide'
import { SyncEngine } from '../src/main/sync/engine'

// Modifiche ai file di configurazione proposte dal copilota: formati, percorsi ammessi, segreti, piani e backup.
// Tutto su una home finta.

describe('modifiche puntuali: il resto del file non cambia', () => {
  const JSON_TEXT = ['{', '  // commento', '  "model": "opus",', '  "permissions": {', '    "allow": ["Bash(ls)", "Read"],', '    "deny": []', '  },', '  "env": {"A": "1"},', '  "hooks": {}', '}', ''].join('\n')

  it('JSON con commenti: valori, chiavi nuove, liste, chiavi tolte', () => {
    expect(applyDocOps(JSON_TEXT, 'json', [{ op: 'set', key: ['model'], value: 'fable' }])).toBe(JSON_TEXT.replace('"opus"', '"fable"'))
    expect(applyDocOps(JSON_TEXT, 'json', [{ op: 'push', key: ['permissions', 'allow'], value: 'Write' }])).toBe(JSON_TEXT.replace('"Read"]', '"Read", "Write"]'))
    expect(applyDocOps(JSON_TEXT, 'json', [{ op: 'pull', key: ['permissions', 'allow'], value: 'Bash(ls)' }])).toBe(JSON_TEXT.replace('"Bash(ls)", ', ''))
    expect(applyDocOps(JSON_TEXT, 'json', [{ op: 'set', key: ['env', 'B'], value: '2' }])).toBe(JSON_TEXT.replace('{"A": "1"}', '{"A": "1", "B": "2"}'))
    expect(applyDocOps(JSON_TEXT, 'json', [{ op: 'unset', key: ['model'] }])).toBe(JSON_TEXT.replace('  "model": "opus",\n', ''))
    const added = applyDocOps(JSON_TEXT, 'json', [{ op: 'set', key: ['statusLine', 'type'], value: 'command' }])
    expect(added).toBe(JSON_TEXT.replace('  "hooks": {}\n', '  "hooks": {},\n  "statusLine": {\n    "type": "command"\n  }\n'))
    // Già così: il testo resta identico.
    expect(applyDocOps(JSON_TEXT, 'json', [{ op: 'push', key: ['permissions', 'allow'], value: 'Read' }])).toBe(JSON_TEXT)
  })

  it('JSON con CRLF e BOM, e un file vuoto', () => {
    const crlf = '\uFEFF{\r\n  "a": 1\r\n}\r\n'
    expect(applyDocOps(crlf, 'json', [{ op: 'set', key: ['b'], value: true }])).toBe('\uFEFF{\r\n  "a": 1,\r\n  "b": true\r\n}\r\n')
    expect(JSON.parse(applyDocOps('', 'json', [{ op: 'set', key: ['a', 'b'], value: 1 }]))).toEqual({ a: { b: 1 } })
    expect(() => applyDocOps('{"a": "x"}', 'json', [{ op: 'set', key: ['a', 'b'], value: 1 }])).toThrow(DocEditError)
    expect(() => applyDocOps('{"a": 1}', 'json', [{ op: 'push', key: ['a'], value: 1 }])).toThrow(/non è una lista/)
  })

  it('JSON: i commenti accanto alle voci restano con la loro voce', () => {
    const doc = (...lines: string[]) => ['{', '  "a": {', ...lines.map((l) => `    ${l}`), '  }', '}', ''].join('\n')
    const set = (text: string) => applyDocOps(text, 'json', [{ op: 'set', key: ['a', 'z'], value: 9 }])
    const unset = (text: string, k: string) => applyDocOps(text, 'json', [{ op: 'unset', key: ['a', k] }])
    expect(set(doc('// sopra', '"x": 1 // uno'))).toBe(doc('// sopra', '"x": 1, // uno', '"z": 9'))
    expect(set(doc('"x": 1, // uno', '// coda'))).toBe(doc('"x": 1, // uno', '"z": 9,', '// coda'))
    const three = doc('// prima', '"x": 1, // uno', '// seconda', '"y": 2, // due', '// terza', '"w": 3 // tre')
    expect(unset(three, 'x')).toBe(doc('// prima', '// seconda', '"y": 2, // due', '// terza', '"w": 3 // tre'))
    expect(unset(three, 'w')).toBe(doc('// prima', '"x": 1, // uno', '// seconda', '"y": 2 // due', '// terza'))
    expect(unset(doc('// resta', '"x": 1'), 'x')).toBe(doc('// resta'))
    expect(unset(doc('"x": 1'), 'x')).toBe('{\n  "a": {}\n}\n')
    expect(unset('{"a":{"x":1,"y":2}}', 'y')).toBe('{"a":{"x":1}}')
  })

  const TOML = ['# config', 'model = "gpt-5"', '', '[mcp_servers.github]', 'command = "npx"', 'args = [', '  "-y",', '  "gh",', ']', '', '# commento per projects', '[projects."C:\\\\x"]', 'trust_level = "trusted"', '', '[[skills.config]]', 'name = "a"', 'enabled = false', ''].join('\n')

  it('TOML: chiavi, tabelle nuove e tolte, liste su più righe; niente liste di tabelle né null', () => {
    expect(applyDocOps(TOML, 'toml', [{ op: 'set', key: ['model'], value: 'gpt-6' }])).toBe(TOML.replace('"gpt-5"', '"gpt-6"'))
    expect(applyDocOps(TOML, 'toml', [{ op: 'set', key: ['mcp_servers', 'github', 'enabled'], value: false }])).toBe(TOML.replace(']\n\n# commento', ']\nenabled = false\n\n# commento'))
    expect(applyDocOps(TOML, 'toml', [{ op: 'push', key: ['mcp_servers', 'github', 'args'], value: '--x' }])).toBe(TOML.replace('  "gh",\n', '  "gh",\n  "--x",\n'))
    const added = applyDocOps(TOML, 'toml', [{ op: 'set', key: ['mcp_servers', 'fs'], value: { command: 'node' } }])
    expect(added).toBe(TOML.replace(']\n\n# commento', ']\n\n[mcp_servers.fs]\ncommand = "node"\n\n# commento'))
    // La tabella tolta porta via le sue righe, non il commento dell'header dopo.
    expect(applyDocOps(TOML, 'toml', [{ op: 'unset', key: ['mcp_servers', 'github'] }])).toBe(TOML.replace(/\[mcp_servers\.github\][\s\S]*?\n\n/, ''))
    expect(() => applyDocOps(TOML, 'toml', [{ op: 'set', key: ['skills', 'config'], value: [] }])).toThrow(/lista di tabelle/)
    expect(() => applyDocOps(TOML, 'toml', [{ op: 'set', key: ['x'], value: null }])).toThrow(/null/)
    expect(parseDoc(applyDocOps(TOML, 'toml', [{ op: 'set', key: ['tui', 'theme'], value: 'dark' }]), 'toml')).toMatchObject({ tui: { theme: 'dark' }, model: 'gpt-5' })
  })

  it('YAML e frontmatter di Markdown: il corpo e i commenti restano', () => {
    const yaml = '# regole\nname: x\nlist:\n  - a\n  - b\nflow: {a: 1, b: 2}\n'
    expect(applyDocOps(yaml, 'yaml', [{ op: 'push', key: ['list'], value: 'c' }])).toBe(yaml.replace('  - b\n', '  - b\n  - c\n'))
    expect(applyDocOps(yaml, 'yaml', [{ op: 'set', key: ['name'], value: 'y' }])).toBe(yaml.replace('name: x', 'name: y'))
    const md = '---\nname: pdf\ndescription: Fa i pdf\n---\n\n# Corpo\ntesto\n'
    expect(applyDocOps(md, 'md', [{ op: 'set', key: ['description'], value: 'Nuova' }])).toBe(md.replace('Fa i pdf', 'Nuova'))
    expect(applyDocOps('# Solo corpo\n', 'md', [{ op: 'set', key: ['name'], value: 'x' }])).toBe('---\nname: x\n---\n# Solo corpo\n')
  })

  it('diff unificato con contesto', () => {
    const d = unifiedDiff('a\nb\nc\nd\ne\nf\ng\nh\n', 'a\nb\nc\nD\ne\nf\ng\nh\n')
    expect(d).toBe('@@ -1,7 +1,7 @@\n a\n b\n c\n-d\n+D\n e\n f\n g')
    expect(unifiedDiff('x\n', 'x\n')).toBe('')
    expect(unifiedDiff('', 'nuovo\n')).toBe('@@ -0,0 +1,1 @@\n+nuovo')
  })
})

describe('segreti mascherati', () => {
  it('JSON: env, header, chiavi sensibili; i riferimenti a variabili e i numeri restano; la cronologia di ~/.claude.json no', () => {
    const text = JSON.stringify(
      {
        env: { ANTHROPIC_API_KEY: 'sk-ant-abcdefghijklmnop', DISABLE_TELEMETRY: '1', FOO: 'barbaz', REF: '${MY_VAR}' },
        oauthAccount: { emailAddress: 'a@b.c' },
        projects: { 'C:/x': { history: [{ display: 'testo della chat' }], allowedTools: [] } },
        mcpServers: { gh: { headers: { Authorization: 'Bearer abcdefghijklmnopqrstu' }, url: 'https://user:pw@host/x?token=abc123', bearer_token_env_var: 'GH_TOKEN' } }
      },
      null,
      2
    )
    const m = maskConfigText(text, 'json', { claudeJson: true })
    for (const s of ['sk-ant-', 'barbaz', 'a@b.c', 'testo della chat', 'abcdefghijklmnopqrstu', 'pw@', 'abc123']) expect(m).not.toContain(s)
    for (const s of ['"DISABLE_TELEMETRY": "1"', '"REF": "${MY_VAR}"', '"emailAddress": "***"', '"bearer_token_env_var": "GH_TOKEN"']) expect(m).toContain(s)
    expect(() => JSON.parse(m)).not.toThrow()
    expect(hasSecrets(text, 'json')).toBe(true)
    expect(hasSecrets('{"model": "opus"}', 'json')).toBe(false)
  })

  it('TOML e frontmatter', () => {
    const toml = 'model = "gpt"\n[mcp_servers.x]\nbearer_token_env_var = "GH_TOKEN"\nenv = { GITHUB_TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz", DEBUG = "true" }\n'
    const m = maskConfigText(toml, 'toml')
    expect(m).toContain('GITHUB_TOKEN = "***"')
    expect(m).toContain('DEBUG = "true"')
    expect(m).toContain('bearer_token_env_var = "GH_TOKEN"')
    expect(maskConfigText('---\nname: x\napi_key: supersecret\n---\ncorpo\n', 'md')).toBe('---\nname: x\napi_key: ***\n---\ncorpo\n')
  })
})

// ---------------- Home finta ----------------

let home: string
let paths: ResolvedPaths
let settings: Settings
let engine: SyncEngine
let scope: ConfigScope
const repo = () => path.join(home, 'repos', 'sito')
const tracked = () => path.join(home, 'repos', 'versionato')
const orca = () => path.join(home, 'orca', 'claude-profiles', 'p1', 'home')
const outside = () => path.join(home, 'fuori')
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, stdio: 'pipe' })
const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir'

async function write(file: string, text: string) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, text)
}
const read = (p: string) => fs.readFile(p, 'utf8')

const SETTINGS = ['{', '  "$schema": "https://json.schemastore.org/claude-code-settings.json",', '  // preferenze', '  "model": "opus",', '  "cleanupPeriodDays": 30', '}', ''].join('\n')

beforeAll(async () => {
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-edit-')))
  paths = {
    platform: process.platform,
    home,
    claude: { home: path.join(home, '.claude'), stateJson: path.join(home, '.claude.json'), desktopConfigs: [], desktopDataDirs: [] },
    codex: { home: path.join(home, '.codex'), agentsSkills: path.join(home, '.agents', 'skills') },
    orca: { claudeHomes: [orca()], codexHomes: [] },
    machine: { claudeManaged: [], codex: [] }
  }
  settings = { ...DEFAULT_SETTINGS, ssotPath: path.join(home, 'polycontext'), sync: { watch: false, autoRealign: false, notify: false } }
  await write(path.join(home, '.claude', 'settings.json'), SETTINGS)
  await write(path.join(home, '.claude', 'projects', 'C--x', 'sessione.jsonl'), '{"testo":"chat"}\n')
  await write(path.join(home, '.claude', '.credentials.json'), '{"token":"x"}')
  await write(path.join(home, '.claude.json'), JSON.stringify({ numStartups: 3, mcpServers: { gh: { env: { GITHUB_TOKEN: 'ghp_abcdefghijklmnopqrstuvwxyz' } } } }, null, 2))
  await write(path.join(home, '.codex', 'config.toml'), 'model = "gpt-5"\n')
  await write(path.join(home, '.codex', 'AGENTS.md'), '# Regole\n')
  await write(path.join(orca(), 'settings.json'), '{"model": "opus"}\n')
  await write(path.join(repo(), 'CLAUDE.md'), '# Sito\n')
  await write(path.join(repo(), 'README.md'), '# Non è configurazione\n')
  await write(path.join(repo(), '.claude', 'settings.local.json'), '{\n  "permissions": {\n    "allow": []\n  }\n}\n')
  await write(path.join(tracked(), '.claude', 'settings.json'), '{\n  "model": "opus"\n}\n')
  git(tracked(), 'init', '-q')
  git(tracked(), 'add', '.')
  await write(path.join(outside(), 'segreto.json'), '{"a": 1}')
  // Una cartella di skill che porta fuori dalle cartelle ammesse.
  await fs.mkdir(path.join(home, '.claude', 'skills'), { recursive: true })
  await fs.symlink(outside(), path.join(home, '.claude', 'skills', 'evasa'), dirLinkType)
  engine = new SyncEngine({ userData: path.join(home, 'userData'), getSettings: () => settings, getPaths: async () => paths, getProjects: () => [repo(), tracked()] })
  await engine.init()
  scope = configScope(paths, [repo(), tracked()], settings.ssotPath)
})

afterAll(async () => {
  engine?.dispose()
  await fs.rm(home, { recursive: true, force: true })
})

describe('percorsi che il copilota legge e modifica', () => {
  it('ammessi: cartelle utente, ~/.claude.json, file e cartelle di progetto, profili di Orca in lettura', async () => {
    for (const p of ['~/.claude/settings.json', '~/.claude.json', '~/.codex/config.toml', path.join(repo(), 'CLAUDE.md'), path.join(repo(), '.claude', 'settings.local.json')])
      await expect(checkConfigPath(scope, p, 'write')).resolves.toMatchObject({ readonly: false })
    await expect(checkConfigPath(scope, path.join(orca(), 'settings.json'), 'read')).resolves.toMatchObject({ readonly: true })
    await expect(checkConfigPath(scope, path.join(orca(), 'settings.json'), 'write')).rejects.toThrow(/Orca/)
  })

  it('esclusi: fuori, chat e credenziali, file di progetto non di configurazione, collegamenti che portano fuori', async () => {
    await expect(checkConfigPath(scope, path.join(outside(), 'segreto.json'), 'read')).rejects.toThrow(/fuori dalle cartelle/)
    await expect(checkConfigPath(scope, '~/.claude/../fuori/segreto.json', 'read')).rejects.toThrow(/fuori dalle cartelle/)
    await expect(checkConfigPath(scope, '~/.claude/projects/C--x/sessione.jsonl', 'read')).rejects.toThrow(/projects/)
    await expect(checkConfigPath(scope, '~/.claude/.credentials.json', 'read')).rejects.toThrow(/credenziali/)
    await expect(checkConfigPath(scope, path.join(repo(), 'README.md'), 'read')).rejects.toThrow(/fuori dalle cartelle/)
    await expect(checkConfigPath(scope, '~/.claude/skills/evasa/segreto.json', 'read')).rejects.toThrow(/porta fuori/)
    await expect(checkConfigPath(scope, 'settings.json', 'read')).rejects.toThrow(/assoluto/)
  })

  it('leggi_file: testo mascherato, una chiave, una cartella senza chat e credenziali', async () => {
    const all = await readConfig(scope, '~/.claude.json')
    expect(all.testo).toContain('"GITHUB_TOKEN": "***"')
    expect(all.segreti).toBeTruthy()
    expect(await readConfig(scope, '~/.claude.json', { key: ['mcpServers', 'gh', 'env'] })).toMatchObject({ valore: '{\n  "GITHUB_TOKEN": "***"\n}' })
    const dir = await readConfig(scope, '~/.claude')
    expect(dir.voci).toEqual(expect.arrayContaining(['settings.json', 'skills/']))
    expect(dir.voci).not.toContain('projects/')
    expect(dir.voci).not.toContain('.credentials.json')
    expect(dir.nascoste).toBeTruthy()
  })
})

describe('accesso esteso al progetto', () => {
  const consent = async (root: string) => root === await fs.realpath(repo())
  const authorized = () => ({ ...scope, access: consent })

  it('chiede solo per i progetti dell’inventario e rispetta il rifiuto', async () => {
    const asked: string[] = []
    const access = async (_root: string, file: string) => { asked.push(file); return false }
    const s = { ...scope, access }
    await readConfig(s, path.join(repo(), 'CLAUDE.md'))
    await expect(readConfig(s, path.join(outside(), 'altro.md'))).rejects.toThrow(/fuori/)
    for (const name of ['.git/config', '.env.json', 'credentials.json', 'logs/x.md', 'sessions/x.md', '.ssh/key.md'])
      await expect(readConfig(s, path.join(repo(), name))).rejects.toThrow()
    expect(asked).toEqual([])
    const file = path.join(repo(), 'README.md')
    await expect(readConfig(s, file)).rejects.toThrow(/non autorizzato/)
    expect((await engine.planEdit([{ op: 'delete', file }], access)).actions).toHaveLength(0)
    expect(asked).toEqual(['README.md', 'README.md'])
    const mixed = await engine.planEdit([{ op: 'delete', file }, { op: 'write', file: path.join(repo(), 'CLAUDE.md'), text: '# New' }], access)
    expect(await engine.autoApplyBlock(mixed.id)).toMatch(/consenso/)
    await expect(readConfig(authorized(), path.join(tracked(), 'README.md'))).rejects.toThrow(/non autorizzato/)
    await expect(readConfig({ ...s, projects: [home] }, path.join(home, 'README.md'))).rejects.toThrow(/fuori/)
  })

  it('legge e propone skill, script e hook, solo Applica scrive e il backup ripristina', async () => {
    const file = path.join(repo(), 'scripts', 'sync_skills.py')
    const skill = path.join(repo(), 'skills', 'local', 'SKILL.md')
    const hook = path.join(repo(), '.githooks', 'pre-commit')
    const config = path.join(repo(), 'scripts', 'prefs.json')
    await write(file, 'sync()\n')
    await write(skill, '# Local\n')
    await write(config, '{"sync":true}')
    await write(path.join(repo(), '.env.json'), '{}')
    const root = await readConfig(authorized(), repo())
    expect(root.voci).toContain('scripts/')
    expect(root.voci).not.toContain('.env.json')
    expect((await readConfig(authorized(), file)).testo).toBe('sync()\n')
    const ops: EditOp[] = [
      { op: 'write', file, text: 'pass\n' },
      { op: 'delete', file: skill },
      { op: 'write', file: hook, text: '#!/bin/sh\nexit 0\n' },
      { op: 'set', file: config, key: ['sync'], value: false }
    ]
    expect((await engine.planEdit(ops)).actions).toHaveLength(0)
    const p = await engine.planEdit(ops, consent)
    expect(p.warnings).toEqual([])
    expect(p.actions).toHaveLength(4)
    expect(p.actions[0].diff).toContain('-sync()')
    expect(await engine.autoApplyBlock(p.id)).toMatch(/consenso/)
    expect(await read(file)).toBe('sync()\n')
    const r = await engine.apply(p.id, p.actions.map(a => a.id))
    expect(r.applied).toBe(4)
    expect(await read(file)).toBe('pass\n')
    await expect(read(skill)).rejects.toThrow()
    expect(await read(hook)).toContain('exit 0')
    expect(JSON.parse(await read(config))).toEqual({ sync: false })
    const back = await engine.planRestore(r.backupId!)
    expect((await engine.apply(back.id, back.actions.map(a => a.id))).applied).toBe(4)
    expect(await read(file)).toBe('sync()\n')
    expect(await read(skill)).toBe('# Local\n')
    expect(JSON.parse(await read(config))).toEqual({ sync: true })
    await expect(read(hook)).rejects.toThrow()
  })

  it('il collegamento .claude/skills non aggira il consenso sulla cartella skills', async () => {
    const skills = path.join(repo(), 'skills')
    const link = path.join(repo(), '.claude', 'skills')
    await write(path.join(skills, 'linked-skill', 'SKILL.md'), '# Skill')
    await fs.symlink(skills, link, dirLinkType)
    const file = path.join(link, 'linked-skill', 'SKILL.md')
    await expect(readConfig({ ...scope, access: async () => false }, file)).rejects.toThrow(/non autorizzato/)
    expect((await readConfig(authorized(), file)).testo).toBe('# Skill')
    const plan = await engine.planEdit([{ op: 'delete', file }], consent)
    expect(await engine.autoApplyBlock(plan.id)).toMatch(/consenso/)
  })

  it('esclude link, segreti e binari e ricontrolla le cartelle dopo il consenso', async () => {
    const link = path.join(repo(), 'linked')
    const file = path.join(link, 'new.py')
    const p = await engine.planEdit([{ op: 'write', file, text: 'pass' }], consent)
    await fs.symlink(outside(), link, dirLinkType)
    await expect(readConfig(authorized(), path.join(link, 'segreto.json'))).rejects.toThrow(/sicuro/)
    expect((await engine.apply(p.id, [p.actions[0].id])).skipped).toHaveLength(1)
    await expect(read(path.join(outside(), 'new.py'))).rejects.toThrow()
    const hard = path.join(repo(), 'hard.json')
    await fs.link(path.join(outside(), 'segreto.json'), hard)
    await expect(readConfig(authorized(), hard)).rejects.toThrow(/sicuro/)
    const script = path.join(repo(), 'scripts', 'special.py')
    await write(script, 'API_KEY = "abcdefghijk"\n')
    expect((await readConfig(authorized(), script)).testo).not.toContain('abcdefghijk')
    expect((await engine.planEdit([{ op: 'delete', file: script }], consent)).actions).toHaveLength(0)
    await write(script, 'a\0b')
    expect((await engine.planEdit([{ op: 'delete', file: script }], consent)).actions).toHaveLength(0)
  })
})

describe('piani di modifica: anteprima, backup, ripristino', () => {
  const plan = (ops: EditOp[]) => engine.planEdit(ops)
  const settingsFile = () => path.join(home, '.claude', 'settings.json')

  it('una chiave: diff in anteprima, scrive solo quel valore, il backup la rimette', async () => {
    const p = await plan([{ op: 'set', file: '~/.claude/settings.json', key: ['model'], value: 'fable' }])
    expect(p.kind).toBe('edit')
    expect(p.actions).toHaveLength(1)
    expect(p.actions[0]).toMatchObject({ op: 'edit', backup: true, path: settingsFile() })
    expect(p.actions[0].detail).toMatch(/imposta model = "fable"/)
    expect(p.actions[0].diff).toContain('-  "model": "opus",\n+  "model": "fable",')
    expect(await engine.autoApplyBlock(p.id)).toBeUndefined()
    const r = await engine.apply(p.id, [p.actions[0].id])
    expect(r).toMatchObject({ applied: 1, failed: [] })
    expect(await read(settingsFile())).toBe(SETTINGS.replace('"opus"', '"fable"'))
    const b = (await engine.getBackups()).find((x) => x.id === r.backupId)!
    expect(b.entries).toEqual([expect.objectContaining({ kind: 'value', keyPath: ['model'], originalPath: settingsFile() })])

    const restore = await engine.planRestore(r.backupId!)
    expect(restore.actions[0].detail).toMatch(/Rimetti model/)
    await engine.apply(restore.id, restore.actions.map((a) => a.id))
    expect(await read(settingsFile())).toBe(SETTINGS)
  })

  it('il file cambiato dopo l’anteprima: l’operazione si salta', async () => {
    const p = await plan([{ op: 'set', file: '~/.claude/settings.json', key: ['cleanupPeriodDays'], value: 90 }])
    await fs.writeFile(settingsFile(), SETTINGS.replace('30', '60'))
    const r = await engine.apply(p.id, [p.actions[0].id])
    expect(r.applied).toBe(0)
    expect(r.skipped[0].reason).toMatch(/cambiato/)
    // Un'altra chiave cambiata intanto non conta: si ricalcola sul file di adesso.
    const q = await plan([{ op: 'set', file: '~/.claude/settings.json', key: ['model'], value: 'fable' }])
    await fs.writeFile(settingsFile(), SETTINGS.replace('30', '45'))
    expect((await engine.apply(q.id, [q.actions[0].id])).applied).toBe(1)
    expect(await read(settingsFile())).toBe(SETTINGS.replace('30', '45').replace('"opus"', '"fable"'))
    await fs.writeFile(settingsFile(), SETTINGS)
  })

  it('file interi: creare, riscrivere ed eliminare, con il ripristino', async () => {
    const md = path.join(home, '.claude', 'agents', 'revisore.md')
    const created = await plan([{ op: 'write', file: md, text: '---\nname: revisore\n---\nRivedi il codice.\n' }])
    expect(created.actions[0].detail).toMatch(/^Crea/)
    const r1 = await engine.apply(created.id, [created.actions[0].id])
    expect(await read(md)).toContain('Rivedi il codice.')

    const del = await plan([{ op: 'delete', file: path.join(home, '.codex', 'AGENTS.md') }])
    expect(del.actions[0].diff).toBe('@@ -1,1 +0,0 @@\n-# Regole')
    const r2 = await engine.apply(del.id, [del.actions[0].id])
    await expect(fs.stat(path.join(home, '.codex', 'AGENTS.md'))).rejects.toThrow()

    for (const id of [r2.backupId!, r1.backupId!]) {
      const back = await engine.planRestore(id)
      await engine.apply(back.id, back.actions.map((a) => a.id))
    }
    expect(await read(path.join(home, '.codex', 'AGENTS.md'))).toBe('# Regole\n')
    await expect(fs.stat(md)).rejects.toThrow()
  })

  it('file nuovo con chiavi: il ripristino lo toglie', async () => {
    const file = path.join(repo(), '.mcp.json')
    const p = await plan([{ op: 'set', file, key: ['mcpServers', 'fs', 'command'], value: 'npx' }])
    const r = await engine.apply(p.id, [p.actions[0].id])
    expect(JSON.parse(await read(file))).toEqual({ mcpServers: { fs: { command: 'npx' } } })
    const back = await engine.planRestore(r.backupId!)
    await engine.apply(back.id, back.actions.map((a) => a.id))
    await expect(fs.stat(file)).rejects.toThrow()
  })

  it('rifiuti: profili di Orca, ~/.claude.json intero, file con segreti, valori mascherati, nessuna modifica', async () => {
    const p = await plan([
      { op: 'set', file: path.join(orca(), 'settings.json'), key: ['model'], value: 'fable' },
      { op: 'write', file: '~/.claude.json', text: '{}' },
      { op: 'set', file: '~/.claude.json', key: ['mcpServers', 'gh', 'env', 'GITHUB_TOKEN'], value: '***' },
      { op: 'set', file: '~/.codex/config.toml', key: ['model'], value: 'gpt-5' }
    ])
    expect(p.actions).toEqual([])
    expect(p.warnings.join('\n')).toMatch(/Orca/)
    expect(p.warnings.join('\n')).toMatch(/scrivi_file ed elimina_file valgono da soli/)
    expect(p.warnings.join('\n')).toMatch(/nessuna modifica/)
    const w = await plan([{ op: 'write', file: '~/.claude.json', text: '{}' }])
    expect(w.warnings.join('\n')).toMatch(/solo per chiavi/)
    const v = await plan([{ op: 'set', file: '~/.claude.json', key: ['mcpServers', 'gh', 'env', 'GITHUB_TOKEN'], value: '***' }])
    expect(v.warnings.join('\n')).toMatch(/mascherato/)
    await write(path.join(home, '.codex', 'segreti.toml'), 'api_key = "supersegreta"\n')
    const s = await plan([{ op: 'write', file: '~/.codex/segreti.toml', text: 'x = 1\n' }])
    expect(s.warnings.join('\n')).toMatch(/segreti/)
  })

  it('basso rischio: no se il file è versionato in git o se tocca comandi, permessi e server', async () => {
    const git1 = await plan([{ op: 'set', file: path.join(tracked(), '.claude', 'settings.json'), key: ['model'], value: 'fable' }])
    expect(await engine.autoApplyBlock(git1.id)).toMatch(/versionato in git/)
    const hooks = await plan([{ op: 'set', file: '~/.claude/settings.json', key: ['hooks', 'Stop'], value: [] }])
    expect(await engine.autoApplyBlock(hooks.id)).toMatch(/hooks/)
    const allow = await plan([{ op: 'push', file: path.join(repo(), '.claude', 'settings.local.json'), key: ['permissions', 'allow'], value: 'Bash(rm -rf *)' }])
    expect(await engine.autoApplyBlock(allow.id)).toMatch(/permissions/)
    const md = await plan([{ op: 'write', file: path.join(repo(), 'CLAUDE.md'), text: '# Sito\n\nUsa pnpm.\n' }])
    expect(await engine.autoApplyBlock(md.id)).toBeUndefined()
    expect(await engine.autoApplyBlock('inesistente')).toMatch(/scaduta/)
  })
})

describe('guida globale di PolyContext', () => {
  const apply = async (remove: boolean) => {
    const p = await engine.planAgentGuide(remove)
    expect(p.warnings).toEqual([])
    expect(p.actions).toHaveLength(4)
    expect((await engine.apply(p.id, p.actions.map(a => a.id))).applied).toBe(4)
  }
  it('installa al primo avvio, conserva lo spegnimento e rispetta le eccezioni locali', async () => {
    const s = { ...settings, onboarded: true }
    expect(await initializeAgentGuide(engine, settings)).toBe('pending')
    expect(await initializeAgentGuide(engine, { ...s, agentGuide: false })).toBe('ready')
    expect((await engine.planAgentGuide(true)).actions).toHaveLength(0)
    expect(await initializeAgentGuide(engine, s)).toBe('ready')
    const dir = tracked()
    const item = async () => (await engine.repoScope(dir)).items.find(i => i.key === 'skill:polycontext')
    expect(await item()).toMatchObject({ active: true })
    for (const value of ['off', 'inherit'] as const) {
      const plan = await engine.planScope([{ key: 'skill:polycontext', repo: dir, value }])
      expect(plan.actions.some(a => a.path.endsWith('settings.local.json'))).toBe(true)
      expect((await engine.apply(plan.id, plan.actions.map(a => a.id))).failed).toEqual([])
      expect((await item())?.active).toBe(value !== 'off')
    }
    await apply(true)
    expect(await initializeAgentGuide(engine, { ...s, agentGuideStatus: 'ready' })).toBe('ready')
    expect((await engine.planAgentGuide(true)).actions).toHaveLength(0)
  })
  it('rispetta override, conserva testo e CRLF, non duplica e rimuove solo i propri file', async () => {
    const file = path.join(paths.codex.home, 'AGENTS.override.md')
    const original = '# Test\r\nIstruzioni personali'
    await write(file, original)
    const p = await engine.planAgentGuide(false)
    expect(await read(file)).toBe(original)
    expect(p.actions.some(a => a.path === file)).toBe(true)
    await apply(false)
    expect(await read(file)).toContain(original + '\r\n\r\n<!-- polycontext')
    expect((await engine.planAgentGuide(false)).actions).toHaveLength(0)
    await write(file, await read(file) + '\r\nAltre note')
    await apply(true)
    expect(await read(file)).toBe(original + '\r\nAltre note')
    expect((await engine.planAgentGuide(true)).actions).toHaveLength(0)
    await expect(read(path.join(paths.codex.agentsSkills, 'polycontext', 'SKILL.md'))).rejects.toThrow()
  })
  it('rifiuta una junction introdotta dopo l’anteprima', async () => {
    const dir = path.join(paths.codex.agentsSkills, 'polycontext')
    const p = await engine.planAgentGuide(false)
    const a = p.actions.find(a => a.path === path.join(dir, 'SKILL.md'))!
    await fs.rmdir(dir)
    await fs.symlink(outside(), dir, 'junction')
    try {
      expect((await engine.apply(p.id, [a.id])).skipped).toHaveLength(1)
      await expect(read(path.join(outside(), 'SKILL.md'))).rejects.toThrow()
    } finally {
      await fs.unlink(dir)
    }
  })
  it('preserva skill omonime, blocchi incompleti e modifiche successive all’anteprima', async () => {
    const file = path.join(paths.claude.home, 'CLAUDE.md')
    const skill = path.join(paths.codex.agentsSkills, 'polycontext', 'SKILL.md')
    await write(skill, 'personale')
    await write(file, '<!-- polycontext:guide')
    for (const remove of [true, false]) {
      const plan = await engine.planAgentGuide(remove)
      expect(plan.warnings).toHaveLength(2)
      expect(plan.actions.some(a => a.path === file || a.path === skill)).toBe(false)
    }
    const p = await engine.planAgentGuide(false)
    const a = p.actions[0]
    await write(a.path!, 'modificato')
    expect((await engine.apply(p.id, [a.id])).skipped).toHaveLength(1)
    expect(await read(a.path!)).toBe('modificato')
  })
})
