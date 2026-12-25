// Server MCP finto con strumenti e istruzioni riconoscibili: argv = numero di strumenti, "marked" per chiedere di caricare il primo a ogni sessione.
import { createInterface } from 'node:readline'
const words = Array.from({ length: 3000 }, (_, i) => 'w' + i).join(' ')
const tools = Array.from({ length: Number(process.argv[2]) }, (_, i) => ({
  name: `tool${i}`, description: 'x', inputSchema: { type: 'object', properties: { value: { type: 'string', description: 'POLYSCHEMA' } } },
  ...(i === 0 && process.argv[3] === 'marked' && { _meta: { 'anthropic/alwaysLoad': true } })
}))
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  const result = method === 'initialize' ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'many', version: '1' }, instructions: words }
    : method === 'tools/list' ? { tools } : {}
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
})
