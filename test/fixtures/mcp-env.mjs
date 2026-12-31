// Come mcp-server.mjs, ma prima scrive in DUMP_FILE quello che il client gli ha passato: argomenti e variabili di prova.
import { writeFileSync } from 'node:fs'

const { DUMP_FILE, MODE, POLY_TOKEN, POLY_HIDDEN } = process.env
writeFileSync(DUMP_FILE, JSON.stringify({ args: process.argv.slice(2), MODE, POLY_TOKEN, POLY_HIDDEN }))
await import('./mcp-server.mjs')
