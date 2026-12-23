import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { probeCatalog, SkillProbes } from '../src/main/profiler/skillProbe'

let repo: string
let env: NodeJS.ProcessEnv

beforeAll(async () => {
  repo = await fs.mkdtemp(path.join(os.tmpdir(), 'polyctx-probe-'))
  const cli = path.join(repo, 'fixture.js')
  env = { ...process.env, POLYCONTEXT_CLAUDE: cli, POLYCONTEXT_CODEX: cli, CLAUDE_CONFIG_DIR: 'orca', CODEX_HOME: 'orca' }
  await fs.writeFile(cli, `
    const assert = require('node:assert')
    const args = process.argv.slice(2)
    const claude = args.includes('-p')
    const mode = process.env.PROBE_TEST
    assert(!process.env.CLAUDE_CONFIG_DIR && !process.env.CODEX_HOME)
    if (claude) {
      assert(args.includes('--strict-mcp-config') && args.includes('--no-session-persistence'))
      assert(JSON.parse(args[args.indexOf('--settings')+1]).disableAllHooks)
      assert.equal(args[args.indexOf('--tools')+1], '')
    } else assert.deepEqual(args,['-c','features.hooks=false','app-server'])
    const send = obj => console.log(JSON.stringify(obj))
    const events = []
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const m = JSON.parse(line)
      if (mode === 'stall') return
      if (mode === 'bad') return console.log('private stderr secret')
      events.push(claude ? m.request.subtype : m.method)
      if (claude) {
        assert.equal(m.type,'control_request')
        assert.equal(m.request.subtype,events.length===1?'initialize':'reload_skills')
        send({type:'control_response',response:{request_id:m.request_id,subtype:'success',response:{
          skills:[{name:'cloud:pdf',description:'private stderr secret'}]
        }}})
      } else if (m.id===1) send({id:1,result:{}})
      else if(m.id===2) {
        assert.deepEqual(events,['initialize','initialized','skills/list'])
        assert.deepEqual(m.params,{cwds:[process.cwd()],forceReload:true})
        const skills = [{name:'test',pluginId:'tools@store',enabled:true},{name:'off',enabled:false}]
        if (mode==='partial') skills.push({name:'sk-123456789012345',enabled:true})
        send({id:2,result:{data:[{cwd:mode==='other'?'other':process.cwd(),skills,errors:mode==='error'?['private']:[]}]}})
      }
    })
  `)
})
afterAll(async () => { if (repo) await fs.rm(repo, { recursive: true, force: true }) })

describe('sonda CLI su stdio', () => {
  const run = (family: 'claude'|'codex', mode = '', ms = 5000) =>
    probeCatalog(repo, family, new AbortController().signal, ms, { ...env, PROBE_TEST: mode })

  it('chiede solo i cataloghi alle due CLI e scarta descrizioni e skill spente', async () => {
    expect(await run('claude')).toEqual({ names: ['cloud:pdf'] })
    expect(await run('codex')).toEqual({ names: ['tools:test'] })
  })

  it('distingue gli errori e le voci illeggibili da una lista completa', async () => {
    for (const mode of ['error','partial']) expect(await run('codex', mode)).toEqual({ names: ['tools:test'], error: 'partial' })
    expect(await run('codex', 'other')).toEqual({ names: [], error: 'failed' })
    expect(await run('claude', 'bad')).toEqual({ names: [], error: 'failed' })
    expect(await run('claude', 'stall', 180)).toEqual({ names: [], error: 'timeout' })
    expect(await probeCatalog(repo, 'codex', new AbortController().signal, 1000, { POLYCONTEXT_CODEX: path.join(repo, 'missing') })).toEqual({ names: [], error: 'missing' })
  })

  it('rifiuta percorsi e motori arbitrari, esclude avvii concorrenti e consente di interrompere', async () => {
    const allowed = [repo]
    const probes = new SkillProbes(() => allowed, (dir, family, signal) =>
      probeCatalog(dir, family, signal, 5000, { ...env, PROBE_TEST: family === 'claude' ? 'stall' : '' }))
    await expect(probes.run(repo, 'orca-claude')).rejects.toThrow()
    await expect(probes.run(path.dirname(repo), 'codex')).rejects.toThrow()
    const active = probes.run(repo, 'claude')
    await expect(probes.run(repo, 'codex')).rejects.toThrow()
    probes.cancel()
    expect((await active).error).toBe('cancelled')
    expect(probes.results()).toEqual([])
    const result = await probes.run(repo, 'codex')
    expect(result.names).toEqual(['tools:test'])
    expect(probes.results()).toEqual([result])
    allowed.pop()
    expect(probes.results()).toEqual([])
  })

  it('ritrova al riavvio solo le letture riuscite, che non valgono per Poly Bridge', async () => {
    const file = path.join(repo, 'data', 'probes.json')
    const outcomes: Record<string, Awaited<ReturnType<typeof probeCatalog>>> = { claude: { names: ['pdf'], error: 'partial' }, codex: { names: [], error: 'timeout' } }
    const open = async () => {
      const p = new SkillProbes(() => [repo], async (_dir, family) => outcomes[family], file)
      await p.load()
      return p
    }
    const first = await open()
    const kept = await first.run(repo, 'claude')
    await first.run(repo, 'codex')
    expect(first.results()).toHaveLength(2)
    expect(first.recent()).toHaveLength(2)
    const second = await open()
    expect(second.results()).toEqual([kept])
    expect(second.recent()).toEqual([])
    // Righe rovinate o con nomi non ammessi: si scartano, senza perdere le altre.
    await fs.writeFile(file, JSON.stringify([{ cwd: repo }, null, { ...kept, names: ['sk-123456789012345'] }, { ...kept, family: 'codex' }]))
    expect((await open()).results().map((r) => r.family)).toEqual(['codex'])
    await fs.writeFile(file, '{')
    expect((await open()).results()).toEqual([])
  })
})
