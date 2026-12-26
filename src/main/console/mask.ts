import { StringDecoder } from 'node:string_decoder'
import type { McpServerDef } from '@shared/types'
import { maskSecrets, maskValue } from '../core/secrets'
import { MASK, sensitive } from '../sync/configFiles'

/**
 * L'uscita dei comandi con i segreti mascherati, riga per riga: una riga arriva alla UI solo intera,
 * altrimenti un token spezzato fra due pezzi passerebbe in chiaro.
 */

/** I valori segreti che PolyContext conosce: header ed env dei server MCP, variabili d'ambiente con un nome sensibile. */
export function knownSecrets(defs: Iterable<McpServerDef>, env: Record<string, string | undefined>): string[] {
  const out = new Set<string>()
  const add = (v: string | undefined) => {
    for (const part of (v ?? '').split(/\r?\n/)) {
      const t = part.trim()
      if (t.length < 8) continue
      out.add(t)
      out.add(JSON.stringify(t).slice(1, -1))
    }
  }
  for (const d of defs) {
    // Le voci non segrete (percorsi, «production») restano leggibili.
    for (const [k, v] of Object.entries(d.env ?? {})) if (maskValue(k, v) !== v) add(v)
    for (const v of Object.values(d.headers ?? {})) add(v.replace(/^(Bearer|Basic)\s+/i, ''))
    if (d.bearerTokenEnvVar) add(env[d.bearerTokenEnvVar])
  }
  for (const [k, v] of Object.entries(env)) if (sensitive(k) && !/^(?:[A-Za-z]:\\|\/(?:tmp|var|run|private|usr|home|Users)\/)/.test(v ?? '')) add(v)
  return [...out].sort((a, b) => b.length - a.length)
}

