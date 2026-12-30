import { promises as fs } from 'node:fs'
import path from 'node:path'
import { installedPlugins } from '../src/main/sync/plugins'
import { skillMatrix } from '../src/shared/skillProbe'
import { inspect } from '../src/main/sync/fsops'
import { parseFrontmatter } from '../src/main/scanner/parsers'
import { describe, expect, it } from 'vitest'
import { H, apply, codexHook, codexPlugin, create, dest, engine, home, inventory, json, linkPath, paths, probes, profiles, setupHook, synced } from './inventoryHome'

describe('Poly Bridge: skill e riferimenti', () => {
  it('ignora solo le generazioni obsolete segnalate dal manifest di Claude', async () => {
    const dir = await synced()
    const root = path.dirname(dir)
    await fs.cp(dir, path.join(root, 'uuid'), { recursive: true })
    expect(await installedPlugins(paths)).toEqual([])
    await json(path.join(root, 'manifest.json'), { plugins: [{ name: 'uuid', pluginId: 'p' }], staleDirs: ['uuid~g2'] })
    expect(await installedPlugins(paths)).toEqual([{ id: 'team@synced', claude: false }])
    const plan = await engine.planReferences(H.c(), ['doc'])
    expect(plan.actions.map(a => a.itemKey)).toEqual(['skill:doc'])
    expect(plan.actions[0].detail).toContain(path.join('uuid', 'skills', 'doc'))
    const id = (await inventory()).instances.find(i => i.name === 'doc' && i.synced)!.id
    const targeted = (remove: boolean, source: string) => engine.planReferences(H.c(), ['doc'], remove, 'codex', [source])
    expect((await targeted(false, 'other')).actions).toHaveLength(0)
    expect((await apply(await targeted(false, id))).applied).toBe(1)
    expect((await targeted(true, 'other')).actions).toHaveLength(0)
    expect((await apply(await targeted(true, id))).applied).toBe(1)
    expect((await engine.planScope([{ key: 'plugin:team@synced', app: 'claude', value: 'on' }])).actions).toHaveLength(0)
  })

  it('include il servizio inline una sola volta e segnala la dipendenza di plugin', async () => {
    const dir = await synced()
    const mcpServers = { wiki: { url: 'https://example.test' } }
    await json(path.join(dir, '.claude-plugin', 'plugin.json'), { name: 'team', mcpServers })
    await json(path.join(dir, '.mcp.json'), { mcpServers })
    expect((await inventory()).instances.filter(i => i.name === 'wiki')).toHaveLength(1)
    expect((await engine.planReferences(H.c())).items?.[0].reason).toContain('MCP wiki ?')
  })

  it('propone solo operazioni MCP misurate sul server attivo, mai credenziali', async () => {
    const dir = await synced()
    await fs.appendFile(path.join(dir, 'skills', 'doc', 'SKILL.md'), '\nmcp__plugin_wiki_wiki__readPage mcp__wiki__editPage')
    await fs.mkdir(paths.codex.home, { recursive: true })
    await fs.writeFile(path.join(paths.codex.home, 'config.toml'), '[mcp_servers.wiki]\nurl="https://example.test"\nhttp_headers={Authorization="PrivateFixture"}')
    const server = (await inventory()).instances.find(i => i.kind === 'mcp' && i.name === 'wiki')!
    const weight = { openai: 1, claude: 1, claudeExact: false }
    profiles.push({ configHash: server.mcpConfigHash!, serverName: 'wiki', ok: true, profiledAt: '', durationMs: 1, promptsCount: 0, total: weight, tools: [{ name: 'readPage', weight }] })
    const plan = await engine.planReferences(H.c(), ['doc'])
    expect(plan.items?.[0].reason).toContain('wiki/readPage · profilato')
    expect(plan.items?.[0].reason).toContain('wiki/editPage ?')
    expect((await apply(plan)).failed).toEqual([])
    const text = await fs.readFile(path.join(dest('doc'), 'SKILL.md'), 'utf8')
    expect(text).toContain('→ mcp__wiki__readPage')
    expect(text).not.toContain('PrivateFixture')
  })

  it('legge manifest, generazione, namespace e switch locali senza installed_plugins', async () => {
    await synced()
    const inv = await inventory()
    expect(inv.instances.filter(i => i.synced).map(i => i.name)).toEqual(['doc', 'other'])
    expect(await installedPlugins(paths)).toEqual([{ id: 'team@synced', claude: false }])
    expect(skillMatrix(inv, 'claude', H.c()).rows.map(r => [r.name, r.expected])).toEqual([['team:doc', true], ['team:other', true]])
    const inactive = await engine.planReferences(H.d())
    expect(inactive.actions).toHaveLength(0)
    expect(inactive.warnings.join(' ')).toContain('team@synced')
    await json(path.join(H.c(), '.claude', 'settings.local.json'), { enabledPlugins: { 'team@synced': false } })
    expect((await engine.planReferences(H.c())).actions).toHaveLength(0)
  })

  it('rispetta i plugin obbligatori, preseleziona quelli aziendali ed evita profili ambigui', async () => {
    const dir = await synced()
    const root = path.dirname(dir)
    const manifest = { plugins: [{ name: 'uuid', pluginId: 'p', marketplaceKind: 'org_marketplace', installationPreference: 'required' }] }
    await json(path.join(root, 'manifest.json'), manifest)
    await json(path.join(H.c(), '.claude', 'settings.local.json'), { enabledPlugins: { 'team@synced': false } })
    expect(await installedPlugins(paths)).toEqual([])
    const p = await engine.planReferences(H.c())
    expect(p.items?.map(i => i.checked)).toEqual([true, true])
    await fs.cp(root, path.join(path.dirname(root), 'second'), { recursive: true })
    expect((await inventory()).issues.some(i => i.message.includes('Più profili'))).toBe(true)
    expect((await engine.planReferences(H.c())).actions).toHaveLength(0)
  })

  it('applica solo la scelta, una volta, senza copiare il testo. Ripristina il backup', async () => {
    const dir = await synced()
    const p = await engine.planReferences(H.c())
    expect(p.actions).toHaveLength(2)
    expect(p.items?.map(i => i.checked)).toEqual([false, false])
    expect(await engine.autoApplyBlock(p.id)).toBeTruthy()
    expect(await inspect(dest('doc'))).toEqual({ kind: 'missing' })
    const result = await engine.apply(p.id, [p.actions.find(a => a.itemKey === 'skill:doc')!.id])
    expect(result.failed).toEqual([])
    expect(result.applied).toBe(1)
    const text = await fs.readFile(path.join(dest('doc'), 'SKILL.md'), 'utf8')
    expect(text).toContain(dir.replaceAll('\\', '/'))
    expect(text).toContain('CLAUDE_PLUGIN_ROOT')
    expect(text).not.toContain('original instructions')
    expect(await fs.readFile(path.join(H.c(), '.git', 'info', 'exclude'), 'utf8')).toContain('/.agents/skills/doc')
    expect((await engine.planReferences(H.c())).actions.map(a => a.itemKey)).toEqual(['skill:other'])
    const inv = await inventory()
    expect(inv.instances.find(i => i.source === 'poly-reference')?.referenceTo).toBeTruthy()
    expect(inv.entities.find(e => e.key === 'skill:doc')?.status).toBe('linked')
    expect((await engine.candidates()).some(i => i.key === 'skill:doc')).toBe(false)
    expect((await apply(await engine.planRestore(result.backupId!))).failed).toEqual([])
    expect(await inspect(dest('doc'))).toEqual({ kind: 'missing' })
    expect(await fs.readFile(path.join(H.c(), '.git', 'info', 'exclude'), 'utf8')).not.toContain('/.agents/skills/doc')
    expect(await fs.readFile(path.join(dir, 'skills', 'doc', 'SKILL.md'), 'utf8')).toContain('original instructions')
  })

  it('preserva Blueprints e salta le omonime nel catalogo Codex anche solo da sonda', async () => {
    await synced()
    const local = path.join(H.c(), '.claude', 'skills')
    await create(local, 'doc', 'project')
    await json(path.join(local, '.acme-blueprints.json'), { app: 'acme-blueprints', files: { 'doc/SKILL.md': 'test' } })
    probes.push({ family: 'codex', cwd: H.c(), t: new Date().toISOString(), names: ['company:other'], error: 'partial' })
    const p = await engine.planReferences(H.c())
    expect(p.actions).toHaveLength(1)
    expect(p.actions[0].detail).toContain('acme-blueprints')
    expect((await apply(p)).applied).toBe(1)
    expect((await engine.planReferences(H.c())).actions).toHaveLength(0)
    await create(paths.codex.agentsSkills, 'doc')
    expect((await inventory()).projects.find(p => p.path === H.c())?.staleReferences).toEqual(['doc'])
    const cleanup = await engine.planReferences(H.c())
    expect(cleanup.actions[0].detail).toMatch(/Rimuovi solo/)
    expect((await apply(cleanup)).applied).toBe(1)
    expect(await inspect(dest('doc'))).toEqual({ kind: 'missing' })
    expect(await inspect(path.join(local, 'doc'))).toEqual({ kind: 'dir' })
  })

  it('rileva la rotazione della cache e rinnova solo il riferimento selezionato', async () => {
    const dir = await synced()
    const link = await engine.planReferences(H.c(), ['doc'])
    expect((await apply(link)).applied).toBe(1)
    const next = dir.replace('~g2', '~g3')
    await fs.rename(dir, next)
    await fs.rename(dir + '.meta.json', next + '.meta.json')
    expect((await inventory()).projects.find(p => p.path === H.c())?.staleReferences).toEqual(['doc'])
    const update = await engine.planReferences(H.c(), ['doc'])
    expect(update.actions[0].detail).toContain('~g3')
    expect((await apply(update)).applied).toBe(1)
    expect(await fs.readFile(path.join(dest('doc'), 'SKILL.md'), 'utf8')).toContain('~g3')
    expect((await engine.planReferences(H.c(), ['doc'])).actions).toHaveLength(0)
    const off = await apply(await engine.planReferences(H.c(), undefined, true))
    expect(off.applied).toBe(1)
    await create(path.dirname(dest('doc')), 'doc', 'manual')
    expect((await apply(await engine.planRestore(off.backupId!))).failed).toHaveLength(1)
    expect(await fs.readFile(path.join(dest('doc'), 'SKILL.md'), 'utf8')).toContain('manual')
  })

  it('riconosce una skill dal plugin di workspace Codex e rispetta la disattivazione per nome', async () => {
    await synced()
    const plugin = path.join(paths.codex.home, 'plugins', 'cache', 'workspace-directory', 'example', '1')
    await json(path.join(plugin, '.codex-plugin', 'plugin.json'), { skills: './team' })
    await create(path.join(plugin, 'team'), 'doc')
    await fs.writeFile(path.join(paths.codex.home, 'config.toml'), '[plugins."example@workspace-directory"]\nenabled = true\n[[skills.config]]\nname="other"\nenabled=false\n')
    expect((await engine.planReferences(H.c())).actions).toHaveLength(0)
  })

  it('rifiuta sorgenti mutate, nuove collisioni e destinazioni reindirizzate', async () => {
    const dir = await synced()
    const p = await engine.planReferences(H.c())
    await fs.writeFile(path.join(dir, 'skills', 'doc', 'asset'), 'new')
    await expect(apply(p)).rejects.toThrow(/anteprima/)
    const p2 = await engine.planReferences(H.c())
    await create(paths.codex.agentsSkills, 'doc')
    await expect(apply(p2)).rejects.toThrow(/anteprima/)
    const p3 = await engine.planReferences(H.c())
    await fs.symlink(H.d(), path.join(H.c(), '.agents'), process.platform === 'win32' ? 'junction' : 'dir')
    await expect(apply(p3)).rejects.toThrow()
    await expect(engine.planReferences(home)).rejects.toThrow()
    expect(await inspect(path.join(H.d(), 'skills'))).toEqual({ kind: 'missing' })
  })

  it('distingue skill cloud standalone, native e cartelle sostituite. Un nome da solo non genera una skill', async () => {
    const dir = path.join(paths.claude.home, 'skills', 'synced', 'bucket')
    for (const n of ['team-doc', 'pdf', '.replaced-123']) await create(dir, n)
    await json(path.join(dir, 'manifest.json'), { skills: [{ name: 'team-doc', source: 'plugin' }, { name: 'pdf', source: 'anthropic' }] })
    probes.push({ family: 'claude', cwd: H.c(), t: new Date().toISOString(), names: ['team-doc', 'invented'] })
    expect((await inventory()).instances.some(i => i.name === '.replaced-123')).toBe(false)
    expect((await engine.planReferences(H.c())).actions.map(a => a.itemKey)).toEqual(['skill:team-doc'])
    probes[0].names = ['invented']
    expect((await engine.planReferences(H.c())).actions).toHaveLength(0)
  })

  it('un riferimento con descrizione lunga o assente non resta da verificare', async () => {
    const dir = await synced()
    for (const front of ['name: doc\ndescription: ' + 'a'.repeat(1500), 'name: doc']) {
      const file = path.join(dir, 'skills', 'doc', 'SKILL.md')
      await fs.writeFile(file, `---\n${front}\n---\nbody`)
      expect((await apply(await engine.planReferences(H.c(), ['doc']))).failed).toEqual([])
      expect((await inventory()).projects.find(p => p.path === H.c())?.staleReferences ?? []).toEqual([])
      expect((await engine.planReferences(H.c(), ['doc'])).actions).toHaveLength(0)
      await fs.appendFile(file, ' changed')
      expect((await inventory()).projects.find(p => p.path === H.c())?.staleReferences).toEqual(['doc'])
    }
  })

  it('verso Claude il nome MCP di un server di plugin ha il prefisso del plugin', async () => {
    await synced().then(dir => json(path.join(dir, '.claude-plugin', 'plugin.json'), { name: 'team', mcpServers: { 'my-wiki': { url: 'https://example.test' } } }))
    const skill = await codexPlugin()
    await fs.appendFile(path.join(skill, 'SKILL.md'), '\nmcp__my_wiki__readPage')
    const server = (await inventory()).instances.find(i => i.kind === 'mcp' && i.name === 'my-wiki')!
    const weight = { openai: 1, claude: 1, claudeExact: false }
    profiles.push({ configHash: server.mcpConfigHash!, serverName: 'my-wiki', ok: true, profiledAt: '', durationMs: 1, promptsCount: 0, total: weight, tools: [{ name: 'readPage', weight }] })
    expect((await apply(await engine.planReferences(H.c(), ['review'], false, 'claude'))).failed).toEqual([])
    expect(await fs.readFile(path.join(linkPath('claude', 'review'), 'SKILL.md'), 'utf8')).toContain('→ mcp__plugin_team_my-wiki__readPage')
  })

  it('una skill limitata a certi file o non richiamabile non diventa un riferimento', () => {
    const restricted = (line: string) => parseFrontmatter(`---\nname: a\ndescription: b\n${line}\n---\n`).restricted
    for (const line of ['paths: src/**', 'user-invocable: false', 'user-invocable: "no"', 'user-invocable: 0']) expect(restricted(line), line).toBe(true)
    expect(restricted('user-invocable: true')).toBeFalsy()
  })

  it('Codex → Claude usa il manifesto e le dipendenze, niente hook, conferma e ripristino', async () => {
    const skill = await codexPlugin()
    await create(path.join(paths.codex.home, 'skills', '.system'), 'built-in')
    const p = await engine.planReferences(H.c(), undefined, false, 'claude')
    expect(p.referenceTarget).toBe('claude')
    expect(p.actions.map(a => a.path)).toEqual([linkPath('claude', 'review')])
    expect(p.items?.[0]).toMatchObject({ checked: false, reason: expect.stringMatching(/PowerShell.*MCP wiki.*hook da adattare/) })
    expect(await engine.autoApplyBlock(p.id)).toBeTruthy()
    const result = await apply(p)
    expect(result.applied).toBe(1)
    const text = await fs.readFile(path.join(linkPath('claude', 'review'), 'SKILL.md'), 'utf8')
    for (const word of ['AskUserQuestion', 'Edit or Write', '%PLUGIN_ROOT%', 'wiki', skill.replaceAll('\\', '/')]) expect(text).toContain(word)
    expect(text).not.toContain('example.ps1')
    expect((await engine.planReferences(H.c(), undefined, false, 'claude')).actions).toHaveLength(0)
    expect((await engine.planReferences(H.c())).actions).toHaveLength(0)
    expect(await fs.readFile(path.join(H.c(), '.git', 'info', 'exclude'), 'utf8')).toContain('/.claude/skills/review')
    expect((await apply(await engine.planRestore(result.backupId!))).failed).toEqual([])
    expect(await inspect(linkPath('claude', 'review'))).toEqual({ kind: 'missing' })
  })

  it('mette a parte plugin disponibili anche nella destinazione e skill utente da archiviare, tranne se scelti per nome', async () => {
    const root = path.dirname(path.dirname(await codexPlugin()))
    await json(path.join(root, '.claude-plugin', 'plugin.json'), { name: 'example' })
    await create(paths.codex.agentsSkills, 'mine')
    await create(path.join(H.c(), '.agents', 'skills'), 'project')
    const groups = (p: Awaited<ReturnType<typeof engine.planReferences>>) => p.items?.map(i => [i.key, i.group, i.checked])
    const p = await engine.planReferences(H.c(), undefined, false, 'claude')
    expect(groups(p)).toEqual([['skill:project', undefined, false], ['skill:mine', 'library', false], ['skill:review', 'plugin', false]])
    expect(groups(await engine.planReferences(H.c(), ['review'], false, 'claude'))?.[0].slice(0, 2)).toEqual(['skill:review', undefined])
    expect((await apply(p)).applied).toBe(3)
    // Un riferimento già creato si rinnova come gli altri.
    await fs.appendFile(path.join(paths.codex.agentsSkills, 'mine', 'SKILL.md'), ' update')
    expect(groups(await engine.planReferences(H.c(), undefined, false, 'claude'))?.map(i => i.slice(0, 2))).toEqual([['skill:mine', undefined]])
  })

  it('non propone le skill che un plugin attivo nella destinazione contiene ma non espone', async () => {
    await codexPlugin()
    await create(await synced(), 'review')
    const reverse = (only?: string[]) => engine.planReferences(H.c(), only, false, 'claude')
    const p = await reverse()
    expect(p.actions).toHaveLength(0)
    expect(p.warnings.find(w => w.startsWith('team@synced'))).toContain('review')
    expect((await reverse(['review'])).actions).toHaveLength(1)
    // Con il plugin spento nella repo la sua scelta non conta.
    await json(path.join(H.c(), '.claude', 'settings.json'), { enabledPlugins: { 'team@synced': false } })
    expect((await reverse()).actions).toHaveLength(1)
  })

  it('un plugin spento nella repo si può sostituire scegliendo le skill per nome, e riacceso torna a prevalere', async () => {
    await synced()
    await create(path.join(paths.codex.home, 'plugins', 'cache', 'public', 'pack', '1', 'skills'), 'doc')
    await json(path.join(paths.codex.home, 'plugins', 'cache', 'public', 'pack', '1', '.codex-plugin', 'plugin.json'), { skills: './skills' })
    const config = path.join(paths.codex.home, 'config.toml')
    const set = (on: boolean) => fs.writeFile(config, `[plugins."pack@public"]\nenabled = ${on}\n`)
    const stale = async () => (await inventory()).projects.find(p => p.path === H.c())?.staleReferences
    await set(true)
    expect((await engine.planReferences(H.c(), ['doc'])).actions).toHaveLength(0)
    await set(false)
    expect((await inventory()).instances.some(i => i.source === 'plugin:pack@public' && i.name === 'doc')).toBe(true)
    expect((await engine.planReferences(H.c())).actions.map(a => a.itemKey)).toEqual(['skill:other'])
    expect((await apply(await engine.planReferences(H.c(), ['doc']))).applied).toBe(1)
    expect(await stale()).toBeUndefined()
    expect((await engine.planReferences(H.c())).actions.map(a => a.itemKey)).toEqual(['skill:other'])
    await set(true)
    expect(await stale()).toEqual(['doc'])
    expect((await engine.planReferences(H.c())).actions.find(a => a.itemKey === 'skill:doc')?.detail).toContain('Rimuovi solo')
  })

  it('risolve riferimenti inversi anche se la sorgente di progetto viene scansionata dopo', async () => {
    const src = await create(path.dirname(dest('project')), 'project')
    const reverse = () => engine.planReferences(H.c(), undefined, false, 'claude')
    expect((await apply(await reverse())).applied).toBe(1)
    const inv = await inventory()
    expect(inv.instances.find(i => i.source === 'poly-reference')?.referenceTo).toBe(inv.instances.find(i => i.path === src)?.id)
    expect(inv.projects.find(p => p.path === H.c())?.staleReferences).toBeUndefined()
    await fs.appendFile(path.join(src, 'SKILL.md'), ' update')
    expect((await inventory()).projects.find(p => p.path === H.c())?.staleReferences).toEqual(['project'])
    expect((await inventory()).projects.find(p => p.path === H.c())?.staleByTarget).toEqual({ claude: 1 })
    expect((await reverse()).actions).toHaveLength(1)
    await create(path.join(paths.claude.home, 'skills'), 'project')
    expect((await reverse()).actions[0].detail).toContain('Rimuovi solo')
  })

  it('rispetta sonde, interruttori e invocazione solo esplicita nella direzione inversa', async () => {
    const src = await codexPlugin()
    const reverse = () => engine.planReferences(H.c(), undefined, false, 'claude')
    probes.push({ family: 'codex', names: [], cwd: H.c(), t: '' })
    expect((await reverse()).actions).toHaveLength(0)
    probes[0].names = ['example:review']
    expect((await reverse()).actions).toHaveLength(1)
    probes.push({ family: 'claude', names: ['other:review'], cwd: H.c(), t: '', error: 'partial' })
    expect((await reverse()).actions).toHaveLength(0)
    probes.pop()
    const local = path.join(H.c(), '.claude', 'settings.local.json')
    await json(local, { skillOverrides: { review: 'off' } })
    expect((await reverse()).actions).toHaveLength(0)
    await json(local, {})
    const p = await reverse()
    await json(path.join(src, 'agents', 'openai.yaml'), { policy: { allow_implicit_invocation: false } })
    await expect(apply(p)).rejects.toThrow(/anteprima/)
    expect((await reverse()).actions).toHaveLength(0)
    await json(path.join(src, 'agents', 'openai.yaml'), {})
    await fs.appendFile(path.join(paths.codex.home, 'config.toml'), '[[skills.config]]\nname="review"\nenabled=false\n')
    expect((await reverse()).actions).toHaveLength(0)
  })

  it('esclude le skill Claude a invocazione riservata e i metadati malformati', async () => {
    const dir = await synced()
    const file = path.join(dir, 'skills', 'doc', 'SKILL.md')
    for (const field of ['disable-model-invocation: true', 'user-invocable: false', 'invalid: [']) {
      await fs.writeFile(file, '---\nname: doc\n' + field + '\n---\nTest')
      expect((await engine.planReferences(H.c(), ['doc'])).actions).toHaveLength(0)
    }
  })

  it('OpenCode riunisce due fonti e conserva le skill già accessibili, senza riciclare riferimenti', async () => {
    paths.tools = { opencode: path.join(home, 'oc') }
    const { target } = await setupHook()
    await codexHook()
    await create(paths.codex.agentsSkills, 'shared')
    await create(path.join(paths.codex.home, 'skills'), 'flat')
    await fs.writeFile(path.join(paths.codex.agentsSkills, 'flat.md'), 'Test')
    await create(path.join(paths.claude.home, 'skills'), 'local')
    await create(path.join(paths.tools.opencode!, 'skills'), 'other')
    const preview = (remove = false) => engine.planReferences(H.c(), undefined, remove, 'opencode')
    const p = await preview()
    const plugin = path.join(H.c(), '.opencode', 'plugins', 'poly-bridge.js')
    expect(p.actions.map(a => a.path).sort()).toEqual([plugin, ...['doc', 'review'].map(n => linkPath('opencode', n))])
    expect(p.items?.find(i => i.key === 'bridge:hooks')?.riskReasons).toHaveLength(2)
    expect((await apply(p)).applied).toBe(3)
    expect(await inspect(target)).toEqual({ kind: 'missing' })
    const text = await fs.readFile(path.join(linkPath('opencode', 'review'), 'SKILL.md'), 'utf8')
    expect(text).toContain('to OpenCode')
    expect(text).toContain('edit or write')
    expect((await preview()).actions).toHaveLength(0)
    expect((await inventory()).projects.find(p => p.path === H.c())?.staleReferences).toBeUndefined()
    expect((await apply(await engine.planReferences(H.c(), ['doc']))).applied).toBe(1)
    const cleanup = await preview()
    expect(cleanup.actions.map(a => a.path)).toEqual([linkPath('opencode', 'doc')])
    expect(cleanup.actions[0].detail).toContain('Rimuovi solo')
    expect((await apply(await preview(true))).applied).toBe(3)
    expect((await inspect(dest('doc'))).kind).toBe('link')
    expect((await preview()).actions.map(a => a.path)).toEqual([linkPath('opencode', 'review'), plugin])
  })

  it('OpenCode rifiuta una cartella plugin reindirizzata anche dopo l’anteprima', async () => {
    paths.tools = { opencode: path.join(home, 'oc') }
    await codexHook()
    const preview = () => engine.planReferences(H.c(), undefined, false, 'opencode')
    const p = await preview()
    const dir = path.join(H.c(), '.opencode')
    await fs.mkdir(dir)
    await fs.symlink(H.d(), path.join(dir, 'plugins'), process.platform === 'win32' ? 'junction' : 'dir')
    await expect(apply(p)).rejects.toThrow(/anteprima/)
    expect((await preview()).warnings.join()).toContain('protetto')
    expect((await inspect(path.join(H.d(), 'poly-bridge.js'))).kind).toBe('missing')
  })

  it('OpenCode evita fonti ambigue, percorsi reindirizzati e destinazioni non autorizzate', async () => {
    await codexPlugin()
    const preview = () => engine.planReferences(H.c(), undefined, false, 'opencode')
    await expect(preview()).rejects.toThrow(/OpenCode/)
    paths.tools = { opencode: path.join(home, 'oc') }
    const dir = await synced()
    await create(path.join(dir, 'skills'), 'review')
    expect((await preview()).warnings.join(' ')).toContain('ambigua')
    const p = await preview()
    await fs.symlink(H.d(), path.join(H.c(), '.opencode'), process.platform === 'win32' ? 'junction' : 'dir')
    await expect(apply(p)).rejects.toThrow()
    await expect(engine.planReferences(H.c(), undefined, false, 'cursor' as 'claude')).rejects.toThrow(/Destinazione/)
    expect((await inspect(path.join(H.d(), 'skills'))).kind).toBe('missing')
  })
})
