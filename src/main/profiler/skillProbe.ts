import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { isProbeEngine, type SkillProbeResult } from '@shared/types'
import { claudeEnv, command, findClaude } from '../copilot/claudeCode'
import { findCodex } from '../copilot/codex'
import { normalize } from '../core/fsutil'
import { cursorAcpCommand, findAntigravity, findCopilot, findOpenCode } from '../paths/resolver'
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
    if (!object(skill) || ((family === 'codex' || family === 'copilot') && typeof skill.enabled !== 'boolean') || !validSkillName(skill.name)) {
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

// skill.list può essere vuoto a freddo. Due letture stabili, senza interpretare il vuoto come prova di assenza.
async function openCodeCatalog(url: string, password: string, cwd: string, signal: AbortSignal): Promise<Report> {
  const headers = { Authorization: 'Basic ' + Buffer.from('opencode:' + password).toString('base64') }
  let previous: string | undefined
  for (let i = 0; i < 8; i++) {
    if (i) await delay(500, undefined, { signal })
    const response = await fetch(url + '/api/skill', { headers, signal, redirect: 'error' })
    if (!response.ok || !response.body) return failed
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of response.body) {
      size += chunk.length
      if (size > 8 * 1024 * 1024) return failed
      chunks.push(Buffer.from(chunk))
    }
    const data: unknown = JSON.parse(Buffer.concat(chunks).toString())
    if (!object(data) || !object(data.location) || typeof data.location.directory !== 'string' || !path.isAbsolute(data.location.directory) ||
      normalize(data.location.directory) !== normalize(cwd) || !Array.isArray(data.data)) return failed
    const report = catalog('opencode', cwd, { skills: data.data })
    const current = JSON.stringify(report.names.sort())
    if (report.names.length && current === previous) return report
    previous = current
  }
  return { names: [], error: 'partial' }
}

