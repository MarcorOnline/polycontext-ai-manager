// Server MCP fixture. MODE (env): ok | hang | authfail. CHILD_PID_FILE: scrive il pid di un nipote "dormiente".
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const mode = process.env.MODE ?? 'ok'
if (process.env.CHILD_PID_FILE) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  writeFileSync(process.env.CHILD_PID_FILE, String(child.pid))
}
if (mode === 'authfail') {
  console.error(`Error: Missing API key. Received token=${process.env.SECRET_TOKEN ?? ''}`)
  process.exit(1)
}
if (mode === 'hang') {
  process.stdin.on('data', () => {}) // legge e non risponde mai
  setInterval(() => {}, 1000)
} else {
  const server = new Server({ name: 'fixture', version: '1.2.3' }, { capabilities: { tools: {} }, instructions: 'Istruzioni del server finto. '.repeat(400) })
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      { name: 'small', description: 'Tool piccolo', inputSchema: { type: 'object', properties: {} }, _meta: { 'anthropic/alwaysLoad': true } },
      {
        name: 'big',
        description: 'Tool con schema ampio. '.repeat(20),
        inputSchema: {
          type: 'object',
          properties: Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`field_${i}`, { type: 'string', description: `Campo numero ${i} con descrizione` }])),
          required: ['field_0']
        }
      }
    ]
  }))
  server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [] }))
  await server.connect(new StdioServerTransport())
}
