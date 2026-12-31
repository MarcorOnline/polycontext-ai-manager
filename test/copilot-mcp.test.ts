import { promises as fs } from 'node:fs'
import { request } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { CopilotPlanRequest, Inventory, Settings, SkillUsage, SuggestionsResult, SyncPlan } from '../src/shared/types'
import { DEFAULT_SETTINGS } from '../src/main/core/settings'
import type { ResolvedPaths } from '../src/main/paths/resolver'
import { scan } from '../src/main/scanner'
import { SyncEngine } from '../src/main/sync/engine'
import { configScope } from '../src/main/sync/configFiles'
import { startCopilotMcp, type CopilotMcp } from '../src/main/copilot/mcpServer'
import { copilotTools, FILE_LIMIT, type CopilotSource, type CopilotTool } from '../src/main/copilot/tools'

// Server MCP del copilota (M4, passo 1): strumenti di sola lettura su una home finta, poi lo stesso via HTTP.

let home: string
let inv: Inventory
let paths: ResolvedPaths
let engine: SyncEngine
let tools: CopilotTool[]
let mcp: CopilotMcp
/** Le proposte arrivate alla chat: titolo, richiesta e piano. */
const proposed: { title: string; req: CopilotPlanRequest; requested: boolean; plan: SyncPlan }[] = []

const SECRET = 'ghp_abcdefghijklmnopqrstuvwx'
const repoA = () => path.join(home, 'repos', 'a')
const repoB = () => path.join(home, 'repos', 'b')
const run = (name: string, args: Record<string, unknown> = {}) => tools.find((t) => t.name === name)!.run(args) as Promise<any>

async function write(file: string, text: string) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, text)
}

const skill = (name: string, body = 'corpo') => `---\nname: ${name}\ndescription: skill ${name}\n---\n${body}\n`

beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-copilot-'))
  paths = {
    platform: process.platform,
    home,
    claude: { home: path.join(home, '.claude'), stateJson: path.join(home, '.claude.json'), desktopConfigs: [], desktopDataDirs: [] },
    codex: { home: path.join(home, '.codex'), agentsSkills: path.join(home, '.agents', 'skills') },
    orca: { claudeHomes: [], codexHomes: [] },
    machine: { claudeManaged: [], codex: [] }
  }
  await write(path.join(home, '.codex', 'skills', '.system', 'skill-installer', 'SKILL.md'), skill('skill-installer'))
  await write(path.join(home, '.claude', 'skills', 'pdf', 'SKILL.md'), skill('pdf', `Usa il token ${SECRET} per scaricare.`))
  await write(path.join(home, '.claude', 'skills', 'lunga', 'SKILL.md'), skill('lunga', 'una riga di testo\n'.repeat(Math.ceil(FILE_LIMIT / 17) + 50)))
  await write(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { github: { type: 'http', url: 'https://api.example.com/mcp', headers: { Authorization: `Bearer ${SECRET}` } } } }))
  for (const repo of [repoA(), repoB()]) {
    await fs.mkdir(path.join(repo, '.git'), { recursive: true })
    await write(path.join(repo, '.claude', 'skills', 'condivisa', 'SKILL.md'), skill('condivisa'))
  }
  await write(path.join(repoA(), 'CLAUDE.md'), '# Repo A\nIstruzioni del repo.\n')
  const settings: Settings = { ...DEFAULT_SETTINGS, ssotPath: path.join(home, 'polycontext'), sync: { watch: false, autoRealign: false, notify: false } }
  inv = (await scan({ roots: [path.join(home, 'repos')], excludeDirs: [], maxDepth: 2 }, paths)).inventory
  engine = new SyncEngine({ userData: path.join(home, 'userData'), getSettings: () => settings, getPaths: async () => paths, getProjects: () => inv.projects.map((p) => p.path) })

  const usage: SkillUsage = {
    days: 30,
    computedAt: new Date().toISOString(),
    durationMs: 1,
    files: 3,
    observations: [
      { family: 'claude', cwd: path.join(repoA(), 'sub'), names: ['altra-cartella'], t: '2026-12-10T09:00:00Z' },
      { family: 'codex', cwd: repoA(), names: ['cloud:docs'], origins: { 'cloud:docs': 'curated' }, partial: true, t: '2026-12-10T08:00:00Z' },
      { family: 'claude', cwd: repoA(), names: ['pdf', 'orca:extra'], origins: { 'orca:extra': 'orca' }, t: '2026-12-10T07:00:00Z' }
    ],
    uses: [
      { skill: 'condivisa', family: 'claude', cwd: repoA(), t: '2026-12-01T10:00:00Z' },
      { skill: 'condivisa', family: 'codex', cwd: repoA(), t: '2026-12-05T10:00:00Z' },
      { skill: 'pdf', family: 'claude', cwd: repoB(), t: '2026-12-02T10:00:00Z' }
    ],
    sessions: [
      { family: 'claude', cwd: repoA(), t: '2026-12-01T10:00:00Z' },
      { family: 'codex', cwd: repoA(), t: '2026-12-05T10:00:00Z' },
      { family: 'claude', cwd: repoB(), t: '2026-12-02T10:00:00Z' }
    ]
  }
  const sug = (repo: string) => ({
    id: `${repo}|skill:pdf|off`, repo, key: 'skill:pdf', kind: 'skill' as const, name: 'pdf', action: 'off' as const, rule: 'Skill mai usate', reason: 'mai usata qui',
    changes: [{ key: 'skill:pdf', repo, value: 'off' as const }], simulate: [{ apps: ['claude' as const], kind: 'skill' as const, name: 'pdf', value: 'off' as const, file: 'x' }], effects: []
  })
  const suggestions: SuggestionsResult = {
    computedAt: new Date().toISOString(),
    rules: { source: 'default', rules: [], errors: [] } as unknown as SuggestionsResult['rules'],
    byRepo: { [repoA()]: [sug(repoA())], [repoB()]: [sug(repoB())] },
    align: [], user: [],
    stuck: {}
  }
  const src: CopilotSource = {
    inventory: () => inv,
    skillUsage: async () => usage,
    skillProbes: () => [
      { family: 'opencode', cwd: repoA(), names: ['demo'], t: '2026-12-10T09:00:00Z' },
      { family: 'claude', cwd: path.join(repoA(), 'sub'), names: ['altra-cartella'], t: '2026-12-10T09:30:00Z' },
      { family: 'claude', cwd: repoA(), names: ['pdf', 'pdf', 'lunga'], t: '2026-12-10T09:00:00Z' },
      { family: 'codex', cwd: repoA(), names: ['solo-cli', 'testo libero', SECRET], error: 'partial', t: '2026-12-10T08:00:00Z' },
      { family: 'codex', cwd: repoB(), names: [], error: 'timeout', t: '2026-12-10T07:00:00Z' }
    ],
    suggestions: async () => suggestions,
    profiles: () => [],
    syncStatus: () => engine.getStatus(),
    repoScope: (repo) => engine.repoScope(repo),
    adoptCandidates: () => engine.candidates(),
    propose: async (title, req, requested) => {
      const plan =
        req.kind === 'references' ? await engine.planReferences(req.repo, req.only, req.remove, req.target) :
        req.kind === 'share' ? await engine.planShare(inv, req.app, req.instances, req.repo) :
        req.kind === 'plugin' ? await engine.planPlugin(inv, req.id) :
        req.kind === 'target' ? await engine.planTarget(req.key, req.app, req.on) :
        req.kind === 'scope' ? await engine.planScope(req.changes) : req.kind === 'adopt' ? await engine.planAdopt(req.requests) : req.kind === 'unmanage'
              ? await engine.planUnmanage(req.keys)
              : req.kind === 'uninstall'
                ? await engine.planUninstall(req.requests)
                : req.kind === 'rules'
                  ? await engine.planRules(req.change)
                  : req.kind === 'edit'
                    ? await engine.planEdit(req.ops, access)
                    : await engine.planRealign()
      proposed.push({ title, req, requested, plan })
      return { plan }
    },
    configScope: async () => configScope(paths, inv.projects.map((p) => p.path), settings.ssotPath, access)
  }
  // Simula il consenso per A e il rifiuto per B, fuori dagli argomenti controllati dal modello.
  async function access(root: string) { return root === await fs.realpath(repoA()) }
  tools = copilotTools(src)
  mcp = await startCopilotMcp(tools, { version: 'test' })
})

afterAll(async () => {
  await mcp?.close()
  engine?.dispose()
  await fs.rm(home, { recursive: true, force: true })
})

