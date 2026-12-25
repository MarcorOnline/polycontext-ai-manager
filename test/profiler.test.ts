import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { McpServerDef } from '@shared/types'
import { isAlive } from '../src/main/profiler/killTree'
import { profileServer } from '../src/main/profiler/mcpProfiler'

const server = path.resolve('test/fixtures/mcp-server.mjs')
const tmp = mkdtempSync(path.join(os.tmpdir(), 'pc-prof-'))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function def(mode: string, extra: Partial<McpServerDef> = {}): McpServerDef {
  return { name: `fx-${mode}`, transport: 'stdio', command: process.execPath, args: [server], env: { MODE: mode }, cwd: process.cwd(), ...extra }
}

async function expectChildDead(pidFile: string) {
  expect(existsSync(pidFile)).toBe(true)
  const pid = Number(readFileSync(pidFile, 'utf8'))
  for (let i = 0; i < 20 && isAlive(pid); i++) await sleep(100)
  expect(isAlive(pid)).toBe(false)
}

describe('profileServer', () => {
  it('elenca i tool, ordina per peso e chiude anche il nipote', async () => {
    const pidFile = path.join(tmp, 'ok.pid')
    const r = await profileServer(def('ok', { env: { MODE: 'ok', CHILD_PID_FILE: pidFile } }), { timeoutMs: 8000, configHash: 'h1' })
    expect(r.ok).toBe(true)
    expect(r.serverInfo?.version).toBe('1.2.3')
    expect(r.tools.map((t) => t.name)).toEqual(['big', 'small'])
    expect(r.tools[0].weight.openai).toBeGreaterThan(r.tools[1].weight.openai)
    expect(r.total.openai).toBe(r.tools[0].weight.openai + r.tools[1].weight.openai)
    expect(r.total.claudeExact).toBe(false)
    // All'avvio: nomi per Claude, una riga per Codex, istruzioni tagliate come fa ogni client.
    expect(r.tools.map((t) => !!t.alwaysLoad)).toEqual([false, true])
    expect(r.listed!.claude.openai).toBeGreaterThan(r.listed!.codex.openai)
    expect(r.listed!.claude.openai).toBeLessThan(r.total.openai / 5)
    expect(r.instructions!.claude.openai).toBeGreaterThan(r.instructions!.codex.openai * 10)
    await expectChildDead(pidFile)
  })

  it('rispetta il timeout e non lascia processi orfani', async () => {
    const pidFile = path.join(tmp, 'hang.pid')
    const t0 = Date.now()
    const r = await profileServer(def('hang', { env: { MODE: 'hang', CHILD_PID_FILE: pidFile } }), { timeoutMs: 1500, configHash: 'h2' })
    expect(r.ok).toBe(false)
    expect(r.errorKind).toBe('timeout')
    expect(Date.now() - t0).toBeLessThan(5000)
    await expectChildDead(pidFile)
  })

  it.runIf(process.platform === 'win32')('chiude l’albero quando il server è avvolto in cmd.exe (come npx)', async () => {
    const pidFile = path.join(tmp, 'cmd.pid')
    const r = await profileServer(
      { name: 'fx-cmd', transport: 'stdio', command: 'cmd', args: ['/c', process.execPath, server], env: { MODE: 'hang', CHILD_PID_FILE: pidFile } },
      { timeoutMs: 2000, configHash: 'h3' }
    )
    expect(r.errorKind).toBe('timeout')
    await expectChildDead(pidFile)
  })

  it('classifica la API key mancante e maschera i segreti in stderr', async () => {
    const secret = 'tok_SuperSegreto_12345'
    const r = await profileServer(def('authfail', { env: { MODE: 'authfail', SECRET_TOKEN: secret } }), { timeoutMs: 8000, configHash: 'h4' })
    expect(r.ok).toBe(false)
    expect(r.errorKind).toBe('auth')
    expect(r.stderrTail).toContain('***')
    expect(JSON.stringify(r)).not.toContain(secret)
  })

  it('segnala un comando inesistente', async () => {
    const r = await profileServer({ name: 'nope', transport: 'stdio', command: 'comando-che-non-esiste-xyz' }, { timeoutMs: 4000, configHash: 'h5' })
    expect(r.ok).toBe(false)
    expect(['spawn', 'protocol']).toContain(r.errorKind)
  })
})
