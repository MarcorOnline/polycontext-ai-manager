import { spawn } from 'node:child_process'
import path from 'node:path'
import type { SkillProbeResult } from '@shared/types'
import { claudeEnv, command, findClaude } from '../copilot/claudeCode'
import { findCodex } from '../copilot/codex'
import { normalize } from '../core/fsutil'
import { validSkillName } from '../usage/skillListings'
import { killTree } from './killTree'

type Family = SkillProbeResult['family']
type Report = Pick<SkillProbeResult, 'names' | 'error'>
const failed: Report = { names: [], error: 'failed' }
type Json = Record<string, unknown>
const object = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v)

// Niente descrizioni, percorsi, stderr o errori dei plugin verso il renderer.
function catalog(family: Family, cwd: string, data: unknown): Report {
  if (!object(data)) return failed
  let row = data
  let partial = false
  if (family === 'codex') {
    if (!Array.isArray(data.data)) return failed
    const match = data.data.find((r) => object(r) && typeof r.cwd === 'string' && normalize(r.cwd) === normalize(cwd))
    if (!object(match)) return failed
    row = match
    partial = !Array.isArray(row.errors) || row.errors.length > 0
  }
  if (!Array.isArray(row.skills)) return failed
  const names: string[] = []
  for (const skill of row.skills) {
    if (!object(skill) || (family === 'codex' && typeof skill.enabled !== 'boolean') || !validSkillName(skill.name)) {
      partial = true
      continue
    }
    if (skill.enabled === false) continue
    const plugin = typeof skill.pluginId === 'string' ? skill.pluginId.split('@')[0] : ''
    const name = plugin && !skill.name.includes(':') ? plugin + ':' + skill.name : skill.name
    if (validSkillName(name)) names.push(name)
    else partial = true
  }
  return partial ? { names, error: 'partial' } : { names }
}

/** Solo metadati su stdio. Nessun messaggio utente, thread, turno, consenso o esecuzione di tool. */
export async function probeCatalog(
  cwd: string, family: Family, signal: AbortSignal, timeoutMs = 20_000, base = process.env
): Promise<Report> {
  const env = claudeEnv(base)
  const claude = family === 'claude'
  const bin = claude ? findClaude(env) : findCodex(env)
  if (!bin) return { names: [], error: 'missing' }
  if (signal.aborted) return { names: [], error: 'cancelled' }
  const [cmd, args] = command(bin, claude ? [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--no-session-persistence', '--strict-mcp-config', '--permission-mode', 'dontAsk',
    '--settings', JSON.stringify({ disableAllHooks: true }), '--tools', ''
  ] : ['-c', 'features.hooks=false', 'app-server'])
  const control = (id: number, subtype: string) => ({ type: 'control_request', request_id: String(id), request: { subtype } })
  return new Promise<Report>((resolve) => {
    const child = spawn(cmd, args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
    let done = false
    let id = 1
    let buffer = ''
    const finish = (report: Report) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return resolve(report)
      void killTree(child.pid).finally(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill()
        resolve(report)
      })
    }
    const cancel = () => finish({ names: [], error: 'cancelled' })
    const timer = setTimeout(() => finish({ names: [], error: 'timeout' }), timeoutMs)
    signal.addEventListener('abort', cancel, { once: true })
    const fail = () => finish(failed)
    child.on('error', fail).on('close', fail)
    child.stdin.on('error', fail)
    child.stdout.on('error', fail)
    const send = (o: Json) => child.stdin.write(JSON.stringify(o) + '\n')
    const receive = (msg: unknown) => {
      if (!object(msg)) return
      let result: unknown
      if (claude) {
        if (msg.type !== 'control_response' || !object(msg.response) || msg.response.request_id !== String(id)) return
        if (msg.response.subtype !== 'success') return fail()
        result = msg.response.response
      } else {
        if (msg.id !== id || msg.method !== undefined) return
        if (msg.error) return fail()
        result = msg.result
      }
      if (!object(result)) return fail()
      if (id === 2) return finish(catalog(family, cwd, result))
      id = 2
      if (claude) send(control(id, 'reload_skills'))
      else {
        send({ method: 'initialized' })
        send({ id, method: 'skills/list', params: { cwds: [cwd], forceReload: true } })
      }
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk
      if (buffer.length > 8 * 1024 * 1024) return fail()
      let end: number
      while (!done && (end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end).trim()
        buffer = buffer.slice(end + 1)
        try {
          if (line) receive(JSON.parse(line))
        } catch {
          return fail()
        }
      }
    })
    send(claude ? control(id, 'initialize') : { id, method: 'initialize', params: { clientInfo: { name: 'polycontext', version: '1' } } })
  }).catch(() => failed)
}

/** Coda nel renderer, una CLI alla volta anche a fronte di richieste IPC concorrenti. */
export class SkillProbes {
  private active?: AbortController
  private latest = new Map<string, SkillProbeResult>()

  constructor(private projects: () => string[], private probe = probeCatalog) {}

  results(): SkillProbeResult[] {
    const allowed = new Set(this.projects())
    return [...this.latest.values()].filter((r) => allowed.has(r.cwd))
  }

  cancel(): void {
    this.active?.abort()
  }

  async run(cwd: unknown, family: unknown): Promise<SkillProbeResult> {
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || !this.projects().includes(cwd) || (family !== 'claude' && family !== 'codex'))
      throw new Error('Invalid probe target')
    if (this.active) throw new Error('Probe busy')
    this.active = new AbortController()
    try {
      const report = await this.probe(cwd, family, this.active.signal)
      const result = { ...report, family, cwd, t: new Date().toISOString() } satisfies SkillProbeResult
      if (report.error !== 'cancelled') this.latest.set(family + '\0' + cwd, result)
      return result
    } finally {
      this.active = undefined
    }
  }
}