describe('strumenti di lettura del copilota', () => {
  it('panoramica: progetti e conteggi dall\'ultima scansione', async () => {
    const r = await run('panoramica')
    expect([...r.progetti].sort()).toEqual([repoA(), repoB()].sort())
    expect(r.elementiPerTipo.skill).toBeGreaterThanOrEqual(3)
    expect(r.elementiPerTipo.mcp).toBe(1)
  })

  it('espone le native a Poly separatamente dalle azioni', async () => {
    const native = { chiave: 'skill:skill-installer', nativo: true }
    expect((await run('elenca_elementi', { cerca: 'skill-installer' })).elementi[0]).toMatchObject(native)
    for (const tool of ['panoramica', 'suggerimenti', 'candidati_adozione']) {
      expect((await run(tool)).nativi).toContainEqual(native)
    }
    expect((await run('candidati_adozione', { chiave: native.chiave })).totale).toBe(0)
  })

  it('elenca_elementi filtra per tipo, progetto e testo', async () => {
    const skills = await run('elenca_elementi', { tipo: 'skill' })
    expect(skills.elementi.every((e: { tipo: string }) => e.tipo === 'skill')).toBe(true)
    const inA = await run('elenca_elementi', { progetto: repoA().replace(/\\/g, '/') })
    expect(inA.elementi.map((e: { chiave: string }) => e.chiave)).toEqual(expect.arrayContaining(['skill:condivisa']))
    expect(inA.elementi.map((e: { chiave: string }) => e.chiave)).not.toContain('skill:pdf')
    const found = await run('elenca_elementi', { cerca: 'PDF' })
    expect(found.elementi.map((e: { chiave: string }) => e.chiave)).toEqual(['skill:pdf'])
    expect((await run('elenca_elementi', { limite: 1 })).elementi).toHaveLength(1)
  })

  it('dettaglio_elemento: testo della skill con i segreti mascherati, troncato oltre il limite', async () => {
    const pdf = await run('dettaglio_elemento', { chiave: 'skill:pdf' })
    expect(pdf.contenuto.skill.testo).toContain('Usa il token')
    expect(JSON.stringify(pdf)).not.toContain(SECRET)
    const lunga = await run('dettaglio_elemento', { chiave: 'skill:lunga' })
    expect(lunga.contenuto.skill.testo).toHaveLength(FILE_LIMIT)
    expect(lunga.contenuto.skill.troncato).toBeGreaterThan(FILE_LIMIT)
    const condivisa = await run('dettaglio_elemento', { chiave: 'skill:condivisa' })
    expect(condivisa.copie).toHaveLength(2)
  })

  it('dettaglio_elemento: un server MCP senza segreti in chiaro, e non misurato', async () => {
    const gh = await run('dettaglio_elemento', { chiave: 'mcp:github' })
    expect(gh.contenuto.definizione.url).toBe('https://api.example.com/mcp')
    expect(JSON.stringify(gh)).not.toContain(SECRET)
    expect(gh.contenuto.profilo).toMatch(/non misurato/)
  })

  it('gli errori di argomento dicono cosa usare', async () => {
    await expect(run('dettaglio_elemento', { chiave: 'skill:inesistente' })).rejects.toThrow(/elenca_elementi/)
    await expect(run('interruttori_progetto', { progetto: path.join(home, 'altrove') })).rejects.toThrow(/panoramica/)
  })

  it('interruttori_progetto e candidati_adozione usano il motore di sincronizzazione', async () => {
    const st = await run('interruttori_progetto', { progetto: repoA() })
    expect(st.repo).toBe(repoA())
    expect(st.isGit).toBe(true)
    const cands = await run('candidati_adozione')
    expect(cands.candidati.map((c: { chiave: string }) => c.chiave)).toContain('skill:condivisa')
    expect((await run('candidati_adozione', { chiave: 'skill:condivisa' })).candidati[0].copie).toHaveLength(2)
    expect((await run('stato_sincronizzazione')).ssotExists).toBe(false)
  })

  it('stato_skill tiene separati inventario, catalogo, contesto e uso per la cartella e il motore richiesti', async () => {
    const args = { progetto: repoA(), motore: 'claude' }
    const all = await run('stato_skill', args)
    expect(all.totali).toEqual({ installate: 3, previste: 3, disponibili: 2, iniettate: 2 })
    expect(all.sonda).toEqual({ data: '2026-12-10T09:00:00Z', esito: 'ok' })
    expect(all.contesto).toEqual({ data: '2026-12-10T07:00:00Z', parziale: false })
    expect(all.gruppi).toEqual(expect.arrayContaining([
      { installate: true, previste: true, disponibili: true, iniettate: true, nomi: ['pdf'] },
      { installate: true, previste: true, disponibili: true, iniettate: false, nomi: ['lunga'] },
      { installate: true, previste: true, disponibili: false, iniettate: false, nomi: ['condivisa'] },
      { installate: false, previste: false, disponibili: false, iniettate: true, origine: 'orca', nomi: ['orca:extra'] }
    ]))
    expect(JSON.stringify(all)).not.toMatch(/altra-cartella|cloud:docs|ghp_|corpo|skill pdf/)
    const filtered = await run('stato_skill', { ...args, cerca: 'EXTRA' })
    expect(filtered.totali).toEqual(all.totali)
    expect(filtered.gruppi).toMatchObject([{ nomi: ['orca:extra'] }])
    await expect(run('stato_skill', { ...args, progetto: path.join(repoA(), 'sub') })).rejects.toThrow(/panoramica/)
    await expect(run('stato_skill', { ...args, motore: 'other' })).rejects.toThrow(/Codex.*OpenCode/)
    const oc = await run('stato_skill', { ...args, motore: 'opencode' })
    expect(oc.totali).toMatchObject({ disponibili: 1, iniettate: null })
  })

  it('stato_skill segnala fonti mancanti, parziali o con errori senza inventare assenze', async () => {
    const missing = await run('stato_skill', { progetto: repoB(), motore: 'claude' })
    expect(missing).toMatchObject({ sonda: null, contesto: null, totali: { disponibili: null, iniettate: null } })
    expect(missing.gruppi[0]).toMatchObject({ disponibili: null, iniettate: null })
    const error = await run('stato_skill', { progetto: repoB(), motore: 'codex' })
    expect(error).toMatchObject({ sonda: { esito: 'timeout' }, totali: { disponibili: null } })
    const partial = await run('stato_skill', { progetto: repoA(), motore: 'codex' })
    expect(partial).toMatchObject({ sonda: { esito: 'partial' }, contesto: { parziale: true }, nomiOmessi: 2 })
    expect(JSON.stringify(partial)).not.toMatch(/testo libero|ghp_/)
    expect(partial.gruppi).toEqual(expect.arrayContaining([
      expect.objectContaining({ nomi: ['cloud:docs'], origine: 'curated', disponibili: null, iniettate: true }),
      expect.objectContaining({ nomi: ['solo-cli'], disponibili: true, iniettate: null })
    ]))
  })

  it('esamina_skill dice uso, chi la nomina e se è protetta', async () => {
    const r = await run('esamina_skill', { skill: ['skill:pdf', 'condivisa', 'non-esiste'], progetto: repoA() })
    expect(r.nonTrovate).toEqual(['non-esiste'])
    const pdf = r.skill.find((x: { chiave: string }) => x.chiave === 'skill:pdf')
    expect(pdf).toMatchObject({ protetto: false, uso: { sessioniNelProgetto: 0, sessioniOvunque: 1 } })
    expect(r.skill.find((x: { chiave: string }) => x.chiave === 'skill:condivisa').uso).toMatchObject({ sessioniNelProgetto: 2, sessioniOvunque: 2 })
    expect(r.cronologieDal).toEqual({ claude: '2026-12-01T10:00:00Z', codex: '2026-12-05T10:00:00Z' })
  })

  it('uso_skill conta le sessioni, anche per un solo progetto', async () => {
    const all = await run('uso_skill')
    expect(all.skill.find((s: { skill: string }) => s.skill === 'condivisa')).toMatchObject({ sessioni: 2, ultimoUso: '2026-12-05T10:00:00Z' })
    const a = await run('uso_skill', { progetto: repoA() })
    expect(a.sessioniNelPeriodo).toEqual({ claude: 1, codex: 1 })
    expect(a.skill.map((s: { skill: string }) => s.skill)).toEqual(['condivisa'])
  })

  it('suggerimenti di un progetto, senza i dati interni per la UI', async () => {
    const r = await run('suggerimenti', { progetto: repoB() })
    expect(Object.keys(r.perProgetto)).toEqual([repoB()])
    expect(r.perProgetto[repoB()][0]).not.toHaveProperty('simulate')
    expect(r.perProgetto[repoB()][0].changes).toEqual([{ key: 'skill:pdf', repo: repoB(), value: 'off' }])
  })
})

