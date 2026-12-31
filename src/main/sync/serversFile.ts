import { tr } from '@shared/i18n'
import { applyDocOps, canon, DocEditError, parseDoc, type DocOp } from './docEdit'

/**
 * I server MCP in un file JSON con la sola mappa `mcpServers.<nome>`: ~/.cursor/mcp.json e ~/.copilot/mcp-config.json.
 * Si cambiano solo le chiavi diverse della voce: commenti, ordine e resto del file restano com'erano.
 */

type Json = Record<string, unknown>
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Le modifiche chiave per chiave da una voce all'altra: i commenti dentro la voce restano. */
export function entryOps(at: string[], cur: Json | undefined, next: Json): DocOp[] {
  if (!cur) return [{ op: 'set', key: at, value: next }]
  const ops: DocOp[] = Object.keys(cur)
    .filter((k) => !(k in next))
    .map((k) => ({ op: 'unset', key: [...at, k] }))
  for (const [k, value] of Object.entries(next)) if (canon(cur[k]) !== canon(value)) ops.push({ op: 'set', key: [...at, k], value })
  return ops
}

export function readMcpServers(raw: string): Record<string, Json> {
  let doc: unknown
  try {
    doc = parseDoc(raw, 'json')
  } catch {
    throw new Error(tr('il file non è JSON valido', 'the file is not valid JSON'))
  }
  const servers = isObj(doc) && isObj(doc.mcpServers) ? doc.mcpServers : {}
  return Object.fromEntries(Object.entries(servers).filter((e): e is [string, Json] => isObj(e[1])))
}

/** Imposta (o toglie, con entry undefined) un server. Il risultato si rilegge e si confronta: se cambia altro, la modifica non si fa. */
export function editMcpServer(raw: string, name: string, entry: Json | undefined): string {
  const before = readMcpServers(raw)
  if (canon(before[name]) === canon(entry)) return raw
  const at = ['mcpServers', name]
  const fail = () =>
    new Error(
      tr(
        `il file ha una forma che PolyContext non modifica in sicurezza (mcpServers, ${name}): aggiornalo a mano`,
        `the file has a shape PolyContext cannot edit safely (mcpServers, ${name}): update it by hand`
      )
    )
  let out: string
  try {
    out = applyDocOps(raw, 'json', entry ? entryOps(at, before[name], entry) : [{ op: 'unset', key: at }])
  } catch (e) {
    throw e instanceof DocEditError ? fail() : e
  }
  if (canon(readMcpServers(out)) !== canon({ ...before, [name]: entry })) throw fail()
  return out
}
