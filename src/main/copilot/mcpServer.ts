import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { tr } from '@shared/i18n'
import { maskSecrets } from '../core/secrets'
import { ToolError, WithImages, type CopilotTool } from './tools'

/**
 * Server MCP di PolyContext per il copilota (M4): Streamable HTTP solo su 127.0.0.1, porta casuale,
 * token casuale nell'header Authorization. Vive nel processo main finché l'app è aperta e lo vedono
 * solo le sessioni a cui l'app passa url e token. Senza stato: un server MCP nuovo per ogni richiesta.
 */

export const MCP_NAME = 'polycontext'

/** Risposta di uno strumento: oltre questa lunghezza si tronca, per non riempire il contesto dell'agente. */
export const RESULT_LIMIT = 60_000

const INSTRUCTIONS = [
  "PolyContext inventaria skill, plugin, istruzioni e server MCP di Claude Desktop, Claude Code, Codex e Orca su questo computer, li sincronizza da un archivio (~/polycontext) e li accende o spegne per progetto.",
  'Questi strumenti leggono quello che PolyContext ha già rilevato. Parti da panoramica. Le chiavi degli elementi sono tipo:nome.',
  'Non modificare mai file di configurazione da solo: ogni modifica passa da un piano che l\'utente vede in anteprima e applica con un clic nell\'app.',
  'Gli strumenti proponi_* creano quel piano e lo mostrano nella chat: non applicano nulla e non cambiano nulla sul PC.'
].join('\n')

export interface CopilotMcp {
  url: string
  /** Da mandare come Authorization: Bearer <token>. */
  token: string
  close(): Promise<void>
}

function sameToken(header: string | undefined, token: string): boolean {
  const want = Buffer.from(`Bearer ${token}`)
  const got = Buffer.from(header ?? '')
  return got.length === want.length && timingSafeEqual(got, want)
}

function fail(res: ServerResponse, status: number, message: string) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }))
}

/** Testo di una risposta: JSON compatto, segreti mascherati, lunghezza limitata. */
export function resultText(value: unknown): string {
  const text = maskSecrets(typeof value === 'string' ? value : JSON.stringify(value), [])
  return text.length > RESULT_LIMIT ? `${text.slice(0, RESULT_LIMIT)}\n… ${tr(`(risposta troncata: ${text.length} caratteri in tutto, usa i filtri)`, `(response truncated: ${text.length} characters in all, use the filters)`)}` : text
}

function build(tools: CopilotTool[], version: string, log: (msg: string) => void): McpServer {
  const server = new McpServer({ name: MCP_NAME, version }, { instructions: INSTRUCTIONS })
  for (const t of tools) {
    server.registerTool(t.name, { description: t.description, inputSchema: t.input, annotations: { readOnlyHint: true } }, (async (args: Record<string, unknown>) => {
      try {
        const out = await t.run(args ?? {})
        if (out instanceof WithImages)
          return { content: [{ type: 'text' as const, text: resultText(out.value) }, ...out.images.map((i) => ({ type: 'image' as const, data: i.data, mimeType: i.mimeType }))] }
        return { content: [{ type: 'text' as const, text: resultText(out) }] }
      } catch (e) {
        if (!(e instanceof ToolError)) log(`copilota: ${t.name} non è riuscito: ${(e as Error).message}`)
        return { content: [{ type: 'text' as const, text: maskSecrets((e as Error).message, []) }], isError: true }
      }
    }) as never)
  }
  return server
}

export async function startCopilotMcp(tools: CopilotTool[], opts: { version: string; log?: (msg: string) => void }): Promise<CopilotMcp> {
  const token = randomBytes(32).toString('base64url')
  const log = opts.log ?? (() => undefined)
  let port = 0
  const http = createServer((req: IncomingMessage, res: ServerResponse) => {
    // Solo chi ha il token, solo con l'host di loopback (niente DNS rebinding da una pagina web), solo /mcp.
    const host = req.headers.host
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return fail(res, 403, 'Host non ammesso.')
    if (!sameToken(req.headers.authorization, token)) return fail(res, 401, 'Token mancante o sbagliato.')
    if ((req.url ?? '').split('?')[0] !== '/mcp') return fail(res, 404, 'Percorso sconosciuto.')
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST')
      return fail(res, 405, 'Metodo non ammesso.')
    }
    const server = build(tools, opts.version, log)
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    res.on('close', () => {
      void transport.close()
      void server.close()
    })
    void (async () => {
      try {
        await server.connect(transport)
        await transport.handleRequest(req, res)
      } catch (e) {
        log(`copilota: richiesta MCP non riuscita: ${(e as Error).message}`)
        if (!res.headersSent) fail(res, 500, 'Errore interno.')
      }
    })()
  })
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject)
    http.listen({ host: '127.0.0.1', port: 0 }, () => resolve())
  })
  port = (http.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        http.closeAllConnections()
        http.close(() => resolve())
      })
  }
}