/** Una richiesta HTTP grezza al server, con host e header scelti dal test. */
function raw(method: string, headers: Record<string, string>, body = ''): Promise<number> {
  const u = new URL(mcp.url)
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: u.port, path: u.pathname, method, headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers } }, (res) => {
      res.resume()
      resolve(res.statusCode ?? 0)
    })
    req.on('error', reject)
    req.end(body)
  })
}

describe('strumenti di proposta del copilota', () => {
  it('proponi_skill_codex vincola la scelta al progetto in inventario', async () => {
    await run('proponi_skill_codex', { titolo: 'Condividi doc', progetto: repoA(), nomi: ['doc'] })
    expect(proposed.at(-1)?.req).toEqual({ kind: 'references', repo: repoA(), only: ['doc'], remove: false })
    await run('proponi_skill_codex', { titolo: 'Adatta doc', progetto: repoA(), destinazione: 'claude' })
    expect(proposed.at(-1)?.req).toMatchObject({ kind: 'references', target: 'claude' })
    await expect(run('proponi_skill_codex', { titolo: 'Condividi doc', progetto: home })).rejects.toThrow(/panoramica/)
  })

  it('proponi_mirroring porta in archivio le skill di un plugin, e rimanda all’adozione per i file locali', async () => {
    const before = inv
    const dir = path.join(home, '.claude', 'plugins', 'cache', 'negozio', 'officina', '1.0.0')
    const files = { installed: path.join(home, '.claude', 'plugins', 'installed_plugins.json'), settings: path.join(home, '.claude', 'settings.json') }
    await write(path.join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'officina', version: '1.0.0' }))
    await write(path.join(dir, 'skills', 'bozze', 'SKILL.md'), skill('bozze'))
    await write(files.installed, JSON.stringify({ version: 2, plugins: { 'officina@negozio': [{ scope: 'user', installPath: dir, version: '1.0.0' }] } }))
    await write(files.settings, JSON.stringify({ enabledPlugins: { 'officina@negozio': true } }))
    try {
      inv = (await scan({ roots: [path.join(home, 'repos')], excludeDirs: [], maxDepth: 2 }, paths)).inventory
      const r = await run('proponi_mirroring', { titolo: 'Bozze anche su Codex', da: 'claude', nomi: ['bozze'] })
      expect(r.piano).toMatch(/anteprima/)
      const { req, plan } = proposed.at(-1)!
      expect(req).toMatchObject({ kind: 'share', app: 'claude', instances: [inv.instances.find((i) => i.name === 'bozze')!.id] })
      expect(plan).toMatchObject({ kind: 'adopt', mirror: true })
      // Anche se la UI lo applica al rilascio, una proposta di Poly aspetta l'utente.
      expect(await engine.autoApplyBlock(plan.id)).toBeTruthy()
      await expect(fs.stat(path.join(home, '.agents', 'skills', 'bozze'))).rejects.toThrow()
      await expect(run('proponi_mirroring', { titolo: 'Pdf su Codex', da: 'claude', nomi: ['pdf'] })).rejects.toThrow(/plugin/)

      // Con il marketplace registrato lo stesso plugin si può installare in Codex: il mirroring rimanda lì.
      const market = path.join(home, '.claude', 'plugins', 'marketplaces', 'negozio')
      await write(path.join(market, '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'negozio', plugins: [{ name: 'officina', source: './officina' }] }))
      await fs.cp(dir, path.join(market, 'officina'), { recursive: true })
      await write(path.join(home, '.claude', 'plugins', 'known_marketplaces.json'), JSON.stringify({ negozio: { source: { source: 'github', repo: 'negozio/plugins' }, installLocation: market } }))
      inv = (await scan({ roots: [path.join(home, 'repos')], excludeDirs: [], maxDepth: 2 }, paths)).inventory
      await expect(run('proponi_mirroring', { titolo: 'Bozze anche su Codex', da: 'claude', nomi: ['bozze'] })).rejects.toThrow(/proponi_plugin/)
      await run('proponi_plugin', { titolo: 'Officina anche in Codex', plugin: 'plugin:officina@negozio' })
      const native = proposed.at(-1)!
      expect(native.req).toEqual({ kind: 'plugin', id: 'officina@negozio' })
      expect(native.plan.kind).toBe('plugin')
      expect(await engine.autoApplyBlock(native.plan.id)).toContain('installa')
    } finally {
      inv = before
      await fs.rm(path.join(home, '.claude', 'plugins'), { recursive: true })
      await fs.rm(files.settings)
    }
  })

  it('proponi_adozione: copia più recente, destinazioni proposte, acceso solo nei progetti; il piano non scrive nulla', async () => {
    const before = await fs.readdir(home)
    const r = await run('proponi_adozione', { titolo: 'Porta fuori condivisa', elementi: [{ chiave: 'skill:condivisa' }] })
    expect(r.piano).toMatch(/anteprima/)
    expect(r.operazioni.length).toBeGreaterThan(0)
    const last = proposed.at(-1)!
    expect(last.title).toBe('Porta fuori condivisa')
    expect(last.req).toMatchObject({ kind: 'adopt', requests: [{ key: 'skill:condivisa', offExcept: expect.arrayContaining([repoA(), repoB()]) }] })
    expect(last.plan.kind).toBe('adopt')
    // Solo l'anteprima: niente archivio, niente file nuovi.
    expect(await fs.readdir(home)).toEqual(before)
    expect((await run('stato_sincronizzazione')).ssotExists).toBe(false)
  })

  it('proponi_interruttori: il progetto passa dal percorso dell\'inventario', async () => {
    await run('proponi_interruttori', { titolo: 'Spegni pdf in a', modifiche: [{ chiave: 'skill:pdf', progetto: repoA().replace(/\\/g, '/'), valore: 'off' }] })
    expect(proposed.at(-1)!.req).toEqual({ kind: 'scope', changes: [{ key: 'skill:pdf', repo: repoA(), value: 'off' }] })
    expect(proposed.at(-1)!.plan.kind).toBe('scope')
    expect(proposed.at(-1)!.requested).toBe(false)
    await run('proponi_interruttori', { titolo: 'Spegni pdf in a', richiestaEsplicita: true, modifiche: [{ chiave: 'skill:pdf', progetto: repoA(), valore: 'off' }] })
    expect(proposed.at(-1)!.requested).toBe(true)
  })

  it('proponi_disinstallazione: solo plugin di Claude, la chiave plugin: si accetta, il piano dice cosa non trova', async () => {
    const r = await run('proponi_disinstallazione', { titolo: 'Disinstalla nessuno', plugin: [{ id: 'plugin:nessuno@m', scope: 'local', progetto: repoA() }] })
    expect(proposed.at(-1)!.req).toEqual({ kind: 'uninstall', requests: [{ id: 'nessuno@m', scope: 'local', project: repoA() }] })
    expect(proposed.at(-1)!.plan.kind).toBe('uninstall')
    expect(r.piano).toMatch(/nessuna operazione/)
    expect(r.avvisi.join(' ')).toMatch(/nessuno@m non è installato per Claude/)
  })

  it('proponi_regole: valida le regole, mostra il testo del file e non scrive nulla', async () => {
    const before = await fs.readdir(home)
    const r = await run('proponi_regole', {
      titolo: 'Regola per PHP',
      regole: [{ name: 'PHP', when: { extensions: ['.php'] }, on: ['skill:php-*'] }],
      ordine: ['PHP']
    })
    expect(r.piano).toMatch(/anteprima/)
    const last = proposed.at(-1)!
    expect(last.req).toEqual({ kind: 'rules', change: { set: [{ name: 'PHP', when: { extensions: ['.php'] }, on: ['skill:php-*'] }], order: ['PHP'] } })
    expect(last.plan.kind).toBe('rules')
    expect(last.plan.actions[0].detail).toMatch(/Crea .*rules\.yaml: aggiunge «PHP»; ordine: «PHP», «Skill mai usate»/)
    expect(last.plan.actions[0].preview).toMatch(/extensions:\n\s+- php/)
    expect(await fs.readdir(home)).toEqual(before)
    const bad = await run('proponi_regole', { titolo: 'Regola sbagliata', regole: [{ name: 'X', on: ['skill:a'], unused: 10 }] })
    expect(bad.piano).toMatch(/nessuna operazione/)
    expect(bad.avvisi.join(' ')).toMatch(/non sono valide: .*unused vale solo con off/)
    await expect(run('proponi_regole', { titolo: 'Niente da fare' })).rejects.toThrow(/almeno una/)
  })

  it('leggi_file: le cartelle da cui partire, i segreti mascherati, i percorsi fuori rifiutati', async () => {
    const roots = await run('leggi_file')
    expect(roots.utente.claudeJson).toBe(path.join(home, '.claude.json'))
    expect(Object.keys(roots.progetti)).toContain(repoA())
    const r = await run('leggi_file', { percorso: '~/.claude.json' })
    expect(r.testo).not.toContain(SECRET)
    expect(r.testo).toContain('"Authorization":"***"')
    expect((await run('leggi_file', { percorso: path.join(repoA(), 'CLAUDE.md') })).testo).toBe('# Repo A\nIstruzioni del repo.\n')
    expect((await run('leggi_file', { percorso: '~/.claude.json', chiave: 'mcpServers.github.url' })).valore).toBe('"https://api.example.com/mcp"')
    await expect(run('leggi_file', { percorso: path.join(home, 'repos') })).rejects.toThrow(/fuori dalle cartelle/)
  })

  it('proponi_modifica: operazioni controllate, piano con il diff, niente scritto', async () => {
    const before = await fs.readFile(path.join(repoA(), 'CLAUDE.md'), 'utf8')
    const r = await run('proponi_modifica', {
      titolo: 'Istruzioni del repo A',
      operazioni: [{ tipo: 'scrivi_file', file: path.join(repoA(), 'CLAUDE.md'), testo: '# Repo A\nIstruzioni del repo.\nUsa pnpm.\n' }]
    })
    expect(r.piano).toMatch(/anteprima/)
    const last = proposed.at(-1)!
    expect(last.req).toEqual({ kind: 'edit', ops: [{ op: 'write', file: path.join(repoA(), 'CLAUDE.md'), text: '# Repo A\nIstruzioni del repo.\nUsa pnpm.\n' }] })
    expect(last.plan.actions[0].diff).toBe('@@ -1,2 +1,3 @@\n # Repo A\n Istruzioni del repo.\n+Usa pnpm.')
    expect(await fs.readFile(path.join(repoA(), 'CLAUDE.md'), 'utf8')).toBe(before)

    await run('proponi_modifica', { titolo: 'Permessi', operazioni: [{ tipo: 'aggiungi_a_lista', file: path.join(repoA(), '.claude', 'settings.json'), chiave: ['permissions', 'allow'], valore: 'Bash(npm test)' }] })
    expect(proposed.at(-1)!.req).toEqual({ kind: 'edit', ops: [{ op: 'push', file: path.join(repoA(), '.claude', 'settings.json'), key: ['permissions', 'allow'], value: 'Bash(npm test)' }] })
    expect(proposed.at(-1)!.plan.actions[0].detail).toMatch(/^Crea .*settings\.json: aggiungi "Bash\(npm test\)" a permissions\.allow/)

    await expect(run('proponi_modifica', { titolo: 'Senza valore', operazioni: [{ tipo: 'imposta', file: '~/.claude/settings.json', chiave: 'model' }] })).rejects.toThrow(/manca valore/)
    await expect(run('proponi_modifica', { titolo: 'Senza chiave', operazioni: [{ tipo: 'togli_chiave', file: '~/.claude/settings.json' }] })).rejects.toThrow(/serve una chiave/)
    const out = await run('proponi_modifica', { titolo: 'Fuori', operazioni: [{ tipo: 'imposta', file: path.join(home, 'altrove.json'), chiave: 'a', valore: 1 }] })
    expect(out.piano).toMatch(/nessuna operazione/)
    expect(out.avvisi.join(' ')).toMatch(/fuori dalle cartelle/)
  })

  it('errori chiari: candidato inesistente, copia sbagliata, progetto fuori inventario', async () => {
    const n = proposed.length
    await expect(run('proponi_adozione', { titolo: 'x x', elementi: [{ chiave: 'skill:nessuna' }] })).rejects.toThrow(/candidati_adozione/)
    await expect(run('proponi_adozione', { titolo: 'x x', elementi: [{ chiave: 'skill:condivisa', sorgente: path.join(home, 'altrove') }] })).rejects.toThrow(/non è una copia/)
    await expect(run('proponi_interruttori', { titolo: 'x x', modifiche: [{ chiave: 'skill:pdf', progetto: path.join(home, 'altrove'), valore: 'off' }] })).rejects.toThrow(/panoramica/)
    expect(proposed).toHaveLength(n)
  })
})

