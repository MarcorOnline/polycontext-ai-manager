import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { tr } from '@shared/i18n'
import type { EditOp } from '@shared/types'
import { normalize } from '../core/fsutil'
import { unifiedDiff } from '../core/diff'
import { applyDocOps, canon, checkWholeText, docFormat, DocEditError, getIn, parseDoc, type DocFormat, type DocOp } from './docEdit'
import { checkConfigPath, hasSecrets, MASK, maskConfigText, maskValue, type ConfigScope } from './configFiles'
import type { BackupSession } from './store'

/**
 * Le modifiche di proponi_modifica a un file: anteprima (diff con i segreti mascherati), impronta per capire se
 * il file è cambiato prima di applicare, backup e scrittura. Le chiavi si salvano una per una (il ripristino
 * rimette solo quelle), il file intero come testo. Si scrive nel file reale, senza spezzare collegamenti.
 */

export interface FileEdit {
  /** Il percorso come l'ha dato il copilota, assoluto. */
  path: string
  /** Dove si scrive davvero (attraverso junction e symlink). */
  real: string
  format: DocFormat
  kind: 'keys' | 'write' | 'delete'
  ops: DocOp[]
  /** kind write: il testo nuovo. */
  text?: string
  /** kind keys: le chiavi toccate, senza quelle contenute in altre: sono le voci del backup. */
  keys: string[][]
  /** Impronta di quello che il piano cambia: le chiavi toccate, o il file intero. */
  fp: string
  diff: string
  /** Perché non è a basso rischio, anche con il backup (comandi, permessi, server, skill nuove). */
  risky?: string
  creates: boolean
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16)

async function readReal(real: string): Promise<string | undefined> {
  try {
    return await fs.readFile(real, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw e
  }
}

/** Le chiavi minime: se c'è [a], [a, b] è già compresa. */
function minimalKeys(keys: string[][]): string[][] {
  const uniq = [...new Map(keys.map((k) => [JSON.stringify(k), k])).values()]
  return uniq.filter((k) => !uniq.some((o) => o !== k && o.length < k.length && o.every((x, i) => k[i] === x)))
}

function keysFp(text: string | undefined, format: DocFormat, keys: string[][]): string {
  if (text === undefined) return 'missing'
  try {
    const doc = parseDoc(text, format)
    return sha(keys.map((k) => canon(getIn(doc, k))).join('\n'))
  } catch {
    return 'illeggibile'
  }
}

const textFp = (text: string | undefined) => (text === undefined ? 'missing' : sha(text))

/** Chiavi che eseguono comandi, danno permessi, definiscono server o plugin: mai senza un clic. */
const EXEC_KEYS = new Set([
  'hooks',
  'statusline',
  'apikeyhelper',
  'awsauthrefresh',
  'awscredentialexport',
  'otelheadershelper',
  'permissions',
  'allowed-tools',
  'allowed_tools',
  'tools',
  'env',
  'mcpservers',
  'mcp_servers',
  'mcp',
  'servers',
  'enabledmcpjsonservers',
  'enableallprojectmcpservers',
  'enabledplugins',
  'extraknownmarketplaces',
  'plugins',
  'notify',
  'shell_environment_policy',
  'sandbox_mode',
  'sandbox',
  'approval_policy',
  'model_providers',
  'projects',
  'trust_level',
  'command',
  'args',
  'additionaldirectories',
  'defaultmode'
])

/** Le chiavi che differiscono fra due documenti (fino al primo livello diverso). */
function changedKeys(a: unknown, b: unknown, trail: string[] = []): string[][] {
  const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)
  if (canon(a) === canon(b)) return []
  if (!isObj(a) || !isObj(b)) return [trail]
  const out: string[][] = []
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) out.push(...changedKeys(a[k], b[k], [...trail, k]))
  return out
}

function riskOf(file: string, keys: string[][], creates: boolean): string | undefined {
  const exec = keys.find((k) => k.some((x) => EXEC_KEYS.has(x.toLowerCase())))
  if (exec) return tr(`tocca ${exec.join('.')}, che esegue comandi, dà permessi o aggiunge server e plugin`, `touches ${exec.join('.')}, which runs commands, grants permissions or adds servers and plugins`)
  const parts = normalize(file).split(path.sep)
  if (parts.includes('hooks')) return tr('è uno degli hook, che eseguono comandi', 'it is one of the hooks, which run commands')
  if (creates && path.basename(file).toLowerCase() === 'skill.md') return tr('crea una skill nuova', 'creates a new skill')
  if (parts.includes('commands') || (parts.includes('agents') && path.basename(file).toLowerCase() !== 'agents.md')) return tr('è un comando o un subagente, che possono avere permessi propri', 'it is a command or a subagent, which can have their own permissions')
  return undefined
}

const keyOps = new Set(['set', 'unset', 'push', 'pull'])