/** Nessun turno del modello. OpenCode carica anche i plugin al semplice avvio. */
export async function probeCatalog(
  cwd: string, family: Family, signal: AbortSignal, timeoutMs = 20_000, base = process.env, known?: Set<string>
): Promise<Report> {
  const env = claudeEnv(base)
  const claude = family === 'claude'
  const openCode = family === 'opencode'
  const copilot = family === 'copilot'
  if (copilot) {
    for (const key of Object.keys(env)) if (key.toUpperCase() === 'COPILOT_HOME') delete env[key]
    env.COPILOT_AUTO_UPDATE = 'false'
  }
  const agy = family === 'antigravity'
  const cursor = family === 'cursor'
  const acp = agy || cursor
  const cursorCmd = cursor ? cursorAcpCommand(env) : undefined
  const bin = cursor ? cursorCmd?.[0] : agy ? findAntigravity(env) : copilot ? findCopilot(env) : openCode ? findOpenCode(env) : claude ? findClaude(env) : findCodex(env)
  if (!bin) return { names: [], error: 'missing' }
  if (signal.aborted) return { names: [], error: 'cancelled' }
  if (openCode) {
    env.OPENCODE_PASSWORD = env.OPENCODE_SERVER_PASSWORD = randomBytes(32).toString('hex')
    env.OPENCODE_SERVER_USERNAME = 'opencode'
  }
  const [cmd, args] = cursorCmd ?? command(bin, agy ? ['acp', '--disable-telemetry'] : copilot ? ['skill', 'list', '--json'] : openCode ? ['serve', '--port', '0', '--hostname', '127.0.0.1'] : claude ? [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--no-session-persistence', '--strict-mcp-config', '--permission-mode', 'dontAsk',
    '--settings', JSON.stringify({ disableAllHooks: true }), '--tools', ''
  ] : ['-c', 'features.hooks=false', 'app-server'])
  const control = (id: number, subtype: string) => ({ type: 'control_request', request_id: String(id), request: { subtype } })
  return new Promise<Report>((resolve) => {
    const child = spawn(cmd, args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
    const requests = new AbortController()
    let done = false
    let id = 1
    let buffer = ''
    const finish = (report: Report) => {
      if (done) return
      done = true
      requests.abort()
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
    child.on('error', fail).on('close', (code) => {
      if (done || !copilot || code !== 0) return fail()
      try {
        finish(catalog(family, cwd, { skills: JSON.parse(buffer) }))
      } catch {
        fail()
      }
    })
    child.stdin.on('error', fail)
    child.stdout.on('error', fail)
    const send = (o: Json) => child.stdin.write(JSON.stringify(o) + '\n')
    let sessionId: string | undefined
    const receive = (msg: unknown) => {
      if (!object(msg)) return
      if (acp) {
        if (msg.jsonrpc !== '2.0') return fail()
        if (msg.method === 'session/update' && object(msg.params)) {
          const { update } = msg.params
          if (!sessionId || msg.params.sessionId !== sessionId || !object(update) || update.sessionUpdate !== 'available_commands_update') return
          if (!Array.isArray(update.availableCommands)) return fail()
          // ACP mescola skill e comandi interni. Un nome assente resta sempre ignoto.
          const names = new Set<string>()
          for (const item of update.availableCommands) {
            if (object(item) && validSkillName(item.name) && known?.has(item.name.toLowerCase())) names.add(item.name)
          }
          return finish({ names: [...names], error: 'partial' })
        }
        if (msg.method !== undefined || msg.id !== id) return
        if (cursor && id === 2 && object(msg.error) && typeof msg.error.message === 'string' &&
          msg.error.message.includes('Workspace Trust Required')) return finish({ names: [], error: 'untrusted' })
        if (msg.error || !object(msg.result)) return fail()
        if (id === 1) {
          if (msg.result.protocolVersion !== 1) return fail()
          send({ jsonrpc: '2.0', id: ++id, method: 'session/new', params: { cwd, mcpServers: [] } })
        } else {
          if (typeof msg.result.sessionId !== 'string' || !msg.result.sessionId) return fail()
          sessionId = msg.result.sessionId
        }
        return
      }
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
    if (openCode) {
      const ready = (chunk: string) => {
        buffer += chunk
        if (buffer.length > 65536) return fail()
        const url = /^server listening on (http:\/\/127\.0\.0\.1:\d{1,5})\r?\n/m.exec(buffer)?.[1]
        if (!url) return
        child.stdout.off('data', ready)
        void openCodeCatalog(url, env.OPENCODE_PASSWORD, cwd, requests.signal).then(finish, fail)
      }
      child.stdout.on('data', ready)
      return
    }
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk
      if (buffer.length > 8 * 1024 * 1024) return fail()
      if (copilot) return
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
    if (copilot) {
      child.stdin.end()
      return
    }
    if (acp) {
      send({ jsonrpc: '2.0', id, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } })
      return
    }
    send(claude ? control(id, 'initialize') : { id, method: 'initialize', params: { clientInfo: { name: 'polycontext', version: '1' } } })
  }).catch(() => failed)
}

const readable = (r: Pick<SkillProbeResult, 'error'>): boolean => !r.error || r.error === 'partial'

/** Una riga del file salvato: solo ciò che serve, il resto si scarta. */
function saved(v: unknown): v is SkillProbeResult {
  return object(v) && typeof v.cwd === 'string' && isProbeEngine(v.family) && ((v.family !== 'antigravity' && v.family !== 'cursor') || v.error === 'partial') && typeof v.t === 'string' && !Number.isNaN(Date.parse(v.t)) &&
    (v.error === undefined || v.error === 'partial') && Array.isArray(v.names) && v.names.every(validSkillName)
}

/**
 * Coda nel renderer, una CLI alla volta anche a fronte di richieste IPC concorrenti.
 * Su disco restano solo le letture riuscite (nomi, cartella, data): un errore si ritenta al prossimo avvio.
 */
export class SkillProbes {
  private active?: AbortController
  private latest = new Map<string, SkillProbeResult>()
  /** Letture di questo avvio: Poly Bridge decide solo su queste. */
  private current = new Set<SkillProbeResult>()

  constructor(private projects: () => string[], private probe = probeCatalog, private file?: string) {}

  async load(): Promise<void> {
    if (!this.file) return
    try {
      const items: unknown = JSON.parse(await fs.readFile(this.file, 'utf8'))
      if (Array.isArray(items)) for (const r of items) if (saved(r)) this.latest.set(r.family + '\0' + r.cwd, r)
    } catch {
      // primo avvio o file rovinato: si riparte vuoti
    }
  }

  private async save(): Promise<void> {
    if (!this.file) return
    const tmp = this.file + '.tmp'
    await fs.mkdir(path.dirname(this.file), { recursive: true })
    await fs.writeFile(tmp, JSON.stringify([...this.latest.values()].filter(readable), null, 1))
    await fs.rename(tmp, this.file)
  }

  results(): SkillProbeResult[] {
    const allowed = new Set(this.projects())
    return [...this.latest.values()].filter((r) => allowed.has(r.cwd))
  }

  recent(): SkillProbeResult[] {
    return this.results().filter((r) => this.current.has(r))
  }

  cancel(): void {
    this.active?.abort()
  }

  async run(cwd: unknown, family: unknown): Promise<SkillProbeResult> {
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || !this.projects().includes(cwd) || !isProbeEngine(family))
      throw new Error('Invalid probe target')
    if (this.active) throw new Error('Probe busy')
    this.active = new AbortController()
    try {
      const report = await this.probe(cwd, family, this.active.signal)
      const result = { ...report, family, cwd, t: new Date().toISOString() } satisfies SkillProbeResult
      if (report.error !== 'cancelled') {
        this.latest.set(family + '\0' + cwd, result)
        this.current.add(result)
        // Un disco pieno non deve far perdere la lettura appena fatta.
        await this.save().catch(() => undefined)
      }
      return result
    } finally {
      this.active = undefined
    }
  }
}
