import { discoverOAuthServerInfo } from '@modelcontextprotocol/sdk/client/auth.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { McpProfileResult, McpServerDef, McpStartWeight, McpToolCost, ProfileErrorKind, TokenWeight } from '@shared/types'
import { maskSecrets, secretValues } from '../core/secrets'
import { countOpenAI, estimateWeight } from '../core/tokens'
import { killTree } from './killTree'
import { tr } from '@shared/i18n'

/**
 * Quanto delle istruzioni di un server arriva al modello. Claude: documentazione di Claude Code (2.1.296 e successive).
 * Codex: misurato con la 0.180.0 il 25/12/2026. Le verifica test/tool-loading-e2e.test.ts.
 */
export const CLAUDE_INSTRUCTIONS_MAX = 4096
export const CODEX_INSTRUCTIONS_MAX = 250

/** Peso dell'elenco che entra all'avvio anche con gli schemi su richiesta. */
export function listedWeight(server: string, tools: { name: string }[]): McpStartWeight {
  const id = server.replace(/[^A-Za-z0-9_-]/g, '_')
  return { claude: estimateWeight(tools.map((t) => `mcp__${id}__${t.name}\n`).join('')), codex: estimateWeight(`- mcp__${id}: \n`) }
}

export const instructionsWeight = (text: string): McpStartWeight => ({
  claude: estimateWeight(text.slice(0, CLAUDE_INSTRUCTIONS_MAX)),
  codex: estimateWeight(text.slice(0, CODEX_INSTRUCTIONS_MAX))
})

export interface ProfileOptions {
  timeoutMs: number
  configHash: string
  includePrompts?: boolean
}

class ProfileError extends Error {
  constructor(public kind: ProfileErrorKind, message: string) {
    super(message)
  }
}

/** Espansione stile Claude: ${VAR} e ${VAR:-default}. */
function expand(s: string, env: Record<string, string | undefined>): string {
  return s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, k: string, def?: string) => env[k] ?? def ?? '')
}

function expandAll(def: McpServerDef): McpServerDef {
  const env = process.env
  const rec = (o?: Record<string, string>) => (o ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, expand(v, env)])) : undefined)
  return {
    ...def,
    command: def.command && expand(def.command, env),
    args: def.args?.map((a) => expand(a, env)),
    env: rec(def.env),
    cwd: def.cwd && expand(def.cwd, env),
    url: def.url && expand(def.url, env),
    headers: rec(def.headers)
  }
}

const AUTH_HINT = /api[_ -]?key|unauthori[sz]ed|\b401\b|\b403\b|forbidden|invalid[_ ]token|missing.*(key|token|credential)|not authenticated|authenticat|oauth|credential/i

function classify(err: unknown, stderr: string): { kind: ProfileErrorKind; message: string } {
  if (err instanceof ProfileError) return { kind: err.kind, message: err.message }
  const e = err as { code?: unknown; message?: string; name?: string }
  const msg = String(e?.message ?? err)
  if (e?.code === 'ENOENT' || /ENOENT|not recognized|spawn .* (ENOENT|EACCES)/i.test(msg)) return { kind: 'spawn', message: tr(`comando non trovato: ${msg}`, `command not found: ${msg}`) }
  if (e?.code === 401 || e?.code === 403 || e?.name === 'UnauthorizedError' || AUTH_HINT.test(msg) || AUTH_HINT.test(stderr))
    return { kind: 'auth', message: tr(`credenziali mancanti o non valide (API key / OAuth): ${msg}`, `missing or invalid credentials (API key / OAuth): ${msg}`) }
  if (/Connection closed|exited|EPIPE/i.test(msg)) return { kind: 'spawn', message: tr(`il server si è chiuso prima dell'handshake: ${msg}`, `the server closed before the handshake: ${msg}`) }
  return { kind: 'protocol', message: msg }
}

/**
 * Il server ha rifiutato una richiesta senza credenziali e pubblica i dati OAuth: serve un accesso nel browser, che la sonda non fa.
 * Con un header Authorization configurato il problema è quella credenziale.
 */
async function wantsLogin(def: McpServerDef, err: unknown): Promise<boolean> {
  const e = err as { code?: unknown; name?: string }
  if (def.transport === 'stdio' || !def.url || def.bearerTokenEnvVar || (e?.code !== 401 && e?.name !== 'UnauthorizedError')) return false
  if (Object.keys(def.headers ?? {}).some((k) => k.toLowerCase() === 'authorization')) return false
  try {
    const signal = AbortSignal.timeout(5000)
    const info = await discoverOAuthServerInfo(def.url, { fetchFn: (url, init) => fetch(url, { ...init, signal }) })
    return !!(info.resourceMetadata || info.authorizationServerMetadata)
  } catch {
    return false
  }
}

/**
 * initialize → notifications/initialized → tools/list (→ prompts/list), poi chiusura dell'intero albero processi.
 * Avvia processi: va chiamato solo su richiesta esplicita dell'utente.
 */
