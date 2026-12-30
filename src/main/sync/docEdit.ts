import { parse as parseJsonc, parseTree, findNodeAtLocation, getNodeValue, type Node as JsonNode, type ParseError } from 'jsonc-parser'
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml'
import YAML from 'yaml'
import { tr } from '@shared/i18n'
import { HEADER, headerKeys } from './tomlKeys'

/**
 * Modifiche puntuali a file di configurazione (JSON, TOML, YAML, frontmatter di Markdown) che lasciano intatti
 * le altre chiavi, i commenti e la formattazione: si cambia solo il testo del valore toccato. Ogni risultato viene
 * riletto e confrontato con quello atteso, calcolato a parte sui dati: se non coincide la modifica non si fa.
 */

export type DocFormat = 'json' | 'toml' | 'yaml' | 'md'

export type DocOp =
  | { op: 'set'; key: string[]; value: unknown }
  | { op: 'unset'; key: string[] }
  /** Aggiunge alla lista, se non c'è già (la crea se manca). */
  | { op: 'push'; key: string[]; value: unknown }
  /** Toglie dalla lista ogni elemento uguale. */
  | { op: 'pull'; key: string[]; value: unknown }

/** La modifica non si può fare in sicurezza: il messaggio dice perché e cosa usare al suo posto. */
export class DocEditError extends Error {}

export function docFormat(file: string): DocFormat | undefined {
  const ext = /\.([A-Za-z]+)$/.exec(file)?.[1]?.toLowerCase()
  if (ext === 'json' || ext === 'jsonc') return 'json'
  if (ext === 'toml') return 'toml'
  if (ext === 'yaml' || ext === 'yml') return 'yaml'
  if (ext === 'md') return 'md'
  return undefined
}

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date)