describe('server MCP del copilota', () => {
  it('ascolta solo su 127.0.0.1', () => {
    expect(mcp.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
  })

  it('con il token: elenca gli strumenti e li chiama', async () => {
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(mcp.url), { requestInit: { headers: { Authorization: `Bearer ${mcp.token}` } } }))
    try {
      const { tools: listed } = await client.listTools()
      expect(listed.map((t) => t.name).sort()).toEqual(tools.map((t) => t.name).sort())
      expect(listed.find((t) => t.name === 'stato_skill')?.inputSchema.required).toEqual(['progetto', 'motore'])
      expect(listed.every((t) => t.annotations?.readOnlyHint)).toBe(true)
      const state = (await client.callTool({ name: 'stato_skill', arguments: { progetto: repoA(), motore: 'claude', cerca: 'extra' } })) as { content: { text: string }[]; isError?: boolean }
      expect(state.isError).toBeFalsy()
      expect(JSON.parse(state.content[0].text).gruppi).toMatchObject([{ nomi: ['orca:extra'], iniettate: true, disponibili: false }])
      const r = (await client.callTool({ name: 'dettaglio_elemento', arguments: { chiave: 'mcp:github' } })) as { content: { text: string }[]; isError?: boolean }
      expect(r.isError).toBeFalsy()
      expect(r.content[0].text).not.toContain(SECRET)
      const bad = (await client.callTool({ name: 'dettaglio_elemento', arguments: { chiave: 'skill:nessuna' } })) as { content: { text: string }[]; isError?: boolean }
      expect(bad.isError).toBe(true)
      expect(bad.content[0].text).toMatch(/non trovato/)
    } finally {
      await client.close()
    }
  })

  it('via MCP legge e propone lo script solo nel progetto autorizzato', async () => {
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(mcp.url), { requestInit: { headers: { Authorization: `Bearer ${mcp.token}` } } }))
    try {
      const file = path.join(repoA(), 'scripts', 'sync_skills.py')
      const other = path.join(repoB(), 'scripts', 'sync_skills.py')
      await write(file, 'sync()\n')
      await write(other, 'private_sync()\n')
      const denied = await client.callTool({ name: 'leggi_file', arguments: { percorso: other, autorizzato: true } })
      expect(denied.isError).toBe(true)
      expect(JSON.stringify(denied)).not.toContain('private_sync')
      const allowed = await client.callTool({ name: 'leggi_file', arguments: { percorso: file } })
      expect(JSON.stringify(allowed.content)).toContain('sync()')
      const result = await client.callTool({ name: 'proponi_modifica', arguments: {
        titolo: 'Disattiva la copia', operazioni: [{ tipo: 'scrivi_file', file, testo: 'pass\n' }]
      } })
      expect(result.isError).toBeFalsy()
      const plan = proposed.at(-1)!.plan
      expect(plan.actions[0].diff).toContain('-sync()')
      expect(await engine.autoApplyBlock(plan.id)).toMatch(/consenso/)
      expect(await fs.readFile(file, 'utf8')).toBe('sync()\n')
    } finally {
      await client.close()
    }
  })

  it('rifiuta token sbagliati, host estranei e metodi diversi da POST', async () => {
    const init = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })
    const port = new URL(mcp.url).port
    expect(await raw('POST', { host: `127.0.0.1:${port}` }, init)).toBe(401)
    expect(await raw('POST', { host: `127.0.0.1:${port}`, authorization: 'Bearer sbagliato' }, init)).toBe(401)
    expect(await raw('POST', { host: `evil.example:${port}`, authorization: `Bearer ${mcp.token}` }, init)).toBe(403)
    expect(await raw('GET', { host: `127.0.0.1:${port}`, authorization: `Bearer ${mcp.token}` })).toBe(405)
    expect(await raw('POST', { host: `127.0.0.1:${port}`, authorization: `Bearer ${mcp.token}` }, init)).toBe(200)
  })
})
