import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as resolver from '../src/main/paths/resolver'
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

it.each(['antigravity', 'cursor'] as const)('%s confronta solo i comandi della sessione con le skill note senza inviare prompt', async (family) => {
  const cli = path.join(repo, 'agy.js')
  await fs.writeFile(cli, `
    const assert = require('node:assert')
    assert.deepEqual(process.argv.slice(2), ${family === 'cursor' ? "['acp']" : "['acp','--disable-telemetry']"})
    const send = obj => console.log(JSON.stringify({jsonrpc:'2.0',...obj}))
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {id,method,params} = JSON.parse(line)
      if (id === 1) {
        assert.equal(method,'initialize')
        return send({id,result:{protocolVersion:1}})
      }
      assert.equal(method,'session/new')
      assert.deepEqual(params,{cwd:process.cwd(),mcpServers:[]})
      if (process.env.DENIED) return send({id,error:{code:-32000,message:'Workspace Trust Required: private'}})
      send({id,result:{sessionId:'current'}})
      const update = (sessionId,names) => send({method:'session/update',params:{sessionId,update:{
        sessionUpdate:'available_commands_update', availableCommands:names.map(name=>({name,description:'private'}))
      }}})
      update('other',['missing'])
      update('current',['compact','demo','demo','bad name'])
    })
  `)
  const bin = family === 'cursor' ? vi.spyOn(resolver, 'cursorAcpCommand').mockReturnValue([process.execPath, [cli, 'acp']])
    : vi.spyOn(resolver, 'findAntigravity').mockReturnValue(cli)
  try {
    const run = (DENIED = '') => probeCatalog(repo, family, new AbortController().signal, 5000,
      { ...env, DENIED }, new Set(['demo', 'missing', 'bad name']))
    expect(await run()).toEqual({ names: ['demo'], error: 'partial' })
    expect(await run('1')).toEqual({ names: [], error: family === 'cursor' ? 'untrusted' : 'failed' })
  } finally {
    bin.mockRestore()
  }
})

it('Copilot legge solo i nomi abilitati, anche interni, e rifiuta output non valido o processi falliti', async () => {
  const cli = path.join(repo, 'copilot.js')
  await fs.writeFile(cli, `
    const assert = require('node:assert')
    assert.deepEqual(process.argv.slice(2), ['skill','list','--json'])
    assert(!process.env.COPILOT_HOME)
    const skills = [{name:'demo',enabled:true,source:'builtin',description:'private'}, {name:'off',enabled:false}]
    if (process.env.MODE === 'partial') skills.push({name:'unknown'})
    console.log(process.env.MODE === 'bad' ? 'private' : JSON.stringify(skills,null,2))
    if (process.env.MODE === 'exit') process.exitCode = 1
  `)
  const bin = vi.spyOn(resolver, 'findCopilot').mockReturnValue(cli)
  try {
    const run = (MODE = '') => probeCatalog(repo, 'copilot', new AbortController().signal, 5000, { ...env, MODE, COPILOT_HOME: 'other' })
    expect(await run()).toEqual({ names: ['demo'] })
    expect(await run('partial')).toEqual({ names: ['demo'], error: 'partial' })
    for (const mode of ['exit', 'bad']) expect(await run(mode)).toEqual({ names: [], error: 'failed' })
  } finally {
    bin.mockRestore()
  }
})

it('OpenCode attende il catalogo locale autenticato e rifiuta una cartella diversa', async () => {
  const cli = path.join(repo, 'open.js')
  await fs.writeFile(cli, `
    const assert = require('node:assert')
    assert.deepEqual(process.argv.slice(2), ['serve','--port','0','--hostname','127.0.0.1'])
    let n = 0
    const server = require('node:http').createServer((req, res) => {
      assert.equal(req.url, '/api/skill')
      assert(process.env.OPENCODE_SERVER_PASSWORD)
      assert.equal(req.headers.authorization, 'Basic '+Buffer.from('opencode:'+process.env.OPENCODE_SERVER_PASSWORD).toString('base64'))
      res.end(JSON.stringify({ location: {directory:process.env.OTHER || process.cwd()},
        data: ++n === 1 ? [] : [{name:'demo',description:'private'}] }))
    }).listen(0,'127.0.0.1',()=>console.log('server listening on http://127.0.0.1:'+server.address().port))
  `)
  const bin = vi.spyOn(resolver, 'findOpenCode').mockReturnValue(cli)
  try {
    const probe = (OTHER = '') => probeCatalog(repo, 'opencode', new AbortController().signal, 5000, { ...env, OTHER })
    expect(await probe()).toEqual({ names: ['demo'] })
    expect(await probe(path.dirname(repo))).toEqual({ names: [], error: 'failed' })
  } finally { bin.mockRestore() }
})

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
