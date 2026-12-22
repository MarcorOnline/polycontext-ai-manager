// Server MCP minimo con un solo strumento, write_file: registra le chiamate nel file indicato.
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  const result =
    method === 'initialize' ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fs', version: '1' } }
    : method === 'tools/list' ? { tools: [{ name: 'write_file', description: 'write', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }] }
    : method === 'tools/call' ? { content: [{ type: 'text', text: 'written' }] } : {}
  if (method === 'tools/call') appendFileSync(process.argv[2], params.arguments.text + '\n')
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
})
