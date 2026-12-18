import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Settings } from '../src/shared/types'
import { DEFAULT_SETTINGS } from '../src/main/core/settings'
import { Diagnostics } from '../src/main/core/diagnostics'
import type { ResolvedPaths } from '../src/main/paths/resolver'
import { SyncEngine } from '../src/main/sync/engine'
import { inspect, pointsTo, removeLink } from '../src/main/sync/fsops'
import { loadManifest } from '../src/main/sync/store'

// Home finta: il motore non tocca mai le cartelle reali durante i test.
let home: string
let userData: string
let settings: Settings
let paths: ResolvedPaths
let engine: SyncEngine

const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir'
const P = {
  claude: () => path.join(home, '.claude', 'skills', 'hf-cli'),
  agents: () => path.join(home, '.agents', 'skills', 'hf-cli'),
  codex: () => path.join(home, '.codex', 'skills', 'hf-cli'),
  ssot: () => path.join(home, 'polycontext', 'skills', 'hf-cli'),
  ssotMd: () => path.join(home, 'polycontext', 'skills', 'hf-cli', 'SKILL.md')
}

async function writeSkill(dir: string, body: string) {
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'SKILL.md'), `---\nname: hf-cli\ndescription: test\n---\n${body}\n`)
}

const read = (p: string) => fs.readFile(p, 'utf8')

beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-sync-'))
  userData = path.join(home, 'userData')
  settings = { ...DEFAULT_SETTINGS, ssotPath: path.join(home, 'polycontext'), sync: { watch: false, autoRealign: true, notify: false } }
  paths = {
    platform: process.platform,
    home,
    claude: { home: path.join(home, '.claude'), stateJson: path.join(home, '.claude.json'), desktopConfigs: [], desktopDataDirs: [] },
    codex: { home: path.join(home, '.codex'), agentsSkills: path.join(home, '.agents', 'skills') },
    orca: { claudeHomes: [], codexHomes: [] },
    machine: { claudeManaged: [], codex: [] }
  }
  // Situazione reale di partenza: sorgente in ~/.agents, link da ~/.claude, doppione in ~/.codex.
  await writeSkill(P.agents(), 'versione uno')
  await fs.mkdir(path.dirname(P.claude()), { recursive: true })
  await fs.symlink(P.agents(), P.claude(), dirLinkType)
  await writeSkill(P.codex(), 'versione uno')
  await fs.mkdir(path.join(home, '.codex'), { recursive: true })
  await fs.writeFile(path.join(home, '.codex', 'AGENTS.md'), '# Regole\n\nUsa AGENTS.md.\n')
  await fs.writeFile(path.join(home, '.claude', 'CLAUDE.md'), '@../.codex/AGENTS.md\n')
  engine = new SyncEngine({ userData, diagnostics: new Diagnostics(userData, '0.8.8'), getSettings: () => settings, getPaths: async () => paths })
  await engine.init()
})

afterAll(async () => {
  engine?.dispose()
  await fs.rm(home, { recursive: true, force: true })
})

describe('fsops', () => {
  it('removeLink elimina la junction ma non il contenuto a cui punta', async () => {
    const target = path.join(home, 'tmp-target')
    const link = path.join(home, 'tmp-link')
    await writeSkill(target, 'non toccare')
    await fs.symlink(target, link, dirLinkType)
    await removeLink(link)
    expect((await inspect(link)).kind).toBe('missing')
    expect(await read(path.join(target, 'SKILL.md'))).toContain('non toccare')
    await expect(removeLink(target)).rejects.toThrow(/non è un link/)
  })
})