/** Quello che il piano scriverà in un file, con il diff. Errore (con il perché) se non si può fare. */
export async function planFileEdit(scope: ConfigScope, file: string, ops: EditOp[]): Promise<FileEdit | undefined> {
  const p = await checkConfigPath(scope, file, 'write')
  const format = p.format!
  const cur = await readReal(p.real)
  const claudeJson = normalize(p.path) === normalize(scope.claudeJson)
  const st = cur === undefined ? undefined : await fs.stat(p.real)
  if (st?.isDirectory()) throw new DocEditError(tr(`${file} è una cartella`, `${file} is a folder`))
  const whole = ops.filter((o) => !keyOps.has(o.op))
  if (whole.length && (whole.length > 1 || ops.length > 1))
    throw new DocEditError(tr(`${file}: scrivi_file ed elimina_file valgono da soli, senza altre operazioni sullo stesso file`, `${file}: scrivi_file and elimina_file stand alone, without other operations on the same file`))
  const mask = (t: string) => maskConfigText(t, format, { claudeJson })
  if (whole.length) {
    const op = whole[0]
    if (claudeJson) throw new DocEditError(tr('~/.claude.json si cambia solo per chiavi (imposta, togli_chiave, aggiungi_a_lista, togli_da_lista): Claude Code lo riscrive di continuo', '~/.claude.json can only be changed by key (imposta, togli_chiave, aggiungi_a_lista, togli_da_lista): Claude Code rewrites it constantly'))
    if (cur !== undefined && hasSecrets(cur, format, { claudeJson }))
      throw new DocEditError(
        tr(
          `${file} contiene valori segreti, che vedi mascherati: riscriverlo o eliminarlo li perderebbe. Cambia le chiavi una per una (imposta, togli_chiave), o lascia la modifica all'utente`,
          `${file} contains secret values, which you see masked: rewriting or deleting it would lose them. Change the keys one by one (imposta, togli_chiave), or leave the change to the user`
        )
      )
    if (op.op === 'delete') {
      if (cur === undefined) return undefined
      return { path: p.path, real: p.real, format, kind: 'delete', ops: [], keys: [], fp: textFp(cur), diff: unifiedDiff(mask(cur), ''), risky: riskOf(p.path, [], false), creates: false }
    }
    const text = (op as Extract<EditOp, { op: 'write' }>).text
    checkWholeText(text, format)
    if (cur === text) return undefined
    const risky = format === 'md' ? riskOf(p.path, [], cur === undefined) : riskOf(p.path, changedKeys(cur === undefined ? {} : safeParse(cur, format), parseDoc(text, format)), cur === undefined)
    return { path: p.path, real: p.real, format, kind: 'write', ops: [], text, keys: [], fp: textFp(cur), diff: unifiedDiff(mask(cur ?? ''), mask(text)), risky, creates: cur === undefined }
  }
  const docOps: DocOp[] = ops.map((o) => {
    if (o.op === 'write' || o.op === 'delete') throw new Error('unreachable')
    if ('value' in o && hasMask(o.value))
      throw new DocEditError(tr(`${o.key.join('.')}: il valore contiene *** , cioè un segreto mascherato. I segreti restano come sono: non riscriverli`, `${o.key.join('.')}: the value contains ***, a masked secret. Secrets stay as they are: don't rewrite them`))
    return o.op === 'unset' ? { op: 'unset', key: o.key } : { op: o.op, key: o.key, value: o.value }
  })
  const next = applyDocOps(cur ?? '', format, docOps)
  if (next === (cur ?? '')) return undefined
  const keys = minimalKeys(docOps.map((o) => o.key))
  return {
    path: p.path,
    real: p.real,
    format,
    kind: 'keys',
    ops: docOps,
    keys,
    fp: keysFp(cur, format, keys),
    diff: unifiedDiff(mask(cur ?? ''), mask(next)),
    risky: riskOf(p.path, keys, cur === undefined),
    creates: cur === undefined
  }
}

function safeParse(text: string, format: DocFormat): unknown {
  try {
    return parseDoc(text, format)
  } catch {
    return {}
  }
}

const hasMask = (v: unknown): boolean => (typeof v === 'string' ? v.includes(MASK) : Array.isArray(v) ? v.some(hasMask) : v && typeof v === 'object' ? Object.values(v).some(hasMask) : false)

/** L'impronta di adesso: se è diversa da quella dell'anteprima, il piano non si applica. */
export async function fileEditFp(e: FileEdit): Promise<string> {
  const cur = await readReal(e.real).catch(() => 'illeggibile')
  return e.kind === 'keys' ? keysFp(cur, e.format, e.keys) : textFp(cur)
}

/**
 * Scrive nel file reale. Con più collegamenti fisici (hardlink verso l'archivio) scrive al suo posto,
 * altrimenti con un file temporaneo e una rinomina, perché un'interruzione non lasci il file a metà.
 */