const TOKENS =
  /\b(?:gh[pousr]_|github_pat_|glpat-|npm_|figd_|hf_|whsec_|(?:sk|pk|rk)_(?:live|test)_|xox[a-z]-|AIza)[A-Za-z0-9_-]{12,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g
// Ripartono solo dall'inizio di una parola: tempo lineare anche su righe enormi.
const PAIR = /(?<![\w.-])([\w.-]{1,80})(?:\\{0,3}["'])?[ \t]{0,40}[:=][ \t]{0,8}(\\{0,3}["'])?/g
const FLAG = /(?<![\w-])(--[\w-]{1,60})[ \t]+(?!-)([^\s"']{6,}|"[^"]*"|'[^']*')/g
const HARMLESS = /^(?:-?\d+(?:[.,]\d+)*|true|false|null|none|undefined|\$\{?[\w:]+\}?|%\w+%|\*+)$/i
const AUTH_HEADER = /^(?:proxy-)?authorization$/i
/**
 * no: non è un segreto. weak: «key» e «auth» da sole sono spesso parole normali («Unauthorized: …», «Author: …»),
 * quindi conta solo un valore che sembra un token.
 */
function secretKey(k: string): 'no' | 'weak' | 'yes' {
  if (!sensitive(k)) return 'no'
  if (AUTH_HEADER.test(k)) return 'yes'
  return /^key$/i.test(k) || !sensitive(k.replace(/auth/gi, '')) ? 'weak' : 'yes'
}
const secretValue = (k: string, v: string): boolean => {
  const kind = secretKey(k)
  return kind !== 'no' && v.length >= 4 && !HARMLESS.test(v) && (kind === 'yes' || (v.length >= 16 && /\d/.test(v)))
}

function maskPairs(line: string): string {
  let out = ''
  let from = 0
  PAIR.lastIndex = 0
  for (let m = PAIR.exec(line); m; m = PAIR.exec(line)) {
    if (secretKey(m[1]) === 'no') continue
    const at = PAIR.lastIndex
    let end: number
    if (m[2]) {
      const q = m[2]
      end = line.indexOf(q, at)
      while (end > 0 && q.length === 1 && line[end - 1] === '\\') end = line.indexOf(q, end + 1)
      if (end < 0) end = line.length
    } else if (AUTH_HEADER.test(m[1]) || /cookie$/i.test(m[1])) end = line.length
    else end = at + (/^[^\s,;"']*/.exec(line.slice(at))?.[0].length ?? 0)
    const v = line.slice(at, end)
    if (!secretValue(m[1], v)) continue
    out += line.slice(from, at) + MASK
    from = PAIR.lastIndex = end
  }
  return out + line.slice(from)
}

const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/g
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g
const KEY_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/
const KEY_END = /-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/

/** Una riga intera, senza codici di colore e senza segreti. */
export function maskLine(raw: string, secrets: string[]): string {
  const line = maskPairs(maskSecrets(raw.replace(ANSI, '').replace(CONTROL, ''), secrets).replace(TOKENS, MASK))
    .replace(FLAG, (m, flag: string, v: string) => (secretValue(flag.slice(2), v) ? `${flag} ${MASK}` : m))
  // Le tabelle di `Get-ChildItem env:`: nome in maiuscolo, spazi, valore (anche troncato).
  const row = /^([A-Z][A-Z0-9_]*)([ \t]{2,})(\S.*)$/.exec(line)
  return row && secretValue(row[1], row[3].trim()) ? `${row[1]}${row[2]}${MASK}` : line
}

const LONG = 256_000
const KEEP = 20_000

/** I pezzi di uno stream (stdout o stderr) diventano righe mascherate. */
export class LineMasker {
  private dec = new StringDecoder('utf8')
  private buf = ''
  private inKey = false
  private skipping = false

  constructor(
    private secrets: string[],
    private emit: (line: string) => void
  ) {}

  push(d: Buffer): void {
    this.buf += this.dec.write(d)
    let start = 0
    const eol = /[\r\n]/g
    for (;;) {
      eol.lastIndex = start
      const at = eol.exec(this.buf)?.index
      if (at === undefined) break
      const cr = this.buf[at] === '\r'
      // Un \r in fondo può essere la prima metà di \r\n: si aspetta il pezzo dopo.
      if (cr && at + 1 === this.buf.length) break
      const crlf = cr && this.buf[at + 1] === '\n'
      // Un \r da solo riscrive la riga (barre di avanzamento): conta solo l'ultima versione.
      this.line(this.buf.slice(start, at), cr && !crlf)
      start = at + (crlf ? 2 : 1)
    }
    this.buf = this.buf.slice(start)
    if (this.buf.length > LONG) {
      this.line(this.buf, false, true)
      this.skipping = true
      this.buf = this.buf.endsWith('\r') ? '\r' : ''
    }
  }

  end(): void {
    this.buf += this.dec.end()
    if (this.buf) this.line(this.buf.replace(/\r$/, ''), false)
    this.buf = ''
  }

  private line(raw: string, overwritten: boolean, long = false): void {
    // La fine di una riga già troncata: non si mostra, ma può aprire o chiudere una chiave privata.
    const skip = this.skipping
    this.skipping = false
    let line = raw
    if (this.inKey) {
      const end = KEY_END.exec(line)
      if (!end) return
      this.inKey = false
      line = line.slice(end.index + end[0].length)
      if (!line) return
    }
    for (let b = KEY_BEGIN.exec(line); b; b = KEY_BEGIN.exec(line)) {
      const rest = line.slice(b.index + b[0].length)
      const end = KEY_END.exec(rest)
      line = `${line.slice(0, b.index)}[private key ${MASK}]${end ? rest.slice(end.index + end[0].length) : ''}`
      this.inKey = !end
    }
    if (overwritten || skip) return
    const masked = maskLine(line, this.secrets)
    this.emit(long || masked.length > KEEP ? masked.slice(0, KEEP) + ' …' : masked)
  }
}

/** Un testo già completo. */
export function maskOutput(text: string, secrets: string[]): string {
  const out: string[] = []
  const m = new LineMasker(secrets, (l) => out.push(l))
  m.push(Buffer.from(text))
  m.end()
  return out.join('\n') + (/[\r\n]$/.test(text) ? '\n' : '')
}