/** Confronto per valore: chiavi in ordine, date come testo. */
export function canon(v: unknown): string {
  if (v instanceof Date) return JSON.stringify(v.toISOString())
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`
  if (isObj(v))
    return `{${Object.keys(v)
      .sort()
      .filter((k) => v[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canon(v[k])}`)
      .join(',')}}`
  return JSON.stringify(v) ?? 'undefined'
}

const shown = (key: string[]) => key.join('.')

// ---------------- Lettura ----------------

const FRONTMATTER = /^(---[ \t]*\r?\n)([\s\S]*?\r?\n)?(---[ \t]*(?:\r?\n|$))/

/** Frontmatter di un Markdown: il testo YAML fra i due ---, e dove sta. */
function frontmatter(text: string): { head: string; yaml: string; tail: string; body: string } | undefined {
  const m = FRONTMATTER.exec(text.replace(/^﻿/, ''))
  if (!m) return undefined
  const bom = text.startsWith('﻿') ? '﻿' : ''
  return { head: bom + m[1], yaml: m[2] ?? '', tail: m[3], body: text.slice(bom.length + m[0].length) }
}

function parseJsonText(text: string): unknown {
  const errors: ParseError[] = []
  const v = parseJsonc(text.replace(/^﻿/, ''), errors, { allowTrailingComma: true, disallowComments: false })
  if (errors.length) throw new DocEditError(tr('JSON non valido', 'invalid JSON'))
  return v
}

/** I dati di un file; per un Markdown quelli del frontmatter ({} se non c'è). Un file vuoto vale {}. */
export function parseDoc(text: string, format: DocFormat): unknown {
  if (!text.trim()) return {}
  try {
    switch (format) {
      case 'json':
        return parseJsonText(text)
      case 'toml':
        return parseToml(text.replace(/^﻿/, ''))
      case 'yaml':
        return YAML.parse(text.replace(/^﻿/, '')) ?? {}
      case 'md': {
        const fm = frontmatter(text)
        return fm ? (YAML.parse(fm.yaml) ?? {}) : {}
      }
    }
  } catch (e) {
    if (e instanceof DocEditError) throw e
    throw new DocEditError(tr(`il file non è ${format.toUpperCase()} valido: ${(e as Error).message}`, `the file is not valid ${format.toUpperCase()}: ${(e as Error).message}`))
  }
}

export function getIn(doc: unknown, key: string[]): unknown {
  let cur = doc
  for (const k of key) {
    if (!isObj(cur)) return undefined
    cur = cur[k]
  }
  return cur
}

// ---------------- Effetto atteso, sui dati ----------------

function setIn(doc: unknown, key: string[], value: unknown, trail: string[] = []): Obj {
  if (!isObj(doc)) throw new DocEditError(tr(`${shown(trail) || 'la radice'} non è un oggetto: non si possono aggiungere chiavi`, `${shown(trail) || 'the root'} is not an object: keys can't be added`))
  const [k, ...rest] = key
  const copy: Obj = { ...doc }
  if (!rest.length) copy[k] = value
  else copy[k] = setIn(doc[k] === undefined ? {} : doc[k], rest, value, [...trail, k])
  return copy
}

function unsetIn(doc: unknown, key: string[]): unknown {
  if (!isObj(doc)) return doc
  const [k, ...rest] = key
  if (!(k in doc)) return doc
  const copy: Obj = { ...doc }
  if (!rest.length) delete copy[k]
  else copy[k] = unsetIn(doc[k], rest)
  return copy
}

/** Il documento dopo un'operazione, calcolato sui dati: serve a verificare il testo. */
export function applyPure(doc: unknown, op: DocOp): unknown {
  if (!op.key.length) throw new DocEditError(tr('serve una chiave', 'a key is required'))
  switch (op.op) {
    case 'set':
      return setIn(doc, op.key, op.value)
    case 'unset':
      return unsetIn(doc, op.key)
    case 'push': {
      const cur = getIn(doc, op.key)
      if (cur === undefined) return setIn(doc, op.key, [op.value])
      if (!Array.isArray(cur)) throw new DocEditError(tr(`${shown(op.key)} non è una lista`, `${shown(op.key)} is not a list`))
      if (cur.some((x) => canon(x) === canon(op.value))) return doc
      return setIn(doc, op.key, [...cur, op.value])
    }
    case 'pull': {
      const cur = getIn(doc, op.key)
      if (cur === undefined) return doc
      if (!Array.isArray(cur)) throw new DocEditError(tr(`${shown(op.key)} non è una lista`, `${shown(op.key)} is not a list`))
      const next = cur.filter((x) => canon(x) !== canon(op.value))
      return next.length === cur.length ? doc : setIn(doc, op.key, next)
    }
  }
}

// ---------------- Applicazione al testo ----------------

function pruneEmpty(v: unknown): unknown {
  if (!isObj(v)) return v
  const out: Obj = {}
  for (const [k, x] of Object.entries(v)) {
    const p = pruneEmpty(x)
    if (!(isObj(p) && !Object.keys(p).length)) out[k] = p
  }
  return out
}

const hasNull = (v: unknown): boolean => v === null || (Array.isArray(v) ? v.some(hasNull) : isObj(v) ? Object.values(v).some(hasNull) : false)

/**
 * Applica le operazioni al testo, una dopo l'altra, e verifica il risultato. Restituisce il testo di prima se
 * non cambia nulla. DocEditError se il file ha una forma che non si modifica in sicurezza.
 */
export function applyDocOps(text: string, format: DocFormat, ops: DocOp[]): string {
  const start = parseDoc(text, format)
  if (!isObj(start)) throw new DocEditError(tr('il file non contiene un oggetto: usa scrivi_file', 'the file does not contain an object: use scrivi_file'))
  let expected: Obj = start
  let out = text
  for (const op of ops) {
    if (format === 'toml' && op.op !== 'unset' && hasNull(op.value))
      throw new DocEditError(tr('TOML non ha null: per togliere una chiave usa togli_chiave', 'TOML has no null: to remove a key use togli_chiave'))
    const next = applyPure(expected, op) as Obj
    if (next === expected) continue
    expected = next
    out = editText(out, format, op, expected)
  }
  const got = parseDoc(out, format)
  // In TOML una tabella rimasta vuota sparisce con la sua ultima sezione.
  const norm = (v: unknown) => canon(format === 'toml' ? pruneEmpty(v) : v)
  if (norm(got) !== norm(expected))
    throw new DocEditError(
      tr(
        'la modifica cambierebbe anche altro nel file: usa scrivi_file con il testo intero',
        'the change would also alter something else in the file: use scrivi_file with the whole text'
      )
    )
  if (format === 'md' && frontmatter(out)?.body !== (frontmatter(text)?.body ?? text)) throw new DocEditError(tr('il corpo del Markdown cambierebbe: usa scrivi_file', 'the Markdown body would change: use scrivi_file'))
  return out
}

function editText(text: string, format: DocFormat, op: DocOp, expected: Obj): string {
  switch (format) {
    case 'json':
      return editJson(text, op, expected)
    case 'toml':
      return editToml(text, op, expected)
    case 'yaml':
      return editYaml(text, op)
    case 'md': {
      const fm = frontmatter(text)
      if (!fm) {
        // Nessun frontmatter: lo si crea in cima.
        const eol = text.includes('\r\n') ? '\r\n' : '\n'
        const yaml = YAML.stringify(expected, { lineWidth: 0 }).replace(/\n/g, eol)
        return `---${eol}${yaml}---${eol}${text}`
      }
      const yaml = fm.yaml.trim() ? editYaml(fm.yaml, op) : YAML.stringify(expected, { lineWidth: 0 })
      return fm.head + yaml + fm.tail + fm.body
    }
  }
}

// ---------------- JSON ----------------

const lineStart = (text: string, pos: number) => text.lastIndexOf('\n', pos - 1) + 1
const indentAt = (text: string, pos: number) => /^[ \t]*/.exec(text.slice(lineStart(text, pos)))![0]
const eolOf = (text: string) => (text.includes('\r\n') ? '\r\n' : '\n')

/** L'unità di rientro del file JSON: quella della prima riga rientrata (2 spazi se non ce n'è). */
function jsonUnit(text: string): string {
  const m = /\n([ \t]+)\S/.exec(text)
  return m ? (m[1].startsWith('\t') ? '\t' : ' '.repeat(Math.min(m[1].length, 8))) : '  '
}

function jsonValue(value: unknown, indent: string, unit: string, eol: string): string {
  if (value === undefined) throw new DocEditError(tr('valore mancante', 'missing value'))
  const s = JSON.stringify(value, null, unit)
  return s.split('\n').join(eol + indent)
}

function jsonTree(text: string): JsonNode | undefined {
  const errors: ParseError[] = []
  const root = parseTree(text, errors, { allowTrailingComma: true, disallowComments: false })
  if (errors.length) throw new DocEditError(tr('JSON non valido', 'invalid JSON'))
  return root
}

/** Dopo pos: la virgola, se c'è, saltando spazi e commenti (-1 se prima viene altro). */
function commaAfter(text: string, pos: number): number {
  const m = /^(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*,/.exec(text.slice(pos))
  return m ? pos + m[0].length - 1 : -1
}

/** Il resto della riga da pos, se ha solo un commento o niente: restituisce la posizione dell'a capo (-1 altrimenti). */
function restOfLine(text: string, pos: number): number {
  const m = /^[ \t]*(?:\/\/[^\r\n]*|\/\*(?:(?!\*\/)[^\r\n])*\*\/[ \t]*)?(?=\r?\n)/.exec(text.slice(pos))
  return m ? pos + m[0].length : -1
}

/** Toglie il figlio i (proprietà o elemento) di un oggetto o di una lista, con la virgola e la riga che occupava. */
function removeChild(text: string, parent: JsonNode, i: number): string {
  const kids = parent.children!
  const node = kids[i]
  const start = parent.offset + 1
  const close = parent.offset + parent.length - 1
  const last = i === kids.length - 1
  const comma = commaAfter(text, node.offset + node.length)
  const ls = lineStart(text, node.offset)
  const eol = restOfLine(text, comma < 0 ? node.offset + node.length : comma + 1)
  // Su righe proprie: si tolgono solo le sue righe intere, i commenti attorno restano.
  if (ls >= start && !text.slice(ls, node.offset).trim() && eol >= 0 && eol < (last ? close : kids[i + 1].offset)) {
    const after = text.indexOf('\n', eol) + 1
    if (kids.length === 1 && !(text.slice(start, ls) + text.slice(after, close)).trim()) return text.slice(0, start) + text.slice(close)
    // Era l'ultimo, senza virgola finale: quella del precedente non serve più.
    const drop = last && i > 0 && comma < 0 ? commaAfter(text, kids[i - 1].offset + kids[i - 1].length) : -1
    return (drop < 0 ? text.slice(0, ls) : text.slice(0, drop) + text.slice(drop + 1, ls)) + text.slice(after)
  }
  if (kids.length === 1) return text.slice(0, start) + text.slice(close)
  if (!last) return text.slice(0, node.offset) + text.slice(kids[i + 1].offset)
  const prev = kids[i - 1]
  return text.slice(0, prev.offset + prev.length) + text.slice(node.offset + node.length)
}

/** Aggiunge un figlio in fondo a un oggetto o a una lista, con lo stesso stile di quelli che ci sono. */
function appendChild(text: string, parent: JsonNode, render: (indent: string) => string): string {
  const eol = eolOf(text)
  const unit = jsonUnit(text)
  const kids = parent.children ?? []
  const start = parent.offset + 1
  const close = parent.offset + parent.length - 1
  if (!kids.length) {
    const indent = indentAt(text, parent.offset)
    const inner = indent + unit
    // Un oggetto vuoto può contenere commenti: restano, prima della voce nuova.
    const kept = text.slice(start, close).trimEnd()
    return text.slice(0, start) + kept + eol + inner + render(inner) + eol + indent + text.slice(close)
  }
  const first = kids[0]
  const last = kids[kids.length - 1]
  const lead = text.slice(start, first.offset)
  const multiline = /\n/.test(lead)
  const indent = multiline ? indentAt(text, first.offset) : ''
  const at = last.offset + last.length
  if (multiline) {
    // Dopo la riga dell'ultimo, così il commento che ha accanto resta suo. Una virgola finale resta finale.
    const comma = commaAfter(text, at)
    const end = restOfLine(text, comma < 0 ? at : comma + 1)
    if (end >= 0 && end < close) {
      const head = comma < 0 ? text.slice(0, at) + ',' + text.slice(at, end) : text.slice(0, end)
      return head + eol + indent + render(indent) + (comma < 0 ? '' : ',') + text.slice(end)
    }
  }
  // Su una riga: lo spazio dopo la virgola come fra i primi due, o come nel resto (niente spazi: JSON compatto).
  const spaced = kids.length > 1 ? /,\s/.test(text.slice(first.offset + first.length, kids[1].offset)) : /\s/.test(text.slice(parent.offset, parent.offset + parent.length))
  const sep = multiline ? eol + indent : spaced ? ' ' : ''
  return text.slice(0, at) + ',' + sep + render(multiline ? indent : indentAt(text, first.offset)) + text.slice(at)
}

function colonOf(text: string, prop: JsonNode | undefined): string {
  if (!prop?.children || prop.children.length < 2) return ': '
  const [k, v] = prop.children
  const between = text.slice(k.offset + k.length, v.offset)
  return /^\s*:\s*$/.test(between) ? between.replace(/\r?\n[\s\S]*$/, ' ').replace(/^\s+/, '') || ':' : ': '
}

function nested(key: string[], value: unknown): unknown {
  return key.reduceRight<unknown>((v, k) => ({ [k]: v }), value)
}

function editJson(raw: string, op: DocOp, expected: Obj): string {
  const bom = raw.startsWith('﻿') ? '﻿' : ''
  const text = raw.slice(bom.length)
  const eol = eolOf(text)
  const unit = jsonUnit(text)
  if (!text.trim()) return bom + JSON.stringify(expected, null, unit) + eol
  const root = jsonTree(text)
  if (!root || root.type !== 'object') throw new DocEditError(tr('il file non contiene un oggetto JSON: usa scrivi_file', 'the file does not contain a JSON object: use scrivi_file'))
  const target = getIn(expected, op.key)
  const node = findNodeAtLocation(root, op.key)
  if (op.op === 'unset' || (op.op === 'pull' && node?.type === 'array')) {
    if (!node) return raw
    if (op.op === 'unset') {
      const prop = node.parent!
      const obj = prop.parent!
      return bom + removeChild(text, obj, obj.children!.indexOf(prop))
    }
    let out = text
    const kids = node.children ?? []
    for (let i = kids.length - 1; i >= 0; i--) {
      if (canon(getNodeValue(kids[i])) !== canon(op.value)) continue
      const fresh = findNodeAtLocation(jsonTree(out)!, op.key)!
      out = removeChild(out, fresh, i)
    }
    return bom + out
  }
  if (op.op === 'push' && node?.type === 'array') return bom + appendChild(text, node, (ind) => jsonValue(op.value, ind, unit, eol))
  if (node) {
    // Valore che esiste: si sostituisce solo il suo testo.
    const indent = indentAt(text, node.parent?.offset ?? node.offset)
    return bom + text.slice(0, node.offset) + jsonValue(target, indent, unit, eol) + text.slice(node.offset + node.length)
  }
  // La chiave manca: si aggiunge all'oggetto più profondo che c'è.
  let depth = op.key.length - 1
  let parent: JsonNode | undefined
  while (depth > 0 && !(parent = findNodeAtLocation(root, op.key.slice(0, depth)))) depth--
  if (depth === 0) parent = root
  if (parent!.type !== 'object') throw new DocEditError(tr(`${shown(op.key.slice(0, depth))} non è un oggetto`, `${shown(op.key.slice(0, depth))} is not an object`))
  const k = op.key[depth]
  const value = nested(op.key.slice(depth + 1), target)
  const colon = colonOf(text, parent!.children?.[0])
  return bom + appendChild(text, parent!, (ind) => `${JSON.stringify(k)}${colon}${jsonValue(value, ind, unit, eol)}`)
}

// ---------------- TOML ----------------

interface TomlStmt {
  kind: 'header' | 'kv'
  /** Chiave completa: tabella + chiave puntata. */
  keys: string[]
  /** Solo kv: la chiave scritta nella riga (relativa alla tabella). */
  rel?: string[]
  /** Header [[...]] o kv dentro una lista di tabelle. */
  inArray: boolean
  array?: boolean
  start: number
  /** Fine della riga (dopo l'a capo). */
  lineEnd: number
  valueStart?: number
  valueEnd?: number
}

const tomlFail = () => new DocEditError(tr('il file TOML ha una forma che PolyContext non modifica in sicurezza: usa scrivi_file', 'the TOML file has a shape PolyContext cannot edit safely: use scrivi_file'))

function skipString(text: string, i: number): number {
  const q = text[i]
  if (text.startsWith(q.repeat(3), i)) {
    let j = i + 3
    while (j < text.length) {
      if (q === '"' && text[j] === '\\') j += 2
      else if (text.startsWith(q.repeat(3), j)) {
        j += 3
        let extra = 0
        while (text[j] === q && extra < 2) j++, extra++
        return j
      } else j++
    }
    throw tomlFail()
  }
  let j = i + 1
  while (j < text.length && text[j] !== q && text[j] !== '\n') j += q === '"' && text[j] === '\\' ? 2 : 1
  if (text[j] !== q) throw tomlFail()
  return j + 1
}

/** Fine del valore che comincia in i (stringhe, liste e tabelle inline anche su più righe). */
function valueEnd(text: string, i: number): number {
  const c = text[i]
  if (c === '"' || c === "'") return skipString(text, i)
  if (c === '[' || c === '{') {
    let depth = 0
    let j = i
    while (j < text.length) {
      const ch = text[j]
      if (ch === '"' || ch === "'") {
        j = skipString(text, j)
        continue
      }
      if (ch === '#') {
        while (j < text.length && text[j] !== '\n') j++
        continue
      }
      if (ch === '[' || ch === '{') depth++
      else if (ch === ']' || ch === '}') {
        depth--
        if (depth === 0) return j + 1
      }
      j++
    }
    throw tomlFail()
  }
  let j = i
  while (j < text.length && text[j] !== '\n' && text[j] !== '#') j++
  while (j > i && /[ \t\r]/.test(text[j - 1])) j--
  if (j === i) throw tomlFail()
  return j
}

function lineEndAt(text: string, i: number): number {
  const n = text.indexOf('\n', i)
  return n < 0 ? text.length : n + 1
}

function scanToml(text: string): TomlStmt[] {
  const out: TomlStmt[] = []
  let table: string[] = []
  let inArray = false
  let i = 0
  while (i < text.length) {
    const start = i
    while (text[i] === ' ' || text[i] === '\t') i++
    if (i >= text.length) break
    const c = text[i]
    if (c === '\n' || c === '\r' || c === '#') {
      i = lineEndAt(text, i)
      continue
    }
    if (c === '[') {
      const end = lineEndAt(text, i)
      const m = HEADER.exec(text.slice(start, end).replace(/\r?\n$/, ''))
      const keys = m ? headerKeys(m[2]) : undefined
      if (!m || !keys) throw tomlFail()
      table = keys
      inArray = m[1] === '[['
      out.push({ kind: 'header', keys, inArray, array: inArray, start, lineEnd: end })
      i = end
      continue
    }
    // Chiave (anche puntata, con parti fra virgolette), poi =.
    const eq = keyEnd(text, i)
    const rel = headerKeys(text.slice(i, eq))
    if (!rel) throw tomlFail()
    let v = eq + 1
    while (text[v] === ' ' || text[v] === '\t') v++
    const ve = valueEnd(text, v)
    let after = ve
    while (text[after] === ' ' || text[after] === '\t') after++
    if (text[after] === '#') while (after < text.length && text[after] !== '\n') after++
    if (after < text.length && text[after] !== '\n' && text[after] !== '\r') throw tomlFail()
    const end = lineEndAt(text, after)
    out.push({ kind: 'kv', keys: [...table, ...rel], rel, inArray, start, lineEnd: end, valueStart: v, valueEnd: ve })
    i = end
  }
  return out
}

/** Posizione dell'= di una riga chiave = valore. */
function keyEnd(text: string, i: number): number {
  let j = i
  while (j < text.length && text[j] !== '=' && text[j] !== '\n') {
    if (text[j] === '"' || text[j] === "'") j = skipString(text, j)
    else j++
  }
  if (text[j] !== '=') throw tomlFail()
  return j
}

const BARE = /^[A-Za-z0-9_-]+$/
const tomlKey = (k: string) => (BARE.test(k) ? k : JSON.stringify(k))
const tomlPath = (keys: string[]) => keys.map(tomlKey).join('.')

/** Valore TOML su una riga: stringhe, numeri, booleani, date, liste e tabelle inline. TOML non ha null. */
export function tomlInline(v: unknown): string {
  if (v === null || v === undefined) throw new DocEditError(tr('TOML non ha null: per togliere una chiave usa togli_chiave', 'TOML has no null: to remove a key use togli_chiave'))
  if (v instanceof Date) return v.toISOString()
  if (typeof v === 'string') return JSON.stringify(v)
  if (typeof v === 'number') return Number.isNaN(v) ? 'nan' : v === Infinity ? 'inf' : v === -Infinity ? '-inf' : String(v)
  if (typeof v === 'boolean') return String(v)
  if (Array.isArray(v)) return `[${v.map(tomlInline).join(', ')}]`
  if (isObj(v)) {
    const parts = Object.entries(v)
      .filter(([, x]) => x !== undefined)
      .map(([k, x]) => `${tomlKey(k)} = ${tomlInline(x)}`)
    return parts.length ? `{ ${parts.join(', ')} }` : '{}'
  }
  throw new DocEditError(tr('valore non rappresentabile in TOML', 'value not representable in TOML'))
}

const startsWith = (a: string[], p: string[]) => p.length <= a.length && p.every((k, i) => a[i] === k)
const same = (a: string[], b: string[]) => a.length === b.length && startsWith(a, b)

/** Le righe di una sezione [tabella]: dall'header al successivo (o alla fine). */
function sectionEnd(stmts: TomlStmt[], idx: number, textLen: number): number {
  const next = stmts.slice(idx + 1).find((s) => s.kind === 'header')
  return next ? next.start : textLen
}

/** Toglie i tratti indicati; dove si chiude un vuoto resta al più una riga vuota di fila, e il resto del file non cambia. */
function cut(text: string, ranges: [number, number][]): string {
  let out = text
  for (const [a, b] of [...ranges].sort((x, y) => y[0] - x[0])) {
    let head = out.slice(0, a)
    let tail = out.slice(b)
    const blank = /^[ \t]*\r?\n/
    if (!head.length || /\n[ \t]*\r?\n$/.test(head)) while (blank.test(tail)) tail = tail.replace(blank, '')
    if (!tail.length) head = head.replace(/(\r?\n)(?:[ \t]*\r?\n)+$/, '$1')
    out = head + tail
  }
  return out
}

function editToml(raw: string, op: DocOp, expected: Obj): string {
  const text = raw
  const eol = eolOf(text)
  const K = op.key
  const stmts = scanToml(text)
  if (stmts.some((s) => s.array && (startsWith(K, s.keys) || startsWith(s.keys, K))))
    throw new DocEditError(tr(`${shown(K)} sta in una lista di tabelle ([[...]]): usa scrivi_file`, `${shown(K)} is in an array of tables ([[...]]): use scrivi_file`))
  const live = stmts.filter((s) => !s.inArray)
  const value = getIn(expected, K)

  // La chiave (o un suo antenato) è un valore su una riga: si riscrive quel valore.
  const holder = live.find((s) => s.kind === 'kv' && startsWith(K, s.keys))
  if (holder) {
    const v = getIn(expected, holder.keys)
    if (v === undefined) return cut(text, [[holder.start, holder.lineEnd]])
    const old = text.slice(holder.valueStart, holder.valueEnd)
    return text.slice(0, holder.valueStart) + tomlLike(old, v, indentAt(text, holder.start), eol) + text.slice(holder.valueEnd)
  }

  // La chiave è una tabella: sezioni [K...] e chiavi puntate sotto K.
  const sections = live.map((s, i) => ({ s, i })).filter(({ s }) => s.kind === 'header' && startsWith(s.keys, K))
  const dotted = live.filter((s) => s.kind === 'kv' && startsWith(s.keys, K) && !sections.some(({ s: h }) => startsWith(s.keys, h.keys) && s.start > h.start && s.start < sectionEnd(stmts, stmts.indexOf(h), text.length)))
  if (sections.length || dotted.length) {
    const ranges: [number, number][] = [
      ...sections.map(({ s }): [number, number] => [s.start, keepComments(text, s.start, sectionEnd(stmts, stmts.indexOf(s), text.length))]),
      ...dotted.map((s): [number, number] => [s.start, s.lineEnd])
    ]
    if (value === undefined) return cut(text, ranges)
    if (!sections.length) {
      // Solo chiavi puntate: diventano una tabella inline al posto della prima.
      const first = dotted[0]
      const relKey = first.rel!.slice(0, first.rel!.length - (first.keys.length - K.length))
      const line = `${tomlPath(relKey)} = ${tomlInline(value)}${eol}`
      return cut(text.slice(0, first.start) + line + text.slice(first.start), ranges.map(([a, b]): [number, number] => (a >= first.start ? [a + line.length, b + line.length] : [a, b])))
    }
    const at = sections[0].s.start
    const block = isObj(value) ? tomlBlock(K, value, eol) : undefined
    if (!block) return insertKv(cut(text, ranges), K, value, eol)
    const shifted = ranges.map(([a, b]): [number, number] => (a >= at ? [a + block.length, b + block.length] : [a, b]))
    return cut(text.slice(0, at) + block + text.slice(at), shifted)
  }

  if (value === undefined) return text
  if (isObj(value) && Object.keys(value).length) {
    // Tabella nuova: dopo l'ultima sezione con la stessa prima chiave, o in fondo.
    const family = live.map((s, i) => ({ s, i })).filter(({ s }) => s.kind === 'header' && s.keys[0] === K[0])
    const block = tomlBlock(K, value, eol)
    if (family.length) {
      const last = family[family.length - 1]
      const at = keepComments(text, last.s.start, sectionEnd(stmts, stmts.indexOf(last.s), text.length))
      const pad = text.slice(0, at).endsWith(eol + eol) || at === 0 ? '' : text.slice(0, at).endsWith('\n') ? eol : eol + eol
      const rest = text.slice(at)
      return text.slice(0, at) + pad + block + (rest && !/^[ \t]*\r?\n/.test(rest) ? eol : '') + rest
    }
    const trimmed = text.replace(/\s*$/, '')
    return trimmed + (trimmed ? eol + eol : '') + block
  }
  return insertKv(text, K, value, eol)
}

/** Righe vuote e commenti prima dell'header successivo restano dove sono: la sezione finisce prima. */
function keepComments(text: string, start: number, end: number): number {
  let e = end
  while (e > start) {
    const ls = text.lastIndexOf('\n', e - 2) + 1
    if (ls <= start) break
    if (!/^[ \t]*(#.*)?\r?\n?$/.test(text.slice(ls, e))) break
    e = ls
  }
  return e
}

/** Il valore nuovo con lo stile di quello vecchio: una lista su più righe resta su più righe. */
function tomlLike(old: string, v: unknown, indent: string, eol: string): string {
  if (!Array.isArray(v) || !old.includes('\n')) return tomlInline(v)
  if (/#/.test(old.replace(/"(?:[^"\\\n]|\\.)*"|'[^'\n]*'/g, '""')))
    throw new DocEditError(tr('la lista ha dei commenti, che andrebbero persi: usa scrivi_file', 'the list has comments, which would be lost: use scrivi_file'))
  const item = /\n([ \t]+)\S/.exec(old)?.[1] ?? indent + '  '
  if (!v.length) return '[]'
  return `[${eol}${v.map((x) => `${item}${tomlInline(x)},`).join(eol)}${eol}${indent}]`
}

function tomlBlock(K: string[], value: Obj, eol: string): string {
  const body = stringifyToml(nested(K, value) as Obj)
  if (!body.trim()) return ''
  return body.replace(/\r?\n/g, eol).replace(/^(\r?\n)+/, '')
}

/** Una riga chiave = valore nella sezione della tabella più profonda che c'è già (o in cima al file). */
function insertKv(text: string, K: string[], value: unknown, eol: string): string {
  const stmts = scanToml(text)
  let table: TomlStmt | undefined
  for (let d = K.length - 1; d > 0 && !table; d--) table = stmts.find((s) => s.kind === 'header' && !s.inArray && same(s.keys, K.slice(0, d)))
  const depth = table?.keys.length ?? 0
  const line = `${tomlPath(K.slice(depth))} = ${tomlInline(value)}${eol}`
  const idx = table ? stmts.indexOf(table) : -1
  const own = stmts.slice(idx + 1)
  const stop = own.findIndex((s) => s.kind === 'header')
  const kvs = (stop < 0 ? own : own.slice(0, stop)).filter((s) => s.kind === 'kv')
  const at = kvs.length ? kvs[kvs.length - 1].lineEnd : table ? table.lineEnd : 0
  const before = text.slice(0, at)
  const glue = before && !before.endsWith('\n') ? eol : ''
  const tail = text.slice(at)
  const gap = !table && !kvs.length && tail.trim() ? eol : ''
  return before + glue + line + gap + tail
}

// ---------------- YAML ----------------

/** Rientro e stile delle liste del file, per far scrivere alla libreria YAML le righe come le scriverebbe l'utente. */
function yamlStyle(text: string): { indent: number; indentSeq: boolean } {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() && !/^\s*#/.test(l))
  const sizes = lines.map((l) => /^ */.exec(l)![0].length).filter((n) => n > 0)
  const indent = sizes.length ? Math.max(1, Math.min(8, Math.min(...sizes))) : 2
  let indentSeq = true
  for (let i = 0; i + 1 < lines.length; i++) {
    const a = /^( *)[^\s-][^:]*:\s*$/.exec(lines[i])
    const b = /^( *)- /.exec(lines[i + 1])
    if (a && b && a[1].length === b[1].length) {
      indentSeq = false
      break
    }
  }
  return { indent, indentSeq }
}

/**
 * La libreria YAML riscrive tutto il documento; qui si prendono solo le righe che la modifica cambia
 * (differenza fra il documento riscritto prima e dopo) e si applicano al testo originale, allineato riga per riga.
 */
function editYaml(raw: string, op: DocOp): string {
  const eol = eolOf(raw)
  const text = raw.replace(/\r\n/g, '\n')
  const doc = YAML.parseDocument(text)
  if (doc.errors.length) throw new DocEditError(tr('YAML non valido', 'invalid YAML'))
  const opts = { ...yamlStyle(text), lineWidth: 0, minContentWidth: 0 }
  const base = doc.toString(opts)
  if (doc.contents === null || doc.contents === undefined) doc.contents = doc.createNode({}) as never
  if (!YAML.isMap(doc.contents)) throw new DocEditError(tr('il file non contiene una mappa YAML: usa scrivi_file', 'the file does not contain a YAML map: use scrivi_file'))
  switch (op.op) {
    case 'set':
      doc.setIn(op.key, doc.createNode(op.value))
      break
    case 'unset':
      doc.deleteIn(op.key)
      break
    case 'push': {
      const seq = doc.getIn(op.key, true)
      if (YAML.isSeq(seq)) seq.items.push(doc.createNode(op.value))
      else doc.setIn(op.key, doc.createNode([op.value]))
      break
    }
    case 'pull': {
      const seq = doc.getIn(op.key, true)
      if (YAML.isSeq(seq)) seq.items = seq.items.filter((x) => canon(YAML.isNode(x) ? x.toJSON() : x) !== canon(op.value))
      break
    }
  }
  const edited = doc.toString(opts)
  const merged = text.trim() ? mergeLines(text, base, edited) : edited
  return eol === '\n' ? merged : merged.replace(/\n/g, eol)
}

/** Coppie di righe uguali (sottosequenza comune più lunga), da a verso b. */
function lcsPairs(a: string[], b: string[]): [number, number][] {
  const n = a.length
  const m = b.length
  if (n * m > 4_000_000) throw new DocEditError(tr('file troppo grande per una modifica puntuale: usa scrivi_file', 'file too large for a targeted change: use scrivi_file'))
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
  const out: [number, number][] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) out.push([i++, j++])
    else if (dp[i + 1][j] >= dp[i][j + 1]) i++
    else j++
  }
  return out
}

function mergeLines(original: string, base: string, edited: string): string {
  const O = original.split('\n')
  const B = base.split('\n')
  const E = edited.split('\n')
  const toO = new Map<number, number>()
  for (const [o, b] of lcsPairs(O, B)) toO.set(b, o)
  // Blocchi cambiati da B a E.
  const pairs = lcsPairs(B, E)
  const hunks: { bs: number; be: number; es: number; ee: number }[] = []
  let pb = 0
  let pe = 0
  for (const [b, e] of [...pairs, [B.length, E.length] as [number, number]]) {
    if (b > pb || e > pe) hunks.push({ bs: pb, be: b, es: pe, ee: e })
    pb = b + 1
    pe = e + 1
  }
  const out = [...O]
  for (const h of hunks.reverse()) {
    const replaced = E.slice(h.es, h.ee)
    if (h.be > h.bs) {
      const os = Array.from({ length: h.be - h.bs }, (_, k) => toO.get(h.bs + k))
      if (os.some((x) => x === undefined) || os.some((x, k) => k && x !== os[k - 1]! + 1)) throw yamlFail()
      out.splice(os[0]!, os.length, ...replaced)
    } else {
      const anchor = h.bs > 0 ? toO.get(h.bs - 1) : -1
      const after = h.bs < B.length ? toO.get(h.bs) : O.length
      let at: number
      if (anchor !== undefined) at = anchor + 1
      else if (after !== undefined) at = after
      else throw yamlFail()
      out.splice(at, 0, ...replaced)
    }
  }
  return out.join('\n')
}

const yamlFail = () => new DocEditError(tr('il file YAML ha una forma che PolyContext non modifica in sicurezza: usa scrivi_file', 'the YAML file has a shape PolyContext cannot edit safely: use scrivi_file'))

/** Il testo nuovo per un file intero: deve essere valido nel suo formato. */
export function checkWholeText(text: string, format: DocFormat): void {
  if (format === 'md') {
    const fm = frontmatter(text)
    if (fm) parseDoc(text, 'md')
    return
  }
  parseDoc(text, format)
}