export async function writeReal(real: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(real), { recursive: true })
  const st = await fs.stat(real).catch(() => undefined)
  if (st && st.nlink > 1) {
    await fs.writeFile(real, text)
    return
  }
  const tmp = `${real}.polycontext-${process.pid}.tmp`
  await fs.writeFile(tmp, text)
  try {
    await fs.rename(tmp, real)
  } catch (e) {
    await fs.rm(tmp, { force: true })
    throw e
  }
}

/** Applica la modifica dopo averne messo nel backup quello che cambia. Le chiavi si ricalcolano sul file di adesso. */
export async function executeFileEdit(e: FileEdit, session: BackupSession): Promise<void> {
  const cur = await readReal(e.real)
  if (e.kind === 'delete') {
    if (cur === undefined) return
    await session.keepValue(e.path, 'text', [], { text: cur })
    await fs.rm(e.real)
    return
  }
  if (e.kind === 'write') {
    await session.keepValue(e.path, 'text', [], cur === undefined ? {} : { text: cur })
    await writeReal(e.real, e.text!)
    return
  }
  const next = applyDocOps(cur ?? '', e.format, e.ops)
  if (next === (cur ?? '')) return
  if (cur === undefined) await session.keepAbsent(e.path)
  else {
    const doc = parseDoc(cur, e.format)
    for (const k of e.keys) {
      const v = getIn(doc, k)
      await session.keepValue(e.path, 'doc', k, v === undefined ? {} : { v })
    }
  }
  await writeReal(e.real, next)
}

/** Il file reale di un percorso del backup (attraverso i collegamenti che ci sono adesso). */
async function realPath(file: string): Promise<string> {
  let cur = file
  const rest: string[] = []
  for (;;) {
    try {
      return path.join(await fs.realpath(cur), ...rest)
    } catch {
      const parent = path.dirname(cur)
      if (parent === cur) return file
      rest.unshift(path.basename(cur))
      cur = parent
    }
  }
}

// ---------------- Ripristino ----------------

export async function docValueFp(file: string, key: string[]): Promise<string> {
  const format = docFormat(file)
  const text = await readReal(await realPath(file)).catch(() => 'illeggibile')
  return format ? keysFp(text, format, [key]) : 'illeggibile'
}

export async function docTextFp(file: string): Promise<string> {
  return textFp(await readReal(await realPath(file)).catch(() => 'illeggibile'))
}

/** Rimette una chiave com'era (value { v }) o la toglie (value assente), mettendo nel backup quella di adesso. */
export async function restoreDocValue(file: string, key: string[], value: { v: unknown } | undefined, session: BackupSession): Promise<void> {
  const format = docFormat(file)
  if (!format) throw new DocEditError(tr('formato del file non riconosciuto', 'file format not recognized'))
  const real = await realPath(file)
  const cur = await readReal(real)
  if (cur === undefined && !value) return
  const now = cur === undefined ? undefined : getIn(parseDoc(cur, format), key)
  await session.keepValue(file, 'doc', key, now === undefined ? {} : { v: now })
  const next = applyDocOps(cur ?? '', format, [value ? { op: 'set', key, value: value.v } : { op: 'unset', key }])
  if (next !== (cur ?? '')) await writeReal(real, next)
}

/** Rimette il file intero (text) o lo toglie (text assente), mettendo nel backup quello di adesso. */
export async function restoreDocText(file: string, text: string | undefined, session: BackupSession): Promise<void> {
  const real = await realPath(file)
  const cur = await readReal(real)
  await session.keepValue(file, 'text', [], cur === undefined ? {} : { text: cur })
  if (text === undefined) {
    if (cur !== undefined) await fs.rm(real)
    return
  }
  await writeReal(real, text)
}

/** Una riga per l'anteprima e il registro: cosa fa ogni operazione, con i valori segreti mascherati. */
export function describeOps(ops: EditOp[]): string[] {
  const k = (key: string[]) => key.join('.')
  return ops.map((o) => {
    const v = (x: unknown) => {
      const s = JSON.stringify(maskValue(x, 'key' in o ? o.key : [])) ?? 'null'
      return s.length > 60 ? `${s.slice(0, 59)}…` : s
    }
    switch (o.op) {
      case 'set':
        return tr(`imposta ${k(o.key)} = ${v(o.value)}`, `set ${k(o.key)} = ${v(o.value)}`)
      case 'unset':
        return tr(`togli ${k(o.key)}`, `remove ${k(o.key)}`)
      case 'push':
        return tr(`aggiungi ${v(o.value)} a ${k(o.key)}`, `add ${v(o.value)} to ${k(o.key)}`)
      case 'pull':
        return tr(`togli ${v(o.value)} da ${k(o.key)}`, `remove ${v(o.value)} from ${k(o.key)}`)
      case 'write':
        return tr('riscrivi il file', 'rewrite the file')
      case 'delete':
        return tr('elimina il file', 'delete the file')
    }
  })
}