describe('sincronizzazione', () => {
  let adoptBackup: string | undefined

  it('propone le skill da adottare con destinazioni e copie', async () => {
    const cands = await engine.candidates()
    const hf = cands.find((c) => c.key === 'skill:hf-cli')!
    expect(hf.identical).toBe(true)
    expect(hf.defaultTargets).toEqual(['claude', 'agents'])
    expect(hf.copies.map((c) => c.target).sort()).toEqual(['agents', 'claude', 'codex'])
    const instr = cands.find((c) => c.key === 'instructions:global')!
    // CLAUDE.md contiene solo un import: non è una copia.
    expect(instr.copies.map((c) => c.target)).toEqual(['codex-agents'])
  })

  it("adozione: anteprima, poi archivio + junction + doppione nel backup", async () => {
    const real = await fs.realpath(P.agents())
    const plan = await engine.planAdopt([{ key: 'skill:hf-cli', sourcePath: real, targets: ['claude', 'agents'] }])
    expect(plan.actions.map((a) => `${a.op}:${a.target ?? ''}`).sort()).toEqual(['adopt:', 'replace:agents', 'replace:claude', 'retire:codex'])
    // Anteprima: nulla è stato scritto.
    expect((await inspect(P.ssot())).kind).toBe('missing')

    const res = await engine.apply(plan.id, plan.actions.map((a) => a.id))
    expect(res.failed).toEqual([])
    expect(res.applied).toBe(4)
    const dir = path.join(userData, 'diagnostics')
    const raw = (await Promise.all((await fs.readdir(dir)).sort().map(name => read(path.join(dir, name))))).join('')
    const rows = raw.trim().split('\n').map(l => JSON.parse(l)).filter(r => r.event === 'sync.apply')
    expect(rows).toMatchObject([
      { outcome: 'start', source: 'utente', kind: 'adopt' },
      { outcome: 'ok', applied: 4, failed: 0, skipped: 0, plan: rows[0].plan }
    ])
    expect(raw).not.toContain('hf-cli')
    expect(raw).not.toContain(plan.id)
    adoptBackup = res.backupId
    expect(await read(P.ssotMd())).toContain('versione uno')
    expect(await pointsTo(P.claude(), P.ssot())).toBe(true)
    expect(await pointsTo(P.agents(), P.ssot())).toBe(true)
    expect((await inspect(P.claude())).kind).toBe('link')
    expect((await inspect(P.codex())).kind).toBe('missing')
    expect((await loadManifest(settings.ssotPath))!.skills['hf-cli'].targets).toEqual(['claude', 'agents'])

    const st = await engine.getStatus()
    expect(st.items[0].targets.every((t) => t.state === 'ok')).toBe(true)
    const backups = await engine.getBackups()
    expect(backups[0].entries.map((e) => e.kind).sort()).toEqual(['dir', 'dir', 'link'])
  })

  it('una modifica esterna viene adottata nell’archivio e la destinazione ricollegata', async () => {
    await removeLink(P.claude())
    await writeSkill(P.claude(), 'versione due, modificata da Claude')
    const before = await engine.refresh()
    expect(before.items[0].targets.find((t) => t.target === 'claude')!.state).toBe('external-edit')

    await engine.verifyAndHeal('watcher')
    expect(await read(P.ssotMd())).toContain('versione due')
    expect(await pointsTo(P.claude(), P.ssot())).toBe(true)
    const log = await engine.getLog()
    expect(log.some((e) => e.op === 'pull' && e.source === 'watcher' && e.ok)).toBe(true)
  })

  it('un link rimosso viene ricreato in automatico', async () => {
    await removeLink(P.agents())
    await engine.verifyAndHeal('watcher')
    expect(await pointsTo(P.agents(), P.ssot())).toBe(true)
  })

  it('il conflitto non si risolve da solo: decide l’utente', async () => {
    await fs.writeFile(P.ssotMd(), '---\nname: hf-cli\ndescription: test\n---\nversione tre, archivio\n')
    await removeLink(P.agents())
    await writeSkill(P.agents(), 'versione quattro, copia diversa')
    const st = await engine.verifyAndHeal('watcher')
    expect(st.items[0].targets.find((t) => t.target === 'agents')!.state).toBe('conflict')
    expect((await inspect(P.agents())).kind).toBe('dir')
    expect(await read(P.ssotMd())).toContain('versione tre')

    const plan = await engine.planRealign()
    const choices = plan.actions.filter((a) => a.id.startsWith('conflict:skill:hf-cli:agents'))
    expect(choices.map((a) => a.op).sort()).toEqual(['pull', 'push'])
    // Entrambe selezionate: vale solo la prima nell'ordine di esecuzione (pull).
    const res = await engine.apply(plan.id, choices.map((a) => a.id))
    expect(res.applied).toBe(1)
    expect(res.skipped).toHaveLength(1)
    expect(await read(P.ssotMd())).toContain('versione quattro')
    expect(await pointsTo(P.agents(), P.ssot())).toBe(true)
  })

  it('istruzioni: AGENTS.md collegato, CLAUDE.md che già lo importa resta com’è', async () => {
    const codexAgents = path.join(home, '.codex', 'AGENTS.md')
    const claudeMd = path.join(home, '.claude', 'CLAUDE.md')
    const plan = await engine.planAdopt([{ key: 'instructions:global', sourcePath: await fs.realpath(codexAgents), targets: ['codex-agents', 'claude-md'] }])
    expect(plan.actions.map((a) => a.op).sort()).toEqual(['adopt', 'replace'])
    expect(plan.warnings.join()).toMatch(/CLAUDE\.md importa già/)
    const res = await engine.apply(plan.id, plan.actions.map((a) => a.id))
    expect(res.failed).toEqual([])

    const ssotFile = path.join(settings.ssotPath, 'instructions', 'AGENTS.md')
    expect(await pointsTo(codexAgents, ssotFile)).toBe(true)
    expect(await read(claudeMd)).toBe('@../.codex/AGENTS.md\n')
    const st = await engine.refresh()
    const item = st.items.find((i) => i.key === 'instructions:global')!
    expect(item.targets.map((t) => `${t.target}:${t.state}`).sort()).toEqual(['claude-md:ok', 'codex-agents:ok'])
    // Modifica sul posto da Codex: è lo stesso file dell'archivio.
    await fs.appendFile(codexAgents, '\nRiga aggiunta da Codex.\n')
    expect(await read(ssotFile)).toContain('Riga aggiunta da Codex')
  })

  it('CLAUDE.md senza import riceve la riga dell’archivio, il resto del testo resta', async () => {
    const claudeMd = path.join(home, '.claude', 'CLAUDE.md')
    await fs.writeFile(claudeMd, 'Regole solo per Claude.\n')
    await engine.verifyAndHeal('watcher')
    const text = await read(claudeMd)
    expect(text.split('\n')[0]).toBe('@~/polycontext/instructions/AGENTS.md')
    expect(text).toContain('Regole solo per Claude.')
  })

  it('il ripristino rimette le cartelle originali e toglie quelle destinazioni dalla gestione', async () => {
    const plan = await engine.planRestore(adoptBackup!)
    expect(plan.actions).toHaveLength(3)
    const res = await engine.apply(plan.id, plan.actions.map((a) => a.id))
    expect(res.failed).toEqual([])
    expect((await inspect(P.agents())).kind).toBe('dir')
    expect(await read(path.join(P.agents(), 'SKILL.md'))).toContain('versione uno')
    expect(await read(path.join(P.codex(), 'SKILL.md'))).toContain('versione uno')
    // ~/.claude/skills/hf-cli torna il link originale verso ~/.agents/skills/hf-cli.
    expect(await pointsTo(P.claude(), P.agents())).toBe(true)
    expect((await loadManifest(settings.ssotPath))!.skills['hf-cli']).toBeUndefined()
  })

  it('ogni piano applicato lascia un commit nell’archivio (se git è disponibile)', async () => {
    const st = await engine.getStatus()
    if (!st.git) return
    const log = await engine.getLog()
    expect(log.filter((e) => e.op === 'commit' && e.ok).length).toBeGreaterThan(0)
  })
})