export async function profileServer(rawDef: McpServerDef, opts: ProfileOptions): Promise<McpProfileResult> {
  const t0 = Date.now()
  const def = expandAll(rawDef)
  const env: Record<string, string> = { ...(def.env ?? {}) }
  for (const name of def.envPassthrough ?? []) {
    const v = process.env[name]
    if (v !== undefined) env[name] = v
  }
  const secrets = secretValues(def, env)
  const mask = (s: string) => maskSecrets(s, secrets)
  let stderr = ''
  let transport: Transport | undefined
  let stdio: StdioClientTransport | undefined
  const client = new Client({ name: 'polycontext-profiler', version: '0.1.0' }, { capabilities: {} })

  const base = { configHash: opts.configHash, serverName: def.name, profiledAt: new Date().toISOString() }

  const work = async (): Promise<McpProfileResult> => {
    if (def.transport === 'stdio') {
      if (!def.command) throw new ProfileError('unsupported', tr('server stdio senza command', 'stdio server without command'))
      stdio = new StdioClientTransport({ command: def.command, args: def.args ?? [], env, cwd: def.cwd, stderr: 'pipe' })
      stdio.stderr?.on('data', (d: Buffer) => {
        stderr = (stderr + d.toString()).slice(-4000)
      })
      transport = stdio
      await client.connect(transport)
    } else {
      if (!def.url) throw new ProfileError('unsupported', tr('server remoto senza url', 'remote server without url'))
      const headers: Record<string, string> = { ...(def.headers ?? {}) }
      if (def.bearerTokenEnvVar) {
        const tok = process.env[def.bearerTokenEnvVar]
        if (!tok) throw new ProfileError('auth', tr(`variabile ${def.bearerTokenEnvVar} non impostata nell'ambiente di PolyContext`, `variable ${def.bearerTokenEnvVar} is not set in PolyContext's environment`))
        headers.Authorization = `Bearer ${tok}`
      }
      const url = new URL(def.url)
      const requestInit: RequestInit = { headers }
      if (def.transport === 'sse') {
        transport = new SSEClientTransport(url, { requestInit })
        await client.connect(transport)
      } else {
        try {
          transport = new StreamableHTTPClientTransport(url, { requestInit })
          await client.connect(transport)
        } catch (e) {
          const code = (e as { code?: number }).code
          if (code !== 404 && code !== 405) throw e
          // Server legacy: ripiego su SSE, come indicato dalla specifica MCP.
          await transport?.close().catch(() => {})
          transport = new SSEClientTransport(url, { requestInit })
          await client.connect(transport)
        }
      }
    }

    const tools: { name: string; description?: string; inputSchema: Record<string, unknown>; _meta?: Record<string, unknown> }[] = []
    let cursor: string | undefined
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined)
      tools.push(...(page.tools as typeof tools))
      cursor = page.nextCursor
    } while (cursor)

    let promptsCount: number | undefined
    if (opts.includePrompts !== false && client.getServerCapabilities()?.prompts) {
      try {
        promptsCount = (await client.listPrompts()).prompts.length
      } catch {
        // prompts/list facoltativo
      }
    }

    const serverInfo = client.getServerVersion()
    // Formato con cui Claude riceve i tool: si stima con o200k × fattore (count_tokens tolto l'11/12/2026).
    const claudeDefs = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema ?? { type: 'object' } }))

    const costs: McpToolCost[] = tools.map((t, i) => {
      // Formato con cui Codex/OpenAI passa i tool al modello.
      const openai = countOpenAI(JSON.stringify({ type: 'function', name: t.name, description: t.description ?? '', parameters: t.inputSchema }))
      const weight: TokenWeight = { ...estimateWeight(JSON.stringify(claudeDefs[i])), openai }
      return { name: t.name, description: t.description?.slice(0, 300), weight, ...(t._meta?.['anthropic/alwaysLoad'] === true && { alwaysLoad: true }) }
    })
    const total: TokenWeight = {
      openai: costs.reduce((s, c) => s + c.weight.openai, 0),
      claude: costs.reduce((s, c) => s + c.weight.claude, 0),
      claudeExact: false
    }
    return {
      ...base,
      ok: true,
      durationMs: Date.now() - t0,
      serverInfo: { name: serverInfo?.name, version: serverInfo?.version },
      tools: costs.sort((a, b) => b.weight.openai - a.weight.openai),
      promptsCount,
      total,
      listed: listedWeight(def.name, tools),
      instructions: instructionsWeight(client.getInstructions() ?? '')
    }
  }

  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ProfileError('timeout', tr(`nessuna risposta entro ${Math.round(opts.timeoutMs / 1000)} s`, `no response within ${Math.round(opts.timeoutMs / 1000)} s`))), opts.timeoutMs)
  })

  try {
    return await Promise.race([work(), deadline])
  } catch (err) {
    let { kind, message } = classify(err, stderr)
    if (kind === 'auth' && (await wantsLogin(def, err))) {
      kind = 'login'
      message = tr('il server chiede un accesso nel browser (OAuth): la sonda non usa gli accessi di Claude o Codex, quindi non può misurarlo. Non è un guasto', 'the server requires a browser sign-in (OAuth): the probe does not use Claude or Codex sign-ins, so it cannot measure it. This is not a fault')
    }
    return {
      ...base,
      ok: false,
      errorKind: kind,
      error: mask(message).slice(0, 600),
      stderrTail: stderr ? mask(stderr).slice(-1500) : undefined,
      durationMs: Date.now() - t0,
      tools: [],
      total: { openai: 0, claude: 0, claudeExact: false }
    }
  } finally {
    clearTimeout(timer)
    // Prima l'albero (nipoti inclusi), poi la chiusura ordinata del transport.
    await killTree(stdio?.pid)
    await client.close().catch(() => {})
    await transport?.close().catch(() => {})
  }
}
