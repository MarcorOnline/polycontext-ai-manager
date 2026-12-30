import { existsSync, readFileSync } from 'node:fs'
import { tr } from '@shared/i18n'
import { openCodeConfigFiles } from '../paths/resolver'
import { applyDocOps, canon, DocEditError, parseDoc, type DocOp } from './docEdit'

/**
 * I server MCP nel file utente di OpenCode. Verificato con OpenCode 2.5.1 il 30/12/2026:
 * - due forme, anche insieme nello stesso file: mcp.servers.<nome> con `disabled` (quella documentata) e
 *   mcp.<nome> con `enabled` (deprecata, ancora accettata). Con lo stesso nome vince mcp.servers;
 * - opencode.json e opencode.jsonc si leggono entrambi, in quest'ordine: con lo stesso nome vale la voce intera
 *   di opencode.jsonc, senza unione. config.json non si legge;
 * - in mcp.<nome> `disabled`, `protocol` e `pool` sono ignorati e `timeout` può essere solo un numero.
 * Qui le voci hanno sempre la forma di mcp.servers; la forma del file cambia solo la scrittura.
 */

type Json = Record<string, unknown>
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Chiavi di `mcp` che non sono server. */
const RESERVED = new Set(['servers', 'timeout'])
const TIMES = ['startup', 'catalog', 'execution']

function normalizeNested(e: Json): Json {
  const { enabled: _ignored, disabled, ...rest } = e
  if (typeof rest.timeout === 'number') rest.timeout = Object.fromEntries(TIMES.map((k) => [k, rest.timeout]))
  return disabled === true ? { ...rest, disabled } : rest
}

function normalizeFlat(e: Json): Json {
  const { enabled, disabled: _ignored, ...rest } = e
  if (isObj(rest.oauth)) rest.oauth = Object.fromEntries(Object.entries(rest.oauth).map(([k, v]) => [k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`), v]))
  return normalizeNested({ ...rest, disabled: enabled === false })
}

/** La stessa voce per mcp.<nome>, se quella forma la può rappresentare. */
function toFlat(name: string, e: Json): Json | undefined {
  const { disabled, timeout, ...rest } = e
  if (RESERVED.has(name) || 'protocol' in e || 'pool' in e) return undefined
  if (disabled) rest.enabled = false
  if (timeout === undefined) return rest
  const t = isObj(timeout) ? timeout : {}
  return Object.keys(t).length === TIMES.length && TIMES.every((k) => typeof t[k] === 'number' && t[k] === t.startup) ? { ...rest, timeout: t.startup } : undefined
}

function sections(raw: string): { nested: Json; flat: Json; hasNested: boolean } {
  let doc: unknown
  try {
    doc = parseDoc(raw, 'json')
  } catch {
    throw new Error(tr('la configurazione di OpenCode non è JSON valido', "OpenCode's configuration is not valid JSON"))
  }
  const mcp = isObj(doc) && isObj(doc.mcp) ? doc.mcp : {}
  const only = (o: Json, skip?: Set<string>) => Object.fromEntries(Object.entries(o).filter(([k, v]) => isObj(v) && !skip?.has(k)))
  return { nested: isObj(mcp.servers) ? only(mcp.servers) : {}, flat: only(mcp, RESERVED), hasNested: isObj(mcp.servers) }
}

export function readServers(raw: string): Record<string, Json> {
  const { nested, flat } = sections(raw)
  const out: Record<string, Json> = {}
  for (const [k, v] of Object.entries(flat)) out[k] = normalizeFlat(v as Json)
  for (const [k, v] of Object.entries(nested)) out[k] = normalizeNested(v as Json)
  return out
}

/** Le modifiche chiave per chiave da una voce all'altra: i commenti dentro la voce restano. */
function entryOps(at: string[], cur: Json | undefined, next: Json): DocOp[] {
  if (!cur) return [{ op: 'set', key: at, value: next }]
  const ops: DocOp[] = Object.keys(cur)
    .filter((k) => !(k in next))
    .map((k) => ({ op: 'unset', key: [...at, k] }))
  for (const [k, value] of Object.entries(next)) if (canon(cur[k]) !== canon(value)) ops.push({ op: 'set', key: [...at, k], value })
  return ops
}

/**
 * Imposta (o toglie, con entry undefined) un server, lasciando intatto il resto: resta nella forma in cui è già,
 * uno nuovo prende quella del file. Il risultato si rilegge e si confronta: se cambia altro, la modifica non si fa.
 */
export function editServer(raw: string, name: string, entry: Json | undefined): string {
  const before = readServers(raw)
  const next = entry && normalizeNested(entry)
  if (canon(before[name]) === canon(next)) return raw
  const { nested, flat, hasNested } = sections(raw)
  const ops: DocOp[] = []
  if (!next) {
    if (nested[name]) ops.push({ op: 'unset', key: ['mcp', 'servers', name] })
    if (flat[name]) ops.push({ op: 'unset', key: ['mcp', name] })
  } else {
    const useFlat = !nested[name] && (!!flat[name] || (!hasNested && Object.keys(flat).length > 0))
    const f = useFlat ? toFlat(name, next) : undefined
    if (f) {
      const cur = flat[name] as Json | undefined
      ops.push(...entryOps(['mcp', name], cur, cur?.enabled !== undefined && !('enabled' in f) ? { ...f, enabled: true } : f))
    } else {
      const cur = nested[name] as Json | undefined
      // Quella forma non basta: la voce passa in mcp.servers. Se era già lì, l'omonima in mcp.<nome> non conta e non si tocca.
      if (flat[name] && !cur) ops.push({ op: 'unset', key: ['mcp', name] })
      ops.push(...entryOps(['mcp', 'servers', name], cur, cur?.disabled !== undefined && !('disabled' in next) ? { ...next, disabled: false } : next))
    }
  }
  const fail = () =>
    new Error(
      tr(
        `la configurazione di OpenCode ha una forma che PolyContext non modifica in sicurezza (mcp, ${name}): aggiornala a mano`,
        `OpenCode's configuration has a shape PolyContext cannot edit safely (mcp, ${name}): update it by hand`
      )
    )
  let out: string
  try {
    out = applyDocOps(raw, 'json', ops)
  } catch (e) {
    throw e instanceof DocEditError ? fail() : e
  }
  const want = { ...before, [name]: next }
  if (canon(readServers(out)) !== canon(want)) throw fail()
  return out
}

/** I server di un file di OpenCode; undefined se il file non c'è o non si legge. */
function serversOf(file: string): Record<string, Json> | undefined {
  try {
    return readServers(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

/** Il file della cartella di OpenCode in cui vale (o andrà scritto) un server. */
export function openCodeFileOf(dir: string, name: string): string {
  const [json, jsonc] = openCodeConfigFiles(dir)
  if (!existsSync(jsonc) || (!serversOf(jsonc)?.[name] && serversOf(json)?.[name])) return json
  return jsonc
}

/** L'altro file, se ha una voce con lo stesso nome che oggi non vale: tornerebbe a valere togliendo quella effettiva. */
export function shadowedOpenCodeFile(dir: string, name: string): string | undefined {
  const [json, jsonc] = openCodeConfigFiles(dir)
  return serversOf(jsonc)?.[name] && serversOf(json)?.[name] ? json : undefined
}
